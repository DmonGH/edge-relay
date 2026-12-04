//! A stand-in for the app's window, for testing the core against the real Claude Code without Windows.
//! Prints every message for the window as one JSON line, and reads commands as JSON lines:
//!   {"cmd":"start","folder":"/path"}   {"cmd":"send","id":"a1","text":"hi"}   {"cmd":"interrupt","id":"a1"}
//!   {"cmd":"stop","id":"a1"}           {"cmd":"decide","hold":"...","decision":"allow"}   {"cmd":"ready"}
//!   {"cmd":"voice_start","says":"words"}   {"cmd":"voice_stop"}   {"cmd":"voice_cancel"}
//! Hook entries for the sessions it starts are passed on the command line, so no settings file is touched.
use edge_relay_core::{agent::{find_claude, Agents}, bridge::{Bridge, Options}, hooks, voice::{Recognizer, Voice, RATE}, Sink};
use serde_json::{json, Map, Value};
use std::{io::BufRead, path::Path, sync::{Arc, Mutex}, time::Duration};

fn res(r: Result<String, String>) -> Value {
    match r {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "error": e }),
    }
}

struct Says(Arc<Mutex<String>>);
impl Recognizer for Says {
    fn transcribe(&self, _: &[f32]) -> Result<String, String> {
        Ok(self.0.lock().unwrap().clone())
    }
}

fn main() {
    let port: u16 = std::env::args().nth(1).and_then(|p| p.parse().ok()).unwrap_or(4588);
    let sink: Sink = Arc::new(|message| println!("{message}"));
    let token = "TESTCODE";
    let bridge = Bridge::start(
        Options { port, token: token.into(), hold: Duration::from_secs(5), hold_own: Duration::from_secs(120), lan: false },
        sink.clone(),
    )
    .expect("the port is free");
    let marker = bridge.clone();
    let agents = Agents::new(sink.clone(), Arc::new(move |session| marker.mark_own(session)), find_claude(None));
    let mut settings = Map::new();
    hooks::merge(&mut settings, &hooks::Options { host: "localhost", port, token, hold_seconds: 90, machine: "test-host" }).unwrap();
    agents.set_extra(vec!["--settings".into(), Value::Object(settings).to_string()]);

    // Voice with a stand-in for the speech model and the microphone: "voice_start" plays a second of
    // sound and then quiet into a real session, which reports the text given as "says".
    let says = Arc::new(Mutex::new(String::new()));
    let voice = Voice::new(sink.clone());
    voice.set_recognizer(Arc::new(Says(says.clone())));

    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let Ok(c) = serde_json::from_str::<Value>(&line) else { continue };
        let text = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        let reply = match text("cmd").as_str() {
            "ready" => { bridge.set_ready(true); json!(null) }
            "start" => res(agents.start(Path::new(&text("folder")), None)),
            "send" => res(agents.send(&text("id"), &text("text")).map(|_| String::new())),
            "mode" => res(agents.set_mode(&text("id"), &text("mode")).map(|_| String::new())),
            "interrupt" => res(agents.interrupt(&text("id")).map(|_| String::new())),
            "stop" => { agents.stop(&text("id")); json!(null) }
            "suggest" => match agents.suggest(&text("prompt"), &text("reply")) { Ok(list) => json!({ "ok": list }), Err(e) => json!({ "error": e }) },
            "scan" => edge_relay_core::insight::scan(Path::new(&text("folder"))).unwrap_or_else(|e| json!({ "error": e })),
            "voice_start" => {
                *says.lock().unwrap() = text("says");
                res(voice.begin().map(|audio| {
                    std::thread::spawn(move || {
                        for i in 0..40 {
                            let loud = if i < 12 { 0.2 } else { 0.001 };
                            let chunk: Vec<f32> = (0..RATE / 10).map(|n| (n as f32 * 0.2).sin() * loud).collect();
                            if audio.send(chunk).is_err() {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(100));
                        }
                    });
                    String::new()
                }))
            }
            "voice_stop" => { voice.finish(); json!(null) }
            "voice_cancel" => { voice.cancel(); json!(null) }
            "decide" => json!(bridge.decide(&text("hold"), &text("decision"))),
            _ => json!("unknown"),
        };
        println!("{}", json!({ "type": "reply", "n": c.get("n"), "value": reply }));
    }
    agents.stop_all();
}
