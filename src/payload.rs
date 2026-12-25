//! Joins T3 structure with transcript numbers and renders the two JSON
//! payloads the page uses: `live` (now, about once a second) and `days`
//! (today, yesterday, the day before; only when something changed).

use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use crate::agg::{ColdUse, DayAgg, Use, WeekDay, WindowEst, WEEK_DAYS};
use crate::history::{History, MONTH_DAYS};
use crate::projects::{self, ProjectMap, NO_PROJECT, OTHER};
use crate::sys::{memory_bytes, Sys};
use crate::t3::{ActiveRun, Ctx, Pr, RunRow, Subagent, ThreadMeta, Waiting};
use crate::tail::{SessionInfo, TailStats};
use crate::timeutil::{day_label, day_of, day_start_ms, MS_PER_HOUR, MS_PER_MIN};
use crate::transcript::FAMILIES;

/// The T3 side, refreshed by the T3 worker.
#[derive(Default)]
pub struct T3Part {
    pub seq: i64,
    pub threads: Arc<HashMap<String, ThreadMeta>>,
    pub sessions: Arc<HashMap<String, String>>,
    pub active: Vec<ActiveRun>,
    pub subs: Arc<Vec<Subagent>>,
    pub ctx: Arc<HashMap<String, Ctx>>,
    pub waiting: Vec<Waiting>,
    pub runs: Arc<Vec<RunRow>>,
    pub last_event_ms: i64,
    pub launch_links: usize,
}

/// The transcript side, refreshed by the tail worker.
#[derive(Default)]
pub struct TxPart {
    pub days: Arc<Vec<(i32, DayAgg)>>,
    /// The 7-day strip: daily totals only.
    pub week: WeekPart,
    /// The 30-day strip: history days plus the seven kept days.
    pub month: Vec<MonthDayOut>,
    /// Per-project maps for history days (older than the seven kept).
    pub history_projects: Arc<BTreeMap<i32, ProjectMap>>,
    /// Captured maps for the compacted days inside the seven-day window.
    pub week_projects: Arc<BTreeMap<i32, ProjectMap>>,
    pub sessions: Arc<HashMap<String, SessionInfo>>,
    pub window: Option<WindowEst>,
    pub spark_start: i64,
    pub spark: Vec<[f64; 4]>,
    pub spark_obs: Vec<f64>,
    pub stats: TailStats,
    /// Limit hits (deduped) inside the 3-day window.
    pub hits: Vec<i64>,
    /// Codex's own limit meter (the latest seen).
    pub codex_limit: Option<crate::codex::CodexLimit>,
    /// Whether the Claude Code and Codex transcript folders can be read.
    pub claude_root: crate::tail::RootState,
    pub codex_root: crate::tail::RootState,
    pub ready: bool,
}

/// Daily totals for one of the last 7 days (no per-session detail).
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct WeekDayOut {
    pub day: String,
    pub start: i64,
    /// Claude totals: tokens, requests, weighted units.
    pub total: Use,
    /// Weighted units per model family (opus, sonnet, haiku, other).
    pub fam: [f64; 4],
    /// Codex tokens that day (Codex has no weight).
    pub codex_tokens: u64,
    /// Weighted units per local hour (all Claude families).
    pub hours: Vec<f64>,
    pub active_min: u32,
}

/// The week as a whole.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct WeekInfo {
    /// Weighted units over the 7 days.
    pub total_w: f64,
    pub codex_tokens: u64,
    /// Weekly-limit hits in the window. The page anchors a cap to a hit that
    /// falls inside the calibrated weekly window; no cap is computed here.
    pub hits: Vec<i64>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct WeekPart {
    pub days: Vec<WeekDayOut>,
    pub info: WeekInfo,
}

// Serialization write buffers. `to_writer` grows a Vec by doubling and frees
// that chain on every call; keeping one buffer per worker thread and clearing
// it instead makes the allocator see a single stable size. The tail and T3
// workers (which compose most often) are long-lived, so their buffers persist.
thread_local! {
    static LIVE_BUF: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
    static DAYS_BUF: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Copies a write buffer into an exactly sized String for the hub's Arc.
/// serde_json emits UTF-8 only, so the validation and fallback never trigger.
fn json_string(buf: &[u8]) -> String {
    String::from_utf8(buf.to_vec()).unwrap_or_else(|_| "{}".into())
}

/// One day of the month strip: the same totals-only fields the history file
/// keeps, with the day as a label the page can read directly.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct MonthDayOut {
    pub day: String,
    /// input, output, cache read, cache write 5m, cache write 1h.
    pub t: [u64; 5],
    pub n: u64,
    pub w: f64,
    /// Weighted units per model family: opus, sonnet, haiku, other.
    pub fam: [f64; 4],
    pub codex_tokens: u64,
    pub active_min: u32,
}

/// History days plus the seven kept days, oldest first, at most a month.
/// The seven-day part is built from the same summaries as `week`, so the
/// month and the strip always agree on today's numbers.
pub fn build_month(history: &History, week: &WeekPart, today: i32) -> Vec<MonthDayOut> {
    let mut out: Vec<MonthDayOut> = history
        .days
        .iter()
        .filter(|d| d.day >= today - (MONTH_DAYS - 1) && d.day < today - (WEEK_DAYS - 1))
        .map(|d| MonthDayOut {
            day: day_label(d.day),
            t: d.t,
            n: d.n,
            w: round2(d.w),
            fam: d.fam.map(round2),
            codex_tokens: d.codex_tokens,
            active_min: d.active_min,
        })
        .collect();
    for d in &week.days {
        out.push(MonthDayOut {
            day: d.day.clone(),
            t: [d.total.t.input, d.total.t.output, d.total.t.cache_read, d.total.t.cache_w5m, d.total.t.cache_w1h],
            n: d.total.n,
            w: round2(d.total.w),
            fam: d.fam,
            codex_tokens: d.codex_tokens,
            active_min: d.active_min,
        });
    }
    out.sort_by(|a, b| a.day.cmp(&b.day));
    out.dedup_by(|a, b| a.day == b.day);
    if out.len() > MONTH_DAYS as usize {
        let extra = out.len() - MONTH_DAYS as usize;
        out.drain(..extra);
    }
    out
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

/// One row of the "Who ate it, by project" plate. Dollars are weight / 1e6.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct ProjectOut {
    pub name: String,
    pub w30: f64,
    pub w7: f64,
    pub n30: u64,
    pub out30: u64,
    /// PRs linked from this project's threads inside the 30-day window.
    pub prs: usize,
    /// How many of those are merged.
    pub merged: usize,
    /// Weighted units per day, oldest first, exactly thirty values.
    pub days: Vec<f64>,
}

#[derive(Default)]
struct ProjectAcc {
    w30: f64,
    w7: f64,
    n30: u64,
    out30: u64,
    days: Vec<f64>,
    prs: HashSet<(String, i64)>,
    merged: HashSet<(String, i64)>,
}

/// The 30-day rollup: history days plus the seven kept days, per project,
/// sorted by weight and capped at fifteen rows. PRs are counted from T3
/// thread metadata only; a PR linked by two threads of one project is counted
/// once there.
pub fn build_projects(sh: &Shared, now: i64) -> Vec<ProjectOut> {
    let today = day_of(now, sh.off);
    let start = day_start_ms(today - (MONTH_DAYS - 1), sh.off);
    let empty_threads = HashMap::new();
    let empty_map = HashMap::new();
    let threads = sh.t3.as_ref().map(|t| t.threads.as_ref()).unwrap_or(&empty_threads);
    let smap = sh.t3.as_ref().map(|t| t.sessions.as_ref()).unwrap_or(&empty_map);

    let mut acc: BTreeMap<String, ProjectAcc> = BTreeMap::new();
    for back in 0..MONTH_DAYS {
        let day = today - back;
        let map: ProjectMap = if day >= today - (WEEK_DAYS - 1) {
            sh.tx
                .days
                .iter()
                .find(|(d, _)| *d == day)
                .and_then(|(_, a)| if a.sessions.is_empty() { None } else { Some(projects_from_day(a, &sh.tx.sessions, threads, smap)) })
                .or_else(|| sh.tx.week_projects.get(&day).cloned())
                .unwrap_or_default()
        } else {
            sh.tx.history_projects.get(&day).cloned().unwrap_or_default()
        };
        let idx = (MONTH_DAYS - 1 - back) as usize;
        for (name, u) in map {
            let e = acc.entry(name).or_insert_with(|| ProjectAcc { days: vec![0.0; MONTH_DAYS as usize], ..Default::default() });
            e.w30 += u.w;
            e.n30 += u.n;
            e.out30 += u.out;
            if back < WEEK_DAYS {
                e.w7 += u.w;
            }
            if idx < e.days.len() {
                e.days[idx] += u.w;
            }
        }
    }

    for th in threads.values() {
        let name = th.project.clone().unwrap_or_else(|| NO_PROJECT.to_string());
        for p in &th.prs {
            if p.linked < start || p.linked > now {
                continue;
            }
            let e = acc.entry(name.clone()).or_insert_with(|| ProjectAcc { days: vec![0.0; MONTH_DAYS as usize], ..Default::default() });
            let key = (p.repo.clone(), p.n);
            if e.prs.insert(key.clone()) && p.state.as_deref().is_some_and(|s| s.eq_ignore_ascii_case("merged")) {
                e.merged.insert(key);
            }
        }
    }

    // The plate shows at most fifteen rows. Fold the tail into "Other"
    // instead of dropping it, so the rows always add up to the month.
    if acc.len() > MAX_PROJECT_ROWS {
        let mut ranked: Vec<_> = acc.into_iter().collect();
        ranked.sort_by(|a, b| {
            b.1.w30
                .partial_cmp(&a.1.w30)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        let mut kept: BTreeMap<String, ProjectAcc> = ranked.drain(..MAX_PROJECT_ROWS - 1).collect();
        let mut other = kept.remove(OTHER).unwrap_or_default();
        if other.days.len() != MONTH_DAYS as usize {
            other.days = vec![0.0; MONTH_DAYS as usize];
        }
        for (_, e) in ranked {
            other.w30 += e.w30;
            other.w7 += e.w7;
            other.n30 += e.n30;
            other.out30 += e.out30;
            for (i, w) in e.days.into_iter().enumerate() {
                if i < other.days.len() {
                    other.days[i] += w;
                }
            }
            other.prs.extend(e.prs);
            other.merged.extend(e.merged);
        }
        kept.insert(OTHER.to_string(), other);
        acc = kept;
    }

    let mut out: Vec<ProjectOut> = acc
        .into_iter()
        .map(|(name, e)| ProjectOut {
            name,
            w30: round2(e.w30),
            w7: round2(e.w7),
            n30: e.n30,
            out30: e.out30,
            prs: e.prs.len(),
            merged: e.merged.len(),
            days: e.days.into_iter().map(round2).collect(),
        })
        .collect();
    out.sort_by(|a, b| b.w30.partial_cmp(&a.w30).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.name.cmp(&b.name)));
    out
}

/// Rows shown by the project plate; the rest are folded into "Other".
const MAX_PROJECT_ROWS: usize = 15;

/// Short display forms for the tip lines: "612K", "1.2M".
fn big_num(n: f64) -> String {
    let n = n.max(0.0);
    let (v, unit) = if n >= 1e6 { (n / 1e6, "M") } else if n >= 1e3 { (n / 1e3, "K") } else { (n, "") };
    let s = if v >= 10.0 || unit.is_empty() { (v.round() as u64).to_string() } else { format!("{v:.1}") };
    s + unit
}
/// Weights are list-price micro-dollars, so dollars are weight / 1e6. Cents
/// show below $100 only and larger sums get thousands separators, as `usd()`
/// does on the page.
fn usd_s(w: f64) -> String {
    let cents = (w.max(0.0) / 1e4).round() as u64;
    if cents < 10_000 {
        return format!("${}.{:02}", cents / 100, cents % 100);
    }
    let digits = ((cents + 50) / 100).to_string();
    let mut out = String::from("$");
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}
fn pct_s(share: f64) -> String {
    if share > 0.0 && share < 0.005 {
        return "under 1%".into();
    }
    format!("{}%", (share * 100.0).round() as i64)
}
/// Builds the 7-day payload from compact day summaries (oldest first).
/// `codex` maps a local day to Codex tokens that day.
pub fn build_week(claude: &[WeekDay], codex: &HashMap<i32, u64>, hits: &[i64], off: i32) -> WeekPart {
    let mut info = WeekInfo { hits: hits.to_vec(), ..Default::default() };
    let days: Vec<WeekDayOut> = claude
        .iter()
        .map(|d| {
            let cx = codex.get(&d.day).copied().unwrap_or(0);
            info.total_w += d.total.w;
            info.codex_tokens += cx;
            WeekDayOut {
                day: day_label(d.day),
                start: day_start_ms(d.day, off),
                total: d.total.clone(),
                fam: d.fam.map(round2),
                codex_tokens: cx,
                hours: d.hours.iter().map(|h| round2(*h)).collect(),
                active_min: d.active_min,
            }
        })
        .collect();
    WeekPart { days, info }
}

pub struct Shared {
    pub off: i32,
    pub t3: Option<T3Part>,
    pub t3_environment: Option<String>,
    pub t3_error: Option<String>,
    /// The last T3 read failed because a writer held the lock; it passes.
    pub t3_busy: bool,
    pub lineage_stale: bool,
    pub t3_problems: Vec<String>,
    /// Payload keys T3 seems to have renamed (numbers may be off).
    pub t3_warnings: Vec<String>,
    pub tx: TxPart,
    /// Claude Code's own limits, read from the state dir by the tail worker.
    pub cc_limits: Option<crate::cclimits::CcLimits>,
    pub sys: Sys,
    pub last_days_json: i64,
    /// A days update was throttled and still needs publishing.
    pub days_pending: bool,
}

impl Shared {
    pub fn new(off: i32) -> Self {
        Shared {
            off,
            t3: None,
            t3_environment: None,
            t3_error: None,
            t3_busy: false,
            lineage_stale: false,
            t3_problems: Vec::new(),
            t3_warnings: Vec::new(),
            tx: TxPart::default(),
            cc_limits: None,
            sys: Sys::new(),
            last_days_json: 0,
            days_pending: false,
        }
    }

    pub fn anchors(&self) -> Vec<i64> {
        self.t3
            .as_ref()
            .map(|t| {
                let mut v: Vec<i64> = t.threads.values().filter_map(|m| m.reset_at).collect();
                v.sort_unstable();
                v.dedup();
                v
            })
            .unwrap_or_default()
    }
}

/// Where a Claude session came from.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum App {
    T3,
    /// A T3 Code session not (yet) matched to a T3 thread.
    T3code,
    Desktop,
    Cli,
    Sdk,
    Notetaker,
    /// A Codex session T3 does not know (the ones it knows count as T3).
    Codex,
    Other,
}

pub(crate) fn app_of(session: &str, info: Option<&SessionInfo>, map: &HashMap<String, String>) -> App {
    if map.contains_key(session) {
        return App::T3;
    }
    let Some(i) = info else { return App::Other };
    if i.obs {
        return App::Notetaker;
    }
    match i.ep.as_deref() {
        Some(crate::codex::EP) => App::Codex,
        Some("t3-code") => App::T3code,
        Some("claude-desktop") => App::Desktop,
        Some("cli") => App::Cli,
        Some(e) if e.starts_with("sdk") => App::Sdk,
        _ => App::Other,
    }
}

fn base_name(p: &str) -> &str {
    crate::timeutil::path_base(p)
}

fn session_label(session: &str, info: Option<&SessionInfo>) -> String {
    if let Some(i) = info {
        if let Some(t) = i.title.as_deref().filter(|t| !t.is_empty()) {
            return t.to_string();
        }
        if let Some(c) = i.cwd.as_deref() {
            return base_name(c).to_string();
        }
    }
    session.chars().take(8).collect()
}

/// The project one transcript session belongs to, named the same way in every
/// payload: the T3 project title, else the working-folder name.
fn session_project(
    sid: &str,
    info: Option<&SessionInfo>,
    threads: &HashMap<String, ThreadMeta>,
    smap: &HashMap<String, String>,
) -> String {
    let (is_t3, project, cwd) = match app_of(sid, info, smap) {
        App::T3 => {
            let th = smap.get(sid).map(String::as_str).unwrap_or("");
            (true, threads.get(th).and_then(|m| m.project.as_deref()), None)
        }
        _ => (false, None, info.and_then(|i| i.cwd.as_deref())),
    };
    projects::attribute(is_t3, project, cwd)
}

/// Rolls one day's sessions up by project, the same way `compose_days`
/// builds its source list: a T3 session takes its thread's project title,
/// everything else takes the session's working-folder name. A session's
/// models already carry their weight; Codex models have weight 0 and still
/// contribute requests and output tokens.
pub fn projects_from_day(
    agg: &DayAgg,
    sessions: &HashMap<String, SessionInfo>,
    threads: &HashMap<String, ThreadMeta>,
    smap: &HashMap<String, String>,
) -> ProjectMap {
    let mut full = ProjectMap::new();
    let name_of = |sid: &str, info: Option<&SessionInfo>| session_project(sid, info, threads, smap);
    if !agg.sessions.is_empty() {
        for (sid, s) in &agg.sessions {
            let (mut w, mut n, mut out) = (0.0, 0, 0);
            for u in s.models.values() {
                w += u.w;
                n += u.n;
                out += u.t.output;
            }
            projects::add(&mut full, &name_of(sid, sessions.get(sid)), w, n, out);
        }
    } else {
        // A cold start reads days 4 to 7 straight into compact days. Their
        // session detail was never built, but the tiny totals were, and the
        // session metadata is still here when `capture_projects` runs.
        for (sid, u) in &agg.compact_sessions {
            projects::add(&mut full, &name_of(sid, sessions.get(sid)), u.w, u.n, u.out);
        }
    }
    projects::fold(&full)
}

// ---------------------------------------------------------------- live

#[derive(Serialize)]
struct ThreadOut<'a> {
    id: &'a str,
    title: &'a str,
    project: Option<&'a str>,
    parent: Option<&'a str>,
    launcher: Option<&'a str>,
    rel: Option<&'a str>,
    model: Option<&'a str>,
    effort: Option<&'a str>,
    fast: bool,
    source: Option<&'a str>,
    created: i64,
    updated: i64,
    settled: Option<i64>,
    snoozed: Option<i64>,
    reset_at: Option<i64>,
    branch: Option<&'a str>,
    archived: bool,
    prs: usize,
    pr: Option<&'a Pr>,
    /// Weighted usage in roughly the last 30 minutes (today's 10-minute
    /// buckets that overlap it), for the runaway alert.
    #[serde(skip_serializing_if = "is_zero")]
    eat30: f64,
    run: Option<&'a ActiveRun>,
    ctx: Option<&'a Ctx>,
    waiting: Option<&'a Waiting>,
    today: Option<Use>,
    last_req: i64,
}

#[derive(Serialize)]
struct OutsideOut {
    id: String,
    label: String,
    app: App,
    cwd: Option<String>,
    last: i64,
    model: Option<String>,
    active: bool,
    today: Use,
}

#[derive(Serialize)]
struct NotetakerOut {
    last: i64,
    active: bool,
    model: Option<String>,
    today: Use,
}

#[derive(Serialize)]
struct WindowOut<'a> {
    #[serde(flatten)]
    est: &'a WindowEst,
    /// used / cap.used, when a cap reference exists.
    pct: Option<f64>,
}

#[derive(Serialize, Default)]
struct TodayOut {
    tokens: u64,
    output: u64,
    calls: u64,
    active_min: u32,
    runs: usize,
    runs_live: usize,
    threads: usize,
    subagents: usize,
    subagents_live: usize,
    prs: usize,
    hits: usize,
    waiting: usize,
}

#[derive(Serialize)]
struct Health<'a> {
    t3: &'a str,
    t3_environment: Option<&'a str>,
    t3_error: Option<&'a str>,
    lineage_stale: bool,
    problems: &'a [String],
    warnings: &'a [String],
    seq: i64,
    last_event: i64,
    tx_ready: bool,
    /// The transcript folders exist and can be read. False with a short
    /// reason ("missing", "not a folder", "unreadable"), so a wrong path is
    /// not mistaken for a fresh install with no sessions yet.
    claude_root_ok: bool,
    claude_root_error: Option<&'static str>,
    codex_root_ok: bool,
    codex_root_error: Option<&'static str>,
    files: usize,
    bytes_read: u64,
    scan_ms: u64,
    mem: u64,
    cpu: f64,
    cpu_machine: f64,
    cpu_minute: f64,
    cpu_peak: f64,
    uptime: u64,
    launch_links: usize,
}

#[derive(Serialize)]
struct Live<'a> {
    now: i64,
    off: i32,
    families: [&'static str; 4],
    health: Health<'a>,
    today: TodayOut,
    window: Option<WindowOut<'a>>,
    spark: SparkOut<'a>,
    threads: Vec<ThreadOut<'a>>,
    subs: Vec<&'a Subagent>,
    outside: Vec<OutsideOut>,
    notetaker: Option<NotetakerOut>,
    /// Tokens per project today, most first, for the page's daily budgets.
    projects_today: Vec<ProjectToday>,
    /// Agents that keep failing, for the page's failure rule.
    failing: Vec<Failing<'a>>,
    /// Codex's own limit meter, when Codex is read and has reported one.
    codex_limit: Option<&'a crate::codex::CodexLimit>,
    /// Claude Code's own limits, when its status line has reported them.
    cc_limits: Option<&'a crate::cclimits::CcLimits>,
}

#[derive(Serialize)]
struct SparkOut<'a> {
    start: i64,
    step: i64,
    w: &'a [[f64; 4]],
    obs: &'a [f64],
}

/// One project's tokens today, cache reads included. Unlike the 30-day rows
/// nothing is folded into "Other", so the rows add up to `today.tokens` and a
/// small project can still have a budget.
#[derive(Serialize)]
struct ProjectToday {
    name: String,
    tokens: u64,
}

fn projects_today(
    day: Option<&DayAgg>,
    sessions: &HashMap<String, SessionInfo>,
    threads: &HashMap<String, ThreadMeta>,
    smap: &HashMap<String, String>,
) -> Vec<ProjectToday> {
    let mut sums: HashMap<String, u64> = HashMap::new();
    for (sid, s) in day.iter().flat_map(|d| d.sessions.iter()) {
        let tokens: u64 = s.models.values().map(|u| u.t.total()).sum();
        if tokens > 0 {
            *sums.entry(session_project(sid, sessions.get(sid), threads, smap)).or_default() += tokens;
        }
    }
    let mut out: Vec<_> = sums.into_iter().map(|(name, tokens)| ProjectToday { name, tokens }).collect();
    out.sort_unstable_by(|a, b| b.tokens.cmp(&a.tokens).then_with(|| a.name.cmp(&b.name)));
    out
}

/// An agent whose latest runs all failed.
#[derive(Serialize, Debug, PartialEq)]
struct Failing<'a> {
    thread: &'a str,
    title: &'a str,
    project: Option<&'a str>,
    /// Failed runs since the last one that finished, two or more.
    n: usize,
    /// When the first and the latest of them ended.
    first: i64,
    last: i64,
}

/// How long a failure stays news, the same as the errors in Needs you.
const FAILING_AGE: i64 = 6 * MS_PER_HOUR;

/// Agents that failed at least twice in a row and have not started again. An
/// interrupted or cancelled run neither counts nor ends the streak, as for the
/// Error card. `runs` covers the last three local days.
fn failing<'a>(runs: &'a [RunRow], active: &[ActiveRun], threads: &'a HashMap<String, ThreadMeta>, now: i64) -> Vec<Failing<'a>> {
    let mut ended: HashMap<&str, Vec<(i64, i64, bool)>> = HashMap::new();
    for r in runs.iter().filter(|r| r.status == "failed" || r.status == "completed") {
        ended.entry(&r.thread).or_default().push((r.completed.unwrap_or(r.requested), r.requested, r.status == "failed"));
    }
    let mut out: Vec<Failing> = ended
        .into_iter()
        .filter_map(|(id, mut runs)| {
            let meta = threads.get(id)?;
            runs.sort_unstable();
            let streak = runs.iter().rev().take_while(|r| r.2).count();
            let first = runs.get(runs.len() - streak)?.0;
            let last = runs.last()?.0;
            (streak >= 2 && now - last <= FAILING_AGE && !active.iter().any(|r| r.thread == id)).then(|| Failing {
                thread: id,
                title: &meta.title,
                project: meta.project.as_deref(),
                n: streak,
                first,
                last,
            })
        })
        .collect();
    out.sort_unstable_by(|a, b| a.last.cmp(&b.last).then(a.thread.cmp(b.thread)));
    out
}

fn is_zero(v: &f64) -> bool {
    *v == 0.0
}

/// Weight per thread in the 10-minute buckets overlapping the last 30 minutes.
fn recent_by_thread(day: Option<&DayAgg>, map: &HashMap<String, String>, day_start: i64, now: i64) -> HashMap<String, f64> {
    let mut out: HashMap<String, f64> = HashMap::new();
    let Some(d) = day else { return out };
    let from = now - 30 * MS_PER_MIN;
    for (sid, s) in &d.sessions {
        let Some(th) = map.get(sid) else { continue };
        let w: f64 = s
            .buckets
            .iter()
            .filter(|(slot, _)| day_start + (**slot as i64 + 1) * 10 * MS_PER_MIN > from)
            .map(|(_, b)| b.w.iter().sum::<f64>())
            .sum();
        if w > 0.0 {
            *out.entry(th.clone()).or_default() += w;
        }
    }
    out
}

fn today_by_thread(day: Option<&DayAgg>, map: &HashMap<String, String>) -> HashMap<String, Use> {
    let mut out: HashMap<String, Use> = HashMap::new();
    if let Some(d) = day {
        for (sid, s) in &d.sessions {
            if let Some(th) = map.get(sid) {
                let u = out.entry(th.clone()).or_default();
                for m in s.models.values() {
                    u.merge(m);
                }
            }
        }
    }
    out
}

const LIVE_RUN_LIKE: [&str; 4] = ["running", "starting", "pending", "waiting"];

pub fn compose_live(sh: &mut Shared, now: i64) -> String {
    sh.sys.sample();
    let off = sh.off;
    let today = day_of(now, off);
    let empty_threads = HashMap::new();
    let empty_map = HashMap::new();
    let t3 = sh.t3.as_ref();
    let threads = t3.map(|t| t.threads.as_ref()).unwrap_or(&empty_threads);
    let smap = t3.map(|t| t.sessions.as_ref()).unwrap_or(&empty_map);
    let tday = sh.tx.days.iter().find(|(d, _)| *d == today).map(|(_, a)| a);
    let by_thread = today_by_thread(tday, smap);
    let recent = recent_by_thread(tday, smap, day_start_ms(today, off), now);

    // Last request per thread, from transcript sessions.
    let mut last_req: HashMap<&str, i64> = HashMap::new();
    for (sid, info) in sh.tx.sessions.iter() {
        if let Some(th) = smap.get(sid) {
            let e = last_req.entry(th.as_str()).or_default();
            *e = (*e).max(info.last);
        }
    }

    // Which threads to show: anything live or recent, plus their ancestors.
    let mut show: HashSet<&str> = HashSet::new();
    if let Some(t) = t3 {
        for r in &t.active {
            show.insert(&r.thread);
        }
        for s in t.subs.iter() {
            let recent = LIVE_RUN_LIKE.contains(&s.status.as_str()) || now - s.updated < 3 * MS_PER_HOUR;
            if recent {
                show.insert(&s.thread);
                if let Some(c) = &s.child {
                    show.insert(c);
                }
            }
        }
        for w in &t.waiting {
            show.insert(&w.thread);
        }
    }
    for (id, t) in threads {
        if !t.archived && now - t.updated < 3 * MS_PER_HOUR {
            show.insert(id);
        }
    }
    for (th, last) in &last_req {
        if now - last < 2 * MS_PER_HOUR {
            show.insert(th);
        }
    }
    let mut frontier: Vec<&str> = show.iter().copied().collect();
    while let Some(id) = frontier.pop() {
        if let Some(t) = threads.get(id) {
            for up in [t.parent.as_deref(), t.launcher.as_deref()].into_iter().flatten() {
                if threads.contains_key(up) && show.insert(up) {
                    frontier.push(up);
                }
            }
        }
    }

    let active_by_thread: HashMap<&str, &ActiveRun> =
        t3.map(|t| t.active.iter().map(|r| (r.thread.as_str(), r)).collect()).unwrap_or_default();
    let waiting_by_thread: HashMap<&str, &Waiting> =
        t3.map(|t| t.waiting.iter().map(|w| (w.thread.as_str(), w)).collect()).unwrap_or_default();

    let mut out_threads: Vec<ThreadOut> = show
        .iter()
        .filter_map(|id| threads.get(*id))
        .map(|t| ThreadOut {
            id: &t.id,
            title: &t.title,
            project: t.project.as_deref(),
            parent: t.parent.as_deref(),
            launcher: t.launcher.as_deref(),
            rel: t.rel.as_deref(),
            model: t.model.as_deref(),
            effort: t.effort.as_deref(),
            fast: t.fast,
            source: t.source.as_deref(),
            created: t.created,
            updated: t.updated,
            settled: t.settled,
            snoozed: t.snoozed_until,
            reset_at: t.reset_at,
            branch: t.branch.as_deref(),
            archived: t.archived,
            prs: t.prs.len(),
            pr: t.prs.first(),
            run: active_by_thread.get(t.id.as_str()).copied(),
            ctx: t3.and_then(|x| x.ctx.get(&t.id)),
            waiting: waiting_by_thread.get(t.id.as_str()).copied(),
            today: by_thread.get(&t.id).cloned(),
            eat30: recent.get(&t.id).copied().unwrap_or(0.0),
            last_req: last_req.get(t.id.as_str()).copied().unwrap_or(0),
        })
        .collect();
    out_threads.sort_by_key(|t| std::cmp::Reverse(t.updated));

    let subs: Vec<&Subagent> = t3
        .map(|t| {
            t.subs
                .iter()
                .filter(|s| LIVE_RUN_LIKE.contains(&s.status.as_str()) || now - s.updated < 3 * MS_PER_HOUR)
                .collect()
        })
        .unwrap_or_default();

    // Sessions outside T3 that were active in the last 30 minutes.
    let mut outside = Vec::new();
    let mut note: Option<NotetakerOut> = None;
    for (sid, info) in sh.tx.sessions.iter() {
        if smap.contains_key(sid) || now - info.last > 30 * MS_PER_MIN {
            continue;
        }
        let today_use = tday
            .and_then(|d| d.sessions.get(sid))
            .map(|s| {
                let mut u = Use::default();
                for m in s.models.values() {
                    u.merge(m);
                }
                u
            })
            .unwrap_or_default();
        let app = app_of(sid, Some(info), smap);
        if app == App::Notetaker {
            continue;
        }
        outside.push(OutsideOut {
            id: sid.clone(),
            label: session_label(sid, Some(info)),
            app,
            cwd: info.cwd.as_deref().map(|c| base_name(c).to_string()),
            last: info.last,
            model: info.model.clone(),
            active: now - info.last < 2 * MS_PER_MIN,
            today: today_use,
        });
    }
    outside.sort_by_key(|s| std::cmp::Reverse(s.last));
    // The note-taker as one aggregated row.
    if let Some(d) = tday {
        let mut u = Use::default();
        let mut last = 0;
        let mut model = None;
        for (sid, s) in &d.sessions {
            if let Some(info) = sh.tx.sessions.get(sid).filter(|i| i.obs) {
                for m in s.models.values() {
                    u.merge(m);
                }
                if s.last > last {
                    last = s.last;
                    model = info.model.clone();
                }
            }
        }
        if u.n > 0 {
            note = Some(NotetakerOut { last, active: now - last < 2 * MS_PER_MIN, model, today: u });
        }
    }

    // Header counters for today.
    let mut td = TodayOut::default();
    if let Some(d) = tday {
        let u = d.total();
        td.tokens = u.t.total();
        td.output = u.t.output;
        td.calls = u.n;
        td.active_min = d.active_slots() * 5;
    }
    let day0 = day_start_ms(today, off);
    td.hits = sh.tx.hits.iter().filter(|h| **h >= day0).count();
    if let Some(t) = t3 {
        let runs_today: Vec<&RunRow> = t.runs.iter().filter(|r| r.requested >= day0).collect();
        td.runs = runs_today.len();
        td.threads = runs_today.iter().map(|r| r.thread.as_str()).collect::<HashSet<_>>().len();
        td.runs_live = t.active.len();
        td.subagents = t.subs.iter().filter(|s| s.started.unwrap_or(s.updated) >= day0).count();
        td.subagents_live = t.subs.iter().filter(|s| LIVE_RUN_LIKE.contains(&s.status.as_str())).count();
        // One PR linked from several threads counts once.
        td.prs = t
            .threads
            .values()
            .flat_map(|th| th.prs.iter())
            .filter(|p| p.linked >= day0)
            .map(|p| (p.repo.as_str(), p.n))
            .collect::<HashSet<_>>()
            .len();
        // Threads waiting on you, each counted once.
        td.waiting = t
            .waiting
            .iter()
            .map(|w| w.thread.as_str())
            .chain(t.active.iter().filter(|r| r.status == "waiting").map(|r| r.thread.as_str()))
            .collect::<HashSet<_>>()
            .len();
    }
    let window = sh.tx.window.as_ref().map(|w| WindowOut {
        est: w,
        pct: w.cap.as_ref().filter(|c| c.used > 0.0 && w.active).map(|c| w.used / c.used),
    });

    let live = Live {
        now,
        off,
        families: FAMILIES,
        health: Health {
            t3_environment: sh.t3_environment.as_deref(),
            // "ok" only when T3 data is current; the page shows
            // "unavailable" for anything else rather than zeros.
            t3: if !sh.t3_problems.is_empty() {
                "schema"
            } else if sh.t3_error.is_some() || sh.t3.is_none() {
                "down"
            } else {
                "ok"
            },
            t3_error: sh.t3_error.as_deref(),
            lineage_stale: sh.lineage_stale,
            problems: &sh.t3_problems,
            warnings: &sh.t3_warnings,
            seq: t3.map(|t| t.seq).unwrap_or(0),
            last_event: t3.map(|t| t.last_event_ms).unwrap_or(0),
            tx_ready: sh.tx.ready,
            claude_root_ok: sh.tx.claude_root.is_ok(),
            claude_root_error: sh.tx.claude_root.reason(),
            codex_root_ok: sh.tx.codex_root.is_ok(),
            codex_root_error: sh.tx.codex_root.reason(),
            files: sh.tx.stats.files,
            bytes_read: sh.tx.stats.bytes_read,
            scan_ms: sh.tx.stats.scan_ms,
            mem: memory_bytes(),
            cpu: (sh.sys.cpu_pct * 10.0).round() / 10.0,
            cpu_machine: (sh.sys.cpu_machine_pct * 100.0).round() / 100.0,
            cpu_minute: (sh.sys.cpu_minute_pct * 100.0).round() / 100.0,
            cpu_peak: (sh.sys.cpu_peak_pct * 100.0).round() / 100.0,
            uptime: sh.sys.started.elapsed().as_secs(),
            launch_links: t3.map(|t| t.launch_links).unwrap_or(0),
        },
        today: td,
        window,
        spark: SparkOut { start: sh.tx.spark_start, step: 5 * MS_PER_MIN, w: &sh.tx.spark, obs: &sh.tx.spark_obs },
        threads: out_threads,
        subs,
        outside,
        notetaker: note,
        projects_today: projects_today(tday, &sh.tx.sessions, threads, smap),
        failing: t3.map(|t| failing(&t.runs, &t.active, threads, now)).unwrap_or_default(),
        codex_limit: sh.tx.codex_limit.as_ref(),
        cc_limits: sh.cc_limits.as_ref(),
    };
    LIVE_BUF.with(|cell| {
        let mut buf = cell.borrow_mut();
        buf.clear();
        if serde_json::to_writer(&mut *buf, &live).is_err() {
            buf.clear();
            buf.extend_from_slice(b"{}");
        }
        json_string(&buf)
    })
}

// ------------------------------------------------------------ tiny brief

/// The status line and the SwiftBar plugin read this instead of the whole
/// live payload. It stays under 300 bytes and holds no thread text.
#[derive(Serialize)]
struct Brief {
    plate_pct: f64,
    week_pct: f64,
    needs: usize,
    eating: usize,
    plate_resets_ms: i64,
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// Weekly estimate without a browser calibration: the most recent weekly
/// limit hit in the seven-day window is the cap reference. Zero when there
/// is no hit to anchor it.
fn week_estimate(sh: &Shared, now: i64) -> f64 {
    let info = &sh.tx.week.info;
    if info.total_w <= 0.0 {
        return 0.0;
    }
    let Some(&hit) = info.hits.iter().filter(|h| **h <= now).max() else { return 0.0 };
    let span = 7 * 24 * MS_PER_HOUR;
    let mut cap = 0.0;
    for d in &sh.tx.week.days {
        for (h, v) in d.hours.iter().enumerate() {
            let hs = d.start + h as i64 * MS_PER_HOUR;
            if hs >= hit {
                break;
            }
            if hs >= hit - span {
                cap += v.max(0.0);
            }
        }
    }
    if cap > 0.0 { (info.total_w / cap) * 100.0 } else { 0.0 }
}

pub fn brief(sh: &Shared, now: i64) -> String {
    let cc = sh.cc_limits.as_ref();
    let fresh = |w: Option<crate::cclimits::CcWindow>| w.filter(|w| w.resets_ms > now);
    let plate = fresh(cc.and_then(|c| c.five_hour));
    let week = fresh(cc.and_then(|c| c.seven_day));
    let (est_pct, est_reset) = sh
        .tx
        .window
        .as_ref()
        .map(|w| {
            (
                w.cap.as_ref().filter(|c| c.used > 0.0 && w.active).map(|c| (w.used / c.used) * 100.0).unwrap_or(0.0),
                w.end_ms,
            )
        })
        .unwrap_or((0.0, 0));
    let plate_pct = round1(plate.map(|w| w.pct).unwrap_or(est_pct));
    let week_pct = round1(week.map(|w| w.pct).unwrap_or_else(|| week_estimate(sh, now)));
    let plate_resets_ms = plate.map(|w| w.resets_ms).unwrap_or(est_reset);
    let (mut needs_set, mut eating) = (HashSet::new(), 0);
    if let Some(t) = sh.t3.as_ref() {
        eating = t.active.len();
        for w in &t.waiting {
            needs_set.insert(w.thread.as_str());
        }
        for r in &t.active {
            if r.status == "waiting" {
                needs_set.insert(r.thread.as_str());
            }
        }
    }
    let b = Brief { plate_pct, week_pct, needs: needs_set.len(), eating, plate_resets_ms };
    serde_json::to_string(&b).unwrap_or_else(|_| "{}".into())
}

// ---------------------------------------------------------------- days

#[derive(Serialize)]
struct SourceOut {
    key: String,
    app: App,
    label: String,
    thread: Option<String>,
    up: Option<String>,
    project: Option<String>,
    total: Use,
    sub: Use,
    cold: ColdUse,
    models: BTreeMap<String, Use>,
    first: i64,
    last: i64,
    sessions: usize,
}

#[derive(Serialize, Default)]
struct ThreadDay {
    id: String,
    title: String,
    up: Option<String>,
    runs: usize,
    failed: usize,
    run_ms: i64,
}

#[derive(Serialize)]
struct PrOut<'a> {
    n: i64,
    repo: &'a str,
    title: Option<&'a str>,
    state: Option<&'a str>,
    draft: bool,
    checks: Option<&'a str>,
    review: Option<&'a str>,
    /// The thread title, for the "Threads" column.
    thread: &'a str,
    /// The thread id, so a PR row can open that thread's drill-down.
    thread_id: &'a str,
    linked: i64,
}

#[derive(Serialize, Default)]
struct T3Day<'a> {
    runs: usize,
    by_status: BTreeMap<String, usize>,
    run_ms: i64,
    threads_touched: usize,
    threads: Vec<ThreadDay>,
    subagents: usize,
    sub_failed: usize,
    sub_ms: i64,
    sub_models: BTreeMap<String, usize>,
    prs: Vec<PrOut<'a>>,
    created: usize,
}

/// One thread or session behind a tip. Only T3 threads carry an id.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct TipThread {
    pub label: String,
    pub thread: Option<String>,
    /// Shown right after the name, such as ": 335K per request".
    pub note: String,
}

/// One piece of advice for a day, ordered by what following it would save.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
pub struct TipOut {
    pub kind: &'static str,
    pub label: &'static str,
    /// What to do, in one plain sentence without a full stop.
    pub advice: String,
    /// What was seen that day, including the share and the dollar estimate.
    pub text: String,
    /// The threads or sessions the figures come from.
    pub threads: Vec<TipThread>,
    /// Weighted units this tip is about.
    pub w: f64,
    pub share: f64,
    pub usd: f64,
    /// Projected saving over a week in dollars, 0 when none is claimed.
    pub save_usd: f64,
    /// "saves about $12 a week", or empty when no saving is claimed.
    pub save: String,
    /// How the saving was worked out: plain text plus <b> and <br> only.
    pub how: String,
    /// Rule explained in plain text plus <b> and <br> only.
    pub tip: &'static str,
}

#[derive(Serialize)]
struct DayOut<'a> {
    day: String,
    start: i64,
    offset: i32,
    models: BTreeMap<String, Use>,
    total: Use,
    hours: Vec<[f64; 4]>,
    hours_n: Vec<u32>,
    active_min: u32,
    apps: BTreeMap<&'static str, Use>,
    sources: Vec<SourceOut>,
    sources_more: usize,
    t3: T3Day<'a>,
    outside_subs: BTreeMap<String, u32>,
    hits: Vec<i64>,
    resets: Vec<i64>,
    /// Weighted usage up to the current local time of day.
    by_now: f64,
    /// Spoiled leftovers: cache rebuilt after the cache expired.
    cold: ColdUse,
    /// Where this day could be trimmed, biggest saving first, at most five.
    tips: Vec<TipOut>,
}

#[derive(Serialize)]
struct Days<'a> {
    now: i64,
    days: Vec<DayOut<'a>>,
    week: &'a [WeekDayOut],
    week_info: &'a WeekInfo,
    /// Oldest first: history days plus the seven kept days, at most 30.
    month: &'a [MonthDayOut],
    /// Per-project rollup over the same 30 days, heaviest first, at most 15.
    projects: Vec<ProjectOut>,
    /// USD per million tokens (input, output, cache read) for each priced
    /// model in these days; the bill's API-equivalent view explains itself
    /// with these. Unpriced (Codex) models are left out.
    prices: BTreeMap<String, [f64; 3]>,
}

fn app_key(a: App) -> &'static str {
    match a {
        App::T3 => "t3",
        App::T3code => "t3code",
        App::Desktop => "desktop",
        App::Cli => "cli",
        App::Sdk => "sdk",
        App::Notetaker => "notetaker",
        App::Codex => "codex",
        App::Other => "other",
    }
}

/// Context a request can carry before advice prices the rest as avoidable.
const FRESH_CTX: u64 = 200_000;
/// The number of sessions at once the concurrency advice suggests.
const SESSION_CAP: usize = 4;

/// What a day's saving comes to over a week: the same share of the last seven
/// recorded days, but never more than seven days like this one, so a few early
/// requests cannot promise most of a week.
fn per_week(save: f64, day_w: f64, week_w: f64) -> f64 {
    if save <= 0.0 || day_w <= 0.0 {
        return 0.0;
    }
    (save / day_w * week_w.max(day_w)).min(save * 7.0)
}

/// Cache reads above `FRESH_CTX` tokens per request, at each model's cache-read
/// price. Averages can only hide requests above the line, so this errs low.
fn long_context_cost(models: &BTreeMap<String, Use>) -> f64 {
    models
        .iter()
        .filter(|(_, u)| u.w > 0.0)
        .map(|(m, u)| {
            let ctx = u.t.input + u.t.cache_read + u.t.cache_w5m + u.t.cache_w1h;
            let extra = ctx.saturating_sub(FRESH_CTX * u.n).min(u.t.cache_read);
            extra as f64 * crate::transcript::price(m).2
        })
        .sum()
}

/// The most a cache read can cost as a share of the 5-minute cache write it
/// would have replaced, over these models.
fn warm_share(models: &BTreeMap<String, Use>) -> f64 {
    models
        .iter()
        .filter(|(_, u)| u.w > 0.0)
        .map(|(m, _)| {
            let (input, _, read) = crate::transcript::price(m);
            read / (input * 1.25)
        })
        .fold(0.0, f64::max)
}

/// Adds the projected saving to a tip. `day` is what the advice would have
/// saved that day, `how` says where that figure comes from.
fn with_saving(mut tip: TipOut, day: f64, day_w: f64, week_w: f64, up_to: bool, how: &str) -> TipOut {
    let week = per_week(day, day_w, week_w);
    // Under a cent a week is not advice worth pricing.
    if week < 10_000.0 {
        return tip;
    }
    let usd = week / 1e6;
    let money = usd_s(week);
    tip.save_usd = usd;
    tip.save = format!("saves {} {money} a week", if up_to { "up to" } else { "about" });
    let scale = if week < day * 7.0 {
        format!("that is {:.1}% of the day, and the same share of the {} recorded over the last 7 days is {money}", day / day_w * 100.0, usd_s(week_w.max(day_w)))
    } else {
        format!("7 days like this one come to {money}. The same share of your last 7 days would be more, so the lower figure is shown")
    };
    tip.how = format!("<b>How this is worked out</b><br>{how}<br><b>That day:</b> {}.<br><b>A week:</b> {scale}.<br>An estimate at API list prices, not your plan's bill.", usd_s(day));
    tip
}

/// The same thread or session named twice reads "x2".
fn fold_threads(list: Vec<TipThread>) -> Vec<TipThread> {
    let mut out: Vec<(TipThread, usize)> = Vec::new();
    for t in list {
        match out.iter_mut().find(|(o, _)| *o == t) {
            Some(e) => e.1 += 1,
            None => out.push((t, 1)),
        }
    }
    out.into_iter().map(|(t, n)| if n > 1 { TipThread { note: format!(" x{n}"), ..t } } else { t }).collect()
}

/// Builds the per-day "diet tips" from aggregates already held in memory.
/// No new storage and no re-reading of transcripts. `sources` is the day's
/// displayed source list, `apps` the full per-app totals (not truncated),
/// `labels` maps a session id to a readable thread or session name, and
/// `week_w` is the weight of the last seven days.
#[allow(clippy::too_many_arguments)]
fn compose_tips(
    agg: &DayAgg,
    sources: &[SourceOut],
    apps: &BTreeMap<&'static str, Use>,
    labels: &HashMap<String, TipThread>,
    day_w: f64,
    week_w: f64,
    is_today: bool,
    // claude-mem note-taker sessions: tiny, many and short-lived, so they
    // must not count as "too many at once" or as marathons.
    is_obs: &dyn Fn(&str) -> bool,
) -> Vec<TipOut> {
    let share = |w: f64| if day_w > 0.0 { w / day_w } else { 0.0 };
    let name = |sid: &str| labels.get(sid).cloned().unwrap_or_else(|| TipThread { label: sid.chars().take(8).collect(), ..Default::default() });
    let day_weight = |s: &crate::agg::SessionDay| s.models.values().map(|u| u.w).sum::<f64>();
    let from_source = |s: &SourceOut, note: String| TipThread { label: s.label.clone(), thread: s.thread.clone(), note };
    let desc = |a: f64, b: f64| b.partial_cmp(&a).unwrap_or(std::cmp::Ordering::Equal);
    // Codex has no price here, so a tip about Codex alone names no share.
    let cost = |w: f64| if w > 0.0 { format!(", {} of the day, about {}", pct_s(share(w)), usd_s(w)) } else { String::new() };
    let mut out: Vec<TipOut> = Vec::new();

    // 1. Heavy context: input and cache are resent on every request.
    let mut heavy: Vec<(&SourceOut, f64)> = Vec::new();
    for s in sources {
        // The note-taker has its own tip; nobody resumes or splits its sessions.
        if s.total.n == 0 || s.app == App::Notetaker {
            continue;
        }
        let ctx = s.total.t.input + s.total.t.cache_read + s.total.t.cache_w5m + s.total.t.cache_w1h;
        let avg = ctx as f64 / s.total.n as f64;
        if avg > 300_000.0 {
            heavy.push((s, avg));
        }
    }
    heavy.sort_by(|a, b| desc(a.0.total.w, b.0.total.w));
    heavy.truncate(3);
    if !heavy.is_empty() {
        let w: f64 = heavy.iter().map(|h| h.0.total.w).sum();
        let avg = heavy.iter().map(|h| h.1).sum::<f64>() / heavy.len() as f64;
        let save: f64 = heavy.iter().map(|h| long_context_cost(&h.0.models)).sum();
        out.push(with_saving(TipOut {
            kind: "context",
            label: "Heavy context",
            advice: "Start a fresh thread when you switch tasks, and keep each request under 200K context tokens".into(),
            text: format!("{} context tokens per request on average{}", big_num(avg), cost(w)),
            threads: heavy.iter().map(|h| from_source(h.0, format!(": {} per request", big_num(h.1)))).collect(),
            w,
            share: share(w),
            usd: w / 1e6,
            tip: "<b>Start fresh when you switch tasks.</b><br>These sources averaged over 300K input and cache tokens per request. A long context is resent on every call, so a fresh thread or a compaction makes every later request cheaper.",
            ..Default::default()
        }, save, day_w, week_w, false, "The cache reads above 200K tokens per request in these threads, at each model's cache-read price. A fresh thread still has to read what it needs once, which is not taken off."));
    }

    // 2. Too many at once: sessions with a request in the same 10-minute slot.
    // Buckets exist for today only.
    if is_today {
        let mut slots: BTreeMap<u16, Vec<(&str, f64)>> = BTreeMap::new();
        for (sid, s) in agg.sessions.iter().filter(|(sid, _)| !is_obs(sid)) {
            for (slot, b) in &s.buckets {
                slots.entry(*slot).or_default().push((sid, b.w.iter().sum()));
            }
        }
        if let Some((&slot, peak)) = slots.iter().max_by(|a, b| a.1.len().cmp(&b.1.len()).then(b.0.cmp(a.0))) {
            if peak.len() >= 6 {
                let mut sids: Vec<(&str, f64)> = peak.iter().map(|(sid, _)| (*sid, day_weight(&agg.sessions[*sid]))).collect();
                sids.sort_by(|a, b| desc(a.1, b.1).then(a.0.cmp(b.0)));
                let w: f64 = sids.iter().map(|s| s.1).sum();
                let min = slot as i64 * 10;
                // Keep each slot's biggest sessions; the rest is what a cap leaves out.
                let save: f64 = slots
                    .values()
                    .map(|v| {
                        let mut ws: Vec<f64> = v.iter().map(|x| x.1).collect();
                        ws.sort_by(|a, b| desc(*a, *b));
                        ws.iter().skip(SESSION_CAP).sum::<f64>()
                    })
                    .sum();
                let eaten = if w > 0.0 { format!("; together they ate {} of the day, about {}", pct_s(share(w)), usd_s(w)) } else { String::new() };
                out.push(with_saving(TipOut {
                    kind: "concurrency",
                    label: "Too many at once",
                    advice: format!("Cap concurrent sessions at {SESSION_CAP}"),
                    text: format!("{} sessions were active at once at {:02}:{:02}{eaten}", sids.len(), min / 60, min % 60),
                    threads: fold_threads(sids.iter().map(|s| name(s.0)).collect()),
                    w,
                    share: share(w),
                    usd: w / 1e6,
                    tip: "<b>Run fewer sessions at once.</b><br>This is the most sessions with a request in the same 10-minute slot today. Each one carries and resends its own context, and the ones left waiting for you can lose their cache.",
                    ..Default::default()
                }, save, day_w, week_w, true, "In every 10-minute slot today with more than 4 sessions, what all but the 4 biggest ate. You save it only for work you skip or fold into an open session. The same work run later costs the same."));
            }
        }
    }

    // 3. Marathon sessions: eight distinct hours today, or an eight-hour span
    // on older days whose 10-minute buckets have been dropped.
    let mut marathon: Vec<(f64, &str, i64)> = Vec::new();
    for (sid, s) in agg.sessions.iter().filter(|(sid, _)| !is_obs(sid)) {
        let w = day_weight(s);
        if w <= 0.0 {
            continue;
        }
        if is_today {
            let hours: std::collections::BTreeSet<u16> = s.buckets.keys().map(|slot| slot / 6).collect();
            if hours.len() >= 8 {
                marathon.push((w, sid, hours.len() as i64));
            }
        } else if s.last > s.first && (s.last - s.first) >= 8 * MS_PER_HOUR {
            marathon.push((w, sid, (s.last - s.first) / MS_PER_HOUR));
        }
    }
    if !marathon.is_empty() {
        marathon.sort_by(|a, b| desc(a.0, b.0).then(a.1.cmp(b.1)));
        let w: f64 = marathon.iter().map(|m| m.0).sum();
        let pre = if is_today { "in" } else { "spanning" };
        // A thread the context tip already prices is not priced twice.
        let priced = |sid: &str| {
            let key = name(sid).thread.map_or_else(|| format!("s:{sid}"), |th| format!("t:{th}"));
            heavy.iter().any(|h| h.0.key == key)
        };
        let save: f64 = marathon.iter().filter(|m| !priced(m.1)).map(|m| long_context_cost(&agg.sessions[m.1].models)).sum();
        let why_none = if save > 0.0 {
            ""
        } else if marathon.iter().any(|m| priced(m.1)) {
            ". The saving is counted under Heavy context"
        } else {
            ". Cached context averaged under 200K tokens, so no saving is projected"
        };
        let one = marathon.len() == 1;
        out.push(with_saving(TipOut {
            kind: "marathon",
            label: "Marathon sessions",
            advice: if one { "Split this long session at each task change".into() } else { "Split these long sessions at each task change".into() },
            text: format!("{} session{} with requests {pre} 8 or more hours{}{why_none}", marathon.len(), if one { "" } else { "s" }, cost(w)),
            threads: marathon.iter().map(|m| TipThread { note: format!(" {pre} {} hours", m.2), ..name(m.1) }).collect(),
            w,
            share: share(w),
            usd: w / 1e6,
            tip: "<b>Review sessions active over many hours.</b><br>A session that keeps working across the day resends its growing context each time. Starting a fresh thread at a task change keeps contexts short.",
            ..Default::default()
        }, save, day_w, week_w, false, "The cache reads above 200K tokens per request in these sessions, at each model's cache-read price. Threads already listed under Heavy context are left out."));
    }

    // 4. Opus subagents, from the tokens subagent files recorded on Opus.
    let mut opus: Vec<(&str, &Use)> = agg.sessions.iter().filter(|(_, s)| s.sub_opus.w > 0.0).map(|(sid, s)| (sid.as_str(), &s.sub_opus)).collect();
    opus.sort_by(|a, b| desc(a.1.w, b.1.w).then(a.0.cmp(b.0)));
    let opus_w: f64 = opus.iter().map(|o| o.1.w).sum();
    if share(opus_w) > 0.05 {
        let sonnet_w: f64 = opus.iter().map(|o| crate::transcript::weight("claude-sonnet-5-5", &o.1.t, false)).sum();
        out.push(with_saving(TipOut {
            kind: "opus",
            label: "Opus subagents",
            advice: "Run these threads' subagents on Sonnet".into(),
            text: format!("subagents used Opus for {} of the day, about {}", pct_s(share(opus_w)), usd_s(opus_w)),
            threads: fold_threads(opus.iter().map(|o| name(o.0)).collect()),
            w: opus_w,
            share: share(opus_w),
            usd: opus_w / 1e6,
            tip: "<b>Check which models your subagents use.</b><br>This is the weight of subagent requests on Opus models. Explore and review agents rarely need Opus.",
            ..Default::default()
        }, opus_w - sonnet_w, day_w, week_w, false, "What these subagents' tokens cost on Opus, less the same tokens at Sonnet 5.5 list prices."));
    }

    // 5. Spoiled leftovers: cache rebuilt after it had expired.
    let mut cold: Vec<&SourceOut> = sources.iter().filter(|s| s.cold.n > 0 && s.cold.w > 0.0 && s.app != App::Notetaker).collect();
    cold.sort_by(|a, b| desc(a.cold.w, b.cold.w));
    cold.truncate(2);
    if !cold.is_empty() {
        let w: f64 = cold.iter().map(|c| c.cold.w).sum();
        let n: u32 = cold.iter().map(|c| c.cold.n).sum();
        let tok: u64 = cold.iter().map(|c| c.cold.tok).sum();
        let save: f64 = cold.iter().map(|c| c.cold.w * (1.0 - warm_share(&c.models))).sum();
        // Five minutes keeps either kind of cache warm; an hour is only
        // promised when every one of these restarts used 1-hour cache.
        let within = if cold.iter().all(|c| c.cold.n_1h >= c.cold.n) { "an hour" } else { "5 minutes" };
        out.push(with_saving(TipOut {
            kind: "cold",
            label: "Spoiled leftovers",
            advice: format!("Resume {} within {within} to keep the cache warm", if cold.len() == 1 { "this thread" } else { "these threads" }),
            text: format!("{} cold restart{} rebuilt {} tokens{}", n, if n == 1 { "" } else { "s" }, big_num(tok as f64), cost(w)),
            threads: cold.iter().map(|c| from_source(c, format!(": {} rebuild{}", c.cold.n, if c.cold.n == 1 { "" } else { "s" }))).collect(),
            w,
            share: share(w),
            usd: w / 1e6,
            tip: "<b>Keep the prompt cache warm.</b><br>These requests rebuilt more than 50K tokens of cache after it had expired. Finishing a task before the cache goes cold, or resuming sooner, avoids paying twice.",
            ..Default::default()
        }, save, day_w, week_w, false, "What rebuilding the expired cache cost, less what reading the same tokens from a warm cache would have cost."));
    }

    // 6. The note-taker's own share of the day.
    let nw = apps.get("notetaker").map(|u| u.w).unwrap_or(0.0);
    if share(nw) > 0.03 {
        out.push(with_saving(TipOut {
            kind: "notetaker",
            label: "Note-taker",
            advice: "Turn the note-taker off if you do not use its notes".into(),
            text: format!("the claude-mem note-taker used {} of the day, about {}", pct_s(share(nw)), usd_s(nw)),
            threads: vec![TipThread { label: "claude-mem note-taker".into(), ..Default::default() }],
            w: nw,
            share: share(nw),
            usd: nw / 1e6,
            tip: "<b>The note-taker counts against your plan too.</b><br>claude-mem's observer sessions run through the same login. Its share is shown here so you can decide whether to trim it.",
            ..Default::default()
        }, nw, day_w, week_w, false, "Everything the note-taker's own sessions used."));
    }

    out.sort_by(|a, b| desc(a.save_usd, b.save_usd).then(desc(a.w, b.w)));
    out.truncate(5);
    out
}

pub fn compose_days(sh: &Shared, now: i64) -> String {
    let off = sh.off;
    let today = day_of(now, off);
    let empty_threads = HashMap::new();
    let empty_map = HashMap::new();
    let t3 = sh.t3.as_ref();
    let threads = t3.map(|t| t.threads.as_ref()).unwrap_or(&empty_threads);
    let smap = t3.map(|t| t.sessions.as_ref()).unwrap_or(&empty_map);
    let blank = DayAgg::default();
    let tod_ms = now - day_start_ms(today, off);
    let mut days = Vec::new();
    for back in 0..3 {
        let day = today - back;
        let start = day_start_ms(day, off);
        let end = start + 24 * MS_PER_HOUR;
        let agg = sh.tx.days.iter().find(|(d, _)| *d == day).map(|(_, a)| a).unwrap_or(&blank);
        let total = agg.total();

        // Sources: T3 sessions roll up per thread; the note-taker is one row.
        let mut src: HashMap<String, SourceOut> = HashMap::new();
        let mut apps: BTreeMap<&'static str, Use> = BTreeMap::new();
        let mut cold_day = ColdUse::default();
        for (sid, s) in &agg.sessions {
            let info = sh.tx.sessions.get(sid);
            let app = app_of(sid, info, smap);
            let (key, label, thread, up, project) = match app {
                App::T3 => {
                    let th = smap.get(sid).cloned().unwrap_or_default();
                    let meta = threads.get(&th);
                    let up = meta
                        .and_then(|m| m.parent.as_deref().or(m.launcher.as_deref()))
                        .and_then(|u| threads.get(u))
                        .map(|m| m.title.clone());
                    (
                        format!("t:{th}"),
                        meta.map(|m| m.title.clone()).unwrap_or_else(|| "T3 thread".into()),
                        Some(th),
                        up,
                        meta.and_then(|m| m.project.clone()),
                    )
                }
                App::Notetaker => ("notetaker".into(), "claude-mem note-taker".into(), None, None, None),
                _ => (format!("s:{sid}"), session_label(sid, info), None, None, info.and_then(|i| i.cwd.as_deref().map(|c| base_name(c).to_string()))),
            };
            let e = src.entry(key.clone()).or_insert_with(|| SourceOut {
                key,
                app,
                label,
                thread,
                up,
                project,
                total: Use::default(),
                sub: Use::default(),
                cold: ColdUse::default(),
                models: BTreeMap::new(),
                first: 0,
                last: 0,
                sessions: 0,
            });
            e.sessions += 1;
            for (m, u) in &s.models {
                e.models.entry(m.clone()).or_default().merge(u);
                e.total.merge(u);
                apps.entry(app_key(app)).or_default().merge(u);
            }
            e.sub.merge(&s.sub);
            e.cold.merge(&s.cold);
            cold_day.merge(&s.cold);
            e.first = if e.first == 0 { s.first } else { e.first.min(s.first) };
            e.last = e.last.max(s.last);
        }
        // Readable names for the sessions behind a tip: the T3 thread title
        // when the session was matched, otherwise its title, folder or id.
        let mut labels: HashMap<String, TipThread> = HashMap::new();
        for sid in agg.sessions.keys() {
            let info = sh.tx.sessions.get(sid);
            let label = match smap.get(sid) {
                Some(th) => threads.get(th).map(|m| m.title.clone()).unwrap_or_else(|| session_label(sid, info)),
                None => session_label(sid, info),
            };
            labels.insert(sid.clone(), TipThread { label, thread: smap.get(sid).cloned(), note: String::new() });
        }

        let mut sources: Vec<SourceOut> = src.into_values().collect();
        sources.sort_by(|a, b| {
            b.total.w.partial_cmp(&a.total.w).unwrap_or(std::cmp::Ordering::Equal).then(b.total.t.output.cmp(&a.total.t.output))
        });
        // Rows with no weight (Codex) sort last; keep the biggest two so
        // a busy Claude day cannot push them off the list.
        let (mut sources, unweighted): (Vec<SourceOut>, Vec<SourceOut>) = sources.into_iter().partition(|s| s.total.w > 0.0);
        let total_sources = sources.len() + unweighted.len();
        sources.truncate(14);
        sources.extend(unweighted.into_iter().take(if sources.len() < 14 { 16 - sources.len() } else { 2 }));
        let more = total_sources - sources.len();

        // T3 runs, subagents, PRs for the day.
        let mut td = T3Day::default();
        if let Some(t) = t3 {
            let mut per_thread: HashMap<&str, ThreadDay> = HashMap::new();
            for r in t.runs.iter().filter(|r| r.requested >= start && r.requested < end) {
                td.runs += 1;
                *td.by_status.entry(r.status.clone()).or_default() += 1;
                let ms = match (r.started, r.completed) {
                    (Some(a), Some(b)) if b > a => b - a,
                    (Some(a), None) if r.status == "running" => (now - a).max(0),
                    _ => 0,
                };
                td.run_ms += ms;
                let e = per_thread.entry(&r.thread).or_insert_with(|| {
                    let meta = threads.get(&r.thread);
                    ThreadDay {
                        id: r.thread.clone(),
                        title: meta.map(|m| m.title.clone()).unwrap_or_else(|| "T3 thread".into()),
                        up: meta
                            .and_then(|m| m.parent.as_deref().or(m.launcher.as_deref()))
                            .and_then(|u| threads.get(u))
                            .map(|m| m.title.clone()),
                        ..Default::default()
                    }
                });
                e.runs += 1;
                e.run_ms += ms;
                if r.status == "failed" {
                    e.failed += 1;
                }
            }
            td.threads_touched = per_thread.len();
            let mut tl: Vec<ThreadDay> = per_thread.into_values().collect();
            tl.sort_by(|a, b| b.run_ms.cmp(&a.run_ms).then(b.runs.cmp(&a.runs)));
            tl.truncate(12);
            td.threads = tl;
            for s in t.subs.iter().filter(|s| {
                let st = s.started.unwrap_or(s.updated);
                st >= start && st < end
            }) {
                td.subagents += 1;
                if s.status == "failed" {
                    td.sub_failed += 1;
                }
                if let (Some(a), Some(b)) = (s.started, s.completed) {
                    td.sub_ms += (b - a).max(0);
                }
                *td.sub_models.entry(s.model.clone().unwrap_or_else(|| "unknown".into())).or_default() += 1;
            }
            for th in t.threads.values() {
                if th.created >= start && th.created < end {
                    td.created += 1;
                }
                for p in th.prs.iter().filter(|p| p.linked >= start && p.linked < end) {
                    td.prs.push(PrOut {
                        n: p.n,
                        repo: &p.repo,
                        title: p.title.as_deref(),
                        state: p.state.as_deref(),
                        draft: p.draft,
                        checks: p.checks.as_deref(),
                        review: p.review.as_deref(),
                        thread: &th.title,
                        thread_id: &th.id,
                        linked: p.linked,
                    });
                }
            }
            td.prs.sort_by_key(|p| std::cmp::Reverse(p.linked));
        }

        // Subagent files from sessions T3 does not know.
        let mut outside_subs: BTreeMap<String, u32> = BTreeMap::new();
        for (parent, m) in &agg.subs {
            if smap.contains_key(parent) {
                continue;
            }
            for (label, n) in m {
                *outside_subs.entry(label.clone()).or_default() += n;
            }
        }

        let hits: Vec<i64> = sh.tx.hits.iter().copied().filter(|h| *h >= start && *h < end).collect();
        let resets: Vec<i64> = sh.anchors().into_iter().filter(|r| *r >= start && *r < end).collect();

        // Usage up to the same local time of day, for comparisons.
        let full_hours = (tod_ms / MS_PER_HOUR) as usize;
        let frac = (tod_ms % MS_PER_HOUR) as f64 / MS_PER_HOUR as f64;
        let mut by_now = 0.0;
        for (h, w) in agg.hours.iter().enumerate() {
            let s: f64 = w.iter().sum();
            if h < full_hours {
                by_now += s;
            } else if h == full_hours {
                by_now += s * frac;
            }
        }

        let is_obs = |sid: &str| sh.tx.sessions.get(sid).is_some_and(|i| i.obs);
        let tips = compose_tips(agg, &sources, &apps, &labels, total.w, sh.tx.week.info.total_w, back == 0, &is_obs);
        days.push(DayOut {
            day: day_label(day),
            start,
            offset: off,
            models: agg.models.clone(),
            total: total.clone(),
            hours: agg.hours.clone(),
            hours_n: agg.hours_n.clone(),
            active_min: agg.active_slots() * 5,
            apps,
            sources,
            sources_more: more,
            t3: td,
            outside_subs,
            hits,
            resets,
            by_now,
            cold: cold_day,
            tips,
        });
    }
    let mut prices = BTreeMap::new();
    for d in &days {
        for (m, u) in &d.models {
            if u.w > 0.0 && !prices.contains_key(m) {
                let (i, o, r) = crate::transcript::price(m);
                prices.insert(m.clone(), [i, o, r]);
            }
        }
    }
    let projects = build_projects(sh, now);
    let doc = Days { now, days, week: &sh.tx.week.days, week_info: &sh.tx.week.info, month: &sh.tx.month, projects, prices };
    DAYS_BUF.with(|cell| {
        let mut buf = cell.borrow_mut();
        buf.clear();
        if serde_json::to_writer(&mut *buf, &doc).is_err() {
            buf.clear();
            buf.extend_from_slice(b"{}");
        }
        json_string(&buf)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cclimits::{CcLimits, CcWindow};

    const NOW: i64 = 1_700_000_000_000;

    #[test]
    fn money_reads_the_same_as_on_the_page() {
        let said: Vec<_> = [0.0, 4.2e5, 99.994e6, 99.996e6, 2_122.21e6, 1_234_567e6].into_iter().map(usd_s).collect();
        assert_eq!(said, ["$0.00", "$0.42", "$99.99", "$100", "$2,122", "$1,234,567"]);
    }

    #[test]
    fn brief_shape_and_claude_values() {
        let mut sh = Shared::new(0);
        sh.cc_limits = Some(CcLimits {
            five_hour: Some(CcWindow { pct: 23.5, resets_ms: NOW + 3_600_000 }),
            seven_day: Some(CcWindow { pct: 41.2, resets_ms: NOW + 864_000_000 }),
            at: NOW,
        });
        sh.t3 = Some(T3Part {
            waiting: vec![Waiting { thread: "t1".into(), kind: "prompt".into(), since: NOW }],
            ..Default::default()
        });
        let body = brief(&sh, NOW);
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 5);
        for k in ["plate_pct", "week_pct", "needs", "eating", "plate_resets_ms"] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        assert_eq!(v["plate_pct"], 23.5);
        assert_eq!(v["week_pct"], 41.2);
        assert_eq!(v["needs"], 1);
        assert_eq!(v["eating"], 0);
        assert_eq!(v["plate_resets_ms"], NOW + 3_600_000);
        assert!(body.len() < 300, "brief is {} bytes", body.len());
    }

    #[test]
    fn brief_falls_back_to_the_estimate_and_counts_runners() {
        let mut sh = Shared::new(0);
        sh.tx.window = Some(crate::agg::WindowEst {
            active: true,
            start_ms: NOW - 3_600_000,
            end_ms: NOW + 7_200_000,
            anchored: false,
            used: 25.0,
            by_family: [0.0; 4],
            observer: 0.0,
            calls: 10,
            cap: Some(crate::agg::CapRef { used: 100.0, hit_ms: NOW - 86_400_000, start_ms: NOW - 90_000_000 }),
            rate_per_min: 0.0,
            eta_ms: None,
        });
        sh.t3 = Some(T3Part {
            active: vec![crate::t3::ActiveRun {
                run: "r1".into(), thread: "t1".into(), ordinal: 0, status: "running".into(),
                requested: NOW, started: Some(NOW), model: None, effort: None,
                delegated: false, step: None, tools: 0,
            }],
            ..Default::default()
        });
        let v: serde_json::Value = serde_json::from_str(&brief(&sh, NOW)).unwrap();
        assert_eq!(v["plate_pct"], 25.0);
        assert_eq!(v["week_pct"], 0.0);
        assert_eq!(v["eating"], 1);
        assert_eq!(v["needs"], 0);
        assert_eq!(v["plate_resets_ms"], NOW + 7_200_000);
    }

    #[test]
    fn live_payload_carries_cc_limits() {
        let mut sh = Shared::new(0);
        let cc = CcLimits { five_hour: Some(CcWindow { pct: 12.0, resets_ms: NOW + 60_000 }), seven_day: None, at: NOW };
        sh.cc_limits = Some(cc.clone());
        let v: serde_json::Value = serde_json::from_str(&compose_live(&mut sh, NOW)).unwrap();
        assert_eq!(v["cc_limits"]["five_hour"]["pct"], 12.0);
        assert_eq!(v["cc_limits"]["at"], NOW);
        assert!(v["cc_limits"].get("seven_day").is_none());
    }

    #[test]
    fn compose_live_reuses_buffer_and_emits_stable_json() {
        let mut sh = Shared::new(0);
        let a = compose_live(&mut sh, 1_700_000_000_000);
        let v: serde_json::Value = serde_json::from_str(&a).unwrap();
        for k in ["now", "off", "health", "today", "window", "spark", "threads", "subs", "outside"] {
            assert!(v.get(k).is_some(), "missing key {k}");
        }
        // A second call clears and reuses the same write buffer; output stays valid.
        let b = compose_live(&mut sh, 1_700_000_000_001);
        let v2: serde_json::Value = serde_json::from_str(&b).unwrap();
        assert_eq!(v2["now"], 1_700_000_000_001i64);
        for k in ["t3", "tx_ready", "seq", "uptime"] {
            assert_eq!(v["health"][k], v2["health"][k], "health key {k} changed");
        }
    }

    #[test]
    fn pr_out_carries_the_thread_id() {
        // The PR table used to carry only the title, so it could not open the
        // drill-down. The id must survive serialisation under a known key.
        let pr = PrOut {
            n: 7,
            repo: "o/r",
            title: Some("Fix"),
            state: Some("open"),
            draft: false,
            checks: None,
            review: None,
            thread: "Backend",
            thread_id: "thread:subagent:0000000000000b01",
            linked: 0,
        };
        let v = serde_json::to_value(&pr).unwrap();
        assert_eq!(v["thread"], "Backend");
        assert_eq!(v["thread_id"], "thread:subagent:0000000000000b01");
    }

    #[test]
    fn recent_by_thread_counts_buckets_overlapping_30_minutes() {
        use crate::agg::{Bucket, SessionDay};
        let mut d = DayAgg::default();
        let mut sd = SessionDay::default();
        // Slots are 10 minutes from the local day start (0 here).
        for (slot, w) in [(0u16, 1.0), (3, 2.0), (4, 4.0), (5, 8.0)] {
            sd.buckets.insert(slot, Bucket { w: [w, 0.0, 0.0, 0.0], out: 0 });
        }
        d.sessions.insert("s1".into(), sd);
        let map: HashMap<String, String> = [("s1".to_string(), "th".to_string())].into();
        // Now 00:55: the last 30 minutes start 00:25, so slots 2 (00:20) to 5 count.
        let r = recent_by_thread(Some(&d), &map, 0, 55 * MS_PER_MIN);
        assert_eq!(r["th"], 14.0);
    }
    use crate::agg::{Agg, UsageIn, WEEK_DAYS};
    use crate::timeutil::now_ms;
    use crate::transcript::Tokens;

    const OFF: i32 = 330;

    fn add(a: &mut Agg, ts: i64, model: &str, out: u64, id: &str) {
        let t = Tokens { output: out, ..Default::default() };
        a.add_usage(
            UsageIn { session: "s", sub: false, observer: false, ts_ms: ts, model, tokens: &t, fast: false, msg_id: Some(id), prev_ms: 0, codex: false },
            OFF,
        );
    }

    #[test]
    fn week_payload_has_seven_days_oldest_first() {
        let mut a = Agg::default();
        let now = now_ms();
        let today = day_of(now, OFF);
        add(&mut a, day_start_ms(today, OFF) + 5 * MS_PER_HOUR, "claude-opus-5-5", 1000, "t1");
        add(&mut a, day_start_ms(today - 5, OFF) + 2 * MS_PER_HOUR, "claude-sonnet-5-5", 500, "t2");
        add(&mut a, day_start_ms(today - 5, OFF) + 3 * MS_PER_HOUR, "claude-haiku-5-5", 500, "t3");
        let mut cx = HashMap::new();
        cx.insert(today - 1, 777u64);
        let w = build_week(&a.week(today), &cx, &[], OFF);
        assert_eq!(w.days.len() as i32, WEEK_DAYS);
        assert_eq!(w.days[6].start, day_start_ms(today, OFF));
        assert_eq!(w.days[0].start, day_start_ms(today - 6, OFF));
        assert_eq!(w.days[6].total.n, 1);
        assert_eq!(w.days[1].total.n, 2);
        assert!(w.days[1].fam[1] > 0.0 && w.days[1].fam[2] > 0.0 && w.days[1].fam[0] == 0.0);
        assert_eq!(w.days[5].codex_tokens, 777);
        assert_eq!(w.info.codex_tokens, 777);
        assert_eq!(w.days[0].hours.len(), 24);
        assert!(w.info.hits.is_empty());
        let sum: f64 = w.days.iter().map(|d| d.total.w).sum();
        assert!((w.info.total_w - sum).abs() < 1e-9 && sum > 0.0);
        // Serialises with the keys the page reads.
        let v: serde_json::Value = serde_json::to_value(&w.days[6]).unwrap();
        for k in ["day", "total", "fam", "codex_tokens", "hours", "active_min"] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert!(v["total"].get("t").is_some() && v["total"].get("n").is_some() && v["total"].get("w").is_some());
    }

    #[test]
    fn weekly_hits_are_sent_without_a_server_cap() {
        let mut a = Agg::default();
        let now = now_ms();
        let today = day_of(now, OFF);
        add(&mut a, day_start_ms(today, OFF) + MS_PER_HOUR, "claude-opus-5-5", 1000, "b");
        // A weekly hit is kept apart from the 5-hour hits; no cap is measured
        // on the server because the weekly limit has a fixed reset, not a
        // rolling 7-day window.
        assert!(a.add_weekly_hit(day_start_ms(today, OFF) + 3 * MS_PER_HOUR));
        assert!(a.hits.is_empty());
        let w = build_week(&a.week(today), &HashMap::new(), &a.week_hits, OFF);
        assert_eq!(w.info.hits.len(), 1);
        let v: serde_json::Value = serde_json::to_value(&w.info).unwrap();
        assert!(v.get("hits").is_some());
        assert!(v.get("cap").is_none() && v.get("cap_hit").is_none());
    }

    #[test]
    fn month_has_history_plus_kept_days_capped_at_thirty() {
        use crate::history::{HistDay, History, HISTORY_VERSION, MONTH_DAYS};
        let mut a = Agg::default();
        let now = now_ms();
        let today = day_of(now, OFF);
        add(&mut a, day_start_ms(today, OFF) + MS_PER_HOUR, "claude-opus-5-5", 10, "t");
        let week = build_week(&a.week(today), &HashMap::new(), &[], OFF);
        let mut h = History { v: HISTORY_VERSION, days: Vec::new(), checked: Vec::new() };
        for back in 7..=32 {
            h.upsert(HistDay {
                day: today - back,
                n: back as u64,
                t: [1, 2, 3, 4, 5],
                w: 7.0,
                fam: [1.0, 0.0, 0.0, 0.0],
                codex_tokens: 3,
                active_min: 5,
                projects: ProjectMap::new(),
            });
        }
        let m = build_month(&h, &week, today);
        assert_eq!(m.len(), MONTH_DAYS as usize);
        assert_eq!(m[0].day, day_label(today - (MONTH_DAYS - 1)));
        assert_eq!(m[m.len() - 1].day, day_label(today));
        assert_eq!(m[m.len() - 1].t[1], 10);
        assert_eq!(m[0].codex_tokens, 3);
        let v: serde_json::Value = serde_json::to_value(&m[0]).unwrap();
        for k in ["day", "t", "n", "w", "fam", "codex_tokens", "active_min"] {
            assert!(v.get(k).is_some(), "{k}");
        }
    }

    #[test]
    fn projects_payload_counts_prs_per_project_and_thirty_days() {
        use crate::t3::Pr;
        let now = now_ms();
        let today = day_of(now, OFF);
        let mut sh = Shared::new(OFF);
        let pr = |n, state: &str| Pr { n, repo: "o/r".into(), linked: now - MS_PER_HOUR, state: Some(state.into()), ..Default::default() };
        let mut threads = HashMap::new();
        threads.insert("a".to_string(), ThreadMeta { id: "a".into(), project: Some("Alpha".into()), prs: vec![pr(1, "merged"), pr(2, "open")], ..Default::default() });
        threads.insert("b".to_string(), ThreadMeta { id: "b".into(), project: Some("Alpha".into()), prs: vec![pr(1, "merged"), pr(3, "merged")], ..Default::default() });
        threads.insert("c".to_string(), ThreadMeta { id: "c".into(), prs: vec![pr(4, "merged")], ..Default::default() });
        // A PR linked before the window must not be counted.
        threads.insert("d".to_string(), ThreadMeta { id: "d".into(), project: Some("Alpha".into()), prs: vec![Pr { n: 9, repo: "o/r".into(), linked: day_start_ms(today - 31, OFF), state: Some("merged".into()), ..Default::default() }], ..Default::default() });
        sh.t3 = Some(T3Part { threads: Arc::new(threads), ..Default::default() });
        let mut hp = BTreeMap::new();
        let mut pm = ProjectMap::new();
        projects::add(&mut pm, "Alpha", 3.0, 4, 50);
        hp.insert(today - 10, pm);
        sh.tx.history_projects = Arc::new(hp);
        let out = build_projects(&sh, now);
        let alpha = out.iter().find(|p| p.name == "Alpha").unwrap();
        assert_eq!(alpha.prs, 3, "{:?}", alpha); // #1, #2, #3, deduped across threads
        assert_eq!(alpha.merged, 2);
        assert_eq!(alpha.w30, 3.0);
        assert_eq!(alpha.n30, 4);
        assert_eq!(alpha.out30, 50);
        assert_eq!(alpha.days.len(), MONTH_DAYS as usize);
        assert_eq!(alpha.days[19], 3.0);
        let none = out.iter().find(|p| p.name == NO_PROJECT).unwrap();
        assert_eq!((none.prs, none.merged), (1, 1));
        assert_eq!(out[0].name, "Alpha");
        // The days payload carries the rollup under a known key.
        let v = serde_json::to_value(&out[0]).unwrap();
        for k in ["name", "w30", "w7", "n30", "out30", "prs", "merged", "days"] {
            assert!(v.get(k).is_some(), "{k}");
        }
    }

    #[test]
    fn projects_from_day_joins_t3_threads_and_session_folders() {
        use crate::agg::SessionDay;
        let mut agg = DayAgg::default();
        let mut t3s = SessionDay::default();
        t3s.models.insert("claude-opus-5-5".into(), Use { n: 2, t: Tokens { output: 20, ..Default::default() }, w: 5.0 });
        let mut other = SessionDay::default();
        other.models.insert("claude-sonnet-5-5".into(), Use { n: 1, t: Tokens { output: 10, ..Default::default() }, w: 2.0 });
        agg.sessions.insert("t3session".into(), t3s);
        agg.sessions.insert("outside".into(), other);
        let mut sessions = HashMap::new();
        sessions.insert("outside".into(), SessionInfo { cwd: Some("/Users/x/demo".into()), ..Default::default() });
        let mut threads = HashMap::new();
        threads.insert("th".to_string(), ThreadMeta { id: "th".into(), project: Some("Dashboard".into()), ..Default::default() });
        let smap: HashMap<String, String> = [("t3session".to_string(), "th".to_string())].into();
        let p = projects_from_day(&agg, &sessions, &threads, &smap);
        assert_eq!(p["Dashboard"].w, 5.0);
        assert_eq!(p["Dashboard"].out, 20);
        assert_eq!(p["demo"].w, 2.0);
        assert_eq!(p["demo"].out, 10);
    }

    #[test]
    fn live_tokens_per_project_add_up_to_today_and_reach_the_page() {
        let mut a = Agg::default();
        let now = NOW;
        let day = day_of(now, 0);
        let tokens = |n| Tokens { input: 1, output: n, cache_read: 100, ..Default::default() };
        for (session, model, n, codex) in [
            ("t3session", "claude-opus-5-5", 20, false), ("t3session", "claude-haiku-5-5", 5, false),
            ("cli", "claude-sonnet-5-5", 10, false), ("codex", "gpt-6.1-sol", 7, true), ("lost", "claude-haiku-5-5", 1, false),
        ] {
            let t = tokens(n);
            a.add_usage_at(UsageIn { session, sub: false, observer: false, ts_ms: now, model, tokens: &t, fast: false,
                msg_id: Some(&format!("{session}{n}")), prev_ms: 0, codex }, 0, now);
        }
        let mut sh = Shared::new(0);
        let info = |cwd: &str| SessionInfo { cwd: Some(cwd.into()), ..Default::default() };
        sh.tx.sessions = Arc::new([("cli".to_string(), info("/Users/x/Dashboard")), ("codex".to_string(), info("demo"))].into());
        sh.tx.days = Arc::new(a.days.iter().map(|(d, v)| (*d, v.clone())).collect());
        assert!(sh.tx.days.iter().any(|(d, _)| *d == day));
        sh.t3 = Some(T3Part {
            threads: Arc::new([("th".to_string(), ThreadMeta { id: "th".into(), project: Some("Dashboard".into()), ..Default::default() })].into()),
            sessions: Arc::new([("t3session".to_string(), "th".to_string())].into()),
            ..Default::default()
        });
        let v: serde_json::Value = serde_json::from_str(&compose_live(&mut sh, now)).unwrap();
        // A folder named like a T3 project is the same project, as on Spend.
        assert_eq!(v["projects_today"], serde_json::json!([
            { "name": "Dashboard", "tokens": 338 }, { "name": "demo", "tokens": 108 }, { "name": "No project", "tokens": 102 },
        ]));
        let sum: u64 = v["projects_today"].as_array().unwrap().iter().map(|p| p["tokens"].as_u64().unwrap()).sum();
        assert_eq!(v["today"]["tokens"], sum);
        assert_eq!(v["failing"], serde_json::json!([]));
        // Nothing carries over midnight.
        let v: serde_json::Value = serde_json::from_str(&compose_live(&mut sh, now + 24 * MS_PER_HOUR)).unwrap();
        assert_eq!(v["projects_today"], serde_json::json!([]));
    }

    #[test]
    fn failing_counts_failures_in_a_row_and_stops_when_the_agent_moves() {
        const H: i64 = MS_PER_HOUR;
        let run = |thread: &str, status: &str, ended: i64| RunRow {
            thread: thread.into(), status: status.into(), requested: ended - 1000, started: None,
            completed: Some(ended), model: None, delegated: false,
        };
        let threads: HashMap<String, ThreadMeta> = ["twice", "once", "fixed", "old", "retrying", "stopped"]
            .map(|id| (id.to_string(), ThreadMeta { id: id.into(), title: format!("{id} title"), project: Some("demo".into()), ..Default::default() }))
            .into();
        let runs = vec![
            // Read in any order; the finished run ends the earlier streak.
            run("twice", "failed", NOW - H), run("twice", "failed", NOW - 5 * H), run("twice", "completed", NOW - 4 * H), run("twice", "failed", NOW - 2 * H),
            run("once", "failed", NOW - H),
            run("fixed", "failed", NOW - 3 * H), run("fixed", "failed", NOW - 2 * H), run("fixed", "completed", NOW - H),
            run("old", "failed", NOW - 8 * H), run("old", "failed", NOW - 7 * H),
            run("retrying", "failed", NOW - 3 * H), run("retrying", "failed", NOW - 2 * H),
            run("stopped", "failed", NOW - 3 * H), run("stopped", "interrupted", NOW - 2 * H), run("stopped", "failed", NOW - H - 1),
            run("deleted", "failed", NOW - 3 * H), run("deleted", "failed", NOW - 2 * H),
        ];
        let active = vec![ActiveRun {
            run: "r".into(), thread: "retrying".into(), ordinal: 3, status: "running".into(), requested: NOW, started: Some(NOW),
            model: None, effort: None, delegated: false, step: None, tools: 0,
        }];
        let out = failing(&runs, &active, &threads, NOW);
        let got: Vec<_> = out.iter().map(|f| (f.thread, f.n, f.first, f.last)).collect();
        assert_eq!(got, [("stopped", 2, NOW - 3 * H, NOW - H - 1), ("twice", 2, NOW - 2 * H, NOW - H)]);
        assert_eq!((out[1].title, out[1].project), ("twice title", Some("demo")));
        // Without the retry under way, that agent counts too.
        assert_eq!(failing(&runs, &[], &threads, NOW).len(), 3);
        assert_eq!(failing(&runs, &[], &threads, NOW + 5 * H + 1).len(), 0);
    }

    #[test]
    fn projects_from_compacted_days_add_up_to_the_month() {
        use crate::agg::{Agg, UsageIn};
        use crate::history::{HistDay, History, HISTORY_VERSION};
        use crate::timeutil::MS_PER_HOUR;

        let now = now_ms();
        let today = day_of(now, OFF);
        let mut sh = Shared::new(OFF);

        // Twenty-three history days, each split over twenty projects (more
        // than the plate shows) so the tail has to fold into "Other".
        let mut h = History { v: HISTORY_VERSION, days: Vec::new(), checked: Vec::new() };
        for back in 8..=30 {
            let mut pm = ProjectMap::new();
            for i in 0..20 {
                projects::add(&mut pm, &format!("p{i:02}"), 0.5, 1, 10);
            }
            assert!(h.upsert(HistDay { day: today - back, w: 10.0, projects: pm, ..Default::default() }));
        }

        // Four compact days: read straight into the compact window, so they
        // have only per-session totals and no sessions at all.
        let mut agg = Agg::default();
        let mut wp = BTreeMap::new();
        for back in 3..=6 {
            let day = today - back;
            let ts = day_start_ms(day, OFF) + 5 * MS_PER_HOUR;
            let tok = Tokens { output: 100, ..Default::default() };
            assert!(agg.add_usage_at(
                UsageIn {
                    session: "t3session",
                    sub: false,
                    observer: false,
                    ts_ms: ts,
                    model: "claude-opus-5-5",
                    tokens: &tok,
                    fast: false,
                    msg_id: Some(&format!("m{back}")),
                    prev_ms: 0,
                    codex: false,
                },
                OFF,
                now,
            ));
            let d = &agg.days[&day];
            assert!(d.sessions.is_empty() && !d.compact_sessions.is_empty());
            let mut threads = HashMap::new();
            threads.insert("th".to_string(), ThreadMeta { id: "th".into(), project: Some("Dashboard".into()), ..Default::default() });
            let smap: HashMap<String, String> = [("t3session".to_string(), "th".to_string())].into();
            let pm = projects_from_day(d, &HashMap::new(), &threads, &smap);
            assert_eq!(pm["Dashboard"].w, d.models["claude-opus-5-5"].w);
            assert_eq!(pm["Dashboard"].out, 100);
            wp.insert(day, pm);
        }
        sh.tx.week_projects = Arc::new(wp);
        sh.tx.history_projects = Arc::new(h.days.iter().map(|d| (d.day, d.projects.clone())).collect());
        let week = build_week(&agg.week(today), &HashMap::new(), &[], OFF);
        let month = build_month(&h, &week, today);

        let out = build_projects(&sh, now);
        assert_eq!(out.len(), MAX_PROJECT_ROWS);
        assert!(out.iter().any(|p| p.name == OTHER), "the tail folds into Other: {out:?}");
        assert!(out.iter().any(|p| p.name == "Dashboard"));
        let sum: f64 = out.iter().map(|p| p.w30).sum();
        let total: f64 = month.iter().map(|m| m.w).sum();
        assert!((sum - total).abs() < 1.0, "projects {sum}, month {total}");
    }

    // ---------------------------------------------------------------- tips
    use crate::agg::{Bucket, SessionDay};

    const OPUS: &str = "claude-opus-5-5";

    fn tip_source(label: &str, ctx: u64, n: u64, w: f64, cold: (u32, u64, f64)) -> SourceOut {
        SourceOut {
            key: label.into(),
            app: App::T3,
            label: label.into(),
            thread: None,
            up: None,
            project: None,
            total: Use { t: Tokens { input: ctx, ..Default::default() }, n, w },
            sub: Use::default(),
            cold: ColdUse { n: cold.0, tok: cold.1, w: cold.2, n_1h: 0 },
            models: BTreeMap::new(),
            first: 0,
            last: 0,
            sessions: 1,
        }
    }

    /// Opus usage of `n` requests, each reading `ctx` cached tokens.
    fn opus_reads(n: u64, ctx: u64) -> Use {
        let t = Tokens { cache_read: n * ctx, ..Default::default() };
        Use { t, n, w: crate::transcript::weight(OPUS, &t, false) }
    }

    /// Tips for a day whose week weighs the same as the day.
    fn tips_of(agg: &DayAgg, sources: &[SourceOut], day_w: f64, is_today: bool) -> Vec<TipOut> {
        compose_tips(agg, sources, &BTreeMap::new(), &HashMap::new(), day_w, day_w, is_today, &|_| false)
    }

    fn tip<'a>(tips: &'a [TipOut], kind: &str) -> &'a TipOut {
        tips.iter().find(|t| t.kind == kind).unwrap_or_else(|| panic!("no {kind} tip in {tips:?}"))
    }

    fn who(t: &TipOut) -> String {
        t.threads.iter().map(|x| format!("{}{}", x.label, x.note)).collect::<Vec<_>>().join(", ")
    }

    #[test]
    fn a_week_is_the_same_share_of_seven_days_and_never_over_seven_times_the_day() {
        // A tenth of a normal day is a tenth of the week.
        assert!((per_week(10.0, 100.0, 600.0) - 60.0).abs() < 1e-9);
        // One early request that is most of a young day cannot claim the week.
        assert!((per_week(0.9, 1.0, 600.0) - 6.3).abs() < 1e-9);
        // The week is never taken as smaller than the day itself.
        assert!((per_week(10.0, 100.0, 0.0) - 10.0).abs() < 1e-9);
        assert_eq!(per_week(10.0, 0.0, 600.0), 0.0);
        assert_eq!(per_week(-1.0, 100.0, 600.0), 0.0);
    }

    #[test]
    fn a_saving_says_how_it_was_worked_out_and_skips_under_a_cent() {
        let day = 2_000_000.0;
        let t = with_saving(TipOut::default(), day, 20_000_000.0, 100_000_000.0, false, "Because.");
        assert_eq!(t.save, "saves about $10.00 a week");
        assert!((t.save_usd - 10.0).abs() < 1e-9);
        assert_eq!(t.how, "<b>How this is worked out</b><br>Because.<br><b>That day:</b> $2.00.<br><b>A week:</b> that is 10.0% of the day, and the same share of the $100 recorded over the last 7 days is $10.00.<br>An estimate at API list prices, not your plan's bill.");
        let t = with_saving(TipOut::default(), 100_000.0, 200_000.0, 100_000_000.0, true, "Because.");
        assert_eq!(t.save, "saves up to $0.70 a week");
        assert!(t.how.contains("7 days like this one come to $0.70"), "{}", t.how);
        for day in [0.0, -5.0, 1_000.0] {
            let t = with_saving(TipOut::default(), day, 1_000_000.0, 1_000_000.0, false, "Because.");
            assert_eq!(t, TipOut::default());
        }
    }

    #[test]
    fn tips_heavy_context_lists_three_biggest_over_threshold() {
        let sources = vec![
            tip_source("A", 700_000 * 10, 10, 500.0, (0, 0, 0.0)),
            tip_source("B", 500_000 * 10, 10, 400.0, (0, 0, 0.0)),
            tip_source("C", 400_000 * 10, 10, 300.0, (0, 0, 0.0)),
            tip_source("D", 350_000 * 10, 10, 200.0, (0, 0, 0.0)),
            tip_source("E", 100_000 * 10, 10, 900.0, (0, 0, 0.0)),
        ];
        let tips = tips_of(&DayAgg::default(), &sources, 1000.0, true);
        assert_eq!(tips.len(), 1);
        assert_eq!(tips[0].kind, "context");
        assert_eq!(who(&tips[0]), "A: 700K per request, B: 500K per request, C: 400K per request");
        assert!((tips[0].w - 1200.0).abs() < 1e-9);
        assert!(tips[0].text.contains("533K") && tips[0].text.contains("$"), "{}", tips[0].text);
    }

    #[test]
    fn context_saving_is_the_cache_reads_above_200k_per_request() {
        // 10 Opus requests of 500K: 3M tokens above the line at $0.20 a million.
        let u = opus_reads(10, 500_000);
        assert!((long_context_cost(&[(OPUS.to_string(), u.clone())].into()) - 600_000.0).abs() < 1e-6);
        // Under the line nothing is saved, and Codex has no price to save.
        assert_eq!(long_context_cost(&[(OPUS.to_string(), opus_reads(10, 200_000))].into()), 0.0);
        assert_eq!(long_context_cost(&[("gpt-5".to_string(), Use { w: 0.0, ..u.clone() })].into()), 0.0);
        // Only what was read from cache is priced as a cache read.
        let t = Tokens { input: 4_000_000, cache_read: 1_000_000, ..Default::default() };
        assert!((long_context_cost(&[(OPUS.to_string(), Use { t, n: 10, w: 1.0 })].into()) - 200_000.0).abs() < 1e-6);

        let mut s = tip_source("A", 0, 0, 0.0, (0, 0, 0.0));
        s.thread = Some("t1".into());
        s.total = u.clone();
        s.models.insert(OPUS.into(), u.clone());
        let tips = compose_tips(&DayAgg::default(), &[s], &BTreeMap::new(), &HashMap::new(), u.w * 2.0, u.w * 6.0, true, &|_| false);
        // $0.60 of a $2 day, over a $6 week.
        assert_eq!(tips[0].save, "saves about $1.80 a week");
        assert_eq!(tips[0].threads[0].thread.as_deref(), Some("t1"));
        assert!(tips[0].how.contains("$0.60") && tips[0].how.contains("30.0% of the day"), "{}", tips[0].how);
    }

    #[test]
    fn codex_only_context_names_no_price() {
        let tips = tips_of(&DayAgg::default(), &[tip_source("Codex", 400_000, 1, 0.0, (0, 0, 0.0))], 0.0, true);
        assert_eq!(tips[0].text, "400K context tokens per request on average");
        assert_eq!((tips[0].save.as_str(), tips[0].how.as_str()), ("", ""));
    }

    #[test]
    fn tips_concurrency_needs_six_sessions_in_one_slot() {
        let mut d = DayAgg::default();
        for i in 0..5 {
            let mut s = SessionDay::default();
            s.buckets.insert(3, Bucket { w: [1.0, 0.0, 0.0, 0.0], out: 0 });
            d.sessions.insert(format!("s{i}"), s);
        }
        assert!(tips_of(&d, &[], 100.0, true).iter().all(|t| t.kind != "concurrency"));
        let mut s6 = SessionDay::default();
        s6.buckets.insert(3, Bucket::default());
        d.sessions.insert("s5".into(), s6);
        let tips = tips_of(&d, &[], 100.0, true);
        let t = tip(&tips, "concurrency");
        assert!(t.text.contains("6 sessions") && t.text.contains("00:30"), "{}", t.text);
        assert!(tips_of(&d, &[], 100.0, false).iter().all(|t| t.kind != "concurrency"));
        // Note-taker sessions do not count toward the six.
        let tips = compose_tips(&d, &[], &BTreeMap::new(), &HashMap::new(), 100.0, 100.0, true, &|sid| sid == "s5");
        assert!(tips.iter().all(|t| t.kind != "concurrency"));
    }

    #[test]
    fn concurrency_saving_is_what_ran_beside_the_four_biggest() {
        let mut d = DayAgg::default();
        // Slot 3 has six sessions eating $1 to $6; slot 9 has five eating $1
        // each; slot 12 has four, which the cap leaves alone.
        for i in 0..6u32 {
            let mut s = SessionDay::default();
            let eat = |usd: f64| Bucket { w: [usd * 1e6, 0.0, 0.0, 0.0], out: 0 };
            s.buckets.insert(3, eat(f64::from(i + 1)));
            if i < 5 {
                s.buckets.insert(9, eat(1.0));
            }
            if i < 4 {
                s.buckets.insert(12, eat(50.0));
            }
            let w = s.buckets.values().map(|b| b.w[0]).sum();
            s.models.insert(OPUS.into(), Use { w, n: 3, ..Default::default() });
            d.sessions.insert(format!("s{i}"), s);
        }
        let labels: HashMap<String, TipThread> = (0..6)
            .map(|i| (format!("s{i}"), TipThread { label: if i < 2 { "Twin".into() } else { format!("T{i}") }, thread: Some(format!("t{}", i.max(1))), note: String::new() }))
            .collect();
        let tips = compose_tips(&d, &[], &BTreeMap::new(), &labels, 226e6, 226e6, true, &|_| false);
        let t = tip(&tips, "concurrency");
        assert_eq!(t.advice, "Cap concurrent sessions at 4");
        // $1 and $2 from slot 3, $1 from slot 9.
        assert_eq!(t.save, "saves up to $4.00 a week");
        assert!(t.how.contains("The same work run later costs the same"), "{}", t.how);
        // Biggest first, and two sessions of one thread are one name.
        assert_eq!(who(t), "T3, T2, Twin x2, T4, T5");
        assert_eq!(t.threads[2].thread.as_deref(), Some("t1"));
    }

    #[test]
    fn tips_marathon_uses_hours_today_and_span_for_earlier_days() {
        let mut d = DayAgg::default();
        let mut s = SessionDay::default();
        for slot in [0u16, 6, 12, 18, 24, 30, 36, 42] {
            s.buckets.insert(slot, Bucket::default());
        }
        s.models.insert(OPUS.into(), Use { w: 50.0, ..Default::default() });
        d.sessions.insert("s1".into(), s);
        let labels: HashMap<String, TipThread> = [("s1".to_string(), TipThread { label: "Alpha".into(), thread: Some("t1".into()), note: String::new() })].into();
        let run = |d: &DayAgg, sources: &[SourceOut], today| compose_tips(d, sources, &BTreeMap::new(), &labels, 4e6, 4e6, today, &|_| false);
        let tips = run(&d, &[], true);
        let m = tip(&tips, "marathon");
        assert_eq!(who(m), "Alpha in 8 hours");
        assert_eq!(m.threads[0].thread.as_deref(), Some("t1"));
        assert!(m.text.starts_with("1 session with") && m.text.ends_with("no saving is projected"), "{}", m.text);
        assert_eq!(m.save, "");
        for sd in d.sessions.values_mut() {
            sd.buckets.clear();
            sd.first = 1_000_000;
            sd.last = 1_000_000 + 9 * MS_PER_HOUR;
            sd.models.insert(OPUS.into(), opus_reads(10, 500_000));
        }
        let tips = run(&d, &[], false);
        let m = tip(&tips, "marathon");
        assert_eq!(who(m), "Alpha spanning 9 hours");
        assert_eq!(m.save, "saves about $0.60 a week");

        // The same thread under Heavy context is priced there, not twice.
        let mut s = tip_source("Alpha", 0, 0, 0.0, (0, 0, 0.0));
        s.key = "t:t1".into();
        s.total = opus_reads(10, 500_000);
        s.models.insert(OPUS.into(), s.total.clone());
        let tips = run(&d, &[s], false);
        assert_eq!(tip(&tips, "context").save, "saves about $0.60 a week");
        let m = tip(&tips, "marathon");
        assert_eq!(m.save, "");
        assert!(m.text.ends_with("The saving is counted under Heavy context"), "{}", m.text);
    }

    #[test]
    fn tips_opus_subagents_only_over_five_percent() {
        let mut d = DayAgg::default();
        let mut s = SessionDay::default();
        let mut u = Use::default();
        u.t.input = 1_000_000;
        u.w = crate::transcript::weight(OPUS, &u.t, false);
        s.models.insert(OPUS.into(), u.clone());
        s.sub = u.clone();
        d.sessions.insert("s1".into(), s);
        // An Opus lead with helpers on another model has nothing to move.
        assert!(tips_of(&d, &[], u.w * 10.0, true).iter().all(|t| t.kind != "opus"));
        d.sessions.get_mut("s1").unwrap().sub_opus = u.clone();
        assert!(tips_of(&d, &[], u.w * 100.0, true).iter().all(|t| t.kind != "opus"));
        let tips = tips_of(&d, &[], u.w * 10.0, true);
        let t = tip(&tips, "opus");
        // $4 of Opus input would be $2 on Sonnet.
        assert!((t.usd - 4.0).abs() < 1e-9);
        assert_eq!(t.save, "saves about $2.00 a week");
        assert!(t.advice.contains("on Sonnet") && t.how.contains("Sonnet 5.5 list prices"), "{t:?}");
    }

    #[test]
    fn cold_saving_leaves_out_the_warm_read_and_names_the_cache_time() {
        // 1M tokens rebuilt on Opus: $5 to write, $0.20 to read warm.
        let mut a = tip_source("Cold A", 10_000, 1, 9e6, (3, 1_000_000, 5e6));
        a.models.insert(OPUS.into(), Use { w: 9e6, n: 1, ..Default::default() });
        let tips = tips_of(&DayAgg::default(), std::slice::from_ref(&a), 9e6, true);
        let t = tip(&tips, "cold");
        assert_eq!(t.advice, "Resume this thread within 5 minutes to keep the cache warm");
        assert_eq!(t.save, "saves about $4.80 a week");
        let mut b = tip_source("Cold B", 10_000, 1, 1e6, (1, 60_000, 1e5));
        b.cold.n_1h = 1;
        let both = [a, b];
        let tips = tips_of(&DayAgg::default(), &both, 10e6, true);
        assert_eq!(tip(&tips, "cold").advice, "Resume these threads within 5 minutes to keep the cache warm");
        let hour = tips_of(&DayAgg::default(), &both[1..], 10e6, true);
        assert_eq!(tip(&hour, "cold").advice, "Resume this thread within an hour to keep the cache warm");
    }

    #[test]
    fn tips_notetaker_and_cold_have_thresholds() {
        let apps = |w| -> BTreeMap<&'static str, Use> { [("notetaker", Use { w, ..Default::default() })].into() };
        let sources = vec![
            tip_source("Cold A", 10_000, 1, 100.0, (3, 150_000, 10.0)),
            tip_source("Cold B", 10_000, 1, 90.0, (1, 60_000, 5.0)),
        ];
        let tips = compose_tips(&DayAgg::default(), &sources, &apps(40e6), &HashMap::new(), 1000e6, 7000e6, true, &|_| false);
        let cold = tip(&tips, "cold");
        assert_eq!(who(cold), "Cold A: 3 rebuilds, Cold B: 1 rebuild");
        assert!(cold.text.contains("4 cold restarts"), "{}", cold.text);
        assert_eq!(tip(&tips, "notetaker").save, "saves about $280 a week");
        // The note-taker's own long or cold sessions are not yours to resume.
        let mut own = tip_source("claude-mem note-taker", 400_000, 1, 40e6, (2, 150_000, 10e6));
        own.app = App::Notetaker;
        let tips = compose_tips(&DayAgg::default(), &[own], &apps(40e6), &HashMap::new(), 1000e6, 7000e6, true, &|_| false);
        assert_eq!(tips.iter().map(|t| t.kind).collect::<Vec<_>>(), ["notetaker"]);
        let tips = compose_tips(&DayAgg::default(), &[], &apps(20e6), &HashMap::new(), 1000e6, 7000e6, true, &|_| false);
        assert!(tips.iter().all(|t| t.kind != "notetaker"));
    }

    #[test]
    fn tips_are_capped_at_five_and_ordered_by_saving() {
        let mut d = DayAgg::default();
        for i in 0..6 {
            let mut s = SessionDay::default();
            s.buckets.insert(3, Bucket { w: [2e6, 0.0, 0.0, 0.0], out: 0 });
            if i == 0 {
                for slot in [0u16, 6, 12, 18, 24, 30, 36, 42] {
                    s.buckets.insert(slot, Bucket::default());
                }
                let mut u = Use::default();
                u.t.input = 15_000_000;
                u.w = 60e6;
                u.n = 100;
                s.models.insert(OPUS.into(), u.clone());
                s.sub = u.clone();
                s.sub_opus = u;
            }
            d.sessions.insert(format!("s{i}"), s);
        }
        let mut heavy = tip_source("Heavy A", 0, 0, 0.0, (2, 100_000, 20.0));
        heavy.total = opus_reads(100, 600_000);
        heavy.models.insert(OPUS.into(), heavy.total.clone());
        let apps: BTreeMap<&'static str, Use> = [("notetaker", Use { w: 40e6, ..Default::default() })].into();
        let tips = compose_tips(&d, &[heavy], &apps, &HashMap::new(), 1000e6, 1000e6, true, &|_| false);
        // Marathon claims no saving and cold is under a cent, so weight decides.
        assert_eq!(tips.iter().map(|t| t.kind).collect::<Vec<_>>(), ["notetaker", "opus", "context", "concurrency", "marathon"]);
        for t in &tips {
            assert_eq!(t.save.is_empty(), t.how.is_empty(), "{t:?}");
            assert!(!t.advice.is_empty() && !t.threads.is_empty(), "{t:?}");
        }
        assert!(tips_of(&DayAgg::default(), &[], 1000.0, true).is_empty());
    }

    #[test]
    fn brief_counts_each_thread_that_needs_you_once() {
        let run = |thread: &str, status: &str| crate::t3::ActiveRun {
            run: format!("r-{thread}"), thread: thread.into(), ordinal: 0, status: status.into(),
            requested: NOW, started: Some(NOW), model: None, effort: None,
            delegated: false, step: None, tools: 0,
        };
        let wait = |thread: &str| Waiting { thread: thread.into(), kind: "approval".into(), since: NOW };
        let mut sh = Shared::new(0);
        sh.t3 = Some(T3Part {
            // t1 asks twice and its run is waiting; t2 only has a waiting run.
            waiting: vec![wait("t1"), wait("t1"), wait("t3")],
            active: vec![run("t1", "waiting"), run("t2", "waiting"), run("t4", "running")],
            ..Default::default()
        });
        let v: serde_json::Value = serde_json::from_str(&brief(&sh, NOW)).unwrap();
        assert_eq!(v["needs"], 3);
        assert_eq!(v["eating"], 3);
    }

    #[test]
    fn live_health_reports_a_stale_lineage_revision() {
        let mut sh = Shared::new(0);
        for stale in [false, true, false] {
            sh.lineage_stale = stale;
            let v: serde_json::Value = serde_json::from_str(&compose_live(&mut sh, NOW)).unwrap();
            assert_eq!(v["health"]["lineage_stale"], stale);
        }
    }

    #[test]
    fn live_health_tells_a_missing_transcripts_folder_from_an_empty_one() {
        use crate::tail::RootState;
        let mut sh = Shared::new(0);
        for (claude, codex) in [(RootState::Ok, RootState::Ok), (RootState::Missing, RootState::NotDir), (RootState::Unreadable, RootState::Ok)] {
            sh.tx.claude_root = claude;
            sh.tx.codex_root = codex;
            let v: serde_json::Value = serde_json::from_str(&compose_live(&mut sh, NOW)).unwrap();
            let h = &v["health"];
            assert_eq!(h["claude_root_ok"], claude.is_ok());
            assert_eq!(h["codex_root_ok"], codex.is_ok());
            assert_eq!(h["claude_root_error"], serde_json::json!(claude.reason()));
            assert_eq!(h["codex_root_error"], serde_json::json!(codex.reason()));
        }
    }
}
