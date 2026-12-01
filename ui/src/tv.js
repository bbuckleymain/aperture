// The 10-foot build (Android TV / Google TV).
//
// A remote is a D-pad: the arrow keys move focus, OK presses whatever is focused, Back leaves.
// The browser would otherwise use the arrows to scroll, which on a television means the picture
// slides under a focus ring that never moves, so this file turns them into focus movement.
//
// The rules for "which control is next" live in spatial.js; this is the DOM half.
import * as bridge from "./bridge.js";
import { nextInDirection } from "./spatial.js";

/** True on a television; the rest of the app only needs this to pick a layout. */
export const isTV = bridge.isTelevision;

const DIRS = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };

// Real controls only. `tabindex="-1"` is how the app marks things it focuses by script (dialogs),
// and those should not join the ring.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const isVisible = (el) => {
  if (!el.isConnected || el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
};

const rectOf = (el) => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
};

const focusables = (root = document) =>
  [...root.querySelectorAll(FOCUSABLE)]
    // A poster's bookmark/folder buttons and the continue-watching X sit inside the tile, so the
    // ring would land on a 32px corner button instead of the poster itself. The same actions are
    // on the detail page, which is where a television does that kind of housekeeping.
    .filter((el) => !el.closest(".card-actions, .resume-x"))
    .filter(isVisible)
    .map((el) => ({ el, rect: rectOf(el) }));

/** A text field keeps the arrows for editing; down still leaves it (the IME can close on blur). */
function typing(el) {
  if (!el) return false;
  if (el.tagName === "TEXTAREA" || el.isContentEditable) return true;
  if (el.tagName !== "INPUT") return false;
  const type = (el.getAttribute("type") || "text").toLowerCase();
  return !["range", "checkbox", "radio", "color", "button", "submit", "reset", "file"].includes(type);
}

/** The player screens handle their own arrows (seek, volume), and OK toggles playback there. */
const inPlayer = () => location.hash.startsWith("#/watch") || location.hash.startsWith("#/play");

/** An open dialog or popover owns the arrows while it is up; the page behind it must not take them. */
function overlay() {
  return [...document.querySelectorAll("[role='dialog'], .popover")].find(isVisible) || null;
}

function onKey(e) {
  if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || inPlayer()) return;
  const dir = DIRS[e.key];
  if (!dir) return;
  const active = document.activeElement;
  if (typing(active) && e.key !== "ArrowDown") return;

  e.preventDefault(); // never scroll the page with the D-pad
  const scope = overlay();
  const list = focusables(scope || document);
  if (!active || active === document.body || !active.isConnected || !isVisible(active)) {
    // Nothing is focused (the screen just changed, or a re-render dropped the focused node):
    // start from the content, not from whatever happens to be first in the document.
    if (scope) list[0]?.el.focus();
    else focusFirst();
    return;
  }
  nextInDirection(rectOf(active), list, dir)?.el.focus();
}

/**
 * After a screen change the focused card is usually gone, which leaves focus on the body: put it
 * somewhere useful so the next arrow does something. Content arrives over the network (the hero,
 * the shelves), so keep looking for a moment before settling for the nav.
 */
let tries = 0;
export function focusFirst() {
  if (inPlayer()) return;
  const active = document.activeElement;
  if (active && active !== document.body && active.isConnected && isVisible(active)) return;
  const main = document.querySelector("#main");
  const target =
    main?.querySelector(".featured .btn-primary, .featured .btn") ||
    main?.querySelector(".card a, .card button") ||
    (main ? focusables(main)[0]?.el : null);
  if (target) {
    tries = 0;
    target.focus();
    return;
  }
  if (tries++ < 8) {
    setTimeout(focusFirst, 400);
    return;
  }
  tries = 0;
  (document.querySelector(".side-link.active") || document.querySelector(".side-link"))?.focus();
}

export function installTV() {
  document.documentElement.classList.add("tv");
  window.addEventListener("keydown", onKey);

  // Screens arrive as data loads and re-render under the focus ring, which drops focus to the
  // body. Watch for that and put the ring back; `focusFirst` never steals focus that is still
  // on a visible control.
  let pending = 0;
  const refocus = () => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = 0;
      if (!document.activeElement || document.activeElement === document.body) focusFirst();
    }, 120);
  };
  const app = document.getElementById("app");
  if (app) new MutationObserver(refocus).observe(app, { childList: true, subtree: true });
  refocus();

  // The remote's play/pause is a media key, not a key event the page ever sees. MainActivity
  // forwards it here; each player listens for the event and drives its own engine.
  window.__apertureMedia = (action) => window.dispatchEvent(new CustomEvent("aperture:media", { detail: action }));
}
