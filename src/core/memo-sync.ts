import { onLocalMemoChange } from "../channels/web/memo-file.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { IMAGE_LIMIT } from "../channels/web/memo-storage.js";
import { clearMemoIndex } from "./memo-index.js";
import {
  ensureLocalSourceBySyncKey,
  localMemoDir,
  memoHistoryKey,
  removeMemoSource,
  updateMemoSource,
} from "./memo-sources.js";
import { memoSyncTables } from "./memo-sync-schema.js";
import {
  applyBytesToLocalVault,
  folderHash,
  isTextBytes,
  randomOp,
  readLocal,
  safeLocalFilePath,
  sha256,
  validSyncPath,
  vaultHash,
  walkLocalFiles,
} from "./memo-sync-files.js";
import { localVaults, routes, saveSelection, selectedKeys, validKey, type Route } from "./memo-sync-routes.js";
import { sql, transaction } from "./db.js";
import {
  ensureIdentity,
  getIdentity,
  getOutboundLink,
  linkPost,
  ServiceHttpError,
  listInboundPeers,
  listOutboundLinks,
  registerLinkConsumer,
  touchInboundPeer,
} from "./instance-links.js";
import { MEMO_SYNC_V2 } from "./service-paths.js";
import { getUser } from "./users.js";

const BATCH_ITEMS = 16;
const BATCH_BYTES = 4 * 1024 * 1024;
const active = (u: string) => {
  const user = getUser(u);
  return !!user && !user.disabled;
};

type SyncAccount = {
  user_id: string;
  device: string;
  relay: string | null;
  link_id: string | null;
  cursor: number;
  last_sync: number | null;
  error: string | null;
};

type SyncStateRow = {
  user_id: string;
  vault_key: string;
  rel_path: string;
  hash: string | null;
  revision: string | null;
  mtime: number;
  size: number;
  dirty: number;
};

type SyncDocRow = {
  seq: number;
  user_id: string;
  vault_key: string;
  rel_path: string;
  kind: "vault" | "file" | "folder";
  deleted: number;
  hash: string | null;
  revision: string;
  mtime: number;
  content_type: string | null;
  vault_name: string | null;
  body: Uint8Array | null;
};

export type MemoSyncChange = {
  op: string;
  vaultKey: string;
  relPath: string;
  kind: "vault" | "file" | "folder";
  deleted: boolean;
  baseCursor?: number;
  baseHash: string | null;
  baseRevision: string | null;
  hash: string | null;
  mtime: number;
  vaultName?: string;
  bodyBase64?: string;
};

export type MemoSyncDocPayload = {
  seq: number;
  vaultKey: string;
  relPath: string;
  kind: "vault" | "file" | "folder";
  deleted: boolean;
  hash: string | null;
  revision: string;
  mtime: number;
  vaultName?: string;
  bodyBase64?: string;
};

export type MemoSyncConflictInfo = {
  id: number;
  vaultKey: string;
  vaultName: string;
  relPath: string;
  localHash: string | null;
  remoteHash: string | null;
  isText: boolean;
  localText?: string;
  remoteText?: string;
  createdAt: number;
};

const account = (u: string) => sql("SELECT * FROM memo_sync_account WHERE user_id=?").get(u) as SyncAccount | undefined;

registerLinkConsumer("memo-sync", {
  label: "备忘录同步",
  usesOutbound: (u, linkId) => routes(u).some((r) => r.linkId === linkId),
  onOutboundRemoved: (u, linkId) => {
    const all = routes(u);
    const removed = all.find((r) => r.linkId === linkId);
    if (!removed) return;
    if (all.length === 1) return resetMemoSync(u);
    progress.delete(u);
    running.delete(u);
    for (const key of removed.keys ?? []) clearVault(u, key);
    sql("DELETE FROM memo_sync_route WHERE user_id=? AND link_id=?").run(u, linkId);
    const next = all.find((r) => r.linkId !== linkId)!;
    sql("UPDATE memo_sync_account SET link_id=?,relay=?,cursor=? WHERE user_id=?").run(
      next.linkId,
      getOutboundLink(u, next.linkId)?.remoteDevice ?? null,
      next.cursor,
      u,
    );
  },
});

const findVault = (u: string, key: string) => localVaults(u).find((v) => v.syncKey === key);
const stateRow = (u: string, key: string, rel: string) =>
  sql("SELECT * FROM memo_sync_state WHERE user_id=? AND vault_key=? AND rel_path=?").get(u, key, rel) as
    SyncStateRow | undefined;
const docRow = (u: string, key: string, rel: string) =>
  sql("SELECT * FROM memo_sync_doc WHERE user_id=? AND vault_key=? AND rel_path=?").get(u, key, rel) as
    SyncDocRow | undefined;

function saveState(
  u: string,
  key: string,
  rel: string,
  hash: string | null,
  rev: string | null,
  info = { mtime: 0, size: 0 },
  dirty = false,
) {
  sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
       VALUES(?,?,?,?,?,?,?,?)`).run(u, key, rel, hash, rev, info.mtime, info.size, Number(dirty));
}

function clearVault(u: string, key: string) {
  for (const table of ["memo_sync_state", "memo_sync_conflict", "memo_sync_skip"]) {
    sql(`DELETE FROM ${table} WHERE user_id=? AND vault_key=?`).run(u, key);
  }
}

export function scanLocalVaultsForSync(u: string) {
  if (!account(u)) return;
  const selected = selectedKeys(u);
  const removed = new Set(
    sql("SELECT vault_key FROM memo_sync_state WHERE user_id=? AND rel_path='' AND (hash IS NOT NULL OR dirty=1)")
      .all(u)
      .map((r) => String(r.vault_key)),
  );
  transaction(() => {
    for (const vault of localVaults(u)) {
      const key = vault.syncKey!;
      removed.delete(key);
      if (selected && !selected.has(key)) continue;
      const root = localMemoDir(u, vault.id);
      const { found, skipped } = walkLocalFiles(root);
      sql("DELETE FROM memo_sync_skip WHERE user_id=? AND vault_key=?").run(u, key);
      for (const [rel, reason] of skipped) {
        sql("INSERT INTO memo_sync_skip VALUES(?,?,?,?)").run(u, key, rel, reason);
      }
      const rows = sql("SELECT * FROM memo_sync_state WHERE user_id=? AND vault_key=?").all(u, key) as SyncStateRow[];
      const old = new Map(rows.map((r) => [r.rel_path, r]));
      function observe(rel: string, hash: string | null, info = { mtime: 0, size: 0 }) {
        const prev = old.get(rel);
        const dirty = hash !== (prev?.hash ?? null);
        if (!prev || prev.dirty !== Number(dirty) || prev.mtime !== info.mtime || prev.size !== info.size)
          saveState(u, key, rel, prev?.hash ?? null, prev?.revision ?? null, info, dirty);
      }
      observe("", vaultHash(vault.name));
      for (const [rel, info] of found) {
        const prev = old.get(rel);
        // Editor saves may replace the inode within the same millisecond.
        if (prev && !prev.dirty && prev.hash && prev.mtime === info.mtime && prev.size === info.size) continue;
        observe(rel, readLocal(info.full, rel).hash, info);
      }
      for (const row of rows) {
        const rel = row.rel_path;
        if (!rel || found.has(rel) || skipped.has(rel)) continue;
        if (skipped.size && [...skipped.keys()].some((k) => rel.startsWith(k + "/"))) continue;
        observe(rel, null);
      }
    }
    for (const key of removed) {
      if (!selected || selected.has(key))
        sql("UPDATE memo_sync_state SET dirty=1 WHERE user_id=? AND vault_key=? AND rel_path=''").run(u, key);
    }
  });
}

const pendingQuery = `FROM memo_sync_state s WHERE s.user_id=? AND s.dirty=1
  AND NOT EXISTS (SELECT 1 FROM memo_sync_conflict c WHERE c.user_id=s.user_id AND c.vault_key=s.vault_key
    AND (c.rel_path=s.rel_path OR c.rel_path=''))
  AND NOT EXISTS (SELECT 1 FROM memo_sync_skip x WHERE x.user_id=s.user_id AND x.vault_key=s.vault_key
    AND (x.rel_path=s.rel_path OR instr(s.rel_path,x.rel_path||'/')=1))`;

function buildDirtyBatch(u: string, keys: string[] | null, cursor: number): MemoSyncChange[] {
  const rows = sql(`SELECT s.* ${pendingQuery}
    AND (? IS NULL OR s.vault_key IN (SELECT value FROM json_each(?)))
    ORDER BY CASE WHEN s.rel_path='' THEN 0 WHEN substr(s.rel_path,-1)='/' THEN 2 ELSE 1 END,
      length(s.rel_path) DESC,s.mtime,s.rel_path LIMIT ?`).all(
    u,
    keys && JSON.stringify(keys),
    keys && JSON.stringify(keys),
    BATCH_ITEMS,
  ) as SyncStateRow[];
  const vaults = new Map(localVaults(u).map((v) => [v.syncKey!, v]));
  const batch: MemoSyncChange[] = [];
  let budget = 0;
  for (const row of rows) {
    const { vault_key: vaultKey, rel_path: relPath } = row;
    const vault = vaults.get(vaultKey);
    if (relPath && !vault) {
      sql("UPDATE memo_sync_state SET dirty=0 WHERE user_id=? AND vault_key=? AND rel_path<>''").run(u, vaultKey);
      continue;
    }
    const meta = { op: randomOp(), vaultKey, relPath, baseHash: row.hash, baseRevision: row.revision, mtime: Date.now() };
    if (!relPath) {
      batch.push({
        ...meta,
        kind: "vault",
        deleted: !vault,
        hash: vault ? vaultHash(vault.name) : null,
        vaultName: vault?.name,
        baseCursor: cursor,
      });
      continue;
    }
    const file = readLocal(safeLocalFilePath(localMemoDir(u, vault!.id), relPath), relPath);
    if (batch.length && budget + file.size > BATCH_BYTES) break;
    budget += file.size;
    batch.push({
      ...meta,
      kind: relPath.endsWith("/") ? "folder" : "file",
      deleted: file.hash === null,
      hash: file.hash,
      bodyBase64: file.bytes?.toString("base64"),
    });
  }
  return batch;
}

function recordConflict(
  u: string,
  vaultKey: string,
  relPath: string,
  localHash: string | null,
  remoteHash: string | null,
  remoteRevision: string,
  localBytes: Buffer | null,
  remoteBytes: Buffer | null,
) {
  const isText =
    (localBytes ? isTextBytes(relPath, localBytes) : true) && (remoteBytes ? isTextBytes(relPath, remoteBytes) : true);
  sql(`INSERT OR REPLACE INTO memo_sync_conflict(user_id,vault_key,rel_path,local_hash,remote_hash,remote_revision,local_body,remote_body,is_text,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    u,
    vaultKey,
    relPath,
    localHash,
    remoteHash,
    remoteRevision,
    localBytes ? gzipSync(localBytes, { level: 1 }) : null,
    remoteBytes ? gzipSync(remoteBytes, { level: 1 }) : null,
    isText ? 1 : 0,
    Date.now(),
  );
}

type Peer = { user_id: string; device: string; name?: string };
type Rejection = {
  vaultKey: string;
  relPath: string;
  remoteHash: string | null;
  remoteRevision: string;
  remoteBodyBase64?: string;
  vaultName?: string;
};

function rejectChange(doc: SyncDocRow): Rejection {
  return {
    vaultKey: doc.vault_key,
    relPath: doc.rel_path,
    remoteHash: doc.hash,
    remoteRevision: doc.revision,
    remoteBodyBase64: doc.body ? gunzipSync(doc.body).toString("base64") : undefined,
    vaultName: doc.vault_name ?? undefined,
  };
}

function bytesOf(doc: MemoSyncChange | MemoSyncDocPayload) {
  if (doc.deleted) return null;
  if (doc.kind === "folder") return Buffer.alloc(0);
  if (typeof doc.bodyBase64 !== "string") throw new Error("同步文件缺少正文");
  const bytes = Buffer.from(doc.bodyBase64, "base64");
  if (bytes.length > IMAGE_LIMIT || sha256(bytes) !== doc.hash) throw new Error("同步文件超限或校验失败");
  return bytes;
}

function validateDoc(doc: MemoSyncChange | MemoSyncDocPayload) {
  if (
    !doc ||
    !validKey(doc.vaultKey) ||
    typeof doc.deleted !== "boolean" ||
    !Number.isSafeInteger(doc.mtime) ||
    (doc.deleted && doc.hash !== null)
  )
    throw new Error("无效的备忘录同步变更");
  if (doc.kind === "vault") {
    if (
      doc.relPath !== "" ||
      (!doc.deleted &&
        (typeof doc.vaultName !== "string" ||
          !doc.vaultName.trim() ||
          doc.vaultName.length > 100 ||
          vaultHash(doc.vaultName) !== doc.hash))
    )
      throw new Error("笔记库元数据无效");
  } else if (
    (doc.kind !== "file" && doc.kind !== "folder") ||
    !validSyncPath(doc.relPath) ||
    (doc.kind === "folder") !== doc.relPath.endsWith("/") ||
    (doc.kind === "folder" && !doc.deleted && doc.hash !== folderHash)
  )
    throw new Error("备忘录同步路径无效");
}

function commitToRelayDoc(u: string, change: MemoSyncChange, peer?: Peer): Rejection | undefined {
  validateDoc(change);
  const { vaultKey: key, relPath: rel, deleted, hash, op } = change;
  const existing = docRow(u, key, rel);
  const meta = rel ? docRow(u, key, "") : existing;
  const vault = findVault(u, key);
  if (peer) {
    const allowed = selectedKeys(u);
    if (allowed && !allowed.has(key)) {
      if (meta || vault || rel || deleted) throw new Error("该库未在中转端启用同步");
      sql("UPDATE memo_sync_route SET vaults=? WHERE user_id=? AND link_id=''").run(JSON.stringify([...allowed, key]), u);
    }
    if (meta?.deleted && (rel || !deleted)) return rejectChange(meta);
    if (rel && (!meta || !vault)) throw new Error("同步前请先建立笔记库");
    if (!rel && deleted && meta && !meta.deleted) {
      const latest = Number(
        sql("SELECT max(seq) AS seq FROM memo_sync_doc WHERE user_id=? AND vault_key=?").get(u, key)?.seq,
      );
      if (
        !Number.isSafeInteger(change.baseCursor) ||
        meta.revision !== change.baseRevision ||
        latest > (change.baseCursor ?? -1) ||
        sql("SELECT 1 FROM memo_sync_skip WHERE user_id=? AND vault_key=?").get(u, key)
      )
        return rejectChange(meta);
    }
    if (
      existing &&
      existing.hash !== hash &&
      existing.revision !== change.baseRevision &&
      existing.hash !== change.baseHash
    )
      return rejectChange(existing);
  }
  let info = { mtime: 0, size: 0 };
  let body: Buffer | null = null;
  if (!rel) {
    if (deleted) {
      if (vault) {
        removeMemoSource(u, vault.id, true);
        clearMemoIndex(u, vault.id);
      }
      clearVault(u, key);
      sql("DELETE FROM memo_sync_doc WHERE user_id=? AND vault_key=?").run(u, key);
    } else if (peer) ensureLocalSourceBySyncKey(u, key, change.vaultName!);
  } else {
    const bytes = bytesOf(change);
    if (!vault) throw new Error("笔记库已移除");
    if (peer) {
      info = applyBytesToLocalVault(u, vault, rel, bytes, "同步:" + (peer.name || peer.device.slice(0, 8)));
    } else {
      const current = readLocal(safeLocalFilePath(localMemoDir(u, vault.id), rel), rel);
      if (current.hash !== hash) throw new Error("文件正在变更，将重试");
      info = current;
    }
    if (bytes && change.kind === "file") body = gzipSync(bytes, { level: 1 });
  }
  sql(`INSERT OR REPLACE INTO memo_sync_doc(user_id,vault_key,rel_path,kind,deleted,hash,revision,mtime,vault_name,body)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
    u,
    key,
    rel,
    change.kind,
    Number(deleted),
    hash,
    op,
    change.mtime,
    rel ? null : (change.vaultName ?? meta?.vault_name ?? null),
    body,
  );
  saveState(u, key, rel, hash, op, info);
}

function flushRelay(u: string) {
  scanLocalVaultsForSync(u);
  // Drain all local edits before testing an incoming deletion against the feed.
  for (;;) {
    const batch = buildDirtyBatch(u, null, 0);
    if (!batch.length) break;
    for (const change of batch) transaction(() => commitToRelayDoc(u, change));
  }
}

function requireRelay(u: string) {
  const a = account(u);
  if (!a || a.link_id || !active(u)) throw new Error("目标实例未启用备忘录同步中转模式");
}

export function serveMemoPush(peer: Peer, changes: MemoSyncChange[]) {
  const u = peer.user_id;
  requireRelay(u);
  flushRelay(u);
  const conflicts: Rejection[] = [];
  for (const change of changes) {
    if (!change || typeof change.op !== "string" || !change.op) throw new Error("无效的备忘录同步变更");
    if (conflicts.some((c) => c.vaultKey === change.vaultKey && !c.relPath)) continue;
    transaction(() => {
      if (sql("SELECT 1 FROM memo_sync_receipt WHERE user_id=? AND device=? AND op=?").get(u, peer.device, change.op))
        return;
      const rejected = commitToRelayDoc(u, change, peer);
      if (rejected) conflicts.push(rejected);
      else sql("INSERT INTO memo_sync_receipt VALUES(?,?,?)").run(u, peer.device, change.op);
    });
  }
  touchInboundPeer(u, peer.device);
  sql(`INSERT INTO memo_sync_peer(user_id,device,pushed) VALUES(?,?,?)
       ON CONFLICT(user_id,device) DO UPDATE SET pushed=excluded.pushed`).run(u, peer.device, Date.now());
  return { ok: true, conflicts };
}

export function serveMemoPull(peer: Peer, cursor: number, requested?: string[] | null) {
  const u = peer.user_id;
  requireRelay(u);
  flushRelay(u);
  const allowed = selectedKeys(u);
  // A shared cursor must not move past temporarily hidden changes.
  if (allowed && requested?.some((k) => !allowed.has(k) && (docRow(u, k, "") || findVault(u, k))))
    throw new Error("中转已暂停部分笔记库，请在中转恢复或调整本机同步范围");
  const keys = requested ? requested.filter((k) => !allowed || allowed.has(k)) : allowed ? [...allowed] : null;
  const filter = keys && JSON.stringify(keys);
  const rows = sql(`SELECT d.*,v.vault_name AS current_name FROM memo_sync_doc d
    JOIN memo_sync_doc v ON v.user_id=d.user_id AND v.vault_key=d.vault_key AND v.rel_path=''
    WHERE d.user_id=? AND d.seq>? AND (v.deleted=0 OR d.rel_path='')
    AND (? IS NULL OR d.vault_key IN (SELECT value FROM json_each(?))) ORDER BY d.seq LIMIT ?`).all(
    u,
    cursor,
    filter,
    filter,
    BATCH_ITEMS,
  ) as (SyncDocRow & { current_name: string })[];
  const docs: MemoSyncDocPayload[] = [];
  let nextCursor = cursor,
    size = 0;
  for (const row of rows) {
    const bytes = row.body ? gunzipSync(row.body) : null;
    if (docs.length && bytes && size + bytes.length > BATCH_BYTES) break;
    size += bytes?.length ?? 0;
    docs.push({
      seq: row.seq,
      vaultKey: row.vault_key,
      relPath: row.rel_path,
      kind: row.kind,
      deleted: !!row.deleted,
      hash: row.hash,
      revision: row.revision,
      mtime: row.mtime,
      vaultName: row.current_name,
      bodyBase64: bytes?.toString("base64"),
    });
    nextCursor = row.seq;
  }
  touchInboundPeer(u, peer.device);
  sql(`INSERT INTO memo_sync_peer(user_id,device,pulled,cursor) VALUES(?,?,?,?)
       ON CONFLICT(user_id,device) DO UPDATE SET pulled=excluded.pulled,cursor=excluded.cursor`).run(
    u,
    peer.device,
    Date.now(),
    cursor,
  );
  return { docs, cursor: nextCursor };
}

export function memoCatalog(u: string, relay = false) {
  if (relay) requireRelay(u);
  const selected = selectedKeys(u);
  return localVaults(u)
    .filter((v) => !relay || !selected || selected.has(v.syncKey!))
    .map((v) => {
      const { found, skipped } = walkLocalFiles(localMemoDir(u, v.id));
      const files = [...found].filter(([p]) => !p.endsWith("/"));
      const reusable =
        !relay &&
        !found.size &&
        !skipped.size &&
        !Object.keys(v.sharedWith ?? {}).length &&
        !sql("SELECT 1 FROM memo_versions WHERE owner=? AND source=?").get(u, memoHistoryKey(v)) &&
        !sql("SELECT 1 FROM memo_sync_state WHERE user_id=? AND vault_key=?").get(u, v.syncKey!);
      return {
        key: v.syncKey!,
        name: v.name,
        reusable,
        files: files.length,
        bytes: files.reduce((n, [, f]) => n + f.size, 0),
        skipped: skipped.size,
      };
    });
}

async function memoPost<T extends Record<string, unknown>>(
  u: string,
  linkId: string,
  action: "push" | "pull" | "catalog",
  body: unknown,
) {
  try {
    return await linkPost<T>(u, linkId, MEMO_SYNC_V2 + "/" + action, body);
  } catch (e) {
    if (e instanceof ServiceHttpError && e.status === 404)
      throw new Error("中转未提供新版备忘录同步，请确认两端均已升级并检查服务路径");
    throw e;
  }
}

export async function previewMemoSync(u: string, linkId: string) {
  const local = memoCatalog(u);
  if (!linkId) return { local, remote: [] };
  if (!getOutboundLink(u, linkId)?.scopes.includes("memo-sync")) throw new Error("请先刷新通道权限");
  const data = await memoPost<{ vaults: ReturnType<typeof memoCatalog> }>(u, linkId, "catalog", {});
  if (!Array.isArray(data.vaults) || data.vaults.some((v) => !validKey(v.key) || typeof v.name !== "string"))
    throw new Error("中转返回了无效的笔记库列表");
  return { local, remote: data.vaults };
}

function vaultConflict(u: string, key: string, hash: string | null, revision: string, name?: string) {
  const vault = findVault(u, key);
  recordConflict(
    u,
    key,
    "",
    vault ? vaultHash(vault.name) : null,
    hash,
    revision,
    vault ? Buffer.from(vault.name) : null,
    hash && name ? Buffer.from(name) : null,
  );
}

function applyPulledDoc(u: string, doc: MemoSyncDocPayload) {
  validateDoc(doc);
  const { vaultKey: key, relPath: rel, hash, revision } = doc;
  const vault = findVault(u, key);
  const base = stateRow(u, key, "");
  if (sql("SELECT 1 FROM memo_sync_conflict WHERE user_id=? AND vault_key=? AND rel_path=''").get(u, key)) return;
  if (!rel) {
    const local = vault ? vaultHash(vault.name) : null;
    if (doc.deleted && vault) {
      // Re-scan after the network wait, including changes made since push.
      scanLocalVaultsForSync(u);
      if (
        !base?.hash ||
        sql(`SELECT 1 FROM memo_sync_state WHERE user_id=? AND vault_key=? AND dirty=1
        UNION ALL SELECT 1 FROM memo_sync_skip WHERE user_id=? AND vault_key=?
        UNION ALL SELECT 1 FROM memo_sync_conflict WHERE user_id=? AND vault_key=? LIMIT 1`).get(u, key, u, key, u, key)
      )
        return vaultConflict(u, key, null, revision);
      removeMemoSource(u, vault.id, true);
      clearMemoIndex(u, vault.id);
    } else if (!doc.deleted) {
      if (local !== hash && (base ? local !== base.hash : !!vault)) {
        if (base?.hash === hash) return;
        return vaultConflict(u, key, hash, revision, doc.vaultName);
      }
      ensureLocalSourceBySyncKey(u, key, doc.vaultName!);
    }
    if (doc.deleted) clearVault(u, key);
    saveState(u, key, "", hash, revision);
    return;
  }
  if (!vault && base) {
    if (base.hash) vaultConflict(u, key, base.hash, base.revision!, doc.vaultName);
    return;
  }
  // Files can precede their vault metadata on a cursor replay after a rename.
  const target = vault ?? ensureLocalSourceBySyncKey(u, key, doc.vaultName || "本地笔记");
  const full = safeLocalFilePath(localMemoDir(u, target.id), rel);
  const local = readLocal(full, rel);
  const state = stateRow(u, key, rel);
  const bytes = bytesOf(doc);
  if (local.hash !== hash && local.hash !== (state?.hash ?? null)) {
    if (state && hash === state.hash) {
      // This is the echo of an earlier upload. Keep the newer local edit dirty.
      saveState(u, key, rel, hash, revision, local, true);
    } else recordConflict(u, key, rel, local.hash, hash, revision, local.bytes, bytes);
    return;
  }
  const info = local.hash === hash ? local : applyBytesToLocalVault(u, target, rel, bytes, "同步");
  sql("DELETE FROM memo_sync_conflict WHERE user_id=? AND vault_key=? AND rel_path=?").run(u, key, rel);
  saveState(u, key, rel, hash, revision, info);
}

export function configureMemoSync(
  u: string,
  linkId: string,
  keys: unknown,
  reuse?: { local: string; remote: string; name: string }[],
) {
  if (running.has(u)) throw new Error("同步进行中，请稍后调整范围");
  transaction(() => {
    const a = account(u);
    if (!a) {
      if (linkId) connectMemoLink(u, linkId);
      else enableMemoRelay(u);
    } else if (!!a.link_id !== !!linkId) throw new Error("请先重置同步模式");
    const replacements = (reuse ?? []).map((pair) => {
      const vault = findVault(u, pair.local);
      if (
        !linkId ||
        !vault ||
        vault.name !== pair.name ||
        findVault(u, pair.remote) ||
        !Array.isArray(keys) ||
        !keys.includes(pair.remote) ||
        keys.includes(pair.local) ||
        !memoCatalog(u).find((v) => v.key === pair.local)?.reusable
      )
        throw new Error("同名库已变化，请重新预览");
      return { ...vault, syncKey: pair.remote };
    });
    if (
      new Set(replacements.map((v) => v.syncKey)).size !== replacements.length ||
      new Set(replacements.map((v) => v.id)).size !== replacements.length
    )
      throw new Error("不能重复绑定同一个库");
    saveSelection(u, linkId, keys);
    for (const v of replacements) updateMemoSource(u, v.id, v);
  });
}

export function enableMemoRelay(u: string) {
  return transaction(() => {
    if (!active(u)) throw new Error("账号不可用");
    const existing = account(u);
    if (existing) {
      if (!existing.link_id) return;
      throw new Error("当前已通过通道同步，请先重置同步模式再切换为中转");
    }
    const device = ensureIdentity(u);
    sql("INSERT INTO memo_sync_account(user_id,device,relay,link_id) VALUES(?,?,NULL,NULL)").run(u, device);
  });
}

export function connectMemoLink(u: string, linkId: string) {
  return transaction(() => {
    if (!active(u)) throw new Error("账号不可用");
    const link = getOutboundLink(u, linkId);
    if (!link) throw new Error("所选实例通道不存在");
    if (!link.scopes.includes("memo-sync")) throw new Error("该实例通道未授权「备忘录同步」能力");
    const existing = account(u);
    if (existing) {
      if (existing.link_id === linkId) return;
      throw new Error("当前已启用备忘录同步，请先重置同步模式再更换通道");
    }
    const device = ensureIdentity(u);
    sql("INSERT INTO memo_sync_account(user_id,device,relay,link_id) VALUES(?,?,?,?)").run(
      u,
      device,
      link.remoteDevice || null,
      linkId,
    );
  });
}

export function resetMemoSync(u: string) {
  transaction(() => {
    for (const table of memoSyncTables) {
      sql(`DELETE FROM ${table} WHERE user_id=?`).run(u);
    }
  });
  running.delete(u);
  progress.delete(u);
}

export function memoSyncConflicts(u: string): MemoSyncConflictInfo[] {
  const vaults = new Map(localVaults(u).map((s) => [s.syncKey!, s.name]));
  const rows = sql("SELECT * FROM memo_sync_conflict WHERE user_id=? ORDER BY created_at DESC, id DESC").all(u) as {
    id: number;
    vault_key: string;
    rel_path: string;
    local_hash: string | null;
    remote_hash: string | null;
    local_body: Uint8Array | null;
    remote_body: Uint8Array | null;
    is_text: number;
    created_at: number;
  }[];
  return rows.map((r) => {
    const localBuf = r.local_body ? gunzipSync(r.local_body) : null;
    const remoteBuf = r.remote_body ? gunzipSync(r.remote_body) : null;
    return {
      id: r.id,
      vaultKey: r.vault_key,
      vaultName: vaults.get(r.vault_key) ?? ((!r.rel_path && remoteBuf?.toString()) || "本地笔记库"),
      relPath: r.rel_path,
      localHash: r.local_hash,
      remoteHash: r.remote_hash,
      isText: r.is_text === 1,
      ...(r.is_text === 1
        ? { localText: localBuf ? localBuf.toString("utf8") : "", remoteText: remoteBuf ? remoteBuf.toString("utf8") : "" }
        : {}),
      createdAt: r.created_at,
    };
  });
}

export function resolveMemoSyncConflict(
  u: string,
  conflictId: number,
  choice: "local" | "remote" | "merged" | "copy",
  mergedText?: string,
) {
  const row = sql("SELECT * FROM memo_sync_conflict WHERE user_id=? AND id=?").get(u, conflictId) as
    | {
        vault_key: string;
        rel_path: string;
        local_hash: string | null;
        remote_hash: string | null;
        remote_revision: string;
        remote_body: Uint8Array | null;
        is_text: number;
      }
    | undefined;
  if (!row) throw new Error("冲突已更新，请刷新后重试");
  if (running.has(u)) throw new Error("正在同步，请稍后处理冲突");
  const { vault_key: key, rel_path: rel, remote_hash: hash, remote_revision: rev } = row;
  const vault = findVault(u, key);
  const remote = row.remote_body ? gunzipSync(row.remote_body) : null;
  if (!rel) {
    transaction(() => {
      if (hash && choice === "remote") {
        // Cancel a stale deletion (or accept a remote rename), replay the whole
        // feed for this route without discarding other vaults' baselines.
        ensureLocalSourceBySyncKey(u, key, remote?.toString() || vault?.name || "本地笔记");
        if (!vault) clearVault(u, key);
        saveState(u, key, "", hash, rev);
        const route = routes(u).find((r) => !r.keys || r.keys.includes(key));
        if (route) {
          sql("UPDATE memo_sync_route SET cursor=0 WHERE user_id=? AND link_id=?").run(u, route.linkId);
          sql("UPDATE memo_sync_account SET cursor=0 WHERE user_id=? AND link_id=?").run(u, route.linkId);
        }
      } else if (!hash && choice === "copy" && vault) {
        // The remote key is tombstoned. Fork the local changes under a fresh
        // identity and leave that copy outside the sync selection.
        const next = { ...vault, syncKey: randomUUID(), name: vault.name.slice(0, 88) + "（本机保留）" };
        const before = memoHistoryKey(vault);
        updateMemoSource(u, vault.id, next);
        sql("UPDATE memo_versions SET source=? WHERE owner=? AND source=?").run(memoHistoryKey(next), u, before);
        clearVault(u, key);
        const route = routes(u).find((r) => !r.keys || r.keys.includes(key));
        if (route)
          saveSelection(
            u,
            route.linkId,
            (route.keys ?? localVaults(u).map((v) => v.syncKey!)).filter((k) => k !== next.syncKey && k !== key),
          );
      } else throw new Error("请选择恢复中转库或保留本机副本");
      sql("DELETE FROM memo_sync_conflict WHERE user_id=? AND id=?").run(u, conflictId);
    });
    return;
  }
  if (!vault) throw new Error("本地笔记库已删除，请先刷新");
  const root = localMemoDir(u, vault.id);
  const local = readLocal(safeLocalFilePath(root, rel), rel);
  if (local.hash !== row.local_hash) {
    recordConflict(u, key, rel, local.hash, hash, rev, local.bytes, remote);
    throw new Error("本机内容再次变化，请查看最新差异后重新选择");
  }
  return transaction(() => {
    let copyPath: string | undefined;
    if (choice === "local") {
      saveState(u, key, rel, hash, rev, local, true);
    } else if (choice === "merged") {
      if (!row.is_text || typeof mergedText !== "string" || !isTextBytes(rel, Buffer.from(mergedText)))
        throw new Error("合并正文无效或超过 2 MiB");
      const applied = applyBytesToLocalVault(u, vault, rel, Buffer.from(mergedText), "合并冲突");
      saveState(u, key, rel, hash, rev, applied, true);
    } else if (choice === "remote" || choice === "copy") {
      if (choice === "copy") {
        if (!local.bytes || !remote) throw new Error("一侧已删除，请直接选择要保留的版本");
        const ext = path.posix.extname(rel);
        copyPath = rel.slice(0, rel.length - ext.length) + " (冲突副本 " + randomOp().slice(0, 10) + ")" + ext;
        const copied = applyBytesToLocalVault(u, vault, copyPath, local.bytes, "冲突副本");
        saveState(u, key, copyPath, null, null, copied, true);
      }
      const applied = applyBytesToLocalVault(u, vault, rel, remote, "同步解决冲突");
      saveState(u, key, rel, hash, rev, applied);
    } else throw new Error("无效的冲突解决方式");
    sql("DELETE FROM memo_sync_conflict WHERE user_id=? AND id=?").run(u, conflictId);
    return copyPath;
  });
}

const running = new Map<string, Promise<void>>();
const progress = new Map<string, { sent: number; received: number }>();
const debounceTimers = new Map<string, NodeJS.Timeout>();

export function hasMemoSyncConflict(u: string, key: string) {
  return !!sql("SELECT 1 FROM memo_sync_conflict WHERE user_id=? AND vault_key=?").get(u, key);
}

export function memoTransferStatus(u: string, id: string, rel: string, version: string) {
  const key = localVaults(u).find((v) => v.id === id)?.syncKey;
  const target = key && routes(u).find((r) => !r.keys || r.keys.includes(key));
  if (!key || !target) return { message: "已保存到本机" };
  if (sql("SELECT 1 FROM memo_sync_conflict WHERE user_id=? AND vault_key=? AND rel_path IN ('',?)").get(u, key, rel))
    return { message: "已保存到本机 · 同步冲突", warning: true };
  if (target.error) return { message: "已保存到本机 · 同步失败", warning: true };
  const state = stateRow(u, key, rel);
  if (!state || state.dirty || "sha256:" + state.hash !== version)
    return { message: "已保存到本机 · 待同步", pending: true };
  return { message: target.linkId ? "已送达中转" : "中转已记录" };
}

export function memoSyncStatus(u: string) {
  const a = account(u);
  const targets = routes(u);
  const links = listOutboundLinks(u).map((l) => ({
    id: l.id,
    name: l.name,
    url: l.url,
    accessConfigured: l.accessConfigured,
    lastError: l.lastError,
    authorized: l.scopes.includes("memo-sync"),
  }));
  const bound = links.find((l) => l.id === a?.link_id);
  const peers = listInboundPeers(u)
    .filter((p) => p.scopes.includes("memo-sync"))
    .map((p) => {
      const info = sql("SELECT pushed,pulled,cursor FROM memo_sync_peer WHERE user_id=? AND device=?").get(u, p.device);
      return { device: p.device, name: p.name, pushed: info?.pushed, pulled: info?.pulled, cursor: info?.cursor };
    });
  const local = localVaults(u).map((s) => ({ id: s.id, name: s.name, syncKey: s.syncKey }));
  return {
    device: a?.device ?? getIdentity(u),
    mode: a ? (a.link_id ? "client" : "relay") : "off",
    linkId: a?.link_id ?? undefined,
    linkName: bound?.name,
    url: bound?.url,
    accessConfigured: bound?.accessConfigured ?? false,
    lastSync: a?.link_id ? a.last_sync : undefined,
    lastScan: a && !a.link_id ? a.last_sync : undefined,
    error: a?.error,
    pending: Number(sql("SELECT count(*) AS n " + pendingQuery).get(u)?.n ?? 0),
    localVaults: local,
    peers,
    links,
    availableLinks: links.filter((l) => l.authorized),
    routes: targets,
    conflicts: memoSyncConflicts(u),
    progress: progress.get(u),
    skipped: sql("SELECT vault_key AS vaultKey,rel_path AS path,reason FROM memo_sync_skip WHERE user_id=?").all(u),
  };
}

async function exchangeRoute(u: string, route: Route, current: () => boolean, counts: { sent: number; received: number }) {
  const { linkId, keys } = route;
  let cursor = route.cursor;
  for (let round = 0; round < 64 && current(); round++) {
    const batch = buildDirtyBatch(u, keys, cursor);
    if (batch.length) {
      const ack = await memoPost<{ ok?: boolean; conflicts?: Rejection[] }>(u, linkId, "push", { changes: batch });
      if (!current()) return;
      if (ack.ok !== true) throw new Error("中转未确认备忘录写入");
      const rejected = ack.conflicts ?? [];
      transaction(() => {
        for (const ch of batch) {
          const { vaultKey: key, relPath: rel } = ch;
          const failure = rejected.find((c) => c.vaultKey === key && (!c.relPath || c.relPath === rel));
          if (failure) {
            if (!failure.relPath) vaultConflict(u, key, failure.remoteHash, failure.remoteRevision, failure.vaultName);
            else {
              const vault = findVault(u, key);
              const local = vault && readLocal(safeLocalFilePath(localMemoDir(u, vault.id), rel), rel);
              recordConflict(
                u,
                key,
                rel,
                local?.hash ?? null,
                failure.remoteHash,
                failure.remoteRevision,
                local?.bytes ?? null,
                failure.remoteBodyBase64 !== undefined ? Buffer.from(failure.remoteBodyBase64, "base64") : null,
              );
            }
          } else {
            if (!rel && ch.deleted) clearVault(u, key);
            // Force the next scan to compare the live file to the acknowledged bytes.
            saveState(u, key, rel, ch.hash, ch.op);
            counts.sent++;
          }
        }
      });
    }
    const page = await memoPost<{ docs: MemoSyncDocPayload[]; cursor: number }>(u, linkId, "pull", { cursor, keys });
    if (!current()) return;
    if (
      !Array.isArray(page.docs) ||
      !Number.isSafeInteger(page.cursor) ||
      (page.docs.length ? page.cursor <= cursor : page.cursor !== cursor)
    )
      throw new Error("中转游标无效");
    if (page.docs.length) {
      for (const doc of page.docs) {
        if (!Number.isSafeInteger(doc.seq) || doc.seq <= cursor || doc.seq > page.cursor) throw new Error("变更顺序无效");
        if (!keys || keys.includes(doc.vaultKey)) {
          transaction(() => applyPulledDoc(u, doc));
          counts.received++;
        }
        cursor = doc.seq;
      }
      if (cursor !== page.cursor) throw new Error("中转游标与变更不匹配");
      sql("UPDATE memo_sync_route SET cursor=? WHERE user_id=? AND link_id=?").run(cursor, u, linkId);
      sql("UPDATE memo_sync_account SET cursor=? WHERE user_id=? AND link_id=?").run(cursor, u, linkId);
    }
    if (!batch.length && !page.docs.length) return;
  }
  if (current()) throw new Error("还有变更未处理，将在下一轮继续同步");
}

async function exchangeMemos(u: string) {
  const a = account(u);
  if (!a || !active(u)) return;
  const counts = { sent: 0, received: 0 };
  progress.set(u, counts);
  const current = () => active(u) && progress.get(u) === counts;
  try {
    if (!a.link_id) flushRelay(u);
    else {
      if (routes(u).every((r) => r.keys?.length === 0)) return;
      scanLocalVaultsForSync(u);
      const errors: string[] = [];
      for (const route of routes(u)) {
        if (!current()) return;
        if (route.keys?.length === 0) continue;
        try {
          await exchangeRoute(u, route, current, counts);
          if (!current()) return;
          sql("UPDATE memo_sync_route SET last_sync=?,error=NULL WHERE user_id=? AND link_id=?").run(
            Date.now(),
            u,
            route.linkId,
          );
        } catch (e) {
          if (!current()) return;
          const error = e instanceof Error ? e.message : "同步失败";
          sql("UPDATE memo_sync_route SET error=? WHERE user_id=? AND link_id=?").run(error, u, route.linkId);
          errors.push((getOutboundLink(u, route.linkId)?.name ?? "通道") + " · " + error);
        }
      }
      scanLocalVaultsForSync(u);
      if (errors.length) throw new Error(errors.join("；"));
    }
    if (current()) sql("UPDATE memo_sync_account SET last_sync=?,error=NULL WHERE user_id=?").run(Date.now(), u);
  } catch (err) {
    if (current())
      sql("UPDATE memo_sync_account SET error=? WHERE user_id=?").run(
        err instanceof Error ? err.message : "备忘录同步失败",
        u,
      );
    throw err;
  } finally {
    if (progress.get(u) === counts) progress.delete(u);
  }
}

export function syncMemosNow(u: string): Promise<void> {
  const ongoing = running.get(u);
  if (ongoing) return ongoing;
  const work = exchangeMemos(u).finally(() => {
    if (running.get(u) === work) running.delete(u);
  });
  running.set(u, work);
  return work;
}

export function scheduleLocalMemoSync(u: string) {
  if (!account(u)) return;
  const prev = debounceTimers.get(u);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    debounceTimers.delete(u);
    void syncMemosNow(u).catch(() => {});
  }, 1500);
  t.unref();
  debounceTimers.set(u, t);
}

let syncTimer: NodeJS.Timeout | undefined;

export function startMemoSync() {
  onLocalMemoChange((ownerId) => scheduleLocalMemoSync(ownerId));
  if (syncTimer) return;
  const tick = () => {
    for (const row of sql("SELECT user_id FROM memo_sync_account").all()) {
      void syncMemosNow(String(row.user_id)).catch(() => {});
    }
  };
  tick();
  syncTimer = setInterval(tick, 15_000);
  syncTimer.unref();
}

export function stopMemoSync() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = undefined;
  }
  for (const t of debounceTimers.values()) clearTimeout(t);
  debounceTimers.clear();
}
