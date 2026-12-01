# Aperture

Native Linux desktop client for Stremio-compatible addons. Tauri 2 shell, Rust core, Preact UI.

## Tech stack
- Rust 2021, tokio, reqwest (rustls), tokio-tungstenite. Workspace root builds `crates/core` only; `src-tauri` is a separate crate (needs WebKitGTK dev packages).
- UI: Preact + htm (no JSX, no build-time transforms), bundled by Bun. No CSS framework, no Tailwind, no UI library. Do not add one.
- Tests: `bun test ui/test`, `cargo test -p aperture-core`.

## Commands
- mpv events carry a session id; ignore any that aren't the current session (`ui/test/session.test.ts` guards this).
- `bun run build` UI to `ui/dist` · `bun run test` everything · `bun run serve` browser preview on :5173
- `cargo clippy -p aperture-core --all-targets` must stay warning-free · `cargo fmt --all`
- Screenshots: `scripts/shot.sh "<url>" out.png` (uses Helium/Chromium headless). Dev URLs: `?seed=demo`, `?mpv`, `?mpv&dock`, `?play=<media url>`.

## Where things live
- `ui/src/pick.js` is the stream picker and track chooser (pure, fully tested; scoring lives there and nowhere else). `session.js` also remembers each series' source and track choices (`sources` in the persisted state).
- `ui/src/session.js` starts playback and picks the engine (mpv vs built-in). `tracker.js` owns progress, Simkl scrobbling and syncing, and Watch Together for either engine. Do not duplicate that logic in a view.
- `ui/src/bridge.js` is the only file that knows about Tauri. It has browser fallbacks and a mock mpv.
- `ui/src/store.js`: persisted `app` state (mutate with `mutate`) and ephemeral `live` state.
- `crates/core/src/mpv.rs` mpv IPC · `downloads.rs` · `relay.rs` (protocol is documented at the top of the file).

## Updates (self-update, signed)
- The app installs only files signed by the maintainer's Ed25519 key. The public key is `PUBLIC_KEY_HEX` in `crates/core/src/update.rs`; the private key lives outside the repo (`~/.config/aperture/update-key.pem`). Never commit it, never print it, never change `PUBLIC_KEY_HEX` without a plan: apps in the field only trust the old key.
- A signature covers `aperture-update-v1\n<tag>\n<asset name>\n<sha256>\n`. Asset names the updater looks for: `Aperture_*_x64-setup.exe` (Windows), `Aperture-*.x86_64.rpm`, `aperture-linux-x86_64` (the plain binary), `Aperture-*.apk`; each needs a `<name>.sig`. `scripts/sign-release.sh <tag> [--binary <path>]` makes them (the Android release script runs it).
- Release order: build the RPM, `gh release create vX.Y.Z`, `gh workflow run windows.yml --ref master -f tag=vX.Y.Z`, then `scripts/sign-release.sh vX.Y.Z --binary src-tauri/target/release/aperture`; Android: `scripts/release-android.sh --publish` (needs a clean tree). An unsigned release is simply never offered.
- Desktop updates follow stable `vX.Y.Z` releases; Android follows the `vX.Y.Z-android.N` pre-releases by build number (N is the versionCode). Check a published release with `cargo run -p aperture-core --example update-dry-run`.
- Release notes are shown as plain text in the update prompt: keep them simple (no tables or images).

## Conventions
- Design rules are in `DESIGN.md` and are enforced by `taste-skill` lint and inspector. Key ones: no hue on controls, flat surfaces, pills, Inter only, no emoji, no shadows at rest. Tag unavoidable lines with `taste-skill-ignore: <reason>`.
- Motion: press scale 0.97, ease-out curves from `tokens.css`, nothing animates on keyboard actions, always honour `prefers-reduced-motion`. Gate hover with `(hover: hover) and (pointer: fine)`.
- Every new interactive element needs a keyboard path and an accessible name.
- Never write secrets (addon manifest URLs contain tokens) into the repo, tests or docs. Use `APERTURE_DEV_ADDONS=<file outside the repo>`.
- Stremio ids: `tt123`, series `tt123:season:episode`. Watched keys are `type:videoId`.

## Boundaries
- Never: run sudo, edit `ui/dist`, commit `node_modules` or `target`, add torrent code without asking, send data anywhere the user didn't configure.
- Ask first: new dependencies, changing the relay protocol (older clients must keep working), changing the persisted state shape (add a default in `DEFAULTS`; it is merged on load).
- The Tauri shell is uncompiled on the dev machine. Keep `src-tauri` thin, and say so when you touch it.
