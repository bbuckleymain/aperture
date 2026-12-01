CREATE TABLE IF NOT EXISTS accounts (
  username   TEXT PRIMARY KEY,
  auth_salt  TEXT NOT NULL,
  auth_hash  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  fails      INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  username   TEXT NOT NULL,
  device     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(username);
CREATE TABLE IF NOT EXISTS state (
  username   TEXT PRIMARY KEY,
  rev        INTEGER NOT NULL,
  blob       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
