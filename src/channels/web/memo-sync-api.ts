import { MEMO_SYNC_V1 } from "../../core/service-paths.js";
import { parseKeys, refreshMemoLinks } from "../../core/memo-sync-routes.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { authenticatePeer, LinkAuthError } from "../../core/instance-links.js";
import {
  configureMemoSync,
  memoCatalog,
  previewMemoSync,
  memoSyncStatus,
  memoTransferStatus,
  resetMemoSync,
  resolveMemoSyncConflict,
  serveMemoPull,
  serveMemoPush,
  syncMemosNow,
  type MemoSyncChange,
} from "../../core/memo-sync.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

export async function memoSyncApi(req: IncomingMessage, res: ServerResponse, path: string, user?: string) {
  try {
    if (user && path === "/api/account/memos/sync" && req.method === "GET") {
      return sendJson(res, 200, memoSyncStatus(user));
    }
    if (req.method !== "POST") throw new HttpError(405, "需要 POST");
    const action = path.split("/").pop();
    if (!user) {
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? "";
      if (!authenticatePeer(token, "memo-sync")) throw new HttpError(401, "实例配对已失效");
      const body = await readJsonBody(req, 64 * 1024 * 1024);
      const peer = authenticatePeer(token, "memo-sync");
      if (!peer) throw new HttpError(401, "实例配对已失效");
      if (action === "catalog") return sendJson(res, 200, { vaults: memoCatalog(peer.user_id, true) });
      if (path.startsWith(MEMO_SYNC_V1 + "/")) throw new HttpError(409, "请升级客户端后再同步备忘录，以保护离线编辑和目录");
      if (action === "push" && Array.isArray(body.changes) && body.changes.length <= 32) {
        return sendJson(res, 200, serveMemoPush(peer, body.changes as MemoSyncChange[]));
      }
      if (action === "pull" && Number.isSafeInteger(body.cursor) && Number(body.cursor) >= 0) {
        return sendJson(
          res,
          200,
          serveMemoPull(peer, Number(body.cursor), body.keys == null ? null : parseKeys(body.keys)),
        );
      }
      throw new HttpError(400, "无效的备忘录同步请求");
    }
    const b = await readJsonBody(req, 4 * 1024 * 1024);
    const linkId = String(b.linkId ?? "");
    if (action === "file")
      return sendJson(res, 200, memoTransferStatus(user, String(b.id), String(b.path), String(b.version)));
    if (action === "refresh") return sendJson(res, 200, await refreshMemoLinks(user));
    if (action === "preview") return sendJson(res, 200, await previewMemoSync(user, linkId));
    if (action === "relay" || action === "connect") {
      if ((action === "connect") !== !!linkId) throw new HttpError(400, "请选择同步通道");
      const keys = parseKeys(b.keys);
      const { local, remote } = await previewMemoSync(user, linkId);
      const reuse = (Array.isArray(b.reuse) ? b.reuse : []).map((pair) => {
        const target = remote.find((v) => v.key === pair?.remote);
        if (!target) throw new HttpError(409, "中转库已变化，请重新预览");
        return { local: String(pair.local), remote: target.key, name: target.name };
      });
      const old = memoSyncStatus(user).routes.find((r) => r.linkId === linkId);
      if (keys.some((k) => ![...local, ...remote].some((v) => v.key === k) && !old?.keys?.includes(k)))
        throw new HttpError(409, "同步范围已变化，请重新预览");
      configureMemoSync(user, linkId, keys, reuse);
    } else if (action === "reset") resetMemoSync(user);
    else if (action === "resolve") {
      resolveMemoSyncConflict(
        user,
        Number(b.id),
        String(b.choice ?? "") as "local" | "remote" | "merged" | "copy",
        typeof b.text === "string" ? b.text : undefined,
      );
    } else if (action !== "now") {
      throw new HttpError(404, "备忘录同步操作不存在");
    }
    if (action === "now") await syncMemosNow(user);
    else if (action !== "reset") void syncMemosNow(user).catch(() => {});
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof LinkAuthError) throw new HttpError(err.status, err.message);
    throw new HttpError(400, err instanceof Error ? err.message : "备忘录同步失败");
  }
}
