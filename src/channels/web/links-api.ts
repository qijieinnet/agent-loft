import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "../../core/config.js";
import {
  authenticatePeer,
  createOutboundLink,
  getIdentity,
  issueLinkInvite,
  LINK_SCOPES,
  LinkAuthError,
  linkIdPattern,
  listInboundPeers,
  listOutboundLinks,
  localInstanceName,
  pingOutboundLink,
  redeemLinkInvite,
  removeOutboundLink,
  repairOutboundLink,
  revokeInboundPeer,
  servePing,
  updateInboundScopes,
  updateOutboundLink,
} from "../../core/instance-links.js";
import { canUseResource, type User } from "../../core/users.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";

export async function linksServiceApi(req: IncomingMessage, res: ServerResponse, path: string) {
  try {
    if (req.method !== "POST") throw new HttpError(405, "需要 POST");
    const action = path.split("/").pop();
    if (action === "pair") {
      const body = await readJsonBody<{ code?: unknown; device?: unknown; name?: unknown }>(req, 4096);
      return sendJson(res, 200, redeemLinkInvite(String(body.code ?? ""), String(body.device ?? ""), body.name));
    }
    if (action === "ping") {
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? "";
      const peer = authenticatePeer(token);
      if (!peer) throw new HttpError(401, "实例通道凭据已失效");
      await readJsonBody(req, 4096);
      const confirmed = authenticatePeer(token);
      if (!confirmed) throw new HttpError(401, "实例通道凭据已失效");
      return sendJson(res, 200, servePing(confirmed));
    }
    throw new HttpError(404, "服务接口不存在");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof LinkAuthError) throw new HttpError(err.status, err.message);
    throw new HttpError(400, err instanceof Error ? err.message : "实例通信失败");
  }
}

export async function linksAccountApi(req: IncomingMessage, res: ServerResponse, path: string, user: User) {
  try {
    const method = req.method ?? "GET";
    const sub = path.slice("/api/account/links".length);

    if (sub === "" || sub === "/") {
      if (method === "GET") {
        const suggestedServers = config()
          .servers.list.filter((s) => canUseResource(user, "servers", s.id) && s.url.startsWith("https://"))
          .map((s) => ({ name: s.name, url: s.url }));
        return sendJson(res, 200, {
          selfName: localInstanceName(),
          device: getIdentity(user.id),
          availableScopes: LINK_SCOPES,
          suggestedServers,
          outbound: listOutboundLinks(user.id),
          inbound: listInboundPeers(user.id),
        });
      }
      if (method === "POST") {
        const body = await readJsonBody<{ url?: unknown; code?: unknown; name?: unknown; access?: unknown }>(req);
        const link = await createOutboundLink(user.id, {
          url: String(body.url ?? ""),
          code: String(body.code ?? ""),
          name: body.name === undefined ? undefined : String(body.name),
          access: body.access,
        });
        return sendJson(res, 200, { ok: true, link });
      }
      throw new HttpError(405, "不支持的请求方法");
    }

    if (sub === "/invite") {
      if (method !== "POST") throw new HttpError(405, "需要 POST");
      const body = await readJsonBody<{ scopes?: unknown }>(req);
      return sendJson(res, 200, issueLinkInvite(user.id, body.scopes));
    }

    const inboundMatch = sub.match(/^\/inbound\/([0-9a-f]{32})$/);
    if (inboundMatch) {
      const device = inboundMatch[1]!;
      if (method === "PATCH") {
        const body = await readJsonBody<{ scopes?: unknown }>(req);
        updateInboundScopes(user.id, device, body.scopes);
        return sendJson(res, 200, { ok: true });
      }
      if (method === "DELETE") {
        revokeInboundPeer(user.id, device);
        return sendJson(res, 200, { ok: true });
      }
      throw new HttpError(405, "不支持的请求方法");
    }

    const parts = sub.split("/").filter(Boolean);
    const id = parts[0] ?? "";
    if (!linkIdPattern.test(id)) throw new HttpError(404, "通道不存在");

    if (parts.length === 1) {
      if (method === "PATCH") {
        const body = await readJsonBody<{ name?: unknown; access?: unknown }>(req);
        const link = updateOutboundLink(user.id, id, { name: body.name, access: body.access });
        return sendJson(res, 200, { ok: true, link });
      }
      if (method === "DELETE") {
        removeOutboundLink(user.id, id);
        return sendJson(res, 200, { ok: true });
      }
      throw new HttpError(405, "不支持的请求方法");
    }

    if (parts.length === 2 && method === "POST") {
      if (parts[1] === "ping") {
        const result = await pingOutboundLink(user.id, id);
        return sendJson(res, 200, result);
      }
      if (parts[1] === "repair") {
        const body = await readJsonBody<{ code?: unknown; access?: unknown }>(req);
        const link = await repairOutboundLink(user.id, id, { code: String(body.code ?? ""), access: body.access });
        return sendJson(res, 200, { ok: true, link });
      }
    }

    throw new HttpError(404, "接口不存在");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, err instanceof Error ? err.message : "实例通道操作失败");
  }
}
