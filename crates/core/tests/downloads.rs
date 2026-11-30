use aperture_core::downloads::{AddRequest, Item, Manager, Status};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const SIZE: usize = 2_000_000;

fn body_byte(i: usize) -> u8 {
    (i % 251) as u8
}

/// A deliberately slow, Range-aware file server.
async fn serve(delay_ms: u64) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut s, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let start = req
                    .lines()
                    .find_map(|l| {
                        l.to_lowercase()
                            .strip_prefix("range: bytes=")
                            .map(|r| r.to_string())
                    })
                    .and_then(|r| {
                        r.trim_end_matches('-')
                            .split('-')
                            .next()
                            .map(|x| x.trim().to_string())
                    })
                    .and_then(|r| r.parse::<usize>().ok());
                let from = start.unwrap_or(0);
                let head = if start.is_some() {
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {from}-{}/{SIZE}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        SIZE - 1,
                        SIZE - from
                    )
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {SIZE}\r\nConnection: close\r\n\r\n"
                    )
                };
                if s.write_all(head.as_bytes()).await.is_err() {
                    return;
                }
                let mut i = from;
                while i < SIZE {
                    let end = (i + 8192).min(SIZE);
                    let chunk: Vec<u8> = (i..end).map(body_byte).collect();
                    if s.write_all(&chunk).await.is_err() {
                        return;
                    }
                    i = end;
                    if delay_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    }
                }
            });
        }
    });
    format!("http://{addr}/movie.mkv")
}

fn temp_dir() -> PathBuf {
    std::env::temp_dir().join(format!("aperture-dl-{}", uuid::Uuid::new_v4()))
}

fn manager(dir: PathBuf, max: usize) -> (Manager, Arc<Mutex<Vec<Item>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let s2 = seen.clone();
    let m = Manager::new(
        tokio::runtime::Handle::current(),
        dir,
        None,
        max,
        Arc::new(move |items| *s2.lock().unwrap() = items),
    );
    (m, seen)
}

async fn wait_for(m: &Manager, id: &str, want: Status) -> Item {
    for _ in 0..400 {
        if let Some(it) = m.list().into_iter().find(|i| i.id == id) {
            if it.status == want {
                return it;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never reached {want:?}: {:?}", m.list());
}

fn check_content(path: &str) {
    let data = std::fs::read(path).unwrap();
    assert_eq!(data.len(), SIZE);
    assert!(
        data.iter().enumerate().all(|(i, b)| *b == body_byte(i)),
        "content mismatch"
    );
}

#[tokio::test]
async fn downloads_a_file() {
    let url = serve(0).await;
    let dir = temp_dir();
    let (m, seen) = manager(dir.clone(), 2);
    let item = m
        .add(AddRequest {
            url,
            title: "Test Movie".into(),
            meta: serde_json::json!({"id":"tt1"}),
        })
        .unwrap();
    assert!(item.filename.ends_with("Test Movie.mkv"));
    let done = wait_for(&m, &item.id, Status::Done).await;
    assert_eq!(done.downloaded, SIZE as u64);
    assert_eq!(done.meta["id"], "tt1");
    check_content(&done.path);
    assert!(!PathBuf::from(format!("{}.part", done.path)).exists());
    assert_eq!(seen.lock().unwrap().len(), 1, "listener was told");
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test]
async fn pause_and_resume_uses_range() {
    let url = serve(6).await;
    let dir = temp_dir();
    let (m, _) = manager(dir.clone(), 2);
    let item = m
        .add(AddRequest {
            url,
            title: "Slow".into(),
            meta: serde_json::Value::Null,
        })
        .unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    m.pause(&item.id);
    let paused = wait_for(&m, &item.id, Status::Paused).await;
    assert!(
        paused.downloaded > 0 && paused.downloaded < SIZE as u64,
        "paused mid-way: {}",
        paused.downloaded
    );
    let part = PathBuf::from(format!("{}.part", paused.path));
    assert!(part.exists());
    m.resume(&item.id);
    let done = wait_for(&m, &item.id, Status::Done).await;
    check_content(&done.path);
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test]
async fn cancel_removes_partial_and_respects_concurrency() {
    let url = serve(6).await;
    let dir = temp_dir();
    let (m, _) = manager(dir.clone(), 1);
    let a = m
        .add(AddRequest {
            url: url.clone(),
            title: "A".into(),
            meta: serde_json::Value::Null,
        })
        .unwrap();
    let b = m
        .add(AddRequest {
            url,
            title: "B".into(),
            meta: serde_json::Value::Null,
        })
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let list = m.list();
    assert_eq!(
        list.iter().find(|i| i.id == a.id).unwrap().status,
        Status::Downloading
    );
    assert_eq!(
        list.iter().find(|i| i.id == b.id).unwrap().status,
        Status::Queued,
        "max 1 at a time"
    );

    m.cancel(&a.id);
    let canceled = wait_for(&m, &a.id, Status::Canceled).await;
    assert!(!PathBuf::from(format!("{}.part", canceled.path)).exists());
    // B takes the free slot.
    wait_for(&m, &b.id, Status::Downloading).await;
    m.remove(&b.id, true);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(m.list().iter().all(|i| i.id != b.id));
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test]
async fn rejects_bad_links_and_failed_servers_can_retry() {
    let dir = temp_dir();
    let (m, _) = manager(dir.clone(), 2);
    assert!(m
        .add(AddRequest {
            url: "file:///etc/passwd".into(),
            title: "x".into(),
            meta: serde_json::Value::Null
        })
        .is_err());
    assert!(m
        .add(AddRequest {
            url: "https://x.test/a.m3u8?t=1".into(),
            title: "x".into(),
            meta: serde_json::Value::Null
        })
        .is_err());

    // Nothing listens on this port.
    let bad = m
        .add(AddRequest {
            url: "http://127.0.0.1:9/x.mp4".into(),
            title: "Nope".into(),
            meta: serde_json::Value::Null,
        })
        .unwrap();
    let failed = wait_for(&m, &bad.id, Status::Failed).await;
    assert!(failed.error.is_some());
    m.resume(&bad.id);
    wait_for(&m, &bad.id, Status::Failed).await;
    std::fs::remove_dir_all(dir).ok();
}
