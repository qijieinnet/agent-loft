// 本地数据库：data/agent-loft.db（SQLite，用 Node 自带的 node:sqlite）。
//
// 放在这里的是会越用越多、或者好几个进程都要写的：会话（conversations）、会话归属（session_owners）、
// 聊天记录索引（history / history_meta）、每轮回复的脚注（footers）、用量（usage_sessions / usage_daily）、
// 每个人的记忆（memory 存设置和「关于我」，memory_items 存条目，memory_log 存改动记录，
// memory_summaries 存摘要）、资料库里的文件索引（files，文件本身还在上传目录里，见 library.ts）。
// 设置、用户、专家这类小配置还是 JSON 文件，方便直接打开看、手改。
//
// 主进程和每个会话的记忆工具子进程（mcp/memory-server.ts）会同时打开它：WAL 模式下读不挡写，
// 写和写之间由 busy_timeout 排队。
//
// 升级前的 JSON 第一次打开时导入（见 importLegacy），导入的那个文件改名成 .imported 留作备份。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { dataDir, readJson } from "../home.js";

import { ftsIndexText } from "./fts.js";
import { linksSchema } from "./instance-links-schema.js";
import { syncSchema } from "./memory-sync-schema.js";
import { syncV2Schema } from "./memory-sync-scopes-schema.js";
import { memoSyncSchema } from "./memo-sync-schema.js";
import { botsSchema, LEGACY_BOT_CLEANUP_MIGRATION, LEGACY_BOT_DROP_SQL } from "./bots-schema.js";
import { botChannelsSchema } from "./bot-channels-schema.js";
import { convMessagesSchema } from "./conv-messages.js";

export const dbPath = path.join(dataDir, "agent-loft.db");

/**
 * node:sqlite 在 Node 22 上还挂着「实验性」：加载时打一行 ExperimentalWarning。
 * 每个记忆工具子进程都会打一遍，看着像出错了，只把这一条吞掉。
 */
function loadSqlite(): typeof import("node:sqlite") {
  const emit = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const message = typeof warning === "string" ? warning : warning?.message;
    if (/SQLite/i.test(message ?? "")) return;
    return (emit as (...a: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    // 22.13 之前要加 --experimental-sqlite 才有，22.3 之前连 getBuiltinModule 都没有
    const mod = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!mod) throw new Error(`agent-loft 需要 Node.js 22.13 以上（现在是 ${process.version}），请升级 Node.js`);
    return mod;
  } finally {
    process.emitWarning = emit;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS device_sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_name TEXT NOT NULL, platform TEXT NOT NULL,
  access_token_hash TEXT NOT NULL UNIQUE, refresh_token_hash TEXT NOT NULL UNIQUE,
  access_expires_at INTEGER NOT NULL, refresh_expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, revoked_at INTEGER, ip TEXT, user_agent TEXT
);
CREATE TABLE IF NOT EXISTS device_refresh_history (
  token_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS client_idempotency (
  user_id TEXT NOT NULL, scope_key TEXT NOT NULL, client_msg_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('accepted', 'completed')), result_json TEXT, created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, scope_key, client_msg_id)
);

CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS memo_scans (
  owner TEXT NOT NULL, source TEXT NOT NULL, success INTEGER NOT NULL, PRIMARY KEY(owner,source)
);
CREATE TABLE IF NOT EXISTS memo_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, source TEXT NOT NULL, path TEXT NOT NULL,
  version TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(owner,source,path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS memo_fts USING fts5(path, body, content='', contentless_delete=1, tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS memo_documents_delete AFTER DELETE ON memo_documents BEGIN
  DELETE FROM memo_fts WHERE rowid = old.id;
END;

CREATE TABLE IF NOT EXISTS memo_versions (
  id INTEGER PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL, path TEXT NOT NULL,
  at INTEGER NOT NULL, digest TEXT NOT NULL, content BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS memo_versions_file ON memo_versions (owner, source, path, id);

CREATE TABLE IF NOT EXISTS conversations (
  key TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

-- 保留 0.2.122 创建的私人会话的历史归属。
CREATE TABLE IF NOT EXISTS assistant_sessions (session_id TEXT PRIMARY KEY, owner TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS session_owners (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  conv_key TEXT NOT NULL,
  agent TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL,
  msg_id TEXT
);
CREATE INDEX IF NOT EXISTS history_user ON history (user_id, id);
CREATE INDEX IF NOT EXISTS history_user_conv ON history (user_id, conv_key);
-- 查「每段对话最后一句是什么时候」只走这个索引，不用读正文（见 chat-history.ts 的 pendingConversations）
CREATE INDEX IF NOT EXISTS history_user_conv_ts ON history (user_id, conv_key, ts);

-- 聊天记录的全文索引：只存索引不存原文（原文在 history 里），rowid 就是 history.id。
-- 写入时不碰它，搜索和启动时按 index_state 里的进度补上（见 chat-history.ts 的 syncHistoryIndex）
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(text, content='', contentless_delete=1, tokenize='unicode61');
CREATE TABLE IF NOT EXISTS index_state (name TEXT PRIMARY KEY, upto INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS search_stats (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  searches INTEGER NOT NULL,
  empty INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS history_meta (
  user_id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agy_questions (
  owner TEXT NOT NULL, session_id TEXT NOT NULL, tool_id TEXT NOT NULL, card TEXT NOT NULL,
  PRIMARY KEY (owner, session_id, tool_id)
);

CREATE TABLE IF NOT EXISTS quota_cache (
  agent TEXT PRIMARY KEY,
  cache_key TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_catalog_cache (
  agent TEXT PRIMARY KEY,
  cache_key TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS footers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  tail TEXT NOT NULL,
  footer TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS footers_session ON footers (session_id, id);

CREATE TABLE IF NOT EXISTS turn_changes (
  id TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  before_tree TEXT NOT NULL,
  after_tree TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS turn_changes_root ON turn_changes (root, at);

CREATE TABLE IF NOT EXISTS usage_sessions (
  session_id TEXT PRIMARY KEY,
  input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL, reasoning INTEGER NOT NULL, cost_usd REAL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT NOT NULL, owner TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
  input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL, reasoning INTEGER NOT NULL, cost_usd REAL,
  PRIMARY KEY (day, owner, agent, model)
);

CREATE TABLE IF NOT EXISTS memory (
  user_id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_items (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  tier TEXT NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  observed_at INTEGER,
  valid_until INTEGER,
  source_conv TEXT,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS memory_items_live ON memory_items (user_id, deleted_at, tier);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(text, content='', contentless_delete=1, tokenize='unicode61');

CREATE TABLE IF NOT EXISTS memory_profiles (
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 0,
  source_item_ids TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'auto',
  last_synthesized_at INTEGER,
  PRIMARY KEY (scope_type, scope_id)
);
CREATE INDEX IF NOT EXISTS memory_profiles_owner ON memory_profiles (owner_id, scope_type);

CREATE TABLE IF NOT EXISTS memory_profile_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  content TEXT NOT NULL,
  actor TEXT NOT NULL,
  note TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_profile_revisions_scope ON memory_profile_revisions (scope_type, scope_id, id DESC);

CREATE TABLE IF NOT EXISTS memory_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  old_text TEXT,
  new_text TEXT,
  old_tier TEXT,
  new_tier TEXT,
  conv_key TEXT,
  note TEXT,
  at INTEGER NOT NULL,
  undone_at INTEGER
);
CREATE INDEX IF NOT EXISTS memory_log_user ON memory_log (user_id, id);
CREATE INDEX IF NOT EXISTS memory_log_item ON memory_log (user_id, item_id);

CREATE TABLE IF NOT EXISTS memory_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  project TEXT,
  from_ts INTEGER NOT NULL,
  to_ts INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, kind, scope)
);
CREATE INDEX IF NOT EXISTS memory_summaries_time ON memory_summaries (user_id, kind, to_ts);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_summaries_fts USING fts5(text, content='', contentless_delete=1, tokenize='unicode61');

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  conv_key TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER NOT NULL,
  source TEXT NOT NULL,
  origin TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_owner ON files (owner, created_at);
CREATE INDEX IF NOT EXISTS files_conv ON files (conv_key);
CREATE INDEX IF NOT EXISTS files_origin ON files (origin);
`;

let db: DatabaseSync | null = null;

export function database(): DatabaseSync {
  if (db) return db;
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const fresh = !fs.existsSync(dbPath);
  const { DatabaseSync } = loadSqlite();
  const opened = new DatabaseSync(dbPath);
  if (fresh) fs.chmodSync(dbPath, 0o600);
  opened.exec("PRAGMA busy_timeout = 5000");
  opened.exec("PRAGMA journal_mode = WAL");
  opened.exec("PRAGMA synchronous = NORMAL");
  opened.exec(SCHEMA);
  const historyColumns = opened.prepare("PRAGMA table_info(history)").all();
  if (!historyColumns.some(c => c.name === "source_order")) {
    try {
      opened.exec("ALTER TABLE history ADD COLUMN source_order INTEGER");
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  opened.exec("CREATE INDEX IF NOT EXISTS history_source_order ON history(user_id,conv_key,coalesce(source_order,id))");
  opened.exec(linksSchema);
  opened.exec(convMessagesSchema);
  opened.exec("CREATE INDEX IF NOT EXISTS device_sessions_user ON device_sessions(user_id)");
  opened.exec("CREATE INDEX IF NOT EXISTS device_refresh_history_device ON device_refresh_history(device_id)");
  opened.exec("CREATE INDEX IF NOT EXISTS client_idempotency_created ON client_idempotency(created_at)");
  opened.exec(botsSchema);
  opened.exec(botChannelsSchema);
  const taskColumns = opened.prepare("PRAGMA table_info(bot_channel_tasks)").all();
  if (!taskColumns.some(c => c.name === "continuation_json")) {
    try {
      opened.exec("ALTER TABLE bot_channel_tasks ADD COLUMN continuation_json TEXT");
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  const channelColumns = opened.prepare("PRAGMA table_info(bot_channel_messages)").all();
  for (const [col, type] of [
    ["quote_text", "TEXT"],
    ["collaboration_json", "TEXT"],
    ["intro_length", "INTEGER"],
    ["topic_id", "TEXT"],
    ["engine", "TEXT"],
    ["model", "TEXT"],
  ] as const) {
    if (channelColumns.some(c => c.name === col)) continue;
    try {
      opened.exec(`ALTER TABLE bot_channel_messages ADD COLUMN ${col} ${type}`);
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  opened.exec("CREATE INDEX IF NOT EXISTS bot_channel_messages_topic ON bot_channel_messages(channel_id, topic_id, status, seq)");
  // 话题分页与未读统计不限定 status，需要按话题直接定位 seq。
  opened.exec("CREATE INDEX IF NOT EXISTS bot_channel_messages_topic_seq ON bot_channel_messages(channel_id, topic_id, seq)");
  const engineCursorColumns = opened.prepare("PRAGMA table_info(bot_channel_bot_engines)").all() as { name: string }[];
  for (const [col, def] of [
    ["notebook_rev", "INTEGER NOT NULL DEFAULT 0"],
    ["memory_sig", "TEXT NOT NULL DEFAULT ''"],
  ] as const) {
    if (engineCursorColumns.some((c) => c.name === col)) continue;
    try {
      opened.exec(`ALTER TABLE bot_channel_bot_engines ADD COLUMN ${col} ${def}`);
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  opened.exec(memoSyncSchema);
  const memoDocColumns = opened.prepare("PRAGMA table_info(memo_documents)").all() as { name: string }[];
  for (const [col, def] of [
    ["fingerprint", "TEXT"],
    ["mtime", "INTEGER"],
    ["tags", "TEXT"],
    ["links", "TEXT"],
    ["tasks", "TEXT"],
  ] as const) {
    if (!memoDocColumns.some((c) => c.name === col)) {
      try {
        opened.exec(`ALTER TABLE memo_documents ADD COLUMN ${col} ${def}`);
      } catch (err) {
        if (!/duplicate column/i.test(String(err))) throw err;
      }
    }
  }
  const memoVersionColumns = opened.prepare("PRAGMA table_info(memo_versions)").all() as { name: string }[];
  if (!memoVersionColumns.some((c) => c.name === "actor")) {
    try {
      opened.exec("ALTER TABLE memo_versions ADD COLUMN actor TEXT");
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  // 升级旧库 bots 表：补充简介、自动上下文滚存与本地脚本自动化配置列
  const botColumns = opened.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
  if (!botColumns.some((c) => c.name === "description")) {
    try {
      opened.exec("ALTER TABLE bots ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  for (const col of ["auto_rollover_cfg", "automation_cfg"] as const) {
    if (!botColumns.some((c) => c.name === col)) {
      try {
        opened.exec(`ALTER TABLE bots ADD COLUMN ${col} TEXT NOT NULL DEFAULT '{}'`);
      } catch (err) {
        if (!/duplicate column/i.test(String(err))) throw err;
      }
    }
  }
  for (const col of ["engine", "tools_cfg"]) {
    if (botColumns.some(c => c.name === col)) continue;
    try {
      opened.exec(`ALTER TABLE bots ADD COLUMN ${col} TEXT`);
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  if (!botColumns.some((c) => c.name === "commands_json")) {
    try {
      opened.exec("ALTER TABLE bots ADD COLUMN commands_json TEXT NOT NULL DEFAULT '[]'");
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  const botChannelColumns = opened.prepare("PRAGMA table_info(bot_channels)").all() as { name: string }[];
  if (botChannelColumns.length > 0 && !botChannelColumns.some((c) => c.name === "commands_json")) {
    try {
      opened.exec("ALTER TABLE bot_channels ADD COLUMN commands_json TEXT NOT NULL DEFAULT '[]'");
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  const botMemberColumns = opened.prepare("PRAGMA table_info(bot_members)").all() as { name: string }[];
  if (!botMemberColumns.some((c) => c.name === "tools_cfg")) {
    try {
      opened.exec("ALTER TABLE bot_members ADD COLUMN tools_cfg TEXT");
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  // 升级旧库 bot_notebooks：由单 Bot 单份升级为按 (bot_id, user_id) 成员隔离，原记录平滑归属给 Bot 所有者
  const botNotebookColumns = opened.prepare("PRAGMA table_info(bot_notebooks)").all() as { name: string }[];
  if (botNotebookColumns.length > 0 && !botNotebookColumns.some((c) => c.name === "user_id")) {
    opened.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE bot_notebooks RENAME TO bot_notebooks_legacy;
      CREATE TABLE bot_notebooks (
        bot_id TEXT NOT NULL,
        user_id TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        rev INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL DEFAULT 'user',
        PRIMARY KEY (bot_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS bot_notebooks_user ON bot_notebooks (user_id, bot_id);
      INSERT OR REPLACE INTO bot_notebooks (bot_id, user_id, content, rev, updated_at, updated_by)
      SELECT n.bot_id, COALESCE(b.owner, ''), n.content, n.rev, n.updated_at, n.updated_by
      FROM bot_notebooks_legacy n
      LEFT JOIN bots b ON b.id = n.bot_id;
      DROP TABLE bot_notebooks_legacy;
      COMMIT;
    `);
  }
  opened.exec("CREATE INDEX IF NOT EXISTS bot_notebooks_user ON bot_notebooks (user_id, bot_id)");
  // 内置标识本身就是引擎 ID；旧自定义专家由所有者在设置中切换。
  if (!opened.prepare("SELECT 1 FROM migrations WHERE name = 'bot-engine-binding'").get()) {
    opened.exec("UPDATE bots SET engine = expert_id WHERE engine IS NULL AND expert_id IN ('claude','codex','workbuddy','pi','dsh','agy','trae')");
    opened.prepare("INSERT OR IGNORE INTO migrations (name, at) VALUES ('bot-engine-binding', ?)").run(Date.now());
  }
  // 共享 Bot 已全面改为纯各自私聊，清理老库遗留的 shared_conv_key，彻底移除「共享对话」入口
  if (!opened.prepare("SELECT 1 FROM migrations WHERE name = 'bot-clear-shared-conv-v1'").get()) {
    opened.exec("UPDATE bots SET shared_conv_key = NULL WHERE shared_conv_key IS NOT NULL");
    opened.prepare("INSERT OR IGNORE INTO migrations (name, at) VALUES ('bot-clear-shared-conv-v1', ?)").run(Date.now());
  }
  // 一次性清理 v0.2.145 移除 Web Bot 时遗留的废弃表
  if (!opened.prepare("SELECT 1 FROM migrations WHERE name = ?").get(LEGACY_BOT_CLEANUP_MIGRATION)) {
    opened.exec(LEGACY_BOT_DROP_SQL);
    opened.prepare("INSERT OR IGNORE INTO migrations (name, at) VALUES (?, ?)").run(LEGACY_BOT_CLEANUP_MIGRATION, Date.now());
  }
  // 记忆条目支持统一作用域（user / bot / channel）、语义类型、多源证据链与综合时间
  const memoryItemColumns = opened.prepare("PRAGMA table_info(memory_items)").all() as { name: string }[];
  for (const [col, def] of [
    ["bot_id", "TEXT"],
    ["scope_type", "TEXT NOT NULL DEFAULT 'user'"],
    ["scope_id", "TEXT NOT NULL DEFAULT ''"],
    ["kind", "TEXT NOT NULL DEFAULT 'fact'"],
    ["evidence_json", "TEXT"],
    ["synthesized_at", "INTEGER"],
  ] as const) {
    if (memoryItemColumns.some((c) => c.name === col)) continue;
    try {
      opened.exec(`ALTER TABLE memory_items ADD COLUMN ${col} ${def}`);
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  opened.exec("CREATE INDEX IF NOT EXISTS memory_items_bot ON memory_items (user_id, bot_id, deleted_at, tier)");
  opened.exec("CREATE INDEX IF NOT EXISTS memory_items_scope ON memory_items (scope_type, scope_id, deleted_at, tier)");
  installMemoryUnifiedScope(opened);
  installMemorySync(opened);
  const syncAccountColumns = opened.prepare("PRAGMA table_info(sync_account)").all() as { name: string }[];
  for (const [col, def] of [
    ["link_id", "TEXT"],
    ["v2_cursor", "INTEGER NOT NULL DEFAULT 0"],
    ["v2_supported", "INTEGER NOT NULL DEFAULT 1"],
  ] as const) {
    if (syncAccountColumns.some((c) => c.name === col)) continue;
    try {
      opened.exec(`ALTER TABLE sync_account ADD COLUMN ${col} ${def}`);
    } catch (err) {
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  opened.exec(syncV2Schema);
  migrateLegacySyncToLinks(opened);
  // 旧库的 footers 表还没有这一列（列表里每轮改动的摘要，JSON）。老版本读写时不看它，降级也没事
  const footerColumns = opened.prepare("PRAGMA table_info(footers)").all() as { name: string }[];
  if (!footerColumns.some((c) => c.name === "changes")) {
    try {
      opened.exec("ALTER TABLE footers ADD COLUMN changes TEXT");
    } catch (err) {
      // 另一个进程（服务和命令行同时打开）刚加好了
      if (!/duplicate column/i.test(String(err))) throw err;
    }
  }
  db = opened;
  importLegacy(opened);
  return opened;
}

/** 一次性幂等迁移：补齐 scope_type/scope_id/evidence_json，将 bot_channel_memories 迁入统一表，并构建 memory_items_fts。 */
function installMemoryUnifiedScope(d: DatabaseSync): void {
  const name = "memory-unified-scope-v1";
  const migrated = d.prepare("SELECT 1 FROM migrations WHERE name = ?");
  if (migrated.get(name)) return;
  d.exec("BEGIN IMMEDIATE");
  try {
    if (!migrated.get(name)) {
      d.exec("UPDATE memory_items SET scope_type = 'user', scope_id = user_id WHERE bot_id IS NULL AND (scope_id = '' OR scope_type IS NULL)");
      d.exec("UPDATE memory_items SET scope_type = 'bot', scope_id = bot_id WHERE bot_id IS NOT NULL AND (scope_id = '' OR scope_type != 'bot')");
      // 回填已有 source_conv 为单条 evidence_json
      const withConv = d
        .prepare("SELECT user_id, id, source_conv, created_at FROM memory_items WHERE source_conv IS NOT NULL AND evidence_json IS NULL")
        .all() as { user_id: string; id: string; source_conv: string; created_at: number }[];
      const setEv = d.prepare("UPDATE memory_items SET evidence_json = ? WHERE user_id = ? AND id = ?");
      for (const r of withConv) {
        setEv.run(JSON.stringify([{ convKey: r.source_conv, at: r.created_at || Date.now() }]), r.user_id, r.id);
      }
      // 迁移 bot_channel_memories 至 memory_items（保留原 cmem_ id，幂等不覆盖）
      const chRows = d
        .prepare(
          `SELECT m.id, m.channel_id, m.text, m.origin, m.author_id, m.created_at, m.updated_at, c.owner
           FROM bot_channel_memories m JOIN bot_channels c ON c.id = m.channel_id`,
        )
        .all() as {
          id: string;
          channel_id: string;
          text: string;
          origin: string;
          author_id: string;
          created_at: number;
          updated_at: number;
          owner: string;
        }[];
      const insertCh = d.prepare(
        `INSERT OR IGNORE INTO memory_items
          (user_id, id, text, source, tier, locked, created_at, updated_at, last_used_at, observed_at, valid_until, source_conv, bot_id, deleted_at, scope_type, scope_id, kind, evidence_json, synthesized_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 'channel', ?, 'fact', NULL, NULL)`,
      );
      for (const r of chRows) {
        insertCh.run(
          r.owner,
          r.id,
          r.text,
          r.origin === "agent" ? "agent" : "user",
          r.origin === "manual" ? 1 : 0,
          r.created_at,
          r.updated_at,
          r.channel_id,
        );
      }
      // 构建 memory_items_fts 全文索引
      d.exec("INSERT INTO memory_items_fts(memory_items_fts) VALUES('delete-all')");
      const liveRows = d
        .prepare("SELECT rowid, text FROM memory_items WHERE deleted_at IS NULL")
        .all() as { rowid: number; text: string }[];
      const insertFts = d.prepare("INSERT INTO memory_items_fts(rowid, text) VALUES (?, ?)");
      for (const r of liveRows) {
        const indexed = ftsIndexText(r.text);
        if (indexed.trim()) insertFts.run(r.rowid, indexed);
      }
      d.prepare("INSERT INTO migrations (name, at) VALUES (?, ?)").run(name, Date.now());
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

/** 旧触发器也会登记 Bot 或群组条目。等 scope_type / bot_id 就绪后，原子替换触发器并清掉可追溯的队列和中继快照。 */
function installMemorySync(d: DatabaseSync): void {
  const legacyName = "memory-sync-global-items";
  const name = "memory-sync-scope-v2";
  const migrated = d.prepare("SELECT 1 FROM migrations WHERE name = ?");
  if (migrated.get(legacyName) && migrated.get(name)) {
    d.exec(syncSchema);
    return;
  }
  d.exec("BEGIN IMMEDIATE");
  try {
    if (!migrated.get(legacyName) || !migrated.get(name)) {
      d.exec(`DROP TRIGGER IF EXISTS sync_item_INSERT;
              DROP TRIGGER IF EXISTS sync_item_UPDATE;
              DROP TRIGGER IF EXISTS sync_item_DELETE;`);
      d.exec(syncSchema);
      // sync_map 要最后删。local_key 已置空的全局删除标记仍须发给对端。
      for (const table of ["sync_dirty", "sync_flight", "sync_doc", "sync_map"]) {
        d.exec(`DELETE FROM ${table} WHERE (user_id, gid) IN (
          SELECT m.user_id, m.gid FROM sync_map m JOIN memory_items i ON i.user_id=m.user_id AND i.id=m.local_key
          WHERE m.kind='item' AND (i.scope_type != 'user' OR i.bot_id IS NOT NULL)
        )`);
      }
      const now = Date.now();
      d.prepare("INSERT OR IGNORE INTO migrations (name, at) VALUES (?, ?)").run(legacyName, now);
      d.prepare("INSERT OR IGNORE INTO migrations (name, at) VALUES (?, ?)").run(name, now);
    }
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

/** memory 表里哪些行还带着老格式的条目。坏掉的 JSON 不能让 json_type 抛错：一行坏数据不该让服务起不来 */
export const LEGACY_MEMORY_ITEMS = "CASE WHEN json_valid(data) THEN json_type(data, '$.items') END = 'array'";

/** 「记忆改成默认关」的升级迁移跑过了（见 memory.ts 的 migrateMemoryDefault） */
export const MEMORY_DEFAULT_OFF = "memory-default-off";

/** 预编译的语句按 SQL 缓存：同一句反复执行不用每次重新解析 */
const statements = new Map<string, StatementSync>();

export function sql(text: string): StatementSync {
  let stmt = statements.get(text);
  if (!stmt) {
    stmt = database().prepare(text);
    // FTS5 批量删除会把超过 2^53 的内部行号留在连接上。即便是下一条 UPDATE，
    // run() 也会返回 lastInsertRowid。仅让无结果集的写入用 bigint，保留查询的 number 类型。
    if (/^\s*(?:INSERT|REPLACE|UPDATE|DELETE)\b/i.test(text) && !/\bRETURNING\b/i.test(text)) stmt.setReadBigInts(true);
    statements.set(text, stmt);
  }
  return stmt;
}

let depth = 0;

/**
 * 事务。BEGIN IMMEDIATE：一开始就拿写锁，别的进程在 busy_timeout 里排队，不会读到一半被改。
 * 事务里再开事务就并进外面那个。
 */
export function transaction<T>(fn: () => T): T {
  if (depth > 0) return fn();
  const d = database();
  d.exec("BEGIN IMMEDIATE");
  depth++;
  try {
    const out = fn();
    d.exec("COMMIT");
    return out;
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  } finally {
    depth--;
  }
}

/** 测试用：关掉连接，下次 database() 重新打开 */
export function closeDatabaseForTest(): void {
  statements.clear();
  db?.close();
  db = null;
}

/** 以只读模式打开外部 SQLite 库（用于直读引擎本地会话库，不打 ExperimentalWarning，不改动原库）。 */
export function openReadOnlyDatabase(file: string): DatabaseSync | undefined {
  if (!fs.existsSync(file)) return undefined;
  try {
    const { DatabaseSync } = loadSqlite();
    const opened = new DatabaseSync(file, { readOnly: true });
    try {
      opened.exec("PRAGMA busy_timeout = 1000");
    } catch {
      // 只读连接在部分环境下可能拒绝执行 pragma，忽略即可
    }
    return opened;
  } catch {
    return undefined;
  }
}

// ---------- 导入升级前的 JSON ----------
//
// 每个文件导入一次：导入和「导入过了」的标记在同一个事务里，中途崩了下次重来不会重复。
// 两个进程同时打开时，后拿到写锁的那个看到标记就跳过。导入完把文件改名留作备份。

type LegacyImport = { name: string; files: () => string[]; run: (d: DatabaseSync, file: string) => number };

const historyDir = path.join(dataDir, "history");
const memoryDir = path.join(dataDir, "memory");

const n0 = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
type LegacyTotals = { input?: number; cacheRead?: number; cacheWrite?: number; output?: number; reasoning?: number; costUsd?: number };
const legacyTotals = (t: LegacyTotals) => [n0(t.input), n0(t.cacheRead), n0(t.cacheWrite), n0(t.output), n0(t.reasoning), n0(t.costUsd) || null] as const;

const LEGACY: LegacyImport[] = [
  {
    name: "conversations.json",
    files: () => [path.join(dataDir, "conversations.json")],
    run(d, file) {
      const all = readJson<Record<string, { key?: string }>>(file, {});
      const insert = d.prepare("INSERT OR REPLACE INTO conversations (key, data) VALUES (?, ?)");
      let n = 0;
      for (const [key, conv] of Object.entries(all)) {
        if (!conv || typeof conv !== "object") continue;
        insert.run(key, JSON.stringify({ ...conv, key }));
        n++;
      }
      return n;
    },
  },
  {
    name: "session-owners.json",
    files: () => [path.join(dataDir, "session-owners.json")],
    run(d, file) {
      const all = readJson<Record<string, string>>(file, {});
      const insert = d.prepare("INSERT OR IGNORE INTO session_owners (session_id, user_id) VALUES (?, ?)");
      let n = 0;
      for (const [sessionId, userId] of Object.entries(all)) {
        if (typeof userId !== "string") continue;
        insert.run(sessionId, userId);
        n++;
      }
      return n;
    },
  },
  {
    name: "footers.json",
    files: () => [path.join(dataDir, "footers.json")],
    run(d, file) {
      const all = readJson<Record<string, { at?: number; entries?: { t?: string; f?: string }[] }>>(file, {});
      const insert = d.prepare("INSERT INTO footers (session_id, tail, footer, at) VALUES (?, ?, ?, ?)");
      let n = 0;
      for (const [sessionId, slot] of Object.entries(all)) {
        for (const e of slot?.entries ?? []) {
          if (typeof e?.t !== "string" || typeof e.f !== "string") continue;
          insert.run(sessionId, e.t, e.f, Number(slot.at) || 0);
          n++;
        }
      }
      return n;
    },
  },
  {
    name: "usage.json",
    files: () => [path.join(dataDir, "usage.json")],
    run(d, file) {
      const all = readJson<Record<string, LegacyTotals & { at?: number }>>(file, {});
      const insert = d.prepare(
        "INSERT OR REPLACE INTO usage_sessions (session_id, input, cache_read, cache_write, output, reasoning, cost_usd, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let n = 0;
      for (const [sessionId, t] of Object.entries(all)) {
        if (!t || typeof t !== "object") continue;
        insert.run(sessionId, ...legacyTotals(t), Number(t.at) || 0);
        n++;
      }
      return n;
    },
  },
  {
    // 日期 →「owner\tagent\tmodel」→ 合计
    name: "usage-daily.json",
    files: () => [path.join(dataDir, "usage-daily.json")],
    run(d, file) {
      const all = readJson<Record<string, Record<string, LegacyTotals>>>(file, {});
      const insert = d.prepare(
        "INSERT OR REPLACE INTO usage_daily (day, owner, agent, model, input, cache_read, cache_write, output, reasoning, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      let n = 0;
      for (const [day, buckets] of Object.entries(all)) {
        for (const [k, t] of Object.entries(buckets ?? {})) {
          if (!t || typeof t !== "object") continue;
          const [owner = "", agent = "", model = ""] = k.split("\t");
          insert.run(day, owner, agent, model, ...legacyTotals(t));
          n++;
        }
      }
      return n;
    },
  },
  {
    // 每个用户一份 <用户 id>.json；.default-off-migrated 是「记忆改成默认关」那次迁移跑过的标记（见 memory.ts）
    name: "memory",
    files: () => {
      try {
        return fs
          .readdirSync(memoryDir)
          .filter((f) => /^[A-Za-z0-9_]{1,64}\.json$/.test(f) || f === ".default-off-migrated")
          .map((f) => path.join(memoryDir, f));
      } catch {
        return [];
      }
    },
    run(d, file) {
      const base = path.basename(file);
      if (base === ".default-off-migrated") {
        d.prepare("INSERT OR IGNORE INTO migrations (name, at) VALUES (?, ?)").run(MEMORY_DEFAULT_OFF, Date.now());
        return 1;
      }
      const raw = readJson<unknown>(file, null);
      if (!raw || typeof raw !== "object") return 0;
      d.prepare("INSERT OR REPLACE INTO memory (user_id, data) VALUES (?, ?)").run(base.slice(0, -".json".length), JSON.stringify(raw));
      return 1;
    },
  },
  {
    // 每个用户一份 <用户 id>.jsonl 和 <用户 id>.meta.json
    name: "history",
    files: () => {
      try {
        return fs
          .readdirSync(historyDir)
          .filter((f) => /^[A-Za-z0-9_]{1,64}\.(jsonl|meta\.json)$/.test(f))
          .map((f) => path.join(historyDir, f));
      } catch {
        return [];
      }
    },
    run(d, file) {
      const base = path.basename(file);
      if (base.endsWith(".meta.json")) {
        const userId = base.slice(0, -".meta.json".length);
        d.prepare("INSERT OR REPLACE INTO history_meta (user_id, data) VALUES (?, ?)").run(userId, JSON.stringify(readJson(file, {})));
        return 1;
      }
      const userId = base.slice(0, -".jsonl".length);
      const insert = d.prepare("INSERT INTO history (user_id, conv_key, agent, role, text, ts, msg_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
      let n = 0;
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        let r: { id?: unknown; k?: unknown; a?: unknown; r?: unknown; t?: unknown; ts?: unknown };
        try {
          r = JSON.parse(line);
        } catch {
          continue; // 写到一半被打断的行
        }
        if (typeof r.k !== "string" || typeof r.t !== "string" || (r.r !== "u" && r.r !== "a")) continue;
        insert.run(userId, r.k, typeof r.a === "string" ? r.a : "", r.r, r.t, Number(r.ts) || 0, typeof r.id === "string" ? r.id : null);
        n++;
      }
      return n;
    },
  },
];

function importLegacy(d: DatabaseSync): void {
  for (const item of LEGACY) {
    for (const file of item.files()) {
      if (!fs.existsSync(file)) continue;
      const mark = `${item.name}:${path.basename(file)}`;
      let count = -1;
      d.exec("BEGIN IMMEDIATE");
      try {
        if (!d.prepare("SELECT 1 FROM migrations WHERE name = ?").get(mark) && fs.existsSync(file)) {
          count = item.run(d, file);
          d.prepare("INSERT INTO migrations (name, at) VALUES (?, ?)").run(mark, Date.now());
        }
        d.exec("COMMIT");
      } catch (err) {
        d.exec("ROLLBACK");
        console.warn(`[数据库] 导入 ${file} 失败，先不动它:`, err);
        continue;
      }
      try {
        fs.renameSync(file, `${file}.imported`);
      } catch {
        // 别的进程刚改过名
      }
      if (count >= 0) console.log(`[数据库] 已导入 ${path.relative(dataDir, file)}（${count} 条），原文件改名为 .imported 留作备份`);
    }
  }
}

const INSTANCE_LINKS_MIGRATION = "instance-links-v1";

/**
 * 将旧版跨实例记忆同步的连接配置（sync_account.url/token、sync_access、sync_peer、sync_invite）
 * 平滑迁移到通用的实例互联通道表（link_identity、link_outbound、link_inbound、link_invite），
 * 保留原有 device ID、配对凭据、CF Access 令牌与同步游标。
 */
function migrateLegacySyncToLinks(d: DatabaseSync): void {
  if (d.prepare("SELECT 1 FROM migrations WHERE name = ?").get(INSTANCE_LINKS_MIGRATION)) return;
  const tableExists = (name: string) => !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  d.exec("BEGIN IMMEDIATE");
  try {
    if (d.prepare("SELECT 1 FROM migrations WHERE name = ?").get(INSTANCE_LINKS_MIGRATION)) {
      d.exec("COMMIT");
      return;
    }
    const now = Date.now();
    const hasAccess = tableExists("sync_access");
    const accounts = d
      .prepare("SELECT user_id, device, relay, link_id, url, token, last_sync, error FROM sync_account")
      .all() as {
      user_id: string;
      device: string;
      relay: string | null;
      link_id: string | null;
      url: string | null;
      token: string | null;
      last_sync: number | null;
      error: string | null;
    }[];
    const insertIdentity = d.prepare("INSERT OR IGNORE INTO link_identity(user_id, device) VALUES (?, ?)");
    const getAccess = hasAccess ? d.prepare("SELECT client_id, client_secret FROM sync_access WHERE user_id = ?") : null;
    const insertOutbound = d.prepare(
      `INSERT OR IGNORE INTO link_outbound(user_id, id, name, url, remote_device, token, scopes, access_client_id, access_client_secret, created_at, last_used, last_error)
       VALUES (?, ?, ?, ?, ?, ?, '["memory-sync"]', ?, ?, ?, ?, ?)`,
    );
    const findOutboundByUrl = d.prepare("SELECT id FROM link_outbound WHERE user_id = ? AND url = ?");
    const setSyncLinkId = d.prepare("UPDATE sync_account SET link_id = ? WHERE user_id = ?");

    for (const row of accounts) {
      insertIdentity.run(row.user_id, row.device);
      if (!row.link_id && row.url && row.token) {
        const access = getAccess?.get(row.user_id) as { client_id: string; client_secret: string } | undefined;
        let name = "已迁移通道";
        try {
          name = new URL(row.url).hostname || name;
        } catch {
          // Keep fallback name
        }
        const newId = "lnk_" + crypto.randomBytes(6).toString("hex");
        insertOutbound.run(
          row.user_id,
          newId,
          name,
          row.url,
          row.relay ?? "",
          row.token,
          access?.client_id ?? null,
          access?.client_secret ?? null,
          row.last_sync ?? now,
          row.last_sync ?? null,
          row.error ?? null,
        );
        const stored = findOutboundByUrl.get(row.user_id, row.url) as { id: string } | undefined;
        if (stored) setSyncLinkId.run(stored.id, row.user_id);
      }
    }

    if (tableExists("sync_peer")) {
      d.prepare(
        `INSERT OR IGNORE INTO link_inbound(user_id, device, name, hash, scopes, created_at, last_seen)
         SELECT user_id, device, '', hash, '["memory-sync"]', COALESCE(last_sync, ?), last_sync FROM sync_peer`,
      ).run(now);
    }
    if (tableExists("sync_invite")) {
      d.prepare(
        `INSERT OR IGNORE INTO link_invite(user_id, hash, scopes, expires)
         SELECT user_id, hash, '["memory-sync"]', expires FROM sync_invite WHERE expires > ?`,
      ).run(now);
    }

    d.prepare("INSERT INTO migrations (name, at) VALUES (?, ?)").run(INSTANCE_LINKS_MIGRATION, now);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}
