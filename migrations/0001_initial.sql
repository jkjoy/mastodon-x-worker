CREATE TABLE sync_jobs (
  instance TEXT NOT NULL,
  status_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'sent', 'failed', 'uncertain')),
  owner TEXT NOT NULL,
  payload TEXT NOT NULL,
  x_ids TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (instance, status_id)
);

CREATE TABLE oauth_states (
  state TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE x_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  refresh_owner TEXT,
  x_user_id TEXT NOT NULL,
  x_username TEXT NOT NULL
);
