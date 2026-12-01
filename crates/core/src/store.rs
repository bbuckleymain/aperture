//! App state is one JSON document owned by the UI. Rust only guarantees it
//! is written atomically so a crash never leaves half a file.

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

pub fn read_text(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

pub fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // A unique temp name per write: two writers sharing one temp file can
    // interleave and rename a corrupt mix into place.
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy())
        .unwrap_or_default();
    let tmp = path.with_file_name(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let res = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        // Data must be on disk before the rename, or a crash can leave an empty file.
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let dir = std::env::temp_dir().join(format!("aperture-store-{}", uuid::Uuid::new_v4()));
        let p = dir.join("state.json");
        assert!(read_text(&p).is_none());
        write_atomic(&p, "{\"a\":1}").unwrap();
        assert_eq!(read_text(&p).unwrap(), "{\"a\":1}");
        write_atomic(&p, "{\"a\":2}").unwrap();
        assert_eq!(read_text(&p).unwrap(), "{\"a\":2}");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn concurrent_writers_never_corrupt() {
        let dir = std::env::temp_dir().join(format!("aperture-store-{}", uuid::Uuid::new_v4()));
        let p = dir.join("state.json");
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let p = p.clone();
                std::thread::spawn(move || {
                    let text = format!("{{\"w\":\"{}\"}}", "x".repeat(1000 * (i + 1)));
                    for _ in 0..20 {
                        write_atomic(&p, &text).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let v: serde_json::Value = serde_json::from_str(&read_text(&p).unwrap()).unwrap();
        assert!(v["w"].as_str().unwrap().chars().all(|c| c == 'x'));
        // No temp files left behind.
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).ok();
    }
}
