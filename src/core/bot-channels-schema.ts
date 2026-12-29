// Bot 群组核心数据表：
//   - bot_channels：群组实体（专属指令、工作目录/共享目录、负责人 Bot、记忆隔离、智能路由、飞书群绑定、上下文重置与摘要）；
//   - bot_channel_bots：群组内 Bot 成员及其独立底层会话（conv_key）与增量阅读游标（through_seq）；
//   - bot_channel_users：群组内人类成员（支持单人专职群组与多人共享群组）及已读游标；
//   - bot_channel_messages：群组统一有序消息时间线（用户 / 多 Bot / 系统调度 / 定时任务 / 上下文分隔线）；
//   - bot_channel_tasks：群组协作任务树（派单、转交、依赖、资源锁与执行状态）；
//   - bot_channel_memories：群组专属记忆（开启隔离时仅留本群组）；
//   - bot_channel_notebooks：群组共享工作状态本。

export const botChannelsSchema = `
CREATE TABLE IF NOT EXISTS bot_channels (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '#',
  color TEXT NOT NULL DEFAULT '#5b7cfa',
  avatar TEXT,
  cwd TEXT,
  folders_json TEXT NOT NULL DEFAULT '[]',
  lead_bot_id TEXT,
  isolated INTEGER NOT NULL DEFAULT 1,
  auto_route INTEGER NOT NULL DEFAULT 1,
  feishu_chat_id TEXT,
  feishu_bot_id TEXT,
  commands_json TEXT NOT NULL DEFAULT '[]',
  archived_at INTEGER,
  reset_seq INTEGER NOT NULL DEFAULT 0,
  summary_text TEXT NOT NULL DEFAULT '',
  summary_through_seq INTEGER NOT NULL DEFAULT 0,
  summary_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_channels_owner ON bot_channels (owner, archived_at);
CREATE INDEX IF NOT EXISTS bot_channels_feishu ON bot_channels (feishu_bot_id, feishu_chat_id);

CREATE TABLE IF NOT EXISTS bot_channel_bots (
  channel_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  conv_key TEXT NOT NULL UNIQUE,
  through_seq INTEGER NOT NULL DEFAULT 0,
  summary_version INTEGER NOT NULL DEFAULT 0,
  role_note TEXT NOT NULL DEFAULT '',
  added_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, bot_id)
);
CREATE INDEX IF NOT EXISTS bot_channel_bots_bot ON bot_channel_bots (bot_id);
CREATE INDEX IF NOT EXISTS bot_channel_bots_conv ON bot_channel_bots (conv_key);

CREATE TABLE IF NOT EXISTS bot_channel_bot_engines (
  channel_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  topic_id TEXT NOT NULL DEFAULT '',
  engine TEXT NOT NULL,
  through_seq INTEGER NOT NULL DEFAULT 0,
  summary_version INTEGER NOT NULL DEFAULT 0,
  notebook_rev INTEGER NOT NULL DEFAULT 0,
  memory_sig TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, bot_id, topic_id, engine)
);
CREATE INDEX IF NOT EXISTS bot_channel_bot_engines_bot ON bot_channel_bot_engines (channel_id, bot_id);

CREATE TABLE IF NOT EXISTS bot_channel_users (
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  read_seq INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS bot_channel_users_user ON bot_channel_users (user_id, channel_id);

CREATE TABLE IF NOT EXISTS bot_channel_topics (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  title TEXT NOT NULL,
  title_auto INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'topic',
  created_by TEXT NOT NULL,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_channel_topics_list ON bot_channel_topics (channel_id, archived_at, created_at);
CREATE TABLE IF NOT EXISTS bot_channel_topic_reads (
  channel_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  read_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, topic_id, user_id)
);

CREATE TABLE IF NOT EXISTS bot_channel_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  text TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  topic_id TEXT,
  reply_to_id TEXT,
  quote_text TEXT,
  collaboration_json TEXT,
  intro_length INTEGER,
  target_bot_ids_json TEXT NOT NULL DEFAULT '[]',
  task_id TEXT,
  conv_key TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  steps_json TEXT NOT NULL DEFAULT '[]',
  footer TEXT,
  changes_json TEXT,
  engine TEXT,
  model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_channel_messages_ch_seq ON bot_channel_messages (channel_id, seq);
CREATE INDEX IF NOT EXISTS bot_channel_messages_conv ON bot_channel_messages (conv_key, seq DESC);

CREATE TABLE IF NOT EXISTS bot_channel_tasks (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  parent_task_id TEXT,
  continuation_json TEXT,
  root_task_id TEXT NOT NULL,
  owner_bot_id TEXT,
  request_msg_id TEXT,
  instruction TEXT NOT NULL,
  expected_result TEXT NOT NULL DEFAULT '',
  resources_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  result_text TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_channel_tasks_ch ON bot_channel_tasks (channel_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS bot_channel_tasks_request ON bot_channel_tasks (channel_id, request_msg_id, state);
CREATE INDEX IF NOT EXISTS bot_channel_tasks_root ON bot_channel_tasks (root_task_id);

CREATE TABLE IF NOT EXISTS bot_channel_memories (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  text TEXT NOT NULL,
  normalized_text TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'manual',
  author_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (channel_id, normalized_text)
);
CREATE INDEX IF NOT EXISTS bot_channel_memories_ch ON bot_channel_memories (channel_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS bot_channel_notebooks (
  channel_id TEXT PRIMARY KEY,
  content TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'user'
);
`;
