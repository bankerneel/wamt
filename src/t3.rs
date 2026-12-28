//! Read-only access to T3 Code's state database (`statev2.sqlite`).
//!
//! T3's schema is internal and undocumented, so every query lives here and
//! `schema_problems` checks the tables and columns we depend on. Queries only
//! return ids, titles, statuses, timestamps, model ids, tool names and
//! numbers, as well as recorded pull request metadata. Message text, tool
//! inputs and outputs never leave SQLite.
//! Each poll runs inside one short read transaction so T3's WAL checkpoints
//! are never held back for long. The worker also closes the connection
//! between polls (`close`, then `reopen`): on Windows an open SQLite handle
//! stops anyone from renaming or deleting the database, and a read-only
//! observer must never stop T3 or a backup tool from replacing its file.

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use crate::timeutil::{iso_ms, parse_ts_ms, MS_PER_MIN};

const LIVE_RUN_STATUSES: &str = "('queued','preparing','starting','running','waiting')";
const LAUNCH_TOOLS: &str = "('mcp__t3-code__t3_thread_launch','mcp__t3-code__create_threads')";
const STEP_SKIP: &str = "('checkpoint','system_notice','notification')";

/// Tables and columns wamt relies on.
const REQUIRED: &[(&str, &[&str])] = &[
    ("orchestration_events", &["sequence", "event_type", "stream_id", "occurred_at", "payload_json"]),
    (
        "orchestration_v2_projection_threads",
        &["thread_id", "project_id", "title", "created_at", "updated_at", "archived_at", "deleted_at", "payload_json", "default_provider", "provider_instance_id"],
    ),
    ("projection_projects", &["project_id", "title"]),
    ("orchestration_v2_projection_runs", &["run_id", "thread_id", "ordinal", "status", "requested_at", "completed_at", "payload_json"]),
    ("orchestration_v2_projection_run_attempts", &["thread_id", "payload_json"]),
    ("orchestration_v2_projection_turn_items", &["thread_id", "run_id", "ordinal", "type", "status", "updated_at", "payload_json"]),
    (
        "orchestration_v2_projection_subagents",
        &["subagent_id", "thread_id", "run_id", "child_thread_id", "origin", "status", "started_at", "completed_at", "updated_at", "payload_json"],
    ),
    ("orchestration_v2_projection_provider_turns", &["thread_id", "started_at", "completed_at", "status", "payload_json"]),
    ("orchestration_v2_projection_runtime_requests", &["thread_id", "kind", "status", "created_at"]),
];

/// An approval T3 waits for, by its ids.
pub struct PendingApproval {
    pub request: String,
    pub item: String,
    pub since: Option<i64>,
}

/// A project control mode can start a task in.
pub struct LaunchProject {
    pub id: String,
    pub title: String,
    /// New tasks here start in a worktree of their own.
    pub worktree: bool,
    /// T3's own model selection record, passed back as it is.
    pub model: Option<serde_json::Value>,
}

/// One thread's title, project name and model.
pub type ThreadHeading = (String, Option<String>, Option<String>);

#[derive(Clone, Debug, Default, Serialize)]
pub struct Pr {
    pub n: i64,
    pub repo: String,
    pub linked: i64,
    pub state: Option<String>,
    pub title: Option<String>,
    pub draft: bool,
    pub checks: Option<String>,
    pub review: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<i64>,
    #[serde(skip)]
    pub(crate) first_linked: Option<i64>,
    #[serde(skip)]
    pub(crate) snapshot_at: Option<i64>,
    #[serde(skip)]
    pub(crate) has_snapshot: bool,
}

impl Pr {
    pub fn is_open(&self) -> bool {
        self.state.as_deref().is_some_and(|state| state.eq_ignore_ascii_case("open"))
    }

    pub(crate) fn snapshot_rank(&self) -> (bool, bool, Option<i64>) {
        (self.state.is_some(), self.has_snapshot, self.snapshot_at)
    }
}

fn recorded_pr_url(url: String) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || url.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '"' | '\'' | '<' | '>' | '`'))
    {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    let port = if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, suffix) = bracketed.split_once(']')?;
        host.parse::<std::net::Ipv6Addr>().ok()?;
        suffix
    } else {
        let host = authority.split(':').next()?;
        let mut labels = host.strip_suffix('.').unwrap_or(host).split('.');
        if !labels.all(|label| {
            !label.is_empty() && !label.starts_with('-') && !label.ends_with('-')
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }) {
            return None;
        }
        &authority[host.len()..]
    };
    if !port.is_empty() {
        let port = port.strip_prefix(':')?;
        if !port.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        port.parse::<u16>().ok()?;
    }
    Some(url)
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ThreadMeta {
    pub id: String,
    pub title: String,
    pub project: Option<String>,
    /// Lineage parent (T3 subagent threads).
    pub parent: Option<String>,
    pub rel: Option<String>,
    /// The thread whose `t3_thread_launch` / `create_threads` call created this one.
    pub launcher: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub fast: bool,
    pub source: Option<String>,
    pub provider: String,
    /// The provider instance behind `provider` (for example a second
    /// Antigravity instance), when T3 records one.
    pub instance: Option<String>,
    pub created: i64,
    pub updated: i64,
    pub archived: bool,
    pub settled: Option<i64>,
    pub snoozed_until: Option<i64>,
    pub reset_at: Option<i64>,
    pub branch: Option<String>,
    pub prs: Vec<Pr>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Step {
    pub label: String,
    /// tool, think, write, wait, agent, error, other
    pub kind: &'static str,
    pub since: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct ActiveRun {
    pub run: String,
    pub thread: String,
    pub ordinal: i64,
    pub status: String,
    pub requested: i64,
    pub started: Option<i64>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub delegated: bool,
    pub step: Option<Step>,
    pub tools: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Subagent {
    pub id: String,
    pub thread: String,
    pub run: Option<String>,
    pub child: Option<String>,
    pub origin: String,
    pub status: String,
    pub model: Option<String>,
    pub title: Option<String>,
    pub started: Option<i64>,
    pub completed: Option<i64>,
    pub updated: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Ctx {
    pub used: i64,
    pub max: i64,
    pub cache_exp: Option<i64>,
    pub model: Option<String>,
    pub at: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct RunRow {
    pub thread: String,
    pub status: String,
    pub requested: i64,
    pub started: Option<i64>,
    pub completed: Option<i64>,
    pub model: Option<String>,
    pub delegated: bool,
}

pub struct RunOutcome {
    pub ordinal: i64,
    pub ended: i64,
    pub failed: bool,
}

/// One run of a thread, for the drill-down.
#[derive(Clone, Debug, Serialize)]
pub struct ThreadRun {
    pub n: i64,
    pub status: String,
    pub requested: i64,
    pub started: Option<i64>,
    pub completed: Option<i64>,
    pub model: Option<String>,
    pub delegated: bool,
}

/// Counts only: what one thread did inside a time range.
#[derive(Clone, Debug, Default, Serialize)]
pub struct ThreadDetail {
    pub runs: Vec<ThreadRun>,
    /// Tool name -> calls, biggest first.
    pub tools: Vec<(String, i64)>,
    /// Turn-item type -> items, biggest first.
    pub items: Vec<(String, i64)>,
    pub subs: Vec<Subagent>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Waiting {
    pub thread: String,
    pub kind: String,
    pub since: i64,
}

/// One run of a thread as a bar on the day timeline. Times are clamped to the
/// requested day, and `to` is `now` for a still-open run.
#[derive(Clone, Debug, Serialize)]
pub struct TimelineRun {
    pub n: i64,
    pub status: String,
    pub at: i64,
    pub to: i64,
    pub model: Option<String>,
}

/// A hatched period where a thread waited on the user: an approval or link
/// request, or a run whose status is "waiting".
#[derive(Clone, Debug, Serialize)]
pub struct TimelineWait {
    pub at: i64,
    pub to: i64,
    pub kind: &'static str,
}

/// One T3 thread's lane for a day. Only ids, titles, statuses, models and
/// times are read; no tool input, output or message text is selected.
#[derive(Clone, Debug, Serialize)]
pub struct TimelineLane {
    pub thread: String,
    pub title: String,
    /// Lineage parent, used by the page to indent a lane under its parent.
    pub parent: Option<String>,
    pub model: Option<String>,
    pub runs: Vec<TimelineRun>,
    pub waits: Vec<TimelineWait>,
    /// Busy milliseconds inside the day, used to rank lanes.
    pub score: i64,
    /// Last activity inside the day, a tie-breaker for ranking.
    pub last: i64,
}

/// One row of T3's event log, reduced to safe fields.
#[derive(Clone, Debug, Default)]
pub struct Ev {
    pub seq: i64,
    pub ts: i64,
    pub kind: String,
    pub thread: String,
    pub status: Option<String>,
    pub id: Option<String>,
    pub item_type: Option<String>,
    pub tool: Option<String>,
    pub model: Option<String>,
    pub title: Option<String>,
    pub started: Option<i64>,
    pub completed: Option<i64>,
    pub ordinal: Option<i64>,
    pub pr_num: Option<i64>,
    pub pr_repo: Option<String>,
}

#[derive(Default)]
pub struct LineageUsage {
    pub total: i64,
    pub turns: i64,
    pub unavailable: i64,
    pub today: i64,
}

pub struct T3 {
    /// None between polls of the worker (see `close` and `reopen`).
    conn: Option<Link>,
    path: PathBuf,
    pub threads: HashMap<String, ThreadMeta>,
    /// launched thread -> launcher thread
    pub launch: HashMap<String, String>,
    /// mcp-created threads already searched for a launcher.
    pub launch_checked: HashSet<String>,
    pending_launch: Vec<(String, i64, i64)>,
    pub session_thread: HashMap<String, String>,
    pub last_seq: i64,
}

fn ts(s: Option<String>) -> Option<i64> {
    s.as_deref().and_then(parse_ts_ms)
}

/// Database paths this process has open through SQLite, and how many
/// connections each has. On Linux and macOS, SQLite's locks belong to the
/// process: closing any plain file handle on the database or its `-shm` file
/// drops the locks of every connection in it. `FileStamp::of` therefore never
/// opens those files while a connection here is using them.
static IN_USE: Mutex<BTreeMap<PathBuf, usize>> = Mutex::new(BTreeMap::new());

fn in_use() -> MutexGuard<'static, BTreeMap<PathBuf, usize>> {
    IN_USE.lock().unwrap_or_else(|e| e.into_inner())
}

/// One connection counted in `IN_USE`, from before it opens until it closed.
struct InUse(PathBuf);

impl InUse {
    fn new(db: &Path) -> InUse {
        *in_use().entry(db.to_path_buf()).or_default() += 1;
        InUse(db.to_path_buf())
    }
}

impl Drop for InUse {
    fn drop(&mut self) {
        let mut open = in_use();
        if let Some(n) = open.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                open.remove(&self.0);
            }
        }
    }
}

/// A connection and its count. Fields drop in order: the connection first.
struct Link {
    conn: Connection,
    _in_use: InUse,
}

/// The open connection, or SQLITE_MISUSE when `close` dropped it. Takes the
/// field, not `self`, so a statement can borrow it while other fields change.
fn live(link: &Option<Link>) -> rusqlite::Result<&Connection> {
    link.as_ref().map(|l| &l.conn).ok_or_else(|| {
        rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_MISUSE),
            Some("T3 connection is closed".into()),
        )
    })
}

/// True for SQLite's "another connection holds the lock" errors, which pass
/// once the writer finishes.
pub fn is_busy(e: &rusqlite::Error) -> bool {
    matches!(
        e.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

/// What the files of the database look like from outside, read without
/// SQLite. `identity` names the file itself (it changes when another file is
/// renamed over the path); `version` changes on every commit by any process.
///
/// `PRAGMA data_version` gives that signal only while one connection stays
/// open, and the worker reopens its connection on every poll. So `version`
/// hashes what a commit always moves: the sizes and modification times of
/// the database and its WAL, the database header's change counter (bytes 24
/// to 28, bumped by each commit without a WAL) and the WAL-index header at
/// the start of the `-shm` file (frame count and checksum, rewritten by each
/// WAL commit even when the WAL is reused in place). Both formats are fixed
/// by SQLite's file format documents. Files are opened with full sharing for
/// a few bytes, so a rename by T3 or a backup tool is never blocked.
///
/// While a connection of this process is using the database, its files are
/// not opened (see `IN_USE`) and `version` is a new value every time. That
/// reads as a change, which costs one extra check and never misses a commit.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FileStamp {
    pub identity: u64,
    pub version: u64,
}

/// The first bytes of a file, or None when it cannot be read.
fn prefix(path: &Path, n: usize) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::with_capacity(n);
    std::fs::File::open(path).ok()?.take(n as u64).read_to_end(&mut out).ok()?;
    Some(out)
}

impl FileStamp {
    /// None when the database is missing.
    pub fn of(db: &Path) -> Option<FileStamp> {
        let meta = std::fs::metadata(db).ok()?;
        #[cfg(unix)]
        let identity = crate::tail::ino(&meta);
        #[cfg(windows)]
        let identity = crate::tail::ino(db);
        let beside = |suffix: &str| {
            let mut p = db.as_os_str().to_owned();
            p.push(suffix);
            PathBuf::from(p)
        };
        let shape = |m: std::fs::Metadata| (m.len(), m.modified().ok());
        let mut h = std::hash::DefaultHasher::new();
        shape(meta).hash(&mut h);
        // Held while the files are open, so no connection starts meanwhile.
        let open = in_use();
        if open.contains_key(db) {
            static UNREAD: AtomicU64 = AtomicU64::new(0);
            ("unread", UNREAD.fetch_add(1, Ordering::Relaxed)).hash(&mut h);
            return Some(FileStamp { identity, version: h.finish() });
        }
        prefix(db, 28).map(|b| b.get(24..).map(<[u8]>::to_vec)).hash(&mut h);
        std::fs::metadata(beside("-wal")).ok().map(shape).hash(&mut h);
        prefix(&beside("-shm"), 48).hash(&mut h);
        Some(FileStamp { identity, version: h.finish() })
    }
}

/// Why the database could not be opened: a short reason without the path
/// (the worker logs the path itself), and whether a writer's lock caused it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenError {
    pub reason: String,
    /// Another connection held the lock past the busy timeout; it passes.
    pub busy: bool,
}

impl OpenError {
    fn missing() -> OpenError {
        OpenError { reason: "database file not found".into(), busy: false }
    }
}

impl From<rusqlite::Error> for OpenError {
    fn from(e: rusqlite::Error) -> Self {
        // For a file that cannot be opened, the message carries the full path.
        let reason = match e.sqlite_error_code() {
            Some(rusqlite::ErrorCode::CannotOpen) => "database file cannot be opened".into(),
            _ => e.to_string(),
        };
        OpenError { busy: is_busy(&e), reason }
    }
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason)
    }
}

/// Opens one read-only connection. The first read of the schema happens
/// here, so a held lock can surface here as well as in a later query.
fn connect(db: &Path) -> Result<Link, OpenError> {
    if !db.exists() {
        return Err(OpenError::missing());
    }
    let uri = format!("file:{}?mode=ro", uri_path(db));
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let _in_use = InUse::new(db);
    let conn = Connection::open_with_flags(&uri, flags)?;
    conn.busy_timeout(Duration::from_millis(2000))?;
    // Keep our own footprint small: 512 KiB page cache, no mmap.
    conn.execute_batch("PRAGMA cache_size=-512; PRAGMA mmap_size=0; PRAGMA query_only=1; PRAGMA temp_store=MEMORY;")?;
    conn.set_prepared_statement_cache_capacity(48);
    Ok(Link { conn, _in_use })
}

/// The desktop app uses this public identifier in its thread links.
pub fn environment_id(db: &Path) -> Option<String> {
    let path = db.parent()?.join("environment-id");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 128 {
        return None;
    }
    let raw = std::fs::read_to_string(path).ok()?;
    let id = raw.trim();
    (!id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
        .then(|| id.to_string())
}

fn uri_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    let mut out = String::with_capacity(s.len() + 16);
    for c in s.chars() {
        match c {
            '%' => out.push_str("%25"),
            '?' => out.push_str("%3f"),
            '#' => out.push_str("%23"),
            ' ' => out.push_str("%20"),
            // SQLite URI filenames use '/' separators, so convert on
            // Windows. A UNC path then starts with "//", which SQLite
            // would read as an authority ("file://server/share" is
            // rejected); the extra slash below keeps the authority empty
            // ("file:////server/share").
            '\\' if cfg!(windows) => out.push('/'),
            _ => out.push(c),
        }
    }
    if cfg!(windows) && out.starts_with("//") {
        format!("/{out}")
    } else {
        out
    }
}

/// Short, human label for a T3 tool name. `mcp__t3-code__t3_thread_send`
/// becomes `t3 thread_send`; plain tools (Read, Bash) stay as they are.
pub fn short_tool(name: &str) -> String {
    let Some(rest) = name.strip_prefix("mcp__") else { return name.to_string() };
    let mut parts = rest.splitn(2, "__");
    let server = parts.next().unwrap_or("");
    let tool = parts.next().unwrap_or("");
    let server = if let Some(p) = server.strip_prefix("plugin_") {
        p.split('_').next().unwrap_or(p)
    } else if let Some(p) = server.strip_prefix("claude_ai_") {
        p
    } else {
        server
    };
    let server = server.strip_suffix("-code").unwrap_or(server);
    let tool = tool.strip_prefix(&format!("{server}_")).unwrap_or(tool);
    format!("{server} {tool}")
}

/// What a turn item says about the current step.
pub fn step_of(item_type: &str, tool: Option<&str>, status: &str) -> (String, &'static str) {
    let finished = matches!(status, "completed" | "failed" | "interrupted" | "cancelled");
    let (label, kind): (String, &'static str) = match item_type {
        "command_execution" => ("Bash".into(), "tool"),
        "dynamic_tool" => (tool.map(short_tool).unwrap_or_else(|| "tool".into()), "tool"),
        "file_change" => ("Edit".into(), "tool"),
        "web_search" => ("WebSearch".into(), "tool"),
        "subagent" => ("Subagent".into(), "agent"),
        "reasoning" => ("thinking".into(), "think"),
        "assistant_message" => ("writing".into(), "write"),
        "user_message" => ("reading prompt".into(), "other"),
        "approval_request" => ("needs approval".into(), "wait"),
        "link_request" => ("needs a link".into(), "wait"),
        "error" => ("error".into(), "error"),
        other => (other.replace('_', " "), "other"),
    };
    // A finished tool means the model is working on its result.
    if finished && matches!(kind, "tool" | "agent") {
        return ("thinking".into(), "think");
    }
    (label, kind)
}

impl T3 {
    pub fn open(db: &Path) -> Result<T3, OpenError> {
        let conn = connect(db)?;
        Ok(T3 {
            conn: Some(conn),
            path: db.to_path_buf(),
            threads: HashMap::new(),
            launch: HashMap::new(),
            launch_checked: HashSet::new(),
            pending_launch: Vec::new(),
            session_thread: HashMap::new(),
            last_seq: 0,
        })
    }

    /// Drops the connection and every file handle SQLite holds (database,
    /// WAL and shared memory). The in-memory state stays; `reopen` connects
    /// again. Queries in between fail with SQLITE_MISUSE.
    pub fn close(&mut self) {
        self.conn = None;
    }

    /// Connects again after `close`; does nothing while connected.
    pub fn reopen(&mut self) -> Result<(), OpenError> {
        if self.conn.is_none() {
            self.conn = Some(connect(&self.path)?);
        }
        Ok(())
    }

    /// The database's file stamp, read without SQLite (see `FileStamp`).
    pub fn stamp(&self) -> Option<FileStamp> {
        FileStamp::of(&self.path)
    }

    pub fn begin(&self) -> rusqlite::Result<()> {
        live(&self.conn)?.execute_batch("BEGIN")
    }

    pub fn end(&self) {
        if let Some(link) = &self.conn {
            let _ = link.conn.execute_batch("COMMIT");
        }
    }

    /// Missing tables or columns, as readable strings. Empty means all good.
    pub fn schema_problems(&self) -> Vec<String> {
        let conn = match live(&self.conn) {
            Ok(conn) => conn,
            Err(e) => return vec![e.to_string()],
        };
        let mut out = Vec::new();
        for (table, cols) in REQUIRED {
            let have: HashSet<String> = match conn.prepare("SELECT name FROM pragma_table_info(?1)") {
                Ok(mut st) => st
                    .query_map([table], |r| r.get::<_, String>(0))
                    .map(|rows| rows.flatten().collect())
                    .unwrap_or_default(),
                Err(e) => {
                    out.push(format!("{table}: {e}"));
                    continue;
                }
            };
            if have.is_empty() {
                out.push(format!("table {table} is missing"));
                continue;
            }
            for c in *cols {
                if !have.contains(*c) {
                    out.push(format!("{table}.{c} is missing"));
                }
            }
        }
        out
    }

    /// Payload keys we rely on, checked on recent rows. A table with rows
    /// but none carrying the key means T3 renamed it: the numbers built on
    /// it would be wrong, so this is reported instead of silently zeroed.
    pub fn json_drift(&self) -> Vec<String> {
        const PROBES: &[(&str, &str, &str)] = &[
            ("orchestration_v2_projection_threads", "$.modelSelection.model", "1"),
            ("orchestration_v2_projection_run_attempts", "$.nativeThreadId", "1"),
            ("orchestration_v2_projection_provider_turns", "$.tokenUsage.maxTokens", "status = 'completed'"),
            ("orchestration_v2_projection_subagents", "$.model", "1"),
            ("orchestration_v2_projection_turn_items", "$.toolName", "type = 'dynamic_tool'"),
            ("orchestration_v2_projection_runs", "$.startedAt", "status = 'completed'"),
        ];
        let conn = match live(&self.conn) {
            Ok(conn) => conn,
            Err(e) => return vec![e.to_string()],
        };
        let mut out = Vec::new();
        for (table, key, filter) in PROBES {
            let sql = format!(
                "SELECT count(*), count(json_extract(payload_json, '{key}'))
                 FROM (SELECT payload_json FROM {table} WHERE {filter} ORDER BY rowid DESC LIMIT 20)"
            );
            match conn.query_row(&sql, [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))) {
                Ok((rows, with_key)) if rows > 0 && with_key == 0 => out.push(format!("{table} rows no longer carry {key}")),
                Ok(_) => {}
                Err(e) => out.push(format!("{table}: {e}")),
            }
        }
        out
    }

    pub fn max_seq(&self) -> rusqlite::Result<i64> {
        live(&self.conn)?
            .prepare_cached("SELECT coalesce(max(sequence), 0) FROM orchestration_events")?
            .query_row([], |r| r.get(0))
    }

    /// Changes when another connection commits, including projection-only
    /// writes, but only while this connection stays open. The worker
    /// reopens on every poll and uses `FileStamp` instead.
    #[cfg(test)]
    pub fn data_version(&self) -> rusqlite::Result<i64> {
        live(&self.conn)?.query_row("PRAGMA data_version", [], |r| r.get(0))
    }

    /// Loads all threads, or one thread when `only` is set.
    pub fn load_threads(&mut self, only: Option<&str>) -> rusqlite::Result<()> {
        let sql = "SELECT t.thread_id, t.title, p.title, t.created_at, t.updated_at, t.archived_at, t.default_provider,
              json_extract(t.payload_json,'$.lineage.parentThreadId'),
              json_extract(t.payload_json,'$.lineage.relationshipToParent'),
              json_extract(t.payload_json,'$.modelSelection.model'),
              (SELECT json_extract(o.value,'$.value') FROM json_each(t.payload_json,'$.modelSelection.options') o
                 WHERE json_extract(o.value,'$.id')='effort'),
              (SELECT CAST(json_extract(o.value,'$.value') AS INTEGER) FROM json_each(t.payload_json,'$.modelSelection.options') o
                 WHERE json_extract(o.value,'$.id')='fastMode'),
              json_extract(t.payload_json,'$.creationSource'),
              json_extract(t.payload_json,'$.settledAt'),
              json_extract(t.payload_json,'$.snoozedUntil'),
              json_extract(t.payload_json,'$.limitRecovery.resetAt'),
              json_extract(t.payload_json,'$.branch'),
              t.provider_instance_id
            FROM orchestration_v2_projection_threads t
            LEFT JOIN projection_projects p ON p.project_id = t.project_id
            WHERE t.deleted_at IS NULL AND (?1 IS NULL OR t.thread_id = ?1)";
        let rows: Vec<ThreadMeta> = {
            let mut st = live(&self.conn)?.prepare_cached(sql)?;
            let it = st.query_map(params![only], |r| {
                Ok(ThreadMeta {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    project: r.get(2)?,
                    created: ts(r.get(3)?).unwrap_or(0),
                    updated: ts(r.get(4)?).unwrap_or(0),
                    archived: r.get::<_, Option<String>>(5)?.is_some(),
                    provider: r.get(6)?,
                    parent: r.get(7)?,
                    rel: r.get(8)?,
                    model: r.get(9)?,
                    effort: r.get::<_, Option<rusqlite::types::Value>>(10)?.and_then(|v| match v {
                        rusqlite::types::Value::Text(s) => Some(s),
                        _ => None,
                    }),
                    fast: r.get::<_, Option<i64>>(11)?.unwrap_or(0) != 0,
                    source: r.get(12)?,
                    settled: ts(r.get(13)?),
                    snoozed_until: ts(r.get(14)?),
                    reset_at: ts(r.get(15)?),
                    branch: r.get(16)?,
                    instance: r.get(17)?,
                    launcher: None,
                    prs: Vec::new(),
                })
            })?;
            it.collect::<rusqlite::Result<_>>()?
        };
        let prs_sql = "SELECT t.thread_id, json_extract(p.value,'$.number'), json_extract(p.value,'$.repository'),
              json_extract(p.value,'$.linkedAt'), json_extract(p.value,'$.snapshot.state'),
              json_extract(p.value,'$.snapshot.title'), json_extract(p.value,'$.snapshot.isDraft'),
              CASE json_type(p.value,'$.snapshot.checksState') WHEN 'text' THEN nullif(trim(json_extract(p.value,'$.snapshot.checksState')),'') END,
              CASE json_type(p.value,'$.snapshot.reviewDecision') WHEN 'text' THEN nullif(trim(json_extract(p.value,'$.snapshot.reviewDecision')),'') END,
              CASE json_type(p.value,'$.url') WHEN 'text' THEN json_extract(p.value,'$.url') END,
              CASE json_type(p.value,'$.snapshot.url') WHEN 'text' THEN json_extract(p.value,'$.snapshot.url') END,
              CASE json_type(p.value,'$.snapshot.updatedAt') WHEN 'text' THEN json_extract(p.value,'$.snapshot.updatedAt') END,
              coalesce(json_type(p.value,'$.snapshot') = 'object', 0),
              CASE json_type(p.value,'$.snapshot.mergedAt') WHEN 'text' THEN json_extract(p.value,'$.snapshot.mergedAt') END,
              CASE json_type(p.value,'$.mergedAt') WHEN 'text' THEN json_extract(p.value,'$.mergedAt') END
            FROM orchestration_v2_projection_threads t, json_each(t.payload_json,'$.pullRequests') p
            WHERE t.deleted_at IS NULL AND (?1 IS NULL OR t.thread_id = ?1) AND p.type = 'object'";
        let mut prs: HashMap<String, Vec<Pr>> = HashMap::new();
        {
            let mut st = live(&self.conn)?.prepare_cached(prs_sql)?;
            let it = st.query_map(params![only], |r| {
                let linked = ts(r.get(3)?);
                Ok((
                    r.get::<_, String>(0)?,
                    Pr {
                        n: r.get::<_, Option<i64>>(1)?.unwrap_or(0),
                        repo: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                        linked: linked.unwrap_or(0),
                        state: r.get(4)?,
                        title: r.get(5)?,
                        draft: r.get::<_, Option<i64>>(6)?.unwrap_or(0) != 0,
                        checks: r.get(7)?,
                        review: r.get(8)?,
                        url: r.get::<_, Option<String>>(9)?.and_then(recorded_pr_url)
                            .or(r.get::<_, Option<String>>(10)?.and_then(recorded_pr_url)),
                        merged_at: ts(r.get(13)?).or(ts(r.get(14)?)),
                        first_linked: linked,
                        snapshot_at: ts(r.get(11)?),
                        has_snapshot: r.get(12)?,
                    },
                ))
            })?;
            for row in it.flatten() {
                if row.1.n > 0 && !row.1.repo.trim().is_empty() {
                    prs.entry(row.0).or_default().push(row.1);
                }
            }
        }
        if only.is_none() {
            self.threads.clear();
        }
        for mut t in rows {
            let mut links = prs.remove(&t.id).unwrap_or_default();
            links.sort_by_key(|p| std::cmp::Reverse(p.linked));
            let mut seen = HashMap::new();
            for mut link in links {
                let next = t.prs.len();
                let index = *seen.entry((link.repo.clone(), link.n)).or_insert(next);
                if index == next {
                    t.prs.push(link);
                    continue;
                }
                let current = &mut t.prs[index];
                // Keep the latest link for existing activity counts and the
                // earliest recorded link for workspace attribution.
                let first = current.first_linked.into_iter().chain(link.first_linked).min();
                if link.snapshot_rank() > current.snapshot_rank() {
                    link.linked = current.linked;
                    link.url = link.url.or_else(|| current.url.take());
                    *current = link;
                } else if current.url.is_none() {
                    current.url = link.url;
                }
                current.first_linked = first;
            }
            t.launcher = self.launch.get(&t.id).cloned();
            self.threads.insert(t.id.clone(), t);
        }
        Ok(())
    }

    /// Maps Claude session ids (transcript file names) to T3 threads.
    pub fn load_sessions(&mut self) -> rusqlite::Result<()> {
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT DISTINCT json_extract(payload_json,'$.nativeThreadId'), thread_id
             FROM orchestration_v2_projection_run_attempts
             WHERE json_extract(payload_json,'$.nativeThreadId') IS NOT NULL",
        )?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for (s, t) in rows.flatten() {
            self.session_thread.insert(s, t);
        }
        Ok(())
    }

    /// Recorded token totals per thread from T3's provider turns: for every
    /// turn, main-agent input (fresh + cached + created) plus output, plus
    /// the auxiliary `otherUsage` bucket Claude turns sometimes carry.
    /// Returns thread id -> (tokens, turns with numbers, turns T3 reports
    /// as unavailable). Numbers only; no message text is selected.
    pub fn lineage_tokens(&self, day_start: i64, day_end: i64, thread: Option<&str>) -> rusqlite::Result<HashMap<String, LineageUsage>> {
        // The full refresh reads every turn. A sequential pass avoids touching
        // the same pages repeatedly in index order with the small SQLite cache.
        let source = if thread.is_some() { "WHERE thread_id = ?3" } else { "NOT INDEXED" };
        let sql = format!("WITH turns AS (
            SELECT thread_id,
                coalesce(json_extract(payload_json,'$.turnTokenUsage.inputTokens'),0)
                + coalesce(json_extract(payload_json,'$.turnTokenUsage.outputTokens'),0)
                + coalesce(json_extract(payload_json,'$.turnTokenUsage.otherUsage.inputTokens'),0)
                + coalesce(json_extract(payload_json,'$.turnTokenUsage.otherUsage.outputTokens'),0) AS tokens,
                json_extract(payload_json,'$.turnTokenUsage.inputTokens') IS NOT NULL AS recorded,
                json_extract(payload_json,'$.turnTokenUsage.usageStatus') = 'unavailable' AS unavailable,
                unixepoch(coalesce(completed_at,started_at)) AS at
            FROM orchestration_v2_projection_provider_turns {source}
          )
          SELECT thread_id, tokens, recorded, coalesce(unavailable,0),
              CASE WHEN at >= ?1 AND at < ?2 THEN tokens ELSE 0 END
          FROM turns");
        let (start, end) = (day_start / 1000, day_end / 1000);
        let mut bindings: Vec<&dyn rusqlite::ToSql> = vec![&start, &end];
        if thread.is_some() { bindings.push(&thread); }
        let mut st = live(&self.conn)?.prepare_cached(&sql)?;
        // Keep only per-thread counters. SQLite does not need a temporary
        // GROUP BY table containing a row for every provider turn.
        let mut totals: HashMap<String, LineageUsage> = HashMap::new();
        let mut rows = st.query(bindings.as_slice())?;
        while let Some(row) = rows.next()? {
            let thread_id = row.get_ref(0)?.as_str().map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
            })?;
            let usage = match totals.get_mut(thread_id) {
                Some(usage) => usage,
                None => totals.entry(thread_id.to_owned()).or_default(),
            };
            usage.total = usage.total.saturating_add(row.get(1)?);
            usage.turns += row.get::<_, i64>(2)?;
            usage.unavailable += row.get::<_, i64>(3)?;
            usage.today = usage.today.saturating_add(row.get(4)?);
        }
        Ok(totals)
    }

    pub fn project_names(&self) -> rusqlite::Result<Vec<String>> {
        let mut st = live(&self.conn)?.prepare_cached("SELECT DISTINCT title FROM projection_projects WHERE title IS NOT NULL ORDER BY title")?;
        let rows = st.query_map([], |r| r.get(0))?;
        rows.collect()
    }

    /// Returns only a known failure category. Provider messages can contain
    /// workspace paths or prompts and never leave the database.
    pub fn failure_class(&self, thread: &str, ordinal: i64) -> rusqlite::Result<Option<&'static str>> {
        let value: Option<String> = live(&self.conn)?.prepare_cached(
            "SELECT json_extract(i.payload_json,'$.failure.class')
             FROM orchestration_v2_projection_turn_items i
             JOIN orchestration_v2_projection_runs r ON r.run_id=i.run_id
             WHERE i.thread_id=?1 AND r.thread_id=?1 AND r.ordinal=?2
               AND i.type='error' AND i.status='failed'
             ORDER BY i.updated_at DESC, i.ordinal DESC LIMIT 1",
        )?.query_row(params![thread, ordinal], |row| row.get(0)).optional()?.flatten();
        Ok(match value.as_deref() {
            Some("provider_error") => Some("provider_error"),
            Some("usage_limit") => Some("usage_limit"),
            _ => None,
        })
    }

    /// One full pass matching launched thread ids inside launch tool items.
    /// Reads most of the database once (about 2 s); the result is cached.
    pub fn full_launch_scan(&mut self) -> rusqlite::Result<usize> {
        let sql = format!(
            "SELECT li.thread_id, t.thread_id
             FROM orchestration_v2_projection_turn_items li
             JOIN orchestration_v2_projection_threads s ON s.thread_id = li.thread_id
             JOIN orchestration_v2_projection_threads t
               ON t.thread_id <> li.thread_id AND instr(li.payload_json, t.thread_id) > 0
             WHERE li.type = 'dynamic_tool' AND json_extract(li.payload_json,'$.toolName') IN {LAUNCH_TOOLS}
               -- A launcher is older than what it launched, and the call
               -- happens around the moment the new thread is created.
               AND t.created_at >= s.created_at
               AND abs(julianday(li.updated_at) - julianday(t.created_at)) < 0.02
             ORDER BY li.updated_at"
        );
        let mut st = live(&self.conn)?.prepare(&sql)?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut n = 0;
        for (launcher, child) in rows.flatten() {
            if let std::collections::hash_map::Entry::Vacant(slot) = self.launch.entry(child) {
                slot.insert(launcher);
                n += 1;
            }
        }
        for t in self.threads.values() {
            if t.source.as_deref() == Some("mcp") {
                self.launch_checked.insert(t.id.clone());
            }
        }
        Ok(n)
    }

    /// Queue a newly created thread for a launcher search.
    pub fn note_created(&mut self, thread: &str, seq: i64, now: i64) {
        if !self.launch.contains_key(thread) && !self.launch_checked.contains(thread) {
            self.pending_launch.push((thread.to_string(), seq, now));
        }
    }

    /// Looks for launchers of recently created threads in the event log.
    /// Returns true when a link was found.
    pub fn resolve_launches(&mut self, now: i64) -> bool {
        if self.pending_launch.is_empty() {
            return false;
        }
        let sql = format!(
            "SELECT stream_id FROM orchestration_events
             WHERE sequence > ?1 AND event_type = 'turn-item.updated' AND stream_id <> ?2
               AND instr(payload_json, ?2) > 0
               AND json_extract(payload_json,'$.toolName') IN {LAUNCH_TOOLS}
             ORDER BY sequence LIMIT 1"
        );
        let pending = std::mem::take(&mut self.pending_launch);
        let mut found = false;
        for (thread, seq, first) in pending {
            let hit: Option<String> = live(&self.conn)
                .and_then(|conn| conn.prepare_cached(&sql))
                .and_then(|mut st| st.query_row(params![seq - 500, thread], |r| r.get(0)).optional())
                .unwrap_or(None);
            match hit {
                Some(l) => {
                    if let Some(t) = self.threads.get_mut(&thread) {
                        t.launcher = Some(l.clone());
                    }
                    self.launch.insert(thread.clone(), l);
                    self.launch_checked.insert(thread);
                    found = true;
                }
                None if now - first > 5 * MS_PER_MIN => {
                    self.launch_checked.insert(thread);
                }
                None => self.pending_launch.push((thread, seq, first)),
            }
        }
        found
    }

    /// New event rows since the last call, reduced to safe fields.
    pub fn events_since(&mut self, from_seq: i64, limit: i64) -> rusqlite::Result<Vec<Ev>> {
        let sql = "SELECT sequence, event_type, stream_id, occurred_at,
              CASE WHEN event_type IN ('run.updated','run.created','subagent.updated','turn-item.updated','runtime-request.updated')
                   THEN json_extract(payload_json,'$.status') END,
              CASE WHEN event_type IN ('run.updated','run.created','subagent.updated','turn-item.updated')
                   THEN json_extract(payload_json,'$.id') END,
              CASE WHEN event_type IN ('turn-item.created','turn-item.updated') THEN json_extract(payload_json,'$.type')
                   WHEN event_type = 'runtime-request.updated' THEN json_extract(payload_json,'$.kind') END,
              CASE WHEN event_type = 'turn-item.updated' THEN json_extract(payload_json,'$.toolName') END,
              CASE WHEN event_type = 'subagent.updated' THEN json_extract(payload_json,'$.model')
                   WHEN event_type IN ('run.updated','run.created') THEN json_extract(payload_json,'$.modelSelection.model') END,
              CASE WHEN event_type IN ('subagent.updated','thread.created') THEN json_extract(payload_json,'$.title') END,
              CASE WHEN event_type IN ('run.updated','subagent.updated','turn-item.updated') THEN json_extract(payload_json,'$.startedAt') END,
              CASE WHEN event_type IN ('run.updated','subagent.updated','turn-item.updated') THEN json_extract(payload_json,'$.completedAt') END,
              CASE WHEN event_type IN ('run.updated','run.created') THEN json_extract(payload_json,'$.ordinal') END,
              CASE WHEN event_type = 'thread.pull-request-link-updated' THEN json_extract(payload_json,'$.number') END,
              CASE WHEN event_type = 'thread.pull-request-link-updated' THEN json_extract(payload_json,'$.repository') END
            FROM orchestration_events WHERE sequence > ?1 ORDER BY sequence LIMIT ?2";
        let mut st = live(&self.conn)?.prepare_cached(sql)?;
        let rows = st.query_map(params![from_seq, limit], |r| {
            Ok(Ev {
                seq: r.get(0)?,
                kind: r.get(1)?,
                thread: r.get(2)?,
                ts: ts(r.get(3)?).unwrap_or(0),
                status: r.get(4)?,
                id: r.get(5)?,
                item_type: r.get(6)?,
                tool: r.get(7)?,
                model: r.get(8)?,
                title: r.get(9)?,
                started: ts(r.get(10)?),
                completed: ts(r.get(11)?),
                ordinal: r.get(12)?,
                pr_num: r.get(13)?,
                pr_repo: r.get(14)?,
            })
        })?;
        let out: Vec<Ev> = rows.collect::<rusqlite::Result<_>>()?;
        if let Some(last) = out.last() {
            self.last_seq = self.last_seq.max(last.seq);
        }
        Ok(out)
    }

    /// Runs that are queued, starting, running or waiting, with their step.
    pub fn active_runs(&self) -> rusqlite::Result<Vec<ActiveRun>> {
        let sql = format!(
            "SELECT r.run_id, r.thread_id, r.ordinal, r.status, r.requested_at,
                    json_extract(r.payload_json,'$.startedAt'),
                    json_extract(r.payload_json,'$.modelSelection.model'),
                    (SELECT json_extract(o.value,'$.value') FROM json_each(r.payload_json,'$.modelSelection.options') o
                       WHERE json_extract(o.value,'$.id')='effort'),
                    json_extract(r.payload_json,'$.delegatedTaskId') IS NOT NULL
             FROM orchestration_v2_projection_runs r WHERE r.status IN {LIVE_RUN_STATUSES}"
        );
        let mut runs: Vec<ActiveRun> = {
            let mut st = live(&self.conn)?.prepare_cached(&sql)?;
            let it = st.query_map([], |r| {
                Ok(ActiveRun {
                    run: r.get(0)?,
                    thread: r.get(1)?,
                    ordinal: r.get(2)?,
                    status: r.get(3)?,
                    requested: ts(r.get(4)?).unwrap_or(0),
                    started: ts(r.get(5)?),
                    model: r.get(6)?,
                    effort: r.get::<_, Option<rusqlite::types::Value>>(7)?.and_then(|v| match v {
                        rusqlite::types::Value::Text(s) => Some(s),
                        _ => None,
                    }),
                    delegated: r.get::<_, i64>(8)? != 0,
                    step: None,
                    tools: 0,
                })
            })?;
            it.collect::<rusqlite::Result<_>>()?
        };
        let step_sql = format!(
            "SELECT type, status, json_extract(payload_json,'$.toolName'),
                    coalesce(json_extract(payload_json,'$.startedAt'), updated_at), updated_at
             FROM orchestration_v2_projection_turn_items
             WHERE run_id = ?1 AND type NOT IN {STEP_SKIP}
             ORDER BY ordinal DESC LIMIT 1"
        );
        let count_sql = "SELECT count(*) FROM orchestration_v2_projection_turn_items
             WHERE run_id = ?1 AND type IN ('command_execution','dynamic_tool','file_change','web_search','subagent')";
        for run in &mut runs {
            let step = live(&self.conn)?
                .prepare_cached(&step_sql)?
                .query_row([&run.run], |r| {
                    let ty: String = r.get(0)?;
                    let status: String = r.get(1)?;
                    let tool: Option<String> = r.get(2)?;
                    let started = ts(r.get(3)?).unwrap_or(0);
                    let updated = ts(r.get(4)?).unwrap_or(0);
                    Ok((ty, status, tool, started, updated))
                })
                .optional()?;
            if let Some((ty, status, tool, started, updated)) = step {
                let (label, kind) = step_of(&ty, tool.as_deref(), &status);
                let finished = matches!(status.as_str(), "completed" | "failed" | "interrupted" | "cancelled");
                run.step = Some(Step { label, kind, since: if finished { updated } else { started } });
            }
            run.tools = live(&self.conn)?.prepare_cached(count_sql)?.query_row([&run.run], |r| r.get(0))?;
        }
        Ok(runs)
    }

    /// Subagents updated since `since_ms`, plus any still live.
    pub fn subagents(&self, since_ms: i64) -> rusqlite::Result<Vec<Subagent>> {
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT subagent_id, thread_id, run_id, child_thread_id, origin, status,
                    json_extract(payload_json,'$.model'), json_extract(payload_json,'$.title'),
                    started_at, completed_at, updated_at
             FROM orchestration_v2_projection_subagents
             WHERE updated_at >= ?1 OR status NOT IN ('completed','failed','interrupted','cancelled')",
        )?;
        let rows = st.query_map([iso_ms(since_ms)], |r| {
            Ok(Subagent {
                id: r.get(0)?,
                thread: r.get(1)?,
                run: r.get(2)?,
                child: r.get(3)?,
                origin: r.get(4)?,
                status: r.get(5)?,
                model: r.get(6)?,
                title: r.get(7)?,
                started: ts(r.get(8)?),
                completed: ts(r.get(9)?),
                updated: ts(r.get(10)?).unwrap_or(0),
            })
        })?;
        rows.collect()
    }

    /// One thread's runs, tool and item counts, and subagents in
    /// `[from_ms, to_ms)`. Every query starts from the thread id (indexed)
    /// and only reads the tool name and item type out of the JSON: inputs,
    /// outputs and message text are never selected.
    pub fn thread_detail(&self, thread: &str, from_ms: i64, to_ms: i64) -> rusqlite::Result<ThreadDetail> {
        let (from, to) = (iso_ms(from_ms), iso_ms(to_ms));
        let mut d = ThreadDetail::default();
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT ordinal, status, requested_at, json_extract(payload_json,'$.startedAt'), completed_at,
                    json_extract(payload_json,'$.modelSelection.model'),
                    json_extract(payload_json,'$.delegatedTaskId') IS NOT NULL
             FROM orchestration_v2_projection_runs
             WHERE thread_id = ?1 AND requested_at >= ?2 AND requested_at < ?3 ORDER BY ordinal",
        )?;
        d.runs = st
            .query_map(params![thread, from, to], |r| {
                Ok(ThreadRun {
                    n: r.get(0)?,
                    status: r.get(1)?,
                    requested: ts(r.get(2)?).unwrap_or(0),
                    started: ts(r.get(3)?),
                    completed: ts(r.get(4)?),
                    model: r.get(5)?,
                    delegated: r.get::<_, i64>(6)? != 0,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT type, CASE WHEN type = 'dynamic_tool' THEN json_extract(payload_json,'$.toolName') END, count(*)
             FROM orchestration_v2_projection_turn_items
             WHERE thread_id = ?1 AND updated_at >= ?2 AND updated_at < ?3 GROUP BY 1, 2",
        )?;
        let rows: Vec<(String, Option<String>, i64)> =
            st.query_map(params![thread, from, to], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?;
        let mut tools: HashMap<String, i64> = HashMap::new();
        let mut items: HashMap<String, i64> = HashMap::new();
        for (ty, tool, n) in rows {
            *items.entry(ty.clone()).or_default() += n;
            if matches!(ty.as_str(), "command_execution" | "dynamic_tool" | "file_change" | "web_search" | "subagent") {
                *tools.entry(step_of(&ty, tool.as_deref(), "running").0).or_default() += n;
            }
        }
        let sorted = |m: HashMap<String, i64>| {
            let mut v: Vec<(String, i64)> = m.into_iter().collect();
            v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            v
        };
        d.tools = sorted(tools);
        d.items = sorted(items);
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT subagent_id, thread_id, run_id, child_thread_id, origin, status,
                    json_extract(payload_json,'$.model'), json_extract(payload_json,'$.title'),
                    started_at, completed_at, updated_at
             FROM orchestration_v2_projection_subagents
             WHERE thread_id = ?1 AND ((coalesce(started_at, updated_at) >= ?2 AND coalesce(started_at, updated_at) < ?3)
                   OR status NOT IN ('completed','failed','interrupted','cancelled'))
             ORDER BY coalesce(started_at, updated_at)",
        )?;
        d.subs = st
            .query_map(params![thread, from, to], |r| {
                Ok(Subagent {
                    id: r.get(0)?,
                    thread: r.get(1)?,
                    run: r.get(2)?,
                    child: r.get(3)?,
                    origin: r.get(4)?,
                    status: r.get(5)?,
                    model: r.get(6)?,
                    title: r.get(7)?,
                    started: ts(r.get(8)?),
                    completed: ts(r.get(9)?),
                    updated: ts(r.get(10)?).unwrap_or(0),
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(d)
    }

    /// Title, project and model for one thread, read straight from SQLite.
    /// The drill-down uses this when the thread has gone off the live board:
    /// the id is bound, and no message text, tool input or output is selected.
    pub fn thread_meta(&self, thread: &str) -> rusqlite::Result<Option<ThreadHeading>> {
        live(&self.conn)?
            .prepare_cached(
                "SELECT t.title, p.title, json_extract(t.payload_json,'$.modelSelection.model')
                 FROM orchestration_v2_projection_threads t
                 LEFT JOIN projection_projects p ON p.project_id = t.project_id
                 WHERE t.thread_id = ?1 AND t.deleted_at IS NULL",
            )?
            .query_row([thread], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    r.get(1)?,
                    r.get(2)?,
                ))
            })
            .optional()
    }

    /// Latest context fill and prompt-cache expiry for a thread.
    pub fn ctx(&self, thread: &str) -> rusqlite::Result<Option<Ctx>> {
        live(&self.conn)?
            .prepare_cached(
                "SELECT json_extract(payload_json,'$.tokenUsage.usedTokens'),
                        json_extract(payload_json,'$.tokenUsage.maxTokens'),
                        json_extract(payload_json,'$.tokenUsage.promptCacheExpiresAt'),
                        json_extract(payload_json,'$.model'),
                        coalesce(completed_at, started_at)
                 FROM orchestration_v2_projection_provider_turns
                 WHERE thread_id = ?1 ORDER BY started_at DESC LIMIT 1",
            )?
            .query_row([thread], |r| {
                Ok(Ctx {
                    used: r.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    max: r.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    cache_exp: ts(r.get(2)?),
                    model: r.get(3)?,
                    at: ts(r.get(4)?).unwrap_or(0),
                })
            })
            .optional()
    }

    /// Control mode: the oldest approval a thread waits for. Only ids
    /// and the time: what is being approved is read from T3 itself.
    pub fn pending_approval(&self, thread: &str) -> rusqlite::Result<Option<PendingApproval>> {
        live(&self.conn)?
            .query_row(
                "SELECT r.runtime_request_id, i.turn_item_id, r.created_at
                 FROM orchestration_v2_projection_runtime_requests r
                 JOIN orchestration_v2_projection_turn_items i
                   ON i.thread_id = r.thread_id AND i.node_id = r.node_id AND i.type = 'approval_request'
                 WHERE r.thread_id = ?1 AND r.status = 'pending'
                 ORDER BY r.created_at, r.runtime_request_id LIMIT 1",
                [thread],
                |r| Ok(PendingApproval { request: r.get(0)?, item: r.get(1)?, since: ts(r.get(2)?) }),
            )
            .optional()
    }

    /// Control mode: a thread's title and project name.
    pub fn agent_name(&self, thread: &str) -> rusqlite::Result<Option<(String, Option<String>)>> {
        live(&self.conn)?
            .query_row(
                "SELECT t.title, p.title FROM orchestration_v2_projection_threads t
                 LEFT JOIN projection_projects p ON p.project_id = t.project_id
                 WHERE t.thread_id = ?1 AND t.deleted_at IS NULL",
                [thread],
                |r| Ok((r.get::<_, Option<String>>(0)?.unwrap_or_default(), r.get(1)?)),
            )
            .optional()
    }

    /// Control mode: the run a thread is working on, with its request time.
    pub fn live_run(&self, thread: &str) -> rusqlite::Result<Option<(String, Option<i64>)>> {
        live(&self.conn)?
            .query_row(
                "SELECT run_id, requested_at FROM orchestration_v2_projection_runs
                 WHERE thread_id = ?1 AND status IN ('preparing','starting','running','waiting')
                 ORDER BY ordinal DESC LIMIT 1",
                [thread],
                |r| Ok((r.get(0)?, ts(r.get(1)?))),
            )
            .optional()
    }

    /// Control mode: how many helpers T3 stops with a thread, at any depth.
    pub fn live_helpers(&self, thread: &str) -> rusqlite::Result<i64> {
        live(&self.conn)?.query_row(
            "WITH RECURSIVE helper(id, child) AS (
               SELECT subagent_id, child_thread_id FROM orchestration_v2_projection_subagents
                WHERE thread_id = ?1 AND status NOT IN ('completed','failed','interrupted','cancelled')
               UNION
               SELECT s.subagent_id, s.child_thread_id FROM orchestration_v2_projection_subagents s
                 JOIN helper h ON s.thread_id = h.child
                WHERE s.status NOT IN ('completed','failed','interrupted','cancelled')
             ) SELECT count(*) FROM helper",
            [thread],
            |r| r.get(0),
        )
    }

    /// Control mode: the projects a task can start in, newest work first. The
    /// model is the project's own default, or else its latest thread's.
    pub fn launch_projects(&self) -> rusqlite::Result<Vec<LaunchProject>> {
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT p.project_id, p.title, p.default_thread_env_mode,
                    COALESCE(p.default_model_selection_json,
                      (SELECT json_extract(t.payload_json, '$.modelSelection') FROM orchestration_v2_projection_threads t
                        WHERE t.project_id = p.project_id AND t.deleted_at IS NULL
                          AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL
                        ORDER BY t.created_at DESC LIMIT 1)),
                    (SELECT max(t.updated_at) FROM orchestration_v2_projection_threads t
                      WHERE t.project_id = p.project_id AND t.deleted_at IS NULL) AS latest
             FROM projection_projects p
             WHERE p.deleted_at IS NULL AND p.archived_at IS NULL
             ORDER BY latest IS NULL, latest DESC, p.title LIMIT 200",
        )?;
        let rows = st.query_map([], |r| {
            let model: Option<String> = r.get(3)?;
            Ok(LaunchProject {
                id: r.get(0)?,
                title: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                worktree: r.get::<_, Option<String>>(2)?.as_deref() == Some("worktree"),
                model: model.and_then(|m| serde_json::from_str(&m).ok()).filter(|m: &serde_json::Value| m.get("model").is_some_and(|v| v.is_string())),
            })
        })?;
        rows.collect()
    }

    /// Open requests for the user (approvals, input) from the last day.
    /// T3 marks them `pending` until resolved or cancelled.
    pub fn waiting(&self, now: i64) -> rusqlite::Result<Vec<Waiting>> {
        self.waiting_since(now - 24 * 60 * MS_PER_MIN)
    }

    pub fn waiting_since(&self, since: i64) -> rusqlite::Result<Vec<Waiting>> {
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT thread_id, kind, created_at FROM orchestration_v2_projection_runtime_requests
             WHERE status = 'pending' AND created_at >= ?1",
        )?;
        let rows = st.query_map([iso_ms(since)], |r| {
            Ok(Waiting { thread: r.get(0)?, kind: r.get(1)?, since: ts(r.get(2)?).unwrap_or(0) })
        })?;
        rows.collect()
    }

    /// Latest successful or failed run for each thread. The full refresh reads
    /// only run metadata. Event-driven refreshes use the thread index.
    pub fn run_outcomes(&self, thread: Option<&str>) -> rusqlite::Result<HashMap<String, RunOutcome>> {
        let filter = if thread.is_some() { "AND thread_id = ?1" } else { "" };
        let sql = format!(
            "SELECT thread_id, ordinal, status, requested_at, completed_at
             FROM orchestration_v2_projection_runs
             WHERE status IN ('completed', 'failed') {filter}"
        );
        let mut stmt = live(&self.conn)?.prepare_cached(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(thread))?;
        let mut outcomes: HashMap<String, RunOutcome> = HashMap::new();
        while let Some(row) = rows.next()? {
            let id = row.get_ref(0)?.as_str().map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
            })?;
            let ordinal = row.get(1)?;
            let ended = row.get_ref(4)?.as_str().ok().and_then(parse_ts_ms)
                .or_else(|| row.get_ref(3).ok()?.as_str().ok().and_then(parse_ts_ms)).unwrap_or(0);
            let failed = row.get_ref(2)?.as_str().is_ok_and(|status| status == "failed");
            if outcomes.get(id).is_none_or(|run| (ended, ordinal) > (run.ended, run.ordinal)) {
                outcomes.insert(id.to_owned(), RunOutcome { ordinal, ended, failed });
            }
        }
        Ok(outcomes)
    }

    /// For the "who ate when" day timeline: runs and wait periods of every
    /// T3 thread active in `[from_ms, to_ms)`, grouped into lanes. A run
    /// counts when it was requested in the day or completed in the day, so a
    /// run crossing midnight shows on both sides. Lanes are ordered by busy
    /// time (most active first) and capped at `limit`. Every value is bound;
    /// the query selects metadata only, never message text or tool payloads.
    pub fn timeline_lanes(&self, from_ms: i64, to_ms: i64, now: i64, limit: usize) -> rusqlite::Result<Vec<TimelineLane>> {
        self.timeline_lanes_for(from_ms, to_ms, now, limit, None)
    }

    /// The lineage worker refreshes only dirty threads, using the same day rules.
    pub fn timeline_lanes_for(&self, from_ms: i64, to_ms: i64, now: i64, limit: usize, thread: Option<&str>) -> rusqlite::Result<Vec<TimelineLane>> {
        let (from, to) = (iso_ms(from_ms), iso_ms(to_ms));
        let mut bindings: Vec<&dyn rusqlite::ToSql> = vec![&from, &to];
        let (run_filter, wait_filter) = if thread.is_some() {
            bindings.push(&thread);
            (" AND r.thread_id = ?3", " AND thread_id = ?3")
        } else {
            ("", "")
        };
        let run_sql = format!("SELECT r.thread_id, coalesce(t.title, r.thread_id),
                              json_extract(t.payload_json,'$.lineage.parentThreadId'),
                              json_extract(t.payload_json,'$.modelSelection.model'),
                              r.ordinal, r.status, r.requested_at,
                              json_extract(r.payload_json,'$.startedAt'), r.completed_at,
                              json_extract(r.payload_json,'$.modelSelection.model')
                       FROM orchestration_v2_projection_runs r
                       LEFT JOIN orchestration_v2_projection_threads t
                         ON t.thread_id = r.thread_id AND t.deleted_at IS NULL
                       WHERE ((r.requested_at >= ?1 AND r.requested_at < ?2)
                          OR (r.requested_at < ?1 AND r.completed_at >= ?1 AND r.completed_at < ?2)){run_filter}
                       ORDER BY r.thread_id, r.ordinal");
        let mut lanes: HashMap<String, TimelineLane> = HashMap::new();
        {
            let mut st = live(&self.conn)?.prepare_cached(&run_sql)?;
            let rows = st.query_map(bindings.as_slice(), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                ))
            })?;
            for row in rows.flatten() {
                let (tid, title, parent, tmodel, ord, status, requested, started, completed, rmodel) = row;
                let at = ts(started).or_else(|| ts(requested)).unwrap_or(from_ms).max(from_ms).min(to_ms);
                let end = ts(completed).unwrap_or(now).min(to_ms).max(at);
                let entry = lanes.entry(tid.clone()).or_insert_with(|| TimelineLane {
                    thread: tid,
                    title,
                    parent,
                    model: tmodel,
                    runs: Vec::new(),
                    waits: Vec::new(),
                    score: 0,
                    last: 0,
                });
                entry.score += end - at;
                entry.last = entry.last.max(end);
                if status == "waiting" {
                    entry.waits.push(TimelineWait { at, to: end, kind: "waiting" });
                }
                entry.runs.push(TimelineRun { n: ord, status, at, to: end, model: rmodel });
            }
        }
        // T3 also records a wait as an approval or link request turn item.
        let wait_sql = format!("SELECT thread_id,
                               coalesce(json_extract(payload_json,'$.startedAt'), updated_at),
                               updated_at, type
                        FROM orchestration_v2_projection_turn_items
                        WHERE type IN ('approval_request','link_request')
                          AND updated_at >= ?1 AND updated_at < ?2{wait_filter}
                        ORDER BY thread_id, updated_at");
        {
            let mut st = live(&self.conn)?.prepare_cached(&wait_sql)?;
            let rows = st.query_map(bindings.as_slice(), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?))
            })?;
            for row in rows.flatten() {
                let (tid, started, updated, ty) = row;
                let at = ts(started).or_else(|| ts(updated.clone())).unwrap_or(from_ms).max(from_ms).min(to_ms);
                let end = ts(updated).unwrap_or(now).min(to_ms).max(at);
                let entry = lanes.entry(tid.clone()).or_insert_with(|| TimelineLane {
                    title: tid.clone(),
                    thread: tid,
                    parent: None,
                    model: None,
                    runs: Vec::new(),
                    waits: Vec::new(),
                    score: 0,
                    last: 0,
                });
                entry.waits.push(TimelineWait { at, to: end, kind: if ty == "approval_request" { "approval" } else { "link" } });
            }
        }
        let mut out: Vec<TimelineLane> = lanes.into_values().collect();
        for lane in &mut out {
            lane.runs.sort_by_key(|r| r.at);
            lane.waits.sort_by_key(|w| w.at);
        }
        out.sort_by(|a, b| b.score.cmp(&a.score).then(b.last.cmp(&a.last)).then(a.thread.cmp(&b.thread)));
        out.truncate(limit);
        Ok(out)
    }

    /// Runs requested since `since_ms` (for the three-day view).
    pub fn runs_since(&self, since_ms: i64) -> rusqlite::Result<Vec<RunRow>> {
        let mut st = live(&self.conn)?.prepare_cached(
            "SELECT thread_id, status, requested_at, json_extract(payload_json,'$.startedAt'), completed_at,
                    json_extract(payload_json,'$.modelSelection.model'),
                    json_extract(payload_json,'$.delegatedTaskId') IS NOT NULL
             FROM orchestration_v2_projection_runs WHERE requested_at >= ?1",
        )?;
        let rows = st.query_map([iso_ms(since_ms)], |r| {
            Ok(RunRow {
                thread: r.get(0)?,
                status: r.get(1)?,
                requested: ts(r.get(2)?).unwrap_or(0),
                started: ts(r.get(3)?),
                completed: ts(r.get(4)?),
                model: r.get(5)?,
                delegated: r.get::<_, i64>(6)? != 0,
            })
        })?;
        rows.collect()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Builds a tiny database with the subset of T3's schema we read. The
    /// rows are synthetic; no real data is copied.
    pub(crate) fn fixture(name: &str, drop_col: bool) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("sb-t3-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("statev2.sqlite");
        let c = Connection::open(&p).unwrap();
        let threads_cols = if drop_col { "thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, default_provider, provider_instance_id" } else { "thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, payload_json, default_provider, provider_instance_id" };
        c.execute_batch(&format!(
            "CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, event_type TEXT, stream_id TEXT, occurred_at TEXT, payload_json TEXT);
             CREATE TABLE orchestration_v2_projection_threads ({threads_cols});
             CREATE TABLE projection_projects (project_id, title);
             CREATE TABLE orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json);
             CREATE TABLE orchestration_v2_projection_run_attempts (thread_id, payload_json);
             CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json);
             CREATE TABLE orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json);
             CREATE TABLE orchestration_v2_projection_provider_turns (thread_id, started_at, completed_at, status, payload_json);
             CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id, kind, status, created_at);"
        ))
        .unwrap();
        if !drop_col {
            c.execute_batch(
                r#"INSERT INTO projection_projects VALUES ('p1','demo');
                 INSERT INTO orchestration_v2_projection_threads VALUES
                   ('orch','p1','Orchestrator','2026-11-17T08:00:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                    '{"modelSelection":{"model":"claude-opus-5-5","options":[{"id":"effort","value":"xhigh"},{"id":"fastMode","value":false}]},"creationSource":"web","pullRequests":[{"number":7,"repository":"o/r","linkedAt":"2026-11-17T09:00:00.000Z","snapshot":{"state":"open","title":"Fix"}}]}','claudeAgent','claudeAgent'),
                   ('kid','p1','Backend','2026-11-17T08:30:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                    '{"modelSelection":{"model":"claude-opus-5-5","options":[]},"creationSource":"mcp"}','claudeAgent','claudeAgent');
                 INSERT INTO orchestration_v2_projection_turn_items VALUES
                   ('i1','orch','r1',1,'dynamic_tool','completed','2026-11-17T08:30:01.000Z','{"toolName":"mcp__t3-code__t3_thread_launch","output":{"threadId":"kid","text":"secret"}}'),
                   ('i2','kid','r2',1,'reasoning','completed','2026-11-17T09:00:00.000Z','{}'),
                   ('i3','kid','r2',2,'command_execution','running','2026-11-17T09:00:05.000Z','{"startedAt":"2026-11-17T09:00:04.000Z","input":"rm -rf secret"}');
                 INSERT INTO orchestration_v2_projection_runs VALUES
                   ('r2','kid',3,'running','2026-11-17T09:00:00.000Z',NULL,'{"startedAt":"2026-11-17T09:00:00.500Z","modelSelection":{"model":"claude-opus-5-5","options":[{"id":"effort","value":"high"}]}}');
                 INSERT INTO orchestration_v2_projection_run_attempts VALUES ('kid','{"nativeThreadId":"sess-1"}');
                 INSERT INTO orchestration_events VALUES
                   (1,'run.updated','kid','2026-11-17T09:00:00.000Z','{"id":"r2","status":"running","ordinal":3,"modelSelection":{"model":"claude-opus-5-5"}}'),
                   (2,'turn-item.updated','kid','2026-11-17T09:00:05.000Z','{"id":"i3","type":"command_execution","status":"running","input":"secret"}');"#,
            )
            .unwrap();
        }
        p
    }

    #[test]
    fn lineage_usage_rolls_up_full_and_thread_reads_consistently() {
        let path = fixture("lineage-usage", false);
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            r#"INSERT INTO orchestration_v2_projection_provider_turns VALUES
               ('kid','2026-11-16T23:59:00.000Z',NULL,'completed',
                '{"turnTokenUsage":{"inputTokens":18,"outputTokens":3}}'),
               ('kid','2026-11-16T23:59:00.000Z','2026-11-17T00:01:00.000Z','completed',
                '{"turnTokenUsage":{"inputTokens":10,"outputTokens":2,"otherUsage":{"inputTokens":4,"outputTokens":1}}}'),
               ('kid','2026-11-17T08:00:00.000Z',NULL,'failed',
                '{"turnTokenUsage":{"usageStatus":"unavailable"}}'),
               ('orch','2026-11-17T08:01:00.000Z',NULL,'completed','{}');"#,
        ).unwrap();
        let t = T3::open(&path).unwrap();
        let from = ts(Some("2026-11-17T00:00:00.000Z".into())).unwrap();
        let to = ts(Some("2026-11-18T00:00:00.000Z".into())).unwrap();
        let all = t.lineage_tokens(from, to, None).unwrap();
        let one = t.lineage_tokens(from, to, Some("kid")).unwrap();
        for usage in [&all["kid"], &one["kid"]] {
            assert_eq!((usage.total, usage.today, usage.turns, usage.unavailable), (38, 17, 2, 1));
        }
        assert_eq!(all["orch"].total, 0);
        assert_eq!(one.len(), 1);
    }

    #[test]
    fn environment_id_reads_only_a_bounded_public_identifier() {
        let db = fixture("environment-id", false);
        let path = db.with_file_name("environment-id");
        assert_eq!(environment_id(&db), None);
        std::fs::write(&path, "  fixture-host_12\r\n").unwrap();
        assert_eq!(environment_id(&db).as_deref(), Some("fixture-host_12"));
        std::fs::write(&path, "fixture/host?route=other").unwrap();
        assert_eq!(environment_id(&db), None);
        std::fs::write(&path, "a".repeat(129)).unwrap();
        assert_eq!(environment_id(&db), None);
    }

    #[test]
    fn data_version_detects_projection_writes_without_events() {
        let db = fixture("projection-version", false);
        let reader = T3::open(&db).unwrap();
        let before = reader.data_version().unwrap();
        let events = reader.max_seq().unwrap();
        assert_eq!(reader.data_version().unwrap(), before);
        let writer = Connection::open(&db).unwrap();
        writer.execute("UPDATE projection_projects SET title='Changed'", []).unwrap();
        assert_eq!(reader.max_seq().unwrap(), events);
        assert_ne!(reader.data_version().unwrap(), before);
    }

    /// Steps a statement to the end, for PRAGMAs that may or may not
    /// return a row.
    fn pragma(c: &Connection, sql: &str) {
        let mut st = c.prepare(sql).unwrap();
        let mut rows = st.query([]).unwrap();
        while rows.next().unwrap().is_some() {}
    }

    #[test]
    fn close_releases_the_file_and_reopen_follows_the_path() {
        let db = fixture("reopen", false);
        let moved = db.with_file_name("statev2.old");
        let mut t3 = T3::open(&db).unwrap();
        t3.begin().unwrap();
        assert_eq!(t3.max_seq().unwrap(), 2);
        t3.end();
        t3.close();
        assert!(t3.max_seq().is_err() && t3.begin().is_err(), "a closed reader reads nothing");
        // No handle is left: on Windows SQLite's own handles refuse this.
        std::fs::rename(&db, &moved).expect("rename while the reader is closed");
        assert_eq!(t3.reopen(), Err(OpenError::missing()));
        // A different file at the same path is what the next poll reads.
        std::fs::copy(&moved, &db).unwrap();
        Connection::open(&db).unwrap()
            .execute("INSERT INTO orchestration_events VALUES (3,'thread.created','new1','2026-11-17T10:00:00.000Z','{}')", [])
            .unwrap();
        t3.reopen().unwrap();
        t3.begin().unwrap();
        assert_eq!(t3.max_seq().unwrap(), 3);
        t3.end();
        t3.close();
        std::fs::remove_file(&moved).expect("delete while the reader is closed");
        assert_ne!(FileStamp::of(&db).unwrap().identity, 0);
    }

    #[test]
    fn file_stamp_moves_on_every_commit_but_not_on_our_reads() {
        for wal in [false, true] {
            let db = fixture(if wal { "stamp-wal" } else { "stamp-rollback" }, false);
            let writer = Connection::open(&db).unwrap();
            if wal {
                pragma(&writer, "PRAGMA journal_mode=WAL");
                // A running writer has committed before: until then the WAL
                // index is empty and the first reader of any kind builds it.
                writer.execute("UPDATE projection_projects SET title='w'", []).unwrap();
            }
            let start = FileStamp::of(&db).unwrap();
            // Our own polls (open, read, close) leave the files as they were.
            let mut reader = T3::open(&db).unwrap();
            for _ in 0..3 {
                reader.reopen().unwrap();
                reader.begin().unwrap();
                reader.max_seq().unwrap();
                reader.load_threads(None).unwrap();
                reader.end();
                reader.close();
            }
            assert_eq!(FileStamp::of(&db).unwrap(), start, "wal {wal}");
            // Every commit moves the version, back to back: no new event, no
            // new size, and after a WAL restart the WAL is rewritten in place.
            let mut seen = vec![start.version];
            for i in 0..20 {
                if wal && i == 10 {
                    pragma(&writer, "PRAGMA wal_checkpoint(RESTART)");
                }
                writer.execute("UPDATE projection_projects SET title=?1", [format!("t{i}")]).unwrap();
                let now = FileStamp::of(&db).unwrap();
                assert_eq!(now.identity, start.identity);
                assert!(!seen.contains(&now.version), "commit {i} (wal {wal}) left the stamp as it was");
                seen.push(now.version);
            }
        }
    }

    #[test]
    fn a_stamp_never_drops_the_locks_of_an_open_connection() {
        let db = fixture("stamp-locks", false);
        let before = FileStamp::of(&db).unwrap();
        let mut reader = T3::open(&db).unwrap();
        reader.begin().unwrap();
        reader.max_seq().unwrap();
        #[cfg(target_os = "linux")]
        let held = || {
            use std::os::unix::fs::MetadataExt;
            let ino = format!(":{} ", std::fs::metadata(&db).unwrap().ino());
            std::fs::read_to_string("/proc/locks").unwrap().lines().filter(|l| l.contains(&ino)).count()
        };
        #[cfg(target_os = "linux")]
        let locks = held();
        // The files stay unopened, and the stamp says "changed" each time.
        let (a, b) = (FileStamp::of(&db).unwrap(), FileStamp::of(&db).unwrap());
        assert!(a.version != b.version && a.version != before.version);
        assert_eq!(a.identity, before.identity);
        #[cfg(target_os = "linux")]
        assert_eq!(held(), locks, "the read transaction lost its lock");
        reader.end();
        reader.close();
        assert_eq!(FileStamp::of(&db).unwrap(), before, "back to the real stamp once closed");
    }

    #[test]
    fn an_open_failure_never_names_the_path() {
        let failed = |code| rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), Some("unable to open database file: file:/home/me/x.sqlite".into()));
        let e = OpenError::from(failed(rusqlite::ffi::SQLITE_CANTOPEN));
        assert_eq!(e, OpenError { reason: "database file cannot be opened".into(), busy: false });
        // A folder at the path fails too, by a different route per system.
        let dir = fixture("open-dir", false).with_file_name("secret-folder.sqlite");
        std::fs::create_dir_all(&dir).unwrap();
        let e = T3::open(&dir).err().expect("a folder is not a database");
        assert!(!e.reason.contains("secret-folder"), "{e}");
    }

    #[test]
    fn schema_check_reports_missing() {
        let t = T3::open(&fixture("schema", true)).unwrap();
        let probs = t.schema_problems();
        assert!(probs.iter().any(|p| p.contains("orchestration_v2_projection_threads.payload_json")));
        let ok = T3::open(&fixture("schema-ok", false)).unwrap();
        assert!(ok.schema_problems().is_empty(), "{:?}", ok.schema_problems());
        assert!(ok.json_drift().is_empty(), "{:?}", ok.json_drift());
    }

    #[test]
    fn json_drift_reports_renamed_keys() {
        let p = fixture("drift", false);
        {
            let c = Connection::open(&p).unwrap();
            for _ in 0..20 {
                c.execute("INSERT INTO orchestration_v2_projection_run_attempts VALUES ('kid', '{\"nativeId\":\"x\"}')", []).unwrap();
            }
        }
        let t = T3::open(&p).unwrap();
        let d = t.json_drift();
        assert_eq!(d.len(), 1, "{d:?}");
        assert!(d[0].contains("nativeThreadId"));
    }

    #[test]
    fn launch_link_found_via_tool_item() {
        let mut t = T3::open(&fixture("launch", false)).unwrap();
        t.load_threads(None).unwrap();
        assert_eq!(t.full_launch_scan().unwrap(), 1);
        assert_eq!(t.launch.get("kid").map(String::as_str), Some("orch"));
        t.load_threads(None).unwrap();
        assert_eq!(t.threads["kid"].launcher.as_deref(), Some("orch"));
        let root = &t.threads["orch"];
        assert_eq!(root.effort.as_deref(), Some("xhigh"));
        assert_eq!(root.prs.len(), 1);
        assert_eq!(root.prs[0].title.as_deref(), Some("Fix"));
    }

    #[test]
    fn pr_metadata_refreshes_only_the_requested_thread() {
        let path = fixture("pr-metadata", false);
        let mut t = T3::open(&path).unwrap();
        t.load_threads(None).unwrap();
        let disk = Connection::open(&path).unwrap();
        disk.execute(
            "UPDATE orchestration_v2_projection_threads SET payload_json=?1 WHERE thread_id='kid'",
            [r#"{"pullRequests":[
                {"number":8,"repository":"o/r","linkedAt":"2026-11-17T09:30:00Z",
                 "url":"javascript:alert(1)","snapshot":{"url":"https://forge.example/o/r/pull/8","state":"open"}},
                {"number":9,"repository":"o/r","url":{"value":"https://forge.example/o/r/pull/9"}},
                {"number":10,"repository":"o/r","url":"HTTP://forge.example:8080/o/r/pull/10",
                 "snapshot":{"url":"https://forge.example/o/r/different"}},
                {"number":11},null,"malformed"
            ]}"#],
        ).unwrap();
        t.load_threads(Some("kid")).unwrap();

        let kid = &t.threads["kid"].prs;
        assert_eq!(kid.iter().map(|pr| pr.n).collect::<Vec<_>>(), [8, 9, 10]);
        assert_eq!(kid[0].url.as_deref(), Some("https://forge.example/o/r/pull/8"));
        assert!(serde_json::to_value(&kid[1]).unwrap().get("url").is_none());
        assert_eq!(kid[2].url.as_deref(), Some("HTTP://forge.example:8080/o/r/pull/10"));
        assert_eq!(t.threads["orch"].prs[0].n, 7);

        disk.execute("UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='kid'", []).unwrap();
        t.load_threads(Some("kid")).unwrap();
        assert!(t.threads["kid"].prs.is_empty());
    }

    #[test]
    fn pr_metadata_accepts_only_safe_http_urls() {
        for url in [
            "https://example.test/o/r/pull/1?tab=checks#log",
            "http://[2001:db8::1]:8080/r/1",
        ] {
            assert_eq!(recorded_pr_url(url.into()).as_deref(), Some(url));
        }
        for url in [
            "javascript:alert(1)", "data:text/html,foo", "//example.test/pull/1", "https:///pull/1",
            "https://user:pass@example.test/pull/1", "https://user%40example.test/pull/1",
            "https://example.test\\evil/pull/1", "https://example.test/pull\n/1",
            "https://example.test/pull/\"", "https://example.test:bad/pull/1", "https://./pull/1",
        ] {
            assert_eq!(recorded_pr_url(url.into()), None, "{url:?}");
        }
    }

    #[test]
    fn current_step_maps_types() {
        let t = T3::open(&fixture("step", false)).unwrap();
        let runs = t.active_runs().unwrap();
        assert_eq!(runs.len(), 1);
        let s = runs[0].step.as_ref().unwrap();
        assert_eq!(s.label, "Bash");
        assert_eq!(s.kind, "tool");
        assert_eq!(runs[0].tools, 1);
        assert_eq!(runs[0].effort.as_deref(), Some("high"));
        assert_eq!(step_of("reasoning", None, "running").0, "thinking");
        assert_eq!(step_of("dynamic_tool", Some("mcp__t3-code__t3_thread_send"), "running").0, "t3 thread_send");
        assert_eq!(step_of("dynamic_tool", Some("Read"), "completed").0, "thinking");
        assert_eq!(short_tool("mcp__plugin_claude-mem_mcp-search__work_state_write"), "claude-mem work_state_write");
    }

    #[test]
    fn thread_detail_counts_names_only() {
        let p = fixture("detail", false);
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(
                r#"INSERT INTO orchestration_v2_projection_turn_items VALUES
                   ('i4','kid','r2',3,'dynamic_tool','completed','2026-11-17T09:01:00.000Z','{"toolName":"Read","input":{"path":"/secret"}}'),
                   ('i5','kid','r2',4,'dynamic_tool','completed','2026-11-17T09:02:00.000Z','{"toolName":"Read","input":{"path":"/other"}}'),
                   ('i6','kid','r2',5,'dynamic_tool','completed','2026-11-17T09:03:00.000Z','{"toolName":"mcp__t3-code__t3_thread_send"}'),
                   ('i7','kid','r2',6,'assistant_message','completed','2026-11-17T09:04:00.000Z','{"text":"hello secret"}'),
                   ('old','kid','r1',7,'file_change','completed','2026-11-16T09:04:00.000Z','{}'),
                   ('oth','orch','r9',1,'command_execution','completed','2026-11-17T09:04:00.000Z','{}');
                 INSERT INTO orchestration_v2_projection_runs VALUES
                   ('r1','kid',1,'completed','2026-11-17T08:30:00.000Z','2026-11-17T08:40:00.000Z','{"startedAt":"2026-11-17T08:31:00.000Z","modelSelection":{"model":"claude-sonnet-5-5"},"delegatedTaskId":"d1"}'),
                   ('r0','kid',0,'completed','2026-11-16T08:30:00.000Z','2026-11-16T08:40:00.000Z','{}');
                 INSERT INTO orchestration_v2_projection_subagents VALUES
                   ('sa1','kid','r2',NULL,'app_owned','completed','2026-11-17T08:50:00.000Z','2026-11-17T08:55:00.000Z','2026-11-17T08:55:00.000Z','{"model":"claude-haiku-5-5","title":"Scout"}'),
                   ('sa0','kid','r0',NULL,'app_owned','completed','2026-11-16T08:50:00.000Z','2026-11-16T08:55:00.000Z','2026-11-16T08:55:00.000Z','{"model":"x"}');"#,
            )
            .unwrap();
        }
        let t = T3::open(&p).unwrap();
        let from = parse_ts_ms("2026-11-17T00:00:00Z").unwrap();
        let d = t.thread_detail("kid", from, from + 24 * 3_600_000).unwrap();
        assert_eq!(d.runs.iter().map(|r| r.n).collect::<Vec<_>>(), vec![1, 3]);
        assert!(d.runs[0].delegated && d.runs[0].model.as_deref() == Some("claude-sonnet-5-5"));
        assert_eq!(d.runs[1].status, "running");
        assert_eq!(d.tools[0], ("Read".to_string(), 2));
        assert!(d.tools.contains(&("t3 thread_send".to_string(), 1)));
        assert!(d.tools.contains(&("Bash".to_string(), 1)));
        // Yesterday's file_change and another thread's items are not counted.
        assert!(!d.tools.iter().any(|(n, _)| n == "Edit"));
        let reasoning = d.items.iter().find(|(n, _)| n == "reasoning").unwrap().1;
        assert_eq!(reasoning, 1);
        assert_eq!(d.items.iter().find(|(n, _)| n == "assistant_message").unwrap().1, 1);
        assert_eq!(d.subs.len(), 1);
        assert_eq!(d.subs[0].title.as_deref(), Some("Scout"));
        let json = serde_json::to_string(&d).unwrap();
        assert!(!json.contains("secret"), "{json}");
        // An unknown thread is empty, not an error.
        assert!(t.thread_detail("nope", from, from + 1000).unwrap().runs.is_empty());
    }

    #[test]
    fn events_since_pages_match_a_single_call() {
        // The startup feed backfill reads history in bounded pages. Paging by
        // `sequence > from` must return exactly the same rows, in order, as
        // one large query, or the feed would change.
        let p = fixture("pages", false);
        let mut one = T3::open(&p).unwrap();
        let all = one.events_since(0, 100).unwrap();
        let mut paged_db = T3::open(&p).unwrap();
        let mut paged = Vec::new();
        let mut from = 0;
        loop {
            let batch = paged_db.events_since(from, 1).unwrap();
            let Some(last) = batch.last() else { break };
            from = last.seq;
            paged.extend(batch);
        }
        assert_eq!(all.len(), 2);
        assert_eq!(all.iter().map(|e| e.seq).collect::<Vec<_>>(), paged.iter().map(|e| e.seq).collect::<Vec<_>>());
    }

    #[test]
    fn thread_detail_day_range_selects_only_that_day() {
        // The base fixture has a turn item and a subagent on 16 Nov and
        // runs, items and a subagent on 17 Nov. Add one 16 Nov run and
        // check that a drill-down for either day gets only that day's data.
        let p = fixture("detail-day", false);
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(
                "INSERT INTO orchestration_v2_projection_runs VALUES
                   ('r-old','kid',0,'completed','2026-11-16T08:30:00.000Z','2026-11-16T08:40:00.000Z','{}');
                 INSERT INTO orchestration_v2_projection_turn_items VALUES
                   ('old','kid','r-old',7,'file_change','completed','2026-11-16T09:04:00.000Z','{}');
                 INSERT INTO orchestration_v2_projection_subagents VALUES
                   ('sa-old','kid','r-old',NULL,'app_owned','completed','2026-11-16T08:50:00.000Z','2026-11-16T08:55:00.000Z','2026-11-16T08:55:00.000Z','{\"model\":\"x\",\"title\":\"Scout yesterday\"}');",
            )
            .unwrap();
            c.execute_batch(
                "INSERT INTO orchestration_v2_projection_subagents VALUES
                   ('sa-today','kid','r2',NULL,'app_owned','completed','2026-11-17T08:50:00.000Z','2026-11-17T08:55:00.000Z','2026-11-17T08:55:00.000Z','{\"model\":\"claude-haiku-5-5\",\"title\":\"Scout\"}');",
            )
            .unwrap();
        }
        let t = T3::open(&p).unwrap();
        let d16 = parse_ts_ms("2026-11-16T00:00:00Z").unwrap();
        let d17 = parse_ts_ms("2026-11-17T00:00:00Z").unwrap();
        let yesterday = t.thread_detail("kid", d16, d16 + 24 * 3_600_000).unwrap();
        assert_eq!(yesterday.runs.iter().map(|r| r.n).collect::<Vec<_>>(), vec![0]);
        assert!(yesterday.tools.iter().any(|(n, _)| n == "Edit"));
        assert_eq!(yesterday.subs.len(), 1);
        assert_eq!(yesterday.subs[0].title.as_deref(), Some("Scout yesterday"));
        let today = t.thread_detail("kid", d17, d17 + 24 * 3_600_000).unwrap();
        assert_eq!(today.runs.iter().map(|r| r.n).collect::<Vec<_>>(), vec![3]);
        assert!(!today.tools.iter().any(|(n, _)| n == "Edit"));
        assert_eq!(today.subs.len(), 1);
        assert_eq!(today.subs[0].title.as_deref(), Some("Scout"));
        // A range outside the data gives empty sections, not an error.
        let empty = t.thread_detail("kid", d17 + 48 * 3_600_000, d17 + 72 * 3_600_000).unwrap();
        assert!(empty.runs.is_empty() && empty.tools.is_empty() && empty.subs.is_empty(), "{empty:?}");
    }

    #[test]
    fn thread_meta_reads_title_project_and_model() {
        let t = T3::open(&fixture("meta", false)).unwrap();
        assert_eq!(
            t.thread_meta("kid").unwrap(),
            Some(("Backend".into(), Some("demo".into()), Some("claude-opus-5-5".into())))
        );
        assert_eq!(t.thread_meta("nope").unwrap(), None);
    }

    #[test]
    fn timeline_lanes_filters_orders_and_keeps_waits() {
        let p = fixture("timeline", false);
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(
                "INSERT INTO orchestration_v2_projection_threads VALUES
                   ('waiter','p1','Waiter','2026-11-17T11:00:00.000Z','2026-11-17T12:00:00.000Z',NULL,NULL,'{}','claudeAgent','claudeAgent');
                 INSERT INTO orchestration_v2_projection_runs VALUES
                   ('r1','kid',1,'completed','2026-11-17T08:30:00.000Z','2026-11-17T08:40:00.000Z','{\"startedAt\":\"2026-11-17T08:31:00.000Z\",\"modelSelection\":{\"model\":\"claude-sonnet-5-5\"}}'),
                   ('r-old','kid',0,'completed','2026-11-16T08:30:00.000Z','2026-11-16T08:40:00.000Z','{}'),
                   ('rroot','orch',1,'completed','2026-11-17T10:00:00.000Z','2026-11-17T10:30:00.000Z','{\"startedAt\":\"2026-11-17T10:00:00.000Z\"}'),
                   ('rwait','waiter',1,'waiting','2026-11-17T11:00:00.000Z',NULL,'{\"startedAt\":\"2026-11-17T11:00:00.000Z\"}');
                 INSERT INTO orchestration_v2_projection_turn_items VALUES
                   ('appr','kid','r2',2,'approval_request','completed','2026-11-17T09:30:00.000Z','{\"startedAt\":\"2026-11-17T09:25:00.000Z\"}');",
            )
            .unwrap();
        }
        let t = T3::open(&p).unwrap();
        let d17 = parse_ts_ms("2026-11-17T00:00:00Z").unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let lanes = t.timeline_lanes(d17, d17 + 24 * 3_600_000, now, 40).unwrap();
        // Most active first: the long still-open kid run, then the waiter,
        // then the short root run. The 16 Nov run never appears.
        assert_eq!(lanes.iter().map(|l| l.thread.as_str()).collect::<Vec<_>>(), vec!["kid", "waiter", "orch"]);
        let kid = &lanes[0];
        assert_eq!(kid.runs.iter().map(|r| r.n).collect::<Vec<_>>(), vec![1, 3]);
        assert!(!kid.runs.iter().any(|r| r.n == 0), "the out-of-day run is excluded");
        assert_eq!(kid.runs[1].status, "running");
        assert_eq!(kid.runs[1].to, now, "an open run ends at now");
        assert_eq!(kid.waits.len(), 1);
        assert_eq!(kid.waits[0].kind, "approval");
        // A run whose status is "waiting" is a wait segment too.
        assert_eq!(lanes[1].waits.len(), 1);
        assert_eq!(lanes[1].waits[0].kind, "waiting");
        // A cap of 1 keeps only the most active lane.
        let one = t.timeline_lanes(d17, d17 + 24 * 3_600_000, now, 1).unwrap();
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].thread, "kid");
    }

    #[test]
    fn timeline_lanes_caps_at_forty() {
        let p = fixture("timeline-cap", false);
        {
            let c = Connection::open(&p).unwrap();
            let mut sql = String::from("INSERT INTO orchestration_v2_projection_threads VALUES ");
            for i in 0..45 {
                if i > 0 { sql.push(','); }
                sql.push_str(&format!("('t{i:02}','p1','T {i:02}','2026-11-17T08:00:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,'{{}}','claudeAgent','claudeAgent')"));
            }
            sql.push(';');
            c.execute_batch(&sql).unwrap();
            let mut sql = String::from("INSERT INTO orchestration_v2_projection_runs VALUES ");
            for i in 0..45 {
                if i > 0 { sql.push(','); }
                let hh = 8 + i / 60;
                let mm = i % 60;
                sql.push_str(&format!("('rt{i:02}','t{i:02}',1,'completed','2026-11-17T08:00:00.000Z','2026-11-17T{hh:02}:{mm:02}:00.000Z','{{\"startedAt\":\"2026-11-17T08:00:00.000Z\"}}')"));
            }
            sql.push(';');
            c.execute_batch(&sql).unwrap();
        }
        let t = T3::open(&p).unwrap();
        let d17 = parse_ts_ms("2026-11-17T00:00:00Z").unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let lanes = t.timeline_lanes(d17, d17 + 24 * 3_600_000, now, 40).unwrap();
        assert_eq!(lanes.len(), 40, "the lane list is capped");
        // kid's long open run from the base fixture ranks first, then the
        // longest synthetic runs. The shortest ones fall outside the cap.
        assert_eq!(lanes[0].thread, "kid");
        assert!(lanes.iter().any(|l| l.thread == "t44"));
        assert!(!lanes.iter().any(|l| l.thread == "t00"));
    }

    #[test]
    fn events_since_advances() {
        let mut t = T3::open(&fixture("events", false)).unwrap();
        let ev = t.events_since(0, 100).unwrap();
        assert_eq!(ev.len(), 2);
        assert_eq!(ev[0].status.as_deref(), Some("running"));
        assert_eq!(ev[1].item_type.as_deref(), Some("command_execution"));
        assert_eq!(t.last_seq, 2);
        assert!(t.events_since(2, 100).unwrap().is_empty());
        t.load_sessions().unwrap();
        assert_eq!(t.session_thread.get("sess-1").map(String::as_str), Some("kid"));
    }

    #[test]
    fn waiting_lists_pending_requests_and_the_live_board_keeps_a_day() {
        let path = fixture("waiting", false);
        Connection::open(&path).unwrap().execute_batch(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES
               ('orch','approval','pending','2026-11-17T09:00:00.000Z'),
               ('kid','user_input','pending','2026-11-15T09:00:00.000Z'),
               ('kid','approval','resolved','2026-11-17T09:00:00.000Z'),
               ('orch','approval','cancelled','2026-11-17T09:00:00.000Z');",
        ).unwrap();
        let t = T3::open(&path).unwrap();
        let now = ts(Some("2026-11-17T12:00:00.000Z".into())).unwrap();
        let recent = t.waiting(now).unwrap();
        assert_eq!(recent.len(), 1);
        assert_eq!((recent[0].thread.as_str(), recent[0].kind.as_str()), ("orch", "approval"));
        assert_eq!(recent[0].since, ts(Some("2026-11-17T09:00:00.000Z".into())).unwrap());
        let mut all: Vec<_> = t.waiting_since(0).unwrap().into_iter().map(|w| (w.thread, w.kind)).collect();
        all.sort();
        assert_eq!(all, [("kid".to_string(), "user_input".to_string()), ("orch".to_string(), "approval".to_string())]);
    }

    #[test]
    fn pr_extraction_selects_only_metadata_and_merges_repeat_links() {
        let path = fixture("pr-select", false);
        let disk = Connection::open(&path).unwrap();
        disk.execute(
            "UPDATE orchestration_v2_projection_threads SET payload_json=?1 WHERE thread_id='kid'",
            [r#"{"messages":[{"text":"secret thread text"}],"pullRequests":[
                {"number":7,"repository":"o/r","linkedAt":"2026-11-17T08:00:00Z","body":"secret body",
                 "url":"https://forge.example/o/r/pull/7",
                 "snapshot":{"state":"open","title":"Old title","updatedAt":"2026-11-17T08:00:00Z",
                             "body":"secret snapshot body","comments":["secret comment"],"author":"secret author"}},
                {"number":7,"repository":"o/r","linkedAt":"2026-11-17T10:00:00Z",
                 "snapshot":{"state":"merged","title":"New title","updatedAt":"2026-11-17T10:00:00Z",
                             "mergedAt":"2026-11-17T09:55:00Z","diff":"secret diff"}},
                {"number":8,"repository":"o/r","mergedAt":"2026-11-17T09:00:00Z"},
                {"number":0,"repository":"o/r"},
                {"number":-3,"repository":"o/r"},
                {"number":9,"repository":"   "},
                {"repository":"o/r"}
            ]}"#],
        ).unwrap();
        let mut t = T3::open(&path).unwrap();
        t.load_threads(None).unwrap();
        let prs = &t.threads["kid"].prs;
        assert_eq!(prs.iter().map(|pr| pr.n).collect::<Vec<_>>(), [7, 8]);

        let first = &prs[0];
        let at = |text: &str| ts(Some(text.into()));
        assert_eq!(first.state.as_deref(), Some("merged"));
        assert_eq!(first.title.as_deref(), Some("New title"));
        assert_eq!(first.url.as_deref(), Some("https://forge.example/o/r/pull/7"));
        assert_eq!(Some(first.linked), at("2026-11-17T10:00:00Z"));
        assert_eq!(first.first_linked, at("2026-11-17T08:00:00Z"));
        assert_eq!(first.merged_at, at("2026-11-17T09:55:00Z"));
        assert_eq!(prs[1].merged_at, at("2026-11-17T09:00:00Z"));

        let json = serde_json::to_value(prs).unwrap();
        assert!(!json.to_string().contains("secret"), "{json}");
        let mut keys: Vec<_> = json[0].as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["checks", "draft", "linked", "merged_at", "n", "repo", "review", "state", "title", "url"]);

        disk.execute("UPDATE orchestration_v2_projection_threads SET deleted_at='2026-11-17T11:00:00Z' WHERE thread_id='kid'", []).unwrap();
        t.load_threads(None).unwrap();
        assert!(!t.threads.contains_key("kid"));
    }
}
