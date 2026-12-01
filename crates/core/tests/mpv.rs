use aperture_core::mpv::{self, MpvEvent};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(unix)]
use tokio::net::UnixListener;

/// A stand-in for mpv: records what we send, pushes events we choose.
/// (A Unix socket here; a named pipe on Windows, which is what mpv itself offers there.)
async fn fake_mpv() -> (
    std::path::PathBuf,
    Arc<Mutex<Vec<Value>>>,
    tokio::sync::mpsc::UnboundedSender<Value>,
) {
    #[cfg(unix)]
    let path = std::env::temp_dir().join(format!("fake-mpv-{}.sock", uuid::Uuid::new_v4()));
    #[cfg(windows)]
    let path = mpv::new_socket_path("test");
    #[cfg(unix)]
    let listener = UnixListener::bind(&path).unwrap();
    #[cfg(windows)]
    let server = tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .create(&path)
        .unwrap();
    let received = Arc::new(Mutex::new(Vec::new()));
    let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let rec = received.clone();
    tokio::spawn(async move {
        #[cfg(unix)]
        let (stream, _) = listener.accept().await.unwrap();
        #[cfg(windows)]
        let stream = {
            server.connect().await.unwrap();
            server
        };
        let (r, mut w) = tokio::io::split(stream);
        let reader = tokio::spawn(async move {
            let mut lines = BufReader::new(r).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                rec.lock().unwrap().push(serde_json::from_str(&l).unwrap());
            }
        });
        while let Some(v) = push_rx.recv().await {
            w.write_all(format!("{v}\n").as_bytes()).await.unwrap();
        }
        // "mpv exits": both halves must go for the connection to close (a named pipe needs it).
        reader.abort();
        drop(w);
    });
    (path, received, push_tx)
}

fn prop(name: &str, data: Value) -> Value {
    json!({"event":"property-change","id":1,"name":name,"data":data})
}

#[tokio::test]
async fn observes_properties_and_sends_commands() {
    let (path, received, push) = fake_mpv().await;
    let events = Arc::new(Mutex::new(Vec::<MpvEvent>::new()));
    let ev = events.clone();
    let h = mpv::connect(
        &path,
        Duration::from_secs(2),
        Arc::new(move |e| ev.lock().unwrap().push(e)),
    )
    .await
    .unwrap();

    tokio::time::sleep(Duration::from_millis(150)).await;
    // It subscribed to what the UI needs.
    let observed: Vec<String> = received
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c["command"][0] == "observe_property")
        .map(|c| c["command"][2].as_str().unwrap().to_string())
        .collect();
    for want in [
        "time-pos",
        "duration",
        "pause",
        "track-list",
        "paused-for-cache",
        "chapter-list",
    ] {
        assert!(
            observed.contains(&want.to_string()),
            "missing observer for {want}"
        );
    }

    // The end of a file that was playing before we connected isn't ours.
    push.send(json!({"event":"end-file","reason":"stop"}))
        .unwrap();
    push.send(json!({"event":"start-file","playlist_entry_id":2}))
        .unwrap();
    push.send(prop("duration", json!(7200.0))).unwrap();
    push.send(prop("pause", json!(false))).unwrap();
    push.send(prop("time-pos", json!(12.5))).unwrap();
    // A burst of position ticks is throttled; pause changes are not.
    for i in 0..20 {
        push.send(prop("time-pos", json!(12.5 + i as f64 * 0.04)))
            .unwrap();
    }
    push.send(prop("pause", json!(true))).unwrap();
    // The network ran dry, then recovered.
    push.send(prop("paused-for-cache", json!(true))).unwrap();
    push.send(prop("paused-for-cache", json!(false))).unwrap();
    push.send(prop(
        "track-list",
        json!([{"id":1,"type":"audio","lang":"eng","selected":true},{"id":1,"type":"video"}]),
    ))
    .unwrap();
    push.send(prop(
        "chapter-list",
        json!([{"title":"Opening","time":0.0},{"title":"Part A","time":88.0}]),
    ))
    .unwrap();
    push.send(json!({"event":"end-file","reason":"eof"}))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;

    let got = events.lock().unwrap().clone();
    let states: Vec<_> = got
        .iter()
        .filter_map(|e| {
            if let MpvEvent::State {
                pos, dur, paused, ..
            } = e
            {
                Some((*pos, *dur, *paused))
            } else {
                None
            }
        })
        .collect();
    assert!(
        states.len() < 10,
        "position ticks should be throttled, got {}",
        states.len()
    );
    let last = states.last().unwrap();
    assert!(last.2, "last state is paused");
    assert_eq!(last.1, 7200.0);
    // A stall is reported while it lasts, and cleared when the network catches up.
    let buffering: Vec<bool> = got
        .iter()
        .filter_map(|e| match e {
            MpvEvent::State { buffering, .. } => Some(*buffering),
            _ => None,
        })
        .collect();
    assert!(buffering.contains(&true), "the stall was reported");
    assert_eq!(buffering.last(), Some(&false), "and it cleared");
    assert!(got.iter().any(
        |e| matches!(e, MpvEvent::Tracks { tracks } if tracks.len() == 1 && tracks[0].selected)
    ));
    assert!(got.iter().any(|e| matches!(
        e,
        MpvEvent::Chapters { chapters } if chapters.len() == 2 && chapters[0].title == "Opening" && chapters[1].time == 88.0
    )));
    let ends: Vec<_> = got
        .iter()
        .filter_map(|e| match e {
            MpvEvent::End { reason } => Some(reason.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(ends, ["eof"], "only the end of our own file is reported");

    // Commands are well-formed mpv IPC.
    h.set_pause(true);
    h.seek_to(90.0);
    h.select_track("sub", 0);
    h.select_track("audio", 2);
    h.set_speed(9.0);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let cmds: Vec<Value> = received
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c["command"][0] != "observe_property")
        .cloned()
        .collect();
    assert_eq!(cmds[0]["command"], json!(["set_property", "pause", true]));
    assert_eq!(cmds[1]["command"], json!(["seek", 90.0, "absolute"]));
    assert_eq!(cmds[2]["command"], json!(["set_property", "sid", "no"]));
    assert_eq!(cmds[3]["command"], json!(["set_property", "aid", 2]));
    assert_eq!(
        cmds[4]["command"],
        json!(["set_property", "speed", 4.0]),
        "speed is clamped"
    );

    drop(push);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, MpvEvent::Closed)));
    std::fs::remove_file(path).ok();
}

#[tokio::test]
async fn connect_fails_cleanly_when_mpv_never_appears() {
    let p = if cfg!(windows) {
        mpv::new_socket_path("nobody-home")
    } else {
        std::env::temp_dir().join("aperture-no-such.sock")
    };
    let r = mpv::connect(&p, Duration::from_millis(300), Arc::new(|_| {})).await;
    assert!(r.is_err());
}
