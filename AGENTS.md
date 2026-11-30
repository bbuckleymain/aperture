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
