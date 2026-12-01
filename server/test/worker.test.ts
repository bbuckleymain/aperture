import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

// A just-enough D1 over bun:sqlite.
function d1() {
  const db = new Database(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  return {
    prepare(sql: string) {
      let args: any[] = [];
      const st = {
        bind(...a: any[]) { args = a; return st; },
        async run() { const r = db.query(sql).run(...args); return { meta: { changes: r.changes } }; },
        async first() { return db.query(sql).get(...args) ?? null; },
      };
      return st;
    },
  };
}

const env = { DB: d1(), SIGNUP_CODE: "letmein" };
const call = async (path: string, method = "GET", body?: any, token?: string) => {
  const r = await worker.fetch(
    new Request("https://x.test" + path, { method, body: body ? JSON.stringify(body) : undefined, headers: token ? { Authorization: "Bearer " + token } : {} }),
    env,
  );
  return { status: r.status, body: await r.json() as any };
};
const auth = "a".repeat(44);

test("sign-up needs the code and a good username", async () => {
  expect((await call("/v1/register", "POST", { username: "me", auth, code: "letmein" })).status).toBe(400);
  expect((await call("/v1/register", "POST", { username: "twocan", auth, code: "nope" })).status).toBe(403);
  expect((await call("/v1/register", "POST", { username: "twocan", auth, code: "letmein" })).status).toBe(201);
  expect((await call("/v1/register", "POST", { username: "TwoCan", auth, code: "letmein" })).status).toBe(409);
});

test("sign-ups are closed without a SIGNUP_CODE", async () => {
  const r = await worker.fetch(new Request("https://x.test/v1/register", { method: "POST", body: JSON.stringify({ username: "abc", auth, code: "" }) }), { DB: env.DB });
  expect(r.status).toBe(403);
});

test("login, state, optimistic concurrency, logout", async () => {
  expect((await call("/v1/login", "POST", { username: "twocan", auth: "b".repeat(44) })).status).toBe(401);
  const { body } = await call("/v1/login", "POST", { username: "twocan", auth });
  const t = body.token;
  expect(t).toBeTruthy();

  expect((await call("/v1/state")).status).toBe(401);
  expect((await call("/v1/state", "GET", undefined, t)).body).toEqual({ rev: 0 });

  expect((await call("/v1/state", "PUT", { blob: "one", base_rev: 0 }, t)).body.rev).toBe(1);
  // Second device that never saw rev 1 is refused, and told what's there.
  const stale = await call("/v1/state", "PUT", { blob: "two", base_rev: 0 }, t);
  expect(stale.status).toBe(409);
  expect(stale.body.blob).toBe("one");
  expect((await call("/v1/state", "PUT", { blob: "two", base_rev: 1 }, t)).body.rev).toBe(2);
  expect((await call("/v1/state?since=2", "GET", undefined, t)).body).toEqual({ rev: 2, unchanged: true });
  expect((await call("/v1/state?since=1", "GET", undefined, t)).body.blob).toBe("two");

  await call("/v1/logout", "POST", undefined, t);
  expect((await call("/v1/state", "GET", undefined, t)).status).toBe(401);
});

test("repeated wrong passphrases lock the account", async () => {
  for (let i = 0; i < 8; i++) await call("/v1/login", "POST", { username: "twocan", auth: "c".repeat(44) });
  expect((await call("/v1/login", "POST", { username: "twocan", auth })).status).toBe(429);
});

test("parallel wrong guesses still count towards the lock", async () => {
  const e = { DB: d1(), SIGNUP_CODE: "letmein" };
  const go = (path: string, body: any) => worker.fetch(new Request("https://x.test" + path, { method: "POST", body: JSON.stringify(body) }), e);
  expect((await go("/v1/register", { username: "solo", auth, code: "letmein" })).status).toBe(201);
  await Promise.all(Array.from({ length: 8 }, () => go("/v1/login", { username: "solo", auth: "d".repeat(44) })));
  expect((await go("/v1/login", { username: "solo", auth })).status).toBe(429);
});

test("a body that isn't a JSON object is a 400, not a crash", async () => {
  for (const body of ["null", "[]", "3", "{"]) {
    const r = await worker.fetch(new Request("https://x.test/v1/login", { method: "POST", body }), env);
    expect(r.status).toBe(400);
  }
});
