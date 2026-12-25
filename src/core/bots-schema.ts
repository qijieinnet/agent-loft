// Bot 核心数据表：bots、bot_members、bot_notebooks、bot_triggers、bot_events。
// 遵循 instance-links-schema.ts / memory-sync-schema.ts 的拆表方式，由 db.ts 统一初始化。

export const botsSchema = `
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expert_id TEXT NOT NULL,
  engine TEXT,
  tools_cfg TEXT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  avatar TEXT,
  soul TEXT NOT NULL DEFAULT '',
  main_conv_key TEXT NOT NULL,
  shared_conv_key TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  scout_agent TEXT,
  scout_model TEXT,
  notify_policy TEXT NOT NULL DEFAULT '{}',
  heartbeat_cfg TEXT NOT NULL DEFAULT '{}',
  auto_rollover_cfg TEXT NOT NULL DEFAULT '{}',
  automation_cfg TEXT NOT NULL DEFAULT '{}',
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bots_owner ON bots (owner, archived_at);
CREATE INDEX IF NOT EXISTS bots_main_conv ON bots (main_conv_key);
CREATE INDEX IF NOT EXISTS bots_shared_conv ON bots (shared_conv_key);

CREATE TABLE IF NOT EXISTS bot_members (
  bot_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  dm_conv_key TEXT,
  notify_policy TEXT NOT NULL DEFAULT '{}',
  tools_cfg TEXT,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, user_id)
);
CREATE INDEX IF NOT EXISTS bot_members_user ON bot_members (user_id, bot_id);
CREATE INDEX IF NOT EXISTS bot_members_dm ON bot_members (dm_conv_key);

CREATE TABLE IF NOT EXISTS bot_notebooks (
  bot_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'user',
  PRIMARY KEY (bot_id, user_id)
);
CREATE INDEX IF NOT EXISTS bot_notebooks_user ON bot_notebooks (user_id, bot_id);

CREATE TABLE IF NOT EXISTS bot_triggers (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  secret_hash TEXT,
  mode TEXT NOT NULL DEFAULT 'notify_direct',
  severity TEXT NOT NULL DEFAULT 'normal',
  cursor_state TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  last_seen_at INTEGER,
  last_triggered_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_triggers_bot ON bot_triggers (bot_id, enabled);
CREATE INDEX IF NOT EXISTS bot_triggers_kind ON bot_triggers (kind, enabled);

CREATE TABLE IF NOT EXISTS bot_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload TEXT,
  analysis_conv_key TEXT,
  delivery_state TEXT NOT NULL DEFAULT '{}',
  lease_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (trigger_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS bot_events_bot ON bot_events (bot_id, id DESC);
CREATE INDEX IF NOT EXISTS bot_events_pending ON bot_events (status, lease_until, id);

CREATE TABLE IF NOT EXISTS bot_deferred_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  conv_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_deferred_user ON bot_deferred_notices (user_id, bot_id, id);

CREATE TABLE IF NOT EXISTS bot_requests (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  conv_key TEXT NOT NULL,
  owner TEXT NOT NULL,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link_url TEXT,
  options_json TEXT,
  multi_select INTEGER NOT NULL DEFAULT 0,
  answer_text TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  closed_at INTEGER,
  closed_by TEXT
);
CREATE INDEX IF NOT EXISTS bot_requests_bot ON bot_requests (bot_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_requests_owner ON bot_requests (owner, state, created_at DESC);

CREATE TABLE IF NOT EXISTS bot_activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  conv_key TEXT,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT,
  outcome TEXT NOT NULL DEFAULT 'ok',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_activities_bot ON bot_activities (bot_id, id DESC);
`;

export const LEGACY_BOT_CLEANUP_MIGRATION = "cleanup-legacy-web-bot-tables-v1";

export const LEGACY_BOT_DROP_SQL = `
DROP TABLE IF EXISTS bot_reminders;
DROP TABLE IF EXISTS bot_reminder_actions;
DROP TABLE IF EXISTS bot_notice_events;
DROP TABLE IF EXISTS bot_notice_devices;
DROP TABLE IF EXISTS bot_inbox;
DROP TABLE IF EXISTS bot_device_reads;
`;
