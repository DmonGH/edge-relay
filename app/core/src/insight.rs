//! A quick read of a project folder: how big it is, what it is written in, which files lean on which,
//! and what changed lately. Everything is worked out locally from the files themselves.

use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Component, Path},
    process::{Command, Stdio},
};

const SKIP_DIRS: &[&str] = &[
    "node_modules", "target", "dist", "build", "out", "vendor", "venv", "env", "__pycache__", "coverage", "bin", "obj", "Pods", "DerivedData",
];
const MAX_FILES: usize = 6000;
const MAX_DEPTH: usize = 14;
const MAX_PARSE_BYTES: u64 = 400 * 1024;
const MAX_NODES: usize = 220;

fn language(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "js" | "jsx" | "mjs" | "cjs" => "JavaScript",
        "ts" | "tsx" | "mts" | "cts" => "TypeScript",
        "py" => "Python",
        "rs" => "Rust",
        "go" => "Go",
        "c" | "h" => "C",
        "cc" | "cpp" | "cxx" | "hpp" | "hh" => "C++",
        "cs" => "C#",
        "java" => "Java",
        "kt" | "kts" => "Kotlin",
        "swift" => "Swift",
        "rb" => "Ruby",
        "php" => "PHP",
        "html" | "htm" => "HTML",
        "css" | "scss" | "sass" | "less" => "CSS",
        "vue" => "Vue",
        "svelte" => "Svelte",
        "astro" => "Astro",
        "sql" => "SQL",
        "sh" | "bash" | "ps1" | "bat" | "cmd" => "Shell",
        "md" | "mdx" => "Markdown",
        "json" | "yaml" | "yml" | "toml" => "Config",
        _ => return None,
    })
}

struct File {
    rel: String, // with forward slashes, from the project folder
    lang: &'static str,
    lines: usize,
    text: Option<String>,
}

fn walk(root: &Path) -> (Vec<File>, bool) {
    let mut files = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    let mut cut = false;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_symlink() {
                continue; // never follow links out of the project
            }
            let path = entry.path();
            if kind.is_dir() {
                if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) || depth >= MAX_DEPTH {
                    continue;
                }
                stack.push((path, depth + 1));
                continue;
            }
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            let Some(lang) = language(&ext) else { continue };
            if name.ends_with(".min.js") || name.ends_with(".lock") || name == "package-lock.json" {
                continue;
            }
            if files.len() >= MAX_FILES {
                cut = true;
                continue;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let text = if size <= MAX_PARSE_BYTES { fs::read(&path).ok().map(|b| String::from_utf8_lossy(&b).into_owned()) } else { None };
            // A file too big to read is almost always generated or bundled, so it is not counted as written code.
            let Some(text) = text else { continue };
            let lines = text.lines().count();
            let text = Some(text);
            let rel = path.strip_prefix(root).unwrap_or(&path).components().filter_map(|c| match c {
                Component::Normal(p) => Some(p.to_string_lossy().into_owned()),
                _ => None,
            }).collect::<Vec<_>>().join("/");
            files.push(File { rel, lang, lines, text });
        }
    }
    (files, cut)
}

/// Join a relative reference onto a file's folder: ("src/a/b.ts", "../c") gives "src/c".
fn join(from_dir: &str, spec: &str) -> Option<String> {
    let mut parts: Vec<&str> = if from_dir.is_empty() { Vec::new() } else { from_dir.split('/').collect() };
    for piece in spec.split('/') {
        match piece {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

fn dir_of(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(d, _)| d)
}

/// The text between the first pair of quotes after `at`.
fn quoted(line: &str, at: usize) -> Option<&str> {
    let rest = line.get(at..)?;
    let start = rest.find(['"', '\''])?;
    let quote = rest[start..].chars().next()?;
    let body = &rest[start + 1..];
    Some(&body[..body.find(quote)?])
}

fn find_first<'a>(known: &'a HashSet<&str>, candidates: impl IntoIterator<Item = String>) -> Option<&'a str> {
    candidates.into_iter().find_map(|c| known.get(c.as_str()).copied())
}

fn script_targets(base: String) -> Vec<String> {
    const EXT: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "vue", "svelte", "astro", "css", "scss", "json"];
    let mut out = vec![base.clone()];
    // "./x.js" in TypeScript source means x.ts
    let stem = base.rsplit_once('.').filter(|(_, e)| matches!(*e, "js" | "jsx" | "mjs" | "cjs")).map(|(s, _)| s.to_owned());
    for root in std::iter::once(base.clone()).chain(stem) {
        out.extend(EXT.iter().map(|e| format!("{root}.{e}")));
        out.extend(EXT.iter().map(|e| format!("{root}/index.{e}")));
    }
    out
}

/// The files `file` leans on, by reading its import lines.
fn links<'a>(file: &File, known: &'a HashSet<&str>) -> Vec<&'a str> {
    let Some(text) = &file.text else { return Vec::new() };
    let dir = dir_of(&file.rel);
    let mut out = Vec::new();
    let mut add = |hit: Option<&'a str>| {
        if let Some(h) = hit {
            if h != file.rel && !out.contains(&h) {
                out.push(h);
            }
        }
    };
    match file.lang {
        "JavaScript" | "TypeScript" | "Vue" | "Svelte" | "Astro" => {
            for line in text.lines() {
                let t = line.trim_start();
                let mut specs = Vec::new();
                if t.starts_with("import ") || t.starts_with("export ") || t.starts_with("} from") {
                    if let Some(at) = t.rfind(" from ").map(|i| i + 5).or_else(|| t.starts_with("import ").then_some(6)) {
                        specs.extend(quoted(t, at));
                    }
                }
                for key in ["require(", "import("] {
                    let mut from = 0;
                    while let Some(i) = t[from..].find(key) {
                        let at = from + i + key.len();
                        specs.extend(quoted(t, at).filter(|_| t[at..].trim_start().starts_with(['"', '\''])));
                        from = at;
                    }
                }
                for spec in specs {
                    if spec.starts_with('.') {
                        add(join(dir, spec).and_then(|base| find_first(known, script_targets(base))));
                    }
                }
            }
        }
        "CSS" => {
            for line in text.lines() {
                let t = line.trim_start();
                if t.starts_with("@import") || t.starts_with("@use") {
                    if let Some(spec) = quoted(t, 0).filter(|s| !s.contains("://")) {
                        add(join(dir, spec).and_then(|b| find_first(known, [b.clone(), format!("{b}.css"), format!("{b}.scss")])));
                    }
                }
            }
        }
        "Python" => {
            let module = |from_dir: &str, dotted: &str| -> Option<&'a str> {
                let path = dotted.replace('.', "/");
                let base = if from_dir.is_empty() { path.clone() } else { format!("{from_dir}/{path}") };
                find_first(known, [format!("{base}.py"), format!("{base}/__init__.py"), format!("{path}.py"), format!("{path}/__init__.py"), format!("src/{path}.py"), format!("src/{path}/__init__.py")])
            };
            for line in text.lines() {
                let t = line.trim_start();
                if let Some(rest) = t.strip_prefix("from ") {
                    let Some((source, names)) = rest.split_once(" import ") else { continue };
                    let source = source.trim();
                    let dots = source.chars().take_while(|c| *c == '.').count();
                    let mut base = dir.to_owned();
                    for _ in 1..dots {
                        base = dir_of(&base).to_owned();
                    }
                    let name = &source[dots..];
                    if dots > 0 && name.is_empty() {
                        for n in names.split(',') {
                            let n = n.trim().split_whitespace().next().unwrap_or("").trim_matches(['(', ')']);
                            if !n.is_empty() {
                                add(find_first(known, [format!("{base}/{n}.py").trim_start_matches('/').to_owned(), format!("{base}/{n}/__init__.py").trim_start_matches('/').to_owned()]));
                            }
                        }
                    } else if dots > 0 {
                        let path = name.replace('.', "/");
                        add(find_first(known, [format!("{base}/{path}.py").trim_start_matches('/').to_owned(), format!("{base}/{path}/__init__.py").trim_start_matches('/').to_owned()]));
                    } else {
                        add(module(dir, name));
                    }
                } else if let Some(rest) = t.strip_prefix("import ") {
                    for n in rest.split(',') {
                        let n = n.trim().split_whitespace().next().unwrap_or("");
                        if !n.is_empty() {
                            add(module(dir, n));
                        }
                    }
                }
            }
        }
        "Rust" => {
            // The folder modules of this file live in: beside it for mod.rs, lib.rs and main.rs, else under its name.
            let stem = file.rel.rsplit('/').next().unwrap_or("").trim_end_matches(".rs");
            let home = if matches!(stem, "mod" | "lib" | "main") { dir.to_owned() } else if dir.is_empty() { stem.to_owned() } else { format!("{dir}/{stem}") };
            let crate_root = file.rel.find("src/").map(|i| format!("{}src", &file.rel[..i]));
            for line in text.lines() {
                let t = line.trim_start().trim_start_matches("pub ").trim_start_matches("pub(crate) ");
                if let Some(name) = t.strip_prefix("mod ").and_then(|r| r.strip_suffix(';')) {
                    let name = name.trim();
                    add(find_first(known, [format!("{home}/{name}.rs").trim_start_matches('/').to_owned(), format!("{home}/{name}/mod.rs").trim_start_matches('/').to_owned()]));
                } else if let (Some(rest), Some(root)) = (t.strip_prefix("use crate::"), &crate_root) {
                    let segments: Vec<&str> = rest.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == ':')).next().unwrap_or("").split("::").filter(|s| !s.is_empty()).collect();
                    // The longest leading path that is a file is the module being used.
                    for n in (1..=segments.len()).rev() {
                        let path = segments[..n].join("/");
                        if let Some(hit) = find_first(known, [format!("{root}/{path}.rs"), format!("{root}/{path}/mod.rs")]) {
                            add(Some(hit));
                            break;
                        }
                    }
                }
            }
        }
        "C" | "C++" => {
            for line in text.lines() {
                let t = line.trim_start();
                if let Some(rest) = t.strip_prefix('#').map(str::trim_start).and_then(|r| r.strip_prefix("include")) {
                    if let Some(spec) = quoted(rest, 0).filter(|_| rest.trim_start().starts_with('"')) {
                        add(join(dir, spec).and_then(|b| find_first(known, [b])).or_else(|| find_first(known, [spec.to_owned(), format!("include/{spec}"), format!("src/{spec}")])));
                    }
                }
            }
        }
        "HTML" => {
            for key in ["src=", "href="] {
                let mut from = 0;
                while let Some(i) = text[from..].find(key) {
                    let at = from + i + key.len();
                    if let Some(spec) = quoted(text, at).filter(|s| !s.contains("://") && !s.starts_with('#') && !s.starts_with("data:")) {
                        let spec = spec.split(['?', '#']).next().unwrap_or("");
                        add(join(dir, spec.trim_start_matches('/')).and_then(|b| find_first(known, [b])));
                    }
                    from = at;
                }
            }
        }
        _ => {}
    }
    out
}

fn git(folder: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(folder).args(args).stdin(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // no console window
    }
    let output = command.output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim_end().to_owned())
}

/// Read a project folder. Never changes anything in it.
pub fn scan(folder: &Path) -> Result<Value, String> {
    if !folder.is_dir() {
        return Err(format!("The folder {} does not exist.", folder.display()));
    }
    let (files, cut) = walk(folder);
    let known: HashSet<&str> = files.iter().map(|f| f.rel.as_str()).collect();

    let mut languages: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    for f in &files {
        let entry = languages.entry(f.lang).or_default();
        entry.0 += 1;
        entry.1 += f.lines;
    }
    let mut languages: Vec<_> = languages.into_iter().collect();
    languages.sort_by(|a, b| b.1 .1.cmp(&a.1 .1));

    let mut edges: Vec<(&str, &str)> = Vec::new();
    for f in &files {
        for to in links(f, &known) {
            edges.push((f.rel.as_str(), to));
        }
    }
    let mut degree: HashMap<&str, (usize, usize)> = HashMap::new(); // uses, used by
    for (from, to) in &edges {
        degree.entry(from).or_default().0 += 1;
        degree.entry(to).or_default().1 += 1;
    }
    // Keep the most connected files when there are too many to draw.
    let mut linked: Vec<&File> = files.iter().filter(|f| degree.contains_key(f.rel.as_str())).collect();
    linked.sort_by_key(|f| {
        let d = degree[f.rel.as_str()];
        (std::cmp::Reverse(d.0 + d.1 * 2), f.rel.clone())
    });
    let dropped = linked.len().saturating_sub(MAX_NODES);
    linked.truncate(MAX_NODES);
    let shown: HashSet<&str> = linked.iter().map(|f| f.rel.as_str()).collect();
    let nodes: Vec<Value> = linked
        .iter()
        .map(|f| {
            let d = degree[f.rel.as_str()];
            json!({ "id": f.rel, "lang": f.lang, "lines": f.lines, "uses": d.0, "usedBy": d.1 })
        })
        .collect();
    let edges: Vec<Value> = edges.iter().filter(|(a, b)| shown.contains(a) && shown.contains(b)).map(|(a, b)| json!([a, b])).collect();

    let mut largest: Vec<&File> = files.iter().filter(|f| !matches!(f.lang, "Config" | "Markdown")).collect();
    largest.sort_by_key(|f| std::cmp::Reverse(f.lines));
    let largest: Vec<Value> = largest.iter().take(6).map(|f| json!({ "file": f.rel, "lines": f.lines })).collect();

    let branch = git(folder, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let changed = git(folder, &["status", "--porcelain"]).map(|s| s.lines().filter(|l| !l.trim().is_empty()).count());
    let commits: Vec<Value> = git(folder, &["log", "-n", "6", "--pretty=format:%h%x09%ar%x09%s"])
        .map(|log| {
            log.lines()
                .filter_map(|l| {
                    let mut parts = l.splitn(3, '\t');
                    Some(json!({ "id": parts.next()?, "when": parts.next()?, "what": parts.next()? }))
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(json!({
        "folder": folder.display().to_string(),
        "files": files.len(),
        "lines": files.iter().map(|f| f.lines).sum::<usize>(),
        "cut": cut,
        "languages": languages.iter().map(|(name, (count, lines))| json!({ "name": name, "files": count, "lines": lines })).collect::<Vec<_>>(),
        "nodes": nodes,
        "edges": edges,
        "dropped": dropped,
        "largest": largest,
        "git": branch.map(|b| json!({ "branch": b, "changed": changed, "commits": commits })),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn project(files: &[(&str, &str)]) -> PathBuf {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("edge-relay-insight-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
        for (path, text) in files {
            let file = dir.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text).unwrap();
        }
        dir
    }

    fn edges(v: &Value) -> Vec<String> {
        let mut out: Vec<String> = v["edges"].as_array().unwrap().iter().map(|e| format!("{} -> {}", e[0].as_str().unwrap(), e[1].as_str().unwrap())).collect();
        out.sort();
        out
    }

    #[test]
    fn script_imports_are_followed() {
        let dir = project(&[
            ("src/app.ts", "import { a } from './lib/a';\nimport './styles.css'\nconst b = require(\"./lib/b.js\");\nimport fs from 'node:fs';\nconst c = await import('./lib');\n"),
            ("src/lib/a.ts", "export { x } from '../util'\n"),
            ("src/lib/b.ts", "// import nothing from './a'\nexport const b = 1;\n"),
            ("src/lib/index.ts", "export * from './a';\n"),
            ("src/util.tsx", "export const x = 1;\n"),
            ("src/styles.css", "@import \"./base.css\";\n"),
            ("src/base.css", "body{}\n"),
            ("node_modules/pkg/index.js", "require('./nope')\n"),
            (".git/config", ""),
        ]);
        let v = scan(&dir).unwrap();
        assert_eq!(edges(&v), [
            "src/app.ts -> src/lib/a.ts", "src/app.ts -> src/lib/b.ts", "src/app.ts -> src/lib/index.ts", "src/app.ts -> src/styles.css",
            "src/lib/a.ts -> src/util.tsx", "src/lib/index.ts -> src/lib/a.ts", "src/styles.css -> src/base.css",
        ]);
        assert_eq!(v["files"], 7, "dependencies and hidden folders are left out");
        assert_eq!(v["languages"][0]["name"], "TypeScript");
        let a = v["nodes"].as_array().unwrap().iter().find(|n| n["id"] == "src/lib/a.ts").unwrap();
        assert_eq!((a["uses"].as_u64(), a["usedBy"].as_u64()), (Some(1), Some(2)));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn python_rust_c_and_html_links_are_followed() {
        let dir = project(&[
            ("pkg/__init__.py", ""),
            ("pkg/main.py", "import os, pkg.tools\nfrom . import helpers\nfrom .models import User\nfrom pkg.sub.deep import thing\n"),
            ("pkg/tools.py", ""),
            ("pkg/helpers.py", "from ..outside import nothing\n"),
            ("pkg/models.py", ""),
            ("pkg/sub/deep.py", "from .. import tools\n"),
            ("crate/src/main.rs", "mod bridge;\npub mod util;\nuse crate::util::text::clean;\nuse std::fs;\n"),
            ("crate/src/bridge.rs", "use crate::util;\n"),
            ("crate/src/util/mod.rs", "pub mod text;\n"),
            ("crate/src/util/text.rs", ""),
            ("c/main.c", "#include <stdio.h>\n#include \"pod/draw.h\"\n  #  include \"missing.h\"\n"),
            ("c/pod/draw.h", ""),
            ("web/index.html", "<link rel=\"stylesheet\" href=\"styles/a.css\" />\n<script src='app.js?v=2'></script><a href=\"https://example.com/x.js\">x</a>"),
            ("web/styles/a.css", ""),
            ("web/app.js", ""),
        ]);
        let v = scan(&dir).unwrap();
        assert_eq!(edges(&v), [
            "c/main.c -> c/pod/draw.h",
            "crate/src/bridge.rs -> crate/src/util/mod.rs",
            "crate/src/main.rs -> crate/src/bridge.rs", "crate/src/main.rs -> crate/src/util/mod.rs", "crate/src/main.rs -> crate/src/util/text.rs",
            "crate/src/util/mod.rs -> crate/src/util/text.rs",
            "pkg/main.py -> pkg/helpers.py", "pkg/main.py -> pkg/models.py", "pkg/main.py -> pkg/sub/deep.py", "pkg/main.py -> pkg/tools.py",
            "pkg/sub/deep.py -> pkg/tools.py",
            "web/index.html -> web/app.js", "web/index.html -> web/styles/a.css",
        ]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_big_project_is_trimmed_to_its_most_connected_files() {
        let mut files: Vec<(String, String)> = (0..300).map(|i| (format!("src/m{i}.js"), "import './hub.js'\n".to_owned())).collect();
        files.push(("src/hub.js".into(), String::new()));
        let borrowed: Vec<(&str, &str)> = files.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
        let dir = project(&borrowed);
        let v = scan(&dir).unwrap();
        assert_eq!(v["nodes"].as_array().unwrap().len(), MAX_NODES);
        assert_eq!(v["dropped"], 301 - MAX_NODES);
        assert_eq!(v["nodes"][0]["id"], "src/hub.js");
        assert_eq!(v["edges"].as_array().unwrap().len(), MAX_NODES - 1, "no edge points at a file that is not shown");
        assert!(scan(Path::new("/no/such/folder")).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn paths_join() {
        assert_eq!(join("src/a", "../b/c").as_deref(), Some("src/b/c"));
        assert_eq!(join("", "./x").as_deref(), Some("x"));
        assert_eq!(join("src", "../../x"), None, "nothing outside the project");
    }
}
