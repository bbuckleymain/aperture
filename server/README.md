# Aperture sync server

Stores your progress so the desktop and phone apps stay in step, without any computer of yours running. One Cloudflare Worker plus one D1 database. The free plan is plenty for a single user.

Your data is encrypted in the app with a key made from your passphrase. The server only holds ciphertext and a hash of a separate login secret, so it can't read your library, addons or Simkl token. The flip side: **there is no password reset.** Lose the passphrase and the synced copy is unreadable (each device keeps its own local copy).

## Deploy (once, about five minutes)

You need a free Cloudflare account and Node (for `wrangler`).

```sh
cd server
npm install
npx wrangler login
npx wrangler d1 create aperture-sync      # prints a database_id
```

Paste that `database_id` into the existing `[[d1_databases]]` block in `wrangler.toml` (keep `binding = "DB"`). If wrangler offers to add the binding for you, say no: it would add a second block with a different binding name. Then:

```sh
npm run db:init                           # creates the tables (wrangler d1 execute ... --remote)
npm run deploy                            # prints https://aperture-sync.<you>.workers.dev
npx wrangler secret put SIGNUP_CODE       # pick any code; needed to create the account
```

Then in Aperture: **Settings → Account → Create account**, with that URL, a username, a long passphrase and your sign-up code. On the phone, choose **Sign in** with the same details.

Without `SIGNUP_CODE` set, nobody can register. After you've made your account you can delete the secret to close sign-ups for good: `npx wrangler secret delete SIGNUP_CODE`.

## How it behaves

- Each device remembers the state at its last sync. On the next sync it merges "what I changed" with "what the other device changed", so watching different titles on two devices keeps both. For the same episode the newer position wins.
- Updates are compare-and-swap on a revision number; a device that is behind merges and retries instead of overwriting.
- Synced: library, shelves, progress, watched, addons, playback and theme choices, Simkl login. Not synced: download folder, player engine, display size.
- Eight wrong passphrases lock an account for 15 minutes. Tokens are stored hashed; **Sign out** revokes that device's token.

## API

| | |
|---|---|
| `POST /v1/register` | `{username, auth, code}` → `{token}` |
| `POST /v1/login` | `{username, auth}` → `{token}` |
| `GET /v1/state?since=REV` | `{rev, blob, updated_at}` or `{rev, unchanged: true}` |
| `PUT /v1/state` | `{blob, base_rev}` → `{rev}`, or `409` with the current state |
| `POST /v1/logout` | revoke this token |

Tests: `bun test server/test` (runs the real client against the Worker with D1 faked by SQLite).
