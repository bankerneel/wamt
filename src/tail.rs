//! Incremental, read-only tailing of Claude Code transcripts.
//!
//! Layout: `<root>/<project dir>/<session>.jsonl` and, for built-in
//! subagents, `<root>/<project dir>/<session>/subagents/agent-<id>.jsonl`
//! with a sibling `agent-<id>.meta.json`. Each file is read once up to its
//! last complete line; afterwards only new bytes are read.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::agg::{Agg, UsageIn};
use crate::timeutil::{day_of, MS_PER_MIN};
use crate::transcript::{parse_line, LineKind};

pub(crate) const CHUNK: usize = 256 * 1024;
pub(crate) const KEEP_BUF: usize = 512 * 1024;
/// Lines longer than this are skipped without being held in memory. Usage
/// lines are model output, which the output limit keeps far below this;
/// only huge tool results (screenshots, file dumps) get this long.
pub(crate) const MAX_LINE: usize = 8 * 1024 * 1024;
pub(crate) const HOT_MS: i64 = 15 * MS_PER_MIN;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FileRec {
    pub off: u64,
    pub size: u64,
    pub mtime: i64,
    pub ino: u64,
    /// Subagent file already counted as one subagent run.
    #[serde(default)]
    pub sc: bool,
    /// Time of the last request counted from this file, for cold-restart
    /// detection (each transcript file has its own cache prefix).
    #[serde(default)]
    pub prev: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SessionInfo {
    pub cwd: Option<String>,
    pub ep: Option<String>,
    pub title: Option<String>,
    pub obs: bool,
    pub last: i64,
    /// Model of the most recent request.
    pub model: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
pub struct TailCache {
    pub v: u32,
    pub off: i32,
    pub files: HashMap<String, FileRec>,
    pub sessions: HashMap<String, SessionInfo>,
    pub agg: Agg,
    /// Files untouched since before this time are not listed in `files`: they
    /// were read to the end already, and are skipped on restore (a file that
    /// is written again is read from the start; its lines are deduped).
    #[serde(default)]
    pub quiet_before: i64,
}

/// Bumped for compact days keeping per-session totals: an older cache has no
/// way to attribute days 4 to 7, so those days are read once again.
pub const CACHE_VERSION: u32 = 7;

/// Whether a transcripts folder can be read. Health reports it, so a wrong
/// or missing folder no longer looks like a fresh install with no sessions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RootState {
    #[default]
    Ok,
    Missing,
    NotDir,
    Unreadable,
}

impl RootState {
    pub fn check(root: &Path) -> RootState {
        match fs::metadata(root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => RootState::Missing,
            Err(_) => RootState::Unreadable,
            Ok(m) if !m.is_dir() => RootState::NotDir,
            Ok(_) => match fs::read_dir(root) {
                Ok(_) => RootState::Ok,
                Err(_) => RootState::Unreadable,
            },
        }
    }

    pub fn is_ok(self) -> bool {
        self == RootState::Ok
    }

    /// A short reason for the health payload (never the path).
    pub fn reason(self) -> Option<&'static str> {
        match self {
            RootState::Ok => None,
            RootState::Missing => Some("missing"),
            RootState::NotDir => Some("not a folder"),
            RootState::Unreadable => Some("unreadable"),
        }
    }
}

#[derive(Default, Clone, Debug, Serialize)]
pub struct TailStats {
    pub files: usize,
    pub bytes_read: u64,
    pub lines: u64,
    pub scans: u64,
    pub last_full_scan_ms: i64,
    pub scan_ms: u64,
}

struct Tracked {
    rec: FileRec,
    session: String,
    sub: bool,
    obs: bool,
    agent_type: Option<String>,
}

pub struct Tailer {
    root: PathBuf,
    off: i32,
    files: HashMap<PathBuf, Tracked>,
    pub sessions: HashMap<String, SessionInfo>,
    pub agg: Agg,
    buf: Vec<u8>,
    pub stats: TailStats,
    /// Sessions that turned active in the last poll (for the feed).
    pub woke: Vec<String>,
    /// Limit hits recorded in the last poll (for the feed).
    pub new_hits: Vec<i64>,
    /// Folders seen in the last listing, with their mtimes.
    dirs: HashMap<PathBuf, i64>,
    /// Restored from the cache: untracked files not touched since this time
    /// were already read to the end (see `TailCache::quiet_before`).
    quiet_before: i64,
    /// Files last written before this are left out of the cache (0 = keep all).
    keep_from: i64,
    /// Folders the last full listing could not read: how many, and the first
    /// one with its error (for the log, which may name paths).
    pub list_error: Option<(usize, String)>,
}

/// What a path is, judged from where it sits under the root.
pub(crate) fn classify(root: &Path, path: &Path) -> Option<(String, bool, bool)> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<&str> = rel.iter().filter_map(|p| p.to_str()).collect();
    let obs = parts.first().is_some_and(|p| p.contains("claude-mem-observer"));
    match parts.as_slice() {
        [_, f] if f.ends_with(".jsonl") => Some((f.trim_end_matches(".jsonl").to_string(), false, obs)),
        [_, s, "subagents", f] if f.starts_with("agent-") && f.ends_with(".jsonl") => Some((s.to_string(), true, obs)),
        _ => None,
    }
}

pub(crate) fn mtime_ms(m: &fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(unix)]
pub(crate) fn ino(m: &fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    m.ino()
}

/// File identity on Windows: volume serial + NTFS file index, from
/// GetFileInformationByHandle. Zero when the file cannot be opened for
/// attributes (the caller then falls back to the size check).
#[cfg(windows)]
pub(crate) fn ino(path: &Path) -> u64 {
    #[repr(C)]
    #[derive(Default)]
    struct ByHandle {
        attrs: u32,
        creation: [u32; 2],
        access: [u32; 2],
        write: [u32; 2],
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        idx_high: u32,
        idx_low: u32,
    }
    extern "system" {
        fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            security: *const std::ffi::c_void,
            disposition: u32,
            flags: u32,
            template: *mut std::ffi::c_void,
        ) -> *mut std::ffi::c_void;
        fn GetFileInformationByHandle(file: *mut std::ffi::c_void, info: *mut ByHandle) -> i32;
        fn CloseHandle(file: *mut std::ffi::c_void) -> i32;
    }
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: attribute-only open (shared, so writers are never disturbed);
    // the handle is closed on every path out.
    unsafe {
        let handle = CreateFileW(
            wide.as_ptr(),
            0x0080, // FILE_READ_ATTRIBUTES
            0x0007, // FILE_SHARE_READ | WRITE | DELETE
            std::ptr::null(),
            3, // OPEN_EXISTING
            0x0200_0000, // FILE_FLAG_BACKUP_SEMANTICS
            std::ptr::null_mut(),
        );
        if handle.is_null() || handle == (-1isize) as *mut _ {
            return 0;
        }
        let mut info = ByHandle::default();
        let ok = GetFileInformationByHandle(handle, &mut info);
        CloseHandle(handle);
        if ok == 0 {
            return 0;
        }
        let idx = ((info.idx_high as u64) << 32) | info.idx_low as u64;
        idx ^ (info.volume as u64).rotate_left(32)
    }
}


/// Ask the OS not to keep what we read in its page cache: a backfill must not
/// push the user's apps out of memory.
pub(crate) fn no_cache(f: &File) {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::io::AsRawFd;
        // SAFETY: plain fcntl on a descriptor we own.
        unsafe {
            libc::fcntl(f.as_raw_fd(), libc::F_NOCACHE, 1);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = f;
}

pub(crate) fn drop_cache(f: &File) {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        // SAFETY: advisory call on a descriptor we own.
        unsafe {
            libc::posix_fadvise(f.as_raw_fd(), 0, 0, libc::POSIX_FADV_DONTNEED);
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = f;
}

fn agent_type(jsonl: &Path) -> Option<String> {
    #[derive(Deserialize)]
    struct Meta {
        #[serde(rename = "agentType")]
        agent_type: Option<String>,
    }
    let meta = jsonl.with_extension("meta.json");
    let bytes = fs::read(meta).ok()?;
    if bytes.len() > 64 * 1024 {
        return None;
    }
    serde_json::from_slice::<Meta>(&bytes).ok()?.agent_type
}

impl Tailer {
    pub fn new(root: PathBuf, off: i32) -> Self {
        Tailer {
            root,
            off,
            files: HashMap::new(),
            sessions: HashMap::new(),
            agg: Agg::default(),
            buf: Vec::new(),
            stats: TailStats::default(),
            woke: Vec::new(),
            new_hits: Vec::new(),
            dirs: HashMap::new(),
            quiet_before: 0,
            keep_from: 0,
            list_error: None,
        }
    }

    /// Restores offsets and aggregates from a cache written by `to_cache`.
    pub fn restore(&mut self, c: TailCache) -> bool {
        if c.v != CACHE_VERSION || c.off != self.off {
            return false;
        }
        for (p, rec) in c.files {
            // Paths are stored relative to the transcripts folder.
            let path = self.root.join(&p);
            if let Some((session, sub, obs)) = classify(&self.root, &path) {
                let agent_type = if sub { agent_type(&path) } else { None };
                self.files.insert(path, Tracked { rec, session, sub, obs, agent_type });
            }
        }
        self.sessions = c.sessions;
        self.agg = c.agg;
        self.quiet_before = c.quiet_before;
        true
    }

    pub fn to_cache(&self) -> TailCacheRef<'_> {
        TailCacheRef {
            v: CACHE_VERSION,
            off: self.off,
            files: self
                .files
                .iter()
                .filter(|(_, t)| t.rec.mtime >= self.keep_from)
                .filter_map(|(p, t)| p.strip_prefix(&self.root).ok().and_then(|r| r.to_str()).map(|s| (s, &t.rec)))
                .collect(),
            sessions: &self.sessions,
            agg: &self.agg,
            quiet_before: self.keep_from.max(self.quiet_before),
        }
    }

    /// Agent transcripts inside one `subagents` folder.
    fn list_subagents(dir: &Path, files: &mut Vec<PathBuf>) {
        if let Ok(se) = fs::read_dir(dir) {
            for s in se.flatten() {
                let name = s.file_name();
                let name = name.to_string_lossy();
                if name.starts_with("agent-") && name.ends_with(".jsonl") {
                    files.push(s.path());
                }
            }
        }
    }

    /// Session transcripts in one project folder, plus the agent transcripts
    /// of its sessions. Records every folder visited with its mtime.
    fn list_project(dir: &Path, files: &mut Vec<PathBuf>, dirs: &mut Vec<(PathBuf, i64)>) -> std::io::Result<()> {
        let entries = fs::read_dir(dir)?;
        if let Ok(m) = fs::metadata(dir) {
            dirs.push((dir.to_path_buf(), mtime_ms(&m)));
        }
        for e in entries.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            let path = e.path();
            if ft.is_file() && path.extension().is_some_and(|x| x == "jsonl") {
                files.push(path);
            } else if ft.is_dir() {
                let subs = path.join("subagents");
                if let Ok(m) = fs::metadata(&subs) {
                    dirs.push((subs.clone(), mtime_ms(&m)));
                    Self::list_subagents(&subs, files);
                }
            }
        }
        Ok(())
    }

    fn list_files(&mut self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut dirs = Vec::new();
        let mut failed: Vec<(PathBuf, std::io::Error)> = Vec::new();
        if let Ok(m) = fs::metadata(&self.root) {
            dirs.push((self.root.clone(), mtime_ms(&m)));
        }
        match fs::read_dir(&self.root) {
            Ok(projects) => {
                for p in projects.flatten() {
                    if p.file_type().is_ok_and(|ft| ft.is_dir()) {
                        if let Err(e) = Self::list_project(&p.path(), &mut out, &mut dirs) {
                            failed.push((p.path(), e));
                        }
                    }
                }
            }
            Err(e) => failed.push((self.root.clone(), e)),
        }
        self.list_error = failed.first().map(|(p, e)| (failed.len(), format!("{}: {e}", p.display())));
        self.dirs = dirs.into_iter().collect();
        out
    }

    /// Cheaper than a full scan: re-stats the tracked files, and re-lists
    /// only folders whose mtime changed (a new file changes its folder's
    /// mtime). Falls back to a full scan when a new project folder appears.
    pub fn poll_tracked(&mut self, window_start_ms: i64, now_ms: i64) -> bool {
        let root_m = fs::metadata(&self.root).map(|m| mtime_ms(&m)).unwrap_or(0);
        if self.dirs.get(&self.root).copied() != Some(root_m) {
            return self.full_scan(window_start_ms, now_ms);
        }
        let mut changed = false;
        let stale: Vec<PathBuf> = self
            .dirs
            .iter()
            .filter(|(d, mt)| **d != self.root && fs::metadata(d).map(|m| mtime_ms(&m)).unwrap_or(0) != **mt)
            .map(|(d, _)| d.clone())
            .collect();
        for dir in stale {
            let mut files = Vec::new();
            let mut dirs = Vec::new();
            if dir.ends_with("subagents") {
                if let Ok(m) = fs::metadata(&dir) {
                    dirs.push((dir.clone(), mtime_ms(&m)));
                }
                Self::list_subagents(&dir, &mut files);
            } else {
                // A folder that cannot be read shows up in the next full
                // listing's `list_error`.
                let _ = Self::list_project(&dir, &mut files, &mut dirs);
            }
            for (d, mt) in dirs {
                self.dirs.insert(d, mt);
            }
            for path in files {
                if self.files.contains_key(&path) {
                    continue;
                }
                let Ok(meta) = fs::metadata(&path) else { continue };
                if mtime_ms(&meta) < window_start_ms.max(self.quiet_before) {
                    continue;
                }
                let Some((session, sub, obs)) = classify(&self.root, &path) else { continue };
                let agent_type = if sub { agent_type(&path) } else { None };
                self.files.insert(path.clone(), Tracked { rec: FileRec::default(), session, sub, obs, agent_type });
                changed |= self.read_if_grown(&path, &meta, window_start_ms, now_ms);
            }
        }
        let tracked: Vec<PathBuf> = self.files.keys().cloned().collect();
        for path in tracked {
            if let Ok(meta) = fs::metadata(&path) {
                changed |= self.read_if_grown(&path, &meta, window_start_ms, now_ms);
            }
        }
        self.stats.files = self.files.len();
        changed
    }

    /// Walks every transcript, starts tracking files touched inside the
    /// window and reads anything new. Returns true when aggregates changed.
    pub fn full_scan(&mut self, window_start_ms: i64, now_ms: i64) -> bool {
        let t0 = std::time::Instant::now();
        let mut changed = false;
        let listed = self.list_files();
        let mut present = std::collections::HashSet::with_capacity(listed.len());
        for path in listed {
            let Ok(meta) = fs::metadata(&path) else { continue };
            let mt = mtime_ms(&meta);
            present.insert(path.clone());
            if !self.files.contains_key(&path) {
                if mt < window_start_ms.max(self.quiet_before) {
                    continue;
                }
                let Some((session, sub, obs)) = classify(&self.root, &path) else { continue };
                let agent_type = if sub { agent_type(&path) } else { None };
                self.files.insert(path.clone(), Tracked { rec: FileRec::default(), session, sub, obs, agent_type });
            }
            changed |= self.read_if_grown(&path, &meta, window_start_ms, now_ms);
        }
        // Forget files that vanished or fell out of the window.
        let before = self.files.len();
        self.files.retain(|p, t| present.contains(p) && t.rec.mtime >= window_start_ms);
        // The next cache write may leave the quiet files out.
        changed |= before != self.files.len();
        self.stats.files = self.files.len();
        self.stats.scans += 1;
        self.stats.last_full_scan_ms = now_ms;
        self.stats.scan_ms = t0.elapsed().as_millis() as u64;
        changed
    }

    /// Forgets sessions that are outside the detail window (three days) and
    /// have no file written inside it, so the map (and the cache) never grows
    /// past three days of sessions. Also marks which file records the cache
    /// keeps: only files written inside the detail window.
    pub fn prune_sessions(&mut self, window_start_ms: i64) {
        self.keep_from = window_start_ms;
        let tracked: std::collections::HashSet<&str> =
            self.files.values().filter(|t| t.rec.mtime >= window_start_ms).map(|t| t.session.as_str()).collect();
        self.sessions.retain(|id, s| s.last >= window_start_ms || tracked.contains(id.as_str()));
    }

    /// Re-stats files written in the last 15 minutes and reads new bytes.
    pub fn poll_hot(&mut self, window_start_ms: i64, now_ms: i64) -> bool {
        let hot: Vec<PathBuf> = self
            .files
            .iter()
            .filter(|(_, t)| now_ms - t.rec.mtime < HOT_MS)
            .map(|(p, _)| p.clone())
            .collect();
        let mut changed = false;
        for path in hot {
            if let Ok(meta) = fs::metadata(&path) {
                changed |= self.read_if_grown(&path, &meta, window_start_ms, now_ms);
            }
        }
        changed
    }

    fn read_if_grown(&mut self, path: &Path, meta: &fs::Metadata, window_start_ms: i64, now_ms: i64) -> bool {
        let size = meta.len();
        #[cfg(windows)]
        let file_ino = ino(path);
        #[cfg(not(windows))]
        let file_ino = ino(meta);
        let mt = mtime_ms(meta);
        let Some(t) = self.files.get_mut(path) else { return false };
        if (t.rec.ino != 0 && t.rec.ino != file_ino) || size < t.rec.off {
            // Replaced or truncated: start over. Message-id dedupe prevents
            // double counting of lines we saw before.
            t.rec.off = 0;
        }
        // Zero means the identity lookup failed; keep the previous one so
        // replacement detection stays armed.
        if file_ino != 0 {
            t.rec.ino = file_ino;
        }
        t.rec.mtime = mt;
        if size == t.rec.off {
            t.rec.size = size;
            return false;
        }
        let mut tracked = self.files.remove(path).unwrap();
        let res = self.read_new(path, &mut tracked, size, window_start_ms, now_ms);
        tracked.rec.size = size;
        self.files.insert(path.to_path_buf(), tracked);
        res.unwrap_or(false)
    }

    fn read_new(
        &mut self,
        path: &Path,
        t: &mut Tracked,
        size: u64,
        window_start_ms: i64,
        now_ms: i64,
    ) -> std::io::Result<bool> {
        let mut f = File::open(path)?;
        no_cache(&f);
        f.seek(SeekFrom::Start(t.rec.off))?;
        let mut remaining = size - t.rec.off;
        let mut changed = false;
        self.buf.clear();
        while remaining > 0 {
            let want = (remaining as usize).min(CHUNK);
            // Read straight into the reusable buffer's tail.
            let len = self.buf.len();
            self.buf.resize(len + want, 0);
            let n = f.read(&mut self.buf[len..])?;
            self.buf.truncate(len + n);
            if n == 0 {
                break;
            }
            remaining -= n as u64;
            self.stats.bytes_read += n as u64;
            // Process every complete line in the buffer.
            let mut start = 0;
            let buf = std::mem::take(&mut self.buf);
            for nl in memchr::memchr_iter(b'\n', &buf) {
                let line = &buf[start..nl];
                if !line.is_empty() {
                    changed |= self.handle_line(line, t, window_start_ms, now_ms);
                }
                start = nl + 1;
            }
            t.rec.off += start as u64;
            let mut buf = buf;
            buf.drain(..start);
            if buf.len() > MAX_LINE {
                // A runaway line: skip past it rather than hold it in memory.
                t.rec.off += buf.len() as u64;
                buf.clear();
            }
            self.buf = buf;
        }
        drop_cache(&f);
        // The tail (a line still being written) is re-read next time.
        self.buf.clear();
        if self.buf.capacity() > KEEP_BUF {
            self.buf.shrink_to(KEEP_BUF / 4);
        }
        Ok(changed)
    }

    fn handle_line(&mut self, line: &[u8], t: &mut Tracked, window_start_ms: i64, now_ms: i64) -> bool {
        self.stats.lines += 1;
        let want_meta = !t.sub && self.sessions.get(&t.session).is_none_or(|s| s.cwd.is_none());
        let Some(l) = parse_line(line, want_meta) else { return false };
        let s = self.sessions.entry(t.session.clone()).or_default();
        s.obs |= t.obs;
        if !t.sub {
            if s.cwd.is_none() {
                // Keep only the folder name, never the full path.
                s.cwd = l.cwd.as_deref().map(|c| crate::timeutil::path_base(c).to_string());
            }
            if s.ep.is_none() {
                s.ep = l.entrypoint.clone();
            }
        }
        let in_window = l.ts_ms >= window_start_ms && l.ts_ms <= now_ms + 10 * MS_PER_MIN;
        match l.kind {
            LineKind::Title => {
                s.title = l.title;
                true
            }
            LineKind::RateLimit => {
                // A weekly-limit hit is kept apart: it must not set the
                // 5-hour plate's cap reference.
                let added = in_window && if l.weekly { self.agg.add_weekly_hit(l.ts_ms) } else { self.agg.add_limit_hit(l.ts_ms) };
                if added {
                    self.new_hits.push(l.ts_ms);
                    true
                } else {
                    false
                }
            }
            LineKind::Usage => {
                if !in_window {
                    return false;
                }
                let model = l.model.as_deref().unwrap_or("unknown");
                let was_idle = now_ms - s.last > 10 * MS_PER_MIN;
                let counted = self.agg.add_usage_at(
                    UsageIn {
                        session: &t.session,
                        sub: t.sub,
                        observer: t.obs,
                        ts_ms: l.ts_ms,
                        model,
                        tokens: &l.tokens,
                        fast: l.fast,
                        msg_id: l.msg_id.as_deref(),
                        prev_ms: t.rec.prev,
                        codex: false,
                    },
                    self.off,
                    now_ms,
                );
                // Also for replayed lines (a file re-read after the cache
                // dropped it): the next request is judged against them.
                t.rec.prev = t.rec.prev.max(l.ts_ms);
                if counted {
                    if l.ts_ms >= s.last {
                        s.last = l.ts_ms;
                        s.model = Some(model.to_string());
                    }
                    if was_idle && now_ms - l.ts_ms < 2 * MS_PER_MIN && !t.obs {
                        self.woke.push(t.session.clone());
                    }
                    if t.sub && !t.rec.sc {
                        t.rec.sc = true;
                        let label = format!("{}|{}", t.agent_type.as_deref().unwrap_or("agent"), model);
                        self.agg.add_subagent_file(day_of(l.ts_ms, self.off), &t.session, &label, self.off, now_ms);
                    }
                }
                counted
            }
            LineKind::Meta => false,
        }
    }
}

/// Borrowed view of the cache, so saving never clones the aggregates.
#[derive(Serialize)]
pub struct TailCacheRef<'a> {
    pub v: u32,
    pub off: i32,
    pub files: HashMap<&'a str, &'a FileRec>,
    pub sessions: &'a HashMap<String, SessionInfo>,
    pub agg: &'a Agg,
    pub quiet_before: i64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timeutil::{day_start_ms, parse_ts_ms};
    use std::io::Write;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("sb-tail-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("-Users-x-projects-demo")).unwrap();
        d
    }

    #[test]
    fn root_state_tells_missing_file_and_folder_apart_and_listing_errors_are_kept() {
        let dir = tmp("rootstate");
        let file = dir.join("not-a-folder");
        fs::write(&file, "x").unwrap();
        assert_eq!(RootState::check(&dir), RootState::Ok);
        assert_eq!(RootState::check(&dir.join("nope")), RootState::Missing);
        assert_eq!(RootState::check(&file), RootState::NotDir);
        assert_eq!(
            [RootState::Ok, RootState::Missing, RootState::NotDir, RootState::Unreadable].map(RootState::reason),
            [None, Some("missing"), Some("not a folder"), Some("unreadable")]
        );
        // A root that cannot be listed is kept for the log, with its path.
        for bad in [file.clone(), dir.join("nope")] {
            let mut t = Tailer::new(bad.clone(), 0);
            t.full_scan(0, 1_000);
            let (n, first) = t.list_error.clone().expect("listing error kept");
            assert_eq!(n, 1);
            assert!(first.starts_with(&bad.display().to_string()), "{first}");
        }
        let mut ok = Tailer::new(dir.clone(), 0);
        ok.full_scan(0, 1_000);
        assert!(ok.list_error.is_none());
    }

    fn line(id: &str, ts: &str, out: u64) -> String {
        format!(
            r#"{{"type":"assistant","timestamp":"{ts}","cwd":"/Users/x/projects/demo","entrypoint":"cli","message":{{"id":"{id}","model":"claude-opus-5-5","content":[{{"type":"text","text":"x"}}],"usage":{{"input_tokens":1,"output_tokens":{out}}}}}}}"#
        ) + "\n"
    }

    fn append(p: &Path, s: &str) {
        let mut f = fs::OpenOptions::new().create(true).append(true).open(p).unwrap();
        f.write_all(s.as_bytes()).unwrap();
    }

    /// File identity must survive growth (a size-derived identity would
    /// reset the read offset on every append) and differ between files.
    #[test]
    fn ino_is_stable_across_growth_and_distinct_per_file() {
        let root = tmp("ino");
        let a = root.join("a.jsonl");
        let b = root.join("b.jsonl");
        append(&a, "x");
        append(&b, "y");
        #[cfg(windows)]
        let (ia, ib) = (ino(&a), ino(&b));
        #[cfg(not(windows))]
        let (ia, ib) = (ino(&fs::metadata(&a).unwrap()), ino(&fs::metadata(&b).unwrap()));
        assert!(ia != 0 && ib != 0, "identity lookup failed: {ia} {ib}");
        assert_ne!(ia, ib);
        append(&a, "more data here");
        #[cfg(windows)]
        let ia2 = ino(&a);
        #[cfg(not(windows))]
        let ia2 = ino(&fs::metadata(&a).unwrap());
        assert_eq!(ia, ia2, "identity changed when the file grew");
    }

    fn out_today(t: &Tailer) -> u64 {
        t.agg.days.values().map(|d| d.total().t.output).sum()
    }

    const NOW: &str = "2026-11-17T16:00:00Z";
    const START: &str = "2026-11-14T18:30:00Z";

    #[test]
    fn partial_line_is_deferred() {
        let root = tmp("partial");
        let f = root.join("-Users-x-projects-demo/s1.jsonl");
        let full = line("m1", "2026-11-17T15:00:00Z", 10);
        let (a, b) = full.split_at(40);
        append(&f, a);
        let mut t = Tailer::new(root.clone(), 330);
        let (ws, now) = (parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        t.full_scan(ws, now);
        assert_eq!(out_today(&t), 0);
        append(&f, b);
        t.full_scan(ws, now);
        assert_eq!(out_today(&t), 10);
        assert_eq!(t.sessions["s1"].cwd.as_deref(), Some("demo"));
        // Old sessions are forgotten once outside the window and untracked.
        t.sessions.insert("ancient".into(), SessionInfo { last: 1, ..Default::default() });
        t.prune_sessions(ws);
        assert!(t.sessions.contains_key("s1") && !t.sessions.contains_key("ancient"));
    }

    fn big_line(id: &str, ts: &str, w5m: u64, w1h: u64) -> String {
        format!(
            r#"{{"type":"assistant","timestamp":"{ts}","message":{{"id":"{id}","model":"claude-opus-5-5","content":[{{"type":"text","text":"x"}}],"usage":{{"input_tokens":1,"output_tokens":1,"cache_creation":{{"ephemeral_5m_input_tokens":{w5m},"ephemeral_1h_input_tokens":{w1h}}}}}}}}}"#
        ) + "\n"
    }

    fn cold_of(t: &Tailer, sid: &str) -> (u32, u64) {
        t.agg.days.values().filter_map(|d| d.sessions.get(sid)).fold((0, 0), |a, s| (a.0 + s.cold.n, a.1 + s.cold.tok))
    }

    #[test]
    fn cold_restarts_per_stream_and_cache() {
        let root = tmp("cold");
        let proj = root.join("-Users-x-projects-demo");
        let dir = proj.join("s1/subagents");
        fs::create_dir_all(&dir).unwrap();
        let main = proj.join("s1.jsonl");
        let sub = dir.join("agent-a.jsonl");
        // Main: first request (never cold), 10 min later big write (cold),
        // 1 min later big write (warm).
        append(&main, &big_line("a1", "2026-11-17T12:00:00Z", 90_000, 0));
        append(&main, &big_line("a2", "2026-11-17T12:10:00Z", 60_000, 0));
        append(&main, &big_line("a3", "2026-11-17T12:11:00Z", 70_000, 0));
        // Subagent has its own stream: its first request is not cold even
        // though the main stream was active a minute earlier.
        append(&sub, &big_line("b1", "2026-11-17T12:12:00Z", 90_000, 0));
        let (ws, now) = (parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(ws, now);
        assert_eq!(cold_of(&t, "s1"), (1, 60_000));
        // Survive a restart: a later request in the same files uses the
        // cached previous time (1h writes, 30 min idle is still warm).
        let js = serde_json::to_string(&t.to_cache()).unwrap();
        append(&main, &big_line("a4", "2026-11-17T12:41:00Z", 0, 80_000));
        append(&sub, &big_line("b2", "2026-11-17T12:40:00Z", 80_000, 0));
        let mut t2 = Tailer::new(root.clone(), 330);
        assert!(t2.restore(serde_json::from_str(&js).unwrap()));
        t2.full_scan(ws, now);
        // a4: 30 min after a3 with 1h writes, warm. b2: 28 min, 5m writes, cold.
        assert_eq!(cold_of(&t2, "s1"), (2, 140_000));
    }

    #[test]
    fn cold_start_reads_seven_days_and_keeps_detail_for_three() {
        let root = tmp("week");
        let f = root.join("-Users-x-projects-demo/s1.jsonl");
        // NOW is 17 Nov 16:00 UTC (21:30 IST). Lines on 17, 16, 15, 14, 13, 12, 11 Nov
        // (IST days) and one older than the week.
        let days = ["17", "16", "15", "14", "13", "12", "11", "10"];
        for (i, d) in days.iter().enumerate() {
            append(&f, &line(&format!("w{i}"), &format!("2026-11-{d}T10:00:00Z"), 10));
        }
        let now = parse_ts_ms(NOW).unwrap();
        let today = day_of(now, 330);
        let ws = day_start_ms(today - 6, 330);
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(ws, now);
        assert_eq!(t.agg.days.len(), 7, "the 10 Nov line is outside the week");
        for back in 0..7 {
            let d = &t.agg.days[&(today - back)];
            assert_eq!(d.total().t.output, 10);
            assert_eq!(d.sessions.len(), if back < 3 { 1 } else { 0 }, "day {back}");
        }
        // The cache stays valid through a restart and a later prune.
        let js = serde_json::to_string(&t.to_cache()).unwrap();
        let mut t2 = Tailer::new(root.clone(), 330);
        assert!(t2.restore(serde_json::from_str(&js).unwrap()));
        t2.agg.prune(today - 6, now, 330);
        assert_eq!(t2.agg.days.len(), 7);
        assert_eq!(t2.agg.seen.len(), 7);
    }

    #[test]
    fn weekly_limit_lines_go_to_their_own_list() {
        let root = tmp("weekly");
        let f = root.join("-Users-x-projects-demo/s1.jsonl");
        let lim = |kind: &str, ts: &str| {
            format!(
                r#"{{"type":"assistant","timestamp":"{ts}","isApiErrorMessage":true,"error":"rate_limit","quotaLimits":{{"rateLimitType":"{kind}"}},"message":{{"id":"x","model":"<synthetic>","usage":{{"input_tokens":0,"output_tokens":0}}}}}}"#
            ) + "\n"
        };
        append(&f, &lim("five_hour", "2026-11-17T10:00:00Z"));
        append(&f, &lim("seven_day", "2026-11-17T12:00:00Z"));
        let (ws, now) = (parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(ws, now);
        assert_eq!(t.agg.hits, vec![parse_ts_ms("2026-11-17T10:00:00Z").unwrap()]);
        assert_eq!(t.agg.week_hits, vec![parse_ts_ms("2026-11-17T12:00:00Z").unwrap()]);
    }

    #[test]
    fn cache_leaves_out_files_older_than_the_detail_window() {
        let root = tmp("quiet");
        let old = root.join("-Users-x-projects-demo/old.jsonl");
        let new = root.join("-Users-x-projects-demo/new.jsonl");
        append(&old, &line("o1", "2026-11-12T10:00:00Z", 10));
        append(&new, &line("n1", "2026-11-17T15:00:00Z", 20));
        let when = |ts: &str| std::time::UNIX_EPOCH + std::time::Duration::from_millis(parse_ts_ms(ts).unwrap() as u64);
        File::options().write(true).open(&old).unwrap().set_modified(when("2026-11-12T10:00:00Z")).unwrap();
        File::options().write(true).open(&new).unwrap().set_modified(when("2026-11-17T15:00:00Z")).unwrap();
        let now = parse_ts_ms(NOW).unwrap();
        let today = day_of(now, 330);
        let (ws, ds) = (day_start_ms(today - 6, 330), day_start_ms(today - 2, 330));
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(ws, now);
        t.prune_sessions(ds);
        assert_eq!(t.agg.days.len(), 2);
        let js = serde_json::to_string(&t.to_cache()).unwrap();
        let c: TailCache = serde_json::from_str(&js).unwrap();
        assert_eq!(c.files.len(), 1, "only the file written in the last three days is listed");
        assert_eq!(c.quiet_before, ds);
        assert_eq!(c.sessions.len(), 1);
        // Restored: the old file is not read again; the totals do not move.
        let mut t2 = Tailer::new(root.clone(), 330);
        assert!(t2.restore(c));
        t2.full_scan(ws, now);
        assert_eq!(t2.files.len(), 1);
        assert_eq!(out_today(&t2), 30);
        // Written to again, it is read from the start: the old line is
        // deduped and only the new one counts.
        append(&old, &line("o2", "2026-11-17T15:30:00Z", 5));
        t2.full_scan(ws, now);
        assert_eq!(out_today(&t2), 35);
        assert_eq!(t2.agg.days[&(today - 5)].models["claude-opus-5-5"].n, 1);
    }

    #[test]
    fn truncated_file_resets() {
        let root = tmp("trunc");
        let f = root.join("-Users-x-projects-demo/s1.jsonl");
        append(&f, &line("m1", "2026-11-17T15:00:00Z", 10));
        append(&f, &line("m2", "2026-11-17T15:01:00Z", 20));
        let mut t = Tailer::new(root.clone(), 330);
        let (ws, now) = (parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        t.full_scan(ws, now);
        assert_eq!(out_today(&t), 30);
        // Rewrite shorter, with one old and one new message.
        fs::write(&f, line("m1", "2026-11-17T15:00:00Z", 10) + &line("m3", "2026-11-17T15:02:00Z", 5)).unwrap();
        t.full_scan(ws, now);
        assert_eq!(out_today(&t), 35);
    }

    #[test]
    fn split_message_counted_once() {
        let root = tmp("split");
        let f = root.join("-Users-x-projects-demo/s1.jsonl");
        for _ in 0..3 {
            append(&f, &line("m1", "2026-11-17T15:00:00Z", 7));
        }
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        assert_eq!(out_today(&t), 7);
    }

    #[test]
    fn subagent_file_attributes_to_parent() {
        let root = tmp("sub");
        let dir = root.join("-Users-x-projects-demo/s1/subagents");
        fs::create_dir_all(&dir).unwrap();
        append(&root.join("-Users-x-projects-demo/s1.jsonl"), &line("m1", "2026-11-17T15:00:00Z", 1));
        append(&dir.join("agent-abc.jsonl"), &line("m2", "2026-11-17T15:00:30Z", 100));
        fs::write(dir.join("agent-abc.meta.json"), r#"{"agentType":"Explore","description":"x"}"#).unwrap();
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        let d = t.agg.days.values().next().unwrap();
        assert_eq!(d.sessions.len(), 1);
        assert_eq!(d.sessions["s1"].sub.t.output, 100);
        assert_eq!(d.subs["s1"]["Explore|claude-opus-5-5"], 1);
    }

    #[test]
    fn lines_outside_window_are_ignored() {
        let root = tmp("window");
        let f = root.join("-Users-x-projects-demo/s1.jsonl");
        append(&f, &line("old", "2026-11-10T15:00:00Z", 99));
        append(&f, &line("new", "2026-11-17T15:00:00Z", 1));
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        assert_eq!(out_today(&t), 1);
    }

    #[test]
    fn poll_tracked_finds_new_files_by_folder_change() {
        let root = tmp("tracked");
        let proj = root.join("-Users-x-projects-demo");
        append(&proj.join("s1.jsonl"), &line("m1", "2026-11-17T15:00:00Z", 1));
        let (ws, now) = (parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(ws, now);
        std::thread::sleep(std::time::Duration::from_millis(20));
        // A new session file, and a subagent folder for the first session.
        append(&proj.join("s2.jsonl"), &line("m2", "2026-11-17T15:01:00Z", 10));
        fs::create_dir_all(proj.join("s1/subagents")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        assert!(t.poll_tracked(ws, now));
        assert_eq!(out_today(&t), 11);
        std::thread::sleep(std::time::Duration::from_millis(20));
        append(&proj.join("s1/subagents/agent-a.jsonl"), &line("m3", "2026-11-17T15:02:00Z", 100));
        assert!(t.poll_tracked(ws, now));
        assert_eq!(out_today(&t), 111);
        // Nothing new: nothing changes.
        assert!(!t.poll_tracked(ws, now));
    }

    #[test]
    fn cache_round_trip_resumes_offsets() {
        let root = tmp("cache");
        let f = root.join("-Users-x-projects-demo/s1.jsonl");
        append(&f, &line("m1", "2026-11-17T15:00:00Z", 10));
        let (ws, now) = (parse_ts_ms(START).unwrap(), parse_ts_ms(NOW).unwrap());
        let mut t = Tailer::new(root.clone(), 330);
        t.full_scan(ws, now);
        let js = serde_json::to_string(&t.to_cache()).unwrap();
        append(&f, &line("m2", "2026-11-17T15:01:00Z", 5));
        let mut t2 = Tailer::new(root.clone(), 330);
        assert!(t2.restore(serde_json::from_str(&js).unwrap()));
        t2.full_scan(ws, now);
        assert_eq!(out_today(&t2), 15);
        // A cache written with another UTC offset is refused.
        let mut t3 = Tailer::new(root.clone(), 0);
        assert!(!t3.restore(serde_json::from_str(&js).unwrap()));
    }
}
