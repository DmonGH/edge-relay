// Edge Relay: a touch command deck for Claude Code, made for the Corsair Xeneon Edge.
//
// The window draws the sessions (the page in ../../widget). This file is the rest: it starts the local
// server Claude Code's hooks report to, passes what arrives to the window, carries Allow / Deny back,
// keeps the hook entries in Claude Code's settings, and puts the window on the Edge.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use edge_relay_core::{
    agent::{self, Agents},
    bridge::{self, Bridge},
    config::{self, Config},
    hooks, insight, lan_address, machine_name,
    voice::{self, Voice},
    Sink,
};

mod mic;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Monitor, State, WebviewWindow};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;

struct Shared {
    config: Mutex<Config>,
    bridge: Option<Arc<Bridge>>,
    agents: Arc<Agents>,
    bridge_error: Option<String>,
    machine: String,
    notice: Mutex<Option<String>>,
    voice: Arc<Voice>,
    update: Mutex<UpdateState>,
}

/// What is known about a newer version of the app.
#[derive(Default, Clone)]
struct UpdateState {
    /// The newer version waiting to be installed, if there is one.
    ready: Option<String>,
    /// Why the last check or install did not work.
    error: Option<String>,
    installing: bool,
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
    let update = shared.update.lock().unwrap().clone();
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
        "claudeFound": shared.agents.has_launcher(),
        "voiceReady": shared.voice.ready(),
        "update": update.ready,
        "updateError": update.error,
        "updating": update.installing,
        "autoUpdate": !cfg.flag("manualUpdates"),
        "project": cfg.text("project"),
        "projects": cfg.list("projects"),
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

// ------------------------------------------------- conversations and folders

fn remember_project(shared: &Shared, folder: &str) -> Result<(), String> {
    let mut cfg = shared.config.lock().unwrap();
    let mut recent = cfg.list("projects");
    recent.retain(|p| p != folder);
    recent.insert(0, folder.to_owned());
    recent.truncate(8);
    cfg.set_list("projects", &recent).and_then(|_| cfg.set_text("project", folder)).map_err(|e| e.to_string())
}

/// Start Claude Code in a project folder, with no terminal. Returns the id the page uses for it.
#[tauri::command]
fn agent_start(shared: State<Shared>, folder: String, resume: Option<String>) -> Result<String, String> {
    if !shared.agents.has_launcher() {
        // Claude Code may have been installed since the app opened.
        let configured = shared.config.lock().unwrap().text("claudePath");
        shared.agents.set_launcher(agent::find_claude(configured.as_deref()));
    }
    let id = shared.agents.start(&PathBuf::from(&folder), resume.as_deref())?;
    remember_project(&shared, &folder)?;
    Ok(id)
}

#[tauri::command]
fn agent_send(shared: State<Shared>, id: String, text: String) -> Result<(), String> {
    shared.agents.send(&id, &text)
}

#[tauri::command]
fn agent_mode(shared: State<Shared>, id: String, mode: String) -> Result<(), String> {
    shared.agents.set_mode(&id, &mode)
}

#[tauri::command]
fn agent_interrupt(shared: State<Shared>, id: String) -> Result<(), String> {
    shared.agents.interrupt(&id)
}

/// Things the person might say next. It asks Claude Code, which takes a few seconds, so it runs off the window's thread.
#[tauri::command]
async fn suggest(shared: State<'_, Shared>, prompt: String, reply: String) -> Result<Vec<String>, String> {
    let agents = shared.agents.clone();
    tauri::async_runtime::spawn_blocking(move || agents.suggest(&prompt, &reply)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn agent_stop(shared: State<Shared>, id: String) {
    shared.agents.stop(&id);
}

/// The folder dialog, tied to the app's window so it opens on the same screen and on top of it.
fn pick_folder_dialog(app: &AppHandle) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let dialog = app.dialog().file().set_title("Choose a project folder");
    match app.get_webview_window("main") {
        Some(window) => dialog.set_parent(&window),
        None => dialog,
    }
}

/// Let the person choose a project folder. Returns it, or nothing if they backed out.
#[tauri::command]
async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    let Some(picked) = pick_folder_dialog(&app).blocking_pick_folder() else { return Ok(None) };
    let folder = picked.into_path().map_err(|e| e.to_string())?.display().to_string();
    remember_project(&app.state::<Shared>(), &folder)?;
    Ok(Some(folder))
}

#[tauri::command]
fn set_project(shared: State<Shared>, folder: String) -> Result<(), String> {
    if !PathBuf::from(&folder).is_dir() {
        return Err(format!("The folder {folder} is not there any more."));
    }
    remember_project(&shared, &folder)
}

/// Read a project folder for the project view: size, languages, which files lean on which, recent changes.
#[tauri::command]
async fn project_scan(folder: String) -> Result<Value, String> {
    insight::scan(&PathBuf::from(folder))
}

/// Add a line to `~/.edge-relay/log.txt`. The file is started afresh once it grows large.
fn log_line(text: &str) {
    use std::io::Write;
    let file = edge_relay_core::home_dir().join(".edge-relay").join("log.txt");
    if std::fs::metadata(&file).map(|m| m.len() > 200_000).unwrap_or(false) {
        let _ = std::fs::remove_file(&file);
    }
    let when = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        let _ = writeln!(f, "{when} {text}");
    }
}

/// Start listening on the microphone. What is heard comes back as `voice` messages to the window.
#[tauri::command]
fn voice_start(shared: State<Shared>) -> Result<(), String> {
    let audio = shared.voice.begin().inspect_err(|e| log_line(&format!("voice: {e}")))?;
    if let Err(detail) = mic::open(audio) {
        shared.voice.fail(&detail);
    }
    Ok(())
}

/// Stop listening and read what was said so far.
#[tauri::command]
fn voice_stop(shared: State<Shared>) {
    shared.voice.finish();
}

/// Stop listening and throw the recording away.
#[tauri::command]
fn voice_cancel(shared: State<Shared>) {
    shared.voice.cancel();
}

#[tauri::command]
fn quit(app: AppHandle, shared: State<Shared>) {
    if let Some(bridge) = &shared.bridge {
        bridge.set_ready(false); // hand anything held back to the terminal
    }
    shared.agents.stop_all();
    app.exit(0);
}

// ----------------------------------------------------------------- updates
//
// New versions are published as signed releases on GitHub. The app looks for one shortly after it
// starts and every few hours after that, and installs it by itself when nothing is going on.

/// Ask GitHub whether there is a newer version. Returns its number if so.
async fn find_update(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| format!("Updates are not set up in this build: {e}"))?;
    updater.check().await.map_err(|e| format!("Could not check for updates: {e}"))
}

fn note_update(app: &AppHandle, change: impl FnOnce(&mut UpdateState)) {
    let shared = app.state::<Shared>();
    let now = {
        let mut state = shared.update.lock().unwrap();
        change(&mut state);
        state.clone()
    };
    let _ = app.emit("relay", json!({ "type": "update", "version": now.ready, "error": now.error, "installing": now.installing }));
}

/// Look for a newer version and remember what was found.
async fn check_update(app: &AppHandle) -> Option<tauri_plugin_updater::Update> {
    match find_update(app).await {
        Ok(found) => {
            let version = found.as_ref().map(|u| u.version.clone());
            note_update(app, |s| {
                s.ready = version;
                s.error = None;
            });
            found
        }
        Err(e) => {
            note_update(app, |s| s.error = Some(e));
            None
        }
    }
}

/// Download the update, check its signature, install it and start the new version.
async fn install_update(app: &AppHandle, update: tauri_plugin_updater::Update) {
    note_update(app, |s| {
        s.installing = true;
        s.error = None;
    });
    let closing = app.clone();
    let done = update
        .download_and_install(
            |_, _| {},
            move || {
                // The installer replaces the program, so nothing of ours may still be running.
                let shared = closing.state::<Shared>();
                if let Some(bridge) = &shared.bridge {
                    bridge.set_ready(false);
                }
                shared.agents.stop_all();
            },
        )
        .await;
    match done {
        // On Windows the installer has taken over by now and this line is not reached.
        Ok(()) => app.restart(),
        Err(e) => note_update(app, |s| {
            s.installing = false;
            s.error = Some(format!("The update could not be installed: {e}"));
        }),
    }
}

/// True when installing would not interrupt anything: no conversation running, nobody talking.
fn idle(app: &AppHandle) -> bool {
    let shared = app.state::<Shared>();
    shared.agents.count() == 0 && !shared.voice.listening()
}

fn watch_for_updates(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio_sleep(Duration::from_secs(20)).await;
        loop {
            let automatic = !app.state::<Shared>().config.lock().unwrap().flag("manualUpdates");
            let found = check_update(&app).await;
            if let (Some(update), true) = (found, automatic) {
                // Wait for a quiet moment rather than cutting a conversation off.
                while !idle(&app) {
                    tokio_sleep(Duration::from_secs(60)).await;
                }
                install_update(&app, update).await;
            }
            tokio_sleep(Duration::from_secs(4 * 60 * 60)).await;
        }
    });
}

/// Sleep without holding a thread of the async runtime.
async fn tokio_sleep(time: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(time)).await;
}

/// Settings: look for a newer version now, and install it if there is one.
#[tauri::command]
async fn update_now(app: AppHandle) -> Result<bool, String> {
    match check_update(&app).await {
        Some(update) => {
            install_update(&app, update).await;
            Ok(true)
        }
        None => match app.state::<Shared>().update.lock().unwrap().error.clone() {
            Some(e) => Err(e),
            None => Ok(false),
        },
    }
}

/// Settings: whether new versions install themselves.
#[tauri::command]
fn set_auto_update(shared: State<Shared>, on: bool) -> Result<(), String> {
    shared.config.lock().unwrap().set_flag("manualUpdates", !on).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------- start

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let mut cfg = Config::load(config::default_file())?;
    let machine = machine_name();

    let handle = app.handle().clone();
    let sink: Sink = Arc::new(move |message| {
        let _ = handle.emit("relay", message);
    });
    let options = bridge::Options {
        port: cfg.port(),
        token: cfg.token(),
        hold: Duration::from_secs(cfg.hold_seconds()),
        hold_own: Duration::from_secs(hooks::OWN_HOLD_SECONDS),
        lan: cfg.flag("lan"),
    };
    let (bridge, bridge_error) = match Bridge::start(options, sink.clone()) {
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

    // Sessions the app runs itself are told to the hook server, which then waits longer for an answer.
    let for_sessions = bridge.clone();
    let on_session: agent::OnSession = Arc::new(move |session| {
        if let Some(bridge) = &for_sessions {
            bridge.mark_own(session);
        }
    });
    // Voice runs on this computer, from a speech model installed with the app.
    // Voice problems are also written to a file, so there is something to look at afterwards.
    let voice_sink: edge_relay_core::Sink = {
        let sink = sink.clone();
        Arc::new(move |m: Value| {
            if m["state"] == "error" {
                log_line(&format!("voice: {}", m["detail"].as_str().unwrap_or("stopped")));
            }
            sink(m);
        })
    };
    let speech = Arc::new(Voice::new(voice_sink));
    let mut model_folders = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        model_folders.push(dir.join("models"));
    }
    model_folders.push(edge_relay_core::home_dir().join(".edge-relay").join("models"));
    speech.set_model(voice::find_model(cfg.text("voiceModel").as_deref().unwrap_or(""), &model_folders));

    let agents = Arc::new(Agents::new(sink, on_session, agent::find_claude(cfg.text("claudePath").as_deref())));
    agents.set_extra(cfg.list("claudeArgs"));

    let wanted = cfg.text("monitor");
    app.manage(Shared { config: Mutex::new(cfg), bridge, agents, bridge_error, machine, notice: Mutex::new(notice), voice: speech, update: Mutex::new(UpdateState::default()) });
    watch_for_updates(app.handle().clone());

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
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            ready, decide, status, set_hooks, set_autostart, set_lan, next_screen, quit, agent_start, agent_send, agent_mode, agent_interrupt, agent_stop,
            pick_folder, set_project, voice_start, voice_stop, voice_cancel, project_scan, update_now, set_auto_update, suggest
        ])
        .setup(setup)
        .build(tauri::generate_context!())
        .expect("Edge Relay could not start")
        .run(|app, event| {
            // However the app closes, no Claude Code process is left running behind it.
            if let tauri::RunEvent::Exit = event {
                if let Some(shared) = app.try_state::<Shared>() {
                    shared.agents.stop_all();
                }
            }
        });
}
