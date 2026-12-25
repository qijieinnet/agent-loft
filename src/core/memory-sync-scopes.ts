// V2 跨设备记忆同步引擎：
// - 支持 Bot / 群组级 L1 记忆条目（memory_items）与个人 / Bot / 群组 L2 综合画像（memory_profiles）实时双向同步；
// - 通过中转槽位目录（sync_scope_slot）与本机显式 1:1 绑定表（sync_scope_binding）解耦两端本地实体 ID；
// - 绝不按名称自动绑定；支持绑定已有实体、按远端模板一键新建并绑定、随时解绑（保留本地记忆）及删除实体时安全解绑。
import { sql, transaction } from "./db.js";
import { config } from "./config.js";
import { isBuiltin } from "./experts.js";
import { ftsIndexText } from "./fts.js";
import { botScope, channelScope, userScope, type MemoryScope, type MemoryScopeType } from "./memory.js";
import { readMemoryProfile, saveMemoryProfile, PROFILE_LIMITS } from "./memory-profile.js";
import { createBot, getBot } from "./bots.js";
import { createBotChannel, getBotChannel } from "./bot-channels.js";
import { account, idPattern, randomId } from "./memory-sync-store.js";
import { syncV2Kinds, syncV2Tables, type SyncV2Kind } from "./memory-sync-scopes-schema.js";

export type SyncScopeEntityType = "bot" | "channel";

export type BotSlotMeta = {
  name: string;
  description: string;
  soul: string;
  avatar?: string;
  engine?: string;
};

export type ChannelSlotMeta = {
  name: string;
  title: string;
  instructions: string;
  icon: string;
  color: string;
  avatar?: string;
  isolated: boolean;
  autoRoute: boolean;
};

export type ScopeSlotMeta = BotSlotMeta | ChannelSlotMeta;

export type ScopeSlotPayload = {
  syncKey: string;
  scopeType: SyncScopeEntityType;
  name: string;
  meta: ScopeSlotMeta;
  originDevice: string;
  itemCount: number;
  hasProfile: boolean;
  updatedAt: number;
};

type V2Body = Record<string, string | number | null>;

export type V2Document = {
  gid: string;
  kind: SyncV2Kind;
  syncKey: string;
  body: V2Body | null;
  revision: string | null;
  conflicts: string[];
};

export type V2Change = {
  gid: string;
  kind: SyncV2Kind;
  syncKey: string;
  op: string;
  baseRevision: string | null;
  base: V2Body | null;
  body: V2Body | null;
  resolve?: string[];
  actor?: string;
};

export type V2ConflictInfo = {
  gid: string;
  kind: SyncV2Kind;
  syncKey: string;
  scopeType: MemoryScopeType;
  scopeName: string;
  text: string;
  choices: string[];
};

export type LocalBotSyncEntry = {
  id: string;
  name: string;
  description: string;
  avatar?: string;
  engine?: string;
  itemCount: number;
  hasProfile: boolean;
  syncKey: string | null;
};

export type LocalChannelSyncEntry = {
  id: string;
  name: string;
  title: string;
  icon: string;
  color: string;
  avatar?: string;
  itemCount: number;
  hasProfile: boolean;
  syncKey: string | null;
};

export type RemoteSlotSyncEntry = ScopeSlotPayload & {
  boundLocalId: string | null;
  boundLocalName: string | null;
  nameMatches: { id: string; name: string }[];
};

type BindingRow = {
  user_id: string;
  scope_type: SyncScopeEntityType;
  local_scope_id: string;
  sync_key: string;
  cursor: number;
  created_at: number;
};

type SlotRow = {
  user_id: string;
  sync_key: string;
  scope_type: SyncScopeEntityType;
  name: string;
  meta_json: string;
  origin_device: string;
  item_count: number;
  has_profile: number;
  updated_at: number;
};

type V2MapRow = {
  kind: SyncV2Kind;
  sync_key: string;
  local_key: string | null;
  gid: string;
};

type V2DocRow = {
  seq: number;
  kind: SyncV2Kind;
  sync_key: string;
  gid: string;
  body: string | null;
  revision: string | null;
  conflicts: string;
};

const SCOPE_KEY_RE = /^(?:bot|ch)_[0-9a-f]{32}$/;
const LOCAL_ITEM_ID_RE = /^(?:m|cmem)_[a-zA-Z0-9_-]{4,48}$/;

const v2Columns: Record<SyncV2Kind, readonly string[]> = {
  scope_item: [
    "text",
    "source",
    "tier",
    "kind",
    "locked",
    "created_at",
    "updated_at",
    "observed_at",
    "valid_until",
    "deleted_at",
    "local_id",
  ],
  profile: ["content", "updated_at", "updated_by", "last_synthesized_at"],
};

export function isValidScopeSyncKey(key: unknown, scopeType?: SyncScopeEntityType): key is string {
  if (typeof key !== "string") return false;
  if (scopeType === "bot") return /^bot_[0-9a-f]{32}$/.test(key);
  if (scopeType === "channel") return /^ch_[0-9a-f]{32}$/.test(key);
  return SCOPE_KEY_RE.test(key);
}

function isValidV2SyncKey(kind: SyncV2Kind, syncKey: unknown): syncKey is string {
  if (typeof syncKey !== "string") return false;
  if (kind === "profile" && syncKey === "user") return true;
  return SCOPE_KEY_RE.test(syncKey);
}

function scopeTypeOfSyncKey(syncKey: string): MemoryScopeType {
  if (syncKey === "user") return "user";
  return syncKey.startsWith("bot_") ? "bot" : "channel";
}

const bindingByKey = (u: string, syncKey: string) =>
  sql("SELECT * FROM sync_scope_binding WHERE user_id=? AND sync_key=?").get(u, syncKey) as BindingRow | undefined;

const bindingByLocal = (u: string, scopeType: SyncScopeEntityType, localId: string) =>
  sql("SELECT * FROM sync_scope_binding WHERE user_id=? AND scope_type=? AND local_scope_id=?").get(u, scopeType, localId) as
    | BindingRow
    | undefined;

const slotRow = (u: string, syncKey: string) =>
  sql("SELECT * FROM sync_scope_slot WHERE user_id=? AND sync_key=?").get(u, syncKey) as SlotRow | undefined;

const v2Mapping = (u: string, gid: string) =>
  sql("SELECT kind, sync_key, local_key, gid FROM sync_v2_map WHERE user_id=? AND gid=?").get(u, gid) as V2MapRow | undefined;

const v2Stored = (u: string, gid: string) =>
  sql("SELECT * FROM sync_v2_doc WHERE user_id=? AND gid=?").get(u, gid) as V2DocRow | undefined;

const decodeV2 = (r: V2DocRow): V2Document => ({
  gid: r.gid,
  kind: r.kind,
  syncKey: r.sync_key,
  body: r.body ? (JSON.parse(r.body) as V2Body) : null,
  revision: r.revision,
  conflicts: JSON.parse(r.conflicts) as string[],
});

function parseSlotMeta(scopeType: SyncScopeEntityType, raw: unknown, fallbackName: string): ScopeSlotMeta {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const str = (k: string, max: number, def = "") =>
    typeof rec[k] === "string" ? (rec[k] as string).trim().slice(0, max) : def;
  const optStr = (k: string, max: number) => {
    const v = str(k, max);
    return v ? v : undefined;
  };
  if (scopeType === "bot") {
    const engine = optStr("engine", 40);
    return {
      name: str("name", 60, fallbackName) || fallbackName,
      description: str("description", 200),
      soul: str("soul", 8000),
      ...(optStr("avatar", 256) ? { avatar: optStr("avatar", 256) } : {}),
      ...(engine && isBuiltin(engine) ? { engine } : {}),
    };
  }
  return {
    name: str("name", 60, fallbackName) || fallbackName,
    title: str("title", 120),
    instructions: str("instructions", 8000),
    icon: str("icon", 8, "#") || "#",
    color: str("color", 32, "#5b7cfa") || "#5b7cfa",
    ...(optStr("avatar", 256) ? { avatar: optStr("avatar", 256) } : {}),
    isolated: typeof rec.isolated === "boolean" ? rec.isolated : true,
    autoRoute: typeof rec.autoRoute === "boolean" ? rec.autoRoute : true,
  };
}

function decodeSlotRow(r: SlotRow): ScopeSlotPayload {
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(r.meta_json);
  } catch {
    parsed = {};
  }
  return {
    syncKey: r.sync_key,
    scopeType: r.scope_type,
    name: r.name,
    meta: parseSlotMeta(r.scope_type, parsed, r.name),
    originDevice: r.origin_device,
    itemCount: Number(r.item_count) || 0,
    hasProfile: Boolean(r.has_profile),
    updatedAt: Number(r.updated_at) || 0,
  };
}

function countLocalScopeStats(u: string, scopeType: SyncScopeEntityType, localId: string): { itemCount: number; hasProfile: boolean } {
  const itemRow = sql(
    "SELECT count(*) AS n FROM memory_items WHERE user_id=? AND scope_type=? AND scope_id=? AND deleted_at IS NULL",
  ).get(u, scopeType, localId) as { n?: number } | undefined;
  const profRow = sql(
    "SELECT 1 FROM memory_profiles WHERE scope_type=? AND scope_id=? AND owner_id=? AND trim(content)!='' LIMIT 1",
  ).get(scopeType, localId, u);
  return { itemCount: Number(itemRow?.n ?? 0), hasProfile: Boolean(profRow) };
}

function buildLocalSlotPayload(u: string, binding: BindingRow, device: string): ScopeSlotPayload | null {
  const stats = countLocalScopeStats(u, binding.scope_type, binding.local_scope_id);
  if (binding.scope_type === "bot") {
    const bot = getBot(binding.local_scope_id);
    if (!bot || bot.archivedAt || bot.owner !== u) return null;
    const engine = bot.engine && isBuiltin(bot.engine) ? bot.engine : isBuiltin(bot.expertId) ? bot.expertId : undefined;
    const meta: BotSlotMeta = {
      name: bot.name,
      description: bot.description || "",
      soul: bot.soul || "",
      ...(bot.avatar ? { avatar: bot.avatar } : {}),
      ...(engine ? { engine } : {}),
    };
    return {
      syncKey: binding.sync_key,
      scopeType: "bot",
      name: bot.name,
      meta,
      originDevice: device,
      itemCount: stats.itemCount,
      hasProfile: stats.hasProfile,
      updatedAt: Math.max(bot.updatedAt || 0, Date.now()),
    };
  }
  const ch = getBotChannel(binding.local_scope_id);
  if (!ch || ch.archivedAt || ch.owner !== u) return null;
  const meta: ChannelSlotMeta = {
    name: ch.name,
    title: ch.title || "",
    instructions: ch.instructions || "",
    icon: ch.icon || "#",
    color: ch.color || "#5b7cfa",
    ...(ch.avatar ? { avatar: ch.avatar } : {}),
    isolated: ch.isolated,
    autoRoute: ch.autoRoute,
  };
  return {
    syncKey: binding.sync_key,
    scopeType: "channel",
    name: ch.name,
    meta,
    originDevice: device,
    itemCount: stats.itemCount,
    hasProfile: stats.hasProfile,
    updatedAt: Math.max(ch.updatedAt || 0, Date.now()),
  };
}

function upsertSlotRow(u: string, slot: ScopeSlotPayload): void {
  const existing = slotRow(u, slot.syncKey);
  // 保留最早的 originDevice，元数据以较新的更新为准
  const originDevice = existing?.origin_device || slot.originDevice;
  const keepExistingMeta = existing && existing.updated_at > slot.updatedAt;
  const name = keepExistingMeta ? existing.name : slot.name;
  const metaJson = keepExistingMeta ? existing.meta_json : JSON.stringify(slot.meta);
  const updatedAt = Math.max(existing?.updated_at ?? 0, slot.updatedAt);
  sql(
    `INSERT INTO sync_scope_slot (user_id, sync_key, scope_type, name, meta_json, origin_device, item_count, has_profile, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, sync_key) DO UPDATE SET
       name = excluded.name,
       meta_json = excluded.meta_json,
       item_count = excluded.item_count,
       has_profile = excluded.has_profile,
       updated_at = excluded.updated_at`,
  ).run(u, slot.syncKey, slot.scopeType, name, metaJson, originDevice, slot.itemCount, slot.hasProfile ? 1 : 0, updatedAt);
}

/** 统计中转侧 sync_v2_doc 中该槽位的真实条目数与画像状态，使未绑定在本机的槽位目录信息也保持准确。 */
function computeRelaySlotCounts(u: string, syncKey: string): { itemCount: number; hasProfile: boolean } {
  const rows = sql("SELECT kind, body FROM sync_v2_doc WHERE user_id=? AND sync_key=? AND body IS NOT NULL").all(u, syncKey) as {
    kind: SyncV2Kind;
    body: string;
  }[];
  let itemCount = 0;
  let hasProfile = false;
  for (const r of rows) {
    try {
      const b = JSON.parse(r.body) as V2Body;
      if (r.kind === "scope_item" && !b.deleted_at) itemCount++;
      if (r.kind === "profile" && typeof b.content === "string" && b.content.trim()) hasProfile = true;
    } catch {
      // ignore malformed
    }
  }
  return { itemCount, hasProfile };
}

/** 在 sync 激活时补种个人 L2 画像，让已存在的个人画像自动进入 V2 队列。 */
export function seedPersonalProfileForSync(u: string): void {
  sql("UPDATE memory_profiles SET content=content WHERE owner_id=? AND scope_type='user' AND scope_id=?").run(u, u);
}

/** 清空某用户的全部 V2 同步状态表（保留本地记忆、画像与 Bot/群组实体）。 */
export function removeSyncV2Account(u: string): void {
  for (const t of syncV2Tables) sql(`DELETE FROM ${t} WHERE user_id=?`).run(u);
}

function seedBoundScopeRows(u: string, scopeType: SyncScopeEntityType, localScopeId: string): void {
  sql("UPDATE memory_items SET id=id WHERE user_id=? AND scope_type=? AND scope_id=?").run(u, scopeType, localScopeId);
  sql("UPDATE memory_profiles SET content=content WHERE owner_id=? AND scope_type=? AND scope_id=?").run(u, scopeType, localScopeId);
}

function resolveLocalScope(u: string, syncKey: string): MemoryScope | null {
  if (syncKey === "user") return userScope(u);
  const b = bindingByKey(u, syncKey);
  if (!b) return null;
  return b.scope_type === "bot" ? botScope(u, b.local_scope_id) : channelScope(u, b.local_scope_id);
}

function saveV2Doc(u: string, d: V2Document): void {
  sql("INSERT OR REPLACE INTO sync_v2_doc(user_id,gid,kind,sync_key,body,revision,conflicts) VALUES(?,?,?,?,?,?,?)").run(
    u,
    d.gid,
    d.kind,
    d.syncKey,
    d.body ? JSON.stringify(d.body) : null,
    d.revision,
    JSON.stringify(d.conflicts),
  );
}

function snapshotV2(u: string, m: V2MapRow): V2Body | null {
  const scope = resolveLocalScope(u, m.sync_key);
  if (!scope) return null;
  if (m.kind === "profile") {
    const row = sql(
      "SELECT content, updated_at, updated_by, last_synthesized_at FROM memory_profiles WHERE scope_type=? AND scope_id=? AND owner_id=?",
    ).get(scope.type, scope.id, u) as
      | { content: string; updated_at: number; updated_by: string; last_synthesized_at: number | null }
      | undefined;
    if (!row) {
      return { content: "", updated_at: Date.now(), updated_by: "user", last_synthesized_at: null };
    }
    return {
      content: row.content,
      updated_at: Number(row.updated_at) || Date.now(),
      updated_by: row.updated_by || "auto",
      last_synthesized_at: row.last_synthesized_at ?? null,
    };
  }
  if (!m.local_key || scope.type === "user") return null;
  const row = sql(
    `SELECT id, text, source, tier, kind, locked, created_at, updated_at, observed_at, valid_until, deleted_at
     FROM memory_items WHERE user_id=? AND id=? AND scope_type=? AND scope_id=?`,
  ).get(u, m.local_key, scope.type, scope.id) as Record<string, string | number | null> | undefined;
  if (!row) return null;
  return {
    text: String(row.text ?? ""),
    source: String(row.source ?? "agent"),
    tier: String(row.tier ?? "active"),
    kind: row.kind === "preference" || row.kind === "constraint" ? row.kind : "fact",
    locked: Number(row.locked) ? 1 : 0,
    created_at: Number(row.created_at) || 0,
    updated_at: Number(row.updated_at) || 0,
    observed_at: row.observed_at === null ? null : Number(row.observed_at),
    valid_until: row.valid_until === null ? null : Number(row.valid_until),
    deleted_at: row.deleted_at === null ? null : Number(row.deleted_at),
    local_id: String(row.id),
  };
}

export function stagedV2(u: string, limit = 48, gid?: string): V2Change[] {
  const rows = sql(
    `SELECT m.kind, m.sync_key, m.local_key, m.gid, q.op, q.resolution
     FROM sync_v2_dirty q JOIN sync_v2_map m USING(user_id, gid)
     WHERE q.user_id=? ${gid ? "AND q.gid=?" : ""}
       AND (m.sync_key='user' OR EXISTS (
         SELECT 1 FROM sync_scope_binding b WHERE b.user_id=m.user_id AND b.sync_key=m.sync_key
       ))
     ORDER BY q.seq LIMIT ?`,
  ).iterate(u, ...(gid ? [gid] : []), limit) as Iterable<V2MapRow & { op: string; resolution: string | null }>;
  const out: V2Change[] = [];
  let bytes = 0;
  for (const r of rows) {
    const base = v2Stored(u, r.gid);
    const c: V2Change = {
      gid: r.gid,
      kind: r.kind,
      syncKey: r.sync_key,
      op: r.op,
      baseRevision: base?.revision ?? null,
      base: base?.body ? (JSON.parse(base.body) as V2Body) : null,
      body: snapshotV2(u, r),
    };
    if (r.kind === "scope_item" && r.local_key) {
      const log = sql("SELECT actor FROM memory_log WHERE user_id=? AND item_id=? ORDER BY id DESC LIMIT 1").get(u, r.local_key) as
        | { actor?: string }
        | undefined;
      if (log?.actor) c.actor = String(log.actor);
    }
    if (r.resolution) c.resolve = JSON.parse(r.resolution) as string[];
    out.push(c);
    bytes += Buffer.byteLength(JSON.stringify(c));
    if (bytes >= 512 * 1024) break;
  }
  return out;
}

export function preparePushV2(u: string): V2Change[] {
  return transaction(() => {
    const flight = sql("SELECT change FROM sync_v2_flight WHERE user_id=? ORDER BY rowid").all(u) as { change: string }[];
    if (flight.length) return flight.map((r) => JSON.parse(String(r.change)) as V2Change);
    const batch = stagedV2(u);
    for (const c of batch) sql("INSERT INTO sync_v2_flight VALUES(?,?,?)").run(u, c.gid, JSON.stringify(c));
    return batch;
  });
}

function mergeV2(old: V2Document | undefined, change: V2Change): V2Document {
  const { gid, kind, syncKey, body, base } = change;
  if (kind === "profile") {
    const nextBody: V2Body = body ?? { content: "", updated_at: Date.now(), updated_by: "user", last_synthesized_at: null };
    const nextContent = String(nextBody.content ?? "");
    const previous = old?.body;
    if (!previous) {
      return { gid, kind, syncKey, body: nextBody, revision: change.op, conflicts: [] };
    }
    const current = previous;
    const currentContent = String(current.content ?? "");
    const original = base ?? { content: "" };
    const originalContent = String(original.content ?? "");
    let choices = [...(old?.conflicts ?? [])];
    let revision = old?.revision ?? null;

    // 用户显式解决冲突
    if (
      change.resolve &&
      old?.revision === change.baseRevision &&
      JSON.stringify(choices) === JSON.stringify(change.resolve)
    ) {
      return {
        gid,
        kind,
        syncKey,
        body: {
          content: nextContent,
          updated_at: Math.max(Number(current.updated_at) || 0, Number(nextBody.updated_at) || Date.now()),
          updated_by: "user",
          last_synthesized_at: Math.max(Number(current.last_synthesized_at) || 0, Number(nextBody.last_synthesized_at) || 0) || null,
        },
        revision: change.op,
        conflicts: [],
      };
    }

    // 内容无变化，仅合并较新的时间戳
    if (nextContent === currentContent) {
      return {
        gid,
        kind,
        syncKey,
        body: {
          ...current,
          updated_at: Math.max(Number(current.updated_at) || 0, Number(nextBody.updated_at) || 0),
          last_synthesized_at: Math.max(Number(current.last_synthesized_at) || 0, Number(nextBody.last_synthesized_at) || 0) || null,
        },
        revision,
        conflicts: choices,
      };
    }

    // 任一侧为空（例如新绑定一端尚未综合画像）→ 直接采纳非空侧，避免无意义冲突
    if (!currentContent.trim() && !choices.length) {
      return { gid, kind, syncKey, body: nextBody, revision: change.op, conflicts: [] };
    }
    if (!nextContent.trim() && originalContent === currentContent && (old?.revision ?? null) === change.baseRevision) {
      // 用户主动清空画像
      return { gid, kind, syncKey, body: nextBody, revision: change.op, conflicts: [] };
    }
    if (!nextContent.trim() && !originalContent.trim()) {
      // 另一端空画像的初始快照，保留当前非空画像
      return old!;
    }

    // 顺序更新（未并发分叉）
    if (!choices.length && currentContent === originalContent && (old?.revision ?? null) === change.baseRevision) {
      return { gid, kind, syncKey, body: nextBody, revision: change.op, conflicts: [] };
    }

    // 并发修改：两端均非用户手改（后台 Dreaming 自动综合）→ 取 updated_at 较新者，避免无谓打扰
    const currentIsUser = String(current.updated_by ?? "") === "user";
    const nextIsUser = String(nextBody.updated_by ?? "") === "user";
    if (!choices.length && !currentIsUser && !nextIsUser) {
      const winner = Number(nextBody.updated_at) >= Number(current.updated_at) ? nextBody : current;
      return {
        gid,
        kind,
        syncKey,
        body: winner,
        revision: winner === nextBody ? change.op : revision,
        conflicts: [],
      };
    }

    // 涉及手动编辑的并发冲突：保留候选版本交由用户合并
    choices = [...new Set([...(choices.length ? choices : [currentContent]), nextContent])].filter((s) => s.trim()).sort();
    return {
      gid,
      kind,
      syncKey,
      body: {
        ...current,
        content: old?.conflicts.length ? currentContent : originalContent || currentContent,
        updated_at: Math.max(Number(current.updated_at) || 0, Number(nextBody.updated_at) || 0),
      },
      revision: change.op,
      conflicts: choices,
    };
  }

  // kind === "scope_item"
  if (!body || old?.body === null) return { gid, kind, syncKey, body: null, revision: null, conflicts: [] };
  const previous = old?.body;
  if (!previous) return { gid, kind, syncKey, body, revision: change.op, conflicts: [] };
  const current = previous;
  const original = base ?? {};
  const protectedItem = (b: V2Body) => b.locked === 1 || b.source === "user" || b.source === "asked";
  if (change.actor !== "user" && protectedItem(current) && !protectedItem(original)) return old!;
  if (current.deleted_at && !original.deleted_at && !body.deleted_at) return old!;

  const result: V2Body = { ...current };
  let revision = old?.revision ?? null;
  let choices = [...(old?.conflicts ?? [])];
  for (const field of v2Columns.scope_item) {
    if (field === "local_id") {
      result.local_id = current.local_id ?? body.local_id ?? null;
      continue;
    }
    const next = body[field]!;
    if (
      field === "text" &&
      change.resolve &&
      old?.revision === change.baseRevision &&
      JSON.stringify(choices) === JSON.stringify(change.resolve)
    ) {
      revision = change.op;
      result.text = next;
      choices = [];
    } else if (next !== original[field]) {
      if (field === "text") revision = change.op;
      if (
        field === "text" &&
        (choices.length || (current.text !== next && (current.text !== original.text || (old?.revision ?? null) !== change.baseRevision)))
      ) {
        choices = [...new Set([...(choices.length ? choices : [String(current.text)]), String(next)])].sort();
        result.text = old?.conflicts.length ? current.text! : (original.text ?? "");
      } else if (field === "source" && ["user", "asked"].includes(String(current.source)) && !["user", "asked"].includes(String(next))) {
        continue;
      } else if (field === "updated_at") {
        result[field] = Math.max(Number(current[field]), Number(next));
      } else {
        result[field] = next;
      }
    }
  }
  if (result.deleted_at) {
    choices = [];
    if (!original.deleted_at && body.deleted_at) {
      result.text = body.text!;
      revision = change.op;
    }
  }
  return { gid, kind, syncKey, body: result, revision, conflicts: choices };
}

function applyV2(u: string, d: V2Document): boolean {
  const scope = resolveLocalScope(u, d.syncKey);
  if (!scope) return false; // 仅作为中转托管该槽位，本机未绑定实体时跳过本地落库

  const m = v2Mapping(u, d.gid);
  let key = m?.local_key ?? null;
  let changed = false;

  sql("UPDATE sync_account SET applying=1 WHERE user_id=?").run(u);
  try {
    if (d.kind === "profile") {
      const incomingContent = String(d.body?.content ?? "").trim();
      const prev = readMemoryProfile(scope);
      if (prev.content.trim() !== incomingContent) {
        const actor = d.body?.updated_by === "user" ? "user" : "sync";
        saveMemoryProfile(scope, incomingContent, {
          actor,
          note: "跨设备同步更新",
          synthesizedAt: typeof d.body?.last_synthesized_at === "number" ? d.body.last_synthesized_at : undefined,
          now: Math.max(Date.now(), Number(d.body?.updated_at) || 0),
        });
        changed = true;
      }
      sql(
        "INSERT INTO sync_v2_map(user_id,kind,sync_key,local_key,gid) VALUES(?,?,?,?,?) ON CONFLICT(user_id,gid) DO UPDATE SET local_key=excluded.local_key",
      ).run(u, "profile", d.syncKey, "profile", d.gid);
      return changed;
    }

    // kind === "scope_item"
    if (scope.type === "user") return false;
    const b = d.body;
    if (b) {
      if (!key) {
        const preferred = typeof b.local_id === "string" && LOCAL_ITEM_ID_RE.test(b.local_id) ? b.local_id : null;
        if (preferred && !sql("SELECT 1 FROM memory_items WHERE user_id=? AND id=?").get(u, preferred)) {
          key = preferred;
        } else {
          key = (scope.type === "channel" ? "cmem_" : "m_") + randomId().slice(0, 12);
        }
      }
      const botId = scope.type === "bot" ? scope.id : null;
      const exists = sql("SELECT 1 FROM memory_items WHERE user_id=? AND id=?").get(u, key);
      const itemArgs = [
        b.text ?? "",
        b.source ?? "agent",
        b.tier ?? "active",
        b.kind ?? "fact",
        b.locked ?? 0,
        b.created_at ?? 0,
        b.updated_at ?? 0,
        b.observed_at ?? null,
        b.valid_until ?? null,
        b.deleted_at ?? null,
      ];
      if (exists) {
        sql(
          `UPDATE memory_items
           SET text=?, source=?, tier=?, kind=?, locked=?, created_at=?, updated_at=?, observed_at=?, valid_until=?, deleted_at=?,
               scope_type=?, scope_id=?, bot_id=?
           WHERE user_id=? AND id=?`,
        ).run(...itemArgs, scope.type, scope.id, botId, u, key);
      } else {
        sql(
          `INSERT INTO memory_items
             (user_id, id, text, source, tier, kind, locked, created_at, updated_at, observed_at, valid_until, deleted_at, scope_type, scope_id, bot_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(u, key, ...itemArgs, scope.type, scope.id, botId);
      }
      const row = sql("SELECT rowid FROM memory_items WHERE user_id=? AND id=?").get(u, key) as { rowid: number } | undefined;
      if (row) {
        sql("DELETE FROM memory_items_fts WHERE rowid=?").run(row.rowid);
        if (!b.deleted_at && typeof b.text === "string" && b.text.trim()) {
          sql("INSERT INTO memory_items_fts(rowid,text) VALUES(?,?)").run(row.rowid, ftsIndexText(b.text));
        }
      }
      changed = true;
    } else if (key) {
      const row = sql("SELECT rowid FROM memory_items WHERE user_id=? AND id=?").get(u, key) as { rowid: number } | undefined;
      if (row) sql("DELETE FROM memory_items_fts WHERE rowid=?").run(row.rowid);
      sql("DELETE FROM memory_log WHERE user_id=? AND item_id=?").run(u, key);
      sql("DELETE FROM memory_items WHERE user_id=? AND id=?").run(u, key);
      key = null;
      changed = true;
    }
    sql(
      "INSERT INTO sync_v2_map(user_id,kind,sync_key,local_key,gid) VALUES(?,?,?,?,?) ON CONFLICT(user_id,gid) DO UPDATE SET local_key=excluded.local_key",
    ).run(u, "scope_item", d.syncKey, key, d.gid);
    return changed;
  } finally {
    sql("UPDATE sync_account SET applying=0 WHERE user_id=?").run(u);
  }
}

function commitV2(u: string, c: V2Change, local: boolean): boolean {
  const old = v2Stored(u, c.gid);
  const d = mergeV2(old && decodeV2(old), c);
  let applied = false;
  if (!local || JSON.stringify(d.body) !== JSON.stringify(c.body)) {
    applied = applyV2(u, d);
  }
  saveV2Doc(u, d);
  return applied;
}

export function flushRelayV2(u: string, gid?: string): number {
  return transaction(() => {
    const batch = stagedV2(u, 48, gid);
    for (const c of batch) {
      commitV2(u, c, true);
      sql("DELETE FROM sync_v2_dirty WHERE user_id=? AND op=?").run(u, c.op);
    }
    return batch.length;
  });
}

function validateV2Body(kind: SyncV2Kind, b: V2Body | null): void {
  if (b === null) return;
  if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length !== v2Columns[kind].length) {
    throw new Error("V2 同步字段不完整");
  }
  const str = (k: string, max: number) => typeof b[k] === "string" && (b[k] as string).length <= max;
  const num = (k: string) => typeof b[k] === "number" && Number.isSafeInteger(b[k]) && Number(b[k]) >= 0;
  let valid = v2Columns[kind].every((k) => Object.hasOwn(b, k));
  if (kind === "profile") {
    valid &&=
      str("content", PROFILE_LIMITS.maxChars) &&
      num("updated_at") &&
      str("updated_by", 64) &&
      (b.last_synthesized_at === null || num("last_synthesized_at"));
  } else {
    valid &&=
      str("text", 500) &&
      !!b.text &&
      ["asked", "agent", "user", "auto"].includes(String(b.source)) &&
      ["active", "core", "archive"].includes(String(b.tier)) &&
      ["fact", "preference", "constraint"].includes(String(b.kind)) &&
      (b.locked === 0 || b.locked === 1) &&
      ["created_at", "updated_at"].every(num) &&
      ["observed_at", "valid_until", "deleted_at"].every((k) => b[k] === null || num(k)) &&
      (b.local_id === null || str("local_id", 64));
  }
  if (!valid) throw new Error("V2 同步数据格式无效");
}

function validateV2Key(d: { kind: SyncV2Kind; syncKey: string; gid: string }): void {
  if (!d || !syncV2Kinds.includes(d.kind) || !isValidV2SyncKey(d.kind, d.syncKey) || typeof d.gid !== "string") {
    throw new Error("V2 同步对象标识无效");
  }
  if (d.kind === "profile") {
    if (d.gid !== `profile:${d.syncKey}`) throw new Error("画像同步标识不匹配");
  } else {
    if (!/^[0-9a-f]{32}:[0-9a-f]{32}$/.test(d.gid)) throw new Error("条目同步标识无效");
  }
}

function validV2Choices(v: unknown, kind: SyncV2Kind): boolean {
  const max = kind === "profile" ? PROFILE_LIMITS.maxChars : 500;
  return Array.isArray(v) && v.every((s) => typeof s === "string" && s.length <= max);
}

function validateV2Change(c: V2Change): void {
  validateV2Key(c);
  if (c.baseRevision !== null && !idPattern.test(c.baseRevision)) throw new Error("V2 基础版本无效");
  if (typeof c.op !== "string" || !idPattern.test(c.op) || (c.resolve && !validV2Choices(c.resolve, c.kind))) {
    throw new Error("V2 同步变更无效");
  }
  validateV2Body(c.kind, c.base);
  validateV2Body(c.kind, c.body);
  if (c.kind === "profile" && !c.body) throw new Error("画像内容无效");
}

function validateV2Document(d: V2Document): void {
  validateV2Key(d);
  if (d.revision !== null && !idPattern.test(d.revision)) throw new Error("V2 文档版本无效");
  if (!validV2Choices(d.conflicts, d.kind)) throw new Error("V2 冲突列表无效");
  validateV2Body(d.kind, d.body);
}

function validateIncomingSlot(raw: unknown, device: string): ScopeSlotPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("槽位格式无效");
  const r = raw as Record<string, unknown>;
  const scopeType = r.scopeType;
  if (scopeType !== "bot" && scopeType !== "channel") throw new Error("槽位类型无效");
  if (!isValidScopeSyncKey(r.syncKey, scopeType)) throw new Error("槽位 syncKey 无效");
  const name = typeof r.name === "string" ? r.name.trim().slice(0, 60) : "";
  if (!name) throw new Error("槽位名称不能为空");
  const meta = parseSlotMeta(scopeType, r.meta, name);
  const itemCount = typeof r.itemCount === "number" && Number.isSafeInteger(r.itemCount) && r.itemCount >= 0 ? r.itemCount : 0;
  const hasProfile = Boolean(r.hasProfile);
  const updatedAt = typeof r.updatedAt === "number" && Number.isSafeInteger(r.updatedAt) && r.updatedAt >= 0 ? r.updatedAt : Date.now();
  return {
    syncKey: r.syncKey,
    scopeType,
    name,
    meta,
    originDevice: typeof r.originDevice === "string" && idPattern.test(r.originDevice) ? r.originDevice : device,
    itemCount,
    hasProfile,
    updatedAt,
  };
}

/** 刷新本机所有已绑定 Bot / 群组的槽位元数据到 sync_scope_slot，返回本机槽位列表。 */
export function refreshLocalBoundSlots(u: string): ScopeSlotPayload[] {
  const a = account(u);
  if (!a) return [];
  const bindings = sql("SELECT * FROM sync_scope_binding WHERE user_id=?").all(u) as BindingRow[];
  const out: ScopeSlotPayload[] = [];
  for (const b of bindings) {
    const payload = buildLocalSlotPayload(u, b, a.device);
    if (!payload) continue;
    upsertSlotRow(u, payload);
    out.push(payload);
  }
  return out;
}

/** 中转侧：合并客户端提交的本地已绑定槽位目录，刷新中转自身目录并返回全局最新目录。 */
export function serveCatalogV2(u: string, peerDevice: string, incomingSlots: unknown[]): ScopeSlotPayload[] {
  return transaction(() => {
    flushRelayV2(u);
    refreshLocalBoundSlots(u);
    if (incomingSlots.length > 200) throw new Error("单次同步槽位数量超限");
    for (const raw of incomingSlots) {
      const slot = validateIncomingSlot(raw, peerDevice);
      upsertSlotRow(u, slot);
    }
    const rows = sql("SELECT * FROM sync_scope_slot WHERE user_id=? ORDER BY scope_type, updated_at DESC").all(u) as SlotRow[];
    return rows.map((r) => {
      const decoded = decodeSlotRow(r);
      const relayCounts = computeRelaySlotCounts(u, r.sync_key);
      // 取本地/已登记与中转文档计数中的较大值，避免刚发布未推完时显示为 0
      const itemCount = Math.max(relayCounts.itemCount, decoded.itemCount);
      const hasProfile = relayCounts.hasProfile || decoded.hasProfile;
      return { ...decoded, itemCount, hasProfile };
    });
  });
}

/** 客户端：用中转返回的全局目录刷新本机缓存。 */
export function cacheRemoteCatalogV2(u: string, remoteSlots: ScopeSlotPayload[]): void {
  transaction(() => {
    const seen = new Set<string>();
    for (const raw of remoteSlots) {
      const slot = validateIncomingSlot(raw, raw.originDevice || account(u)?.device || randomId());
      seen.add(slot.syncKey);
      sql(
        `INSERT INTO sync_scope_slot (user_id, sync_key, scope_type, name, meta_json, origin_device, item_count, has_profile, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, sync_key) DO UPDATE SET
           name = excluded.name,
           meta_json = excluded.meta_json,
           origin_device = excluded.origin_device,
           item_count = excluded.item_count,
           has_profile = excluded.has_profile,
           updated_at = excluded.updated_at`,
      ).run(
        u,
        slot.syncKey,
        slot.scopeType,
        slot.name,
        JSON.stringify(slot.meta),
        slot.originDevice,
        slot.itemCount,
        slot.hasProfile ? 1 : 0,
        slot.updatedAt,
      );
    }
    // 清理中转上已不存在且本机未绑定的陈旧缓存
    const existing = sql("SELECT sync_key FROM sync_scope_slot WHERE user_id=?").all(u) as { sync_key: string }[];
    for (const r of existing) {
      if (!seen.has(r.sync_key) && !bindingByKey(u, r.sync_key)) {
        sql("DELETE FROM sync_scope_slot WHERE user_id=? AND sync_key=?").run(u, r.sync_key);
      }
    }
  });
}

export function acceptPushV2(u: string, device: string, changes: V2Change[]): boolean {
  let anyApplied = false;
  transaction(() => {
    for (const c of changes) {
      validateV2Change(c);
      if (c.syncKey !== "user" && !slotRow(u, c.syncKey)) {
        throw new Error(`同步槽位未在中转登记：${c.syncKey}`);
      }
      if (sql("SELECT 1 FROM sync_v2_receipt WHERE user_id=? AND device=? AND op=?").get(u, device, c.op)) continue;
      flushRelayV2(u, c.gid);
      const old = v2Stored(u, c.gid);
      if ((old && (old.kind !== c.kind || old.sync_key !== c.syncKey)) || (!old && c.kind !== "profile" && !c.gid.startsWith(device + ":"))) {
        throw new Error("V2 对象来源无效");
      }
      if (commitV2(u, c, false)) anyApplied = true;
      sql("INSERT INTO sync_v2_receipt VALUES(?,?,?)").run(u, device, c.op);
    }
  });
  return anyApplied;
}

export function acknowledgeV2(u: string, batch: V2Change[]): void {
  transaction(() => {
    for (const c of batch) {
      const m = v2Mapping(u, c.gid);
      sql("DELETE FROM sync_v2_flight WHERE user_id=? AND gid=?").run(u, c.gid);
      if (m?.local_key || c.kind === "profile") {
        const textChanged =
          c.kind === "profile"
            ? (c.base?.content ?? "") !== (c.body?.content ?? "")
            : (c.base?.text ?? undefined) !== c.body?.text || (!c.base?.deleted_at && !!c.body?.deleted_at);
        saveV2Doc(u, {
          gid: c.gid,
          kind: c.kind,
          syncKey: c.syncKey,
          body: c.body,
          revision: textChanged || c.resolve ? c.op : c.baseRevision,
          conflicts: c.resolve ? [] : (JSON.parse(v2Stored(u, c.gid)?.conflicts ?? "[]") as string[]),
        });
      }
      sql("DELETE FROM sync_v2_dirty WHERE user_id=? AND op=?").run(u, c.op);
    }
  });
}

/** 中转侧：按客户端请求的各 syncKey 游标增量下发已绑定作用域的文档（未绑定槽位绝不下发）。 */
export function feedV2(u: string, cursors: Record<string, number>): { docs: V2Document[]; cursors: Record<string, number> } {
  return transaction(() => {
    flushRelayV2(u);
    const entries = Object.entries(cursors).filter(
      ([k, v]) => (k === "user" || SCOPE_KEY_RE.test(k)) && typeof v === "number" && Number.isSafeInteger(v) && v >= 0,
    );
    if (entries.length > 200) throw new Error("单次拉取作用域数量超限");
    const nextCursors: Record<string, number> = Object.fromEntries(entries);
    if (entries.length === 0) return { docs: [], cursors: nextCursors };

    const candidates: V2DocRow[] = [];
    for (const [syncKey, afterSeq] of entries) {
      const rows = sql("SELECT * FROM sync_v2_doc WHERE user_id=? AND sync_key=? AND seq>? ORDER BY seq LIMIT 48").all(
        u,
        syncKey,
        afterSeq,
      ) as V2DocRow[];
      candidates.push(...rows);
    }
    candidates.sort((a, b) => a.seq - b.seq);

    const docs: V2Document[] = [];
    let bytes = 0;
    for (const r of candidates) {
      if (docs.length >= 48) break;
      const estimated = (r.body?.length ?? 0) * 3 + 256;
      if (docs.length > 0 && bytes + estimated > 512 * 1024) break;
      docs.push(decodeV2(r));
      nextCursors[r.sync_key] = Math.max(nextCursors[r.sync_key] ?? 0, r.seq);
      bytes += estimated;
    }
    return { docs, cursors: nextCursors };
  });
}

export function clientCursorsV2(u: string): Record<string, number> {
  const acc = sql("SELECT v2_cursor FROM sync_account WHERE user_id=?").get(u) as { v2_cursor?: number } | undefined;
  const out: Record<string, number> = { user: Number(acc?.v2_cursor ?? 0) };
  const bindings = sql("SELECT sync_key, cursor FROM sync_scope_binding WHERE user_id=?").all(u) as {
    sync_key: string;
    cursor: number;
  }[];
  for (const b of bindings) out[b.sync_key] = Number(b.cursor ?? 0);
  return out;
}

export function receiveV2(
  u: string,
  docs: V2Document[],
  nextCursors: Record<string, number>,
): { applied: boolean; changed: boolean } {
  return transaction(() => {
    if (docs.some((d) => sql("SELECT 1 FROM sync_v2_dirty WHERE user_id=? AND gid=?").get(u, d.gid))) {
      return { applied: false, changed: false };
    }
    let changed = false;
    for (const d of docs) {
      validateV2Document(d);
      if (applyV2(u, d)) changed = true;
      saveV2Doc(u, d);
    }
    if (typeof nextCursors.user === "number" && Number.isSafeInteger(nextCursors.user) && nextCursors.user >= 0) {
      sql("UPDATE sync_account SET v2_cursor=? WHERE user_id=?").run(nextCursors.user, u);
    }
    for (const [syncKey, seq] of Object.entries(nextCursors)) {
      if (syncKey === "user" || !SCOPE_KEY_RE.test(syncKey)) continue;
      if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0) {
        sql("UPDATE sync_scope_binding SET cursor=? WHERE user_id=? AND sync_key=?").run(seq, u, syncKey);
      }
    }
    return { applied: true, changed };
  });
}

// ---------- 用户操作：发布、手动绑定、一键新建并绑定、解绑、解决冲突 ----------

/** 将本机 Bot / 群组发布为一个新的跨设备同步槽位，并开始同步其 L1 条目与 L2 画像。 */
export function publishLocalScope(u: string, scopeType: SyncScopeEntityType, localScopeId: string): { syncKey: string } {
  return transaction(() => {
    const a = account(u);
    if (!a) throw new Error("请先开启跨设备记忆同步");
    if (bindingByLocal(u, scopeType, localScopeId)) throw new Error("该对象已开启跨设备同步");
    if (scopeType === "bot") {
      const bot = getBot(localScopeId);
      if (!bot || bot.archivedAt || bot.owner !== u) throw new Error("找不到该 Bot 或无权操作");
    } else {
      const ch = getBotChannel(localScopeId);
      if (!ch || ch.archivedAt || ch.owner !== u) throw new Error("找不到该群组或无权操作");
    }
    const syncKey = `${scopeType === "bot" ? "bot" : "ch"}_${randomId()}`;
    const now = Date.now();
    sql(
      "INSERT INTO sync_scope_binding (user_id, scope_type, local_scope_id, sync_key, cursor, created_at) VALUES (?, ?, ?, ?, 0, ?)",
    ).run(u, scopeType, localScopeId, syncKey, now);
    const binding = bindingByKey(u, syncKey)!;
    const slot = buildLocalSlotPayload(u, binding, a.device)!;
    upsertSlotRow(u, slot);
    seedBoundScopeRows(u, scopeType, localScopeId);
    if (!a.link_id) {
      flushRelayV2(u);
    }
    return { syncKey };
  });
}

/** 将本机已有 Bot / 群组手动绑定到一个远端已发布的同步槽位（严格同类型、1 对 1，双端存量记忆并集合并）。 */
export function bindLocalScope(
  u: string,
  scopeType: SyncScopeEntityType,
  localScopeId: string,
  syncKey: string,
): { syncKey: string; localScopeId: string } {
  return transaction(() => {
    const a = account(u);
    if (!a) throw new Error("请先开启跨设备记忆同步");
    if (!isValidScopeSyncKey(syncKey, scopeType)) throw new Error("同步槽位标识与类型不匹配");
    const slot = slotRow(u, syncKey);
    if (!slot) throw new Error("找不到对应的远端同步槽位，请先刷新同步状态");
    if (slot.scope_type !== scopeType) throw new Error("不允许跨类型绑定（Bot 只能匹配 Bot，群组只能匹配群组）");
    if (bindingByKey(u, syncKey)) throw new Error("该远端槽位已绑定到本机其他对象，请先解绑");
    if (bindingByLocal(u, scopeType, localScopeId)) throw new Error("本机该对象已绑定其他同步槽位，请先解绑");

    if (scopeType === "bot") {
      const bot = getBot(localScopeId);
      if (!bot || bot.archivedAt || bot.owner !== u) throw new Error("找不到该 Bot 或无权操作");
    } else {
      const ch = getBotChannel(localScopeId);
      if (!ch || ch.archivedAt || ch.owner !== u) throw new Error("找不到该群组或无权操作");
    }

    sql(
      "INSERT INTO sync_scope_binding (user_id, scope_type, local_scope_id, sync_key, cursor, created_at) VALUES (?, ?, ?, ?, 0, ?)",
    ).run(u, scopeType, localScopeId, syncKey, Date.now());

    // 先种子化本机存量（若本机已有记忆/画像，确保合并而不是丢失）
    seedBoundScopeRows(u, scopeType, localScopeId);

    // 若本机是中转，中转的 sync_v2_doc 可能已托管了其他客户端推上来的记忆，立即落盘到本地并合并本地存量
    if (!a.link_id) {
      const existingDocs = sql("SELECT * FROM sync_v2_doc WHERE user_id=? AND sync_key=? ORDER BY seq").all(u, syncKey) as V2DocRow[];
      for (const r of existingDocs) {
        const d = decodeV2(r);
        // 若本地对该 profile 已有内容，交由 flushRelayV2 走 mergeV2，避免覆盖本地手动画像
        if (d.kind === "profile") {
          const scope = resolveLocalScope(u, syncKey)!;
          if (readMemoryProfile(scope).content.trim()) continue;
        }
        applyV2(u, d);
      }
      flushRelayV2(u);
    }
    return { syncKey, localScopeId };
  });
}

function pickLocalEngine(preferred?: string): string {
  const enabled = Object.entries(config().agents)
    .filter(([id, c]) => c.enabled && isBuiltin(id))
    .map(([id]) => id);
  if (preferred && isBuiltin(preferred) && enabled.includes(preferred)) return preferred;
  if (enabled.length > 0) return enabled[0]!;
  throw new Error("本机尚未启用任何智能体引擎，请先在「智能体引擎」中启用后再新建 Bot");
}

/** 对端不存在时：按远端槽位模板在本机一键新建同名 Bot / 群组并自动绑定同步。 */
export function createAndBindScope(
  u: string,
  syncKey: string,
  overrideName?: string,
): { syncKey: string; scopeType: SyncScopeEntityType; localScopeId: string; name: string } {
  const a = account(u);
  if (!a) throw new Error("请先开启跨设备记忆同步");
  if (!isValidScopeSyncKey(syncKey)) throw new Error("同步槽位标识无效");
  const row = slotRow(u, syncKey);
  if (!row) throw new Error("找不到对应的远端同步槽位，请先刷新同步状态");
  if (bindingByKey(u, syncKey)) throw new Error("该远端槽位已绑定到本机对象");

  const slot = decodeSlotRow(row);
  const name = overrideName?.trim() || slot.name;

  if (slot.scopeType === "bot") {
    const meta = slot.meta as BotSlotMeta;
    const engine = pickLocalEngine(meta.engine);
    const bot = createBot(u, {
      name,
      description: meta.description,
      soul: meta.soul,
      avatar: meta.avatar,
      engine,
    });
    bindLocalScope(u, "bot", bot.id, syncKey);
    return { syncKey, scopeType: "bot", localScopeId: bot.id, name: bot.name };
  }

  const meta = slot.meta as ChannelSlotMeta;
  const ch = createBotChannel(u, {
    name,
    title: meta.title,
    instructions: meta.instructions,
    icon: meta.icon,
    color: meta.color,
    avatar: meta.avatar,
    isolated: meta.isolated,
    autoRoute: meta.autoRoute,
  });
  bindLocalScope(u, "channel", ch.id, syncKey);
  return { syncKey, scopeType: "channel", localScopeId: ch.id, name: ch.name };
}

/** 解除本机 Bot / 群组的跨设备同步绑定（保留本机所有记忆与画像；中转侧保留槽位供其他设备继续同步）。 */
export function unbindLocalScope(u: string, scopeType: SyncScopeEntityType, localScopeId: string): boolean {
  return transaction(() => {
    const b = bindingByLocal(u, scopeType, localScopeId);
    if (!b) return false;
    const a = account(u);
    sql("DELETE FROM sync_scope_binding WHERE user_id=? AND scope_type=? AND local_scope_id=?").run(u, scopeType, localScopeId);
    sql("DELETE FROM sync_v2_dirty WHERE user_id=? AND sync_key=?").run(u, b.sync_key);
    sql("DELETE FROM sync_v2_flight WHERE user_id=? AND gid IN (SELECT gid FROM sync_v2_map WHERE user_id=? AND sync_key=?)").run(
      u,
      u,
      b.sync_key,
    );
    sql("DELETE FROM sync_v2_map WHERE user_id=? AND sync_key=?").run(u, b.sync_key);
    if (a?.link_id) {
      // 客户端解绑后清理本机同步缓存文档，方便下次重绑从 0 全量拉取
      sql("DELETE FROM sync_v2_doc WHERE user_id=? AND sync_key=?").run(u, b.sync_key);
    }
    return true;
  });
}

/** 在本地删除 Bot 或群组前调用：安全解除其全部关联同步绑定，避免触发器将删除扩散到其他设备。 */
export function unbindAllBindingsForEntity(scopeType: SyncScopeEntityType, localScopeId: string): void {
  const rows = sql("SELECT user_id FROM sync_scope_binding WHERE scope_type=? AND local_scope_id=?").all(scopeType, localScopeId) as {
    user_id: string;
  }[];
  for (const r of rows) {
    unbindLocalScope(r.user_id, scopeType, localScopeId);
  }
}

export function resolveV2Conflict(u: string, gid: string, choices: string[], text: string): void {
  transaction(() => {
    const old = v2Stored(u, gid);
    if (!old?.body || !choices?.length || old.conflicts !== JSON.stringify(choices)) {
      throw new Error("冲突版本已变化，请刷新");
    }
    const d = decodeV2(old);
    const maxLen = d.kind === "profile" ? PROFILE_LIMITS.maxChars : 500;
    if (typeof text !== "string" || (d.kind === "scope_item" && !text.trim()) || text.length > maxLen) {
      throw new Error("解决内容无效");
    }
    const m = v2Mapping(u, gid);
    const snap = m ? snapshotV2(u, m) : null;
    if (!snap || (d.kind === "scope_item" && snap.deleted_at)) throw new Error("这条记忆已删除");
    if (d.kind === "profile") {
      d.body = { ...snap, content: text.trim(), updated_at: Date.now(), updated_by: "user" };
    } else {
      d.body = { ...snap, text: text.trim(), updated_at: Date.now() };
    }
    applyV2(u, d);
    sql(
      `INSERT INTO sync_v2_dirty(user_id,gid,kind,sync_key,op,resolution)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(user_id,gid) DO UPDATE SET op=excluded.op, resolution=excluded.resolution`,
    ).run(u, gid, d.kind, d.syncKey, randomId(), JSON.stringify(choices));
  });
}

export function syncV2Conflicts(u: string): V2ConflictInfo[] {
  const rows = sql("SELECT * FROM sync_v2_doc WHERE user_id=? AND conflicts!='[]'").all(u) as V2DocRow[];
  const out: V2ConflictInfo[] = [];
  for (const r of rows) {
    const d = decodeV2(r);
    // 仅展示本机已绑定的槽位（或个人画像）的冲突
    if (d.syncKey !== "user" && !bindingByKey(u, d.syncKey)) continue;
    const scopeType = scopeTypeOfSyncKey(d.syncKey);
    let scopeName = "个人综合画像";
    if (d.syncKey !== "user") {
      const b = bindingByKey(u, d.syncKey);
      if (b?.scope_type === "bot") scopeName = getBot(b.local_scope_id)?.name ?? slotRow(u, d.syncKey)?.name ?? d.syncKey;
      else if (b?.scope_type === "channel")
        scopeName = getBotChannel(b.local_scope_id)?.name ?? slotRow(u, d.syncKey)?.name ?? d.syncKey;
    }
    out.push({
      gid: d.gid,
      kind: d.kind,
      syncKey: d.syncKey,
      scopeType,
      scopeName,
      text: String(d.kind === "profile" ? (d.body?.content ?? "") : (d.body?.text ?? "")),
      choices: d.conflicts,
    });
  }
  return out;
}

export function pendingV2Count(u: string): number {
  const row = sql("SELECT count(*) AS n FROM sync_v2_dirty WHERE user_id=?").get(u) as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

/** 构造设置页「Bot 与群组记忆同步」所需的本机对象、绑定状态与远端槽位目录。 */
export function scopeSyncOverview(u: string): {
  localBots: LocalBotSyncEntry[];
  localChannels: LocalChannelSyncEntry[];
  remoteSlots: RemoteSlotSyncEntry[];
} {
  const bindings = sql("SELECT * FROM sync_scope_binding WHERE user_id=?").all(u) as BindingRow[];
  const byLocal = new Map<string, BindingRow>();
  const byKey = new Map<string, BindingRow>();
  for (const b of bindings) {
    byLocal.set(`${b.scope_type}:${b.local_scope_id}`, b);
    byKey.set(b.sync_key, b);
  }

  const botRows = sql("SELECT id, name, description, avatar, engine, expert_id FROM bots WHERE owner=? AND archived_at IS NULL ORDER BY is_primary DESC, updated_at DESC").all(u) as {
    id: string;
    name: string;
    description: string;
    avatar: string | null;
    engine: string | null;
    expert_id: string;
  }[];
  const localBots: LocalBotSyncEntry[] = botRows.map((b) => {
    const stats = countLocalScopeStats(u, "bot", b.id);
    const engine = b.engine && isBuiltin(b.engine) ? b.engine : isBuiltin(b.expert_id) ? b.expert_id : undefined;
    return {
      id: b.id,
      name: b.name,
      description: b.description || "",
      ...(b.avatar ? { avatar: b.avatar } : {}),
      ...(engine ? { engine } : {}),
      itemCount: stats.itemCount,
      hasProfile: stats.hasProfile,
      syncKey: byLocal.get(`bot:${b.id}`)?.sync_key ?? null,
    };
  });

  const chRows = sql("SELECT id, name, title, icon, color, avatar FROM bot_channels WHERE owner=? AND archived_at IS NULL ORDER BY updated_at DESC").all(u) as {
    id: string;
    name: string;
    title: string;
    icon: string;
    color: string;
    avatar: string | null;
  }[];
  const localChannels: LocalChannelSyncEntry[] = chRows.map((c) => {
    const stats = countLocalScopeStats(u, "channel", c.id);
    return {
      id: c.id,
      name: c.name,
      title: c.title || "",
      icon: c.icon || "#",
      color: c.color || "#5b7cfa",
      ...(c.avatar ? { avatar: c.avatar } : {}),
      itemCount: stats.itemCount,
      hasProfile: stats.hasProfile,
      syncKey: byLocal.get(`channel:${c.id}`)?.sync_key ?? null,
    };
  });

  const isRelay = Boolean(account(u) && !account(u)!.link_id);
  const slotRows = sql("SELECT * FROM sync_scope_slot WHERE user_id=? ORDER BY scope_type, updated_at DESC").all(u) as SlotRow[];
  const remoteSlots: RemoteSlotSyncEntry[] = slotRows.map((r) => {
    const decoded = decodeSlotRow(r);
    const b = byKey.get(r.sync_key);
    let boundLocalName: string | null = null;
    if (b) {
      boundLocalName =
        b.scope_type === "bot"
          ? localBots.find((x) => x.id === b.local_scope_id)?.name ?? null
          : localChannels.find((x) => x.id === b.local_scope_id)?.name ?? null;
    }
    const candidates = decoded.scopeType === "bot" ? localBots : localChannels;
    const norm = decoded.name.trim().toLowerCase();
    const nameMatches = b
      ? []
      : candidates
          .filter((x) => !x.syncKey && x.name.trim().toLowerCase() === norm)
          .map((x) => ({ id: x.id, name: x.name }));
    const counts = isRelay ? computeRelaySlotCounts(u, r.sync_key) : null;
    return {
      ...decoded,
      itemCount: counts ? Math.max(counts.itemCount, decoded.itemCount) : decoded.itemCount,
      hasProfile: counts ? counts.hasProfile || decoded.hasProfile : decoded.hasProfile,
      boundLocalId: b?.local_scope_id ?? null,
      boundLocalName,
      nameMatches,
    };
  });

  return { localBots, localChannels, remoteSlots };
}
