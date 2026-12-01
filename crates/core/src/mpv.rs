//! mpv remote control over its JSON IPC socket.
//!
//! WebKitGTK can't decode much of what debrid addons serve (HEVC, DD+/Atmos,
//! Dolby Vision in MKV), so mpv is the main player. We start it with
//! `--input-ipc-server`, watch its properties (position, pause, tracks) and send
//! it commands. That keeps resume, Simkl scrobbling and Watch Together working
//! even though the picture is in mpv's own window.

use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixStream;
use tokio::sync::mpsc;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Track {
    pub id: i64,
    pub kind: String,
    pub lang: Option<String>,
    pub title: Option<String>,
    pub codec: Option<String>,
    pub selected: bool,
    pub external: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MpvEvent {
    /// Position, duration and flags. Position updates are limited to ~4 per second.
    State {
        pos: f64,
        dur: f64,
        paused: bool,
        speed: f64,
        volume: f64,
        seeking: bool,
        /// Playback is waiting for the network (mpv's `paused-for-cache`).
        buffering: bool,
    },
    Tracks {
        tracks: Vec<Track>,
    },
    /// The file's chapter marks, in order (many releases name them "Intro", "Ending"…).
    Chapters {
        chapters: Vec<Chapter>,
    },
    /// The file finished (`eof`), was stopped, or failed (`error`).
    End {
        reason: String,
    },
    /// mpv exited or the socket closed.
    Closed,
}

pub type EventSink = Arc<dyn Fn(MpvEvent) + Send + Sync>;

#[derive(Clone)]
pub struct MpvHandle {
    tx: mpsc::UnboundedSender<String>,
    socket: PathBuf,
}

#[derive(Debug, Default, Clone)]
pub struct PlayOptions {
    pub url: String,
    pub title: String,
    pub start: f64,
    /// External subtitle URLs to load alongside the file.
    pub subtitles: Vec<String>,
    /// Preferred audio and subtitle languages, comma separated ("eng,en").
    pub alang: String,
    pub slang: String,
    /// "off", "always", or anything else for "only when the audio isn't in the subtitle language".
    pub sub_mode: String,
}

/// Language lists go straight into an mpv option, so keep only letters, commas and dashes.
fn safe_langs(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphabetic() || *c == ',' || *c == '-')
        .collect()
}

#[derive(Default)]
struct Live {
    pos: f64,
    dur: f64,
    paused: bool,
    speed: f64,
    volume: f64,
    seeking: bool,
    buffering: bool,
}

/// How mpv treats the network, for every way Aperture starts it. Streams from debrid and proxy
/// servers are high-bitrate and the connection sometimes drops or runs slow: without these mpv
/// buffers only what it must, pauses the moment the buffer empties, and restarts with about a
/// second of video, so it freezes again straight away.
pub const NETWORK_OPTIONS: &[(&str, &str)] = &[
    ("cache", "yes"),
    // Read well ahead (the default 150 MiB is under a minute of a 4K remux).
    ("demuxer-max-bytes", "400MiB"),
    ("demuxer-max-back-bytes", "64MiB"),
    ("demuxer-readahead-secs", "180"),
    // After a stall, wait until a few seconds are buffered instead of flapping between play and stall.
    ("cache-pause-wait", "5"),
    ("network-timeout", "20"),
    // A dropped connection (or a 5xx from the server) is retried instead of ending the file.
    (
        "stream-lavf-o",
        "reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_on_http_error=5xx,reconnect_delay_max=5",
    ),
];

/// Where mpv writes its log (warnings, stalls, reconnects), when the shell has said where.
/// Worth reading when playback hitches: `mpv.log` in Aperture's data folder.
pub fn log_file() -> Option<PathBuf> {
    std::env::var_os("APERTURE_LOG_DIR").map(|d| PathBuf::from(d).join("mpv.log"))
}

pub const LOG_LEVELS: &str = "all=warn,cplayer=info,cache=info,stream=info,vd=info,vo=info";

impl MpvHandle {
    pub fn command(&self, args: Vec<Value>) {
        let _ = self.tx.send(json!({ "command": args }).to_string());
    }
    pub fn set_pause(&self, paused: bool) {
        self.command(vec![json!("set_property"), json!("pause"), json!(paused)]);
    }
    pub fn seek_to(&self, secs: f64) {
        self.command(vec![json!("seek"), json!(secs.max(0.0)), json!("absolute")]);
    }
    pub fn set_speed(&self, speed: f64) {
        self.command(vec![
            json!("set_property"),
            json!("speed"),
            json!(speed.clamp(0.25, 4.0)),
        ]);
    }
    pub fn set_volume(&self, vol: f64) {
        self.command(vec![
            json!("set_property"),
            json!("volume"),
            json!(vol.clamp(0.0, 130.0)),
        ]);
    }
    /// `kind` is "audio" or "sub"; `id` 0 turns subtitles off.
    pub fn select_track(&self, kind: &str, id: i64) {
        let prop = if kind == "audio" { "aid" } else { "sid" };
        let value = if id <= 0 { json!("no") } else { json!(id) };
        self.command(vec![json!("set_property"), json!(prop), value]);
    }
    pub fn add_subtitle(&self, url: &str, title: &str, lang: &str) {
        self.command(vec![
            json!("sub-add"),
            json!(url),
            json!("select"),
            json!(title),
            json!(lang),
        ]);
    }
    pub fn quit(&self) {
        self.command(vec![json!("quit")]);
    }
    pub fn socket_path(&self) -> &Path {
        &self.socket
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Chapter {
    pub title: String,
    /// Seconds from the start.
    pub time: f64,
}

fn parse_chapters(list: &Value) -> Vec<Chapter> {
    list.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|c| {
                    Some(Chapter {
                        time: c.get("time")?.as_f64()?,
                        title: c
                            .get("title")
                            .and_then(|t| t.as_str())
                            .unwrap_or("")
                            .to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_tracks(list: &Value) -> Vec<Track> {
    list.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|t| {
                    let kind = t.get("type")?.as_str()?.to_string();
                    if kind != "audio" && kind != "sub" {
                        return None;
                    }
                    Some(Track {
                        id: t.get("id")?.as_i64()?,
                        kind,
                        lang: t.get("lang").and_then(|v| v.as_str()).map(String::from),
                        title: t.get("title").and_then(|v| v.as_str()).map(String::from),
                        codec: t.get("codec").and_then(|v| v.as_str()).map(String::from),
                        selected: t.get("selected").and_then(|v| v.as_bool()).unwrap_or(false),
                        external: t.get("external").and_then(|v| v.as_bool()).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// mpv's IPC channel: a Unix socket, or a named pipe on Windows.
#[cfg(unix)]
async fn open_ipc(path: &Path) -> std::io::Result<UnixStream> {
    UnixStream::connect(path).await
}
#[cfg(windows)]
async fn open_ipc(
    path: &Path,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    tokio::net::windows::named_pipe::ClientOptions::new().open(path)
}

/// Connect to an mpv IPC socket that already exists (or will within `wait`).
pub async fn connect(socket: &Path, wait: Duration, sink: EventSink) -> Result<MpvHandle, String> {
    let deadline = Instant::now() + wait;
    let stream = loop {
        match open_ipc(socket).await {
            Ok(s) => break s,
            Err(e) if Instant::now() < deadline => {
                let _ = e;
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            Err(e) => return Err(format!("could not reach mpv: {e}")),
        }
    };
    let (read_half, mut write_half) = tokio::io::split(stream);
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    // Subscribe to everything the UI needs.
    for (i, prop) in [
        "time-pos",
        "duration",
        "pause",
        "speed",
        "volume",
        "seeking",
        "track-list",
        "paused-for-cache",
        "chapter-list",
    ]
    .iter()
    .enumerate()
    {
        let _ = tx.send(json!({ "command": ["observe_property", i + 1, prop] }).to_string());
    }

    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if write_half.write_all(line.as_bytes()).await.is_err()
                || write_half.write_all(b"\n").await.is_err()
            {
                break;
            }
        }
    });

    let handle = MpvHandle {
        tx,
        socket: socket.to_path_buf(),
    };
    let live = Arc::new(Mutex::new(Live {
        speed: 1.0,
        volume: 100.0,
        ..Default::default()
    }));
    tokio::spawn(async move {
        let mut lines = BufReader::new(read_half).lines();
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        // An mpv that outlives a session (the one inside the window) can still report the end of
        // the previous file to a fresh connection. Only files started after we connected count.
        let mut started = false;
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match v.get("event").and_then(|e| e.as_str()) {
                Some("property-change") => {
                    let name = v.get("name").and_then(|n| n.as_str()).unwrap_or("");
                    let data = v.get("data").cloned().unwrap_or(Value::Null);
                    if name == "track-list" {
                        sink(MpvEvent::Tracks {
                            tracks: parse_tracks(&data),
                        });
                        continue;
                    }
                    if name == "chapter-list" {
                        sink(MpvEvent::Chapters {
                            chapters: parse_chapters(&data),
                        });
                        continue;
                    }
                    let snapshot = {
                        let mut l = live.lock().unwrap();
                        match name {
                            "time-pos" => {
                                if let Some(p) = data.as_f64() {
                                    l.pos = p;
                                }
                            }
                            "duration" => l.dur = data.as_f64().unwrap_or(l.dur),
                            "pause" => l.paused = data.as_bool().unwrap_or(l.paused),
                            "speed" => l.speed = data.as_f64().unwrap_or(l.speed),
                            "volume" => l.volume = data.as_f64().unwrap_or(l.volume),
                            "seeking" => l.seeking = data.as_bool().unwrap_or(false),
                            "paused-for-cache" => l.buffering = data.as_bool().unwrap_or(false),
                            _ => {}
                        }
                        MpvEvent::State {
                            pos: l.pos,
                            dur: l.dur,
                            paused: l.paused,
                            speed: l.speed,
                            volume: l.volume,
                            seeking: l.seeking,
                            buffering: l.buffering,
                        }
                    };
                    // Position ticks arrive at frame rate; everything else is rare, so send at once.
                    if name != "time-pos" || last_emit.elapsed() >= Duration::from_millis(250) {
                        last_emit = Instant::now();
                        sink(snapshot);
                    }
                }
                Some("start-file") => started = true,
                Some("end-file") if !started => {}
                Some("end-file") => {
                    let reason = v
                        .get("reason")
                        .and_then(|r| r.as_str())
                        .unwrap_or("quit")
                        .to_string();
                    sink(MpvEvent::End { reason });
                }
                _ => {}
            }
        }
        sink(MpvEvent::Closed);
    });

    Ok(handle)
}

/// Where the IPC socket goes. Anyone who can connect to it can make mpv run
/// commands, so prefer the per-user runtime directory over the shared /tmp.
#[cfg(unix)]
fn socket_dir() -> PathBuf {
    std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|d| d.is_absolute() && d.is_dir())
        .unwrap_or_else(std::env::temp_dir)
}

/// A fresh, private IPC socket path. `tag` only makes it recognisable.
#[cfg(unix)]
pub fn new_socket_path(tag: &str) -> PathBuf {
    socket_dir().join(format!("aperture-mpv-{tag}-{}.sock", uuid::Uuid::new_v4()))
}

/// Windows has named pipes instead: `\\.\pipe\name`. Only the current user's session can reach
/// a pipe created by mpv, and the name is unguessable.
#[cfg(windows)]
pub fn new_socket_path(tag: &str) -> PathBuf {
    PathBuf::from(format!(
        r"\\.\pipe\aperture-mpv-{tag}-{}",
        uuid::Uuid::new_v4()
    ))
}

/// Both the socket closing and the process exiting report `Closed`; pass on only the first.
fn closed_once(sink: EventSink) -> EventSink {
    let closed = AtomicBool::new(false);
    Arc::new(move |ev| {
        if matches!(ev, MpvEvent::Closed) && closed.swap(true, Ordering::SeqCst) {
            return;
        }
        sink(ev)
    })
}

/// Start mpv with an IPC socket and connect to it.
pub async fn play(opts: PlayOptions, sink: EventSink) -> Result<MpvHandle, String> {
    let sink = closed_once(sink);
    let socket = new_socket_path("ext");
    let mut cmd = tokio::process::Command::new(crate::sys::mpv_program());
    #[cfg(windows)]
    cmd.creation_flags(crate::sys::CREATE_NO_WINDOW);
    for (k, v) in NETWORK_OPTIONS {
        cmd.arg(format!("--{k}={v}"));
    }
    if let Some(log) = log_file() {
        cmd.arg(format!("--log-file={}", log.display()))
            .arg(format!("--msg-level={LOG_LEVELS}"));
    }
    cmd.arg("--no-terminal")
        .arg("--force-window=immediate")
        .arg("--keep-open=no")
        .arg("--save-position-on-quit=no")
        .arg(format!("--input-ipc-server={}", socket.display()))
        .arg(format!("--force-media-title={}", opts.title));
    if opts.start > 1.0 {
        cmd.arg(format!("--start={:.1}", opts.start));
    }
    let (alang, slang) = (safe_langs(&opts.alang), safe_langs(&opts.slang));
    if !alang.is_empty() {
        cmd.arg(format!("--alang={alang}"));
    }
    if !slang.is_empty() {
        cmd.arg(format!("--slang={slang}"));
    }
    match opts.sub_mode.as_str() {
        "off" => {
            cmd.arg("--sid=no");
        }
        "always" => {
            cmd.arg("--subs-with-matching-audio=yes");
        }
        _ => {
            cmd.arg("--subs-with-matching-audio=no");
        }
    }
    for s in &opts.subtitles {
        cmd.arg(format!("--sub-file={s}"));
    }
    cmd.arg("--").arg(&opts.url);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.kill_on_drop(false);
    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "could not start mpv ({e}). {}",
            crate::sys::mpv_install_hint()
        )
    })?;

    let sink_after = sink.clone();
    let socket_for_cleanup = socket.clone();
    let handle = match connect(&socket, Duration::from_secs(6), sink).await {
        Ok(h) => h,
        Err(e) => {
            let _ = child.kill().await;
            let _ = std::fs::remove_file(&socket);
            return Err(e);
        }
    };
    tokio::spawn(async move {
        let _ = child.wait().await;
        let _ = std::fs::remove_file(&socket_for_cleanup);
        sink_after(MpvEvent::Closed);
    });
    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_lists_cannot_smuggle_options() {
        assert_eq!(safe_langs("eng,en"), "eng,en");
        assert_eq!(safe_langs("eng --script=evil"), "eng--scriptevil"); // one harmless value, never a new option
        assert_eq!(safe_langs("pt-BR,por"), "pt-BR,por");
    }

    #[test]
    fn closed_is_reported_once() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = seen.clone();
        let sink = closed_once(Arc::new(move |ev| s2.lock().unwrap().push(ev)));
        sink(MpvEvent::End {
            reason: "eof".into(),
        });
        sink(MpvEvent::Closed);
        sink(MpvEvent::Closed);
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                MpvEvent::End {
                    reason: "eof".into()
                },
                MpvEvent::Closed
            ]
        );
    }

    #[test]
    fn chapters_keep_time_and_title() {
        let list = json!([
            {"title":"Intro","time":0.0},
            {"title":"Episode","time":92.5},
            {"time":1300.0}
        ]);
        let c = parse_chapters(&list);
        assert_eq!(c.len(), 3);
        assert_eq!(c[0].title, "Intro");
        assert_eq!(c[1].time, 92.5);
        assert_eq!(c[2].title, "");
        assert!(parse_chapters(&json!(null)).is_empty());
    }

    #[test]
    fn tracks_keep_only_audio_and_subs() {
        let list = json!([
            {"id":1,"type":"video","codec":"hevc"},
            {"id":1,"type":"audio","lang":"eng","title":"Atmos","codec":"eac3","selected":true},
            {"id":2,"type":"sub","lang":"fre","external":true}
        ]);
        let t = parse_tracks(&list);
        assert_eq!(t.len(), 2);
        assert_eq!(t[0].kind, "audio");
        assert!(t[0].selected);
        assert!(t[1].external);
        assert_eq!(t[1].title, None);
    }
}
