// Cross-device sync for built-in local memo vaults, reusing instance-links (scope: "memo-sync").
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { invalidateMemo } from "../channels/web/memo-collab.js";
import { onLocalMemoChange } from "../channels/web/memo-file.js";
import { editable, IMAGE_LIMIT, TEXT_LIMIT } from "../channels/web/memo-storage.js";
import { sql, transaction } from "./db.js";
import {
  ensureIdentity,
  getIdentity,
  getOutboundLink,
  linkPost,
  listInboundPeers,
  listOutboundLinks,
  registerLinkConsumer,
  touchInboundPeer,
} from "./instance-links.js";
import { indexSavedMemo, removeMemoIndexEntry } from "./memo-index.js";
import {
  ensureLocalSourceBySyncKey,
  localMemoDir,
  memoHistoryKey,
  memoSources,
  removeMemoSource,
  validMemoPath,
  type MemoSource,
} from "./memo-sources.js";
import { rememberMemoVersion } from "./memo-versions.js";
import { MEMO_SYNC_V1 } from "./service-paths.js";
import { getUser } from "./users.js";

const TRASH_PREFIX = ".agent-loft-trash";
const BATCH_ITEMS = 16;
const BATCH_BYTES = 4 * 1024 * 1024;
const randomOp = () => randomBytes(16).toString("hex");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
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
  kind: "vault" | "file";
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
  kind: "vault" | "file";
  deleted: boolean;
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
  kind: "vault" | "file";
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
  usesOutbound: (u, linkId) => account(u)?.link_id === linkId,
  onOutboundRemoved: (u, linkId) => {
    if (account(u)?.link_id === linkId) resetMemoSync(u);
  },
});

function collabKeyForLocal(ownerId: string, source: MemoSource, relPath: string) {
  const encoded = relPath.split("/").map(s => encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())).join("/");
  const lockKey = `http://local.memo/${encodeURIComponent(ownerId)}/${encodeURIComponent(source.id)}/${encoded}`;
  return createHash("sha256").update(JSON.stringify([source.kind, lockKey, source.username, source.secret])).digest("hex");
}

function safeLocalFilePath(root: string, relPath: string): string {
  if (!validMemoPath(relPath)) throw new Error("路径无效");
  const full = path.resolve(root, ...relPath.split("/"));
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error("路径无效");
  return full;
}

function isTextBytes(relPath: string, bytes: Buffer): boolean {
  if (!editable(relPath) || bytes.length > TEXT_LIMIT) return false;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return !text.includes("\0");
  } catch {
    return false;
  }
}

function walkLocalFiles(root: string): Map<string, { full: string; mtime: number; size: number }> {
  const found = new Map<string, { full: string; mtime: number; size: number }>();
  if (!fs.existsSync(root)) return found;
  const stack: string[] = [""];
  while (stack.length) {
    const dir = stack.pop()!;
    const abs = dir ? path.join(root, ...dir.split("/")) : root;
    let dirents: fs.Dirent[];
    try { dirents = fs.readdirSync(abs, { withFileTypes: true }); }
    catch { continue; }
    for (const d of dirents) {
      if (d.isSymbolicLink() || d.name.endsWith(".tmp")) continue;
      const rel = dir ? `${dir}/${d.name}` : d.name;
      if (rel === TRASH_PREFIX || !validMemoPath(rel)) continue;
      const full = path.join(abs, d.name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) stack.push(rel);
        else if (st.isFile() && st.size <= IMAGE_LIMIT) {
          found.set(rel, { full, mtime: Math.floor(st.mtimeMs), size: st.size });
        }
      } catch { /* ignore transient file */ }
    }
  }
  return found;
}

/** Detect local changes across all built-in local vaults and mark them dirty in memo_sync_state. */
export function scanLocalVaultsForSync(u: string) {
  if (!account(u)) return;
  const localVaults = memoSources(u).filter(s => s.kind === "local" && s.syncKey);
  const activeVaultKeys = new Set(localVaults.map(v => v.syncKey!));
  const existingRows = sql("SELECT * FROM memo_sync_state WHERE user_id=?").all(u) as SyncStateRow[];
  const byKey = new Map<string, SyncStateRow>();
  for (const r of existingRows) byKey.set(`${r.vault_key}\0${r.rel_path}`, r);

  transaction(() => {
    for (const vault of localVaults) {
      const vaultKey = vault.syncKey!;
      const vaultHash = sha256(Buffer.from(JSON.stringify({ name: vault.name, deleted: false })));
      const prevVault = byKey.get(`${vaultKey}\0`);
      if (!prevVault) {
        sql("INSERT INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty) VALUES(?,?,?,?,?,?,?,1)")
          .run(u, vaultKey, "", null, null, Date.now(), 0);
      } else if (prevVault.hash !== vaultHash && !prevVault.dirty) {
        sql("UPDATE memo_sync_state SET dirty=1, mtime=? WHERE user_id=? AND vault_key=? AND rel_path=''")
          .run(Date.now(), u, vaultKey);
      }

      const root = path.resolve(localMemoDir(u, vault.id));
      const diskFiles = walkLocalFiles(root);
      const seenPaths = new Set<string>();

      for (const [relPath, info] of diskFiles) {
        seenPaths.add(relPath);
        const prev = byKey.get(`${vaultKey}\0${relPath}`);
        if (prev && !prev.dirty && prev.hash !== null && prev.mtime === info.mtime && prev.size === info.size) {
          continue;
        }
        let bytes: Buffer;
        try { bytes = fs.readFileSync(info.full); } catch { continue; }
        const h = sha256(bytes);
        if (!prev) {
          sql("INSERT INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty) VALUES(?,?,?,?,?,?,?,1)")
            .run(u, vaultKey, relPath, null, null, info.mtime, info.size);
        } else if (prev.hash !== h) {
          sql("UPDATE memo_sync_state SET dirty=1, mtime=?, size=? WHERE user_id=? AND vault_key=? AND rel_path=?")
            .run(info.mtime, info.size, u, vaultKey, relPath);
        } else if (prev.mtime !== info.mtime || prev.size !== info.size) {
          sql("UPDATE memo_sync_state SET mtime=?, size=? WHERE user_id=? AND vault_key=? AND rel_path=?")
            .run(info.mtime, info.size, u, vaultKey, relPath);
        }
      }

      // Detect deletions of previously synced files
      for (const row of existingRows) {
        if (row.vault_key !== vaultKey || !row.rel_path) continue;
        if (row.hash !== null && !seenPaths.has(row.rel_path) && !row.dirty) {
          sql("UPDATE memo_sync_state SET dirty=1, mtime=? WHERE user_id=? AND vault_key=? AND rel_path=?")
            .run(Date.now(), u, vaultKey, row.rel_path);
        }
      }
    }

    // Detect removed local vaults
    for (const row of existingRows) {
      if (row.rel_path === "" && !activeVaultKeys.has(row.vault_key) && row.hash !== null && !row.dirty) {
        sql("UPDATE memo_sync_state SET dirty=1, mtime=? WHERE user_id=? AND vault_key=? AND rel_path=''")
          .run(Date.now(), u, row.vault_key);
      }
    }
  });
}

function buildDirtyBatch(u: string): MemoSyncChange[] {
  const rows = sql("SELECT * FROM memo_sync_state WHERE user_id=? AND dirty=1 ORDER BY CASE WHEN rel_path='' THEN 0 ELSE 1 END, mtime ASC LIMIT ?")
    .all(u, BATCH_ITEMS * 2) as SyncStateRow[];
  const localByKey = new Map(memoSources(u).filter(s => s.kind === "local" && s.syncKey).map(s => [s.syncKey!, s]));
  const batch: MemoSyncChange[] = [];
  let bytesBudget = 0;

  for (const row of rows) {
    if (batch.length >= BATCH_ITEMS) break;
    // Skip files with unresolved conflicts until resolved by the user.
    const hasConflict = sql("SELECT 1 FROM memo_sync_conflict WHERE user_id=? AND vault_key=? AND rel_path=?")
      .get(u, row.vault_key, row.rel_path);
    if (hasConflict) continue;

    const vault = localByKey.get(row.vault_key);
    if (row.rel_path === "") {
      if (!vault) {
        batch.push({
          op: randomOp(),
          vaultKey: row.vault_key,
          relPath: "",
          kind: "vault",
          deleted: true,
          baseHash: row.hash,
          baseRevision: row.revision,
          hash: null,
          mtime: Date.now(),
        });
      } else {
        const h = sha256(Buffer.from(JSON.stringify({ name: vault.name, deleted: false })));
        batch.push({
          op: randomOp(),
          vaultKey: row.vault_key,
          relPath: "",
          kind: "vault",
          deleted: false,
          baseHash: row.hash,
          baseRevision: row.revision,
          hash: h,
          mtime: Date.now(),
          vaultName: vault.name,
        });
      }
      continue;
    }

    if (!vault) {
      // Vault itself was removed; clear orphan file dirty flag.
      sql("UPDATE memo_sync_state SET dirty=0, hash=NULL WHERE user_id=? AND vault_key=? AND rel_path=?")
        .run(u, row.vault_key, row.rel_path);
      continue;
    }
    const root = path.resolve(localMemoDir(u, vault.id));
    let full: string;
    try { full = safeLocalFilePath(root, row.rel_path); } catch { continue; }
    if (!fs.existsSync(full)) {
      batch.push({
        op: randomOp(),
        vaultKey: row.vault_key,
        relPath: row.rel_path,
        kind: "file",
        deleted: true,
        baseHash: row.hash,
        baseRevision: row.revision,
        hash: null,
        mtime: Date.now(),
      });
      continue;
    }
    let bytes: Buffer;
    let mtime = Date.now();
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink() || st.size > IMAGE_LIMIT) continue;
      bytes = fs.readFileSync(full);
      mtime = Math.floor(st.mtimeMs);
    } catch { continue; }
    if (batch.length > 0 && bytesBudget + bytes.length > BATCH_BYTES) break;
    bytesBudget += bytes.length;
    batch.push({
      op: randomOp(),
      vaultKey: row.vault_key,
      relPath: row.rel_path,
      kind: "file",
      deleted: false,
      baseHash: row.hash,
      baseRevision: row.revision,
      hash: sha256(bytes),
      mtime,
      bodyBase64: bytes.toString("base64"),
    });
  }
  return batch;
}

function applyBytesToLocalVault(u: string, vault: MemoSource, relPath: string, bytes: Buffer | null, actor: string) {
  const root = path.resolve(localMemoDir(u, vault.id));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const full = safeLocalFilePath(root, relPath);
  const key = collabKeyForLocal(u, vault, relPath);
  if (bytes === null) {
    if (fs.existsSync(full)) {
      try {
        const prev = fs.readFileSync(full);
        if (isTextBytes(relPath, prev)) rememberMemoVersion(u, memoHistoryKey(vault), relPath, prev, actor);
      } catch { /* ignore */ }
      fs.rmSync(full, { force: true });
    }
    invalidateMemo(key);
    removeMemoIndexEntry(u, vault.id, relPath);
    return { mtime: Date.now(), size: 0 };
  }
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  if (fs.existsSync(full)) {
    try {
      const prev = fs.readFileSync(full);
      if (!prev.equals(bytes) && isTextBytes(relPath, prev)) {
        rememberMemoVersion(u, memoHistoryKey(vault), relPath, prev, actor);
      }
    } catch { /* ignore */ }
  }
  const tmp = `${full}.${randomOp()}.tmp`;
  fs.writeFileSync(tmp, bytes, { mode: 0o600 });
  fs.renameSync(tmp, full);
  const st = fs.statSync(full);
  invalidateMemo(key);
  if (isTextBytes(relPath, bytes)) {
    indexSavedMemo(u, vault.id, relPath, bytes.toString("utf8"), "sha256:" + sha256(bytes), {
      mtime: Math.floor(st.mtimeMs),
      fingerprint: `${Math.floor(st.mtimeMs)}:${st.size}`,
    });
  }
  return { mtime: Math.floor(st.mtimeMs), size: st.size };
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
  const isText = (localBytes ? isTextBytes(relPath, localBytes) : true) && (remoteBytes ? isTextBytes(relPath, remoteBytes) : true);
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

function commitToRelayDoc(u: string, change: MemoSyncChange, actor: string): { accepted: boolean; remote?: SyncDocRow } {
  const existing = sql("SELECT * FROM memo_sync_doc WHERE user_id=? AND vault_key=? AND rel_path=?")
    .get(u, change.vaultKey, change.relPath) as SyncDocRow | undefined;

  if (change.kind === "vault") {
    const hash = change.deleted ? null : sha256(Buffer.from(JSON.stringify({ name: change.vaultName || "本地笔记", deleted: false })));
    sql("DELETE FROM memo_sync_doc WHERE user_id=? AND vault_key=? AND rel_path=''").run(u, change.vaultKey);
    sql(`INSERT INTO memo_sync_doc(user_id,vault_key,rel_path,kind,deleted,hash,revision,mtime,vault_name)
         VALUES(?,?,?,'vault',?,?,?,?,?)`).run(
      u, change.vaultKey, "", change.deleted ? 1 : 0, hash, change.op, change.mtime, change.vaultName ?? existing?.vault_name ?? "本地笔记",
    );
    if (change.deleted) {
      const local = memoSources(u).find(s => s.kind === "local" && s.syncKey === change.vaultKey);
      if (local) removeMemoSource(u, local.id, true);
    } else {
      ensureLocalSourceBySyncKey(u, change.vaultKey, change.vaultName || existing?.vault_name || "本地笔记");
    }
    sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
         VALUES(?,?,'',?,?,?,0,0)`).run(u, change.vaultKey, hash, change.op, change.mtime);
    return { accepted: true };
  }

  const bytes = change.deleted ? null : Buffer.from(change.bodyBase64 ?? "", "base64");
  if (bytes && bytes.length > IMAGE_LIMIT) throw new Error("同步文件超出大小限制");
  const nextHash = bytes ? sha256(bytes) : null;

  // Idempotent / fast-forward check
  if (existing && existing.hash !== nextHash) {
    const baseMatches =
      existing.revision === change.baseRevision ||
      (change.baseHash !== null && existing.hash === change.baseHash) ||
      (existing.deleted === 1 && change.baseHash === null);
    if (!baseMatches) {
      return { accepted: false, remote: existing };
    }
  }

  const gzipped = bytes ? gzipSync(bytes, { level: 1 }) : null;
  sql("DELETE FROM memo_sync_doc WHERE user_id=? AND vault_key=? AND rel_path=?").run(u, change.vaultKey, change.relPath);
  sql(`INSERT INTO memo_sync_doc(user_id,vault_key,rel_path,kind,deleted,hash,revision,mtime,body)
       VALUES(?,?,?,'file',?,?,?,?,?)`).run(
    u, change.vaultKey, change.relPath, change.deleted ? 1 : 0, nextHash, change.op, change.mtime, gzipped,
  );

  // Apply onto relay's own local vault so relay device stays in sync too.
  const vaultRow = sql("SELECT vault_name FROM memo_sync_doc WHERE user_id=? AND vault_key=? AND rel_path=''").get(u, change.vaultKey) as { vault_name?: string } | undefined;
  const vault = ensureLocalSourceBySyncKey(u, change.vaultKey, vaultRow?.vault_name || "本地笔记");
  const applied = applyBytesToLocalVault(u, vault, change.relPath, bytes, actor);
  sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
       VALUES(?,?,?,?,?,?,?,0)`).run(u, change.vaultKey, change.relPath, nextHash, change.op, applied.mtime, applied.size);
  return { accepted: true };
}

function flushRelay(u: string): boolean {
  scanLocalVaultsForSync(u);
  const batch = buildDirtyBatch(u);
  if (!batch.length) return false;
  transaction(() => {
    for (const change of batch) {
      commitToRelayDoc(u, change, "本机");
    }
  });
  return true;
}

export function serveMemoPush(peer: { user_id: string; device: string; name?: string }, changes: MemoSyncChange[]) {
  const a = account(peer.user_id);
  if (!a || a.link_id) throw new Error("目标实例未启用备忘录同步中转模式");
  // First commit relay's own local changes so relay's current state is up-to-date before conflict detection.
  flushRelay(peer.user_id);
  const actor = peer.name ? `同步:${peer.name}` : `同步:${peer.device.slice(0, 8)}`;
  const conflicts: { vaultKey: string; relPath: string; remoteHash: string | null; remoteRevision: string; remoteBodyBase64?: string }[] = [];

  transaction(() => {
    for (const change of changes) {
      if (!change || typeof change.op !== "string" || !change.vaultKey || (change.kind !== "vault" && change.kind !== "file")) {
        throw new Error("无效的备忘录同步变更");
      }
      if (change.kind === "file" && !validMemoPath(change.relPath)) throw new Error("备忘录同步路径无效");
      const seen = sql("SELECT 1 FROM memo_sync_receipt WHERE user_id=? AND device=? AND op=?")
        .get(peer.user_id, peer.device, change.op);
      if (seen) continue;
      const result = commitToRelayDoc(peer.user_id, change, actor);
      if (result.accepted) {
        sql("INSERT OR IGNORE INTO memo_sync_receipt(user_id,device,op) VALUES(?,?,?)").run(peer.user_id, peer.device, change.op);
      } else if (result.remote) {
        const remoteBytes = result.remote.body ? gunzipSync(result.remote.body) : null;
        conflicts.push({
          vaultKey: change.vaultKey,
          relPath: change.relPath,
          remoteHash: result.remote.hash,
          remoteRevision: result.remote.revision,
          ...(remoteBytes ? { remoteBodyBase64: remoteBytes.toString("base64") } : {}),
        });
      }
    }
  });

  const now = Date.now();
  touchInboundPeer(peer.user_id, peer.device);
  sql("UPDATE memo_sync_account SET last_sync=? WHERE user_id=?").run(now, peer.user_id);
  return { ok: true, conflicts };
}

export function serveMemoPull(peer: { user_id: string; device: string }, cursor: number) {
  const a = account(peer.user_id);
  if (!a || a.link_id) throw new Error("目标实例未启用备忘录同步中转模式");
  flushRelay(peer.user_id);
  const rows = sql("SELECT * FROM memo_sync_doc WHERE user_id=? AND seq>? ORDER BY seq ASC LIMIT ?")
    .all(peer.user_id, cursor, BATCH_ITEMS) as SyncDocRow[];
  const docs: MemoSyncDocPayload[] = [];
  let nextCursor = cursor;
  let bytesBudget = 0;

  for (const row of rows) {
    const rawBytes = row.body ? gunzipSync(row.body) : null;
    if (docs.length > 0 && rawBytes && bytesBudget + rawBytes.length > BATCH_BYTES) break;
    if (rawBytes) bytesBudget += rawBytes.length;
    docs.push({
      seq: row.seq,
      vaultKey: row.vault_key,
      relPath: row.rel_path,
      kind: row.kind,
      deleted: row.deleted === 1,
      hash: row.hash,
      revision: row.revision,
      mtime: row.mtime,
      ...(row.vault_name ? { vaultName: row.vault_name } : {}),
      ...(rawBytes ? { bodyBase64: rawBytes.toString("base64") } : {}),
    });
    nextCursor = row.seq;
  }

  const now = Date.now();
  touchInboundPeer(peer.user_id, peer.device);
  sql("UPDATE memo_sync_account SET last_sync=? WHERE user_id=?").run(now, peer.user_id);
  return { docs, cursor: nextCursor };
}

function applyPulledDocs(u: string, docs: MemoSyncDocPayload[], nextCursor: number) {
  transaction(() => {
    for (const doc of docs) {
      if (doc.kind === "vault") {
        if (doc.deleted) {
          const existing = memoSources(u).find(s => s.kind === "local" && s.syncKey === doc.vaultKey);
          if (existing) removeMemoSource(u, existing.id, true);
        } else {
          ensureLocalSourceBySyncKey(u, doc.vaultKey, doc.vaultName || "本地笔记");
        }
        sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
             VALUES(?,?,'',?,?,?,0,0)`).run(u, doc.vaultKey, doc.hash, doc.revision, doc.mtime);
        continue;
      }

      if (!validMemoPath(doc.relPath)) continue;
      const vault = ensureLocalSourceBySyncKey(u, doc.vaultKey, doc.vaultName || "本地笔记");
      const root = path.resolve(localMemoDir(u, vault.id));
      const full = safeLocalFilePath(root, doc.relPath);
      const state = sql("SELECT * FROM memo_sync_state WHERE user_id=? AND vault_key=? AND rel_path=?")
        .get(u, doc.vaultKey, doc.relPath) as SyncStateRow | undefined;
      const remoteBytes = doc.deleted ? null : Buffer.from(doc.bodyBase64 ?? "", "base64");
      const remoteHash = remoteBytes ? sha256(remoteBytes) : null;

      let localBytes: Buffer | null = null;
      if (fs.existsSync(full)) {
        try { localBytes = fs.readFileSync(full); } catch { localBytes = null; }
      }
      const localHash = localBytes ? sha256(localBytes) : null;

      // Check if local has an unpushed divergent edit
      const localDiverged =
        localHash !== remoteHash &&
        ((state && state.dirty === 1 && localHash !== state.hash) || (!state && localHash !== null));

      if (localDiverged) {
        recordConflict(u, doc.vaultKey, doc.relPath, localHash, remoteHash, doc.revision, localBytes, remoteBytes);
        continue;
      }

      const applied = applyBytesToLocalVault(u, vault, doc.relPath, remoteBytes, "同步");
      sql("DELETE FROM memo_sync_conflict WHERE user_id=? AND vault_key=? AND rel_path=?").run(u, doc.vaultKey, doc.relPath);
      sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
           VALUES(?,?,?,?,?,?,?,0)`).run(u, doc.vaultKey, doc.relPath, remoteHash, doc.revision, applied.mtime, applied.size);
    }
    sql("UPDATE memo_sync_account SET cursor=? WHERE user_id=?").run(nextCursor, u);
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
    sql("INSERT INTO memo_sync_account(user_id,device,relay,link_id) VALUES(?,?,?,?)").run(u, device, link.remoteDevice || null, linkId);
  });
}

export function resetMemoSync(u: string) {
  transaction(() => {
    for (const table of ["memo_sync_account", "memo_sync_doc", "memo_sync_state", "memo_sync_receipt", "memo_sync_conflict"]) {
      sql(`DELETE FROM ${table} WHERE user_id=?`).run(u);
    }
  });
  running.delete(u);
}

export function memoSyncConflicts(u: string): MemoSyncConflictInfo[] {
  const vaults = new Map(memoSources(u).filter(s => s.kind === "local" && s.syncKey).map(s => [s.syncKey!, s.name]));
  const rows = sql("SELECT * FROM memo_sync_conflict WHERE user_id=? ORDER BY created_at DESC, id DESC").all(u) as {
    id: number; vault_key: string; rel_path: string; local_hash: string | null; remote_hash: string | null;
    local_body: Uint8Array | null; remote_body: Uint8Array | null; is_text: number; created_at: number;
  }[];
  return rows.map(r => {
    const localBuf = r.local_body ? gunzipSync(r.local_body) : null;
    const remoteBuf = r.remote_body ? gunzipSync(r.remote_body) : null;
    return {
      id: r.id,
      vaultKey: r.vault_key,
      vaultName: vaults.get(r.vault_key) ?? "本地笔记库",
      relPath: r.rel_path,
      localHash: r.local_hash,
      remoteHash: r.remote_hash,
      isText: r.is_text === 1,
      ...(r.is_text === 1 ? { localText: localBuf ? localBuf.toString("utf8") : "", remoteText: remoteBuf ? remoteBuf.toString("utf8") : "" } : {}),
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
  const row = sql("SELECT * FROM memo_sync_conflict WHERE user_id=? AND id=?").get(u, conflictId) as {
    id: number; vault_key: string; rel_path: string; local_hash: string | null; remote_hash: string | null;
    remote_revision: string; local_body: Uint8Array | null; remote_body: Uint8Array | null; is_text: number;
  } | undefined;
  if (!row) throw new Error("冲突记录不存在或已解决");
  const vault = ensureLocalSourceBySyncKey(u, row.vault_key, "本地笔记");
  const localBytes = row.local_body ? gunzipSync(row.local_body) : null;
  const remoteBytes = row.remote_body ? gunzipSync(row.remote_body) : null;

  transaction(() => {
    if (choice === "remote") {
      const applied = applyBytesToLocalVault(u, vault, row.rel_path, remoteBytes, "同步解决冲突");
      sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
           VALUES(?,?,?,?,?,?,?,0)`).run(u, row.vault_key, row.rel_path, row.remote_hash, row.remote_revision, applied.mtime, applied.size);
    } else if (choice === "local") {
      // Keep local file on disk, advance base revision to remote so next push commits cleanly.
      sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
           VALUES(?,?,?,?,?,?,?,1)`).run(u, row.vault_key, row.rel_path, row.remote_hash, row.remote_revision, Date.now(), localBytes?.length ?? 0);
    } else if (choice === "merged") {
      if (typeof mergedText !== "string") throw new Error("请提供合并后的正文");
      const bytes = Buffer.from(mergedText, "utf8");
      const applied = applyBytesToLocalVault(u, vault, row.rel_path, bytes, "合并冲突");
      sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
           VALUES(?,?,?,?,?,?,?,1)`).run(u, row.vault_key, row.rel_path, row.remote_hash, row.remote_revision, applied.mtime, applied.size);
    } else if (choice === "copy") {
      // Save local version as a conflict copy and accept remote version at original path.
      if (localBytes) {
        const extIdx = row.rel_path.lastIndexOf(".");
        const slashIdx = row.rel_path.lastIndexOf("/");
        const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
        const copyPath = extIdx > slashIdx
          ? `${row.rel_path.slice(0, extIdx)} (冲突副本 ${stamp})${row.rel_path.slice(extIdx)}`
          : `${row.rel_path} (冲突副本 ${stamp})`;
        const copied = applyBytesToLocalVault(u, vault, copyPath, localBytes, "冲突副本");
        sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
             VALUES(?,?,?,NULL,NULL,?,?,1)`).run(u, row.vault_key, copyPath, copied.mtime, copied.size);
      }
      const applied = applyBytesToLocalVault(u, vault, row.rel_path, remoteBytes, "同步解决冲突");
      sql(`INSERT OR REPLACE INTO memo_sync_state(user_id,vault_key,rel_path,hash,revision,mtime,size,dirty)
           VALUES(?,?,?,?,?,?,?,0)`).run(u, row.vault_key, row.rel_path, row.remote_hash, row.remote_revision, applied.mtime, applied.size);
    } else {
      throw new Error("无效的冲突解决方式");
    }
    sql("DELETE FROM memo_sync_conflict WHERE user_id=? AND id=?").run(u, conflictId);
  });
}

export function memoSyncStatus(u: string) {
  const a = account(u);
  const bound = a?.link_id ? getOutboundLink(u, a.link_id) : undefined;
  const availableLinks = listOutboundLinks(u)
    .filter(l => l.scopes.includes("memo-sync"))
    .map(l => ({ id: l.id, name: l.name, url: l.url, accessConfigured: l.accessConfigured, lastError: l.lastError }));
  const peers = listInboundPeers(u)
    .filter(p => p.scopes.includes("memo-sync"))
    .map(p => ({ device: p.device, name: p.name, last_sync: p.lastSeen }));
  const localVaults = memoSources(u)
    .filter(s => s.kind === "local")
    .map(s => ({ id: s.id, name: s.name, syncKey: s.syncKey }));
  return {
    device: a?.device ?? getIdentity(u),
    mode: a ? (a.link_id ? "client" : "relay") : "off",
    linkId: a?.link_id ?? undefined,
    linkName: bound?.name,
    url: bound?.url,
    accessConfigured: bound?.accessConfigured ?? false,
    lastSync: a?.last_sync,
    error: a?.error,
    pending: Number(sql("SELECT count(*) AS n FROM memo_sync_state WHERE user_id=? AND dirty=1").get(u)?.n ?? 0),
    localVaults,
    peers,
    availableLinks,
    conflicts: memoSyncConflicts(u),
  };
}

const running = new Map<string, Promise<void>>();
const debounceTimers = new Map<string, NodeJS.Timeout>();

async function exchangeMemos(u: string) {
  const a = account(u);
  if (!a || !active(u)) return;
  const current = () => active(u) && account(u)?.device === a.device && account(u)?.link_id === a.link_id;
  try {
    if (!a.link_id) {
      while (current() && flushRelay(u)) await new Promise(r => setImmediate(r));
      sql("UPDATE memo_sync_account SET last_sync=?,error=NULL WHERE user_id=? AND device=?").run(Date.now(), u, a.device);
      return;
    }
    scanLocalVaultsForSync(u);
    let cursor = a.cursor;
    for (let rounds = 0; rounds < 64 && current(); rounds++) {
      const batch = buildDirtyBatch(u);
      if (batch.length) {
        const ack = await linkPost<{
          ok?: boolean;
          conflicts?: { vaultKey: string; relPath: string; remoteHash: string | null; remoteRevision: string; remoteBodyBase64?: string }[];
        }>(u, a.link_id, MEMO_SYNC_V1 + "/push", { changes: batch });
        if (!current()) return;
        if (ack.ok !== true) throw new Error("中转未确认备忘录写入");
        const conflictMap = new Map((ack.conflicts ?? []).map(c => [`${c.vaultKey}\0${c.relPath}`, c]));
        transaction(() => {
          for (const ch of batch) {
            const c = conflictMap.get(`${ch.vaultKey}\0${ch.relPath}`);
            if (c) {
              const localBytes = ch.deleted ? null : Buffer.from(ch.bodyBase64 ?? "", "base64");
              const remoteBytes = c.remoteBodyBase64 ? Buffer.from(c.remoteBodyBase64, "base64") : null;
              recordConflict(u, ch.vaultKey, ch.relPath, ch.hash, c.remoteHash, c.remoteRevision, localBytes, remoteBytes);
            } else {
              sql("UPDATE memo_sync_state SET hash=?, revision=?, dirty=0 WHERE user_id=? AND vault_key=? AND rel_path=?")
                .run(ch.hash, ch.op, u, ch.vaultKey, ch.relPath);
            }
          }
        });
      }
      const page = await linkPost<{ docs?: unknown; cursor?: unknown }>(u, a.link_id, MEMO_SYNC_V1 + "/pull", { cursor });
      if (!current()) return;
      if (
        !Array.isArray(page.docs) ||
        typeof page.cursor !== "number" ||
        !Number.isSafeInteger(page.cursor) ||
        (page.docs.length ? page.cursor <= cursor : page.cursor !== cursor)
      ) {
        throw new Error("中转游标无效");
      }
      if (page.docs.length) {
        applyPulledDocs(u, page.docs as MemoSyncDocPayload[], page.cursor);
        cursor = page.cursor;
      }
      if (!batch.length && !page.docs.length) break;
    }
    sql("UPDATE memo_sync_account SET last_sync=?,error=NULL WHERE user_id=? AND device=?").run(Date.now(), u, a.device);
  } catch (err) {
    sql("UPDATE memo_sync_account SET error=? WHERE user_id=? AND device=?").run(
      err instanceof Error ? err.message : "备忘录同步失败", u, a.device,
    );
    throw err;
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
  if (syncTimer) { clearInterval(syncTimer); syncTimer = undefined; }
  for (const t of debounceTimers.values()) clearTimeout(t);
  debounceTimers.clear();
}
