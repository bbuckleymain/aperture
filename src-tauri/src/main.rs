// Aperture desktop shell: a thin wrapper that exposes `aperture-core` to the UI.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use aperture_core::downloads::{AddRequest, Item, Manager};
use aperture_core::http::{self, HttpRequest, HttpResponse};
use aperture_core::mpv::{self, MpvHandle, PlayOptions};
use aperture_core::relay::{self, RelayHandle};
use aperture_core::{store, sys};
use serde::Serialize;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager as _, State};

struct AppState {
    downloads: Manager,
    relay: Mutex<Option<RelayHandle>>,
    mpv: Mutex<Option<MpvHandle>>,
    http: aperture_core::http::Client,
    state_file: PathBuf,
}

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
fn downloads_config(state: State<'_, AppState>, dir: Option<String>, max: Option<usize>) -> String {
    if let Some(d) = dir.filter(|d| !d.trim().is_empty()) {
        state.downloads.set_dir(PathBuf::from(d));
    }
    if let Some(m) = max {
        state.downloads.set_max(m);
    }
    state.downloads.dir().to_string_lossy().into_owned()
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
    *state.relay.lock().unwrap() = Some(handle);
    Ok(info)
}

#[tauri::command]
fn relay_stop(state: State<'_, AppState>) {
    if let Some(h) = state.relay.lock().unwrap().take() {
        h.stop();
    }
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    sys::open_path(std::path::Path::new(&path))
}

#[tauri::command]
fn mpv_available() -> bool {
    sys::mpv_available()
}

/// Start mpv on a URL. Replaces any session already running.
/// Property changes, tracks and the end of the file arrive as `mpv` events.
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
) -> Result<(), String> {
    if !(url.starts_with("http://")
        || url.starts_with("https://")
        || url.starts_with("file://")
        || url.starts_with('/'))
    {
        return Err("mpv can only open web links and local files".into());
    }
    let old = state.mpv.lock().unwrap().take();
    if let Some(h) = old {
        h.quit();
    }
    let sink: mpv::EventSink = Arc::new(move |ev| {
        let _ = app.emit("mpv", MpvMsg { session, ev });
    });
    let handle = mpv::play(
        PlayOptions {
            url,
            title,
            start,
            subtitles,
            alang: alang.unwrap_or_default(),
            slang: slang.unwrap_or_default(),
            sub_mode: sub_mode.unwrap_or_default(),
        },
        sink,
    )
    .await?;
    *state.mpv.lock().unwrap() = Some(handle);
    Ok(())
}

fn with_mpv(state: &State<'_, AppState>, f: impl FnOnce(&MpvHandle)) {
    if let Some(h) = state.mpv.lock().unwrap().as_ref() {
        f(h);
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
    with_mpv(&state, |h| h.add_subtitle(&url, &title, &lang));
}

#[tauri::command]
fn mpv_quit(state: State<'_, AppState>) {
    if let Some(h) = state.mpv.lock().unwrap().take() {
        h.quit();
    }
}

fn main() {
    // The download manager runs on its own runtime so it never depends on
    // which thread Tauri happens to call it from.
    let rt: &'static tokio::runtime::Runtime = Box::leak(Box::new(
        tokio::runtime::Runtime::new().expect("tokio runtime"),
    ));

    tauri::Builder::default()
        .setup(move |app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir).ok();
            let default_dl = app
                .path()
                .video_dir()
                .map(|d| d.join("Aperture"))
                .unwrap_or_else(|_| data_dir.join("downloads"));
            let handle = app.handle().clone();
            let downloads = Manager::new(
                rt.handle().clone(),
                default_dl,
                Some(data_dir.join("downloads.json")),
                2,
                Arc::new(move |items| {
                    let _ = handle.emit("downloads", items);
                }),
            );
            app.manage(AppState {
                downloads,
                relay: Mutex::new(None),
                mpv: Mutex::new(None),
                http: http::client(),
                state_file: data_dir.join("state.json"),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            http_fetch,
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
