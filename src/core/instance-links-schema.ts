// Cross-instance communication channel tables (per-account).
// Shared by memory-sync and any future cross-instance capability mounted under /api/services/*.
export const linksSchema = `
CREATE TABLE IF NOT EXISTS link_identity (
  user_id TEXT PRIMARY KEY,
  device TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS link_invite (
  user_id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS link_inbound (
  user_id TEXT NOT NULL,
  device TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  hash TEXT UNIQUE NOT NULL,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen INTEGER,
  PRIMARY KEY (user_id, device)
);
CREATE TABLE IF NOT EXISTS link_outbound (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  remote_device TEXT NOT NULL,
  token TEXT NOT NULL,
  scopes TEXT NOT NULL,
  access_client_id TEXT,
  access_client_secret TEXT,
  created_at INTEGER NOT NULL,
  last_used INTEGER,
  last_error TEXT,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, url)
);
`;
