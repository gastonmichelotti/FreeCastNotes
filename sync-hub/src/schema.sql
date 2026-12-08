PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT,
  app_version TEXT,
  platform TEXT,
  last_seen_at_ms INTEGER,
  last_sync_at_ms INTEGER,
  last_cursor TEXT,
  last_error TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS files (
  workspace_id TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_by_device_id TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, path),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS change_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  path TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert','delete')),
  sha256 TEXT,
  size INTEGER,
  mtime_ms INTEGER NOT NULL,
  actor_device_id TEXT,
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conflicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  path TEXT NOT NULL,
  client_sha256 TEXT,
  server_sha256 TEXT,
  client_mtime_ms INTEGER,
  server_mtime_ms INTEGER,
  resolution TEXT NOT NULL CHECK (resolution IN ('client','server')),
  created_at_ms INTEGER NOT NULL,
  actor_device_id TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_files_workspace_mtime ON files(workspace_id, mtime_ms DESC);
CREATE INDEX IF NOT EXISTS idx_changelog_workspace_id ON change_log(workspace_id, id);
CREATE INDEX IF NOT EXISTS idx_devices_workspace ON devices(workspace_id);

CREATE TABLE IF NOT EXISTS hub_notes (
  workspace_id    TEXT    NOT NULL,
  path            TEXT    NOT NULL,
  slug            TEXT    NOT NULL,
  title           TEXT    NOT NULL DEFAULT '',
  visibility      TEXT    NOT NULL DEFAULT 'private'
                  CHECK (visibility IN ('public', 'unlisted', 'private')),
  edit_permission INTEGER NOT NULL DEFAULT 0,
  content_md      TEXT    NOT NULL DEFAULT '',
  published_at_ms INTEGER,
  updated_at_ms   INTEGER,
  PRIMARY KEY (workspace_id, path),
  FOREIGN KEY (workspace_id, path)
    REFERENCES files(workspace_id, path) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_hub_notes_slug ON hub_notes(slug);
CREATE INDEX IF NOT EXISTS idx_hub_notes_visibility ON hub_notes(visibility, workspace_id);

-- Agent interface (CLI / MCP) -------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_tokens (
  id              TEXT    PRIMARY KEY,
  name            TEXT    NOT NULL UNIQUE,
  token_hash      TEXT    NOT NULL UNIQUE,
  scope           TEXT    NOT NULL CHECK (scope IN ('read', 'write')),
  workspace_id    TEXT,
  created_at_ms   INTEGER NOT NULL,
  last_used_at_ms INTEGER,
  revoked_at_ms   INTEGER
);

CREATE TABLE IF NOT EXISTS agent_audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id      TEXT,
  agent_name    TEXT    NOT NULL,
  workspace_id  TEXT    NOT NULL,
  op            TEXT    NOT NULL,
  path          TEXT,
  note_id       TEXT,
  sha256        TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_audit_ws ON agent_audit(workspace_id, id);

-- Derived index of notes (rebuilt lazily from `files`; safe to drop).
CREATE TABLE IF NOT EXISTS notes_index (
  workspace_id TEXT    NOT NULL,
  path         TEXT    NOT NULL,
  note_id      TEXT,
  title        TEXT    NOT NULL DEFAULT '',
  tags_json    TEXT    NOT NULL DEFAULT '[]',
  pinned       INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT,
  updated_at   TEXT,
  size         INTEGER NOT NULL DEFAULT 0,
  sha256       TEXT    NOT NULL,
  mtime_ms     INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, path)
);
CREATE INDEX IF NOT EXISTS idx_notes_index_note_id ON notes_index(workspace_id, note_id);

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  title, body, tags,
  workspace_id UNINDEXED, path UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
