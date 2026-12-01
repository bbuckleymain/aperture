// Everything that changes the user's library, shelves and watched state.
import { mutate, getApp, toast } from "./store.js";
import { itemKey, uid, parseVideoId } from "./util.js";
import * as simkl from "./simkl.js";

export const HUES = 6;

export function snapshotItem(m) {
  return {
    type: m.type,
    id: m.id,
    name: m.name || m.title || m.id,
    year: m.year || m.releaseInfo || "",
    poster: m.poster || "",
    background: m.background || "",
    addedAt: Date.now(),
  };
}

export const inLibrary = (key) => !!getApp().library[key];
export const shelvesOf = (key) => getApp().collections.filter((c) => c.items.includes(key));

export function addToLibrary(meta) {
  const key = itemKey(meta);
  mutate((s) => {
    s.library[key] ||= snapshotItem(meta);
  });
  simkl.queueListed(true, meta.type, meta.id);
  if (simkl.isLinked()) simkl.flushPending().catch(() => {});
}

export function removeFromLibrary(key) {
  const snap = getApp().library[key];
  const shelves = getApp().collections.filter((c) => c.items.includes(key)).map((c) => c.id);
  mutate((s) => {
    delete s.library[key];
    s.collections.forEach((c) => (c.items = c.items.filter((k) => k !== key)));
  });
  if (snap) simkl.queueListed(false, snap.type, snap.id);
  // Sent after the Undo has had its chance (an undo re-queues the add, which cancels this out).
  if (simkl.isLinked()) setTimeout(() => simkl.flushPending().catch(() => {}), 8000);
  toast(`Removed ${snap?.name || "title"} from your library`, {
    action: {
      label: "Undo",
      run: () =>
        (mutate((s) => {
          if (snap) s.library[key] = snap;
          s.collections.forEach((c) => {
            if (shelves.includes(c.id) && !c.items.includes(key)) c.items.push(key);
          });
        }),
        snap && simkl.queueListed(true, snap.type, snap.id)),
    },
  });
}

export function toggleLibrary(meta) {
  const key = itemKey(meta);
  if (inLibrary(key)) removeFromLibrary(key);
  else addToLibrary(meta);
}

export function createCollection(name, color) {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const id = uid();
  mutate((s) => {
    s.collections.push({
      id,
      name: trimmed.slice(0, 40),
      color: color ?? s.collections.length % HUES,
      items: [],
      pinned: true,
      sort: "manual",
    });
  });
  return id;
}

export function shelve(meta, colId) {
  const key = itemKey(meta);
  mutate((s) => {
    s.library[key] ||= snapshotItem(meta);
    const c = s.collections.find((x) => x.id === colId);
    if (c && !c.items.includes(key)) c.items.push(key);
  });
}

export function unshelve(key, colId) {
  mutate((s) => {
    const c = s.collections.find((x) => x.id === colId);
    if (c) c.items = c.items.filter((k) => k !== key);
  });
}

export function updateCollection(id, patch) {
  mutate((s) => {
    const c = s.collections.find((x) => x.id === id);
    if (c) Object.assign(c, patch);
  });
}

export function deleteCollection(id) {
  const col = getApp().collections.find((c) => c.id === id);
  const index = getApp().collections.findIndex((c) => c.id === id);
  if (!col) return;
  mutate((s) => (s.collections = s.collections.filter((c) => c.id !== id)));
  toast(`Deleted shelf “${col.name}”. Its titles stay in your library.`, {
    action: {
      label: "Undo",
      run: () =>
        mutate((s) => {
          if (!s.collections.some((c) => c.id === id)) s.collections.splice(index, 0, col);
        }),
    },
  });
}

export function moveCollection(id, dir) {
  mutate((s) => {
    const i = s.collections.findIndex((c) => c.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= s.collections.length) return;
    [s.collections[i], s.collections[j]] = [s.collections[j], s.collections[i]];
  });
}

export function reorderCollection(dragId, overId) {
  if (dragId === overId) return;
  mutate((s) => {
    const from = s.collections.findIndex((c) => c.id === dragId);
    const to = s.collections.findIndex((c) => c.id === overId);
    if (from < 0 || to < 0) return;
    const [c] = s.collections.splice(from, 1);
    s.collections.splice(to, 0, c);
  });
}

export function reorderItem(colId, dragKey, overKey) {
  if (dragKey === overKey) return;
  mutate((s) => {
    const c = s.collections.find((x) => x.id === colId);
    if (!c) return;
    const from = c.items.indexOf(dragKey);
    const to = c.items.indexOf(overKey);
    if (from < 0 || to < 0) return;
    c.items.splice(from, 1);
    c.items.splice(to, 0, dragKey);
  });
}

// ---- Home layout ----

export function setHomeOrder(keys) {
  mutate((s) => (s.home.order = keys));
}
export function toggleHomeHidden(key) {
  mutate((s) => {
    s.home.hidden = s.home.hidden.includes(key) ? s.home.hidden.filter((k) => k !== key) : [...s.home.hidden, key];
  });
}
export function applyOrder(naturalKeys) {
  const saved = getApp().home.order;
  const known = saved.filter((k) => naturalKeys.includes(k));
  return [...known, ...naturalKeys.filter((k) => !known.includes(k))];
}

// ---- watched ----

export const watchedKey = (type, videoId) => `${type}:${videoId}`;
export const isWatched = (type, videoId) => !!getApp().watched[watchedKey(type, videoId)];

export function setWatched(type, videoId, on, { skipSync = false } = {}) {
  const k = watchedKey(type, videoId);
  mutate((s) => {
    if (on) {
      s.watched[k] = Date.now();
      delete s.progress[k];
    } else delete s.watched[k];
  });
  if (skipSync) return;
  simkl.queueWatched(on, type, videoId);
  if (simkl.isLinked()) simkl.flushPending().catch(() => {});
}

export function saveProgress(meta, pos, dur) {
  if (!dur || !isFinite(dur) || dur < 30) return;
  const k = watchedKey(meta.type, meta.videoId);
  mutate((s) => {
    s.progress[k] = { pos, dur, t: Date.now(), meta };
  });
}

export function clearProgress(type, videoId) {
  mutate((s) => delete s.progress[watchedKey(type, videoId)]);
}

/** Latest unfinished item per title, newest first. */
export function continueWatching() {
  const seen = new Set();
  return Object.values(getApp().progress)
    .filter((p) => p.pos > 20 && p.pos / p.dur < 0.92)
    .sort((a, b) => b.t - a.t)
    .filter((p) => {
      const k = itemKey(p.meta);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

export { parseVideoId };
