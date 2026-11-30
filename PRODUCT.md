# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

<!-- Recorded as `web`: the UI is HTML/CSS/JS rendered in a Tauri (WebKitGTK) webview. It is a native-window desktop app for Linux (Fedora, Wayland), not a mobile or iOS/Android design language. -->

## Stack

User-chosen: Tauri 2 (Rust + WebKitGTK). Content model: Stremio addon protocol, direct HTTP streams only (no torrents in v1). Playback is mpv-first, remote-controlled over mpv's JSON IPC, because debrid addons serve HEVC, Dolby Vision and Atmos MKV files that WebKitGTK can't decode. The built-in `<video>` player is the fallback for web-safe streams. Watch Together: in-app host plus a standalone relay binary. The frontend is Preact + htm bundled with Bun. Rust logic lives in a GUI-free `core` crate (downloads, relay, HTTP proxy, store) that the Tauri shell wraps.

## Users

twocan: an 18-year-old A-level student on Fedora Linux (Wayland), a developer (C#, Unity) and 3D designer. Watches films and series on a desktop, often with friends remotely. Wants a Nuvio-like Stremio client that is native on Linux and feels crafted.

## Product Purpose

A desktop client for Stremio-compatible addons: discover, organise, play, download and sync what you watch. Verified against the owner's real addons (AIOStreams, AIOMetadata, BetterPosters). It is a Stremio-protocol client in the spirit of Nuvio (not a rebrand of the closed Stremio shell). Success is that browsing, saving to a collection, starting a stream and inviting a friend each take seconds, with no friction and no surprises.

## Positioning

Stremio addon compatibility plus five things shipped as first-class features, not afterthoughts: organisable collections and home layout, a real download manager, Simkl two-way sync, a deep theming system, and Watch Together rooms that anyone can host from the app itself with one click.

## Operating Context

Desktop window, keyboard and mouse, often a dim room in the evening, sometimes a bright one by day. Long sessions. A big screen or a laptop. Streams come from addons the user pastes in as URLs. Simkl accounts need a user-supplied client ID (registered at simkl.com/settings/developer).

## Capabilities and Constraints

- Stremio addon protocol: manifest, catalog, meta, stream, subtitles resources.
- Direct HTTP(S) and HLS streams. Engine "Auto" sends HEVC, Dolby Vision, Atmos and MKV streams to mpv and everything else to the built-in player; the user can force either. Torrent and infohash streams are out of scope.
- Simkl syncs automatically when a title finishes, when the user leaves it, when the app closes and at startup, plus scrobbling while watching.
- Organise Content: Library, user Collections (folders, optionally pinned as Home rows), reorder and hide Home catalogs, watched state, Continue Watching.
- Download manager: queue, concurrency limit, pause/resume (HTTP Range), retry, open file, offline playback.
- Simkl sync: PIN login, pull watched history and watchlist, push watched, scrobble while playing.
- Themes and appearance: presets, custom accent and surfaces, density, poster size, radius, reduced motion.
- Watch Together: rooms with a code, synced play/pause/seek, chat, host in-app or via standalone relay. Clocks are never compared between machines.
- Fedora packaging constraints: no sudo during development here. Tauri shell must be compiled by the user after installing `webkit2gtk4.1-devel` and friends.
- Undecided: app icon (current mark is a placeholder), addon allow-list.

## Brand Commitments

Name: Aperture (chosen by the user; renamed from the working name Kestrel). Invite links use the `aperture://watch` scheme.

## Evidence on Hand

No real catalogue data ships. Browsing needs addons the user adds. The owner uses AIOStreams, AIOMetadata and BetterPosters. Their personal manifest URLs contain secrets and are never stored in this repository. No testimonials, benchmarks or user numbers exist and none are claimed.

## Product Principles

- The poster is the interface: artwork and titles lead, chrome recedes.
- Every action is reachable by keyboard; frequent actions never animate.
- State is honest: downloads, syncs and rooms always show what is really happening, including failures and how to recover.
- Defaults are good enough that nobody has to open Settings; Settings go deep for those who do.
- Nothing is sent anywhere the user did not configure: addons, Simkl and rooms are all opt-in.

## Accessibility & Inclusion

Full keyboard navigation and visible focus, WCAG AA contrast in every shipped theme, respect for `prefers-reduced-motion`, text scalable via UI scale setting.
