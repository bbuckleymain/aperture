import "./_stub";
import { expect, test } from "bun:test";

const Y = await import("../src/sync.js");

test("encryption round-trips and rejects the wrong passphrase", async () => {
  const k1 = await Y.deriveMaster("Me", "correct horse", 1000);
  const k2 = await Y.deriveMaster("me", "correct horse", 1000);
  const bad = await Y.deriveMaster("me", "wrong", 1000);
  expect(k1).toBe(k2); // usernames are case-insensitive
  const blob = await Y.encrypt(k1, { a: [1, 2, { b: "ü" }] });
  expect(blob.startsWith("v1.")).toBe(true);
  expect(await Y.decrypt(k2, blob)).toEqual({ a: [1, 2, { b: "ü" }] });
  await expect(Y.decrypt(bad, blob)).rejects.toThrow(/decrypt/);
});

test("the server's secret is not the encryption key", async () => {
  const k = await Y.deriveMaster("me", "pw", 1000);
  const auth = await Y.authSecret(k);
  expect(auth).not.toBe(k);
  await expect(Y.decrypt(auth, await Y.encrypt(k, { x: 1 }))).rejects.toThrow();
});

const m3 = (b: any, l: any, r: any, prefer = "local") => Y.m3(b, l, r, [], prefer);

test("watching different things on two devices keeps both", () => {
  const base = { watched: { "movie:tt1": 1 }, progress: {} };
  const phone = { watched: { "movie:tt1": 1, "movie:tt2": 5 }, progress: {} };
  const pc = { watched: { "movie:tt1": 1, "movie:tt3": 6 }, progress: { "series:tt9:1:1": { pos: 10, dur: 100, t: 6 } } };
  expect(m3(base, pc, phone)).toEqual({ watched: { "movie:tt1": 1, "movie:tt2": 5, "movie:tt3": 6 }, progress: { "series:tt9:1:1": { pos: 10, dur: 100, t: 6 } } });
});

test("progress on the same episode: the newer position wins, whichever side it is", () => {
  const p = (pos: number, t: number) => ({ progress: { k: { pos, dur: 100, t } } });
  expect(m3(p(1, 1), p(30, 5), p(50, 9))).toEqual(p(50, 9));
  expect(m3(p(1, 1), p(70, 9), p(50, 5))).toEqual(p(70, 9));
});

test("a deletion on one device sticks; an edit beats a deletion", () => {
  const lib = (o: any) => ({ library: o });
  const a = { type: "movie", name: "A" };
  expect(m3(lib({ a }), lib({}), lib({ a }))).toEqual(lib({}));
  expect(m3(lib({ a }), lib({ a }), lib({}))).toEqual(lib({}));
  expect(m3(lib({ a }), lib({}), lib({ a: { ...a, name: "A2" } }))).toEqual(lib({ a: { ...a, name: "A2" } }));
});

test("shelves merge by id and by items", () => {
  const sh = (items: string[], name = "Weekend") => ({ id: "s1", name, items });
  const base = { collections: [sh(["a", "b"])] };
  const local = { collections: [sh(["a", "b", "c"]), { id: "s2", name: "New", items: [] }] };
  const remote = { collections: [sh(["a"], "Weekend!")] };
  const out: any = m3(base, local, remote);
  expect(out.collections.map((c: any) => c.id)).toEqual(["s1", "s2"]);
  expect(out.collections[0]).toEqual({ id: "s1", name: "Weekend!", items: ["a", "c"] });
});

test("addons merge by url", () => {
  const ad = (url: string) => ({ url, manifest: { name: url } });
  const base = { addons: [ad("x"), ad("y")] };
  const out: any = m3(base, { addons: [ad("x"), ad("y"), ad("z")] }, { addons: [ad("y")] });
  expect(out.addons.map((a: any) => a.url)).toEqual(["y", "z"]);
});

test("first sign-in on a new device lets the account win for conflicting settings", () => {
  const mine = { settings: { appearance: { theme: "trueblack" } }, watched: { a: 1 } };
  const account = { settings: { appearance: { theme: "paper" } }, watched: { b: 2 } };
  expect(m3({}, mine, account, "remote")).toEqual({ settings: { appearance: { theme: "paper" } }, watched: { a: 1, b: 2 } });
});

test("extract leaves out device-only and secret-free fields", () => {
  const s: any = {
    addons: [], library: {}, collections: [], home: { order: [], hidden: [] }, progress: {}, watched: {}, sources: {},
    settings: {
      appearance: { theme: "x", hue: 1, custom: {}, scale: 130, density: "compact" },
      player: { engine: "mpv", quality: "1080p" },
      simkl: { clientId: "c", token: "t", user: "u", autoScrobble: true, autoSync: true, lastSync: 9, pending: [1] },
      downloads: { dir: "/x" },
      account: { token: "secret", key: "k" },
    },
  };
  const out: any = Y.extract(s);
  expect(JSON.stringify(out)).not.toContain("secret");
  expect(out.settings.appearance).toEqual({ theme: "x", hue: 1, custom: {} });
  expect(out.settings.player).toEqual({ quality: "1080p" });
  expect(out.settings.simkl.pending).toBeUndefined();
  expect(out.settings.downloads).toBeUndefined();
});

test("a decrypted document can't smuggle in a prototype", async () => {
  const k = await Y.deriveMaster("me", "pw", 1000);
  // Encrypt raw JSON text with an own "__proto__" key, as a hostile or buggy client could.
  const evil = JSON.parse('{"watched":{"__proto__":{"polluted":1},"movie:tt1":3}}');
  const doc: any = await Y.decrypt(k, await Y.encrypt(k, evil));
  expect(Object.keys(doc.watched)).toEqual(["movie:tt1"]);
  const out: any = m3({ watched: {} }, { watched: { "movie:tt2": 1 } }, evil);
  expect(Object.getPrototypeOf(out.watched)).toBe(Object.prototype);
  expect(out.watched.polluted).toBeUndefined();
  expect(({} as any).polluted).toBeUndefined();
});

test("keyed lists survive entries without a key", () => {
  const out: any = m3({ addons: [] }, { addons: [{ url: "x" }] }, { addons: [null, { url: "y" }] });
  expect(out.addons.map((a: any) => a.url)).toEqual(["x", "y"]);
});

test("plain http is only allowed for a server on this machine", () => {
  expect(Y.insecureServer(Y.normalizeServer("sync.example.com"))).toBe(false);
  expect(Y.insecureServer("http://sync.example.com")).toBe(true);
  expect(Y.insecureServer("http://localhost.evil.com")).toBe(true);
  expect(Y.insecureServer("http://localhost:8787")).toBe(false);
  expect(Y.insecureServer("http://127.0.0.1:8787/")).toBe(false);
});
