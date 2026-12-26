//! The one outgoing connection WAMT can make: to T3 Code's own server on
//! this machine, and only while control mode is on. It speaks the interface
//! T3's own apps use (a paired, scoped token and T3's orchestration calls), so
//! WAMT never writes T3's database and never reads its secrets.
//!
//! Loopback only, by construction: every address goes through
//! `loopback_addr`, and nothing here resolves a name.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

/// The orchestration protocol this client speaks. T3 answers any other 426.
const PROTOCOL: u64 = 2;
/// One whole exchange, however slowly the answer drips.
const EXCHANGE: Duration = Duration::from_secs(15);
const CONNECT: Duration = Duration::from_secs(3);
/// Longest answer read. A launch answers with the new thread's records.
const MAX_ANSWER: usize = 8 * 1024 * 1024;
/// What WAMT asks T3 for, and all it ever gets: T3 narrows a wider pairing
/// code to this.
const SCOPE: &str = "orchestration:read orchestration:operate";

#[derive(Debug, PartialEq)]
pub enum Fail {
    /// Nothing answers there, or something other than the paired T3 does.
    Down,
    /// T3 speaks another protocol version.
    Old,
    /// T3 no longer accepts the token (revoked or expired) or the code.
    Unpaired,
    /// T3 answered and refused, with its own words.
    Refused(String),
    /// The call was sent and no answer came: it may have gone through.
    NoAnswer,
}

/// Where T3 listens: a loopback address and nothing else.
pub fn loopback_addr(origin: &str) -> Option<SocketAddr> {
    let rest = origin.strip_prefix("http://")?;
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    let (host, port) = authority.rsplit_once(':')?;
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port.parse().ok().filter(|p| *p != 0)?;
    let ip: IpAddr = match host {
        "localhost" => Ipv4Addr::LOCALHOST.into(),
        "[::1]" => Ipv6Addr::LOCALHOST.into(),
        _ => host.parse::<Ipv4Addr>().ok()?.into(),
    };
    ip.is_loopback().then_some(SocketAddr::new(ip, port))
}

/// The address T3's running server wrote beside its database. It holds no
/// secret: a process id, a port and a version.
pub fn running_origin(t3_db: &Path) -> Option<String> {
    let path = t3_db.parent()?.join("server-runtime.json");
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 16 * 1024 {
        return None;
    }
    let v: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let origin = v.get("origin")?.as_str()?;
    loopback_addr(origin).map(|_| origin.to_string())
}

#[derive(Debug, PartialEq)]
pub struct Environment {
    pub id: String,
    pub version: String,
}

/// Asks who is there. Public: no token is sent, so this runs before one is.
pub fn environment(addr: SocketAddr) -> Result<Environment, Fail> {
    let (status, body) = http(addr, "GET", "/.well-known/t3/environment", &[], None).map_err(|_| Fail::Down)?;
    let v: Value = serde_json::from_slice(&body).map_err(|_| Fail::Down)?;
    let id = v.get("environmentId").and_then(Value::as_str).filter(|s| !s.is_empty());
    let (200, Some(id)) = (status, id) else { return Err(Fail::Down) };
    if v.get("orchestrationProtocolVersion").and_then(Value::as_u64) != Some(PROTOCOL) {
        return Err(Fail::Old);
    }
    let version = v.get("serverVersion").and_then(Value::as_str).unwrap_or("unknown").to_string();
    Ok(Environment { id: id.to_string(), version })
}

pub struct Grant {
    pub token: String,
    pub expires_in_s: i64,
}

/// Swaps a one-time pairing code for WAMT's own token.
pub fn pair(addr: SocketAddr, code: &str) -> Result<Grant, Fail> {
    let form = [
        ("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"),
        ("subject_token", code),
        ("subject_token_type", "urn:t3:params:oauth:token-type:environment-bootstrap"),
        ("requested_token_type", "urn:ietf:params:oauth:token-type:access_token"),
        ("scope", SCOPE),
        ("client_label", "WAMT"),
    ]
    .iter()
    .map(|(k, v)| format!("{k}={}", percent(v)))
    .collect::<Vec<_>>()
    .join("&");
    let (status, body) = http(addr, "POST", "/oauth/token", &[], Some(("application/x-www-form-urlencoded", form.as_bytes())))
        .map_err(|_| Fail::Down)?;
    match status {
        200 => {}
        400 | 401 | 403 => return Err(Fail::Unpaired),
        _ => return Err(Fail::Refused(format!("status {status}"))),
    }
    let v: Value = serde_json::from_slice(&body).map_err(|_| Fail::Refused("unreadable answer".into()))?;
    let text = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("");
    let granted = |want: &str| text("scope").split(' ').any(|s| s == want);
    let token = text("access_token");
    // The token becomes a header value: anything but plain characters is refused.
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) || text("token_type") != "Bearer" {
        return Err(Fail::Refused("no usable token".into()));
    }
    if !SCOPE.split(' ').all(granted) {
        return Err(Fail::Refused("the code does not allow control".into()));
    }
    let expires_in_s = v.get("expires_in").and_then(Value::as_f64).unwrap_or(0.0) as i64;
    Ok(Grant { token: token.to_string(), expires_in_s })
}

fn percent(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => char::from(b).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Reads with one deadline for the whole answer.
struct Wire {
    s: TcpStream,
    deadline: Instant,
    buf: Vec<u8>,
}

impl Wire {
    fn open(addr: SocketAddr) -> std::io::Result<Wire> {
        debug_assert!(addr.ip().is_loopback());
        let s = TcpStream::connect_timeout(&addr, CONNECT)?;
        s.set_nodelay(true)?;
        s.set_write_timeout(Some(CONNECT))?;
        Ok(Wire { s, deadline: Instant::now() + EXCHANGE, buf: Vec::new() })
    }

    /// Reads more into the buffer. `Ok(0)` is the end of the stream.
    fn more(&mut self) -> std::io::Result<usize> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || self.buf.len() > MAX_ANSWER {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.s.set_read_timeout(Some(left))?;
        let mut tmp = [0u8; 8192];
        let n = self.s.read(&mut tmp)?;
        self.buf.extend_from_slice(&tmp[..n]);
        Ok(n)
    }

    fn fill(&mut self, want: usize) -> std::io::Result<()> {
        while self.buf.len() < want {
            if self.more()? == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
        }
        Ok(())
    }

    /// Takes the head off the buffer: status and headers (names lowercased).
    fn head(&mut self) -> std::io::Result<(u16, Vec<(String, String)>)> {
        let end = loop {
            if let Some(at) = self.buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break at;
            }
            if self.buf.len() > 64 * 1024 || self.more()? == 0 {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
        };
        let text = String::from_utf8_lossy(&self.buf[..end]).into_owned();
        self.buf.drain(..end + 4);
        let mut lines = text.split("\r\n");
        let status = lines
            .next()
            .filter(|l| l.starts_with("HTTP/1."))
            .and_then(|l| l.split(' ').nth(1))
            .and_then(|s| s.parse().ok())
            .ok_or(std::io::ErrorKind::InvalidData)?;
        let headers = lines
            .filter_map(|l| l.split_once(':'))
            .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
            .collect();
        Ok((status, headers))
    }

    fn line(&mut self) -> std::io::Result<Vec<u8>> {
        loop {
            if let Some(at) = self.buf.windows(2).position(|w| w == b"\r\n") {
                let line = self.buf[..at].to_vec();
                self.buf.drain(..at + 2);
                return Ok(line);
            }
            if self.buf.len() > 1024 {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            if self.more()? == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
        }
    }

    fn take(&mut self, n: usize) -> std::io::Result<Vec<u8>> {
        if n > MAX_ANSWER {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        self.fill(n)?;
        Ok(self.buf.drain(..n).collect())
    }

    fn body(&mut self, headers: &[(String, String)]) -> std::io::Result<Vec<u8>> {
        let get = |k: &str| headers.iter().find(|(name, _)| name == k).map(|(_, v)| v.as_str());
        if get("transfer-encoding").is_some_and(|v| v.eq_ignore_ascii_case("chunked")) {
            let mut out = Vec::new();
            loop {
                let line = self.line()?;
                let size = std::str::from_utf8(&line).ok().and_then(|l| usize::from_str_radix(l.split(';').next()?.trim(), 16).ok());
                let size = size.filter(|n| out.len() + n <= MAX_ANSWER).ok_or(std::io::ErrorKind::InvalidData)?;
                if size == 0 {
                    return Ok(out);
                }
                out.extend(self.take(size)?);
                self.take(2)?;
            }
        }
        if let Some(n) = get("content-length") {
            return self.take(n.parse().map_err(|_| std::io::ErrorKind::InvalidData)?);
        }
        while self.more()? > 0 {}
        Ok(std::mem::take(&mut self.buf))
    }
}

fn http(addr: SocketAddr, method: &str, path: &str, headers: &[(&str, &str)], body: Option<(&str, &[u8])>) -> std::io::Result<(u16, Vec<u8>)> {
    let mut wire = Wire::open(addr)?;
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAccept: application/json\r\n");
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some((ctype, bytes)) = body {
        head.push_str(&format!("Content-Type: {ctype}\r\nContent-Length: {}\r\n", bytes.len()));
    }
    head.push_str("\r\n");
    wire.s.write_all(head.as_bytes())?;
    if let Some((_, bytes)) = body {
        wire.s.write_all(bytes)?;
    }
    let (status, headers) = wire.head()?;
    let body = wire.body(&headers)?;
    Ok((status, body))
}

/// An open, signed-in connection to the paired T3.
pub struct Link {
    wire: Wire,
    calls: u64,
}

impl Link {
    /// Connects to `origin` and signs in. The token is sent only after the
    /// server there names the environment WAMT was paired with.
    pub fn open(origin: &str, environment_id: &str, token: &str) -> Result<Link, Fail> {
        let addr = loopback_addr(origin).ok_or(Fail::Down)?;
        if environment(addr)?.id != environment_id {
            return Err(Fail::Down);
        }
        let mut wire = Wire::open(addr).map_err(|_| Fail::Down)?;
        let mut nonce = [0u8; 16];
        crate::sys::random(&mut nonce).map_err(|_| Fail::Down)?;
        let head = format!(
            "GET /ws?orchestrationProtocol={PROTOCOL} HTTP/1.1\r\nHost: {addr}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {}\r\nAuthorization: Bearer {token}\r\n\r\n",
            base64(&nonce)
        );
        wire.s.write_all(head.as_bytes()).map_err(|_| Fail::Down)?;
        let (status, headers) = wire.head().map_err(|_| Fail::Down)?;
        let upgraded = headers.iter().any(|(k, v)| k == "upgrade" && v.eq_ignore_ascii_case("websocket"));
        match status {
            101 if upgraded => Ok(Link { wire, calls: 0 }),
            401 | 403 => Err(Fail::Unpaired),
            426 => Err(Fail::Old),
            _ => Err(Fail::Down),
        }
    }

    /// Makes one call and waits for its answer.
    pub fn call(&mut self, method: &str, payload: &Value) -> Result<Value, Fail> {
        self.calls += 1;
        self.wire.deadline = Instant::now() + EXCHANGE;
        let id = self.calls.to_string();
        let request = json!({ "_tag": "Request", "id": id, "tag": method, "payload": payload, "headers": [] });
        self.send(1, request.to_string().as_bytes()).map_err(|_| Fail::NoAnswer)?;
        loop {
            let text = self.message().map_err(|_| Fail::NoAnswer)?;
            let Ok(v) = serde_json::from_slice::<Value>(&text) else { continue };
            let one = std::slice::from_ref(&v);
            for m in v.as_array().map_or(one, Vec::as_slice) {
                match m.get("_tag").and_then(Value::as_str) {
                    Some("Exit") if same_id(m.get("requestId"), &id) => return exit(m.get("exit")),
                    Some("Defect") => return Err(Fail::Refused("T3 reported an internal error".into())),
                    _ => {}
                }
            }
        }
    }

    /// Writes one frame. A client masks every frame it sends (RFC 6455).
    fn send(&mut self, opcode: u8, data: &[u8]) -> std::io::Result<()> {
        let mut mask = [0u8; 4];
        crate::sys::random(&mut mask)?;
        let mut frame = Vec::with_capacity(data.len() + 14);
        frame.push(0x80 | opcode);
        match data.len() {
            n if n < 126 => frame.push(0x80 | n as u8),
            n if n <= usize::from(u16::MAX) => {
                frame.push(0x80 | 126);
                frame.extend((n as u16).to_be_bytes());
            }
            n => {
                frame.push(0x80 | 127);
                frame.extend((n as u64).to_be_bytes());
            }
        }
        frame.extend(mask);
        frame.extend(data.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        self.wire.s.write_all(&frame)
    }

    /// Reads one whole text or binary message, answering pings on the way.
    fn message(&mut self) -> std::io::Result<Vec<u8>> {
        let mut out = Vec::new();
        loop {
            let head = self.wire.take(2)?;
            let (fin, opcode) = (head[0] & 0x80 != 0, head[0] & 0x0f);
            // No extension is offered and a server never masks.
            if head[0] & 0x70 != 0 || head[1] & 0x80 != 0 {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            let len = match head[1] {
                126 => u64::from(u16::from_be_bytes(self.wire.take(2)?.try_into().unwrap_or_default())),
                127 => u64::from_be_bytes(self.wire.take(8)?.try_into().unwrap_or_default()),
                n => u64::from(n),
            };
            let len = usize::try_from(len).ok().filter(|n| out.len().saturating_add(*n) <= MAX_ANSWER);
            let data = self.wire.take(len.ok_or(std::io::ErrorKind::InvalidData)?)?;
            match opcode {
                0..=2 => {
                    out.extend(data);
                    if fin {
                        return Ok(out);
                    }
                }
                9 => self.send(10, &data)?,
                10 => {}
                _ => return Err(std::io::ErrorKind::ConnectionAborted.into()),
            }
        }
    }
}

fn same_id(v: Option<&Value>, id: &str) -> bool {
    match v {
        Some(Value::String(s)) => s == id,
        Some(Value::Number(n)) => n.to_string() == id,
        _ => false,
    }
}

fn exit(v: Option<&Value>) -> Result<Value, Fail> {
    let v = v.unwrap_or(&Value::Null);
    if v.get("_tag").and_then(Value::as_str) == Some("Success") {
        return Ok(v.get("value").cloned().unwrap_or(Value::Null));
    }
    let cause = v.pointer("/cause/0").unwrap_or(&Value::Null);
    let error = cause.get("error").unwrap_or(&Value::Null);
    if error.get("_tag").and_then(Value::as_str) == Some("EnvironmentAuthorizationError") {
        return Err(Fail::Unpaired);
    }
    let why = error.get("message").or_else(|| cause.get("defect")).and_then(Value::as_str).unwrap_or("no reason given");
    Err(Fail::Refused(why.chars().take(300).collect()))
}

fn base64(bytes: &[u8]) -> String {
    const SET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = u32::from(c[0]) << 16 | u32::from(*c.get(1).unwrap_or(&0)) << 8 | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            let six = SET[(n >> (18 - 6 * i) & 63) as usize];
            out.push(if i <= c.len() { char::from(six) } else { '=' });
        }
    }
    out
}

/// Asks a dashboard on this machine which state folder it uses, as a mark
/// that does not name it.
pub fn dashboard_folder(addr: SocketAddr) -> Option<String> {
    let (status, body) = http(addr, "GET", "/api/control", &[], None).ok()?;
    let v: Value = serde_json::from_slice(&body).ok()?;
    (status == 200).then(|| v["folder"].as_str().map(str::to_string))?
}

/// A stand-in for T3's server, just enough of it to test against. Real T3
/// 0.1.18 answers in the same shapes.
#[cfg(test)]
pub mod fake {
    use super::*;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex, MutexGuard};

    #[derive(Default)]
    struct State {
        environment: String,
        item: Value,
        behave: String,
        connections: usize,
        tokens: Vec<String>,
        calls: Vec<(String, Value)>,
    }

    pub struct Fake {
        addr: SocketAddr,
        state: Arc<Mutex<State>>,
    }

    impl Fake {
        pub fn start(environment: &str) -> Fake {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = l.local_addr().unwrap();
            let state = Arc::new(Mutex::new(State { environment: environment.into(), ..State::default() }));
            let shared = state.clone();
            std::thread::spawn(move || {
                for s in l.incoming().flatten() {
                    let state = shared.clone();
                    std::thread::spawn(move || serve(s, &state));
                }
            });
            Fake { addr, state }
        }
        fn get(&self) -> MutexGuard<'_, State> {
            self.state.lock().unwrap()
        }
        pub fn origin(&self) -> String {
            format!("http://{}", self.addr)
        }
        pub fn set_item(&self, item: Value) {
            self.get().item = item;
        }
        pub fn behave(&self, mode: &str) {
            self.get().behave = mode.into();
        }
        pub fn become_another(&self, environment: &str) {
            self.get().environment = environment.into();
        }
        pub fn connections(&self) -> usize {
            self.get().connections
        }
        pub fn tokens(&self) -> Vec<String> {
            self.get().tokens.clone()
        }
        /// Every call but reads.
        pub fn calls(&self) -> Vec<(String, Value)> {
            self.get().calls.iter().filter(|(m, _)| m != "orchestration.getTurnItem").cloned().collect()
        }
        pub fn commands(&self) -> Vec<Value> {
            self.calls().into_iter().map(|(_, p)| p).collect()
        }
    }

    fn serve(s: TcpStream, state: &Mutex<State>) {
        let mut wire = Wire { s, deadline: Instant::now() + EXCHANGE, buf: Vec::new() };
        let end = loop {
            if let Some(at) = wire.buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break at;
            }
            if !matches!(wire.more(), Ok(n) if n > 0) {
                return;
            }
        };
        let head = String::from_utf8_lossy(&wire.buf[..end]).into_owned();
        wire.buf.drain(..end + 4);
        let header = |name: &str| {
            head.lines().filter_map(|l| l.split_once(": ")).find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.to_string())
        };
        let answer = |wire: &mut Wire, status: &str, body: Value| {
            let body = body.to_string();
            // In two chunks, as T3's server may send it.
            let (a, b) = body.split_at(body.len() / 2);
            let _ = write!(wire.s, "HTTP/1.1 {status}\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{a}\r\n{:x}\r\n{b}\r\n0\r\n\r\n", a.len(), b.len());
        };
        let behave = {
            let mut st = state.lock().unwrap();
            st.connections += 1;
            if let Some(t) = header("authorization") {
                st.tokens.push(t);
            }
            st.behave.clone()
        };
        if head.starts_with("GET /.well-known/t3/environment ") {
            let id = state.lock().unwrap().environment.clone();
            let version = if behave == "old" { 1 } else { PROTOCOL };
            return answer(&mut wire, "200 OK", json!({ "environmentId": id, "orchestrationProtocolVersion": version, "serverVersion": "0.0.0" }));
        }
        if head.starts_with("POST /oauth/token ") {
            let n = header("content-length").unwrap().parse().unwrap();
            let form = String::from_utf8(wire.take(n).unwrap()).unwrap();
            assert!(form.contains("&scope=orchestration%3Aread%20orchestration%3Aoperate&"), "{form}");
            return match form.contains("&subject_token=GOOD&") {
                true => {
                    let scope = if behave == "scope" { "orchestration:read" } else { SCOPE };
                    answer(&mut wire, "200 OK", json!({ "access_token": "token-1", "token_type": "Bearer", "expires_in": 2591999, "scope": scope }))
                }
                false => answer(&mut wire, "401 Unauthorized", json!({ "code": "auth_invalid" })),
            };
        }
        if behave == "revoked" || header("authorization").as_deref() != Some("Bearer token-1") {
            return answer(&mut wire, "401 Unauthorized", json!({ "code": "auth_invalid" }));
        }
        let _ = wire.s.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        while let Ok(h) = wire.take(2) {
            assert!(h[1] & 0x80 != 0, "a client masks its frames");
            let n = match h[1] & 0x7f {
                126 => usize::from(u16::from_be_bytes(wire.take(2).unwrap().try_into().unwrap())),
                127 => u64::from_be_bytes(wire.take(8).unwrap().try_into().unwrap()) as usize,
                n => usize::from(n),
            };
            let mask = wire.take(4).unwrap();
            let data: Vec<u8> = wire.take(n).unwrap().iter().enumerate().map(|(i, b)| b ^ mask[i % 4]).collect();
            if h[0] & 0x0f != 1 {
                continue;
            }
            let m: Value = serde_json::from_slice(&data).unwrap();
            let method = m["tag"].as_str().unwrap().to_string();
            let item = {
                let mut st = state.lock().unwrap();
                st.calls.push((method.clone(), m["payload"].clone()));
                st.item.clone()
            };
            let exit = match (behave.as_str(), method.as_str()) {
                ("silent", _) => return,
                ("refuse", _) => json!({ "_tag": "Failure", "cause": [{ "_tag": "Fail", "error": { "_tag": "OrchestrationV2DispatchCommandError", "message": "No." } }] }),
                ("scope", _) => json!({ "_tag": "Failure", "cause": [{ "_tag": "Fail", "error": { "_tag": "EnvironmentAuthorizationError", "message": "No." } }] }),
                (_, "orchestration.getTurnItem") => json!({ "_tag": "Success", "value": { "item": item } }),
                _ => json!({ "_tag": "Success", "value": { "sequence": 1 } }),
            };
            let text = json!([{ "_tag": "Exit", "requestId": m["id"], "exit": exit }]).to_string();
            // A ping first, then the answer in two fragments.
            let (a, b) = text.as_bytes().split_at(text.len() / 2);
            let mut out = vec![0x89, 0];
            for (op, part) in [(0x01, a), (0x80, b)] {
                out.push(op);
                match part.len() {
                    n if n < 126 => out.push(n as u8),
                    n => {
                        out.push(126);
                        out.extend((n as u16).to_be_bytes());
                    }
                }
                out.extend(part);
            }
            let _ = wire.s.write_all(&out);
        }
    }

    #[test]
    fn only_loopback_addresses_are_ever_called() {
        for good in ["http://127.0.0.1:3773", "http://127.0.0.1:3773/", "http://localhost:3773", "http://[::1]:3773"] {
            assert!(loopback_addr(good).is_some_and(|a| a.ip().is_loopback() && a.port() == 3773), "{good}");
        }
        for bad in [
            "http://192.168.1.5:3773", "http://0.0.0.0:3773", "https://127.0.0.1:3773", "http://127.0.0.1", "http://127.0.0.1:0", "http://127.0.0.1:99999",
            "http://127.0.0.1:3773@evil.example:80", "http://127.0.0.1:3773/x", "http://localhost.evil.example:80", "http://evil.example:80", "http://127.0.0.1:+80", "",
        ] {
            assert_eq!(loopback_addr(bad), None, "{bad}");
        }
    }

    #[test]
    fn pairing_swaps_a_good_code_for_a_narrow_token() {
        let t3 = Fake::start("env-1");
        assert_eq!(environment(t3.addr).unwrap(), Environment { id: "env-1".into(), version: "0.0.0".into() });
        let g = pair(t3.addr, "GOOD").unwrap();
        assert_eq!((g.token.as_str(), g.expires_in_s), ("token-1", 2591999));
        assert_eq!(pair(t3.addr, "BAD").err(), Some(Fail::Unpaired));
        t3.behave("scope");
        assert!(matches!(pair(t3.addr, "GOOD"), Err(Fail::Refused(_))));
    }

    #[test]
    fn the_running_server_is_found_beside_its_database() {
        let dir = std::env::temp_dir().join(format!("sb-t3link-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (db, file) = (dir.join("statev2.sqlite"), dir.join("server-runtime.json"));
        assert_eq!(running_origin(&db), None);
        std::fs::write(&file, r#"{"version":1,"origin":"http://127.0.0.1:3773"}"#).unwrap();
        assert_eq!(running_origin(&db).as_deref(), Some("http://127.0.0.1:3773"));
        std::fs::write(&file, r#"{"version":1,"origin":"http://100.64.0.1:3773"}"#).unwrap();
        assert_eq!(running_origin(&db), None);
        std::fs::write(&file, "x".repeat(20_000)).unwrap();
        assert_eq!(running_origin(&db), None);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn long_calls_and_answers_arrive_whole() {
        let t3 = Fake::start("env-1");
        for n in [10, 200, 70_000] {
            let mut link = Link::open(&t3.origin(), "env-1", "token-1").unwrap();
            t3.set_item(json!("y".repeat(n.min(60_000))));
            let got = link.call("orchestration.getTurnItem", &json!({ "text": "x".repeat(n) })).unwrap();
            assert_eq!(got["item"].as_str().unwrap().len(), n.min(60_000));
            assert_eq!(link.call("again", &json!({})).unwrap()["sequence"], 1);
        }
    }

    #[test]
    fn base64_matches_its_standard() {
        for (raw, want) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64(raw.as_bytes()), want);
        }
    }
}
