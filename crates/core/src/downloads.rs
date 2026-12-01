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
    /// Lock order: `items` before `flags`.
    flags: Mutex<HashMap<String, Arc<AtomicU8>>>,
    /// Serialises saving and telling the listener, so an older snapshot never lands last.
    save: Mutex<()>,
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
    let cleaned = cleaned.trim().trim_matches('.');
    // Linux allows 255 bytes per name, and " (n).ext.part" still has to fit.
    let mut end = 0;
    for (i, c) in cleaned.char_indices().take(120) {
        if i + c.len_utf8() > 200 {
            break;
        }
        end = i + c.len_utf8();
    }
    let cleaned = cleaned[..end].trim_end();
    if cleaned.is_empty() {
        "download".into()
    } else if windows_reserved(cleaned) {
        format!("_{cleaned}")
    } else {
        cleaned.to_string()
    }
}

/// Windows can't create files called CON, NUL, COM1… (with or without an extension).
fn windows_reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0')
}

/// `Content-Range: bytes 100-199/1000` -> (Some(100), Some(1000)); `bytes */1000` -> (None, Some(1000)).
fn content_range(v: &str) -> Option<(Option<u64>, Option<u64>)> {
    let rest = v.trim().strip_prefix("bytes")?.trim_start();
    let (range, total) = rest.split_once('/')?;
    let total = total.trim().parse::<u64>().ok();
    let start = match range.trim() {
        "*" => None,
        r => Some(r.split_once('-')?.0.trim().parse::<u64>().ok()?),
    };
    Some((start, total))
}

/// Send a request while still honouring pause and cancel, and give up on a
/// server that accepts the connection but never answers.
async fn send_watching(
    rb: reqwest::RequestBuilder,
    flag: &AtomicU8,
) -> Result<Result<reqwest::Response, Outcome>, String> {
    let send = rb.send();
    tokio::pin!(send);
    let deadline = Instant::now() + STALL_LIMIT;
    loop {
        tokio::select! {
            res = &mut send => return res.map(Ok).map_err(|e| e.to_string()),
            _ = tokio::time::sleep(Duration::from_millis(250)) => {
                match flag.load(Ordering::SeqCst) {
                    PAUSE => return Ok(Err(Outcome::Paused)),
                    CANCEL => return Ok(Err(Outcome::Canceled)),
                    _ => {}
                }
                if Instant::now() > deadline {
                    return Err("The server did not answer".into());
                }
            }
        }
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
                    // Ranges count bytes of the encoded body, so a compressed reply
                    // can't be resumed; ask for the file as it is.
                    .no_gzip()
                    .no_brotli()
                    .no_deflate()
                    .build()
                    .expect("http client"),
                dir: Mutex::new(dir),
                max: AtomicUsize::new(max_concurrent.max(1)),
                items: Mutex::new(items),
                flags: Mutex::new(HashMap::new()),
                save: Mutex::new(()),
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

    // pause, resume and cancel look at the running flag under the items lock,
    // the same lock `run` holds while it retires a finished transfer, so a
    // request can't fall into the gap between the two.

    pub fn pause(&self, id: &str) {
        {
            let mut items = self.inner.items.lock().unwrap();
            if let Some(flag) = self.inner.flags.lock().unwrap().get(id) {
                flag.store(PAUSE, Ordering::SeqCst);
                return;
            }
            if let Some(it) = items.iter_mut().find(|i| i.id == id) {
                if it.status == Status::Queued {
                    it.status = Status::Paused;
                }
            }
        }
        self.changed();
    }

    pub fn resume(&self, id: &str) {
        {
            let mut items = self.inner.items.lock().unwrap();
            if let Some(flag) = self.inner.flags.lock().unwrap().get(id) {
                // Still running: undo a pause it hasn't acted on yet.
                let _ = flag.compare_exchange(PAUSE, RUN, Ordering::SeqCst, Ordering::SeqCst);
                return;
            }
            if let Some(it) = items.iter_mut().find(|i| i.id == id) {
                if matches!(
                    it.status,
                    Status::Paused | Status::Failed | Status::Canceled
                ) {
                    it.status = Status::Queued;
                    it.error = None;
                }
            }
        }
        self.changed();
        self.pump();
    }

    pub fn cancel(&self, id: &str) {
        let path = {
            let mut items = self.inner.items.lock().unwrap();
            if let Some(flag) = self.inner.flags.lock().unwrap().get(id) {
                flag.store(CANCEL, Ordering::SeqCst);
                return;
            }
            match items.iter_mut().find(|i| i.id == id) {
                Some(it) if it.status != Status::Done => {
                    it.status = Status::Canceled;
                    it.downloaded = 0;
                    it.speed = 0;
                    Some(it.path.clone())
                }
                _ => None,
            }
        };
        if let Some(p) = path {
            let _ = std::fs::remove_file(part_path(&p));
        }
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
        let _order = self.inner.save.lock().unwrap();
        let snapshot = self.list();
        if let Some(p) = &self.inner.persist {
            if let Ok(text) = serde_json::to_string(&snapshot) {
                let _ = crate::store::write_atomic(p, &text);
            }
        }
        (self.inner.listener)(snapshot);
    }

    fn notify(&self) {
        let _order = self.inner.save.lock().unwrap();
        (self.inner.listener)(self.list());
    }

    fn pump(&self) {
        let to_start: Vec<(String, Arc<AtomicU8>)> = {
            let mut items = self.inner.items.lock().unwrap();
            // The flag goes in together with the status, so a cancel can't slip in between.
            let mut flags = self.inner.flags.lock().unwrap();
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
                    let flag = Arc::new(AtomicU8::new(RUN));
                    flags.insert(it.id.clone(), flag.clone());
                    ids.push((it.id.clone(), flag));
                }
            }
            ids
        };
        if to_start.is_empty() {
            return;
        }
        self.changed();
        for (id, flag) in to_start {
            let m = self.clone();
            self.inner
                .handle
                .spawn(async move { m.run(id, flag).await });
        }
    }

    async fn run(self, id: String, flag: Arc<AtomicU8>) {
        // Keep the path: the entry may be removed while we run, and its
        // partial file must still be cleaned up.
        let target = self.find(&id).map(|it| (it.url, it.path));
        let outcome = match &target {
            Some((url, path)) => self.download(&id, url, path, &flag).await,
            None => Ok(Outcome::Canceled),
        };
        let canceled = {
            let mut items = self.inner.items.lock().unwrap();
            let last = self
                .inner
                .flags
                .lock()
                .unwrap()
                .remove(&id)
                .map(|f| f.load(Ordering::SeqCst));
            // A pause or cancel that arrived after the transfer stopped still counts.
            let outcome = match (outcome, last) {
                (Ok(Outcome::Done), _) => Ok(Outcome::Done),
                (_, Some(CANCEL)) => Ok(Outcome::Canceled),
                (Err(_), Some(PAUSE)) => Ok(Outcome::Paused),
                (o, _) => o,
            };
            let canceled = matches!(outcome, Ok(Outcome::Canceled));
            if let Some(it) = items.iter_mut().find(|i| i.id == id) {
                it.speed = 0;
                match outcome {
                    Ok(Outcome::Done) => {
                        it.status = Status::Done;
                        it.error = None;
                        if let Some(t) = it.total {
                            it.downloaded = t;
                        }
                    }
                    // Resumed again before the pause took effect.
                    Ok(Outcome::Paused) if last == Some(RUN) => it.status = Status::Queued,
                    Ok(Outcome::Paused) => it.status = Status::Paused,
                    Ok(Outcome::Canceled) => {
                        it.status = Status::Canceled;
                        it.downloaded = 0;
                    }
                    Err(e) => {
                        it.status = Status::Failed;
                        it.error = Some(e);
                    }
                }
            }
            canceled
        };
        if canceled {
            if let Some((_, path)) = &target {
                let _ = std::fs::remove_file(part_path(path));
            }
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
        let (resp, resumed, range_total) = loop {
            attempt += 1;
            let mut rb = self.inner.client.get(url);
            if existing > 0 {
                rb = rb.header(reqwest::header::RANGE, format!("bytes={existing}-"));
            }
            let resp = match send_watching(rb, flag).await? {
                Ok(resp) => resp,
                Err(stopped) => return Ok(stopped),
            };
            let status = resp.status().as_u16();
            let range = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(content_range);
            if status == 416 && existing > 0 {
                if let Some((None, Some(t))) = range {
                    if t == existing {
                        // The partial file already holds all of it (paused at the very end).
                        tokio::fs::rename(&part, path)
                            .await
                            .map_err(|e| e.to_string())?;
                        self.update(id, |it| {
                            it.total = Some(t);
                            it.downloaded = t;
                        });
                        return Ok(Outcome::Done);
                    }
                }
                if attempt < 2 {
                    // Our partial file doesn't fit the remote file any more; start over.
                    let _ = tokio::fs::remove_file(&part).await;
                    existing = 0;
                    continue;
                }
            }
            if status == 206 && existing > 0 {
                if let Some((Some(start), total)) = range {
                    if start == existing {
                        break (resp, true, total);
                    }
                }
                // Not the range we asked for: appending it would corrupt the file.
                if attempt < 2 {
                    existing = 0;
                    continue;
                }
            }
            if status == 200 {
                break (resp, false, None);
            }
            return Err(format!("The server answered HTTP {status}"));
        };

        let total = if resumed {
            range_total.or_else(|| resp.content_length().map(|l| l + existing))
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
    fn names_windows_cannot_create_get_a_prefix() {
        assert_eq!(sanitize("CON"), "_CON");
        assert_eq!(sanitize("nul.final"), "_nul.final");
        assert_eq!(sanitize("COM1"), "_COM1");
        assert_eq!(sanitize("Console"), "Console");
        assert_eq!(sanitize("COM0"), "COM0");
        assert_eq!(sanitize("A: B? C*"), "A_ B_ C_");
    }

    #[test]
    fn long_titles_fit_a_linux_file_name() {
        let s = sanitize(&"日本語".repeat(100));
        assert!(s.len() <= 200, "{} bytes", s.len());
        assert!(s.chars().all(|c| "日本語".contains(c)));
        assert_eq!(sanitize(&"a".repeat(300)).len(), 120);
    }

    #[test]
    fn content_range_parsing() {
        assert_eq!(
            content_range("bytes 100-199/1000"),
            Some((Some(100), Some(1000)))
        );
        assert_eq!(content_range("bytes 5-9/*"), Some((Some(5), None)));
        assert_eq!(content_range("bytes */1000"), Some((None, Some(1000))));
        assert_eq!(content_range("garbage"), None);
        assert_eq!(content_range("bytes x-9/10"), None);
    }

    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    const N: usize = 50_000;

    fn byte(i: usize) -> u8 {
        (i % 251) as u8
    }

    /// A one-trick HTTP server: `reply` gets the requested range start and returns the raw response.
    /// With `reply == None` it accepts and then never answers.
    async fn serve(reply: Option<fn(Option<usize>) -> Vec<u8>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = listener.accept().await.unwrap();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_lowercase();
                    let start = req.lines().find_map(|l| {
                        l.strip_prefix("range: bytes=")?
                            .trim_end_matches('-')
                            .parse::<usize>()
                            .ok()
                    });
                    match reply {
                        Some(f) => {
                            let _ = s.write_all(&f(start)).await;
                        }
                        None => tokio::time::sleep(Duration::from_secs(60)).await,
                    }
                });
            }
        });
        format!("http://{addr}/movie.mkv")
    }

    fn whole(status: &str, extra: &str) -> Vec<u8> {
        let mut r =
            format!("HTTP/1.1 {status}\r\n{extra}Content-Length: {N}\r\nConnection: close\r\n\r\n")
                .into_bytes();
        r.extend((0..N).map(byte));
        r
    }

    fn manager_with(dir: &Path, items: Vec<Item>) -> Manager {
        let persist = dir.join("downloads.json");
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(&persist, serde_json::to_string(&items).unwrap()).unwrap();
        Manager::new(
            Handle::current(),
            dir.to_path_buf(),
            Some(persist),
            2,
            Arc::new(|_| {}),
        )
    }

    fn paused_item(url: String, path: &Path) -> Item {
        Item {
            id: "x".into(),
            url,
            title: "Movie".into(),
            filename: "movie.mkv".into(),
            path: path.to_string_lossy().into_owned(),
            total: Some(N as u64),
            downloaded: 0,
            status: Status::Paused,
            error: None,
            speed: 0,
            added_at: 0,
            meta: serde_json::Value::Null,
        }
    }

    async fn wait_for(m: &Manager, id: &str, want: Status) -> Item {
        for _ in 0..200 {
            if let Some(it) = m.find(id) {
                if it.status == want {
                    return it;
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("never reached {want:?}: {:?}", m.list());
    }

    fn temp() -> PathBuf {
        std::env::temp_dir().join(format!("aperture-dlu-{}", uuid::Uuid::new_v4()))
    }

    #[tokio::test]
    async fn wrong_range_is_not_appended() {
        // Answers every Range with 206 but always from byte 0.
        let url = serve(Some(|start| match start {
            Some(_) => whole(
                "206 Partial Content",
                &format!("Content-Range: bytes 0-{}/{N}\r\n", N - 1),
            ),
            None => whole("200 OK", ""),
        }))
        .await;
        let dir = temp();
        let path = dir.join("movie.mkv");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(part_path(&path.to_string_lossy()), vec![7u8; 1000]).unwrap();
        let m = manager_with(&dir, vec![paused_item(url, &path)]);
        m.resume("x");
        wait_for(&m, "x", Status::Done).await;
        let data = std::fs::read(&path).unwrap();
        assert_eq!(data.len(), N);
        assert!(data.iter().enumerate().all(|(i, b)| *b == byte(i)));
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn complete_part_finishes_on_416() {
        let url = serve(Some(|start| match start {
            Some(_) => format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{N}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .into_bytes(),
            None => b"HTTP/1.1 500 Nope\r\nContent-Length: 0\r\n\r\n".to_vec(),
        }))
        .await;
        let dir = temp();
        let path = dir.join("movie.mkv");
        std::fs::create_dir_all(&dir).unwrap();
        let full: Vec<u8> = (0..N).map(byte).collect();
        std::fs::write(part_path(&path.to_string_lossy()), &full).unwrap();
        let m = manager_with(&dir, vec![paused_item(url, &path)]);
        m.resume("x");
        let done = wait_for(&m, "x", Status::Done).await;
        assert_eq!(done.downloaded, N as u64);
        assert_eq!(std::fs::read(&path).unwrap(), full);
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn pause_and_cancel_work_while_the_server_is_silent() {
        let url = serve(None).await;
        let dir = temp();
        let m = manager_with(&dir, vec![]);
        let a = m
            .add(AddRequest {
                url: url.clone(),
                title: "A".into(),
                meta: serde_json::Value::Null,
            })
            .unwrap();
        wait_for(&m, &a.id, Status::Downloading).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        m.pause(&a.id);
        wait_for(&m, &a.id, Status::Paused).await;

        m.resume(&a.id);
        wait_for(&m, &a.id, Status::Downloading).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        m.cancel(&a.id);
        let it = wait_for(&m, &a.id, Status::Canceled).await;
        assert!(!part_path(&it.path).exists());
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn removing_a_running_download_leaves_no_part_file() {
        let url = serve(None).await;
        let dir = temp();
        let m = manager_with(&dir, vec![]);
        let a = m
            .add(AddRequest {
                url,
                title: "A".into(),
                meta: serde_json::Value::Null,
            })
            .unwrap();
        wait_for(&m, &a.id, Status::Downloading).await;
        m.remove(&a.id, true);
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(m.inner.flags.lock().unwrap().is_empty(), "task finished");
        assert!(!part_path(&a.path).exists());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn extension_detection() {
        assert_eq!(extension_of("https://x.test/a/b.mkv?token=1"), "mkv");
        assert_eq!(extension_of("https://x.test/stream"), "mp4");
        assert_eq!(extension_of("https://x.test/a.exe"), "mp4");
    }
}
