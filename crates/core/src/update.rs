//! Self-update from GitHub releases.
//!
//! Installing something downloaded from the internet is only as safe as the check on it, so every
//! installer is **signed** by the maintainer's key (Ed25519, see `scripts/sign-release.sh`) and
//! the app refuses anything that doesn't verify against the public key compiled in below. The
//! signature covers the release tag, the file name and the file's SHA-256, so a file can't be
//! swapped for another one, or for an older signed build, without the check failing.

use futures_util::StreamExt;
use ring::{digest, signature};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

/// The maintainer's public key (hex). The private half never leaves the maintainer's machine.
pub const PUBLIC_KEY_HEX: &str = "a888259342ec4976208459e7ba151c46325831fa74e74d2ee950aefa9fe509e1";

const API: &str = "https://api.github.com/repos/bbuckleymain/aperture/releases?per_page=30";
/// Downloads are only ever taken from this repository's releases.
const DOWNLOAD_PREFIX: &str = "https://github.com/bbuckleymain/aperture/releases/download/";

/// What kind of install is being updated, which decides the file to fetch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    Windows,
    LinuxRpm,
    LinuxBinary,
    Android,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Asset {
    pub name: String,
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Release {
    pub tag_name: String,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub html_url: String,
    #[serde(default)]
    pub assets: Vec<Asset>,
}

/// An update that is available and has a signature to check it against.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// "0.1.5", or "0.1.5 (build 22)" on Android.
    pub version: String,
    pub tag: String,
    pub notes: String,
    pub name: String,
    pub url: String,
    pub sig_url: String,
    pub size: u64,
    /// The release page, for when installing by hand is the only way.
    pub page: String,
}

/// "v0.1.5" or "0.1.5" -> (0, 1, 5). Anything with a suffix is not a plain version.
pub fn parse_version(s: &str) -> Option<(u64, u64, u64)> {
    let mut it = s.strip_prefix('v').unwrap_or(s).split('.');
    let v = (
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
        it.next()?.parse().ok()?,
    );
    it.next().is_none().then_some(v)
}

/// "v0.1.5-android.22" -> ((0, 1, 5), 22)
pub fn parse_android_tag(tag: &str) -> Option<((u64, u64, u64), u64)> {
    let (ver, build) = tag.split_once("-android.")?;
    Some((parse_version(ver)?, build.parse().ok()?))
}

/// Is `name` the installer file for this kind of install?
pub fn is_for(target: Target, name: &str) -> bool {
    match target {
        Target::Windows => name.starts_with("Aperture_") && name.ends_with("_x64-setup.exe"),
        Target::LinuxRpm => name.starts_with("Aperture-") && name.ends_with(".x86_64.rpm"),
        Target::LinuxBinary => name == "aperture-linux-x86_64",
        Target::Android => name.starts_with("Aperture-") && name.ends_with(".apk"),
    }
}

struct Candidate<'a> {
    version: (u64, u64, u64),
    build: u64,
    release: &'a Release,
    asset: &'a Asset,
    sig: &'a Asset,
}

/// The newest release newer than what's running, that carries this platform's file and its
/// signature. `current` is the app version on desktop; on Android it is the build number
/// (`versionCode`), because builds of one version are numbered.
pub fn pick(
    releases: &[Release],
    target: Target,
    current_version: (u64, u64, u64),
    current_build: u64,
) -> Option<UpdateInfo> {
    let android = target == Target::Android;
    let mut best: Option<Candidate> = None;
    for r in releases.iter().filter(|r| !r.draft) {
        let (ver, build) = if android {
            if !r.prerelease {
                continue;
            }
            let Some((v, n)) = parse_android_tag(&r.tag_name) else {
                continue;
            };
            if n <= current_build {
                continue;
            }
            (v, n)
        } else {
            if r.prerelease {
                continue;
            }
            let Some(v) = parse_version(&r.tag_name) else {
                continue;
            };
            if v <= current_version {
                continue;
            }
            (v, 0)
        };
        let Some(asset) = r.assets.iter().find(|a| is_for(target, &a.name)) else {
            continue;
        };
        let sig_name = format!("{}.sig", asset.name);
        let Some(sig) = r.assets.iter().find(|a| a.name == sig_name) else {
            continue; // not signed (yet): not offered
        };
        let key = (ver, build);
        if best.as_ref().is_none_or(|b| key > (b.version, b.build)) {
            best = Some(Candidate {
                version: ver,
                build,
                release: r,
                asset,
                sig,
            });
        }
    }
    let Candidate {
        version: ver,
        build,
        release: r,
        asset,
        sig,
    } = best?;
    let version = if android {
        format!("{}.{}.{} (build {build})", ver.0, ver.1, ver.2)
    } else {
        format!("{}.{}.{}", ver.0, ver.1, ver.2)
    };
    Some(UpdateInfo {
        version,
        tag: r.tag_name.clone(),
        notes: r.body.clone().unwrap_or_default(),
        name: asset.name.clone(),
        url: asset.browser_download_url.clone(),
        sig_url: sig.browser_download_url.clone(),
        size: asset.size,
        page: r.html_url.clone(),
    })
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("aperture-updater/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(60 * 30))
        .connect_timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())
}

/// Ask GitHub whether a newer release exists for this install.
pub async fn check(
    target: Target,
    current_version: (u64, u64, u64),
    current_build: u64,
) -> Result<Option<UpdateInfo>, String> {
    let resp = client()?
        .get(API)
        .header("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| format!("couldn't reach GitHub ({e})"))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub answered {}", resp.status()));
    }
    let body = resp
        .bytes()
        .await
        .map_err(|e| format!("couldn't read GitHub's answer ({e})"))?;
    let releases: Vec<Release> =
        serde_json::from_slice(&body).map_err(|e| format!("unreadable release list ({e})"))?;
    Ok(pick(&releases, target, current_version, current_build))
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// What the signature covers. `scripts/sign-release.sh` builds the same text.
pub fn signed_message(tag: &str, name: &str, sha256_hex: &str) -> String {
    format!("aperture-update-v1\n{tag}\n{name}\n{sha256_hex}\n")
}

/// Does `sig_hex` sign this file (by its tag, name and SHA-256) under `public_key`?
pub fn verify(public_key: &[u8], tag: &str, name: &str, sha256_hex: &str, sig_hex: &str) -> bool {
    let Some(sig) = from_hex(sig_hex) else {
        return false;
    };
    signature::UnparsedPublicKey::new(&signature::ED25519, public_key)
        .verify(signed_message(tag, name, sha256_hex).as_bytes(), &sig)
        .is_ok()
}

/// Put a verified program in place of the one that is running. The new file is staged next to
/// the old one and renamed over it: a rename is atomic, so there is never a half-written program,
/// and the running process keeps its old file until it exits. Nothing is left behind on failure.
#[cfg(unix)]
pub fn replace_executable(new: &Path, target: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let dir = target.parent().ok_or("no folder to install into")?;
    let staged = dir.join(format!(".aperture-update.{}", std::process::id()));
    let result = std::fs::copy(new, &staged)
        .map_err(|e| format!("couldn't stage the update ({e})"))
        .and_then(|_| {
            std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| e.to_string())
        })
        .and_then(|_| {
            std::fs::rename(&staged, target).map_err(|e| format!("couldn't replace Aperture ({e})"))
        });
    if result.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    result
}

/// A file name that can't point anywhere else.
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// Download the update into `dir`, check its signature, and return the verified file.
/// `progress(done, total)` is called as bytes arrive. A file that doesn't verify is deleted.
pub async fn download_verified(
    info: &UpdateInfo,
    dir: &Path,
    mut progress: impl FnMut(u64, u64) + Send,
) -> Result<PathBuf, String> {
    let key = from_hex(PUBLIC_KEY_HEX).ok_or("the built-in update key is malformed")?;
    download_with_key(info, dir, &key, DOWNLOAD_PREFIX, &mut progress).await
}

async fn download_with_key(
    info: &UpdateInfo,
    dir: &Path,
    key: &[u8],
    prefix: &str,
    progress: &mut (dyn FnMut(u64, u64) + Send),
) -> Result<PathBuf, String> {
    for u in [&info.url, &info.sig_url] {
        if !u.starts_with(prefix) {
            return Err("the update isn't hosted where Aperture expects".into());
        }
    }
    if !safe_name(&info.name) {
        return Err("the update has an unexpected file name".into());
    }
    let http = client()?;
    let sig_hex = http
        .get(&info.sig_url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("couldn't fetch the signature ({e})"))?
        .text()
        .await
        .map_err(|e| e.to_string())?;
    if sig_hex.len() > 1024 {
        return Err("the signature file is malformed".into());
    }

    std::fs::create_dir_all(dir)
        .map_err(|e| format!("couldn't prepare {} ({e})", dir.display()))?;
    let part = dir.join(format!("{}.part", info.name));
    let dest = dir.join(&info.name);
    let result = async {
        let resp = http
            .get(&info.url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("download failed ({e})"))?;
        let total = resp.content_length().unwrap_or(info.size);
        let mut file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut ctx = digest::Context::new(&digest::SHA256);
        let (mut done, mut stream) = (0u64, resp.bytes_stream());
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("download interrupted ({e})"))?;
            ctx.update(&chunk);
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            done += chunk.len() as u64;
            progress(done, total);
        }
        file.sync_all().map_err(|e| e.to_string())?;
        if total > 0 && done != total {
            return Err("the download was cut short".to_string());
        }
        let sha = to_hex(ctx.finish().as_ref());
        if !verify(key, &info.tag, &info.name, &sha, &sig_hex) {
            return Err("the download's signature doesn't match, so it was discarded".into());
        }
        std::fs::rename(&part, &dest).map_err(|e| e.to_string())?;
        Ok(dest.clone())
    }
    .await;
    if result.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn asset(name: &str) -> Asset {
        Asset {
            name: name.into(),
            browser_download_url: format!("{DOWNLOAD_PREFIX}x/{name}"),
            size: 100,
        }
    }

    fn rel(tag: &str, prerelease: bool, files: &[&str]) -> Release {
        Release {
            tag_name: tag.into(),
            prerelease,
            draft: false,
            body: Some(format!("notes for {tag}")),
            html_url: format!("https://github.com/bbuckleymain/aperture/releases/tag/{tag}"),
            assets: files.iter().map(|f| asset(f)).collect(),
        }
    }

    #[test]
    fn versions_parse_and_compare() {
        assert_eq!(parse_version("v0.1.5"), Some((0, 1, 5)));
        assert_eq!(parse_version("1.12.0"), Some((1, 12, 0)));
        assert_eq!(parse_version("v0.1.5-android.22"), None);
        assert_eq!(parse_version("v0.1"), None);
        assert_eq!(parse_version("v0.1.5.1"), None);
        assert!(parse_version("v0.1.10") > parse_version("v0.1.9")); // numbers, not text
        assert_eq!(
            parse_android_tag("v0.1.4-android.21"),
            Some(((0, 1, 4), 21))
        );
        assert_eq!(parse_android_tag("v0.1.4"), None);
    }

    #[test]
    fn desktop_picks_the_newest_signed_stable_release() {
        let rpm = "Aperture-0.1.6-1.x86_64.rpm";
        let releases = vec![
            rel(
                "v0.1.4",
                false,
                &[
                    "Aperture-0.1.4-1.x86_64.rpm",
                    "Aperture-0.1.4-1.x86_64.rpm.sig",
                ],
            ),
            rel("v0.1.6", false, &[rpm, "Aperture-0.1.6-1.x86_64.rpm.sig"]),
            // newest, but unsigned: never offered
            rel("v0.1.7", false, &["Aperture-0.1.7-1.x86_64.rpm"]),
            // a pre-release (the Android builds): not for desktop
            rel(
                "v0.1.8-android.30",
                true,
                &[
                    "Aperture-0.1.8-android.30.apk",
                    "Aperture-0.1.8-android.30.apk.sig",
                ],
            ),
        ];
        let u = pick(&releases, Target::LinuxRpm, (0, 1, 4), 0).unwrap();
        assert_eq!(
            (u.tag.as_str(), u.version.as_str(), u.name.as_str()),
            ("v0.1.6", "0.1.6", rpm)
        );
        assert!(u.sig_url.ends_with(".rpm.sig"));
        assert_eq!(u.notes, "notes for v0.1.6");
        // Already current, or ahead: nothing.
        assert!(pick(&releases, Target::LinuxRpm, (0, 1, 6), 0).is_none());
        assert!(pick(&releases, Target::LinuxRpm, (0, 2, 0), 0).is_none());
        // A file for another platform isn't offered.
        assert!(pick(&releases, Target::Windows, (0, 1, 4), 0).is_none());
    }

    #[test]
    fn each_platform_gets_its_own_file() {
        let files = [
            "Aperture-0.2.0-1.x86_64.rpm",
            "Aperture-0.2.0-1.x86_64.rpm.sig",
            "Aperture_0.2.0_x64-setup.exe",
            "Aperture_0.2.0_x64-setup.exe.sig",
            "aperture-linux-x86_64",
            "aperture-linux-x86_64.sig",
        ];
        let releases = vec![rel("v0.2.0", false, &files)];
        let name = |t| pick(&releases, t, (0, 1, 0), 0).unwrap().name;
        assert_eq!(name(Target::Windows), "Aperture_0.2.0_x64-setup.exe");
        assert_eq!(name(Target::LinuxRpm), "Aperture-0.2.0-1.x86_64.rpm");
        assert_eq!(name(Target::LinuxBinary), "aperture-linux-x86_64");
    }

    #[test]
    fn android_follows_build_numbers() {
        let releases = vec![
            rel(
                "v0.1.3-android.17",
                true,
                &[
                    "Aperture-0.1.3-android.17.apk",
                    "Aperture-0.1.3-android.17.apk.sig",
                ],
            ),
            rel(
                "v0.1.4-android.21",
                true,
                &[
                    "Aperture-0.1.4-android.21.apk",
                    "Aperture-0.1.4-android.21.apk.sig",
                ],
            ),
            rel(
                "v0.1.4",
                false,
                &[
                    "Aperture-0.1.4-1.x86_64.rpm",
                    "Aperture-0.1.4-1.x86_64.rpm.sig",
                ],
            ),
        ];
        let u = pick(&releases, Target::Android, (0, 1, 4), 17).unwrap();
        assert_eq!(u.tag, "v0.1.4-android.21");
        assert_eq!(u.version, "0.1.4 (build 21)");
        assert!(pick(&releases, Target::Android, (0, 1, 4), 21).is_none());
        assert!(pick(&releases, Target::Android, (0, 1, 4), 99).is_none());
    }

    fn keypair() -> (Ed25519KeyPair, Vec<u8>) {
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let public = kp.public_key().as_ref().to_vec();
        (kp, public)
    }

    fn sign(kp: &Ed25519KeyPair, tag: &str, name: &str, sha: &str) -> String {
        to_hex(kp.sign(signed_message(tag, name, sha).as_bytes()).as_ref())
    }

    #[test]
    fn signatures_bind_tag_name_and_content() {
        let (kp, public) = keypair();
        let sha = to_hex(digest::digest(&digest::SHA256, b"the installer").as_ref());
        let sig = sign(&kp, "v0.1.5", "Aperture_0.1.5_x64-setup.exe", &sha);
        assert!(verify(
            &public,
            "v0.1.5",
            "Aperture_0.1.5_x64-setup.exe",
            &sha,
            &sig
        ));
        // A different file, another release's file, or a renamed one all fail.
        let other = to_hex(digest::digest(&digest::SHA256, b"something else").as_ref());
        assert!(!verify(
            &public,
            "v0.1.5",
            "Aperture_0.1.5_x64-setup.exe",
            &other,
            &sig
        ));
        assert!(!verify(
            &public,
            "v0.1.4",
            "Aperture_0.1.5_x64-setup.exe",
            &sha,
            &sig
        ));
        assert!(!verify(
            &public,
            "v0.1.5",
            "Aperture-0.1.5-1.x86_64.rpm",
            &sha,
            &sig
        ));
        // Someone else's key, a corrupt or empty signature.
        let (_, stranger) = keypair();
        assert!(!verify(
            &stranger,
            "v0.1.5",
            "Aperture_0.1.5_x64-setup.exe",
            &sha,
            &sig
        ));
        assert!(!verify(
            &public,
            "v0.1.5",
            "Aperture_0.1.5_x64-setup.exe",
            &sha,
            "zz"
        ));
        assert!(!verify(
            &public,
            "v0.1.5",
            "Aperture_0.1.5_x64-setup.exe",
            &sha,
            ""
        ));
        assert!(!verify(
            &public,
            "v0.1.5",
            "Aperture_0.1.5_x64-setup.exe",
            &sha,
            &sig[..sig.len() - 2]
        ));
    }

    #[test]
    fn the_compiled_in_key_is_a_valid_ed25519_public_key() {
        let key = from_hex(PUBLIC_KEY_HEX).unwrap();
        assert_eq!(key.len(), 32);
    }

    #[cfg(unix)]
    #[test]
    fn replacing_the_program_is_atomic_and_leaves_nothing_behind() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("replace");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("aperture");
        let new = dir.join("downloaded");
        std::fs::write(&target, b"old version").unwrap();
        std::fs::write(&new, b"new version").unwrap();
        // The old program is "running": keep it open, as a running binary is.
        let running = std::fs::File::open(&target).unwrap();

        replace_executable(&new, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new version");
        assert_eq!(
            std::fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o755
        );
        let mut still_old = String::new();
        std::io::Read::read_to_string(&mut &running, &mut still_old).unwrap();
        assert_eq!(
            still_old, "old version",
            "the running process keeps its own file"
        );
        let strays: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".aperture-update"))
            .collect();
        assert!(strays.is_empty(), "staging file left behind: {strays:?}");

        // A missing download fails cleanly and leaves the installed program as it was.
        assert!(replace_executable(&dir.join("nope"), &target).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"new version");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_names_cannot_escape_the_download_folder() {
        assert!(safe_name("Aperture_0.1.5_x64-setup.exe"));
        assert!(safe_name("aperture-linux-x86_64"));
        assert!(!safe_name("../evil"));
        assert!(!safe_name("a/b"));
        assert!(!safe_name(".hidden"));
        assert!(!safe_name(""));
        assert!(!safe_name("a b"));
    }

    /// A one-file web server: `/file` is `body`, `/file.sig` is `sig`.
    async fn serve(body: Vec<u8>, sig: String) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    return;
                };
                let (body, sig) = (body.clone(), sig.clone());
                tokio::spawn(async move {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = [0u8; 2048];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let payload = if req.starts_with("GET /file.sig") {
                        sig.into_bytes()
                    } else {
                        body
                    };
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(&payload).await;
                });
            }
        });
        format!("http://{addr}/")
    }

    fn info_for(base: &str, name: &str, size: u64) -> UpdateInfo {
        UpdateInfo {
            version: "0.1.5".into(),
            tag: "v0.1.5".into(),
            notes: String::new(),
            name: name.into(),
            url: format!("{base}file"),
            sig_url: format!("{base}file.sig"),
            size,
            page: String::new(),
        }
    }

    fn scratch(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("aperture-update-{tag}-{}", std::process::id()))
    }

    #[tokio::test]
    async fn a_genuine_download_verifies_and_is_kept() {
        let (kp, public) = keypair();
        let body = b"pretend installer, a few kilobytes".repeat(300);
        let sha = to_hex(digest::digest(&digest::SHA256, &body).as_ref());
        let sig = sign(&kp, "v0.1.5", "installer.bin", &sha);
        let base = serve(body.clone(), sig).await;
        let dir = scratch("ok");
        let mut seen = 0u64;
        let path = download_with_key(
            &info_for(&base, "installer.bin", body.len() as u64),
            &dir,
            &public,
            &base,
            &mut |d, _| seen = d,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), body);
        assert_eq!(seen, body.len() as u64, "progress reached the end");
        assert!(!dir.join("installer.bin.part").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_tampered_download_is_rejected_and_deleted() {
        let (kp, public) = keypair();
        let genuine = b"the real installer".repeat(100);
        let sha = to_hex(digest::digest(&digest::SHA256, &genuine).as_ref());
        let sig = sign(&kp, "v0.1.5", "installer.bin", &sha);
        // The server hands out a different file than the one that was signed.
        let mut evil = genuine.clone();
        evil[10] ^= 0xff;
        let base = serve(evil.clone(), sig).await;
        let dir = scratch("evil");
        let err = download_with_key(
            &info_for(&base, "installer.bin", evil.len() as u64),
            &dir,
            &public,
            &base,
            &mut |_, _| {},
        )
        .await
        .unwrap_err();
        assert!(err.contains("signature"), "{err}");
        assert!(
            !dir.join("installer.bin").exists(),
            "nothing is left to run"
        );
        assert!(!dir.join("installer.bin.part").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_file_signed_for_another_release_is_rejected() {
        // A real, validly signed file, but for a different tag: replaying an old build.
        let (kp, public) = keypair();
        let body = b"old signed installer".repeat(50);
        let sha = to_hex(digest::digest(&digest::SHA256, &body).as_ref());
        let sig = sign(&kp, "v0.1.2", "installer.bin", &sha);
        let base = serve(body.clone(), sig).await;
        let dir = scratch("replay");
        let err = download_with_key(
            &info_for(&base, "installer.bin", body.len() as u64),
            &dir,
            &public,
            &base,
            &mut |_, _| {},
        )
        .await
        .unwrap_err();
        assert!(err.contains("signature"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn downloads_only_from_this_repository() {
        let mut info = UpdateInfo {
            version: "0.1.5".into(),
            tag: "v0.1.5".into(),
            notes: String::new(),
            name: "x.bin".into(),
            url: "https://evil.example/x.bin".into(),
            sig_url: format!("{DOWNLOAD_PREFIX}v0.1.5/x.bin.sig"),
            size: 1,
            page: String::new(),
        };
        let dir = std::env::temp_dir().join("aperture-update-test-unused");
        let err = download_verified(&info, &dir, |_, _| {}).await.unwrap_err();
        assert!(err.contains("isn't hosted"));
        info.url = format!("{DOWNLOAD_PREFIX}v0.1.5/x.bin");
        info.name = "../x".into();
        let err = download_verified(&info, &dir, |_, _| {}).await.unwrap_err();
        assert!(err.contains("file name"));
        assert!(!dir.exists(), "nothing is created before the checks pass");
    }
}
