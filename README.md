# Aperture

A native client for **Stremio-compatible addons** on Linux, Windows and Android, in the spirit of Nuvio. It speaks the open addon protocol, so any Stremio addon works. It is not a rebrand of the Stremio shell and is not affiliated with Stremio, Nuvio or Valve.

| Feature | What it does |
| --- | --- |
| **Organise content** | Library, your own **shelves** (drag a poster onto a shelf in the sidebar), pin shelves to Home, reorder or hide any Home row, watched marks, Continue watching. |
| **Download manager** | Queue with a concurrency limit, pause and resume (HTTP Range), retry, resume after a restart, play offline, open the folder. Rust, byte-for-byte tested. |
| **Simkl sync** | PIN login, pulls watched history and your plan-to-watch list, pushes what you watch, scrobbles live. Syncs **when a title finishes, when you leave it, when you close the app** and at startup. |
| **Themes & appearance** | Six themes plus system and custom, accent hue, density, poster size, corner radius, UI scale, font, reduced motion, subtitle size. Every theme passes WCAG AA (tested). |
| **Watch together** | Rooms with a code. Play, pause, seek and speed stay in step, with chat. Host from inside the app with one click (LAN or Tailscale) or run the standalone `aperture-relay`. Works with mpv and with the built-in player. |

**Press Play and it picks for you.** Choose a quality (Best, 4K, 1080p, 720p, 480p) and Aperture picks the best stream your addons offer at or below it: cached first, then streams carrying embedded subtitles (`MSubs`, `Multi Subs`, `VOSTFR`…; burned-in ones never count), then your audio language, with absurdly large remuxes pushed down. For a series it **reuses the last episode's source** (same release group, then same provider and quality). mpv starts on your audio and subtitle language, and a track you pick by hand is remembered for that series. "Choose stream" still shows the full list, with the best match marked. All of it is in Settings → Playback.

**Playback is mpv-first.** Debrid addons such as AIOStreams serve 2160p HEVC, Dolby Vision and Atmos in MKV, which WebKitGTK can't decode. Aperture starts mpv, then follows it over mpv's JSON IPC (position, pause, audio and subtitle tracks), so resume, Simkl, rooms and the Now Playing dock all work even though the picture is in mpv's window. A built-in HTML5 player handles web-safe streams and is the fallback.

## Install on Fedora

```bash
# 1. System packages (needs sudo; Aperture itself never does this for you)
./scripts/fedora-deps.sh            # prints the dnf commands; add --run to execute them

# 2. Toolchain
curl https://sh.rustup.rs -sSf | sh # Rust
curl -fsSL https://bun.sh/install | bash

# 3. Build and install to ~/.local
./scripts/install-local.sh
```

**No sudo?** Run `./scripts/rootless-sysroot.sh` instead of step 1. It downloads the RPMs (including mpv) without privileges and unpacks them under `~/.local/share/aperture/sysroot`; `install-local.sh` then builds against that and installs a small launcher. This is how the author's machine was set up. It carries one hack worth knowing about: WebKitGTK has `/usr/libexec/webkit2gtk-4.1` compiled in, so the script rewrites that string in its private copy of the library to a per-user symlink.

That builds the UI, compiles the Tauri shell in release mode, and installs `aperture`, `aperture-relay`, a desktop entry and the icon. Launch **Aperture** from the app grid, or run `aperture`.

mpv comes from RPM Fusion on Fedora: `sudo dnf install mpv` (enable RPM Fusion first if you haven't).

**mpv inside the window.** With libmpv installed (`sudo dnf install mpv-libs`), mpv draws inside Aperture under its own controls instead of opening a separate window, the way Stremio's desktop shell does it (libmpv render API on a GL surface under the transparent web view). Toggle it in **Settings → Playback**. Without libmpv, mpv keeps its own window. No-sudo setups can drop `libmpv.so.2` into `~/.local/share/aperture/libmpv/`.

If the window is blank on some Nvidia or Wayland setups: `WEBKIT_DISABLE_DMABUF_RENDERER=1 aperture`.

## Install on Windows

Download `Aperture_<version>_x64-setup.exe` from the [latest release](https://github.com/bbuckleymain/aperture/releases/latest) and run it. It installs for your user only (no admin prompt) and bundles **mpv**, so streams that the built-in player can't decode (HEVC, Dolby Vision, Atmos, MKV) play out of the box. Windows 10 or 11, 64-bit. The installer isn't code-signed, so SmartScreen may say "Windows protected your PC": choose **More info → Run anyway**.

Windows plays video in mpv's own window (controlled from Aperture's Now Playing bar); playing inside the Aperture window is Linux and Android only for now. To use your own mpv instead of the bundled one, set `APERTURE_MPV` to its `mpv.exe`. The bundled player is [shinchiro's build](https://github.com/shinchiro/mpv-winbuild-cmake) (GPL); its source is available there.

The Windows build is made and tested by `.github/workflows/windows.yml` on a real Windows machine: tests, installer, install, launch and a screenshot. `gh workflow run windows.yml -f tag=vX.Y.Z` attaches the installer to a release.

If playback freezes now and then, `mpv.log` in Aperture's data folder (`%APPDATA%\dev.twocan.aperture` on Windows, `~/.local/share/dev.twocan.aperture` on Linux) records stalls and reconnects.

## Updates

Aperture checks GitHub for a newer release when it starts and every few hours (Settings → About: switch it off or press **Check for updates**). It never installs anything without asking: a prompt shows what's new, and **Install update** downloads it, checks its signature, installs it and restarts. **Later** and **Skip this version** are there too. Windows and the Linux binary under `~/.local` update themselves; an RPM install updates through `pkexec dnf` (Linux asks for your password); on Android the system installer asks you to confirm.

Every installer is signed with the maintainer's Ed25519 key, and the app refuses anything that doesn't verify against the public key built into it (`PUBLIC_KEY_HEX` in `crates/core/src/update.rs`). The signature covers the release tag, the file name and the file's SHA-256, so a file can't be swapped for another or for an older build. The only network call is to the GitHub API and this repository's release downloads. Releases are signed by `scripts/sign-release.sh <tag>` (the private key stays on the maintainer's machine); `cargo run -p aperture-core --example verify-update` checks a file the way the app would.

## Android

Grab the latest `Aperture-…-android.N.apk` from [Releases](https://github.com/bbuckleymain/aperture/releases), open it on your phone and allow the install. Each build installs over the last one. Streams the built-in player can't decode (HEVC, Atmos, most MKV) open in a player app such as mpv-android, VLC or MX Player, and Aperture picks up where you stopped for resume and Simkl.

To build one yourself you need the Android SDK and NDK, a JDK and the `aarch64-linux-android` and `x86_64-linux-android` Rust targets. Then run `scripts/release-android.sh` (the output goes in `dist/android/`), or add `--publish` to push the branch and attach the APK to a new GitHub release.

## Account and sync

Optional. Run your own tiny sync server on Cloudflare (free, nothing of yours needs to stay on) and Aperture keeps progress, library and addons in step across devices, end-to-end encrypted. Setup is in [`server/README.md`](server/README.md); then **Settings → Account**.

## First run

1. **Settings → Addons**, paste your addon URLs (`https://…/manifest.json` or `stremio://…`).
2. Home fills with their catalogs. Open a title, press **Play**, pick a stream.
3. **Settings → Simkl** for sync (you need a free client ID from simkl.com/settings/developer).

Order matters for addons: Aperture asks them top to bottom for details. Move them with the arrows.

## Develop

```bash
bun install
bun run build                       # UI -> ui/dist
APERTURE_DEV_ADDONS=./my-addons.txt bun run serve   # browser preview on :5173, one manifest URL per line
bun run test                        # 53 UI tests + 16 Rust tests
cargo run -p aperture-core --bin aperture-relay     # standalone Watch Together relay
```

The browser preview talks to real addons through a small proxy in `ui/dev.ts` (the Rust `http_fetch` command does this in the app). In the browser, downloads and mpv are simulated (`?mpv` enables a pretend mpv, `?mpv&dock` opens a pretend session) and hosting a room needs the desktop app. `?seed=demo` fills a fresh profile from live catalogs.

### Layout

```
crates/core/    GUI-free Rust: downloads, mpv remote, Watch Together relay, HTTP proxy, state file
src-tauri/      Thin Tauri 2 shell that exposes the core as commands and events
ui/src/         Preact UI: pages/, session.js (engines), tracker.js (progress, Simkl, rooms), bridge.js
ui/styles/      Tokens, base, components, pages, player (see DESIGN.md)
scripts/        fedora-deps.sh, install-local.sh, make-logo.py, shot.sh
```

## Watch together, in practice

- Same network: the invite works as is. Fedora's firewall blocks incoming connections: `sudo firewall-cmd --add-port=8787/tcp` (add `--permanent` to keep it).
- Over the internet: use Tailscale (swap its IP into the invite), forward the port, or run `aperture-relay` on a server behind a TLS proxy for `wss://`.
- Clocks are never compared between machines: every state carries its age by the relay's own clock.
- Each person picks their own stream, so the file just has to be the same length. Hosts can share their stream URL with "Follow".

## What was verified, and what wasn't

Verified here: Rust core (downloads including pause/resume against a Range server, mpv IPC against a fake mpv socket, the relay), the UI (unit tests, WCAG contrast for every theme, headless-browser inspection), your three addons end to end (catalogs, metadata, similar titles, 9 real streams parsed), and Watch Together between a scripted viewer and the app.

**The Tauri shell** compiles (zero warnings) and launches on KDE Wayland; the window comes up with WebKit's processes running. **Not verified:** playing a real stream in real mpv through the shell, live Simkl calls (no client ID), and torrents (out of scope). Tauri prints a notice that its GStreamer plugin for `asset://` media isn't fetched, which only affects playing downloaded files in the *built-in* player; mpv plays them from disk regardless.
