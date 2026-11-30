//! Download manager: queue, concurrency limit, pause/resume via HTTP Range,
//! retry, persistence. Progress is pushed to a listener, never polled.

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use tokio::runtime::Handle;

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;
const STALL_LIMIT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Queued,
    Downloading,
    Paused,
    Done,
    Failed,
    Canceled,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Item {
    pub id: String,
    pub url: String,
    pub title: String,
    pub filename: String,
    pub path: String,
    pub total: Option<u64>,
    pub downloaded: u64,
    pub status: Status,
    pub error: Option<String>,
    /// Bytes per second, 0 when idle.
    pub speed: u64,
    pub added_at: u64,
    /// Opaque UI data (poster, type, ids) so a finished file can be shown properly.
    #[serde(default)]
    pub meta: serde_json::Value,
}

#[derive(Debug, Deserialize)]
pub struct AddRequest {
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub meta: serde_json::Value,
}

pub type Listener = Arc<dyn Fn(Vec<Item>) + Send + Sync>;

struct Inner {
    handle: Handle,
    client: reqwest::Client,
    dir: Mutex<PathBuf>,
    max: AtomicUsize,
    items: Mutex<Vec<Item>>,
    flags: Mutex<HashMap<String, Arc<AtomicU8>>>,
    persist: Option<PathBuf>,
    listener: Listener,
}

#[derive(Clone)]
pub struct Manager {
    inner: Arc<Inner>,
}

enum Outcome {
    Done,
    Paused,
    Canceled,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn part_path(path: &str) -> PathBuf {
    PathBuf::from(format!("{path}.part"))
}

fn sanitize(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || " -_.()[]".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').to_string();
    let cleaned: String = cleaned.chars().take(120).collect();
    if cleaned.is_empty() {
        "download".into()
    } else {
        cleaned
    }
}

fn extension_of(url: &str) -> String {
    let path = url.split(['?', '#']).next().unwrap_or("");
    let last = path.rsplit('/').next().unwrap_or("");
    if let Some((_, ext)) = last.rsplit_once('.') {
        let ext = ext.to_lowercase();
        if matches!(
            ext.as_str(),
            "mkv" | "mp4" | "webm" | "avi" | "mov" | "m4v" | "ts" | "mp3" | "flac" | "srt" | "vtt"
        ) {
            return ext;
        }
    }
    "mp4".into()
}

impl Manager {
    pub fn new(
        handle: Handle,
        dir: PathBuf,
        persist: Option<PathBuf>,
        max_concurrent: usize,
        listener: Listener,
    ) -> Manager {
        let mut items: Vec<Item> = persist
            .as_ref()
            .and_then(|p| crate::store::read_text(p))
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        // Whatever was running when the app closed is paused, not lost.
        for it in &mut items {
            match it.status {
                Status::Downloading | Status::Queued => it.status = Status::Paused,
                Status::Done if !Path::new(&it.path).exists() => {
                    it.status = Status::Failed;
                    it.error = Some("The file was moved or deleted".into());
                }
                _ => {}
            }
            it.speed = 0;
            if it.status != Status::Done {
                it.downloaded = std::fs::metadata(part_path(&it.path))
                    .map(|m| m.len())
                    .unwrap_or(0);
            }
        }
        Manager {
            inner: Arc::new(Inner {
                handle,
                client: reqwest::Client::builder()
                    .user_agent(concat!("Aperture/", env!("CARGO_PKG_VERSION")))
                    .connect_timeout(Duration::from_secs(15))
                    .build()
                    .expect("http client"),
                dir: Mutex::new(dir),
                max: AtomicUsize::new(max_concurrent.max(1)),
                items: Mutex::new(items),
                flags: Mutex::new(HashMap::new()),
                persist,
                listener,
            }),
        }
    }

    pub fn list(&self) -> Vec<Item> {
        self.inner.items.lock().unwrap().clone()
    }

    pub fn dir(&self) -> PathBuf {
        self.inner.dir.lock().unwrap().clone()
    }

    pub fn set_dir(&self, dir: PathBuf) {
        *self.inner.dir.lock().unwrap() = dir;
    }

    pub fn set_max(&self, n: usize) {
        self.inner.max.store(n.clamp(1, 8), Ordering::SeqCst);
        self.pump();
    }

    pub fn add(&self, req: AddRequest) -> Result<Item, String> {
        let url = req.url.trim().to_string();
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err("Only http(s) links can be downloaded".into());
        }
        let lower = url.to_lowercase();
        if lower
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .ends_with(".m3u8")
        {
            return Err("Playlist (HLS) streams can't be downloaded yet".into());
        }
        let dir = self.dir();
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Can't create {}: {e}", dir.display()))?;
        let ext = extension_of(&url);
        let stem = sanitize(&req.title);
        let item = {
            let mut items = self.inner.items.lock().unwrap();
            let mut n = 1;
            let (filename, path) = loop {
                let name = if n == 1 {
                    format!("{stem}.{ext}")
                } else {
                    format!("{stem} ({n}).{ext}")
                };
                let p = dir.join(&name);
                let taken = p.exists()
                    || part_path(&p.to_string_lossy()).exists()
                    || items.iter().any(|i| i.path == p.to_string_lossy());
                if !taken {
                    break (name, p);
                }
                n += 1;
            };
            let item = Item {
                id: uuid::Uuid::new_v4().to_string(),
                url,
                title: req.title,
                filename,
                path: path.to_string_lossy().into_owned(),
                total: None,
                downloaded: 0,
                status: Status::Queued,
                error: None,
                speed: 0,
                added_at: now_ms(),
                meta: req.meta,
            };
            items.push(item.clone());
            item
        };
        self.changed();
        self.pump();
        Ok(item)
    }

    pub fn pause(&self, id: &str) {
        if let Some(flag) = self.flag(id) {
            flag.store(PAUSE, Ordering::SeqCst);
            return;
        }
        self.update(id, |it| {
            if it.status == Status::Queued {
                it.status = Status::Paused;
            }
        });
        self.changed();
    }

    pub fn resume(&self, id: &str) {
        self.update(id, |it| {
            if matches!(
                it.status,
                Status::Paused | Status::Failed | Status::Canceled
            ) {
                it.status = Status::Queued;
                it.error = None;
            }
        });
        self.changed();
        self.pump();
    }

    pub fn cancel(&self, id: &str) {
        if let Some(flag) = self.flag(id) {
            flag.store(CANCEL, Ordering::SeqCst);
            return;
        }
        let path = self.find(id).map(|i| i.path);
        if let Some(p) = path {
            let _ = std::fs::remove_file(part_path(&p));
        }
        self.update(id, |it| {
            if it.status != Status::Done {
                it.status = Status::Canceled;
                it.downloaded = 0;
                it.speed = 0;
            }
        });
        self.changed();
    }

    /// Remove an entry. A finished file is only deleted when asked to.
    pub fn remove(&self, id: &str, delete_file: bool) {
        if let Some(flag) = self.flag(id) {
            flag.store(CANCEL, Ordering::SeqCst);
        }
        let removed = {
            let mut items = self.inner.items.lock().unwrap();
            items
                .iter()
                .position(|i| i.id == id)
                .map(|pos| items.remove(pos))
        };
        if let Some(it) = removed {
            let _ = std::fs::remove_file(part_path(&it.path));
            if delete_file {
                let _ = std::fs::remove_file(&it.path);
            }
        }
        self.changed();
        self.pump();
    }

    pub fn clear_finished(&self) {
        self.inner
            .items
            .lock()
            .unwrap()
            .retain(|i| !matches!(i.status, Status::Done | Status::Canceled));
        self.changed();
    }

    // ---- internals ----

    fn flag(&self, id: &str) -> Option<Arc<AtomicU8>> {
        self.inner.flags.lock().unwrap().get(id).cloned()
    }

    fn find(&self, id: &str) -> Option<Item> {
        self.inner
            .items
            .lock()
            .unwrap()
            .iter()
            .find(|i| i.id == id)
            .cloned()
    }

    fn update(&self, id: &str, f: impl FnOnce(&mut Item)) {
        if let Some(it) = self
            .inner
            .items
            .lock()
            .unwrap()
            .iter_mut()
            .find(|i| i.id == id)
        {
            f(it);
        }
    }

    /// Persist and tell the UI.
    fn changed(&self) {
        let snapshot = self.list();
        if let Some(p) = &self.inner.persist {
            if let Ok(text) = serde_json::to_string(&snapshot) {
                let _ = crate::store::write_atomic(p, &text);
            }
        }
        (self.inner.listener)(snapshot);
    }

    fn notify(&self) {
        (self.inner.listener)(self.list());
    }

    fn pump(&self) {
        let to_start: Vec<String> = {
            let mut items = self.inner.items.lock().unwrap();
            let max = self.inner.max.load(Ordering::SeqCst);
            let mut active = items
                .iter()
                .filter(|i| i.status == Status::Downloading)
                .count();
            let mut ids = Vec::new();
            for it in items.iter_mut() {
                if active >= max {
                    break;
                }
                if it.status == Status::Queued {
                    it.status = Status::Downloading;
                    active += 1;
                    ids.push(it.id.clone());
                }
            }
            ids
        };
        if to_start.is_empty() {
            return;
        }
        self.changed();
        for id in to_start {
            let flag = Arc::new(AtomicU8::new(RUN));
            self.inner
                .flags
                .lock()
                .unwrap()
                .insert(id.clone(), flag.clone());
            let m = self.clone();
            self.inner
                .handle
                .spawn(async move { m.run(id, flag).await });
        }
    }

    async fn run(self, id: String, flag: Arc<AtomicU8>) {
        let snapshot = self.find(&id);
        let outcome = match snapshot {
            Some(it) => self.download(&id, &it.url, &it.path, &flag).await,
            None => Ok(Outcome::Canceled),
        };
        self.inner.flags.lock().unwrap().remove(&id);
        match outcome {
            Ok(Outcome::Done) => self.update(&id, |it| {
                it.status = Status::Done;
                it.speed = 0;
                it.error = None;
                if let Some(t) = it.total {
                    it.downloaded = t;
                }
            }),
            Ok(Outcome::Paused) => self.update(&id, |it| {
                it.status = Status::Paused;
                it.speed = 0;
            }),
            Ok(Outcome::Canceled) => {
                if let Some(it) = self.find(&id) {
                    let _ = std::fs::remove_file(part_path(&it.path));
                }
                self.update(&id, |it| {
                    it.status = Status::Canceled;
                    it.downloaded = 0;
                    it.speed = 0;
                });
            }
            Err(e) => self.update(&id, |it| {
                it.status = Status::Failed;
                it.speed = 0;
                it.error = Some(e);
            }),
        }
        self.changed();
        self.pump();
    }

    async fn download(
        &self,
        id: &str,
        url: &str,
        path: &str,
        flag: &AtomicU8,
    ) -> Result<Outcome, String> {
        let part = part_path(path);
        if let Some(dir) = part.parent() {
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(|e| e.to_string())?;
        }
        let mut existing = tokio::fs::metadata(&part)
            .await
            .map(|m| m.len())
            .unwrap_or(0);

        let mut attempt = 0;
        let (resp, resumed) = loop {
            attempt += 1;
            let mut rb = self.inner.client.get(url);
            if existing > 0 {
                rb = rb.header(reqwest::header::RANGE, format!("bytes={existing}-"));
            }
            let resp = rb.send().await.map_err(|e| e.to_string())?;
            let status = resp.status().as_u16();
            if status == 416 && attempt < 2 {
                // Our partial file doesn't fit the remote file any more; start over.
                let _ = tokio::fs::remove_file(&part).await;
                existing = 0;
                continue;
            }
            if status == 206 && existing > 0 {
                break (resp, true);
            }
            if status == 200 {
                break (resp, false);
            }
            return Err(format!("The server answered HTTP {status}"));
        };

        let total = if resumed {
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.rsplit('/').next())
                .and_then(|v| v.parse::<u64>().ok())
                .or_else(|| resp.content_length().map(|l| l + existing))
        } else {
            existing = 0;
            resp.content_length()
        };

        let mut file = if resumed {
            tokio::fs::OpenOptions::new().append(true).open(&part).await
        } else {
            tokio::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&part)
                .await
        }
        .map_err(|e| format!("Can't write {}: {e}", part.display()))?;

        self.update(id, |it| {
            it.total = total;
            it.downloaded = existing;
        });
        self.notify();

        let mut stream = resp.bytes_stream();
        let mut downloaded = existing;
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        let mut window_start = Instant::now();
        let mut window_bytes = 0u64;
        let mut speed = 0u64;
        let mut last_data = Instant::now();

        loop {
            tokio::select! {
                biased;
                _ = tick.tick() => {
                    match flag.load(Ordering::SeqCst) {
                        PAUSE => {
                            file.flush().await.map_err(|e| e.to_string())?;
                            self.update(id, |it| it.downloaded = downloaded);
                            return Ok(Outcome::Paused);
                        }
                        CANCEL => return Ok(Outcome::Canceled),
                        _ => {}
                    }
                    if last_data.elapsed() > STALL_LIMIT {
                        return Err("The connection stalled".into());
                    }
                    let dt = window_start.elapsed().as_secs_f64();
                    if dt >= 1.0 {
                        speed = (window_bytes as f64 / dt) as u64;
                        window_bytes = 0;
                        window_start = Instant::now();
                    }
                    self.update(id, |it| {
                        it.downloaded = downloaded;
                        it.speed = speed;
                    });
                    self.notify();
                }
                chunk = stream.next() => match chunk {
                    Some(Ok(bytes)) => {
                        file.write_all(&bytes).await.map_err(|e| format!("Write failed: {e}"))?;
                        downloaded += bytes.len() as u64;
                        window_bytes += bytes.len() as u64;
                        last_data = Instant::now();
                    }
                    Some(Err(e)) => return Err(e.to_string()),
                    None => break,
                },
            }
        }

        file.flush().await.map_err(|e| e.to_string())?;
        drop(file);
        if let Some(t) = total {
            if downloaded < t {
                return Err("The connection closed before the file finished".into());
            }
        }
        tokio::fs::rename(&part, path)
            .await
            .map_err(|e| e.to_string())?;
        Ok(Outcome::Done)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filenames_are_safe() {
        assert_eq!(sanitize("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(sanitize("Dune: Part Two (2024)"), "Dune_ Part Two (2024)");
        assert_eq!(sanitize("   "), "download");
        assert_eq!(sanitize("a/b"), "a_b");
        assert!(!sanitize("..").contains('.'));
    }

    #[test]
    fn extension_detection() {
        assert_eq!(extension_of("https://x.test/a/b.mkv?token=1"), "mkv");
        assert_eq!(extension_of("https://x.test/stream"), "mp4");
        assert_eq!(extension_of("https://x.test/a.exe"), "mp4");
    }
}
