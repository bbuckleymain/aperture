// Aperture sync service: one Cloudflare Worker, one D1 database.
//
// The server never sees your data. The app encrypts its state with a key
// derived from your passphrase before uploading, so `state.blob` is
// ciphertext. It also never sees the passphrase: the app sends a separate
// derived "auth" secret, which is hashed again here.
//
//   POST   /v1/register  {username, auth, code}   -> {token}
//   POST   /v1/login     {username, auth, device} -> {token}
//   POST   /v1/logout                              (Bearer)
//   GET    /v1/state[?since=REV]                   (Bearer) -> {rev, blob, updated_at} | {rev, unchanged:true}
//   PUT    /v1/state     {blob, base_rev}          (Bearer) -> {rev} | 409 {rev, blob, updated_at}
//   GET    /v1/health
//
// Secrets: set SIGNUP_CODE (wrangler secret put SIGNUP_CODE). Without it,
// nobody can register.

const MAX_BLOB = 2 * 1024 * 1024;
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;
const USER_RE = /^[a-z0-9._-]{3,32}$/;

const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
const fail = (status, message) => json({ error: message }, status);

async function sha256(text) {
  return b64(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

function randomB64(bytes = 32) {
  return b64(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Constant-time comparison of two equal-length strings (hashes). */
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function readBody(req, limit = MAX_BLOB + 4096) {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > limit) throw Object.assign(new Error("Too large"), { status: 413 });
  const text = await req.text();
  if (text.length > limit) throw Object.assign(new Error("Too large"), { status: 413 });
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw Object.assign(new Error("Body must be a JSON object"), { status: 400 });
  return body;
}

async function newSession(db, username, device) {
  const token = randomB64(32).replace(/[+/=]/g, "");
  const now = Date.now();
  await db
    .prepare("INSERT INTO sessions (token_hash, username, device, created_at, last_used) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256(token), username, String(device || "").slice(0, 60), now, now)
    .run();
  return token;
}

async function authed(req, db) {
  const m = /^Bearer (\S+)$/.exec(req.headers.get("Authorization") || "");
  if (!m) return null;
  const hash = await sha256(m[1]);
  const row = await db.prepare("SELECT username, last_used FROM sessions WHERE token_hash = ?").bind(hash).first();
  if (!row) return null;
  const now = Date.now();
  if (now - row.last_used > 3_600_000) await db.prepare("UPDATE sessions SET last_used = ? WHERE token_hash = ?").bind(now, hash).run();
  return row.username;
}

async function register(req, env) {
  if (!env.SIGNUP_CODE) return fail(403, "Sign-ups are closed on this server.");
  const { username, auth, code, device } = await readBody(req, 4096);
  const name = String(username || "").toLowerCase();
  if (!USER_RE.test(name)) return fail(400, "Username: 3-32 characters, a-z 0-9 . _ -");
  if (typeof auth !== "string" || auth.length < 32 || auth.length > 200) return fail(400, "Bad credentials");
  // Compare hashes so the time taken doesn't reveal the code's length or a matching prefix.
  if (typeof code !== "string" || !same(await sha256(code), await sha256(env.SIGNUP_CODE))) return fail(403, "Wrong sign-up code.");
  const salt = randomB64(16);
  try {
    await env.DB.prepare("INSERT INTO accounts (username, auth_salt, auth_hash, created_at) VALUES (?, ?, ?, ?)")
      .bind(name, salt, await sha256(salt + auth), Date.now())
      .run();
  } catch {
    return fail(409, "That username is taken.");
  }
  return json({ token: await newSession(env.DB, name, device) }, 201);
}

async function login(req, env) {
  const { username, auth, device } = await readBody(req, 4096);
  const name = String(username || "").toLowerCase();
  if (typeof auth !== "string" || auth.length > 200) return fail(400, "Bad credentials");
  const acct = await env.DB.prepare("SELECT * FROM accounts WHERE username = ?").bind(name).first();
  const now = Date.now();
  if (acct && acct.locked_until > now) return fail(429, "Too many wrong attempts. Try again in a few minutes.");
  // Same work whether or not the account exists, so response time doesn't reveal it.
  const hash = await sha256((acct?.auth_salt || "x") + auth);
  if (!acct || !same(hash, acct.auth_hash)) {
    if (acct) {
      // Count in SQL, not from the row read above, so parallel guesses can't all write the same count.
      await env.DB.prepare(
        "UPDATE accounts SET fails = CASE WHEN fails + 1 >= ? THEN 0 ELSE fails + 1 END, locked_until = CASE WHEN fails + 1 >= ? THEN ? ELSE locked_until END WHERE username = ?",
      )
        .bind(MAX_FAILS, MAX_FAILS, now + LOCK_MS, name)
        .run();
    }
    return fail(401, "Wrong username or passphrase.");
  }
  if (acct.fails) await env.DB.prepare("UPDATE accounts SET fails = 0, locked_until = 0 WHERE username = ?").bind(name).run();
  return json({ token: await newSession(env.DB, name, device) });
}

async function getState(req, env, user) {
  const row = await env.DB.prepare("SELECT rev, blob, updated_at FROM state WHERE username = ?").bind(user).first();
  if (!row) return json({ rev: 0 });
  const since = Number(new URL(req.url).searchParams.get("since"));
  if (since && since === row.rev) return json({ rev: row.rev, unchanged: true });
  return json(row);
}

async function putState(req, env, user) {
  const { blob, base_rev } = await readBody(req);
  if (typeof blob !== "string" || !blob || blob.length > MAX_BLOB) return fail(400, "Bad state");
  const base = Number(base_rev) || 0;
  const now = Date.now();
  // Compare-and-swap on the revision, so two devices can't silently overwrite each other.
  const res =
    base === 0
      ? await env.DB.prepare("INSERT OR IGNORE INTO state (username, rev, blob, updated_at) VALUES (?, 1, ?, ?)").bind(user, blob, now).run()
      : await env.DB.prepare("UPDATE state SET rev = rev + 1, blob = ?, updated_at = ? WHERE username = ? AND rev = ?").bind(blob, now, user, base).run();
  if (res.meta.changes === 1) return json({ rev: base + 1 });
  const cur = await env.DB.prepare("SELECT rev, blob, updated_at FROM state WHERE username = ?").bind(user).first();
  return json({ error: "Out of date", ...cur }, 409);
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const { pathname } = new URL(req.url);
    try {
      if (pathname === "/v1/health") return json({ ok: true });
      if (pathname === "/v1/register" && req.method === "POST") return await register(req, env);
      if (pathname === "/v1/login" && req.method === "POST") return await login(req, env);

      const user = await authed(req, env.DB);
      if (!user) return fail(401, "Not signed in.");
      if (pathname === "/v1/logout" && req.method === "POST") {
        const token = req.headers.get("Authorization").slice(7);
        await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
        return json({ ok: true });
      }
      if (pathname === "/v1/state" && req.method === "GET") return await getState(req, env, user);
      if (pathname === "/v1/state" && req.method === "PUT") return await putState(req, env, user);
      return fail(404, "Not found");
    } catch (e) {
      return fail(e.status || 500, e.status ? e.message : "Server error");
    }
  },
};
