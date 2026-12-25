import { sql, transaction } from "./db.js";
import {
  ensureIdentity,
  getIdentity,
  getOutboundLink,
  linkPost,
  listInboundPeers,
  listOutboundLinks,
  registerLinkConsumer,
  ServiceHttpError,
  touchInboundPeer,
} from "./instance-links.js";
import { MEMORY_SYNC_V1, MEMORY_SYNC_V2 } from "./service-paths.js";
import { getUser } from "./users.js";
import {
  acceptPush,
  account,
  acknowledge,
  activate,
  feed,
  flushRelay,
  preparePush,
  receive,
  removeSyncAccount,
  syncConflicts,
  type Change,
  type Document,
} from "./memory-sync-store.js";
import {
  acceptPushV2,
  acknowledgeV2,
  bindLocalScope,
  cacheRemoteCatalogV2,
  clientCursorsV2,
  createAndBindScope,
  feedV2,
  flushRelayV2,
  pendingV2Count,
  preparePushV2,
  publishLocalScope,
  receiveV2,
  refreshLocalBoundSlots,
  resolveV2Conflict,
  scopeSyncOverview,
  serveCatalogV2,
  syncV2Conflicts,
  unbindLocalScope,
  type ScopeSlotPayload,
  type V2Change,
  type V2Document,
} from "./memory-sync-scopes.js";

const active = (u: string) => {
  const user = getUser(u);
  return !!user && !user.disabled;
};

registerLinkConsumer("memory-sync", {
  label: "记忆同步",
  usesOutbound: (u, linkId) => account(u)?.link_id === linkId,
  onOutboundRemoved: (u, linkId) => {
    if (account(u)?.link_id === linkId) reset(u);
  },
});

export function enableRelay(u: string) {
  return transaction(() => {
    if (!active(u)) throw new Error("账号不可用");
    const existing = account(u);
    if (existing) {
      if (!existing.link_id) return;
      throw new Error("当前已通过通道同步，请先重置同步模式再切换为中转");
    }
    const device = ensureIdentity(u);
    activate(u, device, null, null);
  });
}

export function connectLink(u: string, linkId: string) {
  return transaction(() => {
    if (!active(u)) throw new Error("账号不可用");
    const link = getOutboundLink(u, linkId);
    if (!link) throw new Error("所选实例通道不存在");
    if (!link.scopes.includes("memory-sync")) throw new Error("该实例通道未授权「记忆同步」能力");
    const existing = account(u);
    if (existing) {
      if (existing.link_id === linkId) return;
      throw new Error("当前已启用跨实例同步，请先重置同步模式再更换通道");
    }
    const device = ensureIdentity(u);
    activate(u, device, linkId, link.remoteDevice || null);
  });
}

export function reset(u: string) {
  removeSyncAccount(u);
  running.delete(u);
}

export function status(u: string) {
  const a = account(u);
  const bound = a?.link_id ? getOutboundLink(u, a.link_id) : undefined;
  const availableLinks = listOutboundLinks(u)
    .filter((l) => l.scopes.includes("memory-sync"))
    .map((l) => ({ id: l.id, name: l.name, url: l.url, accessConfigured: l.accessConfigured, lastError: l.lastError }));
  const peers = listInboundPeers(u)
    .filter((p) => p.scopes.includes("memory-sync"))
    .map((p) => ({ device: p.device, name: p.name, last_sync: p.lastSeen }));
  const v2SupportedRow = sql("SELECT v2_supported FROM sync_account WHERE user_id=?").get(u) as { v2_supported?: number } | undefined;
  const v2Supported = a ? v2SupportedRow?.v2_supported !== 0 : true;
  if (a && !a.link_id) {
    refreshLocalBoundSlots(u);
  }
  const v1Conflicts = syncConflicts(u).map((c) => ({
    ...c,
    version: 1 as const,
    scopeType: "user" as const,
    scopeName: c.kind === "about" ? "关于我" : "个人记忆",
  }));
  const v2Conflicts = syncV2Conflicts(u).map((c) => ({
    ...c,
    version: 2 as const,
  }));
  return {
    device: a?.device ?? getIdentity(u),
    mode: a ? (a.link_id ? "client" : "relay") : "off",
    linkId: a?.link_id ?? undefined,
    linkName: bound?.name,
    url: bound?.url,
    accessConfigured: bound?.accessConfigured ?? false,
    lastSync: a?.last_sync,
    error: a?.error,
    pending: Number(sql("SELECT count(*) AS n FROM sync_dirty WHERE user_id=?").get(u)?.n) + pendingV2Count(u),
    peers,
    availableLinks,
    conflicts: [...v1Conflicts, ...v2Conflicts],
    v2Supported,
    scopes: scopeSyncOverview(u),
  };
}

export { publishLocalScope, bindLocalScope, createAndBindScope, unbindLocalScope, resolveV2Conflict };

function assertRelayMode(userId: string) {
  const a = account(userId);
  if (!a || a.link_id) throw new Error("目标实例未启用记忆同步中转模式");
}

export function servePush(peer: { user_id: string; device: string }, changes: Change[]) {
  assertRelayMode(peer.user_id);
  acceptPush(peer.user_id, peer.device, changes);
  touchPeer(peer);
}

export function servePull(peer: { user_id: string; device: string }, cursor: number) {
  assertRelayMode(peer.user_id);
  const page = feed(peer.user_id, cursor);
  touchPeer(peer);
  return page;
}

export function serveCatalog(peer: { user_id: string; device: string }, slots: unknown[]) {
  assertRelayMode(peer.user_id);
  const catalog = serveCatalogV2(peer.user_id, peer.device, slots);
  touchPeer(peer);
  return { slots: catalog };
}

export function servePushV2(peer: { user_id: string; device: string }, changes: V2Change[]): boolean {
  assertRelayMode(peer.user_id);
  const applied = acceptPushV2(peer.user_id, peer.device, changes);
  touchPeer(peer);
  return applied;
}

export function servePullV2(peer: { user_id: string; device: string }, cursors: Record<string, number>) {
  assertRelayMode(peer.user_id);
  const page = feedV2(peer.user_id, cursors);
  touchPeer(peer);
  return page;
}

function touchPeer(peer: { user_id: string; device: string }) {
  const now = Date.now();
  touchInboundPeer(peer.user_id, peer.device);
  sql("UPDATE sync_account SET last_sync=? WHERE user_id=?").run(now, peer.user_id);
}

const running = new Map<string, Promise<void>>();
let changed: (u: string) => void = () => {};

async function exchange(u: string) {
  const a = account(u);
  if (!a || !active(u)) return;
  const current = () => active(u) && account(u)?.device === a.device && account(u)?.link_id === a.link_id;
  try {
    if (!a.link_id) {
      while (current() && flushRelay(u)) await new Promise((r) => setImmediate(r));
      refreshLocalBoundSlots(u);
      while (current() && flushRelayV2(u)) await new Promise((r) => setImmediate(r));
      return;
    }
    let cursor = a.cursor;
    do {
      const batch = preparePush(u);
      if (batch.length) {
        const ack = await linkPost<{ ok?: boolean }>(u, a.link_id, MEMORY_SYNC_V1 + "/push", { changes: batch });
        if (!current()) return;
        if (ack.ok !== true) throw new Error("中转未确认写入");
        acknowledge(u, batch);
      }
      const page = await linkPost<{ docs?: unknown; cursor?: unknown }>(u, a.link_id, MEMORY_SYNC_V1 + "/pull", { cursor });
      if (!current()) return;
      if (
        !Array.isArray(page.docs) ||
        page.docs.length > 48 ||
        typeof page.cursor !== "number" ||
        !Number.isSafeInteger(page.cursor) ||
        (page.docs.length ? page.cursor <= cursor : page.cursor !== cursor)
      )
        throw new Error("中转游标无效");
      if (receive(u, page.docs as Document[], page.cursor)) {
        cursor = page.cursor;
        if ((page.docs as Document[]).some((d) => d.kind === "about" || d.kind === "item")) changed(u);
      }
      if (!batch.length && !page.docs.length) break;
    } while (current());

    // V2 同步：槽位目录 + Bot/群组 L1 条目 + 全作用域 L2 画像（若对端为旧版中转 404，则优雅降级仅跑 V1）
    if (current()) {
      await exchangeV2(u, a.link_id, current);
    }
    sql("UPDATE sync_account SET last_sync=?,error=NULL WHERE user_id=? AND device=?").run(Date.now(), u, a.device);
  } catch (err) {
    sql("UPDATE sync_account SET error=? WHERE user_id=? AND device=?").run(err instanceof Error ? err.message : "同步失败", u, a.device);
    throw err;
  }
}

async function exchangeV2(u: string, linkId: string, current: () => boolean) {
  const localSlots = refreshLocalBoundSlots(u);
  let catRes: { slots?: unknown };
  try {
    catRes = await linkPost<{ slots?: unknown }>(u, linkId, MEMORY_SYNC_V2 + "/catalog", { slots: localSlots });
  } catch (err) {
    if (err instanceof ServiceHttpError && err.status === 404) {
      sql("UPDATE sync_account SET v2_supported=0 WHERE user_id=?").run(u);
      return;
    }
    throw err;
  }
  if (!current()) return;
  sql("UPDATE sync_account SET v2_supported=1 WHERE user_id=?").run(u);
  if (Array.isArray(catRes.slots)) {
    cacheRemoteCatalogV2(u, catRes.slots as ScopeSlotPayload[]);
  }

  do {
    const batch = preparePushV2(u);
    if (batch.length) {
      const ack = await linkPost<{ ok?: boolean }>(u, linkId, MEMORY_SYNC_V2 + "/push", { changes: batch });
      if (!current()) return;
      if (ack.ok !== true) throw new Error("中转未确认 V2 写入");
      acknowledgeV2(u, batch);
    }
    const cursors = clientCursorsV2(u);
    const page = await linkPost<{ docs?: unknown; cursors?: unknown }>(u, linkId, MEMORY_SYNC_V2 + "/pull", { cursors });
    if (!current()) return;
    if (
      !Array.isArray(page.docs) ||
      page.docs.length > 48 ||
      !page.cursors ||
      typeof page.cursors !== "object" ||
      Array.isArray(page.cursors)
    ) {
      throw new Error("中转 V2 游标无效");
    }
    const res = receiveV2(u, page.docs as V2Document[], page.cursors as Record<string, number>);
    if (res.changed) changed(u);
    if (!batch.length && !page.docs.length) break;
    if (!res.applied) break;
  } while (current());
}

export function syncNow(u: string) {
  const ongoing = running.get(u);
  if (ongoing) return ongoing;
  const work = exchange(u).finally(() => {
    if (running.get(u) === work) running.delete(u);
  });
  running.set(u, work);
  return work;
}

export function startMemorySync(onChanged: (u: string) => void) {
  changed = onChanged;
  const tick = () => {
    for (const row of sql("SELECT user_id FROM sync_account").all()) void syncNow(String(row.user_id)).catch(() => {});
  };
  tick();
  return setInterval(tick, 15_000).unref();
}
