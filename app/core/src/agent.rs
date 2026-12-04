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
    io::{BufRead, BufReader, Read, Write},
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

// No quotation marks, percent signs or shell marks in this text: on Windows it may pass through cmd.
const SUGGEST_PROMPT: &str = "You suggest what the user of a coding assistant might say next. You are given the last exchange. Reply with a JSON array of exactly 3 strings and nothing else. Each string is a message the user could send next, written in their voice, at most 9 words, specific to this exchange, and each different in kind, for example one to act on the answer, one to check it and one to learn more.";

/// At most `max` characters of `text`: its start, or its end when `tail` is set.
/// The modes the app offers: ask before changes, edit files freely, plan only, and let Claude judge.
/// Skipping every check is left out on purpose: that belongs in a sandbox, not on a touch screen.
pub const MODES: [&str; 4] = ["default", "acceptEdits", "plan", "auto"];

fn clip(text: &str, max: usize, tail: bool) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    if tail { text.chars().skip(count - max).collect() } else { text.chars().take(max).collect() }
}

/// The suggestions in a model's answer: the first JSON array of strings in it, tidied. Anything else gives none.
pub fn parse_suggestions(answer: &str) -> Vec<String> {
    let (Some(from), Some(to)) = (answer.find('['), answer.rfind(']')) else { return Vec::new() };
    if to < from {
        return Vec::new();
    }
    let Ok(list) = serde_json::from_str::<Vec<serde_json::Value>>(&answer[from..=to]) else { return Vec::new() };
    list.iter()
        .filter_map(|v| v.as_str())
        .map(|t| t.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|t| !t.is_empty() && t.chars().count() <= 90)
        .take(3)
        .collect()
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

    /// Three things the person might say next, after `prompt` was answered with `reply`. A small, separate
    /// request to Claude Code's fastest model, with no tools, no project and none of the person's hooks,
    /// so it neither touches anything nor shows up as a session.
    pub fn suggest(&self, prompt: &str, reply: &str) -> Result<Vec<String>, String> {
        let launcher = self.launcher.lock().unwrap().clone().ok_or("Claude Code was not found on this computer.")?;
        let folder = crate::home_dir().join(".edge-relay").join("suggest");
        std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        let mut command = Command::new(&launcher.program);
        command
            .args(&launcher.prefix)
            .args(["-p", "--model", "haiku", "--tools", "", "--setting-sources", "project,local", "--strict-mcp-config"])
            .args(["--no-session-persistence", "--output-format", "json", "--system-prompt", SUGGEST_PROMPT])
            .current_dir(&folder)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        hide_window(&mut command);
        let mut child = command.spawn().map_err(|e| format!("Could not start Claude Code: {e}"))?;
        let ask = format!("The user asked:\n{}\n\nThe assistant answered:\n{}\n", clip(prompt, 600, false), clip(reply, 1500, true));
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(ask.as_bytes());
        }
        let mut stdout = child.stdout.take().ok_or("no output from Claude Code")?;
        let child = Arc::new(Mutex::new(child));
        // A request that hangs must not leave a process behind.
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let watched = child.clone();
        std::thread::spawn(move || {
            if done_rx.recv_timeout(std::time::Duration::from_secs(30)).is_err() {
                let _ = watched.lock().unwrap().kill();
            }
        });
        let mut out = String::new();
        let read = stdout.read_to_string(&mut out);
        let _ = done_tx.send(());
        let _ = child.lock().unwrap().wait();
        read.map_err(|e| e.to_string())?;
        let answer: serde_json::Value = serde_json::from_str(out.trim()).map_err(|_| "Claude Code gave no suggestions.".to_string())?;
        if answer["is_error"].as_bool().unwrap_or(false) {
            return Err(answer["result"].as_str().unwrap_or("Claude Code gave no suggestions.").to_string());
        }
        Ok(parse_suggestions(answer["result"].as_str().unwrap_or("")))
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
                        || (kind == "system" && matches!(subtype, "init" | "api_retry" | "task_summary"))
                        // A change of mode, whoever made it (accepting a plan changes it too).
                        || (kind == "system" && subtype == "status" && message.get("permissionMode").is_some_and(Value::is_string));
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

    /// How much the session may do without asking: one of [`MODES`]. Takes effect from its next step.
    pub fn set_mode(&self, id: &str, mode: &str) -> Result<(), String> {
        if !MODES.contains(&mode) {
            return Err(format!("{mode} is not a mode this app sets."));
        }
        let request = format!("mode-{}", self.next.fetch_add(1, Ordering::SeqCst));
        self.write(id, json!({ "type": "control_request", "request_id": request, "request": { "subtype": "set_permission_mode", "mode": mode } }))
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

    #[test]
    fn suggestions_are_read_from_a_model_answer() {
        assert_eq!(parse_suggestions(r#"["Run the tests", "Show  me\nthe diff", "Why that way?"]"#), ["Run the tests", "Show me the diff", "Why that way?"]);
        assert_eq!(parse_suggestions("Here you go:\n```json\n[\"One\", \"Two\", \"Three\", \"Four\"]\n```"), ["One", "Two", "Three"]);
        assert_eq!(parse_suggestions(&format!(r#"["{}", "", 3, "Short one"]"#, "x".repeat(91))), ["Short one"]);
        assert!(parse_suggestions("I have no suggestions.").is_empty());
        assert!(parse_suggestions("] not a list [").is_empty());
    }

    #[test]
    fn long_text_is_clipped_at_either_end() {
        assert_eq!(clip("héllo wörld", 5, false), "héllo");
        assert_eq!(clip("héllo wörld", 5, true), "wörld");
        assert_eq!(clip("short", 50, true), "short");
    }


    /// Stands in for Claude Code: reports a session, then answers each line it is given, until its input closes.
    const FAKE: &str = r#"echo '{"type":"system","subtype":"init","session_id":"sess-1","cwd":"x"}'
echo 'not json'
echo '{"type":"system","subtype":"hook_started"}'
echo '{"type":"system","subtype":"status","status":"requesting"}'
while IFS= read -r line; do
  case "$line" in
    *set_permission_mode*) echo '{"type":"system","subtype":"status","permissionMode":"plan"}' ;;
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

        agents.set_mode(&id, "plan").unwrap();
        assert_eq!(next(&seen)["msg"]["permissionMode"], "plan"); // the other status chatter was dropped
        assert!(agents.set_mode(&id, "bypassPermissions").is_err(), "never from the touch screen");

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
