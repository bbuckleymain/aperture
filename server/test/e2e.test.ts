// The real client code talking to the real Worker (D1 faked with bun:sqlite).
import "../../ui/test/_stub";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

const db = new Database(":memory:");
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
const DB = {
  prepare(sql: string) {
    let args: any[] = [];
    const st = { bind(...a: any[]) { args = a; return st; }, async run() { return { meta: { changes: db.query(sql).run(...args).changes } }; }, async first() { return db.query(sql).get(...args) ?? null; } };
    return st;
  },
};
const env = { DB, SIGNUP_CODE: "code" };

// Runs before each request reaches the Worker, to simulate other devices acting mid-sync.
let hook: ((req: any) => any) | null = null;

// bridge.http in a browser build posts to /__fetch; route that to the Worker.
(globalThis as any).fetch = async (path: string, init: any) => {
  if (path !== "/__fetch") return { json: async () => ({ status: 200, body: "" }) };
  const p = JSON.parse(init.body);
  if (hook) await hook(p);
  const r = await worker.fetch(new Request(p.url, { method: p.method, headers: p.headers, body: p.body }), env);
  return { json: async () => ({ status: r.status, body: await r.text() }) };
};

const Y = await import("../../ui/src/sync.js");
const { getApp, mutate } = await import("../../ui/src/store.js");

test("register, upload, and a wiped device gets everything back", async () => {
  mutate((s: any) => {
    s.watched["movie:tt1"] = 5;
    s.progress["series:tt2:1:3"] = { pos: 600, dur: 2400, t: 9, meta: { type: "series", id: "tt2", videoId: "tt2:1:3" } };
    s.settings.simkl.token = "simkl-secret";
  });
  await Y.register({ server: "x.test", username: "TwoCan", passphrase: "long passphrase here", code: "code" });
  const a = getApp().settings.account;
  expect(a.rev).toBe(1);
  expect(a.user).toBe("twocan");

  // What the server stores is ciphertext only.
  const stored: any = db.query("SELECT blob FROM state").get();
  expect(stored.blob).not.toContain("simkl-secret");
  expect(stored.blob).not.toContain("tt2");

  // Wipe this device, sign in again: state comes back.
  mutate((s: any) => { s.watched = {}; s.progress = {}; s.settings.simkl.token = ""; });
  await Y.signOut();
  expect(Y.isSignedIn()).toBe(false);
  await Y.signIn({ server: "https://x.test/", username: "twocan", passphrase: "long passphrase here" });
  expect(getApp().watched).toEqual({ "movie:tt1": 5 });
  expect(getApp().progress["series:tt2:1:3"].pos).toBe(600);
  expect(getApp().settings.simkl.token).toBe("simkl-secret");

  await expect(Y.signIn({ server: "x.test", username: "twocan", passphrase: "wrong" })).rejects.toThrow(/Wrong username or passphrase/);
});

test("a change on another device arrives on the next sync", async () => {
  const { encrypt, decrypt } = Y;
  const a = getApp().settings.account;
  const row: any = db.query("SELECT rev, blob FROM state").get();
  const doc = await decrypt(a.key, row.blob);
  doc.data.watched["movie:phone"] = 77;
  db.query("UPDATE state SET rev = rev + 1, blob = ? ").run(await encrypt(a.key, doc));
  await Y.syncNow();
  expect(getApp().watched["movie:phone"]).toBe(77);
  expect(getApp().watched["movie:tt1"]).toBe(5);
});

// Another device uploads `edit(data)` as the next revision.
async function otherDevice(edit: (d: any) => void) {
  const { key } = getApp().settings.account;
  const row: any = db.query("SELECT rev, blob FROM state").get();
  const doc = await Y.decrypt(key, row.blob);
  edit(doc.data);
  db.query("UPDATE state SET rev = rev + 1, blob = ?").run(await Y.encrypt(key, doc));
}

test("a change made here while the sync is decrypting isn't lost", async () => {
  await otherDevice((d) => (d.watched["movie:remote"] = 1));
  const real = crypto.subtle.decrypt.bind(crypto.subtle);
  (crypto.subtle as any).decrypt = async (...args: any[]) => {
    const out = await real(...(args as [any, any, any]));
    mutate((s: any) => (s.watched["movie:during"] = 2)); // e.g. the player saving progress
    return out;
  };
  try {
    await Y.syncNow();
  } finally {
    (crypto.subtle as any).decrypt = real;
  }
  expect(getApp().watched["movie:during"]).toBe(2);
  expect(getApp().watched["movie:remote"]).toBe(1);
  await Y.syncNow();
  const row: any = db.query("SELECT blob FROM state").get();
  expect((await Y.decrypt(getApp().settings.account.key, row.blob)).data.watched["movie:during"]).toBe(2);
});

test("a 409 retry merges against what it already merged, so deletions elsewhere stick", async () => {
  await otherDevice((d) => (d.library["movie:tmp"] = { type: "movie", id: "tmp", name: "Tmp" }));
  mutate((s: any) => (s.watched["movie:local"] = 3));
  let raced = false;
  hook = async (p) => {
    if (p.method === "PUT" && !raced) {
      raced = true;
      await otherDevice((d) => delete d.library["movie:tmp"]); // the other device removes it again
    }
  };
  try {
    await Y.syncNow();
  } finally {
    hook = null;
  }
  expect(raced).toBe(true);
  expect(getApp().library["movie:tmp"]).toBeUndefined();
  expect(getApp().watched["movie:local"]).toBe(3);
  const row: any = db.query("SELECT blob FROM state").get();
  const data = (await Y.decrypt(getApp().settings.account.key, row.blob)).data;
  expect(data.library["movie:tmp"]).toBeUndefined();
  expect(data.watched["movie:local"]).toBe(3);
});

test("signing out while a sync is in flight doesn't write the old account back", async () => {
  mutate((s: any) => (s.watched["movie:late"] = 4));
  hook = (p) => {
    if (p.method === "PUT") mutate((s: any) => Object.assign(s.settings.account, { user: "", token: "", key: "", rev: 0, base: null }));
  };
  try {
    await Y.syncNow();
  } finally {
    hook = null;
  }
  const a = getApp().settings.account;
  expect(a.token).toBe("");
  expect(a.rev).toBe(0);
  expect(a.base).toBe(null);
});

test("http to a remote server is refused before anything is sent", async () => {
  let sent = false;
  hook = () => (sent = true);
  try {
    await expect(Y.signIn({ server: "http://x.test", username: "twocan", passphrase: "long passphrase here" })).rejects.toThrow(/https/);
  } finally {
    hook = null;
  }
  expect(sent).toBe(false);
});
