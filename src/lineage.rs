//! `GET /api/lineage`: one
//! family tree (a root thread, its lineage and launch descendants and any built-in
//! subagents without threads) with recorded tokens per agent and today's
//! run segments. Tokens come from T3's own provider-turn records, which
//! cover every provider (Claude, Codex, OpenCode, Antigravity), unlike the
//! transcript aggregates behind the plate. The response contains metadata,
//! including recorded pull request links, and token numbers.

use serde::Serialize;
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::drill::{pct_decode, valid_id};
use crate::payload::Shared;
use crate::t3::{ActiveRun, Ev, LineageUsage, Pr, RunOutcome, Subagent, ThreadMeta, TimelineLane, Waiting, T3};
use crate::timeutil::{day_of, day_start_ms, MS_PER_DAY, MS_PER_HOUR};

#[derive(Debug)]
pub enum LineageErr {
    NotFound,
    Db,
}

/// The optional `root` of a lineage query: strict percent-decoded id or None.
pub fn root_from_query(q: &str) -> Result<Option<String>, ()> {
    let Some(raw) = q.split('&').find_map(|kv| kv.strip_prefix("root=")) else {
        return Ok(None);
    };
    let id = pct_decode(raw).ok_or(())?;
    if !valid_id(&id) {
        return Err(());
    }
    Ok(Some(id))
}

#[derive(Clone, Debug, Serialize)]
struct Seg {
    a: i64,
    b: i64,
    /// run, live, wait or fail.
    k: &'static str,
}

/// One family node without its kids, which the tree writer appends after
/// these fields.
#[derive(Serialize)]
struct NodeHead<'a> {
    id: &'a str,
    /// The T3 thread behind this node, when it has one (built-in subagent
    /// leaves have none and cannot open a drill-down).
    thread: Option<&'a str>,
    title: &'a str,
    provider: &'a str,
    instance: Option<&'a str>,
    model: Option<&'a str>,
    effort: Option<&'a str>,
    project: Option<&'a str>,
    branch: Option<&'a str>,
    /// lineage, launched, native (built-in subagent) or root.
    edge: &'static str,
    rel: Option<&'a str>,
    own: i64,
    subtree: i64,
    turns: i64,
    unavailable: i64,
    /// live, waiting, failed or done.
    status: &'static str,
    doing: &'a str,
    failure: Option<&'static str>,
    waiting_kind: Option<&'a str>,
    /// The latest known activity in Unix milliseconds, or zero if unavailable.
    last_activity: i64,
    started: Option<i64>,
    finished: Option<i64>,
    segs: &'a [Seg],
    prs: &'a [Pr],
}

/// The tree a response carries when the graph has no roots.
const EMPTY_NODE: NodeHead<'static> = NodeHead {
    id: "",
    thread: None,
    title: "",
    provider: "",
    instance: None,
    model: None,
    effort: None,
    project: None,
    branch: None,
    edge: "root",
    rel: None,
    own: 0,
    subtree: 0,
    turns: 0,
    unavailable: 0,
    status: "done",
    doing: "",
    failure: None,
    waiting_kind: None,
    last_activity: 0,
    started: None,
    finished: None,
    segs: &[],
    prs: &[],
};

#[derive(Serialize)]
struct RootOut {
    id: String,
    title: String,
    project: Option<String>,
    provider: String,
    model: Option<String>,
    agents: usize,
    tokens: i64,
}

#[derive(Serialize)]
struct ProviderOut {
    provider: String,
    instance: Option<String>,
    tokens: i64,
    agents: usize,
}

#[derive(Serialize)]
struct Totals {
    agents: usize,
    tokens: i64,
    live: usize,
    waiting: usize,
    failed: usize,
}

#[derive(Serialize)]
struct Attention {
    id: String,
    thread: Option<String>,
    root_id: String,
    title: String,
    provider: String,
    model: Option<String>,
    status: &'static str,
    doing: String,
    failure: Option<&'static str>,
    waiting_kind: Option<String>,
    since: i64,
    edge: &'static str,
    project: Option<String>,
    /// From the family root down to the parent. See `attention_path`.
    path: Vec<PathEntry>,
}

/// The most ancestors one attention row lists. A family no deeper than this
/// sends its whole path.
const MAX_PATH: usize = 12;

#[derive(Serialize)]
struct PathEntry {
    id: String,
    title: String,
    status: &'static str,
    doing: String,
    edge: &'static str,
    provider: String,
    /// Levels left out between the previous entry and this one.
    #[serde(skip_serializing_if = "is_zero")]
    skipped: usize,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Default, Serialize)]
struct ProjectActivity {
    last_activity: i64,
    working: usize,
    waiting: usize,
}

#[derive(Serialize)]
struct WorkspacePr {
    #[serde(flatten)]
    pr: Pr,
    thread: Option<String>,
    root_id: Option<String>,
    thread_title: Option<String>,
    project: Option<String>,
    provider: Option<String>,
}

/// A family response up to its tree. The tree and then the workspace fields
/// follow in the same object.
#[derive(Serialize)]
struct FamilyHead<'a> {
    day_start: i64,
    day_end: i64,
    roots: &'a [RootOut],
    root_id: &'a str,
    totals: Totals,
    providers: Vec<ProviderOut>,
}

#[derive(Serialize)]
struct Workspace<'a> {
    now: i64,
    attention: &'a [Attention],
    projects: &'a BTreeMap<String, ProjectActivity>,
    today_by_provider: &'a BTreeMap<String, i64>,
    /// Open pull requests per lead, its helpers' included, and how many of
    /// them the lead linked itself.
    open_prs: &'a BTreeMap<String, usize>,
    open_prs_own: &'a BTreeMap<String, usize>,
}

/// One agent before rollups: a T3 thread or a threadless built-in subagent.
struct Ag {
    id: String,
    thread: Option<String>,
    title: String,
    provider: String,
    instance: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    project: Option<String>,
    branch: Option<String>,
    rel: Option<String>,
    parent: Option<String>,
    edge: &'static str,
    own: i64,
    turns: i64,
    unavailable: i64,
    status: &'static str,
    doing: String,
    failure: Option<&'static str>,
    last_activity: i64,
    since: i64,
    started: Option<i64>,
    finished: Option<i64>,
    waiting_kind: Option<String>,
    segs: Vec<Seg>,
    prs: Vec<Pr>,
}

fn status_of(live: bool, waiting: bool, failed: bool) -> &'static str {
    if waiting {
        "waiting"
    } else if live {
        "live"
    } else if failed {
        "failed"
    } else {
        "done"
    }
}

/// Builds lineage on demand for callers that do not use the worker cache.
#[allow(dead_code)]
pub fn build(shared: &Mutex<Shared>, db: &Path, root: Option<&str>, now: i64) -> Result<String, LineageErr> {
    let (off, thread_snapshot) = {
        let sh = shared.lock().unwrap_or_else(|e| e.into_inner());
        (sh.off, sh.t3.as_ref().map(|t| Arc::clone(&t.threads)))
    };
    let mut t3 = T3::open(db).map_err(|_| LineageErr::Db)?;
    if let Some(snapshot) = thread_snapshot {
        t3.launch.extend(snapshot.iter().filter_map(|(id, m)| {
            Some((id.clone(), m.launcher.as_ref()?.clone()))
        }));
    }
    t3.begin().map_err(|_| LineageErr::Db)?;
    let mut history = History::default();
    let loaded = t3.load_threads(None).and_then(|()| load(&t3, off, now, &mut history));
    t3.end();
    loaded.map_err(|_| LineageErr::Db)?.prepare(&t3.threads).render(root)
}

#[derive(Default)]
pub struct History {
    day_start: Option<i64>,
    records: HistoryRecords,
    dirty_tokens: HashSet<String>,
    dirty_lanes: HashSet<String>,
    projection_pending: bool,
    projection_threads: Vec<String>,
}

#[derive(Default)]
struct HistoryRecords {
    tokens: HashMap<String, LineageUsage>,
    lanes: HashMap<String, TimelineLane>,
    outcomes: HashMap<String, RunOutcome>,
    failures: HashMap<String, &'static str>,
}

const RECONCILE_THREADS_PER_POLL: usize = 32;
const RECONCILE_TIME_PER_POLL: Duration = Duration::from_millis(12);

impl History {
    pub fn request_reconcile(&mut self) {
        self.projection_pending = true;
    }

    pub fn reconciliation_pending(&self) -> bool {
        self.projection_pending || !self.projection_threads.is_empty()
    }

    /// Re-read a few threads per poll when the event log cannot identify what
    /// changed. Each batch uses the worker's short read transaction. A new
    /// request during the sweep queues another pass without restarting this one.
    pub fn reconcile_step(&mut self, t3: &T3, start: i64, now: i64) -> rusqlite::Result<bool> {
        if self.day_start != Some(start) {
            return Ok(true); // A cold build or day rollover reads all history.
        }
        let started = Instant::now();
        if self.projection_threads.is_empty() && std::mem::take(&mut self.projection_pending) {
            let exists = |id: &String| t3.threads.contains_key(id);
            self.records.tokens.retain(|id, _| exists(id));
            self.records.lanes.retain(|id, _| exists(id));
            self.records.outcomes.retain(|id, _| exists(id));
            self.records.failures.retain(|id, _| exists(id));
            self.projection_threads.extend(t3.threads.keys().cloned());
        }
        let end = start + MS_PER_DAY;
        for _ in 0..RECONCILE_THREADS_PER_POLL {
            let Some(thread) = self.projection_threads.last() else { break };
            self.records.refresh_tokens(t3, start, end, thread)?;
            self.records.refresh_lane(t3, start, end, now, thread)?;
            self.dirty_tokens.remove(thread);
            self.dirty_lanes.remove(thread);
            self.projection_threads.pop();
            if started.elapsed() >= RECONCILE_TIME_PER_POLL {
                break;
            }
        }
        Ok(self.projection_threads.is_empty())
    }

    pub fn note(&mut self, event: &Ev) {
        match event.kind.as_str() {
            "provider-turn.created" | "provider-turn.updated" | "provider-turn.deleted" => {
                self.dirty_tokens.insert(event.thread.clone());
            }
            "run.created" | "run.updated" | "run.deleted" => {
                self.dirty_lanes.insert(event.thread.clone());
            }
            "turn-item.created" | "turn-item.updated" if matches!(event.item_type.as_deref(), Some("approval_request" | "link_request" | "error")) =>
            {
                self.dirty_lanes.insert(event.thread.clone());
            }
            "turn-item.deleted" => { self.dirty_lanes.insert(event.thread.clone()); }
            "thread.created" | "thread.deleted" => {
                self.dirty_tokens.insert(event.thread.clone());
                self.dirty_lanes.insert(event.thread.clone());
            }
            _ => {}
        }
    }

    fn refresh(&mut self, t3: &T3, start: i64, end: i64, now: i64) -> rusqlite::Result<()> {
        if self.day_start == Some(start) {
            for thread in &self.dirty_tokens {
                self.records.refresh_tokens(t3, start, end, thread)?;
            }
            for thread in &self.dirty_lanes {
                self.records.refresh_lane(t3, start, end, now, thread)?;
            }
        } else {
            self.records.tokens = t3.lineage_tokens(start, end, None)?;
            self.records.lanes = t3.timeline_lanes(start, end, now, usize::MAX)?
                .into_iter().map(|lane| (lane.thread.clone(), lane)).collect();
            self.records.outcomes = t3.run_outcomes(None)?;
            self.records.failures.clear();
            for (thread, run) in self.records.outcomes.iter().filter(|(_, run)| run.failed) {
                if let Some(failure) = t3.failure_class(thread, run.ordinal)? {
                    self.records.failures.insert(thread.clone(), failure);
                }
            }
            self.day_start = Some(start);
            self.projection_pending = false;
            self.projection_threads.clear();
        }
        self.dirty_tokens.clear();
        self.dirty_lanes.clear();
        Ok(())
    }
}

impl HistoryRecords {
    fn refresh_tokens(&mut self, t3: &T3, start: i64, end: i64, thread: &str) -> rusqlite::Result<()> {
        let mut tokens = t3.lineage_tokens(start, end, Some(thread))?;
        if let Some(usage) = tokens.remove(thread) {
            self.tokens.insert(thread.to_owned(), usage);
        } else {
            self.tokens.remove(thread);
        }
        Ok(())
    }

    fn refresh_lane(&mut self, t3: &T3, start: i64, end: i64, now: i64, thread: &str) -> rusqlite::Result<()> {
        let mut lanes = t3.timeline_lanes_for(start, end, now, 1, Some(thread))?;
        let mut outcomes = t3.run_outcomes(Some(thread))?;
        self.failures.remove(thread);
        if let Some(run) = outcomes.remove(thread) {
            if run.failed {
                if let Some(failure) = t3.failure_class(thread, run.ordinal)? {
                    self.failures.insert(thread.to_owned(), failure);
                }
            }
            self.outcomes.insert(thread.to_owned(), run);
        } else {
            self.outcomes.remove(thread);
        }
        if let Some(lane) = lanes.pop() {
            self.lanes.insert(thread.to_owned(), lane);
        } else {
            self.lanes.remove(thread);
        }
        Ok(())
    }
}

pub struct Inputs<'a> {
    now: i64,
    day_start: i64,
    day_end: i64,
    history: &'a HistoryRecords,
    projects: Vec<String>,
    active: Vec<ActiveRun>,
    waiting: Vec<Waiting>,
    subs: Vec<Subagent>,
}

/// Reads projection data inside the caller's read transaction.
pub fn load<'a>(t3: &T3, off: i32, now: i64, history: &'a mut History) -> rusqlite::Result<Inputs<'a>> {
    let day_start = day_start_ms(day_of(now, off), off);
    let day_end = day_start + MS_PER_DAY;
    history.refresh(t3, day_start, day_end, now)?;
    Ok(Inputs {
        now,
        day_start,
        day_end,
        history: &history.records,
        projects: t3.project_names()?,
        active: t3.active_runs()?,
        waiting: t3.waiting_since(0)?,
        subs: t3.subagents(0)?,
    })
}

#[cfg_attr(test, derive(Default))]
pub struct Prepared {
    now: i64,
    day_start: i64,
    day_end: i64,
    agents: HashMap<String, Ag>,
    kids: HashMap<String, Vec<String>>,
    sub_of: HashMap<String, i64>,
    roots: Vec<RootOut>,
    default_root: Option<String>,
    attention: Vec<Attention>,
    projects: BTreeMap<String, ProjectActivity>,
    today_by_provider: BTreeMap<String, i64>,
    prs: Vec<WorkspacePr>,
    open_prs: BTreeMap<String, usize>,
    open_prs_own: BTreeMap<String, usize>,
}

#[derive(Default)]
struct BoardPullRequests<'a> {
    open: Vec<&'a Pr>,
    merged: usize,
    merged_at: Option<i64>,
}

/// An open pull request's recorded check and review state, for a card in review.
#[derive(Serialize)]
struct BoardPr<'a> {
    n: i64,
    repo: &'a str,
    checks: Option<&'a str>,
    review: Option<&'a str>,
}

#[derive(Serialize)]
struct BoardCard<'a> {
    id: &'a str,
    root_id: &'a str,
    title: &'a str,
    project: &'a str,
    provider: &'a str,
    lead: Option<&'a str>,
    tokens: i64,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<&'static str>,
    activity: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_at: Option<i64>,
    pr_badge: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    prs: Vec<BoardPr<'a>>,
}

impl Inputs<'_> {
    /// Builds the shared graph, family index and attention list without SQLite.
    pub fn prepare(self, threads: &HashMap<String, ThreadMeta>) -> Prepared {
        prepare(self, threads)
    }
}

fn prepare(inputs: Inputs<'_>, threads: &HashMap<String, ThreadMeta>) -> Prepared {
    let Inputs { now, day_start, day_end, history, projects, active, waiting, subs } = inputs;
    let tokens = &history.tokens;
    // Today's timeline is independent of the latest run outcome.
    let mut segs_by_thread: HashMap<String, Vec<Seg>> = HashMap::new();
    for lane in history.lanes.values() {
        let mut segs: Vec<Seg> = Vec::new();
        for r in &lane.runs {
            // Status waiting is already a wait segment below (the lane
            // carries it in both places); unknown statuses count as runs.
            let k = match r.status.as_str() {
                "completed" => "run",
                "failed" | "interrupted" | "cancelled" => "fail",
                "running" | "starting" | "preparing" | "queued" | "pending" => "live",
                "waiting" => continue,
                _ => "run",
            };
            let end = if k == "live" { now.min(day_end).max(r.at) } else { r.to };
            segs.push(Seg { a: r.at, b: end, k });
        }
        for w in &lane.waits {
            let end = if w.kind == "waiting" { now.min(day_end).max(w.at) } else { w.to };
            segs.push(Seg { a: w.at, b: end, k: "wait" });
        }
        segs.sort_by_key(|s| s.a);
        segs_by_thread.insert(lane.thread.clone(), segs);
    }
    let active_by_thread: HashMap<&str, &crate::t3::ActiveRun> = active.iter().map(|r| (r.thread.as_str(), r)).collect();
    let mut waiting_by_thread = HashMap::new();
    for request in &waiting {
        let first = waiting_by_thread.entry(request.thread.as_str()).or_insert(request);
        if request.since < first.since {
            *first = request;
        }
    }

    let mut agents: HashMap<String, Ag> = HashMap::new();
    for (id, m) in threads {
        let usage = tokens.get(id);
        let run = active_by_thread.get(id.as_str());
        let live = run.is_some_and(|r| r.status != "waiting");
        let request = waiting_by_thread.get(id.as_str()).copied();
        let is_waiting = request.is_some() || run.is_some_and(|r| r.status == "waiting");
        let outcome = history.outcomes.get(id);
        let status = status_of(live, is_waiting, outcome.is_some_and(|r| r.failed));
        let doing = if is_waiting {
            "needs you".to_string()
        } else if let Some(r) = run {
            r.step.as_ref().map(|s| s.label.clone()).unwrap_or_else(|| r.status.clone())
        } else if status == "failed" {
            "failed".to_string()
        } else {
            "done".to_string()
        };
        let segs = segs_by_thread.remove(id).unwrap_or_default();
        let last_run = run.map_or(0, |r| r.step.as_ref().map_or(r.requested, |s| s.since));
        let last_segment = segs.iter()
            .map(|s| if matches!(s.k, "live" | "wait") { s.a } else { s.b })
            .max().unwrap_or(0);
        let last_activity = m.updated.max(m.created).max(last_run).max(last_segment)
            .max(outcome.map_or(0, |r| r.ended));
        let started = run.map(|r| r.started.unwrap_or(r.requested))
            .or_else(|| segs.iter().rev().find(|s| s.k != "wait").map(|s| s.a));
        let since = match status {
            "waiting" => request.map(|w| w.since).filter(|at| *at > 0)
                .or_else(|| segs.iter().rev().find(|s| s.k == "wait").map(|s| s.a))
                .unwrap_or(last_activity),
            "live" => run.map_or(last_activity, |r| r.started.unwrap_or(r.requested)),
            "failed" => outcome.map_or(0, |r| r.ended),
            _ => last_activity,
        };
        let launcher = m.launcher.as_deref();
        let link = m.parent.as_deref().map(|p| (p, "lineage"))
            .or_else(|| launcher.map(|p| (p, "launched")))
            .filter(|(p, _)| threads.contains_key(*p));
        let (parent, edge) = link.map_or((None, "root"), |(p, edge)| (Some(p.to_string()), edge));
        agents.insert(
            id.clone(),
            Ag {
                id: id.clone(),
                thread: Some(id.clone()),
                title: m.title.clone(),
                provider: m.provider.clone(),
                instance: m.instance.clone(),
                model: m.model.clone(),
                effort: m.effort.clone(),
                project: m.project.clone(),
                branch: m.branch.clone(),
                rel: m.rel.clone(),
                parent,
                edge,
                own: usage.map_or(0, |u| u.total),
                turns: usage.map_or(0, |u| u.turns),
                unavailable: usage.map_or(0, |u| u.unavailable),
                status,
                doing,
                failure: history.failures.get(id).copied().filter(|_| status == "failed"),
                last_activity,
                since,
                started,
                finished: outcome.filter(|r| !r.failed).map(|r| r.ended).or(m.settled),
                waiting_kind: request.map(|w| w.kind.clone()),
                segs,
                prs: m.prs.clone(),
            },
        );
    }
    // Built-in subagents with no thread of their own become leaf agents
    // under their parent thread, like on the live board.
    for s in &subs {
        let has_thread = s.child.as_ref().is_some_and(|c| threads.contains_key(c));
        if has_thread {
            continue;
        }
        let Some(parent) = threads.get(&s.thread) else { continue };
        let status = match s.status.as_str() {
            "running" | "starting" | "queued" | "preparing" => "live",
            "waiting" => "waiting",
            "failed" | "interrupted" | "cancelled" => "failed",
            _ => "done",
        };
        let node_id = format!("sub:{}", s.id);
        agents.entry(node_id.clone()).or_insert(Ag {
            id: node_id,
            thread: None,
            title: s.title.clone().unwrap_or_else(|| "Subagent".to_string()),
            provider: parent.provider.clone(),
            instance: parent.instance.clone(),
            model: s.model.clone(),
            effort: None,
            project: parent.project.clone(),
            branch: None,
            rel: None,
            parent: Some(s.thread.clone()),
            edge: "native",
            own: 0,
            turns: 0,
            unavailable: 0,
            status,
            doing: if s.origin == "provider_native" { "built-in subagent".to_string() } else { "subagent".to_string() },
            failure: None,
            last_activity: s.updated.max(s.completed.unwrap_or(0)).max(s.started.unwrap_or(0)),
            since: if status == "live" { s.started.unwrap_or(s.updated) } else { s.completed.unwrap_or(s.updated) },
            started: s.started,
            finished: (status == "done").then(|| s.completed.unwrap_or(s.updated)),
            waiting_kind: None,
            segs: Vec::new(),
            prs: Vec::new(),
        });
    }

    // Children per parent, roots where the parent is absent or unknown.
    let mut kids: HashMap<String, Vec<String>> = HashMap::new();
    let mut roots: Vec<String> = Vec::new();
    for ag in agents.values() {
        match &ag.parent {
            Some(p) if agents.contains_key(p) => kids.entry(p.clone()).or_default().push(ag.id.clone()),
            _ => roots.push(ag.id.clone()),
        }
    }
    let mut projects: BTreeMap<_, ProjectActivity> = projects.into_iter().map(|name| (name, ProjectActivity::default())).collect();
    let mut today_by_provider = BTreeMap::new();
    for ag in agents.values() {
        {
            let state = projects.entry(ag.project.clone().unwrap_or_else(|| "No project".to_string())).or_default();
            state.last_activity = state.last_activity.max(ag.last_activity);
            state.working += usize::from(ag.status == "live");
            state.waiting += usize::from(ag.status == "waiting");
        }
        if let Some(usage) = ag.thread.as_ref().and_then(|id| tokens.get(id)).filter(|u| u.today > 0) {
            *today_by_provider.entry(ag.provider.clone()).or_insert(0) += usage.today;
        }
    }
    let mut attention: Vec<_> = agents.values()
        .filter(|ag| match ag.status {
            "waiting" | "live" => true,
            "failed" => ag.since > 0 && now.saturating_sub(ag.since) <= 6 * MS_PER_HOUR,
            _ => false,
        })
        .filter_map(|ag| {
            let mut above: Vec<&Ag> = Vec::new();
            let mut seen = HashSet::new();
            let mut ancestor = ag;
            while let Some(parent) = ancestor.parent.as_deref().and_then(|id| agents.get(id)) {
                if !seen.insert(parent.id.as_str()) {
                    return None;
                }
                above.push(parent);
                ancestor = parent;
            }
            Some(Attention {
                id: ag.id.clone(),
                thread: ag.thread.clone(),
                root_id: ancestor.id.clone(),
                title: ag.title.clone(),
                provider: ag.provider.clone(),
                model: ag.model.clone(),
                status: ag.status,
                doing: ag.doing.clone(),
                failure: ag.failure,
                waiting_kind: ag.waiting_kind.clone(),
                since: ag.since,
                edge: ag.edge,
                project: ag.project.clone(),
                path: attention_path(&above),
            })
        })
        .collect();
    attention.sort_unstable_by(|a, b| {
        let rank = |status| match status { "waiting" => 0, "failed" => 1, _ => 2 };
        rank(a.status).cmp(&rank(b.status)).then(a.since.cmp(&b.since)).then(a.id.cmp(&b.id))
    });

    let sub_of = rollups(&agents, &kids);
    for ks in kids.values_mut() {
        ks.sort_by(|a, b| {
            sub_of.get(b).cmp(&sub_of.get(a)).then_with(|| {
                agents.get(a).map(|x| x.title.as_str()).cmp(&agents.get(b).map(|x| x.title.as_str()))
            }).then(a.cmp(b))
        });
    }
    roots.sort_by(|a, b| {
        sub_of.get(b).cmp(&sub_of.get(a)).then_with(|| agents[a].title.cmp(&agents[b].title)).then(a.cmp(b))
    });

    // Prefer the family with the most live or waiting agents, then tokens.
    let default_root = roots.iter().max_by_key(|id| {
        let mut seen = HashSet::new();
        let mut moving = 0usize;
        let mut stack = vec![id.as_str()];
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur) {
                continue;
            }
            let ag = &agents[cur];
            if ag.status == "live" || ag.status == "waiting" {
                moving += 1;
            }
            if let Some(ks) = kids.get(cur) {
                stack.extend(ks.iter().map(String::as_str));
            }
        }
        (moving, sub_of.get(*id).copied().unwrap_or(0))
    }).cloned();

    let roots = roots.into_iter().map(|id| {
        let ag = &agents[&id];
        RootOut {
            title: ag.title.clone(),
            project: ag.project.clone(),
            provider: ag.provider.clone(),
            model: ag.model.clone(),
            agents: family_size(&id, &kids),
            tokens: sub_of.get(&id).copied().unwrap_or(0),
            id,
        }
    }).collect();
    let lines = ancestries(&agents);
    let prs = workspace_prs(threads, &lines);
    let (mut open_prs, mut open_prs_own) = (BTreeMap::new(), BTreeMap::new());
    for row in prs.iter().filter(|row| row.pr.is_open()) {
        if let Some((_, lead)) = row.thread.as_deref().and_then(|id| lines.get(id)) {
            *open_prs.entry(lead.id.clone()).or_insert(0) += 1;
            if row.thread.as_deref() == Some(lead.id.as_str()) {
                *open_prs_own.entry(lead.id.clone()).or_insert(0) += 1;
            }
        }
    }
    // Threads that link the same pull request each keep their own snapshot, and
    // only one may be fresh. Show the freshest everywhere, with each agent's own
    // link time, so Agent details cannot contradict PRs and Board.
    let freshest: HashMap<_, _> = prs.iter().map(|row| ((row.pr.repo.as_str(), row.pr.n), &row.pr)).collect();
    for pr in agents.values_mut().flat_map(|ag| ag.prs.iter_mut()) {
        if let Some(&fresh) = freshest.get(&(pr.repo.as_str(), pr.n)) {
            *pr = Pr { linked: pr.linked, ..fresh.clone() };
        }
    }
    Prepared { now, day_start, day_end, agents, kids, sub_of, roots, default_root, attention, projects, today_by_provider, prs, open_prs, open_prs_own }
}

// Family walks keep their pending work on the heap. A chain thousands of
// agents deep then needs no more thread stack than a flat family: HTTP
// connection threads have 256 KiB.

/// Every agent's tokens plus those of everything under it. Walks start in
/// `agents` order and a finished agent is not walked again. A kid already on
/// the current path adds nothing, so a parent loop cannot spin forever.
fn rollups(agents: &HashMap<String, Ag>, kids: &HashMap<String, Vec<String>>) -> HashMap<String, i64> {
    let mut sums: HashMap<String, i64> = HashMap::with_capacity(agents.len());
    let mut on_path: HashSet<&str> = HashSet::new();
    // Per open agent: its id, its running total and the next kid to add.
    let mut path: Vec<(&str, i64, usize)> = Vec::new();
    for (start, ag) in agents {
        if sums.contains_key(start) {
            continue;
        }
        on_path.insert(start.as_str());
        path.push((start.as_str(), ag.own, 0));
        while let Some(&mut (id, ref mut total, ref mut next)) = path.last_mut() {
            if let Some(kid) = kids.get(id).and_then(|ks| ks.get(*next)) {
                *next += 1;
                if let Some(sum) = sums.get(kid) {
                    *total += sum;
                } else if let Some(ag) = agents.get(kid) {
                    if on_path.insert(kid.as_str()) {
                        path.push((kid.as_str(), ag.own, 0));
                    }
                }
                continue;
            }
            let total = *total;
            path.pop();
            on_path.remove(id);
            sums.insert(id.to_string(), total);
            if let Some((_, parent_total, _)) = path.last_mut() {
                *parent_total += total;
            }
        }
    }
    sums
}

/// The number of agents in `root`'s family, counting each once.
fn family_size(root: &str, kids: &HashMap<String, Vec<String>>) -> usize {
    let mut seen = HashSet::new();
    let mut pending = vec![root];
    while let Some(id) = pending.pop() {
        if seen.insert(id) {
            pending.extend(kids.get(id).into_iter().flatten().map(String::as_str));
        }
    }
    seen.len()
}

/// The path of an attention row, root first, from its ancestors, nearest first.
/// A path over `MAX_PATH` keeps the root, the lead (the nearest launched
/// ancestor, which groups the row on Now) and the ancestors nearest the agent.
/// The entry after each gap counts the levels left out there.
fn attention_path(above: &[&Ag]) -> Vec<PathEntry> {
    let whole = above.len() <= MAX_PATH;
    let mut kept: Vec<usize> = (0..if whole { above.len() } else { MAX_PATH - 2 }).collect();
    if !whole {
        kept.extend(above.iter().position(|ag| ag.edge == "launched").filter(|at| *at >= MAX_PATH - 2));
        kept.push(above.len() - 1);
        kept.dedup();
    }
    let mut next = above.len();
    kept.into_iter().rev().map(|at| {
        let ag = above[at];
        let skipped = next - at - 1;
        next = at;
        PathEntry {
            id: ag.id.clone(), title: ag.title.clone(), status: ag.status,
            doing: ag.doing.clone(), edge: ag.edge, provider: ag.provider.clone(), skipped,
        }
    }).collect()
}

/// Each agent's family root and lead: the nearest launched agent at or above
/// it, else the root. One pass resolves the whole graph, reusing what earlier
/// walks found. Agents on or under a parent loop have no root and are absent.
fn ancestries(agents: &HashMap<String, Ag>) -> HashMap<&str, (&Ag, &Ag)> {
    // Root and nearest launched agent per resolved agent. None marks a loop,
    // and also marks an agent on the current walk until the walk resolves.
    type Line<'a> = Option<(&'a Ag, Option<&'a Ag>)>;
    let mut lines: HashMap<&str, Line> = HashMap::with_capacity(agents.len());
    let mut path: Vec<&Ag> = Vec::new();
    for start in agents.values() {
        let mut ag = start;
        let mut line = loop {
            if let Some(&known) = lines.get(ag.id.as_str()) {
                break known;
            }
            lines.insert(&ag.id, None);
            path.push(ag);
            match ag.parent.as_ref().and_then(|id| agents.get(id)) {
                Some(parent) => ag = parent,
                None => break Some((ag, None)),
            }
        };
        for ag in path.drain(..).rev() {
            line = line.map(|(root, lead)| (root, if ag.edge == "launched" { Some(ag) } else { lead }));
            lines.insert(&ag.id, line);
        }
    }
    lines.into_iter().filter_map(|(id, line)| line.map(|(root, lead)| (id, (root, lead.unwrap_or(root))))).collect()
}

/// Serializes `value`, a struct, without its closing brace so that more
/// fields can follow.
fn open_object(out: &mut Vec<u8>, value: &impl Serialize) -> serde_json::Result<()> {
    serde_json::to_writer(&mut *out, value)?;
    let brace = out.pop();
    debug_assert_eq!(brace, Some(b'}'));
    Ok(())
}

fn workspace_prs(threads: &HashMap<String, ThreadMeta>, lines: &HashMap<&str, (&Ag, &Ag)>) -> Vec<WorkspacePr> {
    let mut grouped: HashMap<_, Vec<_>> = HashMap::new();
    for thread in threads.values() {
        for pr in &thread.prs {
            grouped.entry((pr.repo.as_str(), pr.n)).or_default().push((thread, pr));
        }
    }
    let mut rows: Vec<_> = grouped.into_iter().map(|(key, links)| {
        let first = links.iter()
            .filter_map(|&(thread, pr)| Some((pr.first_linked?, thread.id.as_str(), thread)))
            .min_by_key(|&(at, id, _)| (at, id));
        let linked = first.map(|(at, _, _)| at);
        // An undated link can identify its own thread if there is only one.
        let owner = first.map(|(_, _, thread)| thread)
            .or_else(|| (links.len() == 1).then_some(links[0].0));
        (key, linked, owner, links)
    }).collect();
    rows.sort_unstable_by_key(|&(key, linked, _, _)| (Reverse(linked), key));

    rows.into_iter().map(|(_, linked, owner, links)| {
        // Prefer a dated snapshot. With no snapshot time, the thread's
        // projection time is the available freshness signal.
        let freshest = |url_only: bool| links.iter().copied()
            .filter(|(_, pr)| !url_only || pr.url.is_some())
            .max_by_key(|&(thread, pr)| (pr.snapshot_rank(), thread.updated, pr.linked, Reverse(thread.id.as_str())))
            .map(|(_, pr)| pr);
        let mut pr = freshest(false).unwrap().clone();
        pr.linked = linked.unwrap_or(0);
        if pr.url.is_none() {
            pr.url = freshest(true).and_then(|pr| pr.url.clone());
        }

        let root_id = owner.and_then(|thread| lines.get(thread.id.as_str())).map(|(root, _)| root.id.clone());
        WorkspacePr {
            pr,
            thread: owner.map(|t| t.id.clone()),
            root_id,
            thread_title: owner.map(|t| t.title.clone()),
            project: owner.and_then(|t| t.project.clone()),
            provider: owner.map(|t| t.provider.clone()),
        }
    }).collect()
}

impl Prepared {
    fn workspace(&self) -> Workspace<'_> {
        Workspace {
            now: self.now,
            attention: &self.attention,
            projects: &self.projects,
            today_by_provider: &self.today_by_provider,
            open_prs: &self.open_prs,
            open_prs_own: &self.open_prs_own,
        }
    }

    pub fn render_summary(&self) -> Result<String, LineageErr> {
        serde_json::to_string(&self.workspace()).map_err(|_| LineageErr::Db)
    }

    pub fn render_prs(&self) -> Result<String, LineageErr> {
        #[derive(Serialize)]
        struct PullRequests<'a> {
            prs: &'a [WorkspacePr],
            #[serde(flatten)]
            workspace: Workspace<'a>,
        }
        serde_json::to_string(&PullRequests { prs: &self.prs, workspace: self.workspace() }).map_err(|_| LineageErr::Db)
    }

    pub fn render_board(&self) -> Result<String, LineageErr> {
        #[derive(Serialize)]
        struct Board<'a> {
            day_start: i64,
            cards: Vec<BoardCard<'a>>,
            #[serde(flatten)]
            workspace: Workspace<'a>,
        }
        let mut pr_by_thread: HashMap<&str, BoardPullRequests> = HashMap::new();
        for row in &self.prs {
            let Some(thread) = row.thread.as_deref() else { continue };
            let count = pr_by_thread.entry(thread).or_default();
            if row.pr.is_open() { count.open.push(&row.pr); }
            if row.pr.state.as_deref().is_some_and(|state| state.eq_ignore_ascii_case("merged")) {
                count.merged += 1;
                count.merged_at = count.merged_at.max(row.pr.merged_at);
            }
        }
        let week_start = self.day_start - 6 * MS_PER_DAY;
        let lines = ancestries(&self.agents);
        let mut cards = Vec::new();
        for ag in self.agents.values() {
            let prs = pr_by_thread.get(ag.id.as_str());
            let open = prs.map_or(0, |pr| pr.open.len());
            let merged = prs.map_or(0, |pr| pr.merged);
            let done = ag.finished.max(prs.and_then(|pr| pr.merged_at));
            let reviewer = ag.rel.as_deref().is_some_and(|role| {
                role.eq_ignore_ascii_case("reviewer") || role.eq_ignore_ascii_case("review")
            });
            let status = match ag.status {
                "waiting" => "waiting",
                "failed" => "error",
                "live" if reviewer => "review",
                _ if open > 0 => "review",
                "live" => "working",
                _ if done.is_some_and(|at| at >= week_start) => "done",
                _ => continue,
            };
            let Some(&(root, lead)) = lines.get(ag.id.as_str()) else { continue };
            let project = ag.project.as_deref().unwrap_or("No project");
            let lead_title = (lead.id != ag.id && lead.title != project).then_some(lead.title.as_str())
                .or_else(|| ag.parent.as_ref().and_then(|id| self.agents.get(id))
                    .map(|parent| parent.title.as_str()).filter(|title| *title != project));
            let pr_badge = if open > 0 {
                Some(format!("{open} {} open", if open == 1 { "PR" } else { "PRs" }))
            } else if merged > 0 {
                Some(format!("{merged} {} merged", if merged == 1 { "PR" } else { "PRs" }))
            } else { None };
            cards.push(BoardCard {
                id: &ag.id,
                root_id: &root.id,
                title: &ag.title,
                project,
                provider: &ag.provider,
                lead: lead_title,
                tokens: ag.own,
                status,
                failure: ag.failure,
                activity: if status == "done" { done.unwrap_or(0) } else { ag.last_activity },
                error_at: (status == "error").then_some(ag.since),
                pr_badge,
                prs: prs.filter(|_| status == "review").map_or(&[][..], |pr| &pr.open).iter()
                    .map(|pr| BoardPr { n: pr.n, repo: &pr.repo, checks: pr.checks.as_deref(), review: pr.review.as_deref() })
                    .collect(),
            });
        }
        cards.sort_unstable_by(|a, b| b.activity.cmp(&a.activity).then(a.id.cmp(b.id)));
        serde_json::to_string(&Board { day_start: self.day_start, cards, workspace: self.workspace() })
            .map_err(|_| LineageErr::Db)
    }

    /// Resolves the default family and accepts any known node as an explicit root.
    pub fn root_id<'a>(&'a self, root: Option<&'a str>) -> Result<&'a str, LineageErr> {
        match root {
            Some(id) if self.agents.contains_key(id) => Ok(id),
            Some(_) => Err(LineageErr::NotFound),
            None => Ok(self.default_root.as_deref().unwrap_or_default()),
        }
    }

    /// Serializes a selected family with the shared family and attention lists.
    pub fn render(&self, root: Option<&str>) -> Result<String, LineageErr> {
        let root_id = self.root_id(root)?;
        let db = |_| LineageErr::Db;
        let mut tree = Vec::new();
        let mut totals = Totals { agents: 0, tokens: 0, live: 0, waiting: 0, failed: 0 };
        let mut by_provider: HashMap<(&str, Option<&str>), (i64, usize)> = HashMap::new();
        if let Some(top) = self.agents.get(root_id) {
            // The response still carries an empty tree when the graph has no roots.
            let counted = !root_id.is_empty();
            self.write_tree(top, &mut tree, |ag| {
                if counted {
                    totals.agents += 1;
                    totals.live += usize::from(ag.status == "live");
                    totals.waiting += usize::from(ag.status == "waiting");
                    totals.failed += usize::from(ag.status == "failed");
                    let entry = by_provider.entry((&ag.provider, ag.instance.as_deref())).or_default();
                    entry.0 += ag.own;
                    entry.1 += 1;
                }
            }).map_err(db)?;
            totals.tokens = self.sub_of.get(root_id).copied().unwrap_or(top.own);
        } else {
            open_object(&mut tree, &EMPTY_NODE).map_err(db)?;
            tree.extend_from_slice(b",\"kids\":[]}");
        }
        let mut providers: Vec<ProviderOut> = by_provider.into_iter()
            .map(|((provider, instance), (tokens, agents))| ProviderOut {
                provider: provider.to_string(),
                instance: instance.map(str::to_string),
                tokens,
                agents,
            })
            .collect();
        providers.sort_by(|a, b| b.tokens.cmp(&a.tokens).then(a.provider.cmp(&b.provider)).then(a.instance.cmp(&b.instance)));

        let head = FamilyHead { day_start: self.day_start, day_end: self.day_end, roots: &self.roots, root_id, totals, providers };
        let mut out = Vec::with_capacity(tree.len() + 4096);
        open_object(&mut out, &head).map_err(db)?;
        out.extend_from_slice(b",\"tree\":");
        out.append(&mut tree);
        // The workspace fields close the same object: its opening brace
        // becomes the separator after the tree.
        let workspace = out.len();
        serde_json::to_writer(&mut out, &self.workspace()).map_err(db)?;
        out[workspace] = b',';
        String::from_utf8(out).map_err(|_| LineageErr::Db)
    }

    /// Writes `top`'s family as nested JSON, kids in their sorted order, and
    /// calls `each` for every agent written. Each agent is written once, which
    /// also ends a walk around a parent loop.
    fn write_tree<'a>(&'a self, top: &'a Ag, out: &mut Vec<u8>, mut each: impl FnMut(&'a Ag)) -> serde_json::Result<()> {
        let kids_of = |ag: &Ag| self.kids.get(&ag.id).map_or(&[][..], Vec::as_slice);
        let mut written = HashSet::from([top.id.as_str()]);
        self.open_node(top, out)?;
        each(top);
        // Per open agent: its kids, the next kid to try and whether one was written.
        let mut open = vec![(kids_of(top), 0, false)];
        while let Some(&mut (kids, ref mut next, ref mut wrote)) = open.last_mut() {
            let Some(id) = kids.get(*next) else {
                out.extend_from_slice(b"]}");
                open.pop();
                continue;
            };
            *next += 1;
            let Some(ag) = self.agents.get(id) else { continue };
            if !written.insert(id.as_str()) {
                continue;
            }
            if std::mem::replace(wrote, true) {
                out.push(b',');
            }
            self.open_node(ag, out)?;
            each(ag);
            open.push((kids_of(ag), 0, false));
        }
        Ok(())
    }

    /// Writes one agent's fields and opens its kids list.
    fn open_node(&self, ag: &Ag, out: &mut Vec<u8>) -> serde_json::Result<()> {
        open_object(out, &NodeHead {
            id: &ag.id,
            thread: ag.thread.as_deref(),
            title: &ag.title,
            provider: &ag.provider,
            instance: ag.instance.as_deref(),
            model: ag.model.as_deref(),
            effort: ag.effort.as_deref(),
            project: ag.project.as_deref(),
            branch: ag.branch.as_deref(),
            edge: ag.edge,
            rel: ag.rel.as_deref(),
            own: ag.own,
            subtree: self.sub_of.get(&ag.id).copied().unwrap_or(ag.own),
            turns: ag.turns,
            unavailable: ag.unavailable,
            status: ag.status,
            doing: &ag.doing,
            failure: ag.failure,
            waiting_kind: ag.waiting_kind.as_deref(),
            last_activity: ag.last_activity,
            started: ag.started,
            finished: ag.finished,
            segs: &ag.segs,
            prs: &ag.prs,
        })?;
        out.extend_from_slice(b",\"kids\":[");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timeutil::parse_ts_ms;
    use rusqlite::Connection;

    fn fixture(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("sb-lineage-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("statev2.sqlite");
        let c = Connection::open(&p).unwrap();
        c.execute_batch(
            "CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, event_type TEXT, stream_id TEXT, occurred_at TEXT, payload_json TEXT);
             CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, archived_at, deleted_at, payload_json, default_provider, provider_instance_id);
             CREATE TABLE projection_projects (project_id, title);
             CREATE TABLE orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json);
             CREATE TABLE orchestration_v2_projection_run_attempts (thread_id, payload_json);
             CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json);
             CREATE TABLE orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json);
             CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at, completed_at, payload_json);
             CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id, kind, status, created_at);
             INSERT INTO projection_projects VALUES ('p1','demo');
             INSERT INTO orchestration_v2_projection_threads VALUES
               ('root','p1','Root','2026-11-17T08:00:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                '{\"modelSelection\":{\"model\":\"claude-opus-5-5\"},\"lineage\":{\"parentThreadId\":null,\"relationshipToParent\":null,\"rootThreadId\":\"root\"}}','claudeAgent','claudeAgent'),
               ('kid','p1','Kid','2026-11-17T08:30:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                '{\"modelSelection\":{\"model\":\"gpt-6.2-sol\"},\"lineage\":{\"parentThreadId\":\"root\",\"relationshipToParent\":\"subagent\",\"rootThreadId\":\"root\"}}','codex','codex'),
               ('leaf','p1','Leaf','2026-11-17T08:40:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                '{\"modelSelection\":{\"model\":\"opencode/hy4-flash-free\"},\"lineage\":{\"parentThreadId\":\"kid\",\"relationshipToParent\":\"subagent\",\"rootThreadId\":\"root\"}}','opencode','opencode'),
               ('solo','p1','Solo','2026-11-17T08:00:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                '{\"modelSelection\":{\"model\":\"gemini-4-hydrogen\"},\"lineage\":{\"parentThreadId\":null,\"relationshipToParent\":null,\"rootThreadId\":\"solo\"}}','antigravity','antigravity');
             INSERT INTO orchestration_v2_projection_provider_turns VALUES
               ('t1','root',NULL,NULL,NULL,1,'completed','2026-11-17T08:10:00.000Z','2026-11-17T08:20:00.000Z','{\"turnTokenUsage\":{\"inputTokens\":100,\"outputTokens\":10,\"otherUsage\":{\"inputTokens\":5,\"outputTokens\":1},\"usageStatus\":\"complete\"}}'),
               ('t2','kid',NULL,NULL,NULL,1,'completed','2026-11-17T08:35:00.000Z','2026-11-17T08:45:00.000Z','{\"turnTokenUsage\":{\"inputTokens\":50,\"outputTokens\":10,\"usageStatus\":\"complete\"}}'),
               ('t3','leaf',NULL,NULL,NULL,1,'completed','2026-11-17T08:50:00.000Z','2026-11-17T08:55:00.000Z','{\"turnTokenUsage\":{\"usageStatus\":\"unavailable\"}}'),
               ('t4','leaf',NULL,NULL,NULL,2,'completed','2026-11-17T08:56:00.000Z','2026-11-17T08:59:00.000Z','{\"turnTokenUsage\":{\"inputTokens\":5,\"outputTokens\":0,\"usageStatus\":\"partial\"}}');
             INSERT INTO orchestration_v2_projection_runs VALUES
               ('rk','kid',1,'completed','2026-11-17T08:30:00.000Z','2026-11-17T08:40:00.000Z','{\"startedAt\":\"2026-11-17T08:31:00.000Z\"}'),
               ('rl','leaf',1,'running','2026-11-17T08:40:00.000Z',NULL,'{\"startedAt\":\"2026-11-17T08:41:00.000Z\"}');",
        )
        .unwrap();
        p
    }

    fn build_at(p: &std::path::Path, root: Option<&str>) -> serde_json::Value {
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let shared = Mutex::new(Shared::new(0));
        let body = build(&shared, p, root, now).unwrap();
        serde_json::from_str(&body).unwrap()
    }

    fn launch_snapshot(p: &Path, child: &str, launcher: &str) -> Mutex<Shared> {
        let mut t3 = T3::open(p).unwrap();
        t3.launch.insert(child.to_string(), launcher.to_string());
        t3.load_threads(None).unwrap();
        let mut shared = Shared::new(0);
        shared.t3 = Some(crate::payload::T3Part {
            threads: Arc::new(t3.threads),
            ..Default::default()
        });
        Mutex::new(shared)
    }

    #[test]
    fn rolls_up_the_default_largest_root() {
        let v = build_at(&fixture("rollup"), None);
        assert_eq!(v["root_id"], "root");
        assert_eq!(v["totals"]["agents"], 3);
        // root 116 (incl. otherUsage) + kid 60 + leaf 5.
        assert_eq!(v["totals"]["tokens"], 181);
        assert_eq!(v["tree"]["own"], 116);
        assert_eq!(v["tree"]["subtree"], 181);
        let kid = &v["tree"]["kids"][0];
        assert_eq!(kid["id"], "kid");
        assert_eq!(kid["subtree"], 65);
        let leaf = &kid["kids"][0];
        assert_eq!(leaf["id"], "leaf");
        assert_eq!(leaf["own"], 5);
        assert_eq!(leaf["turns"], 1);
        assert_eq!(leaf["unavailable"], 1);
        assert_eq!(leaf["status"], "live");
        assert_eq!(leaf["segs"].as_array().unwrap().len(), 1);
        assert_eq!(leaf["segs"][0]["k"], "live");
        assert_eq!(v["roots"].as_array().unwrap().len(), 2);
        assert_eq!(v["roots"][0]["id"], "root");
        let codex = v["providers"].as_array().unwrap().iter().find(|p| p["provider"] == "codex").unwrap();
        assert_eq!(codex["tokens"], 60);
        assert_eq!(codex["agents"], 1);
    }

    #[test]
    fn workspace_pr_metadata_keeps_earliest_link_and_freshest_state() {
        let p = fixture("workspace-prs");
        let disk = Connection::open(&p).unwrap();
        for (id, payload) in [
            ("kid", r#"{"lineage":{"parentThreadId":"root"},"pullRequests":[
                {"number":7,"repository":"o/r","linkedAt":"2026-11-17T08:35:00Z",
                 "url":"https://forge.example/o/r/pull/7","snapshot":{"state":"open","updatedAt":"2026-11-17T08:50:00Z"}},
                {"number":7,"repository":"o/r","linkedAt":"2026-11-17T11:00:00Z"},
                {"number":8,"repository":"o/r","snapshot":{"state":"open"}},
                {"number":9,"repository":"o/r","linkedAt":"2026-11-17T08:35:00Z"}
            ]}"#),
            ("solo", r#"{"pullRequests":[
                {"number":7,"repository":"o/r","linkedAt":"2026-11-17T08:45:00Z",
                 "snapshot":{"state":"merged","title":"Recorded title","isDraft":false,"checksState":"success",
                 "reviewDecision":"approved","updatedAt":"2026-11-17T10:30:00Z","description":"private text"}},
                {"number":8,"repository":"o/r","snapshot":{"state":"closed"}},
                {"number":9,"repository":"o/r","linkedAt":"2026-11-17T08:35:00Z"},
                {"number":10,"repository":"o/r","snapshot":{"isDraft":true}}
            ]}"#),
        ] {
            disk.execute("UPDATE orchestration_v2_projection_threads SET payload_json=?1 WHERE thread_id=?2", [payload, id]).unwrap();
        }
        disk.execute("UPDATE orchestration_v2_projection_threads SET updated_at='2026-11-17T11:30:00Z' WHERE thread_id='kid'", []).unwrap();
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let mut history = History::default();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let prepared = load(&t3, 0, now, &mut history).unwrap().prepare(&t3.threads);
        let cache = crate::lineage_cache::LineageCache::new(prepared);
        let summary = cache.summary().unwrap();
        let family = cache.render(Some("root")).unwrap();
        let pull_requests = cache.prs().unwrap();
        assert!(!pull_requests.contains("private text") && !family.contains("private text"));
        let summary: serde_json::Value = serde_json::from_str(&summary).unwrap();
        let family: serde_json::Value = serde_json::from_str(&family).unwrap();
        let pull_requests: serde_json::Value = serde_json::from_str(&pull_requests).unwrap();
        assert!(summary.get("prs").is_none() && family.get("prs").is_none());
        let rows = pull_requests["prs"].as_array().unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0], serde_json::json!({
            "n": 7, "repo": "o/r", "linked": parse_ts_ms("2026-11-17T08:35:00Z").unwrap(),
            "state": "merged", "title": "Recorded title", "draft": false, "checks": "success", "review": "approved",
            "url": "https://forge.example/o/r/pull/7", "thread": "kid", "root_id": "root",
            "thread_title": "Kid", "project": "demo", "provider": "codex"
        }));
        let kid_prs = family["tree"]["kids"][0]["prs"].as_array().unwrap();
        assert_eq!(kid_prs.len(), 3);
        assert_eq!(kid_prs[0]["linked"], parse_ts_ms("2026-11-17T11:00:00Z").unwrap());
        // The kid's own snapshot still says open. Its details show the fresher one.
        assert_eq!(kid_prs[0]["state"], "merged");
        assert_eq!(kid_prs[0]["checks"], "success");
        assert_eq!(kid_prs[0]["review"], "approved");
        assert!(kid_prs[0].get("thread").is_none());
        assert_eq!(rows[1]["n"], 9);
        assert_eq!(rows[1]["thread"], "kid");
        assert_eq!(rows[2]["n"], 8);
        assert_eq!(rows[2]["state"], "open");
        for field in ["thread", "root_id", "thread_title", "project", "provider"] {
            assert!(rows[2][field].is_null());
        }
        assert_eq!(rows[3]["n"], 10);
        assert_eq!(rows[3]["thread"], "solo");
        assert_eq!(rows[3]["draft"], true);
    }

    #[test]
    fn all_pull_requests_are_available_on_demand() {
        let p = fixture("workspace-pr-cap");
        let disk = Connection::open(&p).unwrap();
        let prs: Vec<_> = (1..=45).map(|n| serde_json::json!({
            "number": n, "repository": "o/r", "linkedAt": format!("2026-11-17T08:{n:02}:00Z")
        })).collect();
        disk.execute(
            "UPDATE orchestration_v2_projection_threads SET payload_json=?1 WHERE thread_id='root'",
            [serde_json::json!({"pullRequests": prs}).to_string()],
        ).unwrap();
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let prepared = load(&t3, 0, now, &mut History::default()).unwrap().prepare(&t3.threads);
        let pull_requests: serde_json::Value = serde_json::from_str(&prepared.render_prs().unwrap()).unwrap();
        let rows = pull_requests["prs"].as_array().unwrap();
        assert_eq!(rows.len(), 45);
        assert_eq!(rows.first().unwrap()["n"], 45);
        assert_eq!(rows.last().unwrap()["n"], 1);
        let family: serde_json::Value = serde_json::from_str(&prepared.render(Some("root")).unwrap()).unwrap();
        assert_eq!(family["tree"]["prs"].as_array().unwrap().len(), 45);
    }

    #[test]
    fn board_uses_recorded_work_and_pull_request_states() {
        let p = fixture("board");
        let disk = Connection::open(&p).unwrap();
        disk.execute_batch(
            r#"UPDATE orchestration_v2_projection_threads
               SET payload_json = json_set(payload_json, '$.lineage.relationshipToParent', 'reviewer')
               WHERE thread_id = 'leaf';
             UPDATE orchestration_v2_projection_threads
               SET payload_json = json_set(payload_json, '$.pullRequests',
                   json('[{"number":7,"repository":"o/r","linkedAt":"2026-11-17T09:00:00Z","snapshot":{"state":"open"}}]'))
               WHERE thread_id = 'root';
             UPDATE orchestration_v2_projection_threads
               SET payload_json = json_set(payload_json, '$.pullRequests',
                   json('[{"number":8,"repository":"o/r","linkedAt":"2026-11-15T09:00:00Z","snapshot":{"state":"merged","mergedAt":"2026-11-16T09:00:00Z"}}]'))
               WHERE thread_id = 'solo';"#,
        ).unwrap();
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let prepared = load(&t3, 0, now, &mut History::default()).unwrap().prepare(&t3.threads);
        let board: serde_json::Value = serde_json::from_str(&prepared.render_board().unwrap()).unwrap();
        let cards = board["cards"].as_array().unwrap();
        let card = |id: &str| cards.iter().find(|card| card["id"] == id).unwrap();
        assert_eq!(card("root")["status"], "review");
        assert_eq!(card("leaf")["status"], "review");
        assert_eq!(card("leaf")["root_id"], "root");
        assert_eq!(card("kid")["status"], "done");
        assert_eq!(card("solo")["status"], "done");
        assert_eq!(card("solo")["activity"], parse_ts_ms("2026-11-16T09:00:00Z").unwrap());
        assert_eq!(card("root")["prs"], serde_json::json!([{"n": 7, "repo": "o/r", "checks": null, "review": null}]));
        assert!(card("leaf").get("prs").is_none() && card("solo").get("prs").is_none());
    }

    #[test]
    fn pull_requests_carry_recorded_check_and_review_states() {
        let p = fixture("pr-states");
        let disk = Connection::open(&p).unwrap();
        for (id, prs) in [
            ("root", r#"[
                {"number":1,"repository":"o/r","linkedAt":"2026-11-17T09:01:00Z","snapshot":{"state":"open","checksState":"failing","reviewDecision":"changes_requested"}},
                {"number":2,"repository":"o/r","linkedAt":"2026-11-17T09:02:00Z","snapshot":{"state":"open","checksState":"pending","reviewDecision":null}},
                {"number":3,"repository":"o/r","linkedAt":"2026-11-17T09:03:00Z","snapshot":{"state":"open","checksState":" ","reviewDecision":""}},
                {"number":4,"repository":"o/r","linkedAt":"2026-11-17T09:04:00Z","snapshot":{"state":"merged","checksState":"passing","reviewDecision":"approved"}},
                {"number":5,"repository":"o/r","linkedAt":"2026-11-17T09:05:00Z","snapshot":{"state":"open","checksState":{"log":"private text"},"reviewDecision":7}}
            ]"#),
            ("solo", r#"[{"number":6,"repository":"o/r","linkedAt":"2026-11-17T09:06:00Z","snapshot":{"state":"merged","checksState":"passing","reviewDecision":"approved","mergedAt":"2026-11-17T09:30:00Z"}}]"#),
        ] {
            disk.execute(
                "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json, '$.pullRequests', json(?1)) WHERE thread_id=?2",
                [prs, id],
            ).unwrap();
        }
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let prepared = load(&t3, 0, now, &mut History::default()).unwrap().prepare(&t3.threads);
        let json = |body: String| -> serde_json::Value {
            assert!(!body.contains("private text"));
            serde_json::from_str(&body).unwrap()
        };
        let states = |rows: &serde_json::Value| -> Vec<serde_json::Value> {
            rows.as_array().unwrap().iter().map(|pr| serde_json::json!([pr["n"], pr["checks"], pr["review"]])).collect()
        };
        // Newest link first. A blank state, or one that is not text, reads as not
        // recorded and the pull request itself stays.
        let recorded = [
            serde_json::json!([5, null, null]), serde_json::json!([4, "passing", "approved"]), serde_json::json!([3, null, null]),
            serde_json::json!([2, "pending", null]), serde_json::json!([1, "failing", "changes_requested"]),
        ];
        let rows = json(prepared.render_prs().unwrap());
        assert_eq!(states(&rows["prs"])[0], serde_json::json!([6, "passing", "approved"]));
        assert_eq!(states(&rows["prs"])[1..], recorded);
        assert_eq!(states(&json(prepared.render(Some("root")).unwrap())["tree"]["prs"]), recorded);
        // A card in review lists its open pull requests, so the page can say which
        // one a state belongs to even when the others have none.
        let board = json(prepared.render_board().unwrap());
        let card = |id: &str| board["cards"].as_array().unwrap().iter().find(|card| card["id"] == id).unwrap();
        assert_eq!(card("root")["status"], "review");
        assert_eq!(card("root")["pr_badge"], "4 PRs open");
        assert_eq!(card("root")["prs"], serde_json::json!([
            {"n": 5, "repo": "o/r", "checks": null, "review": null}, {"n": 3, "repo": "o/r", "checks": null, "review": null},
            {"n": 2, "repo": "o/r", "checks": "pending", "review": null}, {"n": 1, "repo": "o/r", "checks": "failing", "review": "changes_requested"}
        ]));
        assert_eq!(card("solo")["status"], "done");
        assert!(card("solo").get("prs").is_none());
    }

    #[test]
    fn board_uses_the_parent_when_the_root_title_repeats_the_project() {
        let p = fixture("board-parent");
        let disk = Connection::open(&p).unwrap();
        disk.execute("UPDATE orchestration_v2_projection_threads SET title = 'demo' WHERE thread_id = 'root'", []).unwrap();
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let prepared = load(&t3, 0, now, &mut History::default()).unwrap().prepare(&t3.threads);
        let board: serde_json::Value = serde_json::from_str(&prepared.render_board().unwrap()).unwrap();
        let cards = board["cards"].as_array().unwrap();
        let card = |id: &str| cards.iter().find(|card| card["id"] == id).unwrap();
        assert_eq!(card("leaf")["project"], "demo");
        assert_eq!(card("leaf")["lead"], t3.threads["kid"].title);
        assert!(card("kid")["lead"].is_null());
    }

    #[test]
    fn control_room_summary_covers_projects_paths_and_today_across_families() {
        let p = fixture("control-room");
        let c = Connection::open(&p).unwrap();
        c.execute_batch(
            "INSERT INTO projection_projects VALUES ('p2','Empty project');
             INSERT INTO projection_projects VALUES ('p3','Other crew');
             UPDATE orchestration_v2_projection_threads SET project_id = 'p3' WHERE thread_id = 'solo';
             INSERT INTO orchestration_v2_projection_provider_turns VALUES
               ('yesterday','root',NULL,NULL,NULL,0,'completed','2026-11-16T23:50:00Z','2026-11-16T23:59:59Z','{\"turnTokenUsage\":{\"inputTokens\":20}}'),
               ('midnight','solo',NULL,NULL,NULL,1,'completed','2026-11-16T23:59:59Z','2026-11-17T00:00:00Z','{\"turnTokenUsage\":{\"inputTokens\":30}}');",
        ).unwrap();
        let v = build_at(&p, Some("solo"));
        assert_eq!(v["totals"]["tokens"], 30);
        assert_eq!(v["today_by_provider"], serde_json::json!({"claudeAgent":116,"codex":60,"opencode":5,"antigravity":30}));
        assert_eq!(v["projects"]["Empty project"]["last_activity"], 0);
        assert_eq!(v["projects"]["demo"]["working"], 1);
        assert_eq!(v["projects"]["Other crew"]["working"], 0);
        let active = &v["attention"][0];
        assert_eq!(active["project"], "demo");
        assert_eq!(active["path"][0]["id"], "root");
        assert_eq!(active["path"][1]["id"], "kid");
    }

    #[test]
    fn updates_only_the_threads_changed_after_preparing_lineage() {
        let p = fixture("incremental");
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let mut history = History::default();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let first = load(&t3, 0, now, &mut history).unwrap().prepare(&t3.threads);
        let disk = Connection::open(&p).unwrap();
        disk.execute_batch(
            "UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{\"turnTokenUsage\":{\"inputTokens\":200}}' WHERE provider_turn_id = 't4';
             UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{\"turnTokenUsage\":{\"inputTokens\":900}}' WHERE provider_turn_id = 't1';
             UPDATE orchestration_v2_projection_runs SET status = 'failed', completed_at = '2026-11-17T09:01:00Z' WHERE run_id = 'rl';
             INSERT INTO orchestration_v2_projection_turn_items VALUES
                 ('err','leaf','rl',1,'error','failed','2026-11-17T09:01:00Z','{\"failure\":{\"class\":\"usage_limit\",\"message\":\"private text\"}}');
             INSERT INTO orchestration_events VALUES
                 (1,'provider-turn.updated','leaf','2026-11-17T09:01:00Z','{}'),
                 (2,'run.updated','leaf','2026-11-17T09:01:00Z','{}');",
        ).unwrap();
        for event in t3.events_since(0, 100).unwrap() { history.note(&event); }
        let updated = load(&t3, 0, now, &mut history).unwrap().prepare(&t3.threads);
        let render = |cached: &Prepared, id: &str| -> serde_json::Value {
            let json = cached.render(Some(id)).unwrap();
            assert!(!json.contains("private text"));
            serde_json::from_str(&json).unwrap()
        };
        assert_eq!(render(&first, "leaf")["tree"]["own"], 5);
        let leaf = render(&updated, "leaf");
        assert_eq!(leaf["tree"]["own"], 200);
        assert_eq!(leaf["tree"]["status"], "failed");
        assert_eq!(leaf["tree"]["failure"], "usage_limit");
        let board = updated.render_board().unwrap();
        assert!(!board.contains("private text"));
        let board: serde_json::Value = serde_json::from_str(&board).unwrap();
        let card = board["cards"].as_array().unwrap().iter().find(|card| card["id"] == "leaf").unwrap();
        assert_eq!(card["status"], "error");
        assert_eq!(card["failure"], "usage_limit");
        assert_eq!(card["error_at"], parse_ts_ms("2026-11-17T09:01:00Z").unwrap());
        let summary: serde_json::Value = serde_json::from_str(&updated.render_summary().unwrap()).unwrap();
        for key in ["now", "attention", "projects", "today_by_provider"] {
            assert_eq!(summary[key], leaf[key]);
        }
        assert!(summary.get("tree").is_none());
        assert_eq!(render(&updated, "root")["tree"]["own"], 116);
        let day_after = load(&t3, 0, now + MS_PER_DAY, &mut history).unwrap().prepare(&t3.threads);
        assert_eq!(render(&day_after, "root")["tree"]["own"], 900);
        assert_eq!(render(&day_after, "root")["today_by_provider"], serde_json::json!({}));
    }

    #[test]
    fn projection_history_reconciles_in_batches_and_keeps_the_published_revision() {
        let p = fixture("projection-batches");
        let disk = Connection::open(&p).unwrap();
        disk.execute_batch(
            "CREATE INDEX threads_by_id ON orchestration_v2_projection_threads (thread_id);
             CREATE INDEX turns_by_thread ON orchestration_v2_projection_provider_turns (thread_id);
             CREATE INDEX runs_by_thread ON orchestration_v2_projection_runs (thread_id, ordinal);
             CREATE INDEX items_by_thread ON orchestration_v2_projection_turn_items (thread_id);
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<128)
               INSERT INTO orchestration_v2_projection_threads
               SELECT 'extra-'||i,'p1','Extra '||i,created_at,updated_at,NULL,NULL,'{}',default_provider,provider_instance_id
               FROM orchestration_v2_projection_threads, n WHERE thread_id='root';
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<512)
               INSERT INTO orchestration_v2_projection_provider_turns
               SELECT thread_id||'-'||i, thread_id, NULL, NULL, NULL, i, 'completed', created_at, NULL,
                      json_object('turnTokenUsage', json_object('inputTokens', 2), 'padding', hex(zeroblob(128)))
               FROM orchestration_v2_projection_threads, n WHERE thread_id GLOB 'extra-*';",
        ).unwrap();
        let mut t3 = T3::open(&p).unwrap();
        t3.launch.insert("solo".to_owned(), "root".to_owned());
        t3.launch_checked.insert("solo".to_owned());
        t3.load_threads(None).unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let start = day_start_ms(day_of(now, 0), 0);
        let mut history = History::default();
        let hub = crate::hub::Hub::new();
        let initial = load(&t3, 0, now, &mut history).unwrap().prepare(&t3.threads);
        hub.set_lineage(Some(crate::lineage_cache::LineageCache::new(initial)));
        let old = hub.lineage(Duration::ZERO).unwrap();
        let version = t3.data_version().unwrap();

        disk.execute_batch(
            r#"UPDATE orchestration_v2_projection_threads SET title='Renamed' WHERE thread_id='root';
             UPDATE projection_projects SET title='Renamed project' WHERE project_id='p1';
             UPDATE orchestration_v2_projection_provider_turns
               SET started_at='2026-10-17T08:10:00.000Z', completed_at=NULL,
                   payload_json='{"turnTokenUsage":{"inputTokens":900}}' WHERE provider_turn_id='t1';
             DELETE FROM orchestration_v2_projection_provider_turns WHERE thread_id='kid' OR provider_turn_id='t3';
             UPDATE orchestration_v2_projection_runs
               SET status='failed', completed_at='2026-11-17T09:01:00.000Z' WHERE run_id='rl';
             DELETE FROM orchestration_v2_projection_runs WHERE run_id='rk';
             INSERT INTO orchestration_v2_projection_turn_items VALUES
               ('err','leaf','rl',1,'error','failed','2026-11-17T09:01:00.000Z','{"failure":{"class":"usage_limit"}}'),
               ('wait','kid',NULL,1,'approval_request','completed','2026-11-17T09:05:00.000Z','{"startedAt":"2026-11-17T09:02:00.000Z"}');"#,
        ).unwrap();
        assert_eq!(t3.max_seq().unwrap(), 0);
        assert_ne!(t3.data_version().unwrap(), version);
        t3.load_threads(None).unwrap();
        history.request_reconcile();
        assert!(!hub.lineage_due(true));
        assert!(Arc::ptr_eq(&old, &hub.lineage(Duration::ZERO).unwrap()));
        assert!(hub.lineage_due(false));

        let mut polls = 0;
        let mut longest = Duration::ZERO;
        loop {
            let remaining = if polls == 0 { t3.threads.len() } else { history.projection_threads.len() };
            t3.begin().unwrap();
            let started = Instant::now();
            let ready = history.reconcile_step(&t3, start, now).unwrap();
            t3.end();
            longest = longest.max(started.elapsed());
            polls += 1;
            assert!(remaining - history.projection_threads.len() <= RECONCILE_THREADS_PER_POLL);
            assert!(Arc::ptr_eq(&old, &hub.lineage(Duration::ZERO).unwrap()));
            if ready { break; }
        }
        assert!(polls >= t3.threads.len().div_ceil(RECONCILE_THREADS_PER_POLL));
        assert!(!history.reconciliation_pending());

        let updated = load(&t3, 0, now, &mut history).unwrap().prepare(&t3.threads);
        hub.set_lineage(Some(crate::lineage_cache::LineageCache::new(updated)));
        let current = hub.lineage(Duration::ZERO).unwrap();
        let started = Instant::now();
        let cold = load(&t3, 0, now, &mut History::default()).unwrap().prepare(&t3.threads);
        eprintln!("Synthetic projection history: {polls} batches, longest {longest:?}, cold history and preparation {:?}", started.elapsed());
        for id in ["root", "kid", "leaf", "solo"] {
            let current: serde_json::Value = serde_json::from_str(&current.render(Some(id)).unwrap()).unwrap();
            let cold: serde_json::Value = serde_json::from_str(&cold.render(Some(id)).unwrap()).unwrap();
            assert_eq!(current, cold);
        }
        let root: serde_json::Value = serde_json::from_str(&current.render(Some("root")).unwrap()).unwrap();
        assert_eq!(root["tree"]["title"], "Renamed");
        assert_eq!(root["tree"]["project"], "Renamed project");
        assert_eq!(root["tree"]["own"], 900);
        let solo = root["tree"]["kids"].as_array().unwrap().iter().find(|kid| kid["id"] == "solo").unwrap();
        assert_eq!(solo["edge"], "launched");
        assert!(t3.launch_checked.contains("solo"));
    }

    #[test]
    fn projection_reconciliation_rechecks_events_and_queues_new_requests() {
        let p = fixture("projection-overlap");
        let disk = Connection::open(&p).unwrap();
        for i in 0..RECONCILE_THREADS_PER_POLL {
            disk.execute(
                "INSERT INTO orchestration_v2_projection_threads
                 SELECT ?1,project_id,title,created_at,updated_at,NULL,NULL,'{}',default_provider,provider_instance_id
                 FROM orchestration_v2_projection_threads WHERE thread_id='root'",
                [format!("extra-{i}")],
            ).unwrap();
        }
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let mut history = History::default();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let start = day_start_ms(day_of(now, 0), 0);
        load(&t3, 0, now, &mut history).unwrap();
        history.request_reconcile();
        assert!(!history.reconcile_step(&t3, start, now).unwrap());
        let visited = t3.threads.keys().find(|id| !history.projection_threads.contains(id)).unwrap().clone();

        disk.execute(
            r#"INSERT INTO orchestration_v2_projection_provider_turns VALUES
                ('new',?1,NULL,NULL,NULL,8,'completed','2026-11-17T09:30:00.000Z',NULL,'{"turnTokenUsage":{"inputTokens":30}}')"#,
            [&visited],
        ).unwrap();
        disk.execute("INSERT INTO orchestration_events VALUES (1,'provider-turn.created',?1,'2026-11-17T09:30:00.000Z','{}')", [&visited]).unwrap();
        for event in t3.events_since(0, 100).unwrap() { history.note(&event); }
        let old = history.records.tokens.get(&visited).map_or(0, |tokens| tokens.total);

        disk.execute(
            "INSERT INTO orchestration_v2_projection_runs VALUES
              ('new',?1,12,'completed','2026-11-17T09:30:00.000Z','2026-11-17T09:31:00.000Z','{}')",
            [&visited],
        ).unwrap();
        history.request_reconcile();
        while !history.reconcile_step(&t3, start, now).unwrap() {}
        assert!(history.reconciliation_pending());
        load(&t3, 0, now, &mut history).unwrap();
        assert_eq!(history.records.tokens[&visited].total, old + 30);
        assert_ne!(history.records.outcomes.get(&visited).map(|run| run.ordinal), Some(12));

        while !history.reconcile_step(&t3, start, now).unwrap() {}
        assert_eq!(history.records.outcomes[&visited].ordinal, 12);
        assert!(!history.reconciliation_pending());
    }

    #[test]
    fn picks_a_named_root_and_rejects_unknown() {
        let p = fixture("named");
        let v = build_at(&p, Some("solo"));
        assert_eq!(v["root_id"], "solo");
        assert_eq!(v["totals"]["agents"], 1);
        assert_eq!(v["tree"]["own"], 0);
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let shared = Mutex::new(Shared::new(0));
        assert!(matches!(build(&shared, &p, Some("nope"), now), Err(LineageErr::NotFound)));
    }

    #[test]
    fn cached_roots_share_graph_and_attention_after_the_database_changes() {
        let p = fixture("cached");
        let mut t3 = T3::open(&p).unwrap();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        t3.begin().unwrap();
        t3.load_threads(None).unwrap();
        let mut history = History::default();
        let inputs = load(&t3, 0, now, &mut history).unwrap();
        t3.end();
        let cache = crate::lineage_cache::LineageCache::new(inputs.prepare(&t3.threads));
        drop(t3);
        std::fs::remove_file(&p).unwrap();

        let default = cache.render(None).unwrap();
        assert!(Arc::ptr_eq(&default, &cache.render(Some("root")).unwrap()));
        let family: serde_json::Value = serde_json::from_str(&default).unwrap();
        let child: serde_json::Value = serde_json::from_str(&cache.render(Some("kid")).unwrap()).unwrap();
        assert_eq!(child["root_id"], "kid");
        assert_eq!(child["totals"]["agents"], 2);
        assert_eq!(child["roots"], family["roots"]);
        assert_eq!(child["attention"], family["attention"]);
        let summary = cache.summary().unwrap();
        assert!(Arc::ptr_eq(&summary, &cache.summary().unwrap()));
        let workspace: serde_json::Value = serde_json::from_str(&summary).unwrap();
        assert_eq!(workspace["attention"], family["attention"]);
        assert!(workspace.get("tree").is_none());
        assert!(matches!(cache.render(Some("unknown")), Err(LineageErr::NotFound)));
    }

    #[test]
    fn last_activity_uses_recent_runs_and_thread_updates() {
        let p = fixture("activity");
        Connection::open(&p).unwrap().execute(
            "UPDATE orchestration_v2_projection_threads SET updated_at = '2026-11-17T08:30:00Z'
             WHERE thread_id = 'kid'",
            [],
        ).unwrap();
        let v = build_at(&p, Some("root"));
        assert_eq!(v["tree"]["last_activity"], parse_ts_ms("2026-11-17T09:00:00Z").unwrap());
        assert_eq!(v["tree"]["kids"][0]["last_activity"], parse_ts_ms("2026-11-17T08:40:00Z").unwrap());
    }

    #[test]
    fn attention_reports_waits_errors_and_work_across_families() {
        let p = fixture("attention");
        Connection::open(&p).unwrap().execute_batch(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES
               ('solo','approval','pending','2026-11-15T08:00:00Z');
             INSERT INTO orchestration_v2_projection_runs VALUES
               ('rs','solo',1,'running','2026-11-17T09:30:00Z',NULL,'{}'),
               ('rr','root',1,'failed','2026-11-17T08:00:00Z','2026-11-17T08:45:00Z','{}');",
        ).unwrap();
        let v = build_at(&p, Some("solo"));
        assert_eq!(v["totals"]["agents"], 1);
        assert_eq!(v["totals"]["waiting"], 1);
        let attention = v["attention"].as_array().unwrap();
        assert_eq!(attention.len(), 3);
        assert_eq!(attention[0]["id"], "solo");
        assert_eq!(attention[0]["root_id"], "solo");
        assert_eq!(attention[0]["status"], "waiting");
        assert_eq!(attention[0]["waiting_kind"], "approval");
        assert_eq!(attention[0]["since"], parse_ts_ms("2026-11-15T08:00:00Z").unwrap());
        assert_eq!(attention[1]["status"], "failed");
        assert_eq!(attention[1]["since"], parse_ts_ms("2026-11-17T08:45:00Z").unwrap());
        assert_eq!(attention[2]["id"], "leaf");
        assert_eq!(attention[2]["root_id"], "root");
        assert_eq!(attention[2]["status"], "live");
    }

    #[test]
    fn old_errors_stay_in_history_and_success_clears_the_error() {
        let p = fixture("aged-error");
        let disk = Connection::open(&p).unwrap();
        disk.execute_batch(
            "INSERT INTO orchestration_v2_projection_runs VALUES
               ('error-root','root',1,'failed','2026-11-16T23:00:00Z','2026-11-16T23:30:00Z','{}'),
               ('error-solo','solo',1,'failed','2026-11-17T05:30:00Z','2026-11-17T06:00:00Z','{}');
             INSERT INTO orchestration_v2_projection_runtime_requests VALUES
               ('kid','approval','pending','2026-11-15T08:00:00Z');",
        ).unwrap();
        let old = build_at(&p, Some("root"));
        assert_eq!(old["tree"]["status"], "failed");
        let attention = old["attention"].as_array().unwrap();
        assert!(!attention.iter().any(|node| node["id"] == "root"));
        assert!(attention.iter().any(|node| node["id"] == "solo" && node["status"] == "failed"));
        assert!(attention.iter().any(|node| node["id"] == "kid" && node["status"] == "waiting"));
        disk.execute_batch(
            "INSERT INTO orchestration_v2_projection_runs VALUES
               ('success-root','root',2,'completed','2026-11-17T10:00:00Z','2026-11-17T11:00:00Z','{}');",
        ).unwrap();
        let recovered = build_at(&p, Some("root"));
        assert_eq!(recovered["tree"]["status"], "done");
        assert_eq!(recovered["tree"]["finished"], parse_ts_ms("2026-11-17T11:00:00Z").unwrap());
    }

    #[test]
    fn moving_family_beats_bigger_dormant_one() {
        let p = fixture("moving");
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(
                "INSERT INTO orchestration_v2_projection_provider_turns VALUES
                   ('t9','solo',NULL,NULL,NULL,1,'completed','2026-11-17T08:10:00.000Z','2026-11-17T08:20:00.000Z','{\"turnTokenUsage\":{\"inputTokens\":100000,\"outputTokens\":0,\"usageStatus\":\"complete\"}}');
                 INSERT INTO orchestration_v2_projection_runs VALUES
                   ('rs','solo',1,'failed','2026-11-17T10:00:00.000Z','2026-11-17T10:30:00.000Z','{\"startedAt\":\"2026-11-17T10:01:00.000Z\"}');",
            )
            .unwrap();
        }
        // Solo now holds far more tokens, but the root family has a live
        // agent and solo's last run failed: moving wins the default.
        let v = build_at(&p, None);
        assert_eq!(v["root_id"], "root");
        let solo = build_at(&p, Some("solo"));
        assert_eq!(solo["tree"]["status"], "failed");
    }

    #[test]
    fn native_subagent_without_thread_becomes_a_leaf() {
        let p = fixture("native");
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(
                "INSERT INTO orchestration_v2_projection_subagents VALUES
                   ('s1','root',NULL,NULL,'provider_native','completed','2026-11-17T08:15:00.000Z','2026-11-17T08:20:00.000Z','2026-11-17T08:20:00.000Z','{\"title\":\"Built-in helper\",\"model\":\"claude-haiku-5-5\"}'),
                   ('s2','root',NULL,'kid','app_owned','completed','2026-11-17T08:15:00.000Z','2026-11-17T08:20:00.000Z','2026-11-17T08:20:00.000Z','{\"title\":\"Duplicate\"}');",
            )
            .unwrap();
        }
        let v = build_at(&p, Some("root"));
        let ids: Vec<&str> = v["tree"]["kids"].as_array().unwrap().iter().map(|k| k["id"].as_str().unwrap()).collect();
        assert!(ids.contains(&"sub:s1"), "{ids:?}");
        assert!(!ids.contains(&"sub:s2"), "a subagent with a thread is not duplicated: {ids:?}");
        let native = v["tree"]["kids"].as_array().unwrap().iter().find(|k| k["id"] == "sub:s1").unwrap();
        assert_eq!(native["edge"], "native");
        assert_eq!(native["thread"], serde_json::Value::Null);
        assert_eq!(native["title"], "Built-in helper");
        assert_eq!(native["last_activity"], parse_ts_ms("2026-11-17T08:20:00Z").unwrap());
    }

    #[test]
    fn parent_cycle_does_not_hang_or_leak_into_trees() {
        let p = fixture("cycle");
        {
            let c = Connection::open(&p).unwrap();
            c.execute_batch(
                "INSERT INTO orchestration_v2_projection_threads VALUES
                   ('loop1','p1','Loop One','2026-11-17T08:00:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                    '{\"modelSelection\":{\"model\":\"claude-opus-5-5\"},\"lineage\":{\"parentThreadId\":\"loop2\",\"relationshipToParent\":\"subagent\",\"rootThreadId\":\"loop1\"}}','claudeAgent','claudeAgent'),
                   ('loop2','p1','Loop Two','2026-11-17T08:00:00.000Z','2026-11-17T09:00:00.000Z',NULL,NULL,
                    '{\"modelSelection\":{\"model\":\"claude-opus-5-5\"},\"lineage\":{\"parentThreadId\":\"loop1\",\"relationshipToParent\":\"subagent\",\"rootThreadId\":\"loop1\"}}','claudeAgent','claudeAgent');",
            )
            .unwrap();
        }
        let v = build_at(&p, None);
        assert_eq!(v["root_id"], "root");
        assert_eq!(v["totals"]["agents"], 3);
        assert!(v["roots"].as_array().unwrap().iter().all(|r| r["id"] != "loop1" && r["id"] != "loop2"));
    }

    #[test]
    fn launched_thread_brings_its_subagents_under_the_launcher() {
        let p = fixture("launched");
        Connection::open(&p).unwrap().execute(
            "UPDATE orchestration_v2_projection_threads
             SET payload_json = json_remove(payload_json, '$.lineage')
             WHERE thread_id = 'kid'",
            [],
        ).unwrap();
        let shared = launch_snapshot(&p, "kid", "solo");
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let v: serde_json::Value = serde_json::from_str(&build(&shared, &p, None, now).unwrap()).unwrap();

        assert_eq!(v["root_id"], "solo");
        assert_eq!(v["totals"]["agents"], 3);
        assert_eq!(v["totals"]["tokens"], 65);
        assert_eq!(v["tree"]["kids"][0]["edge"], "launched");
        assert_eq!(v["tree"]["kids"][0]["id"], "kid");
        assert_eq!(v["tree"]["kids"][0]["kids"][0]["id"], "leaf");
        let roots = v["roots"].as_array().unwrap();
        assert_eq!(roots.len(), 2);
        assert_eq!(roots.iter().find(|r| r["id"] == "solo").unwrap()["agents"], 3);
        assert_eq!(roots.iter().find(|r| r["id"] == "root").unwrap()["agents"], 1);
    }

    #[test]
    fn lineage_parent_takes_precedence_over_launcher() {
        let p = fixture("parent-wins");
        let shared = launch_snapshot(&p, "kid", "solo");
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let v: serde_json::Value = serde_json::from_str(&build(&shared, &p, None, now).unwrap()).unwrap();

        assert_eq!(v["root_id"], "root");
        assert_eq!(v["tree"]["kids"][0]["id"], "kid");
        assert_eq!(v["tree"]["kids"][0]["edge"], "lineage");
        let roots = v["roots"].as_array().unwrap();
        assert_eq!(roots.len(), 2);
        assert_eq!(roots.iter().find(|r| r["id"] == "solo").unwrap()["agents"], 1);
    }

    #[test]
    fn launcher_cycle_terminates_and_is_excluded_from_roots() {
        let p = fixture("launcher-cycle");
        let shared = launch_snapshot(&p, "root", "leaf");
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let default: serde_json::Value = serde_json::from_str(&build(&shared, &p, None, now).unwrap()).unwrap();
        assert_eq!(default["root_id"], "solo");
        assert_eq!(default["roots"].as_array().unwrap().len(), 1);

        let cycle: serde_json::Value = serde_json::from_str(&build(&shared, &p, Some("leaf"), now).unwrap()).unwrap();
        assert_eq!(cycle["totals"]["agents"], 3);
        let launched = &cycle["tree"]["kids"][0];
        assert_eq!(launched["id"], "root");
        assert_eq!(launched["edge"], "launched");
        assert!(launched["kids"][0]["kids"].as_array().unwrap().is_empty());
    }

    #[test]
    fn root_query_is_strict() {
        assert_eq!(root_from_query(""), Ok(None));
        assert_eq!(root_from_query("x=1"), Ok(None));
        assert_eq!(root_from_query("root=mcp:abc-1").unwrap().as_deref(), Some("mcp:abc-1"));
        assert_eq!(root_from_query("root=mcp%3Aabc").unwrap().as_deref(), Some("mcp:abc"));
        for bad in ["root=", "root=a%2Fb", "root=a%20b", "root=%zz"] {
            assert!(root_from_query(bad).is_err(), "{bad}");
        }
    }

    const NOW: i64 = 100 * MS_PER_DAY + 12 * MS_PER_HOUR;

    fn meta(id: &str, parent: Option<&str>, launcher: Option<&str>) -> (String, ThreadMeta) {
        let meta = ThreadMeta {
            id: id.into(),
            title: id.into(),
            provider: "codex".into(),
            parent: parent.map(Into::into),
            launcher: launcher.map(Into::into),
            ..Default::default()
        };
        (id.into(), meta)
    }

    /// Prepares a graph from in-memory records, without a database.
    fn prepared(
        threads: &HashMap<String, ThreadMeta>,
        records: &HistoryRecords,
        active: Vec<ActiveRun>,
        waiting: Vec<Waiting>,
    ) -> Prepared {
        Inputs {
            now: NOW,
            day_start: 100 * MS_PER_DAY,
            day_end: 101 * MS_PER_DAY,
            history: records,
            projects: Vec::new(),
            active,
            waiting,
            subs: Vec::new(),
        }
        .prepare(threads)
    }

    fn tokens(totals: &[(&str, i64)]) -> HashMap<String, LineageUsage> {
        totals.iter().map(|&(id, total)| (id.to_string(), LineageUsage { total, ..Default::default() })).collect()
    }

    fn running(thread: &str) -> ActiveRun {
        ActiveRun {
            run: format!("run-{thread}"), thread: thread.into(), ordinal: 1, status: "running".into(),
            requested: NOW - 1_000, started: Some(NOW - 1_000), model: None, effort: None,
            delegated: false, step: None, tools: 0,
        }
    }

    fn json(body: Result<String, LineageErr>) -> serde_json::Value {
        serde_json::from_str(&body.unwrap()).unwrap()
    }

    #[test]
    fn a_launch_link_joins_two_families_and_an_unknown_launcher_does_not() {
        let threads = HashMap::from([
            meta("a", None, None),
            meta("a-kid", Some("a"), None),
            meta("b", None, Some("a-kid")),
            meta("b-kid", Some("b"), None),
            meta("orphan", None, Some("deleted-thread")),
        ]);
        let records = HistoryRecords {
            tokens: tokens(&[("a", 1), ("a-kid", 2), ("b", 4), ("b-kid", 8), ("orphan", 3)]),
            ..Default::default()
        };
        let graph = prepared(&threads, &records, Vec::new(), Vec::new());
        let family = json(graph.render(None));
        assert_eq!(family["root_id"], "a");
        assert_eq!(family["totals"]["agents"], 4);
        assert_eq!(family["totals"]["tokens"], 15);
        let joined = &family["tree"]["kids"][0]["kids"][0];
        assert_eq!((joined["id"].as_str(), joined["edge"].as_str()), (Some("b"), Some("launched")));
        assert_eq!(joined["subtree"], 12);
        assert_eq!(joined["kids"][0]["edge"], "lineage");
        let roots: Vec<_> = family["roots"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect();
        assert_eq!(roots, ["a", "orphan"]);
        assert_eq!(json(graph.render(Some("orphan")))["tree"]["edge"], "root");
    }

    #[test]
    fn a_two_thousand_node_family_prepares_quickly() {
        const NODES: usize = 2_000;
        // Four children per node, joined by lineage and launch links in turn.
        let threads: HashMap<_, _> = (0..NODES).map(|i| {
            let up = (i > 0).then(|| format!("n{}", (i - 1) / 4));
            let up = up.as_deref();
            if i % 2 == 0 { meta(&format!("n{i}"), up, None) } else { meta(&format!("n{i}"), None, up) }
        }).collect();
        let records = HistoryRecords {
            tokens: threads.keys().map(|id| (id.clone(), LineageUsage { total: 1, today: 1, ..Default::default() })).collect(),
            ..Default::default()
        };
        let started = Instant::now();
        let graph = prepared(&threads, &records, vec![running("n1999")], Vec::new());
        let elapsed = started.elapsed();
        // Generous for a debug build on a busy CI machine.
        assert!(elapsed < Duration::from_secs(10), "preparing took {elapsed:?}");
        let family = json(graph.render(None));
        assert_eq!(family["root_id"], "n0");
        assert_eq!(family["roots"].as_array().unwrap().len(), 1);
        assert_eq!(family["totals"]["agents"], NODES);
        assert_eq!(family["totals"]["tokens"], NODES);
        assert_eq!(family["totals"]["live"], 1);
        assert_eq!(family["attention"][0]["root_id"], "n0");
    }

    /// The recursive walks used before, kept as the reference the iterative
    /// walks must match. The code is unchanged apart from taking the graph as
    /// parameters. It needs stack in proportion to a family's depth, so it
    /// only sees small families.
    mod recursive {
        use super::super::*;

        #[derive(Clone, Debug, Serialize)]
        struct NodeOut<'a> {
            id: String,
            /// The T3 thread behind this node, when it has one (built-in subagent
            /// leaves have none and cannot open a drill-down).
            thread: Option<String>,
            title: String,
            provider: String,
            instance: Option<String>,
            model: Option<String>,
            effort: Option<String>,
            project: Option<String>,
            branch: Option<String>,
            /// lineage, launched, native (built-in subagent) or root.
            edge: &'static str,
            rel: Option<String>,
            own: i64,
            subtree: i64,
            turns: i64,
            unavailable: i64,
            /// live, waiting, failed or done.
            status: &'static str,
            doing: String,
            failure: Option<&'static str>,
            waiting_kind: Option<String>,
            /// The latest known activity in Unix milliseconds, or zero if unavailable.
            last_activity: i64,
            started: Option<i64>,
            finished: Option<i64>,
            segs: Vec<Seg>,
            prs: &'a [Pr],
            kids: Vec<NodeOut<'a>>,
        }

        #[derive(Serialize)]
        struct Body<'a> {
            day_start: i64,
            day_end: i64,
            roots: &'a [RootOut],
            root_id: &'a str,
            totals: Totals,
            providers: Vec<ProviderOut>,
            tree: NodeOut<'a>,
            #[serde(flatten)]
            workspace: Workspace<'a>,
        }

        pub(super) fn sub_of(agents: &HashMap<String, Ag>, kids: &HashMap<String, Vec<String>>) -> HashMap<String, i64> {
            // Subtree sums with a cycle guard: a node already on the stack adds
            // nothing, so a corrupt loop cannot spin forever.
            fn subtree(id: &str, agents: &HashMap<String, Ag>, kids: &HashMap<String, Vec<String>>, memo: &mut HashMap<String, i64>, stack: &mut HashSet<String>) -> i64 {
                if let Some(v) = memo.get(id) {
                    return *v;
                }
                let Some(ag) = agents.get(id) else { return 0 };
                if !stack.insert(id.to_string()) {
                    return 0;
                }
                let mut total = ag.own;
                if let Some(ks) = kids.get(id) {
                    for k in ks {
                        total += subtree(k, agents, kids, memo, stack);
                    }
                }
                stack.remove(id);
                memo.insert(id.to_string(), total);
                total
            }
            let mut memo: HashMap<String, i64> = HashMap::new();
            let mut stack: HashSet<String> = HashSet::new();
            let mut sub_of: HashMap<String, i64> = HashMap::new();
            for id in agents.keys() {
                let v = subtree(id, agents, kids, &mut memo, &mut stack);
                sub_of.insert(id.clone(), v);
            }
            sub_of
        }

        pub(super) fn count_nodes(id: &str, kids: &HashMap<String, Vec<String>>, seen: &mut HashSet<String>) -> usize {
            if !seen.insert(id.to_string()) {
                return 0;
            }
            1 + kids.get(id).map(|ks| ks.iter().map(|k| count_nodes(k, kids, seen)).sum::<usize>()).unwrap_or(0)
        }

        pub(super) fn ancestry<'a>(agents: &'a HashMap<String, Ag>, id: &str) -> Option<(&'a Ag, &'a Ag)> {
            let mut root = agents.get(id)?;
            let mut lead = (root.edge == "launched").then_some(root);
            let mut seen = HashSet::new();
            while let Some(parent) = root.parent.as_ref().and_then(|id| agents.get(id)) {
                if !seen.insert(parent.id.as_str()) { return None; }
                root = parent;
                if lead.is_none() && root.edge == "launched" { lead = Some(root); }
            }
            Some((root, lead.unwrap_or(root)))
        }

        fn build_out<'p>(
            p: &'p Prepared,
            id: &str,
            stack: &mut HashSet<String>,
        ) -> Option<NodeOut<'p>> {
            let ag = p.agents.get(id)?;
            if !stack.insert(id.to_string()) {
                return None;
            }
            let mut child_outs = Vec::new();
            if let Some(ks) = p.kids.get(id) {
                for k in ks {
                    if let Some(c) = build_out(p, k, stack) {
                        child_outs.push(c);
                    }
                }
            }
            stack.remove(id);
            Some(NodeOut {
                id: ag.id.clone(),
                thread: ag.thread.clone(),
                title: ag.title.clone(),
                provider: ag.provider.clone(),
                instance: ag.instance.clone(),
                model: ag.model.clone(),
                effort: ag.effort.clone(),
                project: ag.project.clone(),
                branch: ag.branch.clone(),
                edge: ag.edge,
                rel: ag.rel.clone(),
                own: ag.own,
                subtree: p.sub_of.get(id).copied().unwrap_or(ag.own),
                turns: ag.turns,
                unavailable: ag.unavailable,
                status: ag.status,
                doing: ag.doing.clone(),
                failure: ag.failure,
                waiting_kind: ag.waiting_kind.clone(),
                last_activity: ag.last_activity,
                started: ag.started,
                finished: ag.finished,
                segs: ag.segs.clone(),
                prs: &ag.prs,
                kids: child_outs,
            })
        }

        pub(super) fn render(p: &Prepared, root: Option<&str>) -> Result<String, LineageErr> {
            let root_id = p.root_id(root)?;
            let mut flat = Vec::new();
            let tree = if let Some(tree) = build_out(p, root_id, &mut HashSet::new()) {
                tree
            } else {
                NodeOut {
                    id: String::new(),
                    thread: None,
                    title: String::new(),
                    provider: String::new(),
                    instance: None,
                    model: None,
                    effort: None,
                    project: None,
                    branch: None,
                    edge: "root",
                    rel: None,
                    own: 0,
                    subtree: 0,
                    turns: 0,
                    unavailable: 0,
                    status: "done",
                    doing: String::new(),
                    failure: None,
                    waiting_kind: None,
                    last_activity: 0,
                    started: None,
                    finished: None,
                    segs: Vec::new(),
                    prs: &[],
                    kids: Vec::new(),
                }
            };
            fn flatten<'a>(n: &'a NodeOut<'a>, out: &mut Vec<&'a NodeOut<'a>>) {
                out.push(n);
                for k in &n.kids {
                    flatten(k, out);
                }
            }
            // The response still carries an empty tree when the graph has no roots.
            if !root_id.is_empty() {
                flatten(&tree, &mut flat);
            }
            let mut prov_map: HashMap<(String, Option<String>), (i64, usize)> = HashMap::new();
            for n in &flat {
                let e = prov_map.entry((n.provider.clone(), n.instance.clone())).or_default();
                e.0 += n.own;
                e.1 += 1;
            }
            let mut providers: Vec<ProviderOut> = prov_map.into_iter()
                .map(|((provider, instance), (tokens, agents))| ProviderOut { provider, instance, tokens, agents })
                .collect();
            providers.sort_by(|a, b| b.tokens.cmp(&a.tokens).then(a.provider.cmp(&b.provider)).then(a.instance.cmp(&b.instance)));

            let totals = Totals {
                agents: flat.len(),
                tokens: tree.subtree,
                live: flat.iter().filter(|n| n.status == "live").count(),
                waiting: flat.iter().filter(|n| n.status == "waiting").count(),
                failed: flat.iter().filter(|n| n.status == "failed").count(),
            };
            let body = Body {
                day_start: p.day_start,
                day_end: p.day_end,
                roots: &p.roots,
                root_id,
                totals,
                providers,
                tree,
                workspace: p.workspace(),
            };
            serde_json::to_string(&body).map_err(|_| LineageErr::Db)
        }
    }

    /// A varied workspace: families one to six agents deep, lineage and
    /// launch links, built-in subagents, a parent loop with a branch under it,
    /// a self-launch, unknown links, tied rollups and every agent state.
    fn varied_graph() -> Prepared {
        const H: i64 = MS_PER_HOUR;
        // id, lineage parent, launcher, provider, project
        type Row = (&'static str, Option<&'static str>, Option<&'static str>, &'static str, Option<&'static str>);
        let rows: &[Row] = &[
            ("one", None, None, "claudeAgent", Some("alpha")),
            ("two", None, None, "codex", Some("alpha")),
            ("two.a", None, Some("two"), "opencode", Some("alpha")),
            ("three", None, None, "claudeAgent", Some("beta")),
            ("three.a", Some("three"), None, "codex", Some("beta")),
            ("three.b", Some("three"), None, "codex", Some("beta")),
            ("three.a.x", None, Some("three.a"), "antigravity", Some("beta")),
            ("four", None, None, "antigravity", None),
            ("four.a", None, Some("four"), "claudeAgent", None),
            ("four.a.a", Some("four.a"), None, "claudeAgent", None),
            ("four.a.a.a", None, Some("four.a.a"), "codex", None),
            ("five", None, None, "codex", Some("beta")),
            ("five.a", Some("five"), None, "codex", Some("beta")),
            ("five.b", None, Some("five"), "opencode", Some("beta")),
            ("five.a.a", None, Some("five.a"), "claudeAgent", Some("beta")),
            ("five.a.a.a", Some("five.a.a"), Some("one"), "claudeAgent", Some("beta")),
            ("five.a.a.a.a", None, Some("five.a.a.a"), "codex", Some("alpha")),
            ("six", None, None, "claudeAgent", Some("alpha")),
            ("six.1", Some("six"), None, "claudeAgent", Some("alpha")),
            ("six.b", None, Some("six"), "codex", Some("alpha")),
            ("six.1.b", Some("six.1"), None, "opencode", Some("alpha")),
            ("six.2", None, Some("six.1"), "codex", Some("alpha")),
            ("six.3", Some("six.2"), None, "antigravity", Some("alpha")),
            ("six.4", Some("six.3"), None, "claudeAgent", Some("alpha")),
            ("six.5", None, Some("six.4"), "codex", Some("alpha")),
            ("loop.a", Some("loop.c"), None, "claudeAgent", Some("beta")),
            ("loop.b", None, Some("loop.a"), "codex", Some("beta")),
            ("loop.c", Some("loop.b"), None, "codex", Some("beta")),
            ("loop.hang", Some("loop.b"), None, "opencode", Some("beta")),
            ("loop.hang.kid", None, Some("loop.hang"), "opencode", Some("beta")),
            ("self", None, Some("self"), "codex", None),
            ("orphan", None, Some("deleted-thread"), "opencode", Some("alpha")),
            // An unknown lineage parent makes a root even with a known launcher.
            ("strayed", Some("missing"), Some("one"), "claudeAgent", Some("alpha")),
        ];
        let mut threads: HashMap<String, ThreadMeta> = rows.iter().enumerate().map(|(i, &(id, parent, launcher, provider, project))| {
            let (id, mut m) = meta(id, parent, launcher);
            m.provider = provider.into();
            m.project = project.map(Into::into);
            m.title = format!("Task {}", id.replace('.', " "));
            m.model = Some(if provider == "codex" { "gpt-6.2-sol" } else { "claude-opus-5-5" }.into());
            m.created = NOW - 30 * H + i as i64 * 1_000;
            m.updated = NOW - 3 * H + i as i64 * 1_000;
            (id, m)
        }).collect();
        let mut set = |id: &str, f: &dyn Fn(&mut ThreadMeta)| f(threads.get_mut(id).unwrap());
        set("three.b", &|m| m.title = "Task three a".into());
        set("four.a.a", &|m| m.instance = Some("antigravity-2".into()));
        set("four", &|m| m.instance = Some("antigravity-2".into()));
        set("six.1", &|m| m.rel = Some("reviewer".into()));
        set("six.1.b", &|m| { m.branch = Some("t3/six".into()); m.effort = Some("high".into()); });
        set("one", &|m| m.settled = Some(NOW - 2 * MS_PER_DAY));
        set("five.a.a.a.a", &|m| m.settled = Some(NOW - 9 * MS_PER_DAY));
        set("six.b", &|m| m.settled = Some(NOW - 5 * H));
        let pr = |n: i64, state: &str, first_linked: Option<i64>| Pr {
            n, repo: "o/r".into(), state: Some(state.into()), title: Some(format!("Change {n}")),
            url: Some(format!("https://example.invalid/o/r/pull/{n}")), first_linked, linked: first_linked.unwrap_or(0),
            ..Default::default()
        };
        set("six.2", &|m| m.prs = vec![pr(1, "open", Some(NOW - 4 * H))]);
        set("three.a", &|m| m.prs = vec![Pr { merged_at: Some(NOW - 2 * H), ..pr(2, "merged", Some(NOW - 9 * H)) }]);
        set("five.a", &|m| m.prs = vec![pr(3, "open", Some(NOW - 8 * H))]);
        set("five.b", &|m| m.prs = vec![pr(3, "open", Some(NOW - 7 * H)), pr(4, "closed", None)]);
        set("loop.c", &|m| m.prs = vec![pr(5, "open", Some(NOW - H))]);
        set("four.a.a.a", &|m| m.prs = vec![pr(6, "open", None)]);

        let usage = |total: i64, today: i64| LineageUsage { total, turns: total / 10, unavailable: total % 3, today };
        let tokens: HashMap<String, LineageUsage> = [
            ("one", 500, 0), ("two", 40, 40), ("two.a", 60, 10), ("three", 7, 7), ("three.a", 10, 0),
            ("three.b", 10, 5), ("three.a.x", 3, 3), ("four", 1_000, 100), ("four.a", 1, 1), ("four.a.a", 20, 0),
            ("four.a.a.a", 5, 5), ("five", 9, 9), ("five.a", 90, 9), ("five.b", 99, 0), ("five.a.a.a", 12, 12),
            ("six", 300, 30), ("six.1", 80, 8), ("six.1.b", 80, 8), ("six.2", 15, 0), ("six.3", 1, 1),
            ("six.5", 2, 2), ("loop.a", 3, 3), ("loop.b", 4, 4), ("loop.c", 5, 5), ("loop.hang", 6, 6),
            ("loop.hang.kid", 7, 7), ("self", 8, 8), ("orphan", 11, 11), ("strayed", 13, 0),
        ].into_iter().map(|(id, total, today)| (id.to_string(), usage(total, today))).collect();
        let run = |n: i64, status: &str, at: i64, to: i64| crate::t3::TimelineRun { n, status: status.into(), at, to, model: None };
        let wait = |at: i64, to: i64, kind: &'static str| crate::t3::TimelineWait { at, to, kind };
        let lane = |thread: &str, runs: Vec<crate::t3::TimelineRun>, waits: Vec<crate::t3::TimelineWait>| (thread.to_string(), TimelineLane {
            thread: thread.into(), title: thread.into(), parent: None, model: None, runs, waits, score: 0, last: 0,
        });
        let lanes = HashMap::from([
            lane("two.a", vec![run(1, "completed", NOW - 6 * H, NOW - 5 * H), run(2, "failed", NOW - 2 * H, NOW - H)], vec![]),
            lane("three.a.x", vec![run(1, "running", NOW - H, NOW)], vec![wait(NOW - 3 * H, NOW - 2 * H, "approval")]),
            lane("four.a.a.a", vec![run(1, "waiting", NOW - H, NOW)], vec![wait(NOW - H, NOW, "waiting")]),
            lane("six.4", vec![run(1, "interrupted", NOW - 4 * H, NOW - 3 * H), run(2, "mystery", NOW - 2 * H, NOW - H)], vec![]),
            lane("loop.b", vec![run(1, "queued", NOW - H, NOW)], vec![]),
        ]);
        let outcome = |ended: i64, failed: bool| RunOutcome { ordinal: 1, ended, failed };
        let outcomes = HashMap::from([
            ("two.a".to_string(), outcome(NOW - H, true)),
            ("six.3".to_string(), outcome(NOW - 7 * H, true)),
            ("loop.c".to_string(), outcome(NOW - 2 * H, true)),
            ("three.a".to_string(), outcome(NOW - 5 * H, false)),
            ("five.b".to_string(), outcome(NOW - 30 * H, false)),
        ]);
        let failures = HashMap::from([("two.a".to_string(), "rate_limit"), ("six.3".to_string(), "tool")]);
        let records = HistoryRecords { tokens, lanes, outcomes, failures };

        let mut active = vec![running("three.a.x"), running("six.1"), running("loop.b"), running("five.a.a.a.a")];
        active[1].step = Some(crate::t3::Step { label: "Reviewing".into(), kind: "tool", since: NOW - 500 });
        active[3].status = "waiting".into();
        let ask = |thread: &str, kind: &str, since: i64| Waiting { thread: thread.into(), kind: kind.into(), since };
        let waiting = vec![ask("four.a.a.a", "approval", NOW - H), ask("six.5", "user_input", NOW - 2 * H), ask("loop.a", "approval", NOW - H)];
        let sub = |id: &str, thread: &str, child: Option<&str>, status: &str, origin: &str| Subagent {
            id: id.into(), thread: thread.into(), run: None, child: child.map(Into::into), origin: origin.into(),
            status: status.into(), model: Some("claude-haiku-5-5".into()), title: Some(format!("Helper {id}")),
            started: Some(NOW - 2 * H), completed: (status == "completed").then_some(NOW - H), updated: NOW - H,
        };
        let subs = vec![
            sub("s1", "four.a", None, "completed", "provider_native"),
            sub("s2", "six.4", None, "running", "provider_native"),
            sub("s3", "two", Some("two.a"), "completed", "app_owned"),
            sub("s4", "loop.a", None, "failed", "app_owned"),
            sub("s5", "three", None, "waiting", "provider_native"),
        ];
        Inputs {
            now: NOW,
            day_start: 100 * MS_PER_DAY,
            day_end: 101 * MS_PER_DAY,
            history: &records,
            projects: vec!["alpha".into(), "beta".into(), "gamma".into()],
            active,
            waiting,
            subs,
        }
        .prepare(&threads)
    }

    #[test]
    fn iterative_walks_match_the_recursive_ones_byte_for_byte() {
        let graph = varied_graph();
        let lines = ancestries(&graph.agents);
        // The fixture holds families one to six agents deep, and a loop.
        let mut depths: Vec<usize> = graph.roots.iter().map(|root| {
            lines.iter().filter(|(_, (top, _))| top.id == root.id).map(|(id, _)| {
                std::iter::successors(graph.agents.get(*id), |ag| ag.parent.as_ref().and_then(|p| graph.agents.get(p))).count()
            }).max().unwrap_or(0)
        }).collect();
        depths.sort_unstable();
        depths.dedup();
        assert_eq!(depths, [1, 2, 3, 4, 5, 6]);
        for id in ["loop.a", "loop.b", "loop.c", "loop.hang", "loop.hang.kid", "sub:s4", "self"] {
            assert!(graph.agents.contains_key(id) && !lines.contains_key(id), "{id} is in or under a loop");
        }

        assert_eq!(graph.sub_of, recursive::sub_of(&graph.agents, &graph.kids));
        for root in &graph.roots {
            assert_eq!(root.agents, recursive::count_nodes(&root.id, &graph.kids, &mut HashSet::new()), "{}", root.id);
        }
        for id in graph.agents.keys() {
            let ids = |(root, lead): (&Ag, &Ag)| (root.id.clone(), lead.id.clone());
            assert_eq!(lines.get(id.as_str()).copied().map(ids), recursive::ancestry(&graph.agents, id).map(ids), "{id}");
        }
        let mut compared = 0;
        for root in std::iter::once(None).chain(graph.agents.keys().map(|id| Some(id.as_str()))) {
            let old = recursive::render(&graph, root).unwrap();
            assert_eq!(graph.render(root).unwrap(), old, "{root:?}");
            compared += old.len();
        }
        assert!(compared > 100_000, "compared {compared} bytes");
        assert!(matches!(graph.render(Some("gone")), Err(LineageErr::NotFound)));
        let empty = prepared(&HashMap::new(), &HistoryRecords::default(), Vec::new(), Vec::new());
        assert_eq!(empty.render(None).unwrap(), recursive::render(&empty, None).unwrap());
    }

    /// A single chain `depth` agents deep, joined by lineage and launch links
    /// in turn, every agent finished an hour ago.
    fn chain(depth: usize) -> HashMap<String, ThreadMeta> {
        (0..depth).map(|i| {
            let up = i.checked_sub(1).map(|p| format!("n{p}"));
            let up = up.as_deref();
            let (id, mut m) = if i % 2 == 0 { meta(&format!("n{i}"), up, None) } else { meta(&format!("n{i}"), None, up) };
            m.settled = Some(NOW - MS_PER_HOUR);
            (id, m)
        }).collect()
    }

    fn one_token_each(threads: &HashMap<String, ThreadMeta>) -> HistoryRecords {
        HistoryRecords {
            tokens: threads.keys().map(|id| (id.clone(), LineageUsage { total: 1, today: 1, ..Default::default() })).collect(),
            ..Default::default()
        }
    }

    /// Runs `work` on a thread with the stack of an HTTP connection thread.
    fn on_connection_stack<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
        std::thread::Builder::new().stack_size(crate::http::CONN_STACK).spawn(work).unwrap().join().unwrap()
    }

    /// How deeply a JSON document nests, checked without recursion: serde_json
    /// refuses documents over 128 levels deep. Brackets must pair up.
    fn nesting(json: &str) -> usize {
        let mut open = Vec::new();
        let (mut deepest, mut in_string, mut escaped) = (0, false, false);
        for byte in json.bytes() {
            if in_string {
                if escaped {
                    escaped = false;
                } else if byte == b'\\' {
                    escaped = true;
                } else if byte == b'"' {
                    in_string = false;
                }
                continue;
            }
            match byte {
                b'"' => in_string = true,
                b'{' => open.push(b'}'),
                b'[' => open.push(b']'),
                b'}' | b']' => assert_eq!(open.pop(), Some(byte), "brackets pair up"),
                _ => {}
            }
            deepest = deepest.max(open.len());
        }
        assert!(open.is_empty() && !in_string, "the document is complete");
        deepest
    }

    #[test]
    fn a_ten_thousand_deep_chain_prepares_and_renders_on_a_connection_stack() {
        const DEPTH: usize = 10_000;
        let deepest = format!("n{}", DEPTH - 1);
        let ask = Waiting { thread: deepest.clone(), kind: "approval".into(), since: NOW - 1_000 };
        let [family, half, summary, prs, board] = on_connection_stack(move || {
            let mut threads = chain(DEPTH);
            threads.get_mut(&ask.thread).unwrap().prs =
                vec![Pr { n: 7, repo: "o/r".into(), state: Some("open".into()), ..Default::default() }];
            let graph = prepared(&threads, &one_token_each(&threads), vec![running("n5000")], vec![ask]);
            let cache = crate::lineage_cache::LineageCache::new(graph);
            // The cache and its graph are dropped on this thread too.
            [cache.render(None), cache.render(Some("n5000")), cache.summary(), cache.prs(), cache.board()]
                .map(|body| body.unwrap().to_string())
        });

        // Each agent opens an object and a kids list inside its parent's list,
        // and the deepest agent's pull request adds a list and an object.
        assert_eq!(nesting(&family), 2 * DEPTH + 2);
        assert_eq!(family.matches("\"kids\":[").count(), DEPTH);
        assert!(family.contains("\"root_id\":\"n0\",\"totals\":{\"agents\":10000,\"tokens\":10000,\"live\":1,\"waiting\":1,\"failed\":0}"));
        assert_eq!(nesting(&half), DEPTH + 2);
        assert!(half.contains("\"root_id\":\"n5000\",\"totals\":{\"agents\":5000,\"tokens\":5000,"));

        let summary = json(Ok(summary));
        let attention = summary["attention"].as_array().unwrap();
        assert_eq!((attention[0]["id"].as_str(), attention[0]["root_id"].as_str()), (Some(deepest.as_str()), Some("n0")));
        assert_eq!(levels(&attention[0]), DEPTH - 1);
        assert_eq!(levels(&attention[1]), 5_000);
        let prs = json(Ok(prs));
        assert_eq!(prs["prs"][0]["root_id"], "n0");
        assert_eq!(prs["open_prs"], serde_json::json!({ deepest.as_str(): 1 }));
        assert_eq!(prs["open_prs_own"], prs["open_prs"]);
        let board = json(Ok(board));
        let cards = board["cards"].as_array().unwrap();
        assert_eq!(cards.len(), DEPTH);
        assert!(cards.iter().all(|card| card["root_id"] == "n0"));
        let card = cards.iter().find(|card| card["id"] == "n9998").unwrap();
        assert_eq!((card["status"].as_str(), card["lead"].as_str()), (Some("done"), Some("n9997")));
    }

    /// How many ancestors an attention row stands for, listed or counted.
    fn levels(row: &serde_json::Value) -> usize {
        row["path"].as_array().unwrap().iter().map(|entry| 1 + entry["skipped"].as_u64().unwrap_or(0) as usize).sum()
    }

    #[test]
    fn waiting_agents_deep_in_a_family_keep_every_workspace_body_small() {
        const DEPTH: usize = 10_000;
        const WAITING: usize = 100;
        /// The stated bound, with ids as long as T3's and 64-character titles.
        /// Whole paths made this same summary 187 MB.
        const BOUND: usize = 384 * 1024;
        let id = |i: usize| format!("00000000-0000-4000-8000-{i:012}");
        let threads: HashMap<_, _> = (0..DEPTH).map(|i| {
            let up = i.checked_sub(1).map(id);
            let (id, mut m) = meta(&id(i), up.as_deref(), None);
            m.title = format!("{i:0>64}");
            m.settled = Some(NOW - MS_PER_HOUR);
            (id, m)
        }).collect();
        let waiting = (DEPTH - WAITING..DEPTH)
            .map(|i| Waiting { thread: id(i), kind: "approval".into(), since: NOW - 1_000 })
            .collect();
        let graph = prepared(&threads, &one_token_each(&threads), Vec::new(), waiting);
        let summary = graph.render_summary().unwrap();
        assert!(summary.len() < BOUND, "the summary is {} bytes", summary.len());
        // The family, PRs and Board bodies carry the same rows.
        let shared = serde_json::to_string(&graph.attention).unwrap();
        for body in [&summary, &graph.render(None).unwrap(), &graph.render_prs().unwrap(), &graph.render_board().unwrap()] {
            assert!(body.contains(&shared));
        }
        let summary = json(Ok(summary));
        let rows = summary["attention"].as_array().unwrap();
        assert_eq!(rows.len(), WAITING);
        for (row, i) in rows.iter().zip(DEPTH - WAITING..) {
            assert_eq!(row["id"], id(i));
            assert!(row["path"].as_array().unwrap().len() <= MAX_PATH);
            assert_eq!(levels(row), i);
        }
    }

    #[test]
    fn a_long_path_keeps_the_root_the_lead_and_the_nearest_ancestors() {
        // A chain where only `launched` was launched by its parent.
        let path = |depth: usize, launched: Option<usize>| {
            let threads: HashMap<_, _> = (0..=depth).map(|i| {
                let up = i.checked_sub(1).map(|p| format!("n{p}"));
                if launched == Some(i) { meta(&format!("n{i}"), None, up.as_deref()) } else { meta(&format!("n{i}"), up.as_deref(), None) }
            }).collect();
            let graph = prepared(&threads, &HistoryRecords::default(), vec![running(&format!("n{depth}"))], Vec::new());
            let summary = json(graph.render_summary());
            assert_eq!(levels(&summary["attention"][0]), depth);
            summary["attention"][0]["path"].as_array().unwrap().iter()
                .map(|e| (e["id"].as_str().unwrap()[1..].parse::<usize>().unwrap(), e.get("skipped").map(|n| n.as_u64().unwrap())))
                .collect::<Vec<_>>()
        };
        let whole = |from: usize, to: usize| (from..to).map(|i| (i, None));
        assert_eq!(path(0, None), []);
        // Up to the cap the whole path is sent, with no new field.
        assert_eq!(path(MAX_PATH, Some(3)), whole(0, MAX_PATH).collect::<Vec<_>>());
        // One level over: without a lead, the root and the ten nearest stay.
        assert_eq!(path(13, None), [(0, None), (3, Some(2))].into_iter().chain(whole(4, 13)).collect::<Vec<_>>());
        // A lead between the root and the nearest ancestors sits between two gaps.
        assert_eq!(path(30, Some(7)), [(0, None), (7, Some(6)), (20, Some(12))].into_iter().chain(whole(21, 30)).collect::<Vec<_>>());
        // A lead next to the root or next to the nearest ancestors leaves one gap.
        assert_eq!(path(30, Some(1)), [(0, None), (1, None), (20, Some(18))].into_iter().chain(whole(21, 30)).collect::<Vec<_>>());
        assert_eq!(path(30, Some(19)), [(0, None), (19, Some(18)), (20, None)].into_iter().chain(whole(21, 30)).collect::<Vec<_>>());
        // A lead among the nearest ancestors needs no place of its own.
        assert_eq!(path(30, Some(25)), [(0, None), (20, Some(19))].into_iter().chain(whole(21, 30)).collect::<Vec<_>>());
    }

    #[test]
    fn an_ordinary_path_is_sent_exactly_as_before() {
        let threads = HashMap::from([meta("a", None, None), meta("b", None, Some("a")), meta("c", Some("b"), None)]);
        let graph = prepared(&threads, &HistoryRecords::default(), vec![running("c")], Vec::new());
        let body = graph.render_summary().unwrap();
        assert!(body.contains(concat!(
            r#""path":[{"id":"a","title":"a","status":"done","doing":"done","edge":"root","provider":"codex"},"#,
            r#"{"id":"b","title":"b","status":"done","doing":"done","edge":"launched","provider":"codex"}]}]"#,
        )), "{body}");
    }

    #[test]
    fn a_ten_thousand_agent_loop_terminates_on_a_connection_stack() {
        const LOOP: usize = 10_000;
        let [default, looped, entered, summary, prs, board] = on_connection_stack(|| {
            // The first agent of the chain is launched by the last, closing the
            // loop. A branch hangs under it, and one family stays outside.
            let mut threads = chain(LOOP);
            threads.get_mut("n0").unwrap().launcher = Some(format!("n{}", LOOP - 1));
            threads.extend([meta("branch", Some("n5000"), None), meta("solo", None, None)]);
            threads.get_mut("n42").unwrap().prs =
                vec![Pr { n: 9, repo: "o/r".into(), state: Some("open".into()), ..Default::default() }];
            let graph = prepared(&threads, &one_token_each(&threads), vec![running("n42")], Vec::new());
            [graph.render(None), graph.render(Some("n0")), graph.render(Some("n7000")), graph.render_summary(), graph.render_prs(), graph.render_board()]
                .map(Result::unwrap)
        });
        let default = json(Ok(default));
        assert_eq!(default["root_id"], "solo");
        assert_eq!(default["roots"].as_array().unwrap().len(), 1);
        // From any member, the walk covers the loop and its branch once each.
        for body in [&looped, &entered] {
            assert!(body.contains("\"totals\":{\"agents\":10001,"));
            assert_eq!(body.matches("\"kids\":[").count(), LOOP + 1);
            assert_eq!(nesting(body), 2 * LOOP + 1);
        }
        assert!(json(Ok(summary))["attention"].as_array().unwrap().is_empty());
        let prs = json(Ok(prs));
        assert!(prs["prs"][0]["root_id"].is_null());
        assert_eq!(prs["open_prs"], serde_json::json!({}));
        assert!(json(Ok(board))["cards"].as_array().unwrap().is_empty());
    }

    #[test]
    fn a_two_thousand_wide_family_prepares_and_renders_quickly() {
        const NODES: usize = 2_000;
        // One lead with 1,999 direct helpers, joined by lineage and launch links in turn.
        let threads: HashMap<_, _> = (0..NODES).map(|i| {
            let up = (i > 0).then_some("n0");
            if i % 2 == 0 { meta(&format!("n{i}"), up, None) } else { meta(&format!("n{i}"), None, up) }
        }).collect();
        let records = one_token_each(&threads);
        let started = Instant::now();
        let graph = prepared(&threads, &records, vec![running("n1999")], Vec::new());
        let [family, summary, board] = [graph.render(None), graph.render_summary(), graph.render_board()].map(Result::unwrap);
        let elapsed = started.elapsed();
        // The same generous bound as the two-thousand-node family above.
        assert!(elapsed < Duration::from_secs(10), "preparing and rendering took {elapsed:?}");
        let family = json(Ok(family));
        assert_eq!(family["totals"]["agents"], NODES);
        assert_eq!(family["tree"]["kids"].as_array().unwrap().len(), NODES - 1);
        assert_eq!(json(Ok(summary))["attention"][0]["path"].as_array().unwrap().len(), 1);
        assert_eq!(json(Ok(board))["cards"][0]["id"], "n1999");
    }

    #[test]
    fn a_ten_thousand_deep_chain_is_served_by_connection_threads() {
        use std::io::{Read, Write};
        const DEPTH: usize = 10_000;
        let threads = chain(DEPTH);
        let records = one_token_each(&threads);
        let hub = crate::hub::Hub::new();
        hub.set_lineage(Some(crate::lineage_cache::LineageCache::new(prepared(&threads, &records, Vec::new(), Vec::new()))));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = Arc::new(crate::http::Server {
            control: crate::control::Control::new(std::path::PathBuf::from("/nonexistent/state"), std::path::PathBuf::from("/nonexistent/statev2.sqlite"), None),
            hub,
            shared: Arc::new(Mutex::new(Shared::new(0))),
            t3_db: std::path::PathBuf::new(),
            ui: crate::http::Ui::Embedded(""),
            assets: &[],
            port,
            extra_hosts: Vec::new(),
        });
        std::thread::spawn(move || server.run(listener));
        // A second graph renders the expected bodies here; the served ones
        // are rendered on the server's connection threads.
        let expected = prepared(&threads, &records, Vec::new(), Vec::new());
        for (query, body) in [
            ("", expected.render(None)),
            ("?root=n5000", expected.render(Some("n5000"))),
            ("?summary=1", expected.render_summary()),
            ("?prs=1", expected.render_prs()),
            ("?board=1", expected.render_board()),
        ] {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(stream, "GET /api/lineage{query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            let (head, served) = response.split_once("\r\n\r\n").unwrap();
            assert!(head.starts_with("HTTP/1.1 200"), "{query}: {head}");
            assert!(served == body.unwrap(), "{query}: the served body differs");
        }
    }

    #[test]
    fn default_root_counts_waiting_agents_then_breaks_ties_by_tokens() {
        let threads = HashMap::from([
            meta("big", None, None),
            meta("small", None, None),
            meta("pair", None, None),
            meta("pair-kid", Some("pair"), None),
        ]);
        let records = HistoryRecords {
            tokens: tokens(&[("big", 1_000), ("small", 10), ("pair", 1), ("pair-kid", 1)]),
            ..Default::default()
        };
        let ask = |thread: &str| Waiting { thread: thread.into(), kind: "approval".into(), since: NOW };
        let default = |active, waiting| json(prepared(&threads, &records, active, waiting).render(None))["root_id"].clone();

        assert_eq!(default(Vec::new(), Vec::new()), "big", "tokens decide when nothing moves");
        assert_eq!(default(Vec::new(), vec![ask("small")]), "small", "a waiting agent counts as moving");
        assert_eq!(default(vec![running("big")], vec![ask("small")]), "big", "one moving agent each");
        assert_eq!(default(vec![running("pair"), running("big")], vec![ask("pair-kid")]), "pair");

        let empty = json(prepared(&HashMap::new(), &HistoryRecords::default(), Vec::new(), Vec::new()).render(None));
        assert_eq!(empty["root_id"], "");
        assert_eq!(empty["totals"]["agents"], 0);
        assert_eq!(empty["roots"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn attention_orders_by_state_and_age_and_drops_errors_after_six_hours() {
        let cutoff = NOW - 6 * MS_PER_HOUR;
        let ids = ["ask-new", "ask-old", "fail-edge", "fail-recent", "fail-stale", "fail-undated", "live-a", "live-b", "idle"];
        let threads: HashMap<_, _> = ids.iter().map(|id| meta(id, None, None)).collect();
        let outcomes = [("fail-edge", cutoff), ("fail-recent", NOW - 1), ("fail-stale", cutoff - 1), ("fail-undated", 0)]
            .into_iter()
            .map(|(id, ended)| (id.to_string(), RunOutcome { ordinal: 1, ended, failed: true }))
            .collect();
        let records = HistoryRecords { outcomes, ..Default::default() };
        let ask = |thread: &str, kind: &str, since: i64| Waiting { thread: thread.into(), kind: kind.into(), since };
        let waiting = vec![
            ask("ask-new", "approval", NOW - 10),
            ask("ask-old", "approval", NOW - 20),
            // The oldest open request names the wait, whatever the row order.
            ask("ask-old", "user_input", NOW - 5 * MS_PER_DAY),
        ];
        let graph = prepared(&threads, &records, vec![running("live-b"), running("live-a")], waiting);
        let summary = json(graph.render_summary());
        let rows = summary["attention"].as_array().unwrap();
        let order: Vec<_> = rows.iter().map(|row| row["id"].as_str().unwrap()).collect();
        assert_eq!(order, ["ask-old", "ask-new", "fail-edge", "fail-recent", "live-a", "live-b"]);
        assert_eq!(rows[0]["waiting_kind"], "user_input");
        assert_eq!(rows[0]["since"], NOW - 5 * MS_PER_DAY);
        assert_eq!(rows[0]["doing"], "needs you");
    }

    #[test]
    fn a_cycle_through_a_launcher_edge_terminates_in_every_view() {
        let mut threads = HashMap::from([
            meta("a", None, Some("c")),
            meta("b", Some("a"), None),
            meta("c", Some("b"), None),
            meta("itself", None, Some("itself")),
            meta("solo", None, None),
        ]);
        threads.get_mut("b").unwrap().prs =
            vec![Pr { n: 1, repo: "o/r".into(), state: Some("open".into()), ..Default::default() }];
        let records = HistoryRecords { tokens: tokens(&[("a", 1), ("b", 2), ("c", 4)]), ..Default::default() };
        let graph = prepared(&threads, &records, vec![running("c"), running("itself")], Vec::new());

        let family = json(graph.render(Some("b")));
        assert_eq!(family["totals"]["agents"], 3);
        assert_eq!(json(graph.render(Some("itself")))["totals"]["agents"], 1);
        let roots: Vec<_> = family["roots"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap()).collect();
        assert_eq!(roots, ["solo"]);
        // A loop has no root, so its members stay off the cross-family lists.
        assert!(family["attention"].as_array().unwrap().is_empty());
        let board = json(graph.render_board());
        assert!(board["cards"].as_array().unwrap().is_empty());
        let prs = json(graph.render_prs());
        assert_eq!(prs["prs"][0]["thread"], "b");
        assert!(prs["prs"][0]["root_id"].is_null());
        assert_eq!(prs["open_prs"], serde_json::json!({}));
    }

    #[test]
    fn a_failed_read_is_retried_without_losing_what_changed() {
        let p = fixture("read-error");
        let disk = Connection::open(&p).unwrap();
        let mut t3 = T3::open(&p).unwrap();
        t3.load_threads(None).unwrap();
        let mut history = History::default();
        let now = parse_ts_ms("2026-11-17T12:00:00Z").unwrap();
        let start = day_start_ms(day_of(now, 0), 0);
        let hide = |table: &str| disk.execute_batch(&format!("ALTER TABLE {table} RENAME TO hidden")).unwrap();
        let restore = |table: &str| disk.execute_batch(&format!("ALTER TABLE hidden RENAME TO {table}")).unwrap();
        let own = |graph: &Prepared| json(graph.render(Some("leaf")))["tree"]["own"].clone();
        const TURNS: &str = "orchestration_v2_projection_provider_turns";
        const RUNS: &str = "orchestration_v2_projection_runs";

        // A first build that fails halfway is repeated in full.
        hide(RUNS);
        assert!(load(&t3, 0, now, &mut history).is_err());
        restore(RUNS);
        let good = load(&t3, 0, now, &mut history).unwrap().prepare(&t3.threads);
        assert_eq!(own(&good), 5);

        // An event-driven refresh that fails keeps its dirty threads.
        disk.execute_batch(
            r#"UPDATE orchestration_v2_projection_provider_turns
                 SET payload_json='{"turnTokenUsage":{"inputTokens":200}}' WHERE provider_turn_id='t4';
               INSERT INTO orchestration_events VALUES
                 (1,'provider-turn.updated','leaf','2026-11-17T09:01:00Z','{}');"#,
        ).unwrap();
        for event in t3.events_since(0, 100).unwrap() { history.note(&event); }
        hide(TURNS);
        assert!(load(&t3, 0, now, &mut history).is_err());
        restore(TURNS);
        assert_eq!(own(&load(&t3, 0, now, &mut history).unwrap().prepare(&t3.threads)), 200);
        assert_eq!(own(&good), 5, "the published revision never changes under its readers");

        // A sweep that fails stays pending and finishes on a later poll.
        history.request_reconcile();
        hide(TURNS);
        assert!(history.reconcile_step(&t3, start, now).is_err());
        assert!(history.reconciliation_pending());
        restore(TURNS);
        while !history.reconcile_step(&t3, start, now).unwrap() {}
        assert!(!history.reconciliation_pending());
        assert_eq!(history.records.tokens["leaf"].total, 200);
    }

    #[test]
    fn a_cold_request_receives_the_first_published_revision() {
        let hub = crate::hub::Hub::new();
        let request_hub = hub.clone();
        let request = std::thread::spawn(move || request_hub.lineage(Duration::from_secs(10)));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !hub.lineage_due(false) {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        let graph = prepared(&HashMap::from([meta("only", None, None)]), &HistoryRecords::default(), Vec::new(), Vec::new());
        hub.set_lineage(Some(crate::lineage_cache::LineageCache::new(graph)));
        let cache = request.join().unwrap().ok().unwrap();
        assert_eq!(json(Ok(cache.render(None).unwrap().to_string()))["root_id"], "only");
    }

    #[test]
    fn the_family_cache_keeps_the_eight_most_recently_used_roots() {
        let threads: HashMap<_, _> = (0..9).map(|i| meta(&format!("r{i}"), None, None)).collect();
        let cache = crate::lineage_cache::LineageCache::new(prepared(&threads, &HistoryRecords::default(), Vec::new(), Vec::new()));
        let render = |i: usize| cache.render(Some(&format!("r{i}"))).unwrap();
        let first: Vec<_> = (0..8).map(render).collect();
        assert!(Arc::ptr_eq(&first[0], &render(0)), "a hit moves r0 to the back of the queue");
        render(8); // Evicts r1, now the least recently used.
        assert!(Arc::ptr_eq(&first[0], &render(0)));
        assert!(Arc::ptr_eq(&first[7], &render(7)));
        let again = render(1);
        assert!(!Arc::ptr_eq(&first[1], &again), "r1 was rendered again");
        assert_eq!(*first[1], *again);
    }
}
