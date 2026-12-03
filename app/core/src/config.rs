//! Edge Relay's own settings, in `~/.edge-relay/config.json`. The file is shared with the command line
//! bridge, so keys this program does not know are kept as they are.

use serde_json::{Map, Value};
use std::{fs, io, path::PathBuf};

const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no look-alikes

#[derive(Clone, Debug)]
pub struct Config {
    pub file: PathBuf,
    raw: Map<String, Value>,
}

pub fn default_file() -> PathBuf {
    crate::home_dir().join(".edge-relay").join("config.json")
}

fn new_code() -> String {
    let mut bytes = [0u8; 8];
    crate::random(&mut bytes);
    bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect()
}

/// A pairing code without its dash, in capitals: the form it is compared in.
pub fn normalize_code(code: &str) -> String {
    code.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

impl Config {
    /// Read the file, creating the pairing code on first use.
    pub fn load(file: PathBuf) -> io::Result<Config> {
        let raw = fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        let mut cfg = Config { file, raw };
        if cfg.token().is_empty() {
            cfg.raw.insert("token".into(), Value::String(new_code()));
            cfg.save()?;
        }
        Ok(cfg)
    }

    pub fn save(&self) -> io::Result<()> {
        if let Some(dir) = self.file.parent() {
            fs::create_dir_all(dir)?;
        }
        let mut text = serde_json::to_string_pretty(&Value::Object(self.raw.clone()))?;
        text.push('\n');
        fs::write(&self.file, text)
    }

    /// The pairing code. Anything that holds it can report sessions here, so it stays on this computer
    /// unless the person copies it to another of their machines.
    pub fn token(&self) -> String {
        normalize_code(self.raw.get("token").and_then(Value::as_str).unwrap_or(""))
    }

    /// The pairing code as people read it: `ABCD-2345`.
    pub fn pretty_token(&self) -> String {
        let t = self.token();
        if t.len() > 4 { format!("{}-{}", &t[..4], &t[4..]) } else { t }
    }

    pub fn port(&self) -> u16 {
        self.raw.get("port").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok()).filter(|p| *p > 0).unwrap_or(4517)
    }

    /// How long a permission request waits on the screen before the terminal asks instead.
    pub fn hold_seconds(&self) -> u64 {
        self.raw.get("holdSeconds").and_then(Value::as_u64).unwrap_or(90).min(540)
    }

    pub fn flag(&self, name: &str) -> bool {
        self.raw.get(name).and_then(Value::as_bool).unwrap_or(false)
    }

    pub fn set_flag(&mut self, name: &str, on: bool) -> io::Result<()> {
        self.raw.insert(name.into(), Value::Bool(on));
        self.save()
    }

    /// A list of texts, such as the project folders used lately.
    pub fn list(&self, name: &str) -> Vec<String> {
        self.raw.get(name).and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()).unwrap_or_default()
    }

    pub fn set_list(&mut self, name: &str, values: &[String]) -> io::Result<()> {
        self.raw.insert(name.into(), Value::Array(values.iter().cloned().map(Value::String).collect()));
        self.save()
    }

    pub fn text(&self, name: &str) -> Option<String> {
        self.raw.get(name).and_then(Value::as_str).map(str::to_owned)
    }

    pub fn set_text(&mut self, name: &str, value: &str) -> io::Result<()> {
        self.raw.insert(name.into(), Value::String(value.into()));
        self.save()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_a_code_once_and_keeps_unknown_keys() {
        let dir = std::env::temp_dir().join(format!("edge-relay-cfg-{}", std::process::id()));
        let file = dir.join("config.json");
        fs::create_dir_all(&dir).unwrap();
        fs::write(&file, r#"{"somethingElse": 7, "lan": true}"#).unwrap();
        let mut cfg = Config::load(file.clone()).unwrap();
        let code = cfg.token();
        assert_eq!(code.len(), 8);
        assert!(cfg.flag("lan"));
        cfg.set_flag("hooksOffered", true).unwrap();
        let again = Config::load(file).unwrap();
        assert_eq!(again.token(), code);
        assert!(again.flag("hooksOffered"));
        assert_eq!(again.raw.get("somethingElse"), Some(&Value::from(7)));
        assert_eq!(again.port(), 4517);
        assert_eq!(again.hold_seconds(), 90);
        assert_eq!(again.pretty_token().len(), 9);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn codes_compare_without_dash_or_case() {
        assert_eq!(normalize_code("abcd-2345"), "ABCD2345");
    }
}
