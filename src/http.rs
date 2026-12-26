//! A deliberately small HTTP/1.1 server on `std::net`.
//!
//! Routes: `/` (the page), `/api/state` (everything as JSON), `/api/brief`
//! (a tiny status-line/SwiftBar summary), `/api/thread`
//! (one thread's drill-down, built on demand), `/events`
//! (Server-Sent Events), `/healthz`. GET and HEAD only, except
//! `/api/control/...`, where control mode takes a small JSON POST behind
//! checks of its own (`control.rs`). Requests whose Host header is not
//! localhost are refused, which blocks DNS-rebinding pages from reading the
//! dashboard.
//!
//! Event streams and request/response connections have separate caps, so
//! open tabs never starve a health check or an API call. Every refusal is a
//! real HTTP answer (400, 431 or 503): the head is read first and the socket
//! is drained after the reply, so a client never sees a bare reset.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::control::{Ask, Control};
use crate::hub::{Hub, Seen};
use crate::drill;
use crate::payload::Shared;
use crate::timeline;
use crate::timeutil::now_ms;
use std::sync::Mutex;

/// The stack of each connection thread, which also renders lineage bodies.
pub(crate) const CONN_STACK: usize = 256 * 1024;
/// Request/response connections at once, including ones still sending
/// their head. An event stream leaves this pool once it is recognised.
const MAX_REQUESTS: usize = 24;
/// Open `/events` streams (one per dashboard tab).
const MAX_STREAMS: usize = 16;
/// Connections past `MAX_REQUESTS` that still get a clean 503. Past this
/// too, the socket is closed unanswered.
const MAX_REFUSALS: usize = 8;
/// Longest request head; past it the answer is 431.
const MAX_HEAD: usize = 16 * 1024;
/// The whole head must arrive within this time (a slow drip is cut off).
const HEAD_TIMEOUT: Duration = Duration::from_secs(5);
const HEARTBEAT: Duration = Duration::from_secs(15);
/// Longest POST body: a task's text as JSON fits well inside it.
const MAX_BODY: usize = 64 * 1024;

/// Live connection counts, one set per listener `Server::run` serves.
#[derive(Default)]
struct Conns {
    requests: AtomicUsize,
    streams: AtomicUsize,
    refusals: AtomicUsize,
}

/// One taken place in a pool, given back on drop.
struct Slot<'a>(&'a AtomicUsize);

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Takes a place in `pool` unless it already holds `cap`. Each caller judges
/// by the count it saw itself, so racing callers never pass the cap.
fn take(pool: &AtomicUsize, cap: usize) -> Option<Slot<'_>> {
    if pool.fetch_add(1, Ordering::SeqCst) < cap {
        Some(Slot(pool))
    } else {
        pool.fetch_sub(1, Ordering::SeqCst);
        None
    }
}

pub enum Ui {
    Embedded(&'static str),
    /// The page read from disk on every request, with `assets/` beside it
    /// (development: edits show up without a rebuild).
    Disk(PathBuf),
}

/// A file compiled into the binary and served under `/assets/<name>`.
pub struct Asset {
    pub name: &'static str,
    pub ctype: &'static str,
    pub bytes: &'static [u8],
}

pub struct Server {
    pub control: Control,
    pub hub: Arc<Hub>,
    pub shared: Arc<Mutex<Shared>>,
    pub t3_db: PathBuf,
    pub ui: Ui,
    pub assets: &'static [Asset],
    pub port: u16,
    /// Extra Host values to accept (the test container publishes a port).
    pub extra_hosts: Vec<String>,
}

/// Without a nonce no script runs at all, so only the page itself gets one.
const CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

fn ctype_of(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "woff2" => "font/woff2",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Asset names are plain relative paths: no "..", no leading slash, no
/// characters outside a small safe set.
fn safe_asset_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && !name.split('/').any(|p| p.is_empty() || p == "." || p == "..")
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '/'))
}

fn respond(s: &mut TcpStream, status: &str, ctype: &str, body: &[u8], head: bool) -> std::io::Result<()> {
    respond_with(s, status, ctype, body, head, "no-store")
}

/// Answers a request this server will not serve, then closes without a
/// reset: stop writing (the client sees the end of the reply), then read and
/// drop whatever the client still sends, for a short while. Closing a socket
/// with unread bytes would send a TCP reset, and the client could lose the
/// reply.
fn refuse(mut s: TcpStream, status: &str, body: &[u8]) {
    let _ = respond(&mut s, status, "text/plain", body, false);
    let _ = s.shutdown(Shutdown::Write);
    let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
    let mut buf = [0u8; 4096];
    let mut left = 64 * 1024usize;
    while left > 0 {
        match s.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => left = left.saturating_sub(n),
        }
    }
}

fn head_of(status: &str, ctype: &str, len: usize, cache: &str, script: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {len}\r\nCache-Control: {cache}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: {CSP}{script}\r\nConnection: close\r\n\r\n"
    )
}

/// Sends the page. Its one script gets a nonce made for this answer, so
/// markup that slips into the page (an agent picks its own title) can never
/// run as script and press a control button.
fn respond_page(s: &mut TcpStream, page: &[u8], head: bool) -> std::io::Result<()> {
    const TAG: &[u8] = b"<script>";
    let mut raw = [0u8; 16];
    crate::sys::random(&mut raw)?;
    let nonce: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    let tag = format!("<script nonce=\"{nonce}\">");
    let at = memchr::memmem::find(page, TAG);
    let (before, after) = at.map_or((page, &[][..]), |i| (&page[..i], &page[i + TAG.len()..]));
    let tag = if at.is_some() { tag.as_bytes() } else { b"" };
    let len = before.len() + tag.len() + after.len();
    s.write_all(head_of("200 OK", "text/html; charset=utf-8", len, "no-store", &format!("; script-src 'nonce-{nonce}'")).as_bytes())?;
    if !head {
        for part in [before, tag, after] {
            s.write_all(part)?;
        }
    }
    s.flush()
}

fn respond_with(s: &mut TcpStream, status: &str, ctype: &str, body: &[u8], head: bool, cache: &str) -> std::io::Result<()> {
    s.write_all(head_of(status, ctype, body.len(), cache, "").as_bytes())?;
    if !head {
        s.write_all(body)?;
    }
    s.flush()
}

struct Req {
    method: String,
    path: String,
    query: String,
    host: String,
    /// The other headers control mode judges, names lowercased.
    extra: Vec<(&'static str, String)>,
}

impl Req {
    fn header(&self, name: &str) -> Option<String> {
        self.extra.iter().find(|(k, _)| *k == name).map(|(_, v)| v.clone())
    }
}

/// Read only for `/api/control`. One of these given twice is a 400, like a
/// second Host: no two readers may disagree on which one counts.
const CONTROL_HEADERS: [&str; 6] = ["origin", "sec-fetch-site", "content-type", "content-length", "transfer-encoding", "x-wamt-control"];

/// Why a request head was not read.
#[derive(Debug, PartialEq)]
enum HeadErr {
    /// The client went away or stalled past `HEAD_TIMEOUT`: nobody to answer.
    Gone,
    /// The head passed `MAX_HEAD` (431).
    TooLarge,
    /// Not a request we can parse (400), with the reason sent back.
    Bad(&'static str),
}

/// Reads the head within `HEAD_TIMEOUT` in total, however slowly it drips.
/// Also returns the bytes of a body that came along with it.
fn read_head(s: &mut TcpStream) -> Result<(Vec<u8>, Vec<u8>), HeadErr> {
    let deadline = Instant::now() + HEAD_TIMEOUT;
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    loop {
        // Only the new bytes (and three before them) can complete the end.
        let from = buf.len().saturating_sub(3);
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || s.set_read_timeout(Some(left)).is_err() {
            return Err(HeadErr::Gone);
        }
        let n = s.read(&mut tmp).map_err(|_| HeadErr::Gone)?;
        if n == 0 {
            return Err(HeadErr::Gone);
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(end) = buf[from..].windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(from + end + 4);
            buf.truncate(from + end);
            return Ok((buf, rest));
        }
        if buf.len() > MAX_HEAD {
            return Err(HeadErr::TooLarge);
        }
    }
}

/// Reads the rest of a POST body of a declared length, within the same time a
/// head gets. `None` when it is missing, too long or never arrives.
fn read_body(s: &mut TcpStream, req: &Req, mut got: Vec<u8>) -> Option<Vec<u8>> {
    if req.header("transfer-encoding").is_some() {
        return None;
    }
    let len: usize = req.header("content-length")?.parse().ok().filter(|n| *n <= MAX_BODY)?;
    let deadline = Instant::now() + HEAD_TIMEOUT;
    let mut tmp = [0u8; 4096];
    while got.len() < len {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        s.set_read_timeout(Some(left)).ok()?;
        match s.read(&mut tmp) {
            Ok(n) if n > 0 => got.extend_from_slice(&tmp[..n]),
            _ => return None,
        }
    }
    got.truncate(len);
    Some(got)
}

/// Parses a head (without its closing blank line). The request line must be
/// `METHOD target HTTP/1.x`; a second Host header is refused rather than
/// letting one value win, since a proxy in front could have checked the other.
fn parse_head(head: &[u8]) -> Result<Req, HeadErr> {
    let text = String::from_utf8_lossy(head);
    let mut lines = text.split("\r\n");
    let line = lines.next().unwrap_or("");
    let mut parts = line.split(' ');
    let (Some(method), Some(target), Some(version), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(HeadErr::Bad("bad request line"));
    };
    let token = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b));
    if !token(method) || target.is_empty() || !version.starts_with("HTTP/1.") {
        return Err(HeadErr::Bad("bad request line"));
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut host = None;
    let mut extra: Vec<(&'static str, String)> = Vec::new();
    for l in lines {
        let Some((k, v)) = l.split_once(':') else {
            return Err(HeadErr::Bad("bad header line"));
        };
        if k.trim().eq_ignore_ascii_case("host") {
            if host.is_some() {
                return Err(HeadErr::Bad("duplicate Host header"));
            }
            host = Some(v.trim().to_ascii_lowercase());
        } else if let Some(name) = CONTROL_HEADERS.iter().find(|n| k.trim().eq_ignore_ascii_case(n)) {
            if extra.iter().any(|(k, _)| k == name) {
                return Err(HeadErr::Bad("duplicate header"));
            }
            extra.push((*name, v.trim().to_string()));
        }
    }
    Ok(Req { method: method.to_string(), path: path.to_string(), query: query.to_string(), host: host.unwrap_or_default(), extra })
}

impl Server {
    fn host_ok(&self, host: &str) -> bool {
        let p = self.port;
        let ok = [format!("127.0.0.1:{p}"), format!("localhost:{p}"), format!("[::1]:{p}")];
        ok.iter().any(|h| h == host) || self.extra_hosts.iter().any(|h| h == host)
    }

    pub fn run(self: Arc<Self>, listener: TcpListener) {
        let conns = Arc::new(Conns::default());
        for stream in listener.incoming().flatten() {
            // The slot is taken here, so the count is right before the
            // thread starts; the thread gives it back.
            let (pool, busy) = match take(&conns.requests, MAX_REQUESTS) {
                Some(slot) => {
                    std::mem::forget(slot);
                    (&conns.requests, false)
                }
                None => match take(&conns.refusals, MAX_REFUSALS) {
                    Some(slot) => {
                        std::mem::forget(slot);
                        (&conns.refusals, true)
                    }
                    // Past both caps: close unanswered.
                    None => continue,
                },
            };
            let me = self.clone();
            let mine = conns.clone();
            let spawned = std::thread::Builder::new().name("conn".into()).stack_size(CONN_STACK).spawn(move || {
                let pool = if busy { &mine.refusals } else { &mine.requests };
                let slot = Slot(pool);
                if busy {
                    me.turn_away(stream);
                } else {
                    me.handle(stream, &mine.streams, slot);
                }
            });
            if spawned.is_err() {
                pool.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }

    /// Too many requests at once: read the head (so closing does not reset
    /// the connection), then a clean 503.
    fn turn_away(&self, mut s: TcpStream) {
        let _ = s.set_write_timeout(Some(Duration::from_secs(2)));
        if !matches!(read_head(&mut s), Err(HeadErr::Gone)) {
            refuse(s, "503 Service Unavailable", b"busy");
        }
    }

    fn handle(&self, mut s: TcpStream, streams: &AtomicUsize, slot: Slot<'_>) {
        let _ = s.set_write_timeout(Some(Duration::from_secs(10)));
        let _ = s.set_nodelay(true);
        let (req, rest) = match read_head(&mut s).and_then(|(h, rest)| Ok((parse_head(&h)?, rest))) {
            Ok(read) => read,
            Err(HeadErr::Gone) => return,
            Err(HeadErr::TooLarge) => return refuse(s, "431 Request Header Fields Too Large", b"request head too large"),
            Err(HeadErr::Bad(why)) => return refuse(s, "400 Bad Request", why.as_bytes()),
        };
        if !self.host_ok(&req.host) {
            return refuse(s, "403 Forbidden", b"forbidden host");
        }
        let head = req.method == "HEAD";
        if !head && Control::is_path(&req.path) {
            return self.control(s, &req, rest);
        }
        if req.method != "GET" && !head {
            // A POST body may still be unread: refuse drains it.
            return refuse(s, "405 Method Not Allowed", b"GET only");
        }
        match req.path.as_str() {
            "/" | "/index.html" => {
                let _ = match &self.ui {
                    Ui::Embedded(p) => respond_page(&mut s, p.as_bytes(), head),
                    Ui::Disk(path) => match std::fs::read(path) {
                        Ok(page) => respond_page(&mut s, &page, head),
                        Err(e) => {
                            crate::log(format!("cannot read WAMT_UI {}: {e}", path.display()));
                            respond(&mut s, "500 Internal Server Error", "text/plain", b"cannot read the page (WAMT_UI)", head)
                        }
                    },
                };
            }
            "/api/state" => {
                self.refresh_if_stale();
                let (snap, _) = self.hub.snapshot();
                let _ = respond(&mut s, "200 OK", "application/json", snap.as_bytes(), head);
            }
            "/api/brief" => {
                let body = crate::payload::brief(&self.shared.lock().unwrap_or_else(|e| e.into_inner()), now_ms());
                let _ = respond(&mut s, "200 OK", "application/json", body.as_bytes(), head);
            }
            "/api/thread" => {
                let Some(id) = drill::id_from_query(&req.query) else {
                    let _ = respond(&mut s, "400 Bad Request", "text/plain", b"bad thread id", head);
                    return;
                };
                let day = match drill::day_from_query(&req.query) {
                    Ok(day) => day,
                    Err(()) => {
                        let _ = respond(&mut s, "400 Bad Request", "text/plain", b"bad day", head);
                        return;
                    }
                };
                let _ = match drill::build(&self.shared, &self.t3_db, &id, now_ms(), day) {
                    Ok(body) => respond(&mut s, "200 OK", "application/json", body.as_bytes(), head),
                    Err(drill::DrillErr::NotFound) => respond(&mut s, "404 Not Found", "text/plain", b"unknown thread", head),
                    Err(drill::DrillErr::BadDay) => respond(&mut s, "400 Bad Request", "text/plain", b"day outside the last seven days", head),
                    Err(drill::DrillErr::Unavailable) => respond(&mut s, "503 Service Unavailable", "text/plain", b"T3 data unavailable", head),
                    Err(drill::DrillErr::Busy) => respond(&mut s, "503 Service Unavailable", "text/plain", b"busy, retry", head),
                    Err(drill::DrillErr::Db) => respond(&mut s, "500 Internal Server Error", "text/plain", b"cannot read thread", head),
                };
            }
            "/api/lineage" => {
                let root = match crate::lineage::root_from_query(&req.query) {
                    Ok(root) => root,
                    Err(()) => {
                        let _ = respond(&mut s, "400 Bad Request", "text/plain", b"bad root id", head);
                        return;
                    }
                };
                let summary = root.is_none() && req.query.split('&').any(|field| field == "summary=1");
                let prs = root.is_none() && req.query.split('&').any(|field| field == "prs=1");
                let board = root.is_none() && req.query.split('&').any(|field| field == "board=1");
                let lineage = self.hub.lineage(Duration::from_secs(8)).and_then(|data| {
                    if board { data.board() }
                    else if prs { data.prs() }
                    else if summary { data.summary() }
                    else { data.render(root.as_deref()) }
                });
                let _ = match lineage {
                    Ok(body) => respond(&mut s, "200 OK", "application/json", body.as_bytes(), head),
                    Err(crate::lineage::LineageErr::NotFound) => {
                        respond(&mut s, "404 Not Found", "text/plain", b"unknown root thread", head)
                    }
                    Err(crate::lineage::LineageErr::Db) => {
                        respond(&mut s, "500 Internal Server Error", "text/plain", b"cannot read the lineage", head)
                    }
                };
            }
            "/api/timeline" => {
                let day = match timeline::day_from_timeline_query(&req.query) {
                    Ok(day) => day,
                    Err(()) => {
                        let _ = respond(&mut s, "400 Bad Request", "text/plain", b"bad day", head);
                        return;
                    }
                };
                let _ = match timeline::build(&self.shared, &self.t3_db, now_ms(), day) {
                    Ok(body) => respond(&mut s, "200 OK", "application/json", body.as_bytes(), head),
                    Err(timeline::TimelineErr::BadDay) => respond(&mut s, "400 Bad Request", "text/plain", b"day outside the last seven days", head),
                    Err(timeline::TimelineErr::Busy) => respond(&mut s, "503 Service Unavailable", "text/plain", b"busy, retry", head),
                    Err(timeline::TimelineErr::Db) => respond(&mut s, "500 Internal Server Error", "text/plain", b"cannot read the day timeline", head),
                };
            }
            "/healthz" => {
                let _ = respond(&mut s, "200 OK", "text/plain", b"ok", head);
            }
            p if p.starts_with("/assets/") => {
                let name = &p["/assets/".len()..];
                let found: Option<(Vec<u8>, &str)> = if !safe_asset_name(name) {
                    None
                } else {
                    match &self.ui {
                        Ui::Disk(page) => {
                            let dir = page.parent().map(|d| d.join("assets")).unwrap_or_else(|| PathBuf::from("assets"));
                            std::fs::read(dir.join(name)).ok().map(|b| (b, ctype_of(name)))
                        }
                        Ui::Embedded(_) => self.assets.iter().find(|a| a.name == name).map(|a| (a.bytes.to_vec(), a.ctype)),
                    }
                };
                let _ = match found {
                    Some((body, ctype)) => respond_with(&mut s, "200 OK", ctype, &body, head, "public, max-age=86400"),
                    None => respond(&mut s, "404 Not Found", "text/plain", b"not found", head),
                };
            }
            "/events" if !head => {
                let Some(_stream) = take(streams, MAX_STREAMS) else {
                    return refuse(s, "503 Service Unavailable", b"too many open event streams");
                };
                // A stream lasts as long as the tab: it leaves the request
                // pool so short requests keep their places.
                drop(slot);
                self.sse(s)
            }
            _ => {
                let _ = respond(&mut s, "404 Not Found", "text/plain", b"not found", head);
            }
        }
    }

    /// Control mode's routes. `control.rs` decides; this only carries bytes.
    fn control(&self, mut s: TcpStream, req: &Req, rest: Vec<u8>) {
        let post = req.method == "POST";
        if !post && req.method != "GET" {
            return refuse(s, "405 Method Not Allowed", b"GET or POST only");
        }
        let body = if post {
            match read_body(&mut s, req, rest) {
                Some(body) => body,
                None => return refuse(s, "400 Bad Request", b"{\"error\":\"bad_request\"}"),
            }
        } else {
            Vec::new()
        };
        let ask = Ask {
            post,
            path: req.path.clone(),
            host: req.host.clone(),
            origin: req.header("origin"),
            fetch_site: req.header("sec-fetch-site"),
            content_type: req.header("content-type"),
            key: req.header("x-wamt-control"),
        };
        let reply = self.control.answer(&ask, s.peer_addr().ok(), &body);
        let _ = respond(&mut s, reply.status, "application/json", reply.body.to_string().as_bytes(), false);
    }

    /// Rebuilds the live and days JSON if the workers skipped it while
    /// nobody was connected.
    fn refresh_if_stale(&self) {
        if !self.hub.take_stale() {
            return;
        }
        let now = now_ms();
        let (live, days) = {
            let mut sh = self.shared.lock().unwrap_or_else(|e| e.into_inner());
            (crate::payload::compose_live(&mut sh, now), crate::payload::compose_days(&sh, now))
        };
        self.hub.set_live_at(live, now);
        self.hub.set_days_at(days, now);
    }

    fn sse(&self, mut s: TcpStream) {
        let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\nX-Accel-Buffering: no\r\nX-Content-Type-Options: nosniff\r\n\r\nretry: 1500\n\n";
        if s.write_all(hdr.as_bytes()).is_err() {
            return;
        }
        let _client = self.hub.client();
        self.refresh_if_stale();
        let (snap, mut seen): (String, Seen) = self.hub.snapshot();
        if write_event(&mut s, "hello", &snap).is_err() {
            return;
        }
        loop {
            let up = self.hub.wait(seen, HEARTBEAT);
            let quiet = up.live.is_none() && up.days.is_none() && up.feed.is_empty() && up.lineage.is_none();
            let res = if quiet {
                s.write_all(b": ping\n\n").and_then(|_| s.flush())
            } else {
                (|| {
                    if let Some(l) = &up.live {
                        write_event(&mut s, "live", l)?;
                    }
                    if let Some(d) = &up.days {
                        write_event(&mut s, "days", d)?;
                    }
                    if let Some(revision) = up.lineage {
                        write_event(&mut s, "lineage", &format!("{{\"revision\":{revision}}}"))?;
                    }
                    if !up.feed.is_empty() {
                        let mut arr = String::with_capacity(up.feed.len() * 200 + 2);
                        arr.push('[');
                        for (i, f) in up.feed.iter().enumerate() {
                            if i > 0 {
                                arr.push(',');
                            }
                            arr.push_str(f);
                        }
                        arr.push(']');
                        write_event(&mut s, "feed", &arr)?;
                    }
                    Ok(())
                })()
            };
            if res.is_err() {
                return;
            }
            seen = up.seen;
        }
    }
}

fn write_event(s: &mut TcpStream, name: &str, data: &str) -> std::io::Result<()> {
    // Payloads are compact JSON (no raw newlines), so one data line is enough.
    s.write_all(b"event: ")?;
    s.write_all(name.as_bytes())?;
    s.write_all(b"\ndata: ")?;
    s.write_all(data.as_bytes())?;
    s.write_all(b"\n\n")?;
    s.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;

    fn start() -> (u16, Arc<Hub>) {
        start_with(Ui::Embedded("<!doctype html><title>t</title>"))
    }

    fn start_with(ui: Ui) -> (u16, Arc<Hub>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let hub = Hub::new();
        hub.set_live("{\"ok\":true}".into());
        static TEST_ASSETS: &[Asset] = &[Asset { name: "fonts/a.woff2", ctype: "font/woff2", bytes: b"wOF2" }];
        let srv = Arc::new(Server {
            control: Control::new(PathBuf::from("/nonexistent/state"), PathBuf::from("/nonexistent/statev2.sqlite"), l.local_addr().ok()),
            hub: hub.clone(),
            shared: Arc::new(Mutex::new(Shared::new(0))),
            t3_db: PathBuf::from("/nonexistent/statev2.sqlite"),
            ui,
            assets: TEST_ASSETS,
            port,
            extra_hosts: vec![],
        });
        std::thread::spawn(move || srv.run(l));
        (port, hub)
    }

    /// Sends raw bytes and reads the whole answer. A reset instead of an
    /// answer fails the test: every refusal must arrive as HTTP.
    fn send(port: u16, req: &[u8]) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        s.write_all(req).unwrap();
        let mut out = Vec::new();
        s.read_to_end(&mut out).expect("an HTTP answer, not a reset");
        String::from_utf8_lossy(&out).into_owned()
    }

    /// Opens an event stream and waits for its first event, so the server
    /// has counted it as a stream.
    fn open_stream(port: u16) -> std::io::BufReader<TcpStream> {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(s, "GET /events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").unwrap();
        let mut r = std::io::BufReader::new(s);
        let mut line = String::new();
        while line != "event: hello\n" {
            line.clear();
            assert!(r.read_line(&mut line).unwrap() > 0, "stream closed before hello");
        }
        r
    }

    #[test]
    fn bad_heads_get_400_or_431_not_a_reset() {
        let (port, _) = start();
        let h = format!("127.0.0.1:{port}");
        for (req, want) in [
            ("HELLO\r\n\r\n".to_string(), "HTTP/1.1 400"),
            ("\r\n\r\n".to_string(), "HTTP/1.1 400"),
            ("GET /healthz\r\nHost: x\r\n\r\n".to_string(), "HTTP/1.1 400"),
            ("GET /healthz HTTP/1.1 extra\r\nHost: x\r\n\r\n".to_string(), "HTTP/1.1 400"),
            (format!("GET /healthz HTTP/1.1\r\nHost: {h}\r\nno colon here\r\n\r\n"), "HTTP/1.1 400"),
            (format!("GET /healthz HTTP/1.1\r\nHost: {h}\r\n\r\n"), "HTTP/1.1 200"),
        ] {
            let got = send(port, req.as_bytes());
            assert!(got.starts_with(want), "{req:?} gave {got:?}");
        }
        // Past 16 KiB, in the target or in a header: 431, with the rest of
        // the head still unread when the server answers.
        let long_target = format!("GET /healthz?{} HTTP/1.1\r\nHost: {h}\r\n\r\n", "x".repeat(20_000));
        let long_header = format!("GET /healthz HTTP/1.1\r\nHost: {h}\r\nX-Pad: {}\r\n\r\n", "A".repeat(20_000));
        for req in [long_target, long_header] {
            let got = send(port, req.as_bytes());
            assert!(got.starts_with("HTTP/1.1 431"), "{}", &got[..got.len().min(80)]);
        }
        assert!(parse_head(b"GET / HTTP/1.1\r\nHost: a").is_ok());
        assert_eq!(parse_head(b"GET / HTTP/2\r\nHost: a").err(), Some(HeadErr::Bad("bad request line")));
        assert_eq!(parse_head(b"G(T / HTTP/1.1\r\nHost: a").err(), Some(HeadErr::Bad("bad request line")));
    }

    #[test]
    fn only_the_page_can_run_script_and_only_with_its_own_nonce() {
        let (port, _) = start_with(Ui::Embedded("<!doctype html><title>t</title><script>1</script><p>&lt;script&gt;</p>"));
        let h = format!("127.0.0.1:{port}");
        let nonce = |page: &str| {
            let n = page.split("script-src 'nonce-").nth(1).unwrap().split('\'').next().unwrap().to_string();
            assert!(page.contains(&format!("<title>t</title><script nonce=\"{n}\">1</script><p>")), "{page}");
            let (head, body) = page.split_once("\r\n\r\n").unwrap();
            assert!(head.contains(&format!("Content-Length: {}\r\n", body.len())), "{head}");
            n
        };
        let (a, b) = (nonce(&get(port, "/", &h)), nonce(&get(port, "/", &h)));
        assert!(a.len() == 32 && a != b);
        for path in ["/api/state", "/healthz", "/nope"] {
            assert!(!get(port, path, &h).contains("script-src"), "{path}");
        }
        assert!(!get(port, "/", &h).contains("unsafe-inline'; script"));
    }

    #[test]
    fn control_takes_a_small_json_post_and_other_routes_take_none() {
        let (port, _) = start();
        let h = format!("127.0.0.1:{port}");
        let post = |path: &str, extra: &str, body: &str| {
            send(port, format!("POST {path} HTTP/1.1\r\nHost: {h}\r\nContent-Type: application/json\r\n{extra}\r\n\r\n{body}").as_bytes())
        };
        let own = format!("Origin: http://{h}\r\nContent-Length: 2");
        assert!(post("/api/state", &own, "{}").starts_with("HTTP/1.1 405"));
        // Nothing is saved in this server's state folder, so it is off.
        let off = post("/api/control/prepare", &own, "{}");
        assert!(off.starts_with("HTTP/1.1 403") && off.ends_with("{\"error\":\"off\"}"), "{off}");
        assert!(!off.to_ascii_lowercase().contains("access-control"));
        assert!(get(port, "/api/control", &h).ends_with("{\"mode\":\"off\"}"));
        let cross = post("/api/control/prepare", "Origin: https://evil.example\r\nContent-Length: 2", "{}");
        assert!(cross.ends_with("{\"error\":\"forbidden\"}"), "{cross}");
        for bad in [
            format!("Origin: http://{h}"),
            format!("Origin: http://{h}\r\nContent-Length: x"),
            format!("Origin: http://{h}\r\nContent-Length: 65537"),
            format!("Origin: http://{h}\r\nTransfer-Encoding: chunked\r\nContent-Length: 2"),
            format!("Origin: http://{h}\r\nOrigin: https://evil.example\r\nContent-Length: 2"),
        ] {
            assert!(post("/api/control/prepare", &bad, "{}").starts_with("HTTP/1.1 400"), "{bad}");
        }
        let preflight = format!("OPTIONS /api/control/prepare HTTP/1.1\r\nHost: {h}\r\nOrigin: https://evil.example\r\n\r\n");
        assert!(send(port, preflight.as_bytes()).starts_with("HTTP/1.1 405"));
    }

    #[test]
    fn duplicate_host_is_refused_in_either_order() {
        let (port, _) = start();
        let good = format!("127.0.0.1:{port}");
        for hosts in [[good.as_str(), "evil.example:80"], ["evil.example:80", good.as_str()], [good.as_str(), good.as_str()]] {
            let req = format!("GET /healthz HTTP/1.1\r\nHost: {}\r\nhost: {}\r\n\r\n", hosts[0], hosts[1]);
            let got = send(port, req.as_bytes());
            assert!(got.starts_with("HTTP/1.1 400") && got.ends_with("duplicate Host header"), "{hosts:?}: {got}");
        }
    }

    #[test]
    fn a_dripping_head_is_cut_off_after_five_seconds_in_total() {
        let (port, _) = start();
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_millis(400))).unwrap();
        let t0 = Instant::now();
        let mut closed = None;
        // One byte every 400 ms never trips a per-read timeout; only a
        // deadline for the whole head ends it.
        for b in b"GET /healthz HTTP/1.1\r\nX-Slow: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
            if s.write_all(&[*b]).is_err() {
                closed = Some(t0.elapsed());
                break;
            }
            let mut buf = [0u8; 64];
            match s.read(&mut buf) {
                Ok(0) | Err(_) if t0.elapsed() >= HEAD_TIMEOUT => {
                    closed = Some(t0.elapsed());
                    break;
                }
                Ok(n) if n > 0 => panic!("unexpected answer {:?}", &buf[..n]),
                _ => {}
            }
        }
        let closed = closed.expect("the server kept a dripping head open");
        assert!(closed >= HEAD_TIMEOUT && closed < HEAD_TIMEOUT + Duration::from_secs(3), "{closed:?}");
    }

    #[test]
    fn open_streams_do_not_starve_short_requests_and_excess_gets_503() {
        let (port, hub) = start();
        let h = format!("127.0.0.1:{port}");
        let mut streams: Vec<_> = (0..MAX_STREAMS).map(|_| open_stream(port)).collect();
        // The stream pool is full; health checks and API calls still answer.
        for _ in 0..(MAX_REQUESTS * 2) {
            assert!(get(port, "/healthz", &h).starts_with("HTTP/1.1 200"));
        }
        assert!(get(port, "/api/brief", &h).starts_with("HTTP/1.1 200"));
        // One stream too many: a clean 503, never a reset.
        for _ in 0..5 {
            let got = send(port, format!("GET /events HTTP/1.1\r\nHost: {h}\r\n\r\n").as_bytes());
            assert!(got.starts_with("HTTP/1.1 503") && got.ends_with("too many open event streams"), "{got}");
        }
        // Closing a tab frees its place once the server's next writes to it
        // fail; live updates make those writes happen now rather than at
        // the next heartbeats.
        drop(streams.pop());
        let t0 = Instant::now();
        for n in 0.. {
            hub.set_live(format!("{{\"n\":{n}}}"));
            std::thread::sleep(Duration::from_millis(100));
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            write!(s, "GET /events HTTP/1.1\r\nHost: {h}\r\n\r\n").unwrap();
            let mut first = String::new();
            std::io::BufReader::new(s).read_line(&mut first).unwrap();
            if first.starts_with("HTTP/1.1 200") {
                break;
            }
            assert!(t0.elapsed() < Duration::from_secs(20), "the freed stream place never came back");
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    #[test]
    fn a_full_request_pool_answers_503_cleanly() {
        let (port, _) = start();
        let h = format!("127.0.0.1:{port}");
        // Connections that never send a head hold request places until the
        // head deadline.
        let idle: Vec<TcpStream> = (0..MAX_REQUESTS).map(|_| TcpStream::connect(("127.0.0.1", port)).unwrap()).collect();
        std::thread::sleep(Duration::from_millis(300));
        for _ in 0..3 {
            let got = send(port, format!("GET /healthz HTTP/1.1\r\nHost: {h}\r\n\r\n").as_bytes());
            assert!(got.starts_with("HTTP/1.1 503") && got.ends_with("busy"), "{got}");
        }
        drop(idle);
        let t0 = Instant::now();
        while !get(port, "/healthz", &h).starts_with("HTTP/1.1 200") {
            assert!(t0.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_missing_disk_ui_is_a_500() {
        let (port, _) = start_with(Ui::Disk(PathBuf::from("/nonexistent/wamt-ui/index.html")));
        let got = get(port, "/", &format!("127.0.0.1:{port}"));
        assert!(got.starts_with("HTTP/1.1 500"), "{got}");
        assert!(!got.contains("nonexistent"), "the path stays in the log: {got}");
    }

    fn get(port: u16, path: &str, host: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        write!(s, "GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn routes_and_host_check() {
        let (port, _) = start();
        let h = format!("127.0.0.1:{port}");
        let state = get(port, "/api/state", &h);
        assert!(state.starts_with("HTTP/1.1 200"));
        assert!(state.contains("{\"live\":{\"ok\":true}"));
        let brief = get(port, "/api/brief", &h);
        assert!(brief.starts_with("HTTP/1.1 200"), "{brief}");
        let body = brief.rsplit("\r\n\r\n").next().unwrap_or("");
        let v: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(v.as_object().unwrap().len(), 5);
        for k in ["plate_pct", "week_pct", "needs", "eating", "plate_resets_ms"] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        assert!(get(port, "/api/brief", "evil.example:80").starts_with("HTTP/1.1 403"));
        assert!(get(port, "/nope", &h).starts_with("HTTP/1.1 404"));
        // Thread drill-down: bad ids are 400, a good id with no T3 data is 503.
        for bad in ["/api/thread", "/api/thread?id=", "/api/thread?id=a%2Fb", "/api/thread?id=a%20b", "/api/thread?id=..%2f..%2fetc"] {
            assert!(get(port, bad, &h).starts_with("HTTP/1.1 400"), "{bad}");
        }
        assert!(get(port, "/api/thread?id=mcp:abc", &h).starts_with("HTTP/1.1 503"));
        // A well-formed day of the last seven is accepted (still 503 here:
        // this test server has no T3 data); malformed or out-of-range is 400.
        let t = crate::timeutil::now_ms();
        let today = crate::timeutil::day_label(crate::timeutil::day_of(t, 0));
        assert!(get(port, &format!("/api/thread?id=mcp:abc&day={today}"), &h).starts_with("HTTP/1.1 503"));
        for bad in [
            "/api/thread?id=mcp:abc&day=",
            "/api/thread?id=mcp:abc&day=2026-13-01",
            "/api/thread?id=mcp:abc&day=2026-02-30",
            "/api/thread?id=mcp:abc&day=2026-11-18x",
            "/api/thread?id=mcp:abc&day=2026%2F11%2F18",
            "/api/thread?id=mcp:abc&day=1999-01-01",
        ] {
            assert!(get(port, bad, &h).starts_with("HTTP/1.1 400"), "{bad}");
        }
        // Day timeline: the day is required, strict and range-checked. The
        // test server has no database, so a good day reaches the read and 500s.
        for bad in ["/api/timeline", "/api/timeline?day=", "/api/timeline?day=2026-13-01", "/api/timeline?day=2026-02-30", "/api/timeline?day=1999-01-01"] {
            assert!(get(port, bad, &h).starts_with("HTTP/1.1 400"), "{bad}");
        }
        assert!(get(port, "/api/lineage?root=a%2fb", &h).starts_with("HTTP/1.1 400"));
        assert!(get(port, &format!("/api/timeline?day={today}"), &h).starts_with("HTTP/1.1 500"));
        assert!(get(port, "/api/timeline?day=2026-11-18", "evil.example:80").starts_with("HTTP/1.1 403"));
        assert!(get(port, "/api/thread?id=mcp:abc", "evil.example:80").starts_with("HTTP/1.1 403"));
        assert!(get(port, "/", "evil.example:80").starts_with("HTTP/1.1 403"));
        assert!(get(port, "/", &format!("localhost:{port}")).contains("<title>t</title>"));
        let font = get(port, "/assets/fonts/a.woff2", &h);
        assert!(font.starts_with("HTTP/1.1 200") && font.contains("font/woff2") && font.ends_with("wOF2"));
        assert!(get(port, "/assets/../Cargo.toml", &h).starts_with("HTTP/1.1 404"));
        assert!(get(port, "/assets/missing.png", &h).starts_with("HTTP/1.1 404"));
        assert!(!safe_asset_name("../x") && !safe_asset_name("/etc/passwd") && !safe_asset_name("a//b") && safe_asset_name("fonts/caveat.woff2"));
    }

    #[test]
    fn sse_starts_with_hello_then_streams() {
        let (port, hub) = start();
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        write!(s, "GET /events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").unwrap();
        let mut r = std::io::BufReader::new(s);
        let mut lines = Vec::new();
        let mut line = String::new();
        while !lines.iter().any(|l: &String| l.starts_with("data: {\"live\"")) {
            line.clear();
            r.read_line(&mut line).unwrap();
            lines.push(line.clone());
        }
        assert!(lines.iter().any(|l| l == "event: hello\n"));
        hub.set_live("{\"n\":2}".into());
        let mut got = false;
        for _ in 0..10 {
            line.clear();
            r.read_line(&mut line).unwrap();
            if line == "data: {\"n\":2}\n" {
                got = true;
                break;
            }
        }
        assert!(got);
        hub.set_lineage(None);
        line.clear();
        r.read_line(&mut line).unwrap();
        assert_eq!(line, "\n");
        line.clear();
        r.read_line(&mut line).unwrap();
        assert_eq!(line, "event: lineage\n");
        line.clear();
        r.read_line(&mut line).unwrap();
        assert_eq!(line, "data: {\"revision\":1}\n");
    }
}
