//! Who Ate My Tokens: a small, local, live dashboard for T3 Code threads
//! and Claude Code usage. Read-only on its sources; binds to 127.0.0.1.
//! Control mode (`control.rs`), off by default, can act on T3 agents.

mod agg;
mod backfill;
mod cclimits;
mod codex;
mod control;
mod drill;
mod feed;
mod history;
mod http;
mod hub;
mod lineage;
mod lineage_cache;
mod payload;
mod projects;
mod state;
mod sys;
mod t3;
mod t3link;
mod tail;
mod timeline;
mod timeutil;
mod transcript;

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use crate::agg::{DayAgg, DETAIL_DAYS, WEEK_DAYS};
use crate::feed::FeedBuilder;
use crate::hub::Hub;
use crate::lineage_cache::LineageCache;
use crate::payload::{build_week, compose_days, compose_live, Shared, T3Part};
use crate::timeutil::{day_of, day_start_ms, now_ms, MS_PER_MIN};

const UI: &str = include_str!("../ui/index.html");

/// Fonts and images compiled into the binary. They live in read-only
/// pages, so they cost no heap memory.
static ASSETS: &[http::Asset] = &[
    http::Asset { name: "fonts/marcellus.woff2", ctype: "font/woff2", bytes: include_bytes!("../ui/assets/fonts/marcellus.woff2") },
    http::Asset { name: "fonts/figtree.woff2", ctype: "font/woff2", bytes: include_bytes!("../ui/assets/fonts/figtree.woff2") },
    http::Asset { name: "logo.png", ctype: "image/png", bytes: include_bytes!("../ui/assets/logo.png") },
    http::Asset { name: "logo-dark.png", ctype: "image/png", bytes: include_bytes!("../ui/assets/logo-dark.png") },
    http::Asset { name: "wordmark.svg", ctype: "image/svg+xml", bytes: include_bytes!("../site/img/wordmark.svg") },
    http::Asset { name: "wordmark-dark.svg", ctype: "image/svg+xml", bytes: include_bytes!("../site/img/wordmark-dark.svg") },
    http::Asset { name: "favicon.png", ctype: "image/png", bytes: include_bytes!("../ui/assets/favicon.png") },
    http::Asset { name: "demo/state.json", ctype: "application/json", bytes: include_bytes!("../ui/assets/demo/state.json") },
    http::Asset { name: "demo/thread.json", ctype: "application/json", bytes: include_bytes!("../ui/assets/demo/thread.json") },
    http::Asset { name: "demo/timeline.json", ctype: "application/json", bytes: include_bytes!("../ui/assets/demo/timeline.json") },
    http::Asset { name: "demo/lineage.json", ctype: "application/json", bytes: include_bytes!("../ui/assets/demo/lineage.json") },
];

struct Config {
    bind: String,
    t3_db: PathBuf,
    claude_root: PathBuf,
    codex_root: PathBuf,
    state_dir: PathBuf,
    ui: Option<PathBuf>,
    extra_hosts: Vec<String>,
    off: i32,
}

fn env_or(key: &str, default: impl Into<String>) -> String {
    std::env::var(key).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| default.into())
}

fn config() -> Config {
    // Windows shells have no HOME; USERPROFILE is the same directory.
    // Prefer it there: a Git Bash HOME like /c/Users/x is an MSYS path that
    // Windows APIs would resolve against the wrong drive root.
    let home_var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let home = if cfg!(windows) {
        home_var("USERPROFILE").or_else(|| home_var("HOME"))
    } else {
        home_var("HOME").or_else(|| home_var("USERPROFILE"))
    }
    .unwrap_or_else(|| ".".into());
    Config {
        bind: env_or("WAMT_BIND", "127.0.0.1:7317"),
        t3_db: env_or("WAMT_T3_DB", format!("{home}/.t3/userdata/statev2.sqlite")).into(),
        claude_root: env_or("WAMT_CLAUDE_ROOT", format!("{home}/.claude/projects")).into(),
        codex_root: env_or("WAMT_CODEX_ROOT", format!("{home}/.codex/sessions")).into(),
        state_dir: env_or("WAMT_STATE", ".state").into(),
        ui: std::env::var("WAMT_UI").ok().filter(|v| !v.is_empty()).map(PathBuf::from),
        extra_hosts: env_or("WAMT_ALLOW_HOSTS", "")
            .split(',')
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect(),
        off: timeutil::local_offset_min(),
    }
}

fn log(msg: impl AsRef<str>) {
    eprintln!("{} {}", timeutil::iso_ms(now_ms()), msg.as_ref());
}

fn publish_live(shared: &Mutex<Shared>, hub: &Hub) {
    if hub.idle() {
        shared.lock().unwrap().sys.sample();
        return;
    }
    let now = now_ms();
    let json = {
        let mut sh = shared.lock().unwrap();
        compose_live(&mut sh, now)
    };
    hub.set_live_at(json, now);
}

fn publish_days(shared: &Mutex<Shared>, hub: &Hub, force: bool) {
    if hub.idle() {
        return;
    }
    let now = now_ms();
    let json = {
        let mut sh = shared.lock().unwrap();
        if !force && now - sh.last_days_json < 2000 {
            // Throttled: remember to publish on a later pass, never drop it.
            sh.days_pending = true;
            return;
        }
        sh.last_days_json = now;
        sh.days_pending = false;
        compose_days(&sh, now)
    };
    hub.set_days_at(json, now);
}

/// Publishes a days update that an earlier throttled call deferred.
fn flush_days(shared: &Mutex<Shared>, hub: &Hub) {
    let due = {
        let sh = shared.lock().unwrap();
        sh.days_pending && now_ms() - sh.last_days_json >= 2000
    };
    if due {
        publish_days(shared, hub, false);
    }
}

// ------------------------------------------------------------ T3 worker

#[derive(Serialize, Deserialize, Default)]
struct LaunchCache {
    v: u32,
    launch: HashMap<String, String>,
    checked: HashSet<String>,
    /// The one full launch scan has run (even if it found nothing).
    #[serde(default)]
    scanned: bool,
}

/// Why one pass of `run_t3` ended.
enum T3Stop {
    /// A read failed (a lock held too long, I/O, a changed schema).
    Db(rusqlite::Error),
    /// The database could not be opened again on a later poll.
    Open(t3::OpenError),
    /// Another file now sits at the database path, or its event log went
    /// backwards: everything is reloaded from the new file.
    Replaced,
}

impl From<rusqlite::Error> for T3Stop {
    fn from(e: rusqlite::Error) -> Self {
        T3Stop::Db(e)
    }
}

fn t3_worker(cfg_db: PathBuf, state_dir: PathBuf, shared: Arc<Mutex<Shared>>, hub: Arc<Hub>) {
    let cache_path = state_dir.join("t3.json");
    let mut first_open = true;
    loop {
        // The session owns the connection, so nothing is open while we wait.
        let pause = t3_session(&cfg_db, &cache_path, &shared, &hub, &mut first_open);
        thread::sleep(pause);
    }
}

/// Marks T3 unavailable with a short reason (the log has the path).
fn t3_down(shared: &Mutex<Shared>, hub: &Hub, reason: String, busy: bool) {
    {
        // Show "unavailable", never stale runs that look live.
        let mut sh = shared.lock().unwrap();
        sh.t3_error = Some(reason);
        sh.t3_busy = busy;
        sh.t3 = None;
        sh.lineage_stale = false;
    }
    hub.set_lineage(None);
    publish_live(shared, hub);
    publish_days(shared, hub, true);
}

/// Opens the database, checks it and follows it until something stops the
/// loop. Returns how long to wait before the next attempt; the connection is
/// already dropped by then.
fn t3_session(db: &Path, cache_path: &Path, shared: &Arc<Mutex<Shared>>, hub: &Arc<Hub>, first_open: &mut bool) -> Duration {
    let mut t3 = match t3::T3::open(db) {
        Ok(t) => t,
        Err(e) => {
            if *first_open {
                log(format!("T3 database unavailable ({}): {e}", db.display()));
                *first_open = false;
            }
            {
                let mut sh = shared.lock().unwrap();
                sh.t3_busy = e.busy;
                sh.t3_error = Some(e.reason);
                sh.lineage_stale = false;
            }
            hub.set_lineage(None);
            publish_live(shared, hub);
            return Duration::from_secs(10);
        }
    };
    *first_open = true;
    let problems = t3.schema_problems();
    if !problems.is_empty() {
        log(format!("T3 schema changed: {}", problems.join("; ")));
        {
            let mut sh = shared.lock().unwrap();
            sh.t3_problems = problems;
            sh.t3 = None;
            sh.lineage_stale = false;
        }
        hub.set_lineage(None);
        publish_live(shared, hub);
        publish_days(shared, hub, true);
        return Duration::from_secs(60);
    }
    {
        let mut sh = shared.lock().unwrap();
        sh.t3_problems.clear();
        sh.t3_warnings = t3.json_drift();
        if !sh.t3_warnings.is_empty() {
            log(format!("T3 payload keys changed: {}", sh.t3_warnings.join("; ")));
        }
    }
    let stop = match run_t3(&mut t3, cache_path, shared, hub) {
        Ok(never) => match never {},
        Err(stop) => stop,
    };
    drop(t3);
    match stop {
        T3Stop::Replaced => {
            log("T3 database file was replaced; reloading it");
            Duration::from_millis(500)
        }
        T3Stop::Open(e) => {
            log(format!("T3 database unavailable ({}): {e}", db.display()));
            *first_open = false;
            t3_down(shared, hub, e.reason, e.busy);
            Duration::from_secs(3)
        }
        T3Stop::Db(e) => {
            log(format!("T3 read error, reconnecting: {e}"));
            t3_down(shared, hub, e.to_string(), t3::is_busy(&e));
            Duration::from_secs(3)
        }
    }
}

fn note_launches(t3: &mut t3::T3, events: &[t3::Ev], now: i64) {
    for event in events.iter().filter(|event| event.kind == "thread.created") {
        let mcp_root = t3.threads.get(&event.thread)
            .is_some_and(|thread| thread.source.as_deref() == Some("mcp") && thread.parent.is_none());
        if mcp_root {
            t3.note_created(&event.thread, event.seq, now);
        }
    }
}

/// Reopens the connection for one poll. The stamp is read first: a commit
/// that lands after it moves the stamp again before the next poll, so no
/// change is missed between the stat and the snapshot. A connection left open
/// by the previous step is closed first: the stamp cannot be read beside it.
fn t3_poll_open(t3: &mut t3::T3, identity: u64) -> Result<t3::FileStamp, T3Stop> {
    t3.close();
    let stamp = t3.stamp().ok_or_else(|| T3Stop::Open(t3::OpenError { reason: "database file not found".into(), busy: false }))?;
    if identity != 0 && stamp.identity != 0 && stamp.identity != identity {
        return Err(T3Stop::Replaced);
    }
    t3.reopen().map_err(T3Stop::Open)?;
    Ok(stamp)
}

fn run_t3(t3: &mut t3::T3, cache_path: &Path, shared: &Arc<Mutex<Shared>>, hub: &Arc<Hub>) -> Result<std::convert::Infallible, T3Stop> {
    let off = shared.lock().unwrap().off;
    let profile = std::env::var_os("WAMT_PROFILE_T3").is_some();
    let t0 = std::time::Instant::now();
    let mut cache_dirty = false;
    let mut scanned = false;
    if let Some(c) = state::load::<LaunchCache>(cache_path) {
        if c.v == 1 {
            t3.launch = c.launch;
            t3.launch_checked = c.checked;
            scanned = c.scanned || !t3.launch.is_empty();
        }
    }
    // The file stamp stands in for `PRAGMA data_version`, which is per
    // connection and would restart on every reopen.
    let first_stamp = t3_poll_open(t3, 0)?;
    let identity = first_stamp.identity;
    let mut reconciled_version = first_stamp.version;
    t3.begin()?;
    t3.load_threads(None)?;
    t3.load_sessions()?;
    t3.end();
    if !scanned {
        log("first start: matching launched threads to their launchers (one pass, a few seconds)");
        t3.begin()?;
        let n = t3.full_launch_scan()?;
        t3.load_threads(None)?;
        t3.end();
        log(format!("found {n} launch links"));
        cache_dirty = true;
    }

    // Seed the feed from recent history in bounded pages. One 6000-row query
    // materialised thousands of short-lived row Strings at once; even after
    // they were freed, the small pages they touched stayed dirty and charged
    // to the process. Small pages reuse the same blocks instead.
    let max = t3.max_seq()?;
    let mut observed_source = (max, reconciled_version);
    let mut projection_pending = false;
    let mut drift_version = reconciled_version;
    let mut feed = FeedBuilder::default();
    let mut last_event_ms = 0;
    let mut from = (max - 6000).max(0);
    while from < max {
        t3.begin()?;
        let batch = t3.events_since(from, 400)?;
        t3.end();
        note_launches(t3, &batch, now_ms());
        let Some(last) = batch.last() else { break };
        // events_since selects `sequence > from`, so the lower bound is
        // exclusive and the next page starts at the last row we just saw.
        let next = last.seq;
        let items: Vec<(String, String)> = batch
            .iter()
            .filter_map(|ev| feed.on_event(ev, &t3.threads))
            .map(|it| (it.id.clone(), serde_json::to_string(&it).unwrap_or_default()))
            .collect();
        hub.push_feed(items);
        last_event_ms = last.ts;
        from = next;
    }

    let mut threads_arc = Arc::new(t3.threads.clone());
    let mut sessions_arc = Arc::new(t3.session_thread.clone());
    // Shared with the composer by Arc, so each pass hands over pointers,
    // not copies; they are rebuilt only when refreshed.
    let mut runs: Arc<Vec<t3::RunRow>> = Arc::new(Vec::new());
    let mut subs: Arc<Vec<t3::Subagent>> = Arc::new(Vec::new());
    let mut active = Vec::new();
    let mut waiting = Vec::new();
    let mut ctx: HashMap<String, t3::Ctx> = HashMap::new();
    let mut ctx_arc: Arc<HashMap<String, t3::Ctx>> = Arc::new(HashMap::new());
    let mut last_drift = now_ms();
    let mut last_full = std::time::Instant::now();
    let (mut last_runs, mut last_live, mut last_launch) = (0i64, 0i64, 0i64);
    let mut runs_day = None;
    let mut subs_day = None;
    let mut force = true;
    let mut runs_pending = true;
    let mut ctx_dirty: HashSet<String> = HashSet::new();
    let mut last_ctx_full = 0i64;
    let mut lineage_source = None;
    let mut lineage_started_at: Option<std::time::Instant> = None;
    let mut lineage_retry_at = None;
    let mut lineage_history = lineage::History::default();
    log(format!("T3 ready in {} ms: {} threads, {} sessions mapped", t0.elapsed().as_millis(), t3.threads.len(), t3.session_thread.len()));
    // WAMT_PROFILE_T3: what reopening costs, and how long each poll holds the
    // database files open, summed over a minute.
    let (mut open_us, mut held_us, mut polls, mut profile_at) = (0u128, 0u128, 0u32, std::time::Instant::now());

    loop {
        let now = now_ms();
        let day = day_of(now, off);
        let window_start = day_start_ms(day - 2, off);
        let poll_started = std::time::Instant::now();
        let version = t3_poll_open(t3, identity)?.version;
        open_us += poll_started.elapsed().as_micros();
        t3.begin()?;
        let seq = t3.max_seq()?;
        if seq < t3.last_seq {
            // The event log went backwards: a different file at the same path.
            return Err(T3Stop::Replaced);
        }
        projection_pending |= seq == observed_source.0 && version != observed_source.1;
        observed_source = (seq, version);
        let mut live_dirty = force;
        let mut days_dirty = force;
        let mut threads_dirty = false;
        let mut subs_dirty = force;
        let mut projects_dirty = false;
        if seq != t3.last_seq {
            let evs = t3.events_since(t3.last_seq, 5000)?;
            let mut refresh: HashSet<String> = HashSet::new();
            let mut sessions_dirty = false;
            for ev in &evs {
                lineage_history.note(ev);
                match ev.kind.as_str() {
                    k if k.starts_with("thread.") => {
                        refresh.insert(ev.thread.clone());
                    }
                    k if k.starts_with("project.") => projects_dirty = true,
                    k if k.starts_with("subagent.") => subs_dirty = true,
                    "provider-turn.updated" => {
                        ctx_dirty.insert(ev.thread.clone());
                    }
                    "run-attempt.created" | "run-attempt.updated" | "provider-session.attached" => sessions_dirty = true,
                    "run.updated" | "run.created" => days_dirty = true,
                    _ => {}
                }
            }
            for id in &refresh {
                // A deleted thread has no row to overwrite the old entry.
                t3.threads.remove(id);
                t3.load_threads(Some(id))?;
                threads_dirty = true;
            }
            note_launches(t3, &evs, now);
            if sessions_dirty {
                t3.load_sessions()?;
                sessions_arc = Arc::new(t3.session_thread.clone());
            }
            let items: Vec<(String, String)> = evs
                .iter()
                .filter_map(|ev| feed.on_event(ev, &t3.threads))
                .map(|it| (it.id.clone(), serde_json::to_string(&it).unwrap_or_default()))
                .collect();
            hub.push_feed(items);
            if let Some(l) = evs.last() {
                last_event_ms = l.ts;
            }
            live_dirty = true;
        }
        let mut launch_changed = false;
        if now - last_launch > 5000 {
            last_launch = now;
            let before = t3.launch_checked.len();
            launch_changed = t3.resolve_launches(now);
            threads_dirty |= launch_changed;
            cache_dirty |= launch_changed || before != t3.launch_checked.len();
        }
        // Projection writes can keep coming while a run streams. Keep them
        // pending until the next full pass instead of reloading on each poll.
        let since_full = last_full.elapsed();
        let reconcile = projects_dirty || (projection_pending && since_full >= Duration::from_secs(30))
            || (version != reconciled_version && since_full >= Duration::from_secs(60));
        let projection_reconciled = reconcile && projection_pending;
        if reconcile {
            let started = profile.then(std::time::Instant::now);
            last_full = std::time::Instant::now();
            t3.load_threads(None)?;
            t3.load_sessions()?;
            sessions_arc = Arc::new(t3.session_thread.clone());
            threads_dirty = true;
            subs_dirty = true;
            days_dirty = true;
            // Forget launch checks for threads that no longer exist.
            let before = t3.launch_checked.len();
            t3.launch_checked.retain(|id| t3.threads.contains_key(id));
            cache_dirty |= before != t3.launch_checked.len();
            reconciled_version = version;
            projection_pending = false;
            if let Some(started) = started {
                let kind = if projects_dirty { "project-event" } else if projection_reconciled { "projection-only" } else { "periodic" };
                log(format!("T3 profile reconcile {kind} {} us", started.elapsed().as_micros()));
            }
        }
        if projection_reconciled {
            lineage_history.request_reconcile();
            live_dirty = true;
        }
        if version != drift_version && now - last_drift > 10 * 60_000 {
            last_drift = now;
            drift_version = version;
            let drift = t3.json_drift();
            shared.lock().unwrap().t3_warnings = drift;
        }
        if subs_dirty || subs_day != Some(day) {
            subs_day = Some(day);
            subs = Arc::new(t3.subagents(window_start)?);
            live_dirty = true;
            days_dirty = true;
        }
        if live_dirty || now - last_live > 10_000 {
            last_live = now;
            active = t3.active_runs()?;
            waiting = t3.waiting(now)?;
            // Context fill for threads that are live or recently touched.
            // Re-read only threads whose provider turn changed, plus a full
            // pass once a minute.
            let mut want: HashSet<&str> = active.iter().map(|r| r.thread.as_str()).collect();
            for t in t3.threads.values() {
                if now - t.updated < 3 * 60 * MS_PER_MIN {
                    want.insert(&t.id);
                }
            }
            let full_ctx = now - last_ctx_full > 60_000;
            if full_ctx {
                last_ctx_full = now;
            }
            let before = ctx.len();
            ctx.retain(|id, _| want.contains(id.as_str()));
            let mut ctx_changed = before != ctx.len();
            for id in want {
                if full_ctx || ctx_dirty.contains(id) || !ctx.contains_key(id) {
                    ctx_changed = true;
                    match t3.ctx(id)? {
                        Some(c) => {
                            ctx.insert(id.to_string(), c);
                        }
                        None => {
                            ctx.remove(id);
                        }
                    }
                }
            }
            ctx_dirty.clear();
            if ctx_changed {
                ctx_arc = Arc::new(ctx.clone());
            }
        }
        runs_pending |= days_dirty || runs_day != Some(day);
        days_dirty = subs_dirty || force || runs_day != Some(day);
        if runs_pending && now - last_runs > 3000 {
            last_runs = now;
            runs_day = Some(day);
            runs = Arc::new(t3.runs_since(window_start)?);
            runs_pending = false;
            days_dirty = true;
        }
        // The indexed event watermark already read by the worker covers T3
        // changes. Launch resolution and the calendar day can move on their own.
        let source = (seq, day);
        let lineage_changed = lineage_source.replace(source) != Some(source) || launch_changed || lineage_history.reconciliation_pending();
        let lineage_due = hub.lineage_due(lineage_changed);
        let instant = std::time::Instant::now();
        let retry_ready = lineage_retry_at.is_none_or(|at| instant >= at);
        let refresh_ready = lineage_started_at.is_none_or(|at| instant - at >= Duration::from_millis(2500));
        let mut lineage_sweeping = false;
        let lineage = if lineage_due && t3.last_seq >= seq && retry_ready && refresh_ready {
            match lineage_history.reconcile_step(t3, day_start_ms(day, off), now) {
                Ok(false) => {
                    lineage_sweeping = true;
                    if profile {
                        log(format!("T3 profile lineage reconcile batch {} us", instant.elapsed().as_micros()));
                    }
                    None
                }
                Ok(true) => {
                    lineage_started_at = Some(instant);
                    Some(lineage::load(t3, off, now, &mut lineage_history))
                }
                Err(e) => {
                    lineage_started_at = Some(instant);
                    Some(Err(e))
                }
            }
        } else {
            None
        };
        t3.end();
        // Hold no file handle between polls (on Windows an open handle blocks
        // a rename or delete of the database). Everything below is in memory.
        t3.close();
        held_us += poll_started.elapsed().as_micros();
        polls += 1;
        if profile && profile_at.elapsed() >= Duration::from_secs(60) {
            log(format!(
                "T3 profile {polls} polls: reopen {} us avg, files held {} us avg, {:.3}% of the time",
                open_us / polls as u128,
                held_us / polls as u128,
                held_us as f64 / profile_at.elapsed().as_micros() as f64 * 100.0
            ));
            (open_us, held_us, polls, profile_at) = (0, 0, 0, std::time::Instant::now());
        }
        let was_stale = lineage_retry_at.is_some();
        match lineage {
            Some(Ok(inputs)) => {
                lineage_retry_at = None;
                hub.set_lineage(Some(LineageCache::new(inputs.prepare(&t3.threads))));
                if profile {
                    log(format!("T3 profile lineage published {} us", instant.elapsed().as_micros()));
                }
            }
            Some(Err(e)) => {
                log(format!("T3 lineage read error: {e}"));
                lineage_retry_at = Some(std::time::Instant::now() + Duration::from_secs(5));
            }
            None => {}
        }
        let lineage_stale = lineage_retry_at.is_some();
        if threads_dirty {
            threads_arc = Arc::new(t3.threads.clone());
        }
        {
            let mut sh = shared.lock().unwrap();
            sh.t3_error = None;
            sh.t3_busy = false;
            sh.lineage_stale = lineage_stale;
            sh.t3 = Some(T3Part {
                seq,
                threads: threads_arc.clone(),
                sessions: sessions_arc.clone(),
                active: active.clone(),
                subs: subs.clone(),
                ctx: ctx_arc.clone(),
                waiting: waiting.clone(),
                runs: runs.clone(),
                last_event_ms,
                launch_links: t3.launch.len(),
            });
        }
        if live_dirty || threads_dirty || lineage_stale != was_stale {
            publish_live(shared, hub);
        }
        if days_dirty || threads_dirty || force {
            publish_days(shared, hub, force);
        } else {
            flush_days(shared, hub);
        }
        if cache_dirty {
            let c = LaunchCache { v: 1, launch: t3.launch.clone(), checked: t3.launch_checked.clone(), scanned: true };
            if state::save(cache_path, &c).is_ok() {
                cache_dirty = false;
            }
        }
        force = false;
        // Yield between reconciliation batches with no open read transaction.
        let busy = now - last_event_ms < 30_000;
        thread::sleep(Duration::from_millis(if lineage_sweeping { 125 } else if busy { 700 } else { 1500 }));
    }
}

// ------------------------------------------------------- transcript worker

/// Adds a Codex day to a Claude day. Session ids never collide, and Codex
/// has no hourly or active-time data, so only models, sessions and subagent
/// counts are merged.
fn merge_codex_day(into: &mut DayAgg, cx: &DayAgg) {
    for (m, u) in &cx.models {
        into.models.entry(m.clone()).or_default().merge(u);
    }
    for (sid, s) in &cx.sessions {
        into.sessions.insert(sid.clone(), s.clone());
    }
    for (p, m) in &cx.subs {
        into.subs.entry(p.clone()).or_default().extend(m.clone());
    }
}

/// Claude's status line writes `cc-limits.json` on every API response. Read
/// it on the tailer's one-second tick, but only after its mtime moves; also
/// retire windows whose reset passed between writes.
fn poll_cc_limits(path: &PathBuf, last_mtime: &mut i64, shared: &Mutex<Shared>, hub: &Hub, now: i64) {
    let mut changed = false;
    if let Ok(meta) = std::fs::metadata(path) {
        let mt = tail::mtime_ms(&meta);
        if mt != *last_mtime {
            *last_mtime = mt;
            let parsed = cclimits::load(path, now);
            let mut sh = shared.lock().unwrap();
            if sh.cc_limits != parsed {
                sh.cc_limits = parsed;
                changed = true;
            }
        }
    }
    {
        let mut sh = shared.lock().unwrap();
        if let Some(c) = sh.cc_limits.as_mut() {
            let before = (c.five_hour.is_some(), c.seven_day.is_some());
            c.five_hour = c.five_hour.filter(|w| w.resets_ms > now);
            c.seven_day = c.seven_day.filter(|w| w.resets_ms > now);
            changed |= before != (c.five_hour.is_some(), c.seven_day.is_some());
        }
    }
    if changed {
        publish_live(shared, hub);
    }
}

/// Captures a day's per-project rollup while its sessions are still there,
/// before `prune` drops them. A compacted day then keeps its attribution in
/// `DayAgg.projects`, and the day roll copies it into the history file.
fn capture_projects(t: &mut tail::Tailer, shared: &Mutex<Shared>, day: i32) {
    let sh = shared.lock().unwrap();
    let empty_t: HashMap<String, t3::ThreadMeta> = HashMap::new();
    let empty_s: HashMap<String, String> = HashMap::new();
    let (threads, smap) = sh.t3.as_ref().map(|p| (p.threads.as_ref(), p.sessions.as_ref())).unwrap_or((&empty_t, &empty_s));
    for (d, a) in t.agg.days.iter_mut() {
        if *d > day - DETAIL_DAYS || !a.projects.is_empty() {
            continue;
        }
        // A day that aged out of the detail window still has its sessions;
        // one read straight into the compact window on a cold start has only
        // the tiny per-session totals. Either way the session metadata is
        // still here now, before `prune_sessions` forgets it.
        if a.sessions.is_empty() && a.compact_sessions.is_empty() {
            continue;
        }
        a.projects = payload::projects_from_day(a, &t.sessions, threads, smap);
    }
}

/// Starts the low-priority month read on its own thread. The snapshot maps
/// Claude session ids to T3 project titles, or to "No project" where a T3
/// thread has no title. Only ids and names cross into the thread.
fn spawn_backfill(
    root: &Path,
    codex_root: &Path,
    off: i32,
    day: i32,
    have: HashSet<i32>,
    session_projects: HashMap<String, String>,
) -> mpsc::Receiver<backfill::BackfillResult> {
    let (bx, cr) = (root.to_path_buf(), codex_root.to_path_buf());
    let (tx, rx) = mpsc::channel();
    thread::Builder::new().name("backfill".into()).stack_size(1 << 20).spawn(move || {
        backfill::set_low_priority();
        let r = backfill::backfill(&bx, cr.is_dir().then_some(cr.as_path()), off, day, &have, &session_projects);
        log(format!(
            "history backfill: {} days, {} ms, {} MB read",
            r.days.len(),
            r.ms,
            r.bytes / 1_000_000
        ));
        let released = sys::release_free_memory();
        if released > 0 {
            log(format!("backfill returned {} MB of freed memory", released / 1_048_576));
        }
        let _ = tx.send(r);
    })
    .unwrap();
    rx
}

/// Logs a transcripts folder that cannot be read, once per change (the log
/// names the path; health carries only the short reason).
fn note_root(what: &str, path: &Path, was: Option<tail::RootState>, now: tail::RootState) {
    match (was, now.reason()) {
        (_, Some(reason)) => log(format!("{what} folder {}: {reason}", path.display())),
        (Some(w), None) if !w.is_ok() => log(format!("{what} folder {} can be read again", path.display())),
        _ => {}
    }
}

/// Starts reading Codex sessions, resuming from the cache when it fits.
fn start_codex(codex_root: &Path, off: i32, cache: &Path) -> codex::CodexTail {
    let mut c = codex::CodexTail::new(codex_root.to_path_buf(), off);
    if let Some(saved) = state::load::<codex::CodexCache>(cache) {
        if c.restore(saved) {
            log("codex cache restored; reading only new bytes");
        }
    }
    c
}

fn tail_worker(root: PathBuf, codex_root: PathBuf, state_dir: PathBuf, shared: Arc<Mutex<Shared>>, hub: Arc<Hub>) {
    let cache_path = state_dir.join("transcripts.json");
    let cc_path = state_dir.join("cc-limits.json");
    let mut cc_mtime = -1i64;
    let history_path = state_dir.join("history.json");
    let off = shared.lock().unwrap().off;
    let mut history = history::History::load(&history_path);
    let mut t = tail::Tailer::new(root.clone(), off);
    if let Some(c) = state::load::<tail::TailCache>(&cache_path) {
        if t.restore(c) {
            log("transcript cache restored; reading only new bytes");
        } else {
            log("transcript cache ignored (version or time zone changed)");
        }
    }
    // Codex is optional: with no folder the feature is off (health says so)
    // until the folder appears. Both folders are checked on each full pass.
    let codex_path = state_dir.join("codex.json");
    let mut cx: Option<codex::CodexTail> = None;
    let (mut claude_state, mut codex_state): (Option<tail::RootState>, Option<tail::RootState>) = (None, None);
    let mut last_list_error: Option<String> = None;
    let mut cx_saved = 0i64; // save right after the first scan, so a quick restart reuses it
    let mut today = day_of(now_ms(), off);
    let (mut last_full, mut last_pub, mut last_save, mut last_prune) = (0i64, 0i64, 0i64, 0i64);
    let mut last_tracked = 0i64;
    let mut days_arc: Arc<Vec<(i32, DayAgg)>> = Arc::new(Vec::new());
    let mut week_part = payload::WeekPart::default();
    let mut month_part: Vec<payload::MonthDayOut> = Vec::new();
    let mut backfill_rx: Option<mpsc::Receiver<backfill::BackfillResult>> = None;
    let mut backfill_pending = false;
    let mut first_scan_ms = 0i64;
    let mut rebuild = false;
    let mut first = true;
    loop {
        let now = now_ms();
        poll_cc_limits(&cc_path, &mut cc_mtime, &shared, &hub, now);
        let day = day_of(now, off);
        // Transcript files are read for the whole week; session detail (names,
        // buckets, per-session lines) only for the newest three days.
        let window_start = day_start_ms(day - (WEEK_DAYS - 1), off);
        let detail_start = day_start_ms(day - 2, off);
        // Project names come from T3 metadata. Wait for it briefly before
        // compacting a day's sessions or starting the one-time month read;
        // after a minute, fall back to folder names rather than wait forever.
        let meta_ready = shared.lock().unwrap().t3.is_some() || (first_scan_ms > 0 && now - first_scan_ms > 60_000);
        if first_scan_ms > 0
            && meta_ready
            && t.agg.days.iter().any(|(d, a)| {
                *d <= day - DETAIL_DAYS && a.projects.is_empty() && (!a.sessions.is_empty() || !a.compact_sessions.is_empty())
            })
        {
            capture_projects(&mut t, &shared, day);
            t.agg.prune(day - (WEEK_DAYS - 1), now, off);
            t.prune_sessions(detail_start);
            if let Some(c) = cx.as_mut() {
                c.prune(day, detail_start, now);
            }
            last_prune = now;
            rebuild = true;
        }
        if backfill_pending && meta_ready {
            let have = history.have();
            if !backfill::missing_days(day, &have).is_empty() {
                let session_projects: HashMap<String, String> = {
                    let sh = shared.lock().unwrap();
                    sh.t3.as_ref().map(|p| {
                        p.sessions
                            .iter()
                            .map(|(sid, th)| {
                                let project = p.threads.get(th).and_then(|m| m.project.clone()).unwrap_or_else(|| projects::NO_PROJECT.to_string());
                                (sid.clone(), project)
                            })
                            .collect()
                    }).unwrap_or_default()
                };
                backfill_rx = Some(spawn_backfill(&root, &codex_root, off, day, have, session_projects));
            }
            backfill_pending = false;
        }
        let mut force = first;
        if day != today || now - last_prune > 60_000 {
            if day != today {
                log("new day: rolling the seven-day window (days 4 to 7 keep totals only)");
                force = true;
                today = day;
            }
            // A day leaving the window becomes a totals-only month entry.
            // Do this before prune drops it. The file is written only when
            // something actually moved, which happens once a day at most.
            capture_projects(&mut t, &shared, day);
            let cxd: HashMap<i32, u64> = cx
                .as_ref()
                .map(|c| c.agg.days.iter().map(|(d, a)| (*d, a.total().t.total())).collect())
                .unwrap_or_default();
            if history.capture_expired(&t.agg.days, day - (WEEK_DAYS - 1), day, &cxd) {
                match state::save(&history_path, &history) {
                    Ok(n) => log(format!("history: kept {} days in {n} bytes", history.days.len())),
                    Err(e) => log(format!("history save failed: {e}")),
                }
                rebuild = true;
            }
            t.agg.prune(day - (WEEK_DAYS - 1), now, off);
            t.prune_sessions(detail_start);
            if let Some(c) = cx.as_mut() {
                c.prune(day, detail_start, now);
            }
            last_prune = now;
        }
        let t0 = std::time::Instant::now();
        // Hot files every second, tracked files and folders every 5 s, and a
        // full sweep (which also catches resumed old sessions) every minute.
        let mut tier = 0u8;
        let changed = if now - last_full >= 60_000 {
            tier = 2;
            last_full = now;
            last_tracked = now;
            let c = t.full_scan(window_start, now);
            // Give back pages freed by parsing (most after the first pass).
            let released = sys::release_free_memory();
            if first && released > 0 {
                log(format!("returned {} MB of freed memory", released / 1_048_576));
            }
            c
        } else if now - last_tracked >= 5000 {
            tier = 1;
            last_tracked = now;
            t.poll_tracked(window_start, now)
        } else {
            t.poll_hot(window_start, now)
        };
        if tier == 2 {
            let claude_now = tail::RootState::check(&root);
            let codex_now = tail::RootState::check(&codex_root);
            if claude_state != Some(claude_now) {
                note_root("Claude Code transcripts", &root, claude_state, claude_now);
                claude_state = Some(claude_now);
                shared.lock().unwrap().tx.claude_root = claude_now;
            }
            if codex_state != Some(codex_now) {
                note_root("Codex sessions", &codex_root, codex_state, codex_now);
                codex_state = Some(codex_now);
                shared.lock().unwrap().tx.codex_root = codex_now;
            }
            if cx.is_none() && codex_now.is_ok() {
                if !first {
                    log("Codex sessions folder found; reading it");
                }
                cx = Some(start_codex(&codex_root, off, &codex_path));
            }
            // Folders under a readable root that could not be listed: each
            // distinct state is logged once.
            let list_error = t.list_error.as_ref().filter(|_| claude_now.is_ok())
                .map(|(n, first)| format!("cannot list {n} transcript folder(s); first {first}"));
            if list_error != last_list_error {
                if let Some(msg) = &list_error {
                    log(msg);
                }
                last_list_error = list_error;
            }
        }
        let mut changed = changed;
        if let Some(c) = cx.as_mut() {
            changed |= match tier {
                2 => c.full_scan(window_start, now),
                1 => c.poll_tracked(window_start, now),
                _ => c.poll_hot(window_start, now),
            };
        }
        if first {
            first_scan_ms = now;
            log(format!(
                "transcripts ready in {} ms: {} files tracked, {} MB read",
                t0.elapsed().as_millis(),
                t.stats.files,
                t.stats.bytes_read / 1_000_000
            ));
            // Fill older days on a separate low-priority thread, once T3's
            // project titles are available for attribution. The live tailer
            // keeps reading, publishing and saving while this runs.
            let have = history.have();
            let missing = backfill::missing_days(day, &have);
            backfill_pending = !missing.is_empty();
            if !backfill_pending {
                // Every day in the range has data or was checked already.
                log("history backfill: skipped, 0 days missing, 0 MB read");
            }
        }
        // Pick up a finished backfill without waiting for it: try_recv never
        // blocks the live data.
        if let Some(rx) = &backfill_rx {
            if let Ok(r) = rx.try_recv() {
                let mut added = 0;
                for d in r.days {
                    if history.upsert(d) {
                        added += 1;
                    }
                }
                // Empty days still count: recording them is what makes the
                // next start skip the read instead of re-reading the logs.
                let checked = history.mark_checked(r.checked);
                if added > 0 || checked {
                    history.trim(day);
                    match state::save(&history_path, &history) {
                        Ok(n) => log(format!("history: backfilled {added} days, {} days kept in {n} bytes ({} checked)", history.days.len(), history.checked.len())),
                        Err(e) => log(format!("history save failed: {e}")),
                    }
                }
                if added > 0 {
                    rebuild = true;
                }
                backfill_rx = None;
            }
        }
        if changed || force || rebuild || now - last_pub >= 5000 {
            last_pub = now;
            let anchors = shared.lock().unwrap().anchors();
            let window = t.agg.window(now, &anchors);
            let fresh = changed || force || rebuild;
            if fresh {
                let cxd: HashMap<i32, u64> = cx
                    .as_ref()
                    .map(|c| c.agg.days.iter().map(|(d, a)| (*d, a.total().t.total())).collect())
                    .unwrap_or_default();
                week_part = build_week(&t.agg.week(day), &cxd, &t.agg.week_hits, off);
                month_part = payload::build_month(&history, &week_part, day);
                let mut v: Vec<(i32, DayAgg)> = Vec::with_capacity(3);
                for d in [day, day - 1, day - 2] {
                    let mut a = t.agg.days.get(&d).cloned();
                    // Codex joins the day's totals and lists (weight 0).
                    if let Some(cd) = cx.as_ref().and_then(|c| c.agg.days.get(&d)) {
                        merge_codex_day(a.get_or_insert_with(DayAgg::default), cd);
                    }
                    if let Some(a) = a {
                        v.push((d, a));
                    }
                }
                days_arc = Arc::new(v);
            }
            // Last 6 hours in 5-minute buckets.
            let step = 5 * MS_PER_MIN;
            let end = now - now.rem_euclid(step) + step;
            let start = end - 72 * step;
            let mut spark = vec![[0.0f64; 4]; 72];
            let mut spark_obs = vec![0.0f64; 72];
            for (m, c) in t.agg.mins.range(start / MS_PER_MIN..) {
                let i = ((m * MS_PER_MIN - start) / step) as usize;
                if i < 72 {
                    for f in 0..4 {
                        spark[i][f] += c.w[f];
                    }
                    spark_obs[i] += c.o;
                }
            }
            let sessions: HashMap<String, tail::SessionInfo> = t
                .sessions
                .iter()
                .chain(cx.iter().flat_map(|c| c.sessions.iter()))
                .filter(|(_, s)| s.last >= detail_start)
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            let woke: Vec<String> = std::mem::take(&mut t.woke);
            let hits: Vec<i64> = std::mem::take(&mut t.new_hits);
            let mut feed_items = Vec::new();
            {
                let mut sh = shared.lock().unwrap();
                sh.tx.days = days_arc.clone();
                sh.tx.week = week_part.clone();
                sh.tx.month = month_part.clone();
                sh.tx.history_projects = Arc::new(history.days.iter().map(|d| (d.day, d.projects.clone())).collect());
                sh.tx.week_projects = Arc::new(t.agg.days.iter().filter(|(_, a)| !a.projects.is_empty()).map(|(d, a)| (*d, a.projects.clone())).collect());
                sh.tx.sessions = Arc::new(sessions);
                sh.tx.window = Some(window);
                sh.tx.spark_start = start;
                sh.tx.spark = spark;
                sh.tx.spark_obs = spark_obs;
                sh.tx.stats = t.stats.clone();
                sh.tx.hits = t.agg.hits.clone();
                sh.tx.codex_limit = cx.as_ref().and_then(|c| c.limit.clone());
                sh.tx.ready = true;
                let mapped: HashSet<String> = sh.t3.as_ref().map(|p| p.sessions.keys().cloned().collect()).unwrap_or_default();
                if !first {
                    for s in woke {
                        if mapped.contains(&s) {
                            continue;
                        }
                        let info = t.sessions.get(&s);
                        let label = info
                            .and_then(|i| i.title.clone().or_else(|| i.cwd.as_deref().map(|c| crate::timeutil::path_base(c).to_string())))
                            .unwrap_or_else(|| s.chars().take(8).collect());
                        let app = info.and_then(|i| i.ep.clone());
                        let model = info.and_then(|i| i.model.clone());
                        let project = crate::projects::attribute(false, None, info.and_then(|i| i.cwd.as_deref()));
                        feed_items.push(feed::session_item(&s, now, label, project, app, model));
                    }
                    for h in hits {
                        feed_items.push(feed::limit_item(h));
                    }
                }
            }
            hub.push_feed(feed_items.into_iter().map(|it| (it.id.clone(), serde_json::to_string(&it).unwrap_or_default())).collect());
            publish_live(&shared, &hub);
            if fresh {
                publish_days(&shared, &hub, force);
                rebuild = false;
            }
        }
        flush_days(&shared, &hub);
        if t.agg.dirty && now - last_save >= 60_000 {
            last_save = now;
            match state::save(&cache_path, &t.to_cache()) {
                Ok(n) => {
                    t.agg.dirty = false;
                    if first || n > 400_000 {
                        log(format!("cache saved: {} KB", n / 1024));
                    }
                }
                Err(e) => log(format!("cache save failed: {e}")),
            }
        }
        if let Some(c) = cx.as_mut() {
            if c.agg.dirty && now - cx_saved >= 60_000 {
                cx_saved = now;
                match state::save(&codex_path, &c.to_cache()) {
                    Ok(_) => c.agg.dirty = false,
                    Err(e) => log(format!("codex cache save failed: {e}")),
                }
            }
        }
        first = false;
        thread::sleep(Duration::from_millis(1000));
    }
}

fn main() {
    // Bare `--version` / `--help`: print and stop before touching anything.
    // The Homebrew formula test and `brew install` users rely on this.
    for arg in std::env::args().skip(1) {
        match arg.as_str() {
            "--version" | "-V" => {
                println!("wamt {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "--help" | "-h" => {
                println!("wamt {} - token observation layer for T3 Code, Claude Code and Codex", env!("CARGO_PKG_VERSION"));
                println!("Runs the dashboard on WAMT_BIND (default 127.0.0.1:7317). All settings are env vars; see the README configuration table.");
                println!("wamt control on|link|status|log|off: let the dashboard act on T3 agents. Off by default.");
                return;
            }
            _ => {}
        }
    }
    let cfg = config();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "control") {
        let at = control::Place { dir: cfg.state_dir, t3_db: cfg.t3_db, bind: cfg.bind };
        std::process::exit(control::cli(&args[1..], &at));
    }
    let listener = match TcpListener::bind(&cfg.bind) {
        Ok(l) => l,
        Err(e) => {
            log(format!("cannot listen on {}: {e}", cfg.bind));
            std::process::exit(1);
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(7317);
    if let Some(raw) = std::env::var("WAMT_UTC_OFFSET_MIN").ok().filter(|v| !v.trim().is_empty()) {
        match timeutil::offset_override(&raw) {
            Some((n, true)) => log(format!("WAMT_UTC_OFFSET_MIN={} is beyond 14 hours either way; using {n}", raw.trim())),
            None => log(format!("WAMT_UTC_OFFSET_MIN={} is not a whole number of minutes; using the machine offset", raw.trim())),
            Some(_) => {}
        }
    }
    log(format!(
        "who ate my tokens? on http://{} (utc offset {} min, T3 {}, transcripts {}, state {})",
        cfg.bind,
        cfg.off,
        cfg.t3_db.display(),
        cfg.claude_root.display(),
        std::path::absolute(&cfg.state_dir).unwrap_or_else(|_| cfg.state_dir.clone()).display()
    ));
    let mut state = Shared::new(cfg.off);
    state.t3_environment = t3::environment_id(&cfg.t3_db);
    let shared = Arc::new(Mutex::new(state));
    let hub = Hub::new();
    publish_live(&shared, &hub);
    publish_days(&shared, &hub, true);
    {
        let (s, h, db, sd) = (shared.clone(), hub.clone(), cfg.t3_db.clone(), cfg.state_dir.clone());
        thread::Builder::new().name("t3".into()).stack_size(1 << 20).spawn(move || t3_worker(db, sd, s, h)).unwrap();
    }
    {
        let (s, h, root, sd) = (shared.clone(), hub.clone(), cfg.claude_root.clone(), cfg.state_dir.clone());
        let cx = cfg.codex_root.clone();
        thread::Builder::new().name("tail".into()).stack_size(1 << 20).spawn(move || tail_worker(root, cx, sd, s, h)).unwrap();
    }
    let ui = match cfg.ui {
        Some(p) => http::Ui::Disk(p),
        None => http::Ui::Embedded(UI),
    };
    let control = control::Control::new(cfg.state_dir.clone(), cfg.t3_db.clone(), listener.local_addr().ok());
    let server = Arc::new(http::Server { control, hub, shared: shared.clone(), t3_db: cfg.t3_db.clone(), ui, assets: ASSETS, port, extra_hosts: cfg.extra_hosts });
    server.run(listener);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn wait_for(shared: &Mutex<Shared>, what: &str, ok: impl Fn(&Shared) -> bool) {
        let t0 = Instant::now();
        while !ok(&shared.lock().unwrap()) {
            assert!(t0.elapsed() < Duration::from_secs(40), "timed out waiting for {what}");
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// A poll holds the files for milliseconds, so a rename or delete may
    /// need a short retry. Before the worker closed its connection between
    /// polls, Windows refused these for as long as wamt ran.
    fn retry(what: &str, f: impl Fn() -> std::io::Result<()>) {
        let t0 = Instant::now();
        while let Err(e) = f() {
            assert!(t0.elapsed() < Duration::from_secs(3), "{what} refused while the T3 worker runs: {e}");
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn add_thread(db: &Path, id: &str, seq: i64) {
        let c = rusqlite::Connection::open(db).unwrap();
        c.execute(
            "INSERT INTO orchestration_v2_projection_threads VALUES (?1,'p1',?1,'2026-11-17T10:00:00.000Z','2026-11-17T10:00:00.000Z',NULL,NULL,'{}','claudeAgent','claudeAgent')",
            [id],
        )
        .unwrap();
        c.execute("INSERT INTO orchestration_events VALUES (?1,'thread.created',?2,'2026-11-17T10:00:00.000Z','{}')", rusqlite::params![seq, id])
            .unwrap();
    }

    /// The T3 worker, mid-loop, never stops the database from being replaced
    /// or renamed, and follows whatever file sits at the path afterwards.
    #[test]
    fn t3_worker_lets_the_database_be_replaced_or_renamed_mid_loop() {
        let db = t3::tests::fixture("worker-rename", false);
        let dir = db.parent().unwrap().to_path_buf();
        let state = dir.join("state");
        std::fs::create_dir_all(&state).unwrap();
        let shared = Arc::new(Mutex::new(Shared::new(0)));
        let hub = Hub::new();
        {
            let (s, h, d, sd) = (shared.clone(), hub.clone(), db.clone(), state.clone());
            thread::spawn(move || t3_worker(d, sd, s, h));
        }
        let has = |id: &'static str| move |sh: &Shared| sh.t3.as_ref().is_some_and(|p| p.threads.contains_key(id));
        wait_for(&shared, "the first load", has("kid"));
        thread::sleep(Duration::from_secs(2));

        // An atomic replace, as an app or a backup tool swaps a file.
        let next = dir.join("statev2.next");
        std::fs::copy(&db, &next).unwrap();
        add_thread(&next, "swapped", 3);
        retry("replacing the database", || std::fs::rename(&next, &db));
        wait_for(&shared, "the replaced file", has("swapped"));

        // Renamed away: the worker says so, and lets go of it.
        let moved = dir.join("statev2.old");
        retry("renaming the database", || std::fs::rename(&db, &moved));
        wait_for(&shared, "the worker to notice", |sh| sh.t3.is_none() && sh.t3_error.as_deref() == Some("database file not found"));

        // A new file at the path is read from then on.
        std::fs::copy(&moved, &db).unwrap();
        add_thread(&db, "restored", 4);
        wait_for(&shared, "the new file", has("restored"));
        retry("deleting the old file", || std::fs::remove_file(&moved));
    }

    /// While another process holds the database lock, the worker and every
    /// `/api/thread` read say busy, so the page gets one steady 503 and no
    /// 500. A held lock now surfaces while connecting, since the worker
    /// reopens on every poll.
    #[test]
    fn a_held_lock_reads_as_busy_from_the_worker_and_the_drill_down() {
        let db = t3::tests::fixture("worker-lock", false);
        let state = db.parent().unwrap().join("state");
        std::fs::create_dir_all(&state).unwrap();
        let shared = Arc::new(Mutex::new(Shared::new(0)));
        let hub = Hub::new();
        {
            let (s, h, d, sd) = (shared.clone(), hub.clone(), db.clone(), state.clone());
            thread::spawn(move || t3_worker(d, sd, s, h));
        }
        let loaded = |sh: &Shared| sh.t3.as_ref().is_some_and(|p| p.threads.contains_key("kid"));
        wait_for(&shared, "the first load", loaded);
        let writer = rusqlite::Connection::open(&db).unwrap();
        writer.execute_batch("BEGIN EXCLUSIVE").unwrap();
        wait_for(&shared, "the worker to meet the lock", |sh| sh.t3.is_none());
        let now = crate::timeutil::parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        // Long enough for the worker to fail a reopen and a fresh open.
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_secs(8) {
            {
                let sh = shared.lock().unwrap();
                assert!(sh.t3.is_some() || sh.t3_busy, "down for a held lock, but not busy: {:?}", sh.t3_error);
            }
            assert!(matches!(drill::build(&shared, &db, "kid", now, None), Err(drill::DrillErr::Busy)));
        }
        writer.execute_batch("COMMIT").unwrap();
        wait_for(&shared, "the reload after the lock", loaded);
        assert!(drill::build(&shared, &db, "kid", now, None).is_ok());
    }
}
