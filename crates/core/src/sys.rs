//! Small OS helpers: open a path, launch mpv, find the LAN address.

use std::net::{IpAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

/// Windows: don't flash a console window for a child process.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Wait for a detached child in the background so it doesn't linger as a zombie.
fn reap(mut child: Child) {
    std::thread::spawn(move || {
        let _ = child.wait();
    });
}

/// Open a web page or a folder with the desktop's default handler.
pub fn open_path(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let text = path.to_string_lossy();
        let mut c;
        if text.starts_with("http://") || text.starts_with("https://") {
            c = Command::new("rundll32.exe");
            c.arg("url.dll,FileProtocolHandler").arg(&*text);
        } else {
            c = Command::new("explorer.exe");
            c.arg(path);
        }
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        // A rootless install runs Aperture with its own library path; other apps must not inherit it.
        c.arg(path).env_remove("LD_LIBRARY_PATH");
        c
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(reap)
        .map_err(|e| format!("could not open it ({e})"))
}

/// The mpv to run. `APERTURE_MPV` (set by the Windows build to the copy it ships) wins; on
/// Windows the usual install places are tried next, then whatever `mpv` is on PATH.
pub fn mpv_program() -> PathBuf {
    if let Some(p) = std::env::var_os("APERTURE_MPV")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
    {
        return p;
    }
    #[cfg(windows)]
    {
        let var = |k: &str| std::env::var_os(k).map(PathBuf::from);
        let mut found: Vec<PathBuf> = Vec::new();
        if let Some(dir) = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(Path::to_path_buf))
        {
            found.push(dir.join("mpv").join("mpv.exe"));
            found.push(dir.join("mpv.exe"));
        }
        if let Some(d) = var("LOCALAPPDATA") {
            found.push(d.join("Programs").join("mpv").join("mpv.exe"));
        }
        if let Some(d) = var("USERPROFILE") {
            found.push(d.join("scoop").join("shims").join("mpv.exe"));
        }
        if let Some(d) = var("ProgramData") {
            found.push(d.join("chocolatey").join("bin").join("mpv.exe"));
        }
        if let Some(d) = var("ProgramFiles") {
            found.push(d.join("mpv").join("mpv.exe"));
        }
        if let Some(p) = found.into_iter().find(|p| p.is_file()) {
            return p;
        }
    }
    PathBuf::from("mpv")
}

/// What to tell someone who has no mpv.
pub fn mpv_install_hint() -> &'static str {
    if cfg!(windows) {
        "Install it with: winget install mpv"
    } else {
        "Install it with: sudo dnf install mpv"
    }
}

/// A std command for mpv that doesn't open a console window on Windows.
fn mpv_command() -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(mpv_program());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn mpv_available() -> bool {
    mpv_command()
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Play a URL or file in an external mpv window.
pub fn launch_mpv(url: &str, title: &str, start_secs: f64) -> Result<(), String> {
    let mut cmd = mpv_command();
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
        .map_err(|e| format!("could not start mpv ({e}). {}", mpv_install_hint()))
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
