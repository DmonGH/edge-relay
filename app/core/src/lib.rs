//! Everything Edge Relay does that is not a window: its own settings, the Claude Code hook entries, and the
//! small local server those hooks report to.

pub mod agent;
pub mod bridge;
pub mod config;
pub mod hooks;
pub mod insight;
pub mod voice;

use std::path::PathBuf;
use std::sync::Arc;

/// Receives what the window should see, as one JSON message at a time.
pub type Sink = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

/// The signed-in user's home folder.
pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// This computer's name, as shown beside a session.
pub fn machine_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "This computer".into())
}

/// Random bytes from the operating system.
pub(crate) fn random(buf: &mut [u8]) {
    getrandom::getrandom(buf).expect("the operating system has no random source");
}

/// The address other machines on the network reach this one at, if there is a network.
pub fn lan_address() -> Option<String> {
    // Connecting a UDP socket sends nothing; it only makes the system pick the outgoing interface.
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then(|| ip.to_string())
}
