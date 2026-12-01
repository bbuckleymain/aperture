//! Pretend to be an older install and run the updater's real check, download and signature
//! verification against the live GitHub releases. Installs nothing.
//!   cargo run -p aperture-core --example update-dry-run -- [current-version] [current-android-build]
use aperture_core::update::{self, Target};

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let version = args.next().unwrap_or_else(|| "0.1.4".into());
    let build: u64 = args.next().and_then(|b| b.parse().ok()).unwrap_or(21);
    let current = update::parse_version(&version).expect("version like 0.1.4");
    let dir = std::env::temp_dir().join(format!("aperture-dry-run-{}", std::process::id()));
    for target in [
        Target::Windows,
        Target::LinuxRpm,
        Target::LinuxBinary,
        Target::Android,
    ] {
        print!("{target:?}: ");
        match update::check(target, current, build).await {
            Ok(Some(info)) => {
                print!("{} ({}) ... ", info.version, info.name);
                match update::download_verified(&info, &dir, |_, _| {}).await {
                    Ok(path) => println!(
                        "downloaded, signature verified ({} bytes)",
                        std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
                    ),
                    Err(e) => println!("REFUSED: {e}"),
                }
            }
            Ok(None) => println!("no update offered"),
            Err(e) => println!("check failed: {e}"),
        }
    }
}
