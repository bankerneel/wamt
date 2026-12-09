//! `GET /api/lineage`, built on demand like the thread drill-down: one
//! family tree (a root thread, its lineage and launch descendants and any built-in
//! subagents without threads) with recorded tokens per agent and today's
//! run segments. Tokens come from T3's own provider-turn records, which
//! cover every provider (Claude, Codex, OpenCode, Antigravity), unlike the
//! transcript aggregates behind the plate. Only ids, titles, providers,
//! models, statuses, times and token numbers ever reach the response.

use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use crate::drill::{pct_decode, valid_id};
use crate::payload::Shared;
use crate::t3::T3;
use crate::timeutil::{day_of, day_start_ms, MS_PER_DAY};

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

#[derive(Clone, Debug, Serialize)]
struct NodeOut {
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
    /// The latest known activity in Unix milliseconds, or zero if unavailable.
    last_activity: i64,
    segs: Vec<Seg>,
    kids: Vec<NodeOut>,
}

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
struct Attention<'a> {
    id: &'a str,
    root_id: &'a str,
    title: &'a str,
    provider: &'a str,
    model: Option<&'a str>,
    status: &'static str,
    doing: &'a str,
    waiting_kind: Option<&'a str>,
    since: i64,
    project: Option<&'a str>,
    path: Vec<PathEntry<'a>>,
}

#[derive(Serialize)]
struct PathEntry<'a> {
    id: &'a str,
    title: &'a str,
    status: &'static str,
    doing: &'a str,
}

#[derive(Default, Serialize)]
struct ProjectActivity {
    last_activity: i64,
    working: usize,
    waiting: usize,
}

#[derive(Serialize)]
struct Body<'a> {
    now: i64,
    day_start: i64,
    day_end: i64,
    roots: Vec<RootOut>,
    root_id: String,
    totals: Totals,
    providers: Vec<ProviderOut>,
    tree: NodeOut,
    attention: Vec<Attention<'a>>,
    projects: BTreeMap<String, ProjectActivity>,
    today_by_provider: BTreeMap<&'a str, i64>,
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
    last_activity: i64,
    since: i64,
    waiting_kind: Option<String>,
    segs: Vec<Seg>,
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

/// Builds the lineage JSON for `root` (or the most active family when None).
/// Take the worker's resolved launch links from its thread snapshot. SQLite
/// reads happen after releasing the lock, on a fresh read-only connection.
pub fn build(shared: &Mutex<Shared>, db: &Path, root: Option<&str>, now: i64) -> Result<String, LineageErr> {
    let (off, thread_snapshot) = {
        let sh = shared.lock().unwrap_or_else(|e| e.into_inner());
        (sh.off, sh.t3.as_ref().map(|t| Arc::clone(&t.threads)))
    };
    let day_start = day_start_ms(day_of(now, off), off);
    let day_end = day_start + MS_PER_DAY;

    let mut t3 = T3::open(db).map_err(|_| LineageErr::Db)?;
    t3.begin().map_err(|_| LineageErr::Db)?;
    let loaded = (|| -> rusqlite::Result<_> {
        t3.load_threads(None)?;
        let tokens = t3.lineage_tokens(day_start, day_end)?;
        let projects = t3.project_names()?;
        let active = t3.active_runs()?;
        let waiting = t3.waiting_since(0)?;
        let lanes = t3.timeline_lanes(day_start, day_end, now, usize::MAX)?;
        let subs = t3.subagents(0)?;
        Ok((tokens, projects, active, waiting, lanes, subs))
    })();
    let (tokens, projects, active, waiting, lanes, subs) = match loaded {
        Ok(v) => v,
        Err(_) => {
            t3.end();
            return Err(LineageErr::Db);
        }
    };
    let threads = std::mem::take(&mut t3.threads);
    t3.end();

    // Today segments and failed-today flags per thread.
    let mut segs_by_thread: HashMap<String, Vec<Seg>> = HashMap::new();
    let mut failed_today: HashSet<String> = HashSet::new();
    for lane in &lanes {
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
            segs.push(Seg { a: r.at, b: r.to, k });
        }
        // Failed means the last run today failed. An agent stopped once
        // and finished later is done, not failed all day.
        if let Some(last) = lane.runs.iter().max_by_key(|r| (r.to, r.at)) {
            if last.status == "failed" {
                failed_today.insert(lane.thread.clone());
            }
        }
        for w in &lane.waits {
            segs.push(Seg { a: w.at, b: w.to, k: "wait" });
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
    for (id, m) in &threads {
        let usage = tokens.get(id);
        let run = active_by_thread.get(id.as_str());
        let live = run.is_some_and(|r| r.status != "waiting");
        let request = waiting_by_thread.get(id.as_str()).copied();
        let is_waiting = request.is_some() || run.is_some_and(|r| r.status == "waiting");
        let status = status_of(live, is_waiting, failed_today.contains(id));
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
        let last_activity = m.updated.max(m.created).max(last_run).max(last_segment);
        let since = match status {
            "waiting" => request.map(|w| w.since).filter(|at| *at > 0)
                .or_else(|| segs.iter().rev().find(|s| s.k == "wait").map(|s| s.a))
                .unwrap_or(last_activity),
            "live" => run.map_or(last_activity, |r| r.started.unwrap_or(r.requested)),
            "failed" => segs.iter().rev().find(|s| s.k == "fail").map_or(last_activity, |s| s.b),
            _ => last_activity,
        };
        let launcher = thread_snapshot.as_ref()
            .and_then(|snapshot| snapshot.get(id))
            .and_then(|m| m.launcher.as_deref());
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
                last_activity,
                since,
                waiting_kind: request.map(|w| w.kind.clone()),
                segs,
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
            last_activity: s.updated.max(s.completed.unwrap_or(0)).max(s.started.unwrap_or(0)),
            since: if status == "live" { s.started.unwrap_or(s.updated) } else { s.completed.unwrap_or(s.updated) },
            waiting_kind: None,
            segs: Vec::new(),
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
        if let Some(project) = &ag.project {
            let state = projects.entry(project.clone()).or_default();
            state.last_activity = state.last_activity.max(ag.last_activity);
            state.working += usize::from(ag.status == "live");
            state.waiting += usize::from(ag.status == "waiting");
        }
        if let Some(usage) = ag.thread.as_ref().and_then(|id| tokens.get(id)).filter(|u| u.today > 0) {
            *today_by_provider.entry(ag.provider.as_str()).or_insert(0) += usage.today;
        }
    }
    let mut attention: Vec<_> = agents.values()
        .filter(|ag| ag.status != "done")
        .filter_map(|ag| {
            let mut path = Vec::new();
            let mut seen = HashSet::new();
            let mut ancestor = ag;
            while let Some(parent) = ancestor.parent.as_deref().and_then(|id| agents.get(id)) {
                if !seen.insert(parent.id.as_str()) {
                    return None;
                }
                path.push(PathEntry { id: &parent.id, title: &parent.title, status: parent.status, doing: &parent.doing });
                ancestor = parent;
            }
            path.reverse();
            Some(Attention {
                id: &ag.id,
                root_id: &ancestor.id,
                title: &ag.title,
                provider: &ag.provider,
                model: ag.model.as_deref(),
                status: ag.status,
                doing: &ag.doing,
                waiting_kind: ag.waiting_kind.as_deref(),
                since: ag.since,
                project: ag.project.as_deref(),
                path,
            })
        })
        .collect();
    attention.sort_unstable_by(|a, b| {
        let rank = |status| match status { "waiting" => 0, "failed" => 1, _ => 2 };
        rank(a.status).cmp(&rank(b.status)).then(a.since.cmp(&b.since)).then(a.id.cmp(b.id))
    });

    // Subtree sums with a cycle guard: a node already on the stack adds
    // only its own tokens, so a corrupt loop cannot spin forever.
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
        let v = subtree(id, &agents, &kids, &mut memo, &mut stack);
        sub_of.insert(id.clone(), v);
    }
    fn count_nodes(id: &str, kids: &HashMap<String, Vec<String>>, seen: &mut HashSet<String>) -> usize {
        if !seen.insert(id.to_string()) {
            return 0;
        }
        1 + kids.get(id).map(|ks| ks.iter().map(|k| count_nodes(k, kids, seen)).sum::<usize>()).unwrap_or(0)
    }
    for ks in kids.values_mut() {
        ks.sort_by(|a, b| {
            sub_of.get(b).cmp(&sub_of.get(a)).then_with(|| {
                agents.get(a).map(|x| x.title.as_str()).cmp(&agents.get(b).map(|x| x.title.as_str()))
            })
        });
    }
    roots.sort_by(|a, b| sub_of.get(b).cmp(&sub_of.get(a)).then_with(|| agents[a].title.cmp(&agents[b].title)));

    let root_id = match root {
        Some(r) => {
            if !agents.contains_key(r) {
                return Err(LineageErr::NotFound);
            }
            r.to_string()
        }
        // Default family: the one with the most agents moving right now
        // (live or waiting), then the most recorded tokens. A dormant
        // giant import should not win by bulk alone.
        None => match roots
            .iter()
            .max_by_key(|id| {
                let mut seen = HashSet::new();
                let mut moving = 0usize;
                let mut stack = vec![(*id).clone()];
                while let Some(cur) = stack.pop() {
                    if !seen.insert(cur.clone()) {
                        continue;
                    }
                    if let Some(ag) = agents.get(&cur) {
                        if ag.status == "live" || ag.status == "waiting" {
                            moving += 1;
                        }
                        if let Some(ks) = kids.get(&cur) {
                            stack.extend(ks.iter().cloned());
                        }
                    }
                }
                (moving, sub_of.get(*id).copied().unwrap_or(0))
            })
            .or_else(|| roots.first()) {
            Some(r) => r.clone(),
            None => {
                let body = Body {
                    now,
                    day_start,
                    day_end,
                    roots: Vec::new(),
                    root_id: String::new(),
                    totals: Totals { agents: 0, tokens: 0, live: 0, waiting: 0, failed: 0 },
                    providers: Vec::new(),
                    attention,
                    projects,
                    today_by_provider,
                    tree: NodeOut {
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
                        last_activity: 0,
                        segs: Vec::new(),
                        kids: Vec::new(),
                    },
                };
                return Ok(serde_json::to_string(&body).unwrap_or_else(|_| "{}".into()));
            }
        },
    };

    fn build_out(
        id: &str,
        agents: &HashMap<String, Ag>,
        kids: &HashMap<String, Vec<String>>,
        sub_of: &HashMap<String, i64>,
        stack: &mut HashSet<String>,
    ) -> Option<NodeOut> {
        let ag = agents.get(id)?;
        if !stack.insert(id.to_string()) {
            return None;
        }
        let mut child_outs = Vec::new();
        if let Some(ks) = kids.get(id) {
            for k in ks {
                if let Some(c) = build_out(k, agents, kids, sub_of, stack) {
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
            subtree: sub_of.get(id).copied().unwrap_or(ag.own),
            turns: ag.turns,
            unavailable: ag.unavailable,
            status: ag.status,
            doing: ag.doing.clone(),
            last_activity: ag.last_activity,
            segs: ag.segs.clone(),
            kids: child_outs,
        })
    }
    let mut build_stack: HashSet<String> = HashSet::new();
    let tree = build_out(&root_id, &agents, &kids, &sub_of, &mut build_stack).ok_or(LineageErr::NotFound)?;

    // Totals and provider rollup over the selected tree only.
    fn flatten<'a>(n: &'a NodeOut, out: &mut Vec<&'a NodeOut>) {
        out.push(n);
        for k in &n.kids {
            flatten(k, out);
        }
    }
    let mut flat: Vec<&NodeOut> = Vec::new();
    flatten(&tree, &mut flat);
    let mut prov_map: HashMap<(String, Option<String>), (i64, usize)> = HashMap::new();
    for n in &flat {
        let e = prov_map.entry((n.provider.clone(), n.instance.clone())).or_default();
        e.0 += n.own;
        e.1 += 1;
    }
    let mut providers: Vec<ProviderOut> = prov_map
        .into_iter()
        .map(|((provider, instance), (tokens, agents))| ProviderOut { provider, instance, tokens, agents })
        .collect();
    providers.sort_by(|a, b| b.tokens.cmp(&a.tokens).then(a.provider.cmp(&b.provider)));

    let roots_out: Vec<RootOut> = roots
        .iter()
        .filter_map(|id| {
            let ag = agents.get(id)?;
            let mut seen = HashSet::new();
            Some(RootOut {
                id: id.clone(),
                title: ag.title.clone(),
                project: ag.project.clone(),
                provider: ag.provider.clone(),
                model: ag.model.clone(),
                agents: count_nodes(id, &kids, &mut seen),
                tokens: sub_of.get(id).copied().unwrap_or(0),
            })
        })
        .collect();

    let body = Body {
        now,
        day_start,
        day_end,
        roots: roots_out,
        root_id: root_id.clone(),
        totals: Totals {
            agents: flat.len(),
            tokens: tree.subtree,
            live: flat.iter().filter(|n| n.status == "live").count(),
            waiting: flat.iter().filter(|n| n.status == "waiting").count(),
            failed: flat.iter().filter(|n| n.status == "failed").count(),
        },
        providers,
        tree,
        attention,
        projects,
        today_by_provider,
    };
    Ok(serde_json::to_string(&body).unwrap_or_else(|_| "{}".into()))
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
}
