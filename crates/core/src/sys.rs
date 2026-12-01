//! Small OS helpers: open a path, launch mpv, find the LAN address.

use std::net::{IpAddr, UdpSocket};
use std::path::Path;
use std::process::{Child, Command, Stdio};

/// Wait for a detached child in the background so it doesn't linger as a zombie.
fn reap(mut child: Child) {
    std::thread::spawn(move || {
        let _ = child.wait();
    });
}

/// Open a file or folder with the desktop's default handler.
pub fn open_path(path: &Path) -> Result<(), String> {
    Command::new("xdg-open")
        .arg(path)
        // A rootless install runs Aperture with its own library path; other apps must not inherit it.
        .env_remove("LD_LIBRARY_PATH")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(reap)
        .map_err(|e| format!("xdg-open failed: {e}"))
}

pub fn mpv_available() -> bool {
    Command::new("mpv")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Play a URL or file in an external mpv window.
pub fn launch_mpv(url: &str, title: &str, start_secs: f64) -> Result<(), String> {
    let mut cmd = Command::new("mpv");
    cmd.arg(format!("--force-media-title={title}"));
    if start_secs > 1.0 {
        cmd.arg(format!("--start={start_secs:.0}"));
    }
    cmd.arg("--").arg(url);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(reap)
        .map_err(|e| format!("could not start mpv ({e}). Install it with: sudo dnf install mpv"))
}

/// The address other machines on the LAN can reach us on. Uses a UDP
/// "connect", which sends no packets, just asks the kernel for a route.
pub fn lan_ip() -> Option<IpAddr> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?;
    let ip = s.local_addr().ok()?.ip();
    if ip.is_unspecified() || ip.is_loopback() {
        None
    } else {
        Some(ip)
    }
}
