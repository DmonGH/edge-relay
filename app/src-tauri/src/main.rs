// Edge Relay: a touch command deck for Claude Code, made for the Corsair Xeneon Edge.
//
// The window draws the sessions (the page in ../../widget). This file is the rest: it starts the local
// server Claude Code's hooks report to, passes what arrives to the window, carries Allow / Deny back,
// keeps the hook entries in Claude Code's settings, and puts the window on the Edge.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use edge_relay_core::{
    bridge::{self, Bridge},
    config::{self, Config},
    hooks, lan_address, machine_name,
};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Monitor, State, WebviewWindow};
use tauri_plugin_autostart::ManagerExt;

struct Shared {
    config: Mutex<Config>,
    bridge: Option<Arc<Bridge>>,
    bridge_error: Option<String>,
    machine: String,
    notice: Mutex<Option<String>>,
}

impl Shared {
    fn with_hook_options<T>(&self, run: impl FnOnce(&hooks::Options) -> T) -> T {
        let cfg = self.config.lock().unwrap();
        let token = cfg.token();
        run(&hooks::Options { host: "localhost", port: cfg.port(), token: &token, hold_seconds: cfg.hold_seconds(), machine: &self.machine })
    }
}

// ------------------------------------------------------------------ window

fn is_edge(monitor: &Monitor) -> bool {
    let size = monitor.size();
    (size.width, size.height) == (2560, 720) || (size.width, size.height) == (720, 2560)
}

fn fill(window: &WebviewWindow, monitor: &Monitor) {
    let _ = window.set_fullscreen(false);
    let _ = window.set_decorations(false);
    let _ = window.set_position(*monitor.position());
    let _ = window.set_size(*monitor.size());
    let _ = window.set_fullscreen(true);
}

fn float(window: &WebviewWindow) {
    let _ = window.set_fullscreen(false);
    let _ = window.set_decorations(true);
    let _ = window.set_size(LogicalSize::new(1280.0, 360.0));
    let _ = window.center();
}

/// Where the window goes: the screen chosen earlier, else the Edge, else an ordinary window.
fn place(window: &WebviewWindow, wanted: Option<String>) {
    let monitors = window.available_monitors().unwrap_or_default();
    let by_name = |name: &str| monitors.iter().find(|m| m.name().is_some_and(|n| n == name));
    let target = match wanted.as_deref() {
        Some("window") => None,
        Some(name) => by_name(name).or_else(|| monitors.iter().find(|m| is_edge(m))),
        None => monitors.iter().find(|m| is_edge(m)),
    };
    match target {
        Some(monitor) => fill(window, monitor),
        None => float(window),
    }
}

// ---------------------------------------------------------------- commands

/// The page is up and listening. Anything held for an earlier page is released first.
#[tauri::command]
fn ready(shared: State<Shared>) {
    if let Some(bridge) = &shared.bridge {
        bridge.set_ready(false);
        bridge.set_ready(true);
    }
}

#[tauri::command]
fn decide(shared: State<Shared>, hold: String, decision: String) -> bool {
    shared.bridge.as_ref().is_some_and(|b| b.decide(&hold, &decision))
}

#[tauri::command]
fn status(app: AppHandle, shared: State<Shared>) -> Value {
    let file = hooks::settings_file();
    let hooks_installed = shared.with_hook_options(|o| hooks::installed(&file, o));
    let cfg = shared.config.lock().unwrap();
    json!({
        "version": app.package_info().version.to_string(),
        "port": cfg.port(),
        "holdSeconds": cfg.hold_seconds(),
        "bridgeError": shared.bridge_error,
        "notice": *shared.notice.lock().unwrap(),
        "hooksInstalled": hooks_installed,
        "settingsFile": file.display().to_string(),
        "autostart": app.autolaunch().is_enabled().unwrap_or(false),
        "lan": cfg.flag("lan"),
        "address": lan_address(),
        "code": cfg.pretty_token(),
    })
}

#[tauri::command]
fn set_hooks(shared: State<Shared>, on: bool) -> Result<(), String> {
    let file = hooks::settings_file();
    if on {
        shared.with_hook_options(|o| hooks::install(&file, o))
    } else {
        hooks::uninstall(&file)
    }
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> Result<(), String> {
    let launcher = app.autolaunch();
    if on { launcher.enable() } else { launcher.disable() }.map_err(|e| e.to_string())
}

/// Network access changes the address the server listens on, so the app starts again with it.
#[tauri::command]
fn set_lan(app: AppHandle, shared: State<Shared>, on: bool) -> Result<(), String> {
    shared.config.lock().unwrap().set_flag("lan", on).map_err(|e| e.to_string())?;
    app.restart()
}

/// Move to the next screen; after the last one, become an ordinary window.
#[tauri::command]
fn next_screen(window: WebviewWindow, shared: State<Shared>) -> Result<(), String> {
    let monitors = window.available_monitors().map_err(|e| e.to_string())?;
    let names: Vec<String> = monitors.iter().filter_map(|m| m.name().cloned()).collect();
    let mut cfg = shared.config.lock().unwrap();
    let floating = !window.is_fullscreen().unwrap_or(false);
    let current = window.current_monitor().ok().flatten().and_then(|m| m.name().cloned());
    let at = current.and_then(|c| names.iter().position(|n| *n == c));
    let next = match (floating, at) {
        (true, _) => names.first().cloned(),
        (false, Some(i)) => names.get(i + 1).cloned(),
        (false, None) => None,
    };
    let choice = next.unwrap_or_else(|| "window".into());
    cfg.set_text("monitor", &choice).map_err(|e| e.to_string())?;
    drop(cfg);
    place(&window, Some(choice));
    Ok(())
}

#[tauri::command]
fn quit(app: AppHandle, shared: State<Shared>) {
    if let Some(bridge) = &shared.bridge {
        bridge.set_ready(false); // hand anything held back to the terminal
    }
    app.exit(0);
}

// ------------------------------------------------------------------- start

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let mut cfg = Config::load(config::default_file())?;
    let machine = machine_name();

    let handle = app.handle().clone();
    let sink: bridge::Sink = Box::new(move |message| {
        let _ = handle.emit("relay", message);
    });
    let options = bridge::Options { port: cfg.port(), token: cfg.token(), hold: Duration::from_secs(cfg.hold_seconds()), lan: cfg.flag("lan") };
    let (bridge, bridge_error) = match Bridge::start(options, sink) {
        Ok(bridge) => (Some(bridge), None),
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => (None, Some(format!("Port {} is in use. If the old bridge is still running (npm start), close it, then open Edge Relay again.", cfg.port()))),
        Err(e) => (None, Some(format!("Could not listen on port {}: {e}", cfg.port()))),
    };

    // First run: connect Claude Code and start with Windows, once. Both can be turned off in the settings,
    // and are not turned back on behind the person's back. Later runs only keep existing entries current.
    let file = hooks::settings_file();
    let token = cfg.token();
    let hook_options = hooks::Options { host: "localhost", port: cfg.port(), token: &token, hold_seconds: cfg.hold_seconds(), machine: &machine };
    let mut notice = None;
    if !cfg.flag("hooksOffered") {
        if let Err(e) = hooks::install(&file, &hook_options) {
            notice = Some(e);
        }
        let _ = app.autolaunch().enable();
        cfg.set_flag("hooksOffered", true)?;
    } else if !hooks::installed(&file, &hook_options) {
        let stale = std::fs::read_to_string(&file).is_ok_and(|t| t.contains("/hooks?source=edge-relay"));
        if stale {
            if let Err(e) = hooks::install(&file, &hook_options) {
                notice = Some(e);
            }
        }
    }

    let wanted = cfg.text("monitor");
    app.manage(Shared { config: Mutex::new(cfg), bridge, bridge_error, machine, notice: Mutex::new(notice) });

    let window = app.get_webview_window("main").ok_or("the main window is missing")?;
    place(&window, wanted);
    window.show()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![ready, decide, status, set_hooks, set_autostart, set_lan, next_screen, quit])
        .setup(setup)
        .run(tauri::generate_context!())
        .expect("Edge Relay could not start");
}
