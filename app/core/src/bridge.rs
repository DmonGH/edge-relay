//! The local server Claude Code's hooks report to.
//!
//! Every event is handed to the window as it arrives. A permission request is also held open, for as long
//! as the window is showing and up to the hold time, so that a tap on Allow or Deny can answer it. With no
//! answer the request is released and Claude Code asks in the terminal as it always does.

use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::{self, Read},
    net::SocketAddr,
    sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tiny_http::{Header, Method, Request, Response, Server};

const MAX_BODY: u64 = 2 * 1024 * 1024;
const MAX_HELD: usize = 64;

// The window is sent `{"type":"hook","evt":{..},"hold":"id"|null}` when an event arrives, and
// `{"type":"release","hold":"id"}` when a held request ran out of time.
pub use crate::Sink;

pub struct Options {
    pub port: u16,
    pub token: String,
    pub hold: Duration,
    /// How long to hold for a session the app runs itself. There is no terminal to fall back to there:
    /// an unanswered request is refused, so it waits much longer.
    pub hold_own: Duration,
    /// Listen on the network, so the person's other machines can report here (with the pairing code).
    pub lan: bool,
}

pub struct Bridge {
    token: String,
    hold: Duration,
    hold_own: Duration,
    own: Mutex<HashSet<String>>,
    lan: bool,
    port: u16,
    ready: AtomicBool,
    held: Mutex<HashMap<String, mpsc::Sender<String>>>,
    guard: Mutex<(u32, Option<Instant>)>, // wrong codes in a row, locked until
    sink: Sink,
}

fn respond(request: Request, status: u16, body: &Value) {
    let header = Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]).expect("static header");
    let cache = Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).expect("static header");
    let _ = request.respond(Response::from_string(body.to_string()).with_status_code(status).with_header(header).with_header(cache));
}

fn header<'a>(request: &'a Request, name: &'static str) -> Option<&'a str> {
    request.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str())
}

fn is_local_host(host: &str) -> bool {
    let name = host.rsplit_once(':').filter(|(_, port)| port.chars().all(|c| c.is_ascii_digit())).map_or(host, |(n, _)| n);
    matches!(name.to_ascii_lowercase().as_str(), "localhost" | "127.0.0.1" | "[::1]")
}

fn same(a: &str, b: &str) -> bool {
    // Compare every byte whatever the outcome, so timing says nothing about the code.
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn new_id() -> String {
    let mut bytes = [0u8; 16];
    crate::random(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl Bridge {
    /// Start listening. Fails if the port is taken.
    pub fn start(options: Options, sink: Sink) -> io::Result<Arc<Bridge>> {
        let address: SocketAddr = (if options.lan { [0, 0, 0, 0] } else { [127, 0, 0, 1] }, options.port).into();
        let server = Server::http(address).map_err(|e| match e.downcast::<io::Error>() {
            Ok(io_error) => *io_error,
            Err(other) => io::Error::new(io::ErrorKind::Other, other.to_string()),
        })?;
        let port = server.server_addr().to_ip().map_or(options.port, |a| a.port());
        let bridge = Arc::new(Bridge {
            token: crate::config::normalize_code(&options.token),
            hold: options.hold,
            hold_own: options.hold_own,
            own: Mutex::new(HashSet::new()),
            lan: options.lan,
            port,
            ready: AtomicBool::new(false),
            held: Mutex::new(HashMap::new()),
            guard: Mutex::new((0, None)),
            sink,
        });
        let worker = bridge.clone();
        thread::Builder::new().name("edge-relay-bridge".into()).spawn(move || {
            for request in server.incoming_requests() {
                let bridge = worker.clone();
                // One short-lived thread per request: a held permission request must not block the others.
                let _ = thread::Builder::new().name("edge-relay-request".into()).spawn(move || bridge.handle(request));
            }
        })?;
        Ok(bridge)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Mark a session as one the app runs itself.
    pub fn mark_own(&self, session: &str) {
        self.own.lock().unwrap().insert(session.to_owned());
    }

    /// The window says whether it is up and listening. Until it is, nothing is held.
    pub fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::SeqCst);
        if !ready {
            self.held.lock().unwrap().clear(); // dropping the senders releases every held request
        }
    }

    /// Answer a held permission request: "allow", "deny", or anything else to hand it to the terminal.
    /// Returns false when the request is no longer waiting.
    pub fn decide(&self, hold: &str, decision: &str) -> bool {
        match self.held.lock().unwrap().remove(hold) {
            Some(sender) => sender.send(decision.to_owned()).is_ok(),
            None => false,
        }
    }

    fn authorized(&self, request: &Request) -> bool {
        let given = header(request, "X-Edge-Relay-Token")
            .or_else(|| header(request, "Authorization").and_then(|a| a.strip_prefix("Bearer ")))
            .map(crate::config::normalize_code)
            .unwrap_or_default();
        if given.is_empty() {
            return false;
        }
        let mut guard = self.guard.lock().unwrap();
        if guard.1.is_some_and(|until| Instant::now() < until) {
            return false;
        }
        if same(&given, &self.token) {
            *guard = (0, None);
            return true;
        }
        guard.0 += 1;
        if guard.0 >= 10 {
            *guard = (0, Some(Instant::now() + Duration::from_secs(60)));
        }
        false
    }

    fn handle(&self, mut request: Request) {
        // Refuse requests that reached us under another name (DNS rebinding). With network access on, other
        // machines address us by name or address, and the pairing code is what lets them in.
        if !self.lan && !header(&request, "Host").is_some_and(is_local_host) {
            return respond(request, 403, &json!({ "error": "forbidden host" }));
        }
        let path = request.url().split('?').next().unwrap_or("").to_owned();
        match (request.method(), path.as_str()) {
            (Method::Get, "/health") => respond(request, 200, &json!({ "ok": true, "name": "edge-relay" })),
            (Method::Post, "/hooks") => {
                // The code travels in a header a web page cannot set across sites, so pages open in a
                // browser on this computer cannot post here.
                if !self.authorized(&request) {
                    return respond(request, 401, &json!({ "error": "pairing code required" }));
                }
                let mut body = Vec::new();
                let read = request.as_reader().take(MAX_BODY + 1).read_to_end(&mut body);
                if read.is_err() || body.len() as u64 > MAX_BODY {
                    return respond(request, 400, &json!({ "error": "bad body" }));
                }
                let mut evt = match serde_json::from_slice::<Value>(&body) {
                    Ok(v @ Value::Object(_)) => v,
                    _ => return respond(request, 400, &json!({ "error": "bad json" })),
                };
                if let Some(machine) = header(&request, "X-Edge-Relay-Machine").filter(|m| !m.is_empty()) {
                    evt["machine_name"] = Value::String(machine.chars().take(60).collect());
                }
                let answer = self.hook(evt);
                respond(request, 200, &answer)
            }
            _ => respond(request, 404, &json!({ "error": "not found" })),
        }
    }

    /// Pass one event to the window and work out what to tell Claude Code.
    fn hook(&self, evt: Value) -> Value {
        let asks = evt.get("hook_event_name").and_then(Value::as_str) == Some("PermissionRequest");
        let own = evt.get("session_id").and_then(Value::as_str).is_some_and(|s| self.own.lock().unwrap().contains(s));
        let hold = if own { self.hold_own } else { self.hold };
        if !(asks && self.ready.load(Ordering::SeqCst) && !hold.is_zero()) {
            (self.sink)(json!({ "type": "hook", "evt": evt, "hold": null }));
            return json!({});
        }
        let id = new_id();
        let (sender, receiver) = mpsc::channel();
        {
            let mut held = self.held.lock().unwrap();
            if held.len() >= MAX_HELD {
                drop(held);
                (self.sink)(json!({ "type": "hook", "evt": evt, "hold": null }));
                return json!({});
            }
            held.insert(id.clone(), sender);
        }
        (self.sink)(json!({ "type": "hook", "evt": evt, "hold": id }));
        let decision = receiver.recv_timeout(hold);
        match decision.as_deref() {
            Ok("allow") => json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "allow" } } }),
            Ok("deny") => json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "deny", "message": "Denied from the Edge Relay touch screen." } } }),
            Ok(_) => json!({}), // "ask in the terminal"
            Err(_) => {
                // Out of time, or the window went away: the terminal asks as usual.
                self.held.lock().unwrap().remove(&id);
                (self.sink)(json!({ "type": "release", "hold": id }));
                json!({})
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpStream;

    const TOKEN: &str = "ABCD2345";

    fn start(hold_ms: u64, lan: bool) -> (Arc<Bridge>, mpsc::Receiver<Value>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let sink: Sink = Arc::new(move |v| {
            let _ = tx.lock().unwrap().send(v);
        });
        let bridge = Bridge::start(Options { port: 0, token: TOKEN.into(), hold: Duration::from_millis(hold_ms), hold_own: Duration::from_millis(hold_ms * 4), lan }, sink).unwrap();
        (bridge, rx)
    }

    /// A bare HTTP request, so the Host header can be anything. Returns (status, body).
    fn send(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let mut text = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
            text.push_str(&format!("Host: localhost:{port}\r\n"));
        }
        for (k, v) in headers {
            text.push_str(&format!("{k}: {v}\r\n"));
        }
        text.push_str("\r\n");
        text.push_str(body);
        stream.write_all(text.as_bytes()).unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).unwrap();
        let status = reply.split_whitespace().nth(1).unwrap().parse().unwrap();
        let body = reply.split("\r\n\r\n").nth(1).unwrap_or("");
        (status, serde_json::from_str(body).unwrap_or(Value::Null))
    }

    fn post(port: u16, body: &str) -> (u16, Value) {
        send(port, "POST", "/hooks?source=edge-relay", &[("X-Edge-Relay-Token", "abcd-2345"), ("Content-Type", "application/json")], body)
    }

    const ASK: &str = r#"{"hook_event_name":"PermissionRequest","session_id":"s1","tool_name":"Bash","tool_input":{"command":"git push"}}"#;

    #[test]
    fn events_reach_the_window_and_need_the_code() {
        let (bridge, seen) = start(5000, false);
        let port = bridge.port();
        assert_eq!(send(port, "GET", "/health", &[], "").0, 200);
        assert_eq!(send(port, "POST", "/hooks", &[], "{}").0, 401);
        assert_eq!(send(port, "POST", "/hooks", &[("X-Edge-Relay-Token", "WRONG999")], "{}").0, 401);
        assert_eq!(send(port, "GET", "/health", &[("Host", "evil.example:80")], "").0, 403);
        assert_eq!(send(port, "GET", "/nothing", &[], "").0, 404);
        assert_eq!(post(port, "not json").0, 400);
        assert!(seen.try_recv().is_err(), "nothing unauthorised got through");

        let (status, body) = send(
            port, "POST", "/hooks",
            &[("Authorization", "Bearer ABCD2345"), ("X-Edge-Relay-Machine", "mac-mini")],
            r#"{"hook_event_name":"UserPromptSubmit","session_id":"s1","prompt":"hi"}"#,
        );
        assert_eq!((status, body), (200, json!({})));
        let got = seen.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(got["type"], "hook");
        assert_eq!(got["hold"], Value::Null);
        assert_eq!(got["evt"]["prompt"], "hi");
        assert_eq!(got["evt"]["machine_name"], "mac-mini");
    }

    #[test]
    fn a_permission_request_is_not_held_until_the_window_is_ready() {
        let (bridge, seen) = start(5000, false);
        let started = Instant::now();
        assert_eq!(post(bridge.port(), ASK), (200, json!({})));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(seen.recv().unwrap()["hold"], Value::Null);
    }

    #[test]
    fn the_window_can_allow_deny_or_hand_back_a_held_request() {
        for (decision, behavior) in [("allow", Some("allow")), ("deny", Some("deny")), ("terminal", None)] {
            let (bridge, seen) = start(5000, false);
            bridge.set_ready(true);
            let port = bridge.port();
            let asking = thread::spawn(move || post(port, ASK));
            let got = seen.recv_timeout(Duration::from_secs(2)).unwrap();
            let hold = got["hold"].as_str().unwrap().to_owned();
            assert_eq!(hold.len(), 32);
            assert!(bridge.decide(&hold, decision));
            assert!(!bridge.decide(&hold, decision), "a request is answered once");
            let (status, body) = asking.join().unwrap();
            assert_eq!(status, 200);
            match behavior {
                Some(b) => {
                    assert_eq!(body["hookSpecificOutput"]["hookEventName"], "PermissionRequest");
                    assert_eq!(body["hookSpecificOutput"]["decision"]["behavior"], b);
                }
                None => assert_eq!(body, json!({})),
            }
        }
    }

    #[test]
    fn a_held_request_is_released_when_time_runs_out_or_the_window_goes() {
        let (bridge, seen) = start(150, false);
        bridge.set_ready(true);
        assert_eq!(post(bridge.port(), ASK), (200, json!({})));
        let hold = seen.recv().unwrap()["hold"].as_str().unwrap().to_owned();
        assert_eq!(seen.recv().unwrap(), json!({ "type": "release", "hold": hold }));
        assert!(!bridge.decide(&hold, "allow"));

        let (bridge, seen) = start(5000, false);
        bridge.set_ready(true);
        let port = bridge.port();
        let asking = thread::spawn(move || post(port, ASK));
        seen.recv_timeout(Duration::from_secs(2)).unwrap();
        bridge.set_ready(false);
        assert_eq!(asking.join().unwrap(), (200, json!({})));
    }

    #[test]
    fn a_session_the_app_runs_itself_is_held_longer() {
        let (bridge, seen) = start(150, false);
        bridge.set_ready(true);
        bridge.mark_own("s1");
        let port = bridge.port();
        let started = Instant::now();
        let asking = thread::spawn(move || post(port, ASK));
        let hold = seen.recv().unwrap()["hold"].as_str().unwrap().to_owned();
        thread::sleep(Duration::from_millis(300)); // past the ordinary hold
        assert!(bridge.decide(&hold, "allow"));
        assert_eq!(asking.join().unwrap().1["hookSpecificOutput"]["decision"]["behavior"], "allow");
        assert!(started.elapsed() >= Duration::from_millis(300));
    }

    #[test]
    fn with_network_access_on_another_machine_gets_in_with_the_code_only() {
        let (bridge, seen) = start(5000, true);
        let port = bridge.port();
        let far = ("Host", "edge-pc.local:4517");
        assert_eq!(send(port, "POST", "/hooks", &[far], "{}").0, 401);
        assert_eq!(send(port, "POST", "/hooks", &[far, ("X-Edge-Relay-Token", TOKEN)], r#"{"hook_event_name":"Stop","session_id":"m1"}"#).0, 200);
        assert_eq!(seen.recv().unwrap()["evt"]["session_id"], "m1");
    }

    #[test]
    fn ten_wrong_codes_lock_the_door_for_a_while() {
        let (bridge, _seen) = start(5000, false);
        let port = bridge.port();
        for _ in 0..10 {
            assert_eq!(send(port, "POST", "/hooks", &[("X-Edge-Relay-Token", "WRONG999")], "{}").0, 401);
        }
        assert_eq!(post(port, "{}").0, 401, "even the right code waits out the lock");
    }

    #[test]
    fn local_host_names() {
        assert!(is_local_host("localhost:4517") && is_local_host("127.0.0.1") && is_local_host("[::1]:80"));
        assert!(!is_local_host("localhost.evil.example") && !is_local_host("192.168.1.20:4517"));
    }
}
