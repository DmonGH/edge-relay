//! Adds or removes the Edge Relay entries in Claude Code's user settings (`~/.claude/settings.json`).
//! Everything else in that file is left exactly as it was, and a copy is kept beside it before each change.

use serde_json::{json, Map, Value};
use std::{fs, io, path::{Path, PathBuf}};

/// SessionStart is left out: Claude Code does not run HTTP hooks for it. A session shows up with its first message.
pub const EVENTS: &[&str] = &[
    "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest",
    "Notification", "Stop", "SubagentStart", "SubagentStop",
];

/// The longest a permission request waits on the screen (for sessions the app runs itself).
pub const OWN_HOLD_SECONDS: u64 = 570;

const MARK: &str = "/hooks?source=edge-relay";

pub struct Options<'a> {
    pub host: &'a str,
    pub port: u16,
    pub token: &'a str,
    pub hold_seconds: u64,
    pub machine: &'a str,
}

pub fn settings_file() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::home_dir().join(".claude"))
        .join("settings.json")
}

fn entry(event: &str, o: &Options) -> Value {
    json!({
        "hooks": [{
            "type": "http",
            "url": format!("http://{}:{}{}", o.host, o.port, MARK),
            "headers": { "X-Edge-Relay-Token": o.token, "X-Edge-Relay-Machine": o.machine },
            // A permission request is held until someone answers on the screen, within OWN_HOLD_SECONDS at
            // the longest. Everything else returns at once.
            "timeout": if event == "PermissionRequest" { o.hold_seconds.max(OWN_HOLD_SECONDS) + 15 } else { 5 },
        }]
    })
}

fn is_ours(group: &Value) -> bool {
    group.get("hooks").and_then(Value::as_array).is_some_and(|hooks| {
        hooks.iter().any(|h| h.get("url").and_then(Value::as_str).is_some_and(|u| u.contains(MARK)))
    })
}

/// Take our entries out, and nothing else.
pub fn strip(settings: &mut Map<String, Value>) {
    let Some(hooks) = settings.get_mut("hooks").and_then(Value::as_object_mut) else { return };
    let events: Vec<String> = hooks.keys().cloned().collect();
    for event in events {
        let Some(groups) = hooks.get_mut(&event).and_then(Value::as_array_mut) else { continue };
        let before = groups.len();
        groups.retain(|g| !is_ours(g));
        if groups.is_empty() && before > 0 {
            hooks.remove(&event);
        }
    }
    if hooks.is_empty() {
        settings.remove("hooks");
    }
}

/// Put our entries in, replacing any older ones of ours.
pub fn merge(settings: &mut Map<String, Value>, o: &Options) -> Result<(), String> {
    strip(settings);
    let hooks = settings.entry("hooks").or_insert_with(|| json!({}));
    let hooks = hooks.as_object_mut().ok_or("the \"hooks\" entry in the settings file is not an object")?;
    for event in EVENTS {
        let groups = hooks.entry(*event).or_insert_with(|| json!([]));
        groups.as_array_mut().ok_or_else(|| format!("the \"{event}\" hooks in the settings file are not a list"))?.push(entry(event, o));
    }
    Ok(())
}

pub fn has_ours(settings: &Map<String, Value>) -> bool {
    settings.get("hooks").and_then(Value::as_object).is_some_and(|hooks| {
        hooks.values().any(|groups| groups.as_array().is_some_and(|g| g.iter().any(is_ours)))
    })
}

fn read(file: &Path) -> Result<Map<String, Value>, String> {
    let text = match fs::read_to_string(file) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(e) => return Err(format!("Could not read {}: {e}", file.display())),
    };
    let text = text.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Ok(Map::new());
    }
    // A file we cannot understand is never rewritten.
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(format!("{} does not hold a settings object", file.display())),
        Err(e) => Err(format!("{} is not valid JSON ({e}). Fix it, then try again.", file.display())),
    }
}

fn write(file: &Path, settings: &Map<String, Value>) -> Result<(), String> {
    let fail = |e: io::Error| format!("Could not write {}: {e}", file.display());
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(fail)?;
    }
    if file.exists() {
        let mut backup = file.as_os_str().to_owned();
        backup.push(".edge-relay.bak");
        fs::copy(file, PathBuf::from(backup)).map_err(fail)?;
    }
    let mut text = serde_json::to_string_pretty(&Value::Object(settings.clone())).map_err(|e| e.to_string())?;
    text.push('\n');
    // Write beside the file and swap it in, so a crash never leaves half a settings file.
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".edge-relay.tmp");
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, text).map_err(fail)?;
    fs::rename(&tmp, file).map_err(fail)
}

pub fn install(file: &Path, o: &Options) -> Result<(), String> {
    let mut settings = read(file)?;
    merge(&mut settings, o)?;
    write(file, &settings)
}

pub fn uninstall(file: &Path) -> Result<(), String> {
    if !file.exists() {
        return Ok(());
    }
    let mut settings = read(file)?;
    if !has_ours(&settings) {
        return Ok(());
    }
    strip(&mut settings);
    write(file, &settings)
}

/// Whether the settings already carry our entries, pointing at this port with this code.
pub fn installed(file: &Path, o: &Options) -> bool {
    let Ok(settings) = read(file) else { return false };
    let mut wanted = Map::new();
    if merge(&mut wanted, o).is_err() {
        return false;
    }
    let ours = |s: &Map<String, Value>, event: &str| -> Option<Value> {
        s.get("hooks")?.get(event)?.as_array()?.iter().find(|g| is_ours(g)).cloned()
    };
    EVENTS.iter().all(|e| ours(&settings, e).is_some() && ours(&settings, e) == ours(&wanted, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    const O: Options = Options { host: "localhost", port: 4517, token: "ABCD2345", hold_seconds: 90, machine: "desk" };

    #[test]
    fn install_is_idempotent_and_uninstall_leaves_other_hooks_alone() {
        let original = json!({ "model": "x", "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "echo hi" }] }] }, "z": 1 });
        let mut s = original.as_object().unwrap().clone();
        merge(&mut s, &O).unwrap();
        merge(&mut s, &O).unwrap();
        assert_eq!(s["hooks"]["Stop"].as_array().unwrap().len(), 2);
        assert_eq!(s["hooks"]["PermissionRequest"].as_array().unwrap().len(), 1);
        assert_eq!(s["hooks"]["PermissionRequest"][0]["hooks"][0]["timeout"], 585);
        assert_eq!(s["hooks"]["Stop"][1]["hooks"][0]["url"], "http://localhost:4517/hooks?source=edge-relay");
        assert!(s["hooks"].get("SessionStart").is_none());
        assert!(has_ours(&s));
        strip(&mut s);
        assert_eq!(Value::Object(s.clone()), original);
        assert_eq!(s.keys().collect::<Vec<_>>(), ["model", "hooks", "z"], "key order is kept");
    }

    #[test]
    fn files_round_trip_with_a_backup_and_bad_json_is_left_alone() {
        let dir = std::env::temp_dir().join(format!("edge-relay-hooks-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("settings.json");

        install(&file, &O).unwrap(); // no file yet
        assert!(installed(&file, &O));
        assert!(!installed(&file, &Options { port: 9999, ..O }), "entries for another port do not count");
        uninstall(&file).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap().trim(), "{}");

        fs::write(&file, "\u{feff}{ \"model\": \"x\" }").unwrap();
        install(&file, &O).unwrap();
        assert_eq!(fs::read_to_string(dir.join("settings.json.edge-relay.bak")).unwrap(), "\u{feff}{ \"model\": \"x\" }");
        uninstall(&file).unwrap();
        assert_eq!(read(&file).unwrap(), json!({ "model": "x" }).as_object().unwrap().clone());

        fs::write(&file, "{ not json").unwrap();
        assert!(install(&file, &O).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "{ not json");
        assert!(!installed(&file, &O));
        fs::remove_dir_all(dir).unwrap();
    }
}
