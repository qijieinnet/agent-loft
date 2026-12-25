import type { IncomingMessage, ServerResponse } from "node:http";
import { authenticatePeer, LinkAuthError } from "../../core/instance-links.js";
import {
  bindLocalScope,
  connectLink,
  createAndBindScope,
  enableRelay,
  publishLocalScope,
  reset,
  resolveV2Conflict,
  serveCatalog,
  servePull,
  servePullV2,
  servePush,
  servePushV2,
  status,
  syncNow,
  unbindLocalScope,
} from "../../core/memory-sync.js";
import { resolveConflict, type Change } from "../../core/memory-sync-store.js";
import type { SyncScopeEntityType, V2Change } from "../../core/memory-sync-scopes.js";
import { MEMORY_SYNC_V2 } from "../../core/service-paths.js";
import { hub } from "../../core/hub.js";
import { readJsonBody, sendJson, HttpError } from "./http.js";

function parseScopeType(raw: unknown): SyncScopeEntityType {
  if (raw === "bot" || raw === "channel") return raw;
  throw new HttpError(400, "作用域类型必须为 bot 或 channel");
}

export async function syncApi(req: IncomingMessage, res: ServerResponse, path: string, user?: string) {
  try {
    if (user && path === "/api/account/memory/sync" && req.method === "GET") return sendJson(res, 200, status(user));
    if (req.method !== "POST") throw new HttpError(405, "需要 POST");
    const action = path.split("/").pop();
    if (!user) {
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? "";
      if (!authenticatePeer(token, "memory-sync")) throw new HttpError(401, "实例配对已失效");
      const body = await readJsonBody(req, 64 * 1024 * 1024);
      // A revocation or scope removal while a request was uploading must take effect before committing it.
      const peer = authenticatePeer(token, "memory-sync");
      if (!peer) throw new HttpError(401, "实例配对已失效");

      if (path.startsWith(MEMORY_SYNC_V2 + "/")) {
        if (action === "catalog" && Array.isArray(body.slots)) {
          return sendJson(res, 200, serveCatalog(peer, body.slots));
        }
        if (action === "push" && Array.isArray(body.changes) && body.changes.length <= 48) {
          const applied = servePushV2(peer, body.changes as V2Change[]);
          if (applied) hub.memoryChanged(peer.user_id);
          return sendJson(res, 200, { ok: true });
        }
        if (action === "pull" && body.cursors && typeof body.cursors === "object" && !Array.isArray(body.cursors)) {
          return sendJson(res, 200, servePullV2(peer, body.cursors as Record<string, number>));
        }
        throw new HttpError(400, "无效的 V2 同步请求");
      }

      if (action === "push" && Array.isArray(body.changes) && body.changes.length <= 48) {
        servePush(peer, body.changes as Change[]);
        if (body.changes.some((c) => c.kind === "item" || c.kind === "about")) hub.memoryChanged(peer.user_id);
      } else if (action === "pull" && Number.isSafeInteger(body.cursor) && Number(body.cursor) >= 0) {
        return sendJson(res, 200, servePull(peer, Number(body.cursor)));
      } else throw new HttpError(400, "无效的同步请求");
      return sendJson(res, 200, { ok: true });
    }

    const b = await readJsonBody(req);
    const sub = path.slice("/api/account/memory/sync/".length);

    if (sub === "scope/publish") {
      const result = publishLocalScope(user, parseScopeType(b.scopeType), String(b.localScopeId ?? ""));
      await syncNow(user).catch(() => {});
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (sub === "scope/bind") {
      const result = bindLocalScope(user, parseScopeType(b.scopeType), String(b.localScopeId ?? ""), String(b.syncKey ?? ""));
      await syncNow(user).catch(() => {});
      hub.memoryChanged(user);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (sub === "scope/create") {
      const result = createAndBindScope(
        user,
        String(b.syncKey ?? ""),
        typeof b.name === "string" ? b.name : undefined,
      );
      await syncNow(user).catch(() => {});
      hub.memoryChanged(user);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (sub === "scope/unbind") {
      const unbound = unbindLocalScope(user, parseScopeType(b.scopeType), String(b.localScopeId ?? ""));
      return sendJson(res, 200, { ok: true, unbound });
    }

    if (action === "relay") enableRelay(user);
    else if (action === "connect") connectLink(user, String(b.linkId ?? ""));
    else if (action === "resolve") {
      const isV2 = b.version === 2 || b.kind === "scope_item" || b.kind === "profile";
      if (isV2) resolveV2Conflict(user, String(b.gid), b.choices as string[], String(b.text));
      else resolveConflict(user, String(b.gid), b.choices as string[], String(b.text));
    } else if (action === "reset") reset(user);
    else if (action !== "now") throw new HttpError(404, "同步操作不存在");

    if (action === "now") await syncNow(user);
    else if (action === "resolve") await syncNow(user).catch(() => {});
    else if (action !== "reset") void syncNow(user).catch(() => {});
    sendJson(res, 200, { ok: true });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof LinkAuthError) throw new HttpError(err.status, err.message);
    throw new HttpError(400, err instanceof Error ? err.message : "同步失败");
  }
}
