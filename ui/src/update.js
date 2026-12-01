// Updates: look for a newer release now and then, ask, and install it if the answer is yes.
// Everything that touches files lives in Rust (it only installs what the maintainer's signature
// covers); this is the state machine and the prompt.
import { html } from "./util.js";
import { live, useLive, getApp, mutate } from "./store.js";
import { Button } from "./components.js";
import * as bridge from "./bridge.js";
import { useEffect, useRef } from "preact/hooks";

const SIX_HOURS = 6 * 3600 * 1000;
const set = (patch) => live.set((s) => ({ ...s, update: { ...s.update, ...patch } }));
const state = () => live.get().update;
const BUSY = ["checking", "downloading", "installing", "ready"];

/** Ask GitHub. `manual` (the Check button) also reports "up to date" and errors, and ignores a skipped version. */
export async function checkForUpdate({ manual = false } = {}) {
  if (!bridge.update.supported || BUSY.includes(state().status)) return;
  set({ status: "checking", error: "" });
  try {
    const info = await bridge.update.check();
    mutate((s) => (s.settings.update.lastCheck = Date.now()));
    if (!info) return set({ status: "uptodate", info: null, prompt: false });
    const skipped = getApp().settings.update.skip === info.tag;
    set({ status: "available", info, prompt: manual || !skipped });
  } catch (e) {
    set({ status: manual ? "error" : "idle", error: String(e.message || e) });
  }
}

/** Check shortly after start, then whenever six hours have passed (and the setting is on). */
export function startUpdater() {
  if (!bridge.update.supported) return;
  const tick = () => {
    const u = getApp().settings.update;
    if (u.auto && Date.now() - u.lastCheck >= SIX_HOURS) checkForUpdate();
  };
  setTimeout(tick, 8000);
  setInterval(tick, 30 * 60 * 1000);
  document.addEventListener("visibilitychange", () => !document.hidden && tick());
}

export async function installUpdate() {
  const { info } = state();
  if (!info || state().status === "downloading") return;
  set({ status: "downloading", done: 0, total: info.size || 0, error: "", prompt: true });
  const off = await bridge.update.onProgress((p) => set({ done: p.done, total: p.total || info.size || 0 }));
  try {
    const r = await bridge.update.install(info);
    if (r && r.error === "permission") return set({ status: "error", error: "Allow Aperture to install apps on the settings page that just opened, then press Install again." });
    if (r && r.error) throw new Error(r.error);
    set({ status: r === "installed" ? "ready" : r === "android" ? "handoff" : "installing" });
  } catch (e) {
    set({ status: "error", error: String(e.message || e) });
  } finally {
    off?.();
  }
}

export const restartApp = () => bridge.update.restart().catch((e) => set({ status: "error", error: String(e.message || e) }));
export const later = () => set({ prompt: false });
export function skipVersion() {
  const tag = state().info?.tag || "";
  mutate((s) => (s.settings.update.skip = tag));
  set({ prompt: false });
}

/** A release's markdown notes as plain text, trimmed. */
export function plainNotes(md, max = 900) {
  const text = String(md || "")
    .replace(/\r/g, "")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|[\s(])[*_]([^*_\n]+?)[*_](?=[\s).,:;!?]|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/```[\s\S]*?```/g, "")
    .trim();
  return text.length > max ? text.slice(0, max).replace(/\s+\S*$/, "") + "…" : text;
}

const mb = (n) => (n / 1048576).toFixed(n > 10485760 ? 0 : 1) + " MB";

/** The prompt. Stays out of the way of a playing video (the player screens don't render it). */
export function UpdateDialog() {
  const { update: u } = useLive();
  const ref = useRef();
  const open = u.prompt && ["available", "downloading", "installing", "ready", "handoff", "error"].includes(u.status);
  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector("button")?.focus();
    const key = (e) => e.key === "Escape" && u.status !== "downloading" && later();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);
  // The button that was pressed may have just become disabled: keep keyboard focus inside the dialog.
  useEffect(() => {
    if (open && (!document.activeElement || document.activeElement === document.body)) ref.current?.focus();
  }, [u.status]);
  if (!open || !u.info) return null;
  const pct = u.total ? Math.min(100, Math.round((u.done / u.total) * 100)) : 0;
  const busy = u.status === "downloading" || u.status === "installing";
  const notes = plainNotes(u.info.notes);
  return html`<div class="modal-scrim" aria-hidden="true"></div>
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="upd-title" tabindex="-1" ref=${ref}>
      <h2 id="upd-title">${u.status === "ready" ? "Update installed" : "Update available"}</h2>
      <p>Aperture <b>${u.info.version}</b> is out${u.status === "ready" ? ", and installed" : ""}.</p>
      ${notes ? html`<div class="modal-notes" tabindex="0" aria-label="What's new">${notes}</div>` : null}
      ${u.status === "downloading" ? html`<div class="upd-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${pct} aria-label="Downloading the update"><div style=${{ width: pct + "%" }}></div></div>
        <p class="muted small">${pct >= 100 ? "Checking the signature…" : `Downloading ${mb(u.done)} of ${mb(u.total)}`}</p>` : null}
      ${u.status === "installing" ? html`<p class="muted small" role="status">Installing. Aperture will close and reopen by itself.</p>` : null}
      ${u.status === "handoff" ? html`<p class="muted small" role="status">Android is asking to update Aperture: tap <b>Update</b>. If you dismissed it, press Install again.</p>` : null}
      ${u.status === "ready" ? html`<p class="muted small" role="status">Restart Aperture to start using it.</p>` : null}
      ${u.status === "error" ? html`<p class="error-text" role="alert">${u.error}</p>` : null}
      ${u.status === "available" ? html`<p class="muted small">${bridge.isAndroid ? "Aperture downloads it and checks that it's genuine, then Android asks you to confirm." : "Aperture downloads it, checks that it's genuine, installs it and restarts."}</p>` : null}
      <div class="modal-actions">
        ${u.status === "ready"
          ? html`<${Button} variant="primary" icon="refresh" onClick=${restartApp}>Restart now</${Button}><${Button} onClick=${later}>Later</${Button}>`
          : html`<${Button} variant="primary" icon="download" disabled=${busy} onClick=${installUpdate}>${u.status === "error" || u.status === "handoff" ? "Try again" : "Install update"}</${Button}>
            <${Button} disabled=${u.status === "downloading"} onClick=${later}>Later</${Button}>
            ${u.status === "available" ? html`<button class="link-btn" onClick=${skipVersion}>Skip this version</button>` : null}`}
      </div>
    </div>`;
}
