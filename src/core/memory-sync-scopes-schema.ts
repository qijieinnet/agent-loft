// V2 跨设备记忆同步表结构与触发器：
// - 支持 Bot / 群组级 L1 记忆条目（memory_items, scope_type IN ('bot','channel')）
// - 支持个人 / Bot / 群组 L2 综合画像（memory_profiles, scope_type IN ('user','bot','channel')）
// - 通过 sync_scope_slot（中转槽位目录）与 sync_scope_binding（本机显式 1:1 绑定）解耦跨实例实体 ID，绝不按名称自动合并。

export const syncV2Kinds = ["scope_item", "profile"] as const;
export type SyncV2Kind = (typeof syncV2Kinds)[number];

const watchedScopeItemCols = [
  "text",
  "source",
  "tier",
  "kind",
  "locked",
  "valid_until",
  "observed_at",
  "deleted_at",
] as const;

function scopeItemTrigger(action: "INSERT" | "UPDATE" | "DELETE"): string {
  const row = action === "DELETE" ? "OLD" : "NEW";
  const user = `${row}.user_id`;
  const device = `(SELECT device FROM sync_account WHERE user_id=${user} AND applying=0)`;
  const boundKey = `(SELECT sync_key FROM sync_scope_binding WHERE user_id=${user} AND scope_type=${row}.scope_type AND local_scope_id=${row}.scope_id)`;
  const match = `user_id=${user} AND kind='scope_item' AND sync_key=${boundKey} AND local_key=${row}.id`;
  const changed = watchedScopeItemCols.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");

  return `CREATE TRIGGER IF NOT EXISTS sync_v2_scope_item_${action} AFTER ${action} ON memory_items
    WHEN ${row}.scope_type IN ('bot', 'channel')
      AND ${device} IS NOT NULL
      AND ${boundKey} IS NOT NULL
      ${action === "UPDATE" ? `AND ((${changed}) OR NOT EXISTS(SELECT 1 FROM sync_v2_map WHERE ${match}))` : ""}
    BEGIN
      INSERT INTO sync_v2_map(user_id,kind,sync_key,local_key,gid)
        VALUES(${user},'scope_item',${boundKey},${row}.id,${device} || ':' || lower(hex(randomblob(16))))
        ON CONFLICT(user_id,kind,sync_key,local_key) DO NOTHING;
      INSERT INTO sync_v2_dirty(user_id,gid,kind,sync_key,op)
        SELECT user_id,gid,'scope_item',sync_key,lower(hex(randomblob(16)))
        FROM sync_v2_map WHERE ${match}
        ON CONFLICT(user_id,gid) DO UPDATE SET op=excluded.op;
      ${
        action === "DELETE"
          ? `
        UPDATE sync_v2_dirty SET resolution=NULL WHERE user_id=${user} AND gid=(SELECT gid FROM sync_v2_map WHERE ${match});
        DELETE FROM sync_v2_flight WHERE user_id=${user} AND gid=(SELECT gid FROM sync_v2_map WHERE ${match});
        UPDATE sync_v2_doc SET body=NULL, conflicts='[]' WHERE user_id=${user} AND gid=(SELECT gid FROM sync_v2_map WHERE ${match});
        UPDATE sync_v2_map SET local_key=NULL WHERE ${match};`
          : ""
      }
    END;`;
}

function profileTrigger(action: "INSERT" | "UPDATE" | "DELETE"): string {
  const row = action === "DELETE" ? "OLD" : "NEW";
  const user = `${row}.owner_id`;
  const device = `(SELECT device FROM sync_account WHERE user_id=${user} AND applying=0)`;
  const syncKeyExpr = `(CASE WHEN ${row}.scope_type='user' THEN 'user' ELSE (SELECT sync_key FROM sync_scope_binding WHERE user_id=${user} AND scope_type=${row}.scope_type AND local_scope_id=${row}.scope_id) END)`;
  const gidExpr = `'profile:' || ${syncKeyExpr}`;

  return `CREATE TRIGGER IF NOT EXISTS sync_v2_profile_${action} AFTER ${action} ON memory_profiles
    WHEN ${row}.scope_type IN ('user', 'bot', 'channel')
      AND ${device} IS NOT NULL
      AND ${syncKeyExpr} IS NOT NULL
      ${
        action === "UPDATE"
          ? `AND ((OLD.content IS NOT NEW.content OR OLD.updated_by IS NOT NEW.updated_by) OR NOT EXISTS(SELECT 1 FROM sync_v2_map WHERE user_id=${user} AND gid=${gidExpr}))`
          : ""
      }
    BEGIN
      INSERT INTO sync_v2_map(user_id,kind,sync_key,local_key,gid)
        VALUES(${user},'profile',${syncKeyExpr},'profile',${gidExpr})
        ON CONFLICT(user_id,gid) DO UPDATE SET local_key='profile';
      INSERT INTO sync_v2_dirty(user_id,gid,kind,sync_key,op)
        VALUES(${user},${gidExpr},'profile',${syncKeyExpr},lower(hex(randomblob(16))))
        ON CONFLICT(user_id,gid) DO UPDATE SET op=excluded.op;
    END;`;
}

export const syncV2Schema =
  `
CREATE TABLE IF NOT EXISTS sync_scope_slot (
  user_id TEXT NOT NULL,
  sync_key TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  name TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  origin_device TEXT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  has_profile INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, sync_key)
);
CREATE INDEX IF NOT EXISTS sync_scope_slot_user ON sync_scope_slot (user_id, scope_type, updated_at DESC);

CREATE TABLE IF NOT EXISTS sync_scope_binding (
  user_id TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  local_scope_id TEXT NOT NULL,
  sync_key TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, scope_type, local_scope_id),
  UNIQUE (user_id, sync_key)
);
CREATE INDEX IF NOT EXISTS sync_scope_binding_key ON sync_scope_binding (user_id, sync_key);

CREATE TABLE IF NOT EXISTS sync_v2_map (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sync_key TEXT NOT NULL,
  local_key TEXT,
  gid TEXT NOT NULL,
  PRIMARY KEY (user_id, gid),
  UNIQUE (user_id, kind, sync_key, local_key)
);
CREATE INDEX IF NOT EXISTS sync_v2_map_scope ON sync_v2_map (user_id, sync_key);

CREATE TABLE IF NOT EXISTS sync_v2_dirty (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  gid TEXT NOT NULL,
  kind TEXT NOT NULL,
  sync_key TEXT NOT NULL,
  op TEXT NOT NULL,
  resolution TEXT,
  UNIQUE (user_id, gid)
);
CREATE INDEX IF NOT EXISTS sync_v2_dirty_scope ON sync_v2_dirty (user_id, sync_key, seq);

CREATE TABLE IF NOT EXISTS sync_v2_flight (
  user_id TEXT NOT NULL,
  gid TEXT NOT NULL,
  change TEXT NOT NULL,
  PRIMARY KEY (user_id, gid)
);

CREATE TABLE IF NOT EXISTS sync_v2_doc (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  gid TEXT NOT NULL,
  kind TEXT NOT NULL,
  sync_key TEXT NOT NULL,
  body TEXT,
  revision TEXT,
  conflicts TEXT NOT NULL,
  UNIQUE (user_id, gid)
);
CREATE INDEX IF NOT EXISTS sync_v2_doc_feed ON sync_v2_doc (user_id, sync_key, seq);

CREATE TABLE IF NOT EXISTS sync_v2_receipt (
  user_id TEXT NOT NULL,
  device TEXT NOT NULL,
  op TEXT NOT NULL,
  PRIMARY KEY (user_id, device, op)
);
` +
  (["INSERT", "UPDATE", "DELETE"] as const).map(scopeItemTrigger).join("\n") +
  "\n" +
  (["INSERT", "UPDATE", "DELETE"] as const).map(profileTrigger).join("\n");

export const syncV2Tables = [
  "sync_scope_slot",
  "sync_scope_binding",
  "sync_v2_map",
  "sync_v2_dirty",
  "sync_v2_flight",
  "sync_v2_doc",
  "sync_v2_receipt",
] as const;
