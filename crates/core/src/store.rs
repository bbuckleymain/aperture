//! App state is one JSON document owned by the UI. Rust only guarantees it
//! is written atomically so a crash never leaves half a file.

use std::path::Path;

pub fn read_text(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

pub fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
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
}
