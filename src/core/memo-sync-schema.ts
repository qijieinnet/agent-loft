// Cross-device sync tables for built-in local memo vaults.
export const memoSyncSchema = `
CREATE TABLE IF NOT EXISTS memo_sync_account (
  user_id TEXT PRIMARY KEY,
  device TEXT NOT NULL,
  relay TEXT,
  link_id TEXT,
  cursor INTEGER NOT NULL DEFAULT 0,
  last_sync INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS memo_sync_doc (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  vault_key TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  hash TEXT,
  revision TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  content_type TEXT,
  vault_name TEXT,
  body BLOB,
  UNIQUE(user_id, vault_key, rel_path)
);
CREATE INDEX IF NOT EXISTS memo_sync_doc_feed ON memo_sync_doc (user_id, seq);

CREATE TABLE IF NOT EXISTS memo_sync_state (
  user_id TEXT NOT NULL,
  vault_key TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  hash TEXT,
  revision TEXT,
  mtime INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id, vault_key, rel_path)
);

CREATE TABLE IF NOT EXISTS memo_sync_receipt (
  user_id TEXT NOT NULL,
  device TEXT NOT NULL,
  op TEXT NOT NULL,
  PRIMARY KEY(user_id, device, op)
);

CREATE TABLE IF NOT EXISTS memo_sync_conflict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  vault_key TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  local_hash TEXT,
  remote_hash TEXT,
  remote_revision TEXT NOT NULL,
  local_body BLOB,
  remote_body BLOB,
  is_text INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, vault_key, rel_path)
);
CREATE TABLE IF NOT EXISTS memo_sync_route (
  user_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  vaults TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  last_sync INTEGER,
  error TEXT,
  PRIMARY KEY(user_id,link_id)
);
CREATE TABLE IF NOT EXISTS memo_sync_peer (
  user_id TEXT NOT NULL,
  device TEXT NOT NULL,
  pushed INTEGER,
  pulled INTEGER,
  cursor INTEGER,
  PRIMARY KEY(user_id,device)
);
CREATE TABLE IF NOT EXISTS memo_sync_skip (
  user_id TEXT NOT NULL,
  vault_key TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY(user_id,vault_key,rel_path)
);
`;

export const memoSyncTables = [
  "memo_sync_account", "memo_sync_doc", "memo_sync_state", "memo_sync_receipt",
  "memo_sync_conflict", "memo_sync_route", "memo_sync_peer", "memo_sync_skip",
] as const;
