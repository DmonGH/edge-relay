//! Claude Code sessions the app runs itself, with no terminal.
//!
//! Each one is a `claude -p` process in stream-json mode: what the person says is written to its input as
//! one JSON line, and every line it prints (text as it streams, tool calls, results) is handed to the window.
//! Permission requests do not come through here: Claude Code sends those to the hook server (`bridge`).

use crate::Sink;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    ffi::OsString,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex},
    thread,
    time::Duration,
};

/// How to start Claude Code: the program, and any arguments that go before ours.
#[derive(Clone, Debug, PartialEq)]
pub struct Launcher {
    pub program: PathBuf,
    pub prefix: Vec<OsString>,
}

/// Called with a session's id as soon as Claude Code reports it.
pub type OnSession = Arc<dyn Fn(&str) + Send + Sync>;

struct Agent {
    stdin: Option<ChildStdin>,
    child: Arc<Mutex<Child>>,
}

pub struct Agents {
    sink: Sink,
    on_session: OnSession,
    launcher: Mutex<Option<Launcher>>,
    extra: Mutex<Vec<String>>,
    running: Arc<Mutex<HashMap<String, Agent>>>,
    next: AtomicU64,
}

fn is_file(path: &Path) -> bool {
    path.is_file()
}

/// Find Claude Code on this computer: the path the person set, the installer's own folder, then PATH.
pub fn find_claude(configured: Option<&str>) -> Option<Launcher> {
    let direct = |program: PathBuf| Launcher { program, prefix: Vec::new() };
    // A .cmd or .bat file is a script for the command prompt, not a program.
    let wrap = |path: PathBuf| match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("cmd") | Some("bat") => Launcher { program: PathBuf::from("cmd"), prefix: vec!["/C".into(), path.into_os_string()] },
        _ => direct(path),
    };
    if let Some(path) = configured.map(str::trim).filter(|p| !p.is_empty()).map(PathBuf::from) {
        if is_file(&path) {
            return Some(wrap(path));
        }
    }
    let names: &[&str] = if cfg!(windows) { &["claude.exe", "claude.cmd"] } else { &["claude"] };
    let mut folders = vec![crate::home_dir().join(".local").join("bin")];
    if let Some(path) = std::env::var_os("PATH") {
        folders.extend(std::env::split_paths(&path));
    }
    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            folders.push(PathBuf::from(appdata).join("npm"));
        }
    }
    for name in names {
        for folder in &folders {
            let candidate = folder.join(name);
            if is_file(&candidate) {
                return Some(wrap(candidate));
            }
        }
    }
    None
}

fn hide_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashes up behind the app
    }
    #[cfg(not(windows))]
    let _ = command;
}

impl Agents {
    pub fn new(sink: Sink, on_session: OnSession, launcher: Option<Launcher>) -> Agents {
        Agents { sink, on_session, launcher: Mutex::new(launcher), extra: Mutex::new(Vec::new()), running: Arc::new(Mutex::new(HashMap::new())), next: AtomicU64::new(1) }
    }

    pub fn set_launcher(&self, launcher: Option<Launcher>) {
        *self.launcher.lock().unwrap() = launcher;
    }

    /// Extra arguments for every session, such as `--model`, from the person's settings.
    pub fn set_extra(&self, extra: Vec<String>) {
        *self.extra.lock().unwrap() = extra;
    }

    pub fn has_launcher(&self) -> bool {
        self.launcher.lock().unwrap().is_some()
    }

    /// Start a session in `folder`, optionally picking up an earlier one. Returns the id the window uses for it.
    pub fn start(&self, folder: &Path, resume: Option<&str>) -> Result<String, String> {
        let launcher = self.launcher.lock().unwrap().clone().ok_or("Claude Code was not found on this computer. Install it, sign in once in a terminal, then try again.")?;
        if !folder.is_dir() {
            return Err(format!("The folder {} does not exist.", folder.display()));
        }
        let mut command = Command::new(&launcher.program);
        command
            .args(&launcher.prefix)
            .args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages"])
            .current_dir(folder)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(session) = resume.filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
            command.args(["--resume", session]);
        }
        command.args(self.extra.lock().unwrap().iter());
        hide_window(&mut command);
        let mut child = command.spawn().map_err(|e| format!("Could not start Claude Code ({}): {e}", launcher.program.display()))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("no output from Claude Code")?;
        let stderr = child.stderr.take().ok_or("no error output from Claude Code")?;
        let id = format!("a{}", self.next.fetch_add(1, Ordering::SeqCst));
        let child = Arc::new(Mutex::new(child));
        self.running.lock().unwrap().insert(id.clone(), Agent { stdin, child: child.clone() });

        // What it prints on its error stream is kept, to explain an exit.
        let complaints = Arc::new(Mutex::new(String::new()));
        let complaints_in = complaints.clone();
        let _ = thread::Builder::new().name("edge-relay-agent-err".into()).spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut kept = complaints_in.lock().unwrap();
                if kept.len() < 4000 {
                    kept.push_str(&line);
                    kept.push('\n');
                }
            }
        });

        let sink = self.sink.clone();
        let on_session = self.on_session.clone();
        let running = self.running.clone();
        let agent_id = id.clone();
        thread::Builder::new()
            .name("edge-relay-agent".into())
            .spawn(move || {
                let mut announced = false;
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
                    let subtype = message.get("subtype").and_then(Value::as_str).unwrap_or("");
                    if !announced {
                        if let Some(session) = message.get("session_id").and_then(Value::as_str) {
                            announced = true;
                            on_session(session);
                        }
                    }
                    // Only what the conversation view shows goes to the window.
                    let wanted = matches!(kind, "assistant" | "user" | "result" | "stream_event" | "control_response")
                        || (kind == "system" && matches!(subtype, "init" | "api_retry" | "task_summary"));
                    if wanted {
                        sink(json!({ "type": "agent", "id": agent_id, "msg": message }));
                    }
                }
                // Output closed: the process is finishing.
                let code = child.lock().unwrap().wait().ok().and_then(|s| s.code());
                running.lock().unwrap().remove(&agent_id);
                thread::sleep(Duration::from_millis(50)); // let the error stream reader finish
                let detail = complaints.lock().unwrap().trim().to_owned();
                sink(json!({ "type": "agent_exit", "id": agent_id, "code": code, "detail": detail }));
            })
            .map_err(|e| e.to_string())?;
        Ok(id)
    }

    fn write(&self, id: &str, line: Value) -> Result<(), String> {
        let mut running = self.running.lock().unwrap();
        let agent = running.get_mut(id).ok_or("That conversation has ended.")?;
        let stdin = agent.stdin.as_mut().ok_or("That conversation is closing.")?;
        let mut text = line.to_string();
        text.push('\n');
        stdin.write_all(text.as_bytes()).and_then(|_| stdin.flush()).map_err(|e| format!("Claude Code is not listening: {e}"))
    }

    /// Say something to a session.
    pub fn send(&self, id: &str, text: &str) -> Result<(), String> {
        self.write(id, json!({ "type": "user", "message": { "role": "user", "content": text }, "parent_tool_use_id": null }))
    }

    /// Stop the reply in progress. The session stays open for the next message.
    pub fn interrupt(&self, id: &str) -> Result<(), String> {
        let request = format!("stop-{}", self.next.fetch_add(1, Ordering::SeqCst));
        self.write(id, json!({ "type": "control_request", "request_id": request, "request": { "subtype": "interrupt" } }))
    }

    /// End a session: close its input so it can finish cleanly, and make sure it is gone shortly after.
    pub fn stop(&self, id: &str) {
        let child = {
            let mut running = self.running.lock().unwrap();
            let Some(agent) = running.get_mut(id) else { return };
            agent.stdin = None;
            agent.child.clone()
        };
        let _ = thread::Builder::new().name("edge-relay-agent-stop".into()).spawn(move || {
            for _ in 0..30 {
                thread::sleep(Duration::from_millis(100));
                if matches!(child.lock().unwrap().try_wait(), Ok(Some(_))) {
                    return;
                }
            }
            let _ = child.lock().unwrap().kill();
        });
    }

    /// End every session at once, when the app closes.
    pub fn stop_all(&self) {
        for agent in self.running.lock().unwrap().values_mut() {
            agent.stdin = None;
            let _ = agent.child.lock().unwrap().kill();
        }
    }

    pub fn count(&self) -> usize {
        self.running.lock().unwrap().len()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// Stands in for Claude Code: reports a session, then answers each line it is given, until its input closes.
    const FAKE: &str = r#"echo '{"type":"system","subtype":"init","session_id":"sess-1","cwd":"x"}'
echo 'not json'
echo '{"type":"system","subtype":"hook_started"}'
while IFS= read -r line; do
  case "$line" in
    *interrupt*) echo '{"type":"control_response","response":{"subtype":"success"}}' ;;
    *) printf '{"type":"result","subtype":"success","echo":%s}\n' "$line" ;;
  esac
done
echo 'bye' >&2
exit 3"#;

    fn agents() -> (Agents, mpsc::Receiver<Value>, mpsc::Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let (stx, srx) = mpsc::channel();
        let stx = Mutex::new(stx);
        let launcher = Launcher { program: "sh".into(), prefix: vec!["-c".into(), FAKE.into(), "fake".into()] };
        let agents = Agents::new(
            Arc::new(move |v| { let _ = tx.lock().unwrap().send(v); }),
            Arc::new(move |s| { let _ = stx.lock().unwrap().send(s.to_owned()); }),
            Some(launcher),
        );
        (agents, rx, srx)
    }

    fn next(rx: &mpsc::Receiver<Value>) -> Value {
        rx.recv_timeout(Duration::from_secs(5)).expect("a message from the agent")
    }

    #[test]
    fn a_session_starts_talks_stops_a_reply_and_ends() {
        let (agents, seen, sessions) = agents();
        let id = agents.start(&std::env::temp_dir(), None).unwrap();
        let init = next(&seen);
        assert_eq!((init["type"].as_str(), init["id"].as_str()), (Some("agent"), Some(id.as_str())));
        assert_eq!(init["msg"]["subtype"], "init");
        assert_eq!(sessions.recv_timeout(Duration::from_secs(5)).unwrap(), "sess-1");

        agents.send(&id, "hello \"there\"\nline two").unwrap();
        let reply = next(&seen); // the junk line and the hook chatter were dropped on the way
        assert_eq!(reply["msg"]["type"], "result");
        assert_eq!(reply["msg"]["echo"]["message"]["content"], "hello \"there\"\nline two");
        assert_eq!(reply["msg"]["echo"]["parent_tool_use_id"], Value::Null);

        agents.interrupt(&id).unwrap();
        assert_eq!(next(&seen)["msg"]["type"], "control_response");

        assert_eq!(agents.count(), 1);
        agents.stop(&id);
        let exit = next(&seen);
        assert_eq!(exit, json!({ "type": "agent_exit", "id": id, "code": 3, "detail": "bye" }));
        assert_eq!(agents.count(), 0);
        assert!(agents.send(&id, "anyone?").is_err());
    }

    #[test]
    fn starting_fails_plainly_without_claude_or_without_the_folder() {
        let (agents, _seen, _sessions) = agents();
        assert!(agents.start(Path::new("/no/such/folder/anywhere"), None).unwrap_err().contains("does not exist"));
        agents.set_launcher(None);
        assert!(agents.start(&std::env::temp_dir(), None).unwrap_err().contains("not found"));
        agents.set_launcher(Some(Launcher { program: "/no/such/program".into(), prefix: vec![] }));
        assert!(agents.start(&std::env::temp_dir(), None).unwrap_err().contains("Could not start"));
    }

    #[test]
    fn closing_the_app_ends_every_session() {
        let (agents, seen, _sessions) = agents();
        let a = agents.start(&std::env::temp_dir(), None).unwrap();
        let b = agents.start(&std::env::temp_dir(), Some("abc-123")).unwrap();
        assert_ne!(a, b);
        agents.stop_all();
        let mut exits = 0;
        while exits < 2 {
            if next(&seen)["type"] == "agent_exit" {
                exits += 1;
            }
        }
        assert_eq!(agents.count(), 0);
    }

    #[test]
    fn claude_is_found_where_the_person_says_it_is() {
        let dir = std::env::temp_dir().join(format!("edge-relay-find-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("claude-here");
        let script = dir.join("claude.cmd");
        std::fs::write(&exe, "").unwrap();
        std::fs::write(&script, "").unwrap();
        assert_eq!(find_claude(Some(exe.to_str().unwrap())).unwrap(), Launcher { program: exe.clone(), prefix: vec![] });
        let wrapped = find_claude(Some(script.to_str().unwrap())).unwrap();
        assert_eq!(wrapped.program, PathBuf::from("cmd"));
        assert_eq!(wrapped.prefix, vec![OsString::from("/C"), script.clone().into_os_string()]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
