// Aperture shell (desktop and Android): a thin wrapper that exposes `aperture-core` to the UI.

#[cfg(all(target_os = "linux", not(mobile)))]
mod embed;

use aperture_core::downloads::{AddRequest, Item, Manager};
use aperture_core::http::{self, HttpRequest, HttpResponse};
use aperture_core::mpv::{self, MpvHandle, PlayOptions};
use aperture_core::relay::{self, RelayHandle};
use aperture_core::update::{self, Target, UpdateInfo};
use aperture_core::{store, sys};
use serde::Serialize;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager as _, State};

struct AppState {
    downloads: Manager,
    relay: Mutex<Option<RelayHandle>>,
    mpv: Mutex<Option<MpvSession>>,
    /// Bumped (under the `mpv` lock) by every play and quit, so a play that
    /// finishes starting after it was superseded knows to shut its mpv down.
    mpv_gen: AtomicU64,
    http: aperture_core::http::Client,
    state_file: PathBuf,
}

/// The running mpv session: its IPC connection, and whether it is the mpv inside the window.
struct MpvSession {
    handle: MpvHandle,
    embedded: bool,
}

impl MpvSession {
    /// The separate mpv quits. The one inside the window just stops (it stays for the next video),
    /// and the dropped connection closes its IPC client.
    fn end(self, app: &tauri::AppHandle) {
        if self.embedded {
            // Android's mpv lives in the Kotlin activity; stopping it goes over its IPC socket.
            #[cfg(target_os = "android")]
            self.handle.command(vec![serde_json::json!("stop")]);
            embed_stop(app);
        } else {
            self.handle.quit();
        }
    }
}

#[cfg(all(target_os = "linux", not(mobile)))]
fn embed_stop(app: &tauri::AppHandle) {
    embed::stop();
    let _ = app.run_on_main_thread(|| embed::set_visible(false));
}
#[cfg(not(all(target_os = "linux", not(mobile))))]
fn embed_stop(_app: &tauri::AppHandle) {}

/// An mpv event plus the session it belongs to, so a late event from a replaced mpv can be ignored.
#[derive(Serialize, Clone)]
struct MpvMsg {
    session: u64,
    #[serde(flatten)]
    ev: mpv::MpvEvent,
}

#[derive(Serialize)]
struct RelayInfo {
    port: u16,
    lan_ip: Option<String>,
}

#[tauri::command]
async fn http_fetch(state: State<'_, AppState>, req: HttpRequest) -> Result<HttpResponse, String> {
    http::fetch(&state.http, req).await
}

#[tauri::command]
fn state_load(state: State<'_, AppState>) -> Option<String> {
    store::read_text(&state.state_file)
}

#[tauri::command]
fn state_save(state: State<'_, AppState>, text: String) -> Result<(), String> {
    store::write_atomic(&state.state_file, &text).map_err(|e| e.to_string())
}

#[tauri::command]
fn downloads_list(state: State<'_, AppState>) -> Vec<Item> {
    state.downloads.list()
}

#[tauri::command]
fn downloads_add(state: State<'_, AppState>, req: AddRequest) -> Result<Item, String> {
    state.downloads.add(req)
}

#[tauri::command]
fn downloads_pause(state: State<'_, AppState>, id: String) {
    state.downloads.pause(&id)
}

#[tauri::command]
fn downloads_resume(state: State<'_, AppState>, id: String) {
    state.downloads.resume(&id)
}

#[tauri::command]
fn downloads_cancel(state: State<'_, AppState>, id: String) {
    state.downloads.cancel(&id)
}

#[tauri::command]
fn downloads_remove(state: State<'_, AppState>, id: String, delete_file: bool) {
    state.downloads.remove(&id, delete_file)
}

#[tauri::command]
fn downloads_clear_finished(state: State<'_, AppState>) {
    state.downloads.clear_finished()
}

/// Apply the user's download settings. Returns the folder actually in use.
#[tauri::command]
fn downloads_config(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    dir: Option<String>,
    max: Option<usize>,
) -> String {
    // A relative folder would land wherever the app happened to start.
    if let Some(d) = dir.filter(|d| Path::new(d.trim()).is_absolute()) {
        state.downloads.set_dir(PathBuf::from(d.trim()));
    }
    if let Some(m) = max {
        state.downloads.set_max(m);
    }
    let dir = state.downloads.dir();
    // Finished files are played through the asset protocol.
    let _ = app.asset_protocol_scope().allow_directory(&dir, true);
    dir.to_string_lossy().into_owned()
}

#[tauri::command]
async fn relay_start(state: State<'_, AppState>, port: u16) -> Result<RelayInfo, String> {
    if state.relay.lock().unwrap().is_some() {
        return Err("A room server is already running".into());
    }
    let handle = relay::start(SocketAddr::from(([0, 0, 0, 0], port)))
        .await
        .map_err(|e| format!("Can't listen on port {port}: {e}"))?;
    let info = RelayInfo {
        port: handle.addr.port(),
        lan_ip: sys::lan_ip().map(|ip| ip.to_string()),
    };
    let mut slot = state.relay.lock().unwrap();
    if slot.is_some() {
        // Another start won the race while we were binding.
        handle.stop();
        return Err("A room server is already running".into());
    }
    *slot = Some(handle);
    Ok(info)
}

#[tauri::command]
fn relay_stop(state: State<'_, AppState>) {
    if let Some(h) = state.relay.lock().unwrap().take() {
        h.stop();
    }
}

/// Opens a web page in the browser or a folder in the file manager. Nothing
/// else: handing an arbitrary file to xdg-open can run it.
#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    let web = path.starts_with("http://") || path.starts_with("https://");
    if !(web || (p.is_absolute() && p.is_dir())) {
        return Err("Only web links and folders can be opened".into());
    }
    sys::open_path(p)
}

/// What mpv may be pointed at: web links and local files, never its own
/// protocols (`av://`, `edl://`, ...).
fn mpv_target_ok(url: &str) -> bool {
    url.starts_with("http://")
        || url.starts_with("https://")
        || url.starts_with("file://")
        || url.starts_with('/')
        || (cfg!(windows) && is_drive_path(url))
}

/// `C:\Videos\a.mkv` or `C:/Videos/a.mkv`: a local file on Windows. Not `\\.\pipe\…`-style device
/// paths, which mpv would happily open.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_drive_path(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() > 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

// ---------- updates ----------
// The check, the signed download and the hand-over to the platform's installer live in
// `aperture_core::update`; this is only the part that needs to know how Aperture was installed.

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// The path this process was started from. Captured early: once an update replaces the file,
/// the OS can report the old one as "(deleted)".
fn launch_exe() -> &'static PathBuf {
    static EXE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    EXE.get_or_init(|| {
        let p = std::env::current_exe().unwrap_or_default();
        PathBuf::from(p.to_string_lossy().trim_end_matches(" (deleted)").to_string())
    })
}

#[cfg(target_os = "linux")]
fn on_path(program: &str) -> bool {
    std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).any(|d| d.join(program).is_file()))
        .unwrap_or(false)
}

/// How this install can be updated by itself, or `None` when it has to be done by hand (a
/// package someone else manages, a folder that isn't writable, a developer build…).
fn update_target() -> Option<Target> {
    #[cfg(target_os = "android")]
    {
        Some(Target::Android)
    }
    #[cfg(windows)]
    {
        Some(Target::Windows)
    }
    #[cfg(all(target_os = "linux", not(target_os = "android")))]
    {
        let exe = launch_exe();
        if exe.starts_with("/usr/") {
            // Installed from the RPM: updating it needs root, which a graphical prompt (polkit) asks for.
            return (on_path("pkexec") && on_path("dnf")).then_some(Target::LinuxRpm);
        }
        // A rootless install runs a launcher that points at private libraries; the prebuilt
        // binary isn't built for that.
        let rootless = exe.components().any(|c| c.as_os_str() == "share") && exe.to_string_lossy().contains("/aperture/bin/");
        let writable = exe
            .parent()
            .and_then(|d| std::fs::metadata(d).ok())
            .map(|m| !m.permissions().readonly())
            .unwrap_or(false);
        (!rootless && writable && exe.is_file() && !exe.to_string_lossy().contains("/target/")).then_some(Target::LinuxBinary)
    }
    #[cfg(not(any(target_os = "android", windows, target_os = "linux")))]
    {
        None
    }
}

/// Is there a newer, signed release for this install? `android_build` is the app's versionCode.
#[tauri::command]
async fn update_check(android_build: Option<u64>) -> Result<Option<UpdateInfo>, String> {
    let Some(target) = update_target() else {
        return Ok(None);
    };
    let current = update::parse_version(env!("CARGO_PKG_VERSION")).ok_or("bad app version")?;
    update::check(target, current, android_build.unwrap_or(0)).await
}

#[derive(Serialize, Clone)]
struct UpdateProgress {
    done: u64,
    total: u64,
}

/// Download and verify the update, then start installing it. Returns what the UI should do next:
/// "restarting" (Windows: the installer takes over and reopens Aperture), "installed" (restart
/// to use it), or on Android the path of the verified APK for the system installer.
#[tauri::command]
async fn update_install(app: tauri::AppHandle, info: UpdateInfo) -> Result<String, String> {
    let target = update_target().ok_or("this install can't update itself")?;
    if !update::is_for(target, &info.name) {
        return Err("that update isn't for this install".into());
    }
    let dir = app
        .path()
        .cache_dir()
        .map_err(|e| e.to_string())?
        .join("updates");
    let emitter = app.clone();
    let mut last = std::time::Instant::now() - std::time::Duration::from_secs(1);
    let file = update::download_verified(&info, &dir, move |done, total| {
        if last.elapsed() >= std::time::Duration::from_millis(120) || done == total {
            last = std::time::Instant::now();
            let _ = emitter.emit("update-progress", UpdateProgress { done, total });
        }
    })
    .await?;
    install_verified(&app, target, &file)
}

fn install_verified(app: &tauri::AppHandle, target: Target, file: &Path) -> Result<String, String> {
    match target {
        Target::Android => Ok(file.to_string_lossy().into_owned()),
        Target::Windows => {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                // Passive installer with a relaunch, started a moment after we have quit so it
                // can replace our files.
                let mut cmd = std::process::Command::new("cmd");
                cmd.raw_arg(format!(
                    "/C ping -n 3 127.0.0.1 >nul & \"{}\" /P /R /UPDATE",
                    file.display()
                ));
                cmd.creation_flags(sys::CREATE_NO_WINDOW | 0x0000_0200);
                cmd.spawn().map_err(|e| format!("couldn't start the installer ({e})"))?;
                let app = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    app.exit(0);
                });
                Ok("restarting".into())
            }
            #[cfg(not(windows))]
            {
                let _ = (app, file);
                Err("not a Windows install".into())
            }
        }
        Target::LinuxRpm => {
            #[cfg(target_os = "linux")]
            {
                let status = std::process::Command::new("pkexec")
                    .args(["dnf", "install", "-y"])
                    .arg(file)
                    .status()
                    .map_err(|e| format!("couldn't ask for permission ({e})"))?;
                match status.code() {
                    Some(0) => Ok("installed".into()),
                    Some(126) | Some(127) => Err("the update wasn't allowed (administrator permission was refused)".into()),
                    _ => Err("dnf couldn't install the update".into()),
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = file;
                Err("not a Linux install".into())
            }
        }
        Target::LinuxBinary => {
            #[cfg(unix)]
            {
                update::replace_executable(file, launch_exe())?;
                Ok("installed".into())
            }
            #[cfg(not(unix))]
            {
                let _ = file;
                Err("not a Linux install".into())
            }
        }
    }
}

/// Open the new version and quit this one (after an update that replaced our files).
#[tauri::command]
fn update_restart(app: tauri::AppHandle) -> Result<(), String> {
    let exe = launch_exe();
    std::process::Command::new(exe)
        .args(std::env::args().skip(1))
        .spawn()
        .map_err(|e| format!("couldn't start the new version ({e})"))?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn mpv_available() -> bool {
    // mpv is a desktop program we spawn and remote-control; Android has no such thing.
    !cfg!(mobile) && sys::mpv_available()
}

/// Whether mpv can play inside the Aperture window (libmpv is installed).
#[tauri::command]
fn mpv_embedded() -> bool {
    #[cfg(all(target_os = "linux", not(mobile)))]
    {
        embed::available()
    }
    #[cfg(not(all(target_os = "linux", not(mobile))))]
    {
        false
    }
}

/// Start mpv on a URL. Replaces any session already running.
/// Property changes, tracks and the end of the file arrive as `mpv` events.
/// `embed`: play inside the window instead of in mpv's own window.
/// `socket`: Android only, the IPC socket of the mpv the app's activity runs.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn mpv_play(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    title: String,
    start: f64,
    subtitles: Vec<String>,
    alang: Option<String>,
    slang: Option<String>,
    sub_mode: Option<String>,
    session: u64,
    embed: Option<bool>,
    socket: Option<String>,
) -> Result<(), String> {
    if !mpv_target_ok(&url) || !subtitles.iter().all(|s| mpv_target_ok(s)) {
        return Err("mpv can only open web links and local files".into());
    }
    let embedded =
        embed.unwrap_or(false) && (mpv_embedded() || (cfg!(target_os = "android") && socket.is_some()));
    let (gen, old) = {
        let mut slot = state.mpv.lock().unwrap();
        (
            state.mpv_gen.fetch_add(1, Ordering::SeqCst) + 1,
            slot.take(),
        )
    };
    if let Some(old) = old {
        if old.embedded && embedded {
            // The next load stops it in the same breath; hiding the surface would only flicker.
        } else {
            old.end(&app);
        }
    }
    let emit_app = app.clone();
    let sink: mpv::EventSink = Arc::new(move |ev| {
        let _ = emit_app.emit("mpv", MpvMsg { session, ev });
    });
    let opts = PlayOptions {
        url,
        title,
        start,
        subtitles,
        alang: alang.unwrap_or_default(),
        slang: slang.unwrap_or_default(),
        sub_mode: sub_mode.unwrap_or_default(),
    };
    let handle = if embedded {
        play_embedded(&app, opts, sink, gen, socket).await?
    } else {
        mpv::play(opts, sink).await?
    };
    let Some(handle) = handle_if_current(&state, gen, handle, embedded) else {
        return Ok(());
    };
    let mut slot = state.mpv.lock().unwrap();
    if let Some(prev) = slot.replace(MpvSession { handle, embedded }) {
        prev.end(&app);
    }
    Ok(())
}

/// A quit or another play that arrived while this one was starting wins.
fn handle_if_current(
    state: &State<'_, AppState>,
    gen: u64,
    handle: MpvHandle,
    embedded: bool,
) -> Option<MpvHandle> {
    if state.mpv_gen.load(Ordering::SeqCst) == gen {
        Some(handle)
    } else {
        // The mpv inside the window is shared: whoever superseded us already stopped or replaced it.
        if !embedded {
            handle.quit();
        }
        None
    }
}

#[cfg(all(target_os = "linux", not(mobile)))]
async fn play_embedded(
    app: &tauri::AppHandle,
    opts: PlayOptions,
    sink: mpv::EventSink,
    gen: u64,
    _socket: Option<String>,
) -> Result<MpvHandle, String> {
    use std::time::Duration;
    let socket = embed::socket().ok_or("mpv isn't available inside Aperture")?;
    // The video surface has to exist before mpv opens the file, or the file plays without video.
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        embed::set_visible(true);
        let _ = tx.send(());
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "the window went away".to_string())?;

    // This mpv doesn't exit when a file ends (it stays for the next one): the UI sees `end`
    // and decides whether to play the next episode or stop.
    let handle = mpv::connect(&socket, Duration::from_secs(3), sink).await?;
    if app.state::<AppState>().mpv_gen.load(Ordering::SeqCst) != gen {
        return Ok(handle); // superseded: the caller drops it
    }
    let r = embed::load(embed::FileOptions {
        url: &opts.url,
        title: &opts.title,
        start: opts.start,
        alang: &opts.alang,
        slang: &opts.slang,
        sub_mode: &opts.sub_mode,
        subtitles: &opts.subtitles,
    });
    if let Err(e) = r {
        let _ = app.run_on_main_thread(|| embed::set_visible(false));
        return Err(e);
    }
    Ok(handle)
}

/// Android: the activity has already shown the video surface and started mpv (`mpvShow`).
/// Connect to its socket, then start the file the way `embed::load` does on the desktop.
#[cfg(target_os = "android")]
async fn play_embedded(
    app: &tauri::AppHandle,
    opts: PlayOptions,
    sink: mpv::EventSink,
    gen: u64,
    socket: Option<String>,
) -> Result<MpvHandle, String> {
    use std::time::Duration;
    let socket = socket.ok_or("mpv isn't available inside Aperture")?;
    let handle = mpv::connect(Path::new(&socket), Duration::from_secs(3), sink).await?;
    if app.state::<AppState>().mpv_gen.load(Ordering::SeqCst) != gen {
        return Ok(handle); // superseded: the caller drops it
    }
    for cmd in load_commands(&opts) {
        handle.command(cmd);
    }
    Ok(handle)
}

/// The IPC commands that start a file on an mpv that outlives each video: reset what the last
/// video changed (pause, speed, tracks), apply this one's options, then load it.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn load_commands(o: &PlayOptions) -> Vec<Vec<serde_json::Value>> {
    use serde_json::json;
    let set = |k: &str, v: &str| vec![json!("set"), json!(k), json!(v)];
    let start = if o.start > 1.0 {
        format!("{:.1}", o.start)
    } else {
        "none".into()
    };
    let mut c = vec![
        vec![json!("stop")],
        set("pause", "no"),
        set("speed", "1"),
        set("aid", "auto"),
        set("force-media-title", &o.title),
        set("start", &start),
        set("alang", &o.alang),
        set("slang", &o.slang),
    ];
    match o.sub_mode.as_str() {
        "off" => c.push(set("sid", "no")),
        "always" => {
            c.push(set("sid", "auto"));
            c.push(set("subs-with-matching-audio", "yes"));
        }
        _ => {
            c.push(set("sid", "auto"));
            c.push(set("subs-with-matching-audio", "no"));
        }
    }
    c.push(vec![json!("change-list"), json!("sub-files"), json!("clr"), json!("")]);
    for s in &o.subtitles {
        c.push(vec![json!("change-list"), json!("sub-files"), json!("append"), json!(s)]);
    }
    c.push(vec![json!("loadfile"), json!(o.url), json!("replace")]);
    c
}

#[cfg(not(any(target_os = "android", all(target_os = "linux", not(mobile)))))]
async fn play_embedded(
    _app: &tauri::AppHandle,
    _opts: PlayOptions,
    _sink: mpv::EventSink,
    _gen: u64,
    _socket: Option<String>,
) -> Result<MpvHandle, String> {
    Err("mpv can't play inside the window here".into())
}

fn with_mpv(state: &State<'_, AppState>, f: impl FnOnce(&MpvHandle)) {
    if let Some(s) = state.mpv.lock().unwrap().as_ref() {
        f(&s.handle);
    }
}

#[tauri::command]
fn mpv_pause(state: State<'_, AppState>, paused: bool) {
    with_mpv(&state, |h| h.set_pause(paused));
}

#[tauri::command]
fn mpv_seek(state: State<'_, AppState>, secs: f64) {
    with_mpv(&state, |h| h.seek_to(secs));
}

#[tauri::command]
fn mpv_speed(state: State<'_, AppState>, speed: f64) {
    with_mpv(&state, |h| h.set_speed(speed));
}

#[tauri::command]
fn mpv_volume(state: State<'_, AppState>, volume: f64) {
    with_mpv(&state, |h| h.set_volume(volume));
}

#[tauri::command]
fn mpv_track(state: State<'_, AppState>, kind: String, id: i64) {
    with_mpv(&state, |h| h.select_track(&kind, id));
}

#[tauri::command]
fn mpv_sub_add(state: State<'_, AppState>, url: String, title: String, lang: String) {
    if !mpv_target_ok(&url) {
        return;
    }
    with_mpv(&state, |h| h.add_subtitle(&url, &title, &lang));
}

#[tauri::command]
fn mpv_quit(app: tauri::AppHandle, state: State<'_, AppState>) {
    let old = {
        let mut slot = state.mpv.lock().unwrap();
        state.mpv_gen.fetch_add(1, Ordering::SeqCst);
        slot.take()
    };
    match old {
        Some(s) => s.end(&app),
        // A play that is still starting inside the window: make sure it ends up stopped and hidden.
        None => embed_stop(&app),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The download manager runs on its own runtime so it never depends on
    // which thread Tauri happens to call it from.
    let rt: &'static tokio::runtime::Runtime = Box::leak(Box::new(
        tokio::runtime::Runtime::new().expect("tokio runtime"),
    ));

    tauri::Builder::default()
        .setup(move |app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir).ok();
            // mpv's log (stalls, reconnects, warnings) goes next to the saved state.
            std::env::set_var("APERTURE_LOG_DIR", &data_dir);
            // Desktop saves to ~/Videos/Aperture. On Android the app's own storage needs no
            // permission prompt, and the files go away with the app.
            let default_dl = if cfg!(mobile) {
                data_dir.join("downloads")
            } else {
                app.path()
                    .video_dir()
                    .map(|d| d.join("Aperture"))
                    .unwrap_or_else(|_| data_dir.join("downloads"))
            };
            let handle = app.handle().clone();
            let scope = app.asset_protocol_scope();
            let _ = scope.allow_directory(&default_dl, true);
            let downloads = Manager::new(
                rt.handle().clone(),
                default_dl,
                Some(data_dir.join("downloads.json")),
                2,
                Arc::new(move |items| {
                    let _ = handle.emit("downloads", items);
                }),
            );
            // Files finished in an earlier download folder stay playable.
            for it in downloads.list() {
                let _ = scope.allow_file(&it.path);
            }
            // mpv inside the window, when libmpv is installed.
            #[cfg(all(target_os = "linux", not(mobile)))]
            if let Some(win) = app.get_webview_window("main") {
                if let (Ok(gtk_win), Ok(vbox)) = (win.gtk_window(), win.default_vbox()) {
                    if embed::install(&gtk_win, &vbox, mpv::new_socket_path("embed")) {
                        // The page paints its own background; while a video plays it goes clear.
                        let _ = win.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
                    }
                }
            }
            app.manage(AppState {
                downloads,
                relay: Mutex::new(None),
                mpv: Mutex::new(None),
                mpv_gen: AtomicU64::new(0),
                http: http::client(),
                state_file: data_dir.join("state.json"),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            http_fetch,
            app_version,
            update_check,
            update_install,
            update_restart,
            state_load,
            state_save,
            downloads_list,
            downloads_add,
            downloads_pause,
            downloads_resume,
            downloads_cancel,
            downloads_remove,
            downloads_clear_finished,
            downloads_config,
            relay_start,
            relay_stop,
            open_path,
            mpv_available,
            mpv_embedded,
            mpv_play,
            mpv_pause,
            mpv_seek,
            mpv_speed,
            mpv_volume,
            mpv_track,
            mpv_sub_add,
            mpv_quit,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Aperture");
}
