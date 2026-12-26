//! Control mode: the opt-in way to act on T3 from the dashboard.
//!
//! Off by default. `wamt control on`, in a terminal, pairs WAMT with T3 and
//! lets one browser act; no page can switch it on. Then every action takes
//! two requests: `prepare` looks the target up and answers with what will
//! happen and a single-use ticket, `confirm` sends exactly that. See
//! docs/control-mode.md for the threats this is built against.
//!
//! While it is off this module refuses every action and opens no connection.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::t3::{LaunchProject, T3};
use crate::t3link::{self, Fail, Link};
use crate::timeutil::{iso_ms, now_ms};

/// How long a person has to confirm what they were shown.
const TICKET_LIFE: Duration = Duration::from_secs(60);
const MAX_TICKETS: usize = 32;
/// How long the link printed by `wamt control on` works, once.
const LINK_LIFE_MS: i64 = 10 * 60 * 1000;
const MAX_BROWSERS: usize = 8;
/// Longest request text shown. A longer one can only be allowed in T3.
const MAX_REQUEST_CHARS: usize = 20_000;
const MAX_TASK_CHARS: usize = 8_000;
const MAX_LOG: u64 = 1024 * 1024;

/// Everything control mode keeps on disk, readable by this user only.
#[derive(Serialize, Deserialize, Clone, Default)]
struct Saved {
    /// Where T3 answered when pairing; its running server's file wins.
    origin: String,
    /// The paired T3's id. The token goes to no other server.
    environment: String,
    token: String,
    expires_at: i64,
    /// Keys of the browsers that may act.
    #[serde(default)]
    browsers: Vec<String>,
    /// The one-time browser link not used yet.
    #[serde(default)]
    link: Option<PendingLink>,
}

#[derive(Serialize, Deserialize, Clone)]
struct PendingLink {
    code: String,
    expires_at: i64,
}

/// The parts of an HTTP request the gate judges.
#[derive(Default)]
pub struct Ask {
    pub post: bool,
    pub path: String,
    pub host: String,
    pub origin: Option<String>,
    pub fetch_site: Option<String>,
    pub content_type: Option<String>,
    pub key: Option<String>,
}

/// An answer for the page: an HTTP status and a JSON body.
pub struct Reply {
    pub status: &'static str,
    pub body: Value,
}

fn ok(body: Value) -> Reply {
    Reply { status: "200 OK", body }
}

fn no(code: &str) -> Reply {
    let status = match code {
        "forbidden" | "off" | "locked" | "link_used" => "403 Forbidden",
        "bad_request" => "400 Bad Request",
        "not_found" => "404 Not Found",
        "t3_down" | "t3_old" | "unpaired" | "busy" | "audit" => "503 Service Unavailable",
        "refused" | "no_answer" => "502 Bad Gateway",
        _ => "409 Conflict",
    };
    Reply { status, body: json!({ "error": code }) }
}

/// What a ticket does when confirmed. It is fixed when the ticket is made:
/// `confirm` accepts nothing but the ticket and the button pressed.
#[derive(Clone)]
enum Action {
    Stop { thread: String, run: String },
    Answer { thread: String, request: String, item: String, shown: Value, can_allow: bool },
    Launch { project: String, text: String, model: Value, worktree: bool },
}

struct Ticket {
    action: Action,
    /// The browser that asked. Another one cannot confirm it.
    key: String,
    made: Instant,
    used: bool,
}

pub struct Control {
    dir: PathBuf,
    t3_db: PathBuf,
    port: u16,
    /// The listener is on loopback. Control mode refuses to act otherwise.
    loopback: bool,
    tickets: Mutex<HashMap<String, Ticket>>,
    /// Held while an action is sent, so two never overlap, and while the
    /// saved file changes.
    sending: Mutex<()>,
    file: Mutex<()>,
}

fn held<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 32 random bytes as hex.
fn secret() -> std::io::Result<String> {
    let mut b = [0u8; 32];
    crate::sys::random(&mut b)?;
    Ok(b.iter().map(|b| format!("{b:02x}")).collect())
}

/// Compares without stopping at the first difference.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

/// Tells one state folder from another without giving its path away. The
/// command line compares it, so it never pairs in a folder nobody reads.
fn folder_mark(dir: &Path) -> String {
    use std::hash::{Hash, Hasher};
    let full = std::fs::canonicalize(dir).or_else(|_| std::path::absolute(dir)).unwrap_or_else(|_| dir.to_path_buf());
    let mut h = std::collections::hash_map::DefaultHasher::new();
    full.hash(&mut h);
    format!("{:016x}", h.finish())
}

fn saved_path(dir: &Path) -> PathBuf {
    dir.join("control.json")
}

fn load(dir: &Path) -> Option<Saved> {
    crate::state::load::<Saved>(&saved_path(dir)).filter(|s| !s.token.is_empty() && !s.environment.is_empty())
}

/// Opens a file only this user can read, whatever the umask says.
fn private(path: &Path, append: bool) -> std::io::Result<std::fs::File> {
    let mut o = std::fs::OpenOptions::new();
    o.create(true).append(append);
    if !append {
        o.write(true).truncate(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let f = o.open(path)?;
    // The mode above only applies to a new file.
    #[cfg(unix)]
    f.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    Ok(f)
}

fn save(dir: &Path, s: &Saved) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join("control.json.tmp");
    let mut f = private(&tmp, false)?;
    f.write_all(&serde_json::to_vec(s).map_err(std::io::Error::other)?)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, saved_path(dir))
}

fn log_path(dir: &Path) -> PathBuf {
    dir.join("control-log.jsonl")
}

/// Adds a line to the audit log. Ids, kinds and results only: never a title,
/// request text or task text.
fn audit(dir: &Path, mut entry: Value) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = log_path(dir);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_LOG) {
        std::fs::rename(&path, dir.join("control-log.old.jsonl"))?;
    }
    if let Some(o) = entry.as_object_mut() {
        o.insert("at".into(), iso_ms(now_ms()).into());
    }
    let mut f = private(&path, true)?;
    f.write_all(format!("{entry}\n").as_bytes())?;
    f.sync_data()
}

fn fail_code(f: &Fail) -> &'static str {
    match f {
        Fail::Down => "t3_down",
        Fail::Old => "t3_old",
        Fail::Unpaired => "unpaired",
        Fail::Refused(_) => "refused",
        Fail::NoAnswer => "no_answer",
    }
}

impl Control {
    pub fn new(dir: PathBuf, t3_db: PathBuf, listener: Option<SocketAddr>) -> Control {
        Control {
            dir,
            t3_db,
            port: listener.map_or(0, |a| a.port()),
            loopback: listener.is_some_and(|a| a.ip().is_loopback()),
            tickets: Mutex::default(),
            sending: Mutex::default(),
            file: Mutex::default(),
        }
    }

    pub fn is_path(path: &str) -> bool {
        path == "/api/control" || path.starts_with("/api/control/")
    }

    /// Whether a request may reach control mode at all: from this machine,
    /// to a loopback name with our port, and from our own page. A page on
    /// another site fails here even with a stolen key.
    fn gate(&self, ask: &Ask, peer: Option<SocketAddr>) -> bool {
        let own = [format!("127.0.0.1:{}", self.port), format!("localhost:{}", self.port), format!("[::1]:{}", self.port)];
        let from_here = self.loopback && peer.is_some_and(|p| p.ip().is_loopback());
        // WAMT_ALLOW_HOSTS is for reading and does not count here.
        let host = own.contains(&ask.host);
        let origin = match &ask.origin {
            Some(o) => *o == format!("http://{}", ask.host),
            // Browsers send Origin with every POST; a GET may lack it.
            None => !ask.post,
        };
        let site = ask.fetch_site.as_deref().is_none_or(|s| s == "same-origin");
        // JSON is not a type a form can send, so a cross-site page would
        // need a CORS answer, and none is ever given.
        let json = !ask.post || ask.content_type.as_deref().is_some_and(|c| c.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"));
        from_here && host && origin && site && json
    }

    pub fn answer(&self, ask: &Ask, peer: Option<SocketAddr>, body: &[u8]) -> Reply {
        if !self.gate(ask, peer) {
            // The page asks this on every load, also in a container.
            let quiet = !ask.post && ask.path == "/api/control" && !self.loopback;
            return if quiet { ok(json!({ "mode": "unavailable" })) } else { no("forbidden") };
        }
        let mode = |m: &str| ok(json!({ "mode": m, "folder": folder_mark(&self.dir) }));
        let saved = load(&self.dir);
        let key = ask.key.as_deref().unwrap_or("");
        let known = saved.as_ref().is_some_and(|s| s.browsers.iter().any(|k| same(k, key)));
        if !ask.post {
            return match (ask.path.as_str(), saved, known) {
                ("/api/control", None, _) => mode("off"),
                ("/api/control", Some(_), false) => mode("locked"),
                ("/api/control", Some(_), true) => mode("ready"),
                _ => no("not_found"),
            };
        }
        let Ok(req) = serde_json::from_slice::<Value>(body) else { return no("bad_request") };
        if ask.path == "/api/control/unlock" {
            return self.unlock(req["code"].as_str().unwrap_or(""));
        }
        let Some(saved) = saved else { return no("off") };
        if !known {
            return no("locked");
        }
        let done = match ask.path.as_str() {
            "/api/control/prepare" => self.prepare(&saved, key, &req),
            "/api/control/options" => self.options(),
            "/api/control/confirm" => self.confirm(key, &req),
            "/api/control/forget" => self.forget(key),
            _ => Err("not_found"),
        };
        done.map_or_else(no, ok)
    }

    /// Swaps the one-time link for this browser's own key.
    fn unlock(&self, code: &str) -> Reply {
        let _file = held(&self.file);
        let Some(mut s) = load(&self.dir) else { return no("off") };
        let good = s.link.as_ref().is_some_and(|l| l.expires_at > now_ms() && same(&l.code, code));
        if !good {
            return no("link_used");
        }
        s.link = None;
        let Ok(key) = secret() else { return no("audit") };
        s.browsers.push(key.clone());
        let extra = s.browsers.len().saturating_sub(MAX_BROWSERS);
        s.browsers.drain(..extra);
        if audit(&self.dir, json!({ "event": "browser added" })).is_err() || save(&self.dir, &s).is_err() {
            return no("audit");
        }
        ok(json!({ "key": key }))
    }

    fn forget(&self, key: &str) -> Result<Value, &'static str> {
        let _file = held(&self.file);
        let mut s = load(&self.dir).ok_or("off")?;
        s.browsers.retain(|k| !same(k, key));
        save(&self.dir, &s).map_err(|_| "audit")?;
        held(&self.tickets).retain(|_, t| t.key != key);
        let _ = audit(&self.dir, json!({ "event": "browser removed" }));
        Ok(json!({ "result": "forgotten" }))
    }

    fn t3(&self) -> Result<T3, &'static str> {
        T3::open(&self.t3_db).map_err(|_| "t3_down")
    }

    fn link(&self, s: &Saved) -> Result<Link, Fail> {
        if s.expires_at <= now_ms() {
            return Err(Fail::Unpaired);
        }
        // The database on the page and the T3 being told must be the same one.
        if crate::t3::environment_id(&self.t3_db).is_some_and(|id| id != s.environment) {
            return Err(Fail::Unpaired);
        }
        let origin = t3link::running_origin(&self.t3_db).unwrap_or_else(|| s.origin.clone());
        Link::open(&origin, &s.environment, &s.token)
    }

    fn ticket(&self, key: &str, action: Action) -> Result<String, &'static str> {
        let id = secret().map_err(|_| "audit")?;
        let mut all = held(&self.tickets);
        all.retain(|_, t| t.made.elapsed() < TICKET_LIFE);
        if all.len() >= MAX_TICKETS {
            let oldest = all.iter().min_by_key(|(_, t)| t.made).map(|(k, _)| k.clone());
            oldest.map(|k| all.remove(&k));
        }
        all.insert(id.clone(), Ticket { action, key: key.into(), made: Instant::now(), used: false });
        Ok(id)
    }

    fn prepare(&self, saved: &Saved, key: &str, req: &Value) -> Result<Value, &'static str> {
        let text = |k: &str| req[k].as_str().filter(|s| !s.is_empty() && s.len() <= 1024).ok_or("bad_request");
        let read = |_| "t3_down";
        match req["action"].as_str() {
            Some("stop") => {
                let thread = text("thread")?;
                let t3 = self.t3()?;
                let (title, project) = t3.agent_name(thread).map_err(read)?.ok_or("not_found")?;
                let (run, since) = t3.live_run(thread).map_err(read)?.ok_or("finished")?;
                let helpers = t3.live_helpers(thread).map_err(read)?;
                let ticket = self.ticket(key, Action::Stop { thread: thread.into(), run })?;
                Ok(json!({ "ticket": ticket, "action": "stop", "agent": { "title": title, "project": project }, "helpers": helpers, "since": since }))
            }
            Some("approval") => {
                let thread = text("thread")?;
                let t3 = self.t3()?;
                let (title, project) = t3.agent_name(thread).map_err(read)?.ok_or("not_found")?;
                let wait = t3.pending_approval(thread).map_err(read)?.ok_or("answered")?;
                drop(t3);
                let mut link = self.link(saved).map_err(|f| fail_code(&f))?;
                let item = approval_item(&mut link, thread, &wait.item, &wait.request)?;
                let mut view = approval_view(&item);
                let ticket = self.ticket(key, Action::Answer {
                    thread: thread.into(),
                    request: wait.request,
                    item: wait.item,
                    can_allow: view["can_allow"] == true,
                    shown: item,
                })?;
                let more = json!({ "ticket": ticket, "action": "approval", "agent": { "title": title, "project": project }, "since": wait.since });
                if let (Some(v), Value::Object(more)) = (view.as_object_mut(), more) {
                    v.extend(more);
                }
                Ok(view)
            }
            Some("launch") => {
                let project = text("project")?;
                let task = req["text"].as_str().map(str::trim).filter(|t| !t.is_empty() && t.chars().count() <= MAX_TASK_CHARS).ok_or("bad_request")?;
                let p = self.t3()?.launch_projects().map_err(read)?.into_iter().find(|p| p.id == project).ok_or("not_found")?;
                let model = p.model.clone().ok_or("not_found")?;
                let label = model_label(&p);
                let ticket = self.ticket(key, Action::Launch { project: p.id.clone(), text: task.into(), model, worktree: p.worktree })?;
                Ok(json!({ "ticket": ticket, "action": "launch", "project": { "id": p.id, "title": p.title }, "model": label, "worktree": p.worktree }))
            }
            _ => Err("bad_request"),
        }
    }

    fn options(&self) -> Result<Value, &'static str> {
        let all = self.t3()?.launch_projects().map_err(|_| "t3_down")?;
        let projects: Vec<Value> = all.iter().map(|p| json!({ "id": p.id, "title": p.title, "model": model_label(p) })).collect();
        Ok(json!({ "projects": projects }))
    }

    fn confirm(&self, key: &str, req: &Value) -> Result<Value, &'static str> {
        let id = req["ticket"].as_str().ok_or("bad_request")?;
        let decision = req["decision"].as_str().ok_or("bad_request")?;
        // One action at a time: a second press while the first is on its way
        // is turned away without spending its ticket.
        let _one = match self.sending.try_lock() {
            Ok(g) => g,
            Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return Err("busy"),
        };
        let action = {
            let mut all = held(&self.tickets);
            all.retain(|_, t| t.made.elapsed() < TICKET_LIFE);
            let t = all.get_mut(id).filter(|t| same(&t.key, key)).ok_or("expired")?;
            if t.used {
                return Err("used");
            }
            let fits = match &t.action {
                Action::Stop { .. } => decision == "stop",
                Action::Answer { can_allow, .. } => decision == "decline" || decision == "accept" && *can_allow,
                Action::Launch { .. } => decision == "start",
            };
            if !fits {
                return Err("bad_request");
            }
            // Spent before anything is sent, so no path can send it twice.
            t.used = true;
            t.action.clone()
        };
        // Read again: `wamt control off` may have run since.
        let saved = load(&self.dir).ok_or("off")?;
        let mut line = match &action {
            Action::Stop { thread, run } => json!({ "event": "stop", "thread": thread, "run": run }),
            Action::Answer { thread, request, shown, .. } => {
                json!({ "event": "approval", "thread": thread, "request": request, "kind": shown["requestKind"], "decision": decision })
            }
            Action::Launch { project, .. } => json!({ "event": "launch", "project": project }),
        };
        line["id"] = id[..12].into();
        line["result"] = "sending".into();
        audit(&self.dir, line.clone()).map_err(|_| "audit")?;
        let sent = self.send(&saved, id, &action, decision);
        line["result"] = match &sent {
            Ok(_) => "sent",
            Err(code) => code,
        }
        .into();
        if let Err(e) = audit(&self.dir, line) {
            crate::log(format!("control log: cannot record a result: {e}"));
        }
        sent
    }

    /// Checks the target once more, then sends the one command. T3 drops a
    /// repeated `commandId`, so even a resent frame acts once.
    fn send(&self, saved: &Saved, id: &str, action: &Action, decision: &str) -> Result<Value, &'static str> {
        let code = |f: Fail| {
            if let Fail::Refused(why) = &f {
                let why: String = why.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
                crate::log(format!("control: T3 refused {}: {why}", &id[..12]));
            }
            fail_code(&f)
        };
        let command = format!("wamt-{id}");
        match action {
            Action::Stop { thread, run } => {
                match self.t3()?.live_run(thread).map_err(|_| "t3_down")? {
                    None => return Err("finished"),
                    Some((now, _)) if now != *run => return Err("changed"),
                    Some(_) => {}
                }
                let mut link = self.link(saved).map_err(code)?;
                link.call("orchestration.dispatchCommand", &json!({ "type": "thread.stop", "commandId": command, "threadId": thread })).map_err(code)?;
                Ok(json!({ "result": "sent" }))
            }
            Action::Answer { thread, request, item, shown, .. } => {
                let mut link = self.link(saved).map_err(code)?;
                let now = approval_item(&mut link, thread, item, request)?;
                if approval_view(&now) != approval_view(shown) {
                    return Err("changed");
                }
                let answer = json!({ "type": "runtime-request.respond", "commandId": command, "threadId": thread, "requestId": request, "decision": decision });
                link.call("orchestration.dispatchCommand", &answer).map_err(code)?;
                Ok(json!({ "result": "sent" }))
            }
            Action::Launch { project, text, model, worktree } => {
                let mut link = self.link(saved).map_err(code)?;
                // T3 needs a base for a worktree: what the project has checked out.
                let place = if *worktree { json!({ "type": "worktree", "baseRef": "HEAD" }) } else { json!({ "type": "root" }) };
                let launch = json!({
                    "commandId": command,
                    "projectId": project,
                    "title": task_title(text),
                    "generateTitle": true,
                    "modelSelection": model,
                    // Always the mode that asks first. T3 is where to widen it.
                    "runtimeMode": "approval-required",
                    "interactionMode": "default",
                    "workspaceStrategy": place,
                    "initialMessage": { "text": text, "attachments": [] },
                });
                link.call("orchestration.launchThread", &launch).map_err(code)?;
                Ok(json!({ "result": "sent" }))
            }
        }
    }
}

/// The live approval record from T3, if it still waits for an answer.
fn approval_item(link: &mut Link, thread: &str, item: &str, request: &str) -> Result<Value, &'static str> {
    let v = link.call("orchestration.getTurnItem", &json!({ "threadId": thread, "itemId": item })).map_err(|f| match f {
        // Only a read so far: nothing can have gone through.
        Fail::NoAnswer => "t3_down",
        f => fail_code(&f),
    })?;
    let v = &v["item"];
    if v["type"] != "approval_request" || v["requestId"] != request {
        return Err("not_found");
    }
    if v["status"] != "waiting" && v["status"] != "pending" {
        return Err("answered");
    }
    Ok(v.clone())
}

/// What the page shows for an approval, and whether it may be allowed here.
fn approval_view(item: &Value) -> Value {
    let text = item["prompt"].as_str().filter(|t| !t.trim().is_empty());
    let options = item["options"].as_array();
    let accept = options.and_then(|o| o.iter().find(|o| o["decision"] == "accept"));
    let why_not = if options.is_some_and(|o| !o.is_empty()) && accept.is_none() || !item["pushHooks"].is_null() {
        // T3 shows push hooks and custom answers in a way of its own.
        Some("unsupported")
    } else if let Some(t) = text {
        (t.chars().count() > MAX_REQUEST_CHARS).then_some("too_long")
    } else {
        Some("missing")
    };
    let clip = |v: &Value| v.as_str().map(|s| s.chars().take(MAX_REQUEST_CHARS).collect::<String>());
    json!({
        "kind": item["requestKind"],
        "text": clip(&item["prompt"]),
        "reason": clip(&item["reason"]),
        "app": clip(&item["appName"]),
        "warning": accept.and_then(|o| clip(&o["warning"])),
        "can_allow": why_not.is_none(),
        "why_not": why_not,
    })
}

fn model_label(p: &LaunchProject) -> Option<String> {
    p.model.as_ref()?["model"].as_str().map(str::to_string)
}

/// The first line of a task, short enough for a title.
fn task_title(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("New task");
    let mut title: String = line.chars().take(80).collect();
    if line.chars().count() > 80 {
        title.push_str("...");
    }
    title
}

const USAGE: &str = "Usage: wamt control on | link | status | log | off

  on      pair with T3 Code and let one browser act on your agents
  link    print a new one-time link for another browser
  status  say whether control mode is on
  log     print the last actions
  off     forget the pairing and every browser";

/// What the command line needs to know about the dashboard's settings.
pub struct Place {
    pub dir: PathBuf,
    pub t3_db: PathBuf,
    pub bind: String,
}

/// `wamt control ...`. Returns the exit code.
pub fn cli(args: &[String], at: &Place) -> i32 {
    let done = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["on"] => turn_on(at),
        ["link"] => new_link(at),
        ["status"] => status(at),
        ["log"] => print_log(at),
        ["off"] => turn_off(at),
        _ => {
            println!("{USAGE}");
            return 2;
        }
    };
    match done {
        Ok(()) => 0,
        Err(why) => {
            eprintln!("{why}");
            1
        }
    }
}

/// The dashboard's own address, if it is one control mode works on.
fn dashboard(at: &Place) -> Result<SocketAddr, String> {
    let addr = at.bind.replace("localhost:", "127.0.0.1:").parse::<SocketAddr>().ok();
    addr.filter(|a| a.ip().is_loopback()).ok_or_else(|| {
        format!("Control mode only works when WAMT listens on this machine alone. WAMT_BIND is {}.", at.bind)
    })
}

/// Stops before anything is asked when the running dashboard would never see
/// what this command writes. `Ok(false)`: no dashboard is there to ask.
fn same_folder(at: &Place, here: SocketAddr) -> Result<bool, String> {
    let _ = std::fs::create_dir_all(&at.dir);
    match t3link::dashboard_folder(here) {
        Some(mark) if mark != folder_mark(&at.dir) => Err(format!(
            "The WAMT running at http://{here} keeps its files in another folder than {}.\nThe first line of its log names that folder. Set WAMT_STATE to it and run this again.",
            std::path::absolute(&at.dir).unwrap_or_else(|_| at.dir.clone()).display()
        )),
        mark => Ok(mark.is_some()),
    }
}

fn turn_on(at: &Place) -> Result<(), String> {
    let here = dashboard(at)?;
    let running = same_folder(at, here)?;
    println!(
        "Control mode lets the dashboard stop T3 agents, answer their approvals and start tasks.
Every action asks you first, and you can turn it off with: wamt control off

1. In T3 Code, open Settings, then Sharing & access, and choose Create link.
   Or run: t3 auth pairing create --scope orchestration:read --scope orchestration:operate
2. Paste the link or the code here and press Enter. It works once, for a few minutes."
    );
    print!("> ");
    let _ = std::io::stdout().flush();
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).map_err(|e| format!("Cannot read the code: {e}"))?;
    let (origin, code) = pairing_input(&line).ok_or("That is not a T3 pairing link or code. Nothing was changed.")?;
    let origin = t3link::running_origin(&at.t3_db)
        .or(origin)
        .ok_or("T3 Code is not running on this machine, or listens on another address. Start it and try again.")?;
    let addr = t3link::loopback_addr(&origin).ok_or("Control mode only pairs with T3 Code on this machine.")?;
    let env = t3link::environment(addr).map_err(|f| match f {
        Fail::Old => "This T3 Code version is too old for control mode. Update it and try again.".to_string(),
        _ => format!("T3 Code does not answer at {origin}. Start it and try again."),
    })?;
    // The dashboard's agents and the paired T3 must be the same ones.
    if crate::t3::environment_id(&at.t3_db).is_some_and(|id| id != env.id) {
        return Err("The T3 Code at that address is not the one this dashboard reads. Nothing was changed.".into());
    }
    let grant = t3link::pair(addr, &code).map_err(|f| match f {
        Fail::Unpaired => "T3 did not accept that code. It may be used or expired: create a new one and try again.".to_string(),
        Fail::Refused(why) => format!("T3 refused to pair: {why}."),
        _ => "T3 did not answer. Try again with a new code.".to_string(),
    })?;
    let expires_at = now_ms().saturating_add(grant.expires_in_s.saturating_mul(1000));
    let link = pending_link()?;
    let saved = Saved { origin, environment: env.id, token: grant.token, expires_at, browsers: vec![], link: Some(link.clone()) };
    let write = |e: std::io::Error| format!("Cannot write to {}: {e}", at.dir.display());
    audit(&at.dir, json!({ "event": "paired" })).map_err(write)?;
    save(&at.dir, &saved).map_err(write)?;
    println!("\nPaired with T3 Code {} until {}.", env.version, &iso_ms(expires_at)[..10]);
    show_link(here, running, &link);
    Ok(())
}

/// Takes a T3 pairing link (`http://.../pair#token=CODE`, also with the code
/// in the query) or a bare code.
fn pairing_input(line: &str) -> Option<(Option<String>, String)> {
    let line = line.trim();
    let plain = |c: &str| !c.is_empty() && c.len() <= 512 && c.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~'));
    if let Some(at) = line.find("token=") {
        let code = line[at + 6..].split(['&', '#']).next().unwrap_or("");
        let after = line.find("://")? + 3;
        let end = line[after..].find(['/', '?', '#']).map_or(line.len(), |i| after + i);
        let origin = line[..end].to_string();
        let origin = t3link::loopback_addr(&origin).map(|_| origin);
        return plain(code).then(|| (origin, code.to_string()));
    }
    plain(line).then(|| (None, line.to_string()))
}

fn pending_link() -> Result<PendingLink, String> {
    let code = secret().map_err(|e| format!("No secure random numbers: {e}"))?;
    Ok(PendingLink { code, expires_at: now_ms() + LINK_LIFE_MS })
}

fn show_link(here: SocketAddr, running: bool, link: &PendingLink) {
    println!(
        "\nOpen this link in the browser that should have the buttons. It works once, for 10 minutes:\n\n  http://{here}/#control={}\n\nOther browsers and programs can still only watch.",
        link.code
    );
    if !running {
        println!("\nNote: no WAMT with control mode answers at http://{here} yet. Start or update it before you open the link.");
    }
}

const IS_OFF: &str = "Control mode is off. Turn it on with: wamt control on";

fn new_link(at: &Place) -> Result<(), String> {
    let here = dashboard(at)?;
    let running = same_folder(at, here)?;
    let mut saved = load(&at.dir).ok_or(IS_OFF)?;
    let link = pending_link()?;
    saved.link = Some(link.clone());
    save(&at.dir, &saved).map_err(|e| format!("Cannot write to {}: {e}", at.dir.display()))?;
    show_link(here, running, &link);
    Ok(())
}

fn status(at: &Place) -> Result<(), String> {
    let Some(s) = load(&at.dir) else {
        println!("{IS_OFF}");
        return Ok(());
    };
    let n = s.browsers.len();
    if s.expires_at <= now_ms() {
        println!("Control mode is on, but the pairing with T3 ended {}. Pair again with: wamt control on", &iso_ms(s.expires_at)[..10]);
    } else {
        println!("Control mode is on for {n} browser{}, paired with T3 until {}.", if n == 1 { "" } else { "s" }, &iso_ms(s.expires_at)[..10]);
    }
    println!("Turn it off with: wamt control off");
    Ok(())
}

fn print_log(at: &Place) -> Result<(), String> {
    let text = std::fs::read_to_string(log_path(&at.dir)).unwrap_or_default();
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        println!("No actions yet.");
    }
    for l in &lines[lines.len().saturating_sub(40)..] {
        println!("{l}");
    }
    Ok(())
}

fn turn_off(at: &Place) -> Result<(), String> {
    let was_on = saved_path(&at.dir).exists();
    if was_on {
        std::fs::remove_file(saved_path(&at.dir)).map_err(|e| format!("Cannot remove {}: {e}", saved_path(&at.dir).display()))?;
        let _ = audit(&at.dir, json!({ "event": "off" }));
    }
    println!(
        "Control mode is {}. WAMT only watches.{}",
        if was_on { "off now" } else { "already off" },
        if was_on { "\nTo end the pairing on T3's side too, open Settings, then Sharing & access in T3 Code, and revoke WAMT." } else { "" }
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::t3link::fake::Fake;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const THREAD: &str = "thread:one";
    const PEER: &str = "127.0.0.1:50000";

    struct Lab {
        dir: PathBuf,
        control: Control,
        t3: Fake,
    }

    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// A T3 with one agent that waits for an approval, a dashboard paired
    /// with it, and one browser that may act.
    fn lab() -> (Lab, String) {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("sb-control-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("t3")).unwrap();
        let db = dir.join("t3/statev2.sqlite");
        rusqlite::Connection::open(&db)
            .unwrap()
            .execute_batch(
                "CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json);
                 CREATE TABLE projection_projects (project_id, title, default_thread_env_mode, default_model_selection_json, deleted_at, archived_at);
                 CREATE TABLE orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at);
                 CREATE TABLE orchestration_v2_projection_subagents (subagent_id, thread_id, child_thread_id, status);
                 CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at);
                 CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id, thread_id, node_id, type);
                 INSERT INTO projection_projects VALUES ('p1','Garden',NULL,NULL,NULL,NULL), ('p2','Empty','worktree',NULL,NULL,NULL), ('p3','Gone',NULL,NULL,'2026-11-17T09:00:00.000Z',NULL);
                 INSERT INTO orchestration_v2_projection_threads VALUES
                   ('thread:one','p1','Water the plants','2026-11-17T09:00:00.000Z','2026-11-17T09:00:00.000Z',NULL,'{\"modelSelection\":{\"instanceId\":\"codex\",\"model\":\"m-1\"},\"lineage\":{\"parentThreadId\":null}}'),
                   ('thread:kid','p1','Fill the can','2026-11-17T09:01:00.000Z','2026-11-17T09:01:00.000Z',NULL,'{\"modelSelection\":{\"model\":\"m-2\"},\"lineage\":{\"parentThreadId\":\"thread:one\"}}');
                 INSERT INTO orchestration_v2_projection_runs VALUES ('run:1','thread:one',1,'completed','2026-11-17T09:00:00.000Z'), ('run:2','thread:one',2,'running','2026-11-17T09:05:00.000Z');
                 INSERT INTO orchestration_v2_projection_subagents VALUES ('s1','thread:one','thread:kid','running'), ('s2','thread:kid',NULL,'running'), ('s3','thread:one',NULL,'completed');
                 INSERT INTO orchestration_v2_projection_runtime_requests VALUES
                   ('req:0','thread:one','node:0','command','resolved','2026-11-17T09:05:30.000Z'),
                   ('req:1','thread:one','node:1','command','pending','2026-11-17T09:06:00.000Z');
                 INSERT INTO orchestration_v2_projection_turn_items VALUES ('item:0','thread:one','node:0','approval_request'), ('item:1','thread:one','node:1','approval_request');",
            )
            .unwrap();
        std::fs::write(dir.join("t3/environment-id"), "env-1").unwrap();
        let t3 = Fake::start("env-1");
        t3.set_item(item("rm -r build"));
        let saved = Saved {
            origin: t3.origin(),
            environment: "env-1".into(),
            token: "token-1".into(),
            expires_at: now_ms() + 60_000,
            browsers: vec![],
            link: Some(PendingLink { code: "one-time".into(), expires_at: now_ms() + 60_000 }),
        };
        save(&dir, &saved).unwrap();
        let control = Control::new(dir.clone(), db, "127.0.0.1:7317".parse().ok());
        let lab = Lab { dir, control, t3 };
        let (status, body) = lab.post("unlock", json!({ "code": "one-time" }), "");
        assert_eq!(status, "200 OK");
        let key = body["key"].as_str().unwrap().to_string();
        assert_eq!(key.len(), 64);
        (lab, key)
    }

    fn item(prompt: &str) -> Value {
        json!({ "id": "item:1", "type": "approval_request", "requestId": "req:1", "requestKind": "command", "status": "waiting", "prompt": prompt })
    }

    fn ask(path: &str, key: &str) -> Ask {
        Ask {
            post: true,
            path: format!("/api/control/{path}"),
            host: "127.0.0.1:7317".into(),
            origin: Some("http://127.0.0.1:7317".into()),
            fetch_site: Some("same-origin".into()),
            content_type: Some("application/json".into()),
            key: Some(key.into()),
        }
    }

    impl Lab {
        fn post(&self, path: &str, body: Value, key: &str) -> (&'static str, Value) {
            let r = self.control.answer(&ask(path, key), PEER.parse().ok(), body.to_string().as_bytes());
            (r.status, r.body)
        }
        fn code(&self, path: &str, body: Value, key: &str) -> String {
            let (status, body) = self.post(path, body, key);
            assert_ne!(status, "200 OK", "{body}");
            body["error"].as_str().unwrap().to_string()
        }
        fn prepare(&self, body: Value, key: &str) -> Value {
            let (status, body) = self.post("prepare", body, key);
            assert_eq!(status, "200 OK", "{body}");
            body
        }
        fn sql(&self, q: &str) {
            rusqlite::Connection::open(self.dir.join("t3/statev2.sqlite")).unwrap().execute_batch(q).unwrap();
        }
        fn change(&self, f: impl Fn(&mut Saved)) {
            let mut s = load(&self.dir).unwrap();
            f(&mut s);
            save(&self.dir, &s).unwrap();
        }
        fn log(&self) -> String {
            std::fs::read_to_string(log_path(&self.dir)).unwrap_or_default()
        }
    }

    fn approval() -> Value {
        json!({ "action": "approval", "thread": THREAD })
    }
    fn stop() -> Value {
        json!({ "action": "stop", "thread": THREAD })
    }
    fn press(p: &Value, decision: &str) -> Value {
        json!({ "ticket": p["ticket"], "decision": decision })
    }

    #[test]
    fn only_our_own_page_on_this_machine_gets_through() {
        let (lab, key) = lab();
        let try_it = |change: &dyn Fn(&mut Ask), peer: &str| {
            let mut a = ask("prepare", &key);
            change(&mut a);
            lab.control.answer(&a, peer.parse().ok(), stop().to_string().as_bytes()).status
        };
        assert_eq!(try_it(&|_| {}, PEER), "200 OK");
        assert_eq!(try_it(&|a| a.fetch_site = None, PEER), "200 OK");
        assert_eq!(try_it(&|a| a.content_type = Some("application/json; charset=utf-8".into()), PEER), "200 OK");
        type Change = Box<dyn Fn(&mut Ask)>;
        let bad: Vec<(&str, Change)> = vec![
            ("another site", Box::new(|a| a.origin = Some("https://evil.example".into()))),
            ("another port on this machine", Box::new(|a| a.origin = Some("http://127.0.0.1:3000".into()))),
            ("the other loopback name", Box::new(|a| a.origin = Some("http://localhost:7317".into()))),
            ("a sandboxed frame", Box::new(|a| a.origin = Some("null".into()))),
            ("no origin", Box::new(|a| a.origin = None)),
            ("a rebound name", Box::new(|a| {
                a.host = "evil.example:7317".into();
                a.origin = Some("http://evil.example:7317".into());
            })),
            ("cross-site by the browser's word", Box::new(|a| a.fetch_site = Some("cross-site".into()))),
            ("same-site by the browser's word", Box::new(|a| a.fetch_site = Some("same-site".into()))),
            ("a form", Box::new(|a| a.content_type = Some("text/plain".into()))),
            ("no type", Box::new(|a| a.content_type = None)),
        ];
        for (what, change) in &bad {
            assert_eq!(try_it(change, PEER), "403 Forbidden", "{what}");
        }
        assert_eq!(try_it(&|_| {}, "192.168.1.5:50000"), "403 Forbidden");
        // A dashboard that listens beyond this machine never acts.
        let open = Control::new(lab.dir.clone(), lab.dir.join("t3/statev2.sqlite"), "0.0.0.0:7317".parse().ok());
        assert_eq!(open.answer(&ask("prepare", &key), PEER.parse().ok(), b"{}").status, "403 Forbidden");
        let mut get = ask("x", &key);
        (get.post, get.path) = (false, "/api/control".into());
        assert_eq!(open.answer(&get, PEER.parse().ok(), b"").body["mode"], "unavailable");
        assert!(lab.t3.calls().is_empty());
    }

    #[test]
    fn off_means_no_action_and_no_connection() {
        let (lab, key) = lab();
        let p = lab.prepare(stop(), &key);
        std::fs::remove_file(saved_path(&lab.dir)).unwrap();
        for (path, body) in [("prepare", stop()), ("prepare", approval()), ("options", json!({})), ("confirm", press(&p, "stop"))] {
            assert_eq!(lab.code(path, body, &key), "off");
        }
        assert_eq!(lab.t3.connections(), 0);
        let mut get = ask("x", &key);
        (get.post, get.path, get.origin) = (false, "/api/control".into(), None);
        assert_eq!(lab.control.answer(&get, PEER.parse().ok(), b"").body["mode"], "off");
    }

    #[test]
    fn a_browser_needs_a_link_and_each_link_works_once() {
        let (lab, key) = lab();
        assert_eq!(lab.code("unlock", json!({ "code": "one-time" }), ""), "link_used");
        assert_eq!(lab.code("prepare", stop(), ""), "locked");
        assert_eq!(lab.code("prepare", stop(), &"0".repeat(64)), "locked");
        lab.change(|s| s.link = Some(PendingLink { code: "late".into(), expires_at: now_ms() - 1 }));
        assert_eq!(lab.code("unlock", json!({ "code": "late" }), ""), "link_used");
        assert_eq!(lab.code("unlock", json!({}), ""), "link_used");
        // The oldest browser makes room past the limit.
        for _ in 0..MAX_BROWSERS {
            lab.change(|s| s.link = Some(PendingLink { code: "next".into(), expires_at: now_ms() + 1000 }));
            assert_eq!(lab.post("unlock", json!({ "code": "next" }), "").0, "200 OK");
        }
        assert_eq!(load(&lab.dir).unwrap().browsers.len(), MAX_BROWSERS);
        assert_eq!(lab.code("prepare", stop(), &key), "locked");
    }

    #[test]
    fn a_forgotten_browser_is_out_at_once() {
        let (lab, key) = lab();
        let p = lab.prepare(stop(), &key);
        assert_eq!(lab.post("forget", json!({}), &key).0, "200 OK");
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "locked");
        assert!(lab.t3.calls().is_empty());
    }

    #[test]
    fn stop_shows_what_stops_and_sends_it_once() {
        let (lab, key) = lab();
        let p = lab.prepare(stop(), &key);
        assert_eq!((&p["agent"]["title"], &p["agent"]["project"], &p["helpers"]), (&json!("Water the plants"), &json!("Garden"), &json!(2)));
        assert!(lab.t3.calls().is_empty(), "nothing is sent before the second press");
        assert_eq!(lab.post("confirm", press(&p, "stop"), &key).1["result"], "sent");
        let calls = lab.t3.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "orchestration.dispatchCommand");
        assert_eq!((&calls[0].1["type"], &calls[0].1["threadId"]), (&json!("thread.stop"), &json!(THREAD)));
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "used");
        assert_eq!(lab.t3.calls().len(), 1);
    }

    #[test]
    fn a_stop_for_an_earlier_turn_is_not_sent() {
        let (lab, key) = lab();
        let p = lab.prepare(stop(), &key);
        lab.sql("UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='run:2'; INSERT INTO orchestration_v2_projection_runs VALUES ('run:3','thread:one',3,'running','2026-11-17T09:09:00.000Z')");
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "changed");
        let p = lab.prepare(stop(), &key);
        lab.sql("UPDATE orchestration_v2_projection_runs SET status='completed'");
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "finished");
        assert_eq!(lab.code("prepare", stop(), &key), "finished");
        assert_eq!(lab.code("prepare", json!({ "action": "stop", "thread": "nobody" }), &key), "not_found");
        assert!(lab.t3.calls().is_empty());
    }

    #[test]
    fn an_approval_is_shown_whole_and_answered_once() {
        let (lab, key) = lab();
        for (decision, n) in [("accept", 1), ("decline", 2)] {
            let p = lab.prepare(approval(), &key);
            assert_eq!((&p["text"], &p["kind"], &p["can_allow"]), (&json!("rm -r build"), &json!("command"), &json!(true)));
            assert_eq!(lab.post("confirm", press(&p, decision), &key).1["result"], "sent");
            let calls = lab.t3.commands();
            assert_eq!(calls.len(), n);
            let last = calls.last().unwrap();
            assert_eq!((&last["type"], &last["requestId"], &last["decision"]), (&json!("runtime-request.respond"), &json!("req:1"), &json!(decision)));
        }
        // Nothing wider than one answer exists, whatever a caller asks for.
        for wide in ["acceptForSession", "acceptAlways", "cancel", "stop", "start", ""] {
            let p = lab.prepare(approval(), &key);
            assert_eq!(lab.code("confirm", press(&p, wide), &key), "bad_request", "{wide}");
        }
        assert_eq!(lab.t3.commands().len(), 2);
        let log = lab.log();
        assert!(log.contains("req:1") && !log.contains("rm -r build") && !log.contains("Water the plants") && !log.contains("token-1"), "{log}");
    }

    #[test]
    fn an_approval_that_changed_or_was_answered_is_not_sent() {
        let (lab, key) = lab();
        let p = lab.prepare(approval(), &key);
        lab.t3.set_item(item("rm -r /"));
        assert_eq!(lab.code("confirm", press(&p, "accept"), &key), "changed");
        let p = lab.prepare(approval(), &key);
        let mut done = item("rm -r /");
        done["status"] = "completed".into();
        lab.t3.set_item(done);
        assert_eq!(lab.code("confirm", press(&p, "accept"), &key), "answered");
        assert_eq!(lab.code("prepare", approval(), &key), "answered");
        // Another request under the same item id is not this one.
        let mut other = item("rm -r /");
        other["requestId"] = "req:9".into();
        lab.t3.set_item(other);
        assert_eq!(lab.code("prepare", approval(), &key), "not_found");
        lab.sql("UPDATE orchestration_v2_projection_runtime_requests SET status='resolved'");
        assert_eq!(lab.code("prepare", approval(), &key), "answered");
        assert!(lab.t3.commands().is_empty());
    }

    #[test]
    fn what_cannot_be_shown_whole_cannot_be_allowed() {
        let (lab, key) = lab();
        let with = |k: &str, v: Value| {
            let mut i = item("git push");
            i[k] = v;
            i
        };
        for (shown, why) in [
            (with("prompt", Value::Null), "missing"),
            (with("prompt", " \n".into()), "missing"),
            (item(&"x".repeat(MAX_REQUEST_CHARS + 1)), "too_long"),
            (with("options", json!([{ "decision": "acceptAlways", "label": "Always" }])), "unsupported"),
            (with("pushHooks", json!({ "branch": "main", "files": ["pre-push"], "commands": [] })), "unsupported"),
        ] {
            lab.t3.set_item(shown);
            let p = lab.prepare(approval(), &key);
            assert_eq!((&p["can_allow"], &p["why_not"]), (&json!(false), &json!(why)));
            assert_eq!(lab.code("confirm", press(&p, "accept"), &key), "bad_request");
            // The ticket is still good for the safe answer.
            assert_eq!(lab.post("confirm", press(&p, "decline"), &key).1["result"], "sent");
        }
        assert!(lab.t3.commands().iter().all(|c| c["decision"] == "decline"));
        lab.t3.set_item(with("options", json!([{ "decision": "accept", "label": "Run", "warning": "Deletes files" }])));
        let p = lab.prepare(approval(), &key);
        assert_eq!((&p["can_allow"], &p["warning"]), (&json!(true), &json!("Deletes files")));
    }

    #[test]
    fn tickets_expire_and_belong_to_one_browser() {
        let (lab, key) = lab();
        lab.change(|s| s.browsers.push("other".into()));
        let p = lab.prepare(stop(), &key);
        assert_eq!(lab.code("confirm", press(&p, "stop"), "other"), "expired");
        assert_eq!(lab.code("confirm", json!({ "ticket": "nope", "decision": "stop" }), &key), "expired");
        for t in held(&lab.control.tickets).values_mut() {
            t.made = Instant::now().checked_sub(TICKET_LIFE).unwrap();
        }
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "expired");
        for _ in 0..MAX_TICKETS + 5 {
            lab.prepare(stop(), &key);
        }
        assert_eq!(held(&lab.control.tickets).len(), MAX_TICKETS);
        assert!(lab.t3.calls().is_empty());
    }

    #[test]
    fn a_second_press_while_one_is_on_its_way_waits_its_turn() {
        let (lab, key) = lab();
        let p = lab.prepare(stop(), &key);
        let first = held(&lab.control.sending);
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "busy");
        drop(first);
        assert_eq!(lab.post("confirm", press(&p, "stop"), &key).1["result"], "sent");
    }

    #[test]
    fn a_task_starts_in_the_mode_that_asks_first() {
        let (lab, key) = lab();
        let all = lab.post("options", json!({}), &key).1;
        // The model comes from the lead's thread, not a helper's.
        assert_eq!(all["projects"], json!([{ "id": "p1", "title": "Garden", "model": "m-1" }, { "id": "p2", "title": "Empty", "model": null }]));
        let start = |project: &str, text: &str| json!({ "action": "launch", "project": project, "text": text });
        assert_eq!(lab.code("prepare", start("p2", "hi"), &key), "not_found");
        assert_eq!(lab.code("prepare", start("p3", "hi"), &key), "not_found");
        assert_eq!(lab.code("prepare", start("p1", "  "), &key), "bad_request");
        assert_eq!(lab.code("prepare", start("p1", &"x".repeat(MAX_TASK_CHARS + 1)), &key), "bad_request");
        let p = lab.prepare(start("p1", "Prune the roses\nand the hedge"), &key);
        assert_eq!((&p["project"]["title"], &p["model"]), (&json!("Garden"), &json!("m-1")));
        assert_eq!(lab.post("confirm", press(&p, "start"), &key).1["result"], "sent");
        let calls = lab.t3.calls();
        assert_eq!((calls.len(), calls[0].0.as_str()), (1, "orchestration.launchThread"));
        let c = &calls[0].1;
        assert_eq!((&c["runtimeMode"], &c["title"], &c["workspaceStrategy"]["type"]), (&json!("approval-required"), &json!("Prune the roses"), &json!("root")));
        assert_eq!(c["initialMessage"]["text"], "Prune the roses\nand the hedge");
        assert!(!lab.log().contains("roses"));
        // A project that starts tasks in worktrees keeps doing so.
        lab.sql("UPDATE projection_projects SET default_model_selection_json='{\"model\":\"m-3\"}' WHERE project_id='p2'");
        let p = lab.prepare(start("p2", "Dig"), &key);
        assert_eq!((&p["worktree"], &p["model"]), (&json!(true), &json!("m-3")));
        assert_eq!(lab.post("confirm", press(&p, "start"), &key).1["result"], "sent");
        assert_eq!(lab.t3.calls()[1].1["workspaceStrategy"], json!({ "type": "worktree", "baseRef": "HEAD" }));
    }

    #[test]
    fn the_token_goes_to_the_paired_t3_and_nowhere_else() {
        let (lab, key) = lab();
        let p = lab.prepare(stop(), &key);
        lab.t3.become_another("env-2");
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "t3_down");
        assert_eq!(lab.t3.tokens(), Vec::<String>::new(), "something else took T3's port");
        // The dashboard now reads another T3 than the paired one.
        std::fs::write(lab.dir.join("t3/environment-id"), "env-2").unwrap();
        let p = lab.prepare(stop(), &key);
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "unpaired");
        std::fs::write(lab.dir.join("t3/environment-id"), "env-1").unwrap();
        lab.change(|s| s.expires_at = now_ms() - 1);
        let p = lab.prepare(stop(), &key);
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "unpaired");
        assert_eq!(lab.t3.tokens(), Vec::<String>::new());
    }

    #[test]
    fn t3_troubles_have_their_own_answers() {
        for (mode, want) in [("revoked", "unpaired"), ("old", "t3_old"), ("refuse", "refused"), ("scope", "unpaired"), ("silent", "no_answer")] {
            let (lab, key) = lab();
            lab.t3.behave(mode);
            let p = lab.prepare(stop(), &key);
            assert_eq!(lab.code("confirm", press(&p, "stop"), &key), want, "{mode}");
            assert!(lab.log().lines().last().unwrap().contains(want), "{mode}");
        }
        let (lab, key) = lab();
        lab.change(|s| s.origin = "http://127.0.0.1:1".into());
        let p = lab.prepare(stop(), &key);
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "t3_down");
    }

    #[test]
    fn nothing_is_sent_when_it_cannot_be_logged() {
        let (lab, key) = lab();
        let p = lab.prepare(stop(), &key);
        std::fs::remove_file(log_path(&lab.dir)).unwrap();
        std::fs::create_dir(log_path(&lab.dir)).unwrap();
        assert_eq!(lab.code("confirm", press(&p, "stop"), &key), "audit");
        assert!(lab.t3.calls().is_empty());
    }

    #[test]
    fn the_log_rolls_over() {
        let (lab, _) = lab();
        std::fs::write(log_path(&lab.dir), vec![b'x'; MAX_LOG as usize + 1]).unwrap();
        audit(&lab.dir, json!({ "event": "off" })).unwrap();
        assert_eq!(lab.log().lines().count(), 1);
        assert!(lab.dir.join("control-log.old.jsonl").exists());
    }

    #[cfg(unix)]
    #[test]
    fn its_files_are_for_this_user_only() {
        use std::os::unix::fs::PermissionsExt;
        let (lab, _) = lab();
        // Also when the file was there before with a wider mode.
        std::fs::set_permissions(log_path(&lab.dir), PermissionsExt::from_mode(0o644)).unwrap();
        audit(&lab.dir, json!({ "event": "off" })).unwrap();
        for f in [saved_path(&lab.dir), log_path(&lab.dir)] {
            assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600, "{}", f.display());
        }
    }

    #[test]
    fn a_pairing_link_or_a_bare_code_is_read() {
        let at = |s: &str| Some((Some("http://127.0.0.1:3773".to_string()), s.to_string()));
        assert_eq!(pairing_input(" http://127.0.0.1:3773/pair#token=AB12CD\n"), at("AB12CD"));
        assert_eq!(pairing_input("http://127.0.0.1:3773/pair?x=1#token=AB12CD&y=2"), at("AB12CD"));
        // A link for the local network still carries a good code.
        assert_eq!(pairing_input("http://192.168.1.5:3773/pair#token=AB12CD"), Some((None, "AB12CD".into())));
        assert_eq!(pairing_input("AB12CD"), Some((None, "AB12CD".into())));
        for bad in ["", "two words", "http://127.0.0.1:3773/pair", "token=AB", "http://127.0.0.1:3773/pair#token=", "AB\u{1b}[0m"] {
            assert_eq!(pairing_input(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn a_folder_is_told_from_another_by_its_mark_only() {
        let (a, _) = lab();
        let (b, _) = lab();
        assert_eq!(folder_mark(&a.dir), folder_mark(&a.dir.join("t3").join("..")));
        assert_ne!(folder_mark(&a.dir), folder_mark(&b.dir));
        let mut get = ask("x", "");
        (get.post, get.path) = (false, "/api/control".into());
        let body = a.control.answer(&get, PEER.parse().ok(), b"").body;
        assert_eq!(body["folder"], folder_mark(&a.dir));
        assert!(!body.to_string().contains("sb-control"), "{body}");
    }

    #[test]
    fn titles_come_from_the_first_line() {
        assert_eq!(task_title("\n  Fix it \nnow"), "Fix it");
        assert_eq!(task_title(&"a".repeat(100)).len(), 83);
    }
}
