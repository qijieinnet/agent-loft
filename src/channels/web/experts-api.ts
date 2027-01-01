// 专家由创建者管理，可共享使用；工具选择和 MCP 配置按登录账号隔离。
import type { IncomingMessage, ServerResponse } from "node:http";
import { userMcpServers } from "../../agents/codex/session.js";
import {
  ACCESS_LABEL,
  ACCESS_LEVELS,
  availableExperts,
  avatarImage,
  avatarUrl,
  createExpert,
  canUseExpert,
  deleteExpert,
  EXPERT_ENGINES,
  EXPERT_LIMITS,
  EXPERT_TEMPLATES,
  expertWorkspacePath,
  getExpert,
  expertTools,
  updateExpert,
  setExpertTools,
  type Expert,
  type ExpertInput,
} from "../../core/experts.js";
import { builtinAgentDefaults, setBuiltinAgentDefaults } from "../../core/builtin-agents.js";
import { hub } from "../../core/hub.js";
import { config } from "../../core/config.js";
import { shellInfo } from "../../core/servers.js";
import { canUseMcp, claudeMachineMcp, createMcp, deleteMcp, getMcp, listUsableMcp, MACHINE_PREFIX, MCP_LIMITS, mcpView, setMcpUserValues, updateMcp, type McpInput, type McpServer } from "../../core/mcp.js";
import { cancelMcpOAuthFlow, completeMcpOAuthManual, disconnectMcpOAuth, getMcpOAuthFlow, getMcpOAuthView, startMcpOAuthFlow } from "../../core/mcp-oauth.js";
import { activeSkills } from "../../core/skills.js";
import { memoSources, parseExpertMemoChanges, setExpertMemoAccess, sourceSettings } from "../../core/memo-sources.js";
import { syncMemoIndexAccess } from "../../core/memo-index.js";
import { getUser, isAdmin, type User } from "../../core/users.js";
import { getExpertOrder, setExpertOrder } from "../../core/ui-prefs.js";
import { HttpError, isHttps, readJsonBody, sameOrigin, sendJson, viaTrustedProxy } from "./http.js";
import { listening } from "./listen.js";

const bad = (err: unknown) => (err instanceof HttpError ? err : new HttpError(400, err instanceof Error ? err.message : String(err)));

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/**
 * 推导 OAuth 回调地址：
 * - 优先取当前浏览器/客户端同源 origin（支持反代 HTTPS 与 localhost/127.0.0.1 自动回调）；
 * - 若当前为局域网纯 HTTP 访问（如 http://192.168.x.x:3800），多数 OAuth 服务（如 Notion）会拒绝非 HTTPS 非回环回调，
 *   因此自动回退为 RFC 8252 回环地址 http://127.0.0.1:<port>/api/mcp/oauth/callback 并提示用户粘贴回调地址。
 */
function resolveMcpOAuthRedirect(req: IncomingMessage, requestedOrigin?: unknown): { redirectUri: string; manualRecommended: boolean } {
  const fwdHost = viaTrustedProxy(req) ? req.headers["x-forwarded-host"] : undefined;
  const allowedHosts = [req.headers.host, ...(Array.isArray(fwdHost) ? fwdHost : fwdHost ? [fwdHost] : [])]
    .map((h) => h?.split(",")[0]?.trim())
    .filter((h): h is string => !!h);

  let originUrl: URL | undefined;
  if (typeof req.headers.origin === "string" && sameOrigin(req)) {
    try {
      const parsed = new URL(req.headers.origin);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") originUrl = parsed;
    } catch {}
  }
  if (!originUrl && typeof requestedOrigin === "string" && requestedOrigin.trim()) {
    try {
      const parsed = new URL(requestedOrigin.trim());
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && allowedHosts.includes(parsed.host)) {
        originUrl = parsed;
      }
    } catch {}
  }
  if (!originUrl) {
    const host = allowedHosts[0] || `127.0.0.1:${listening()?.port ?? 3800}`;
    originUrl = new URL(`${isHttps(req) ? "https" : "http"}://${host}`);
  }

  if (originUrl.protocol === "https:" || isLoopbackHostname(originUrl.hostname)) {
    return { redirectUri: `${originUrl.origin}/api/mcp/oauth/callback`, manualRecommended: false };
  }
  const port = listening()?.port || originUrl.port || "3800";
  return { redirectUri: `http://127.0.0.1:${port}/api/mcp/oauth/callback`, manualRecommended: true };
}

function prepareMemoAccess(owner: string, raw: unknown) {
  const changes = parseExpertMemoChanges(owner, raw);
  return (expert: string) => {
    for (const { before, after } of setExpertMemoAccess(owner, expert, changes)) syncMemoIndexAccess(owner, before, after);
  };
}

function expertView(e: Expert, viewer: string) {
  const tools = expertTools(viewer, e);
  return {
    id: e.id,
    name: e.name,
    description: e.description,
    icon: e.icon,
    avatar: avatarUrl(e),
    color: e.color,
    welcome: e.welcome,
    quickPrompts: e.quickPrompts,
    engine: e.engine,
    model: e.model ?? "",
    effort: e.effort ?? "",
    prompt: e.prompt,
    basePrompt: e.basePrompt,
    access: e.access,
    cwd: e.cwd ?? "",
    webSearch: e.webSearch,
    webFetch: e.webFetch,
    shared: e.shared === true,
    editable: e.owner === viewer,
    skills: tools.skills,
    mcp: tools.mcp,
    subagents: e.subagents.filter((id) => canUseExpert(viewer, id)),
    codexTools: e.codexTools ?? [],
    memory: e.memory,
    updatedAt: e.updatedAt,
  };
}

/** 选专家时要的那点信息（bootstrap 里给，/api/experts/brief 刷新） */
export function expertBrief(e: Expert) {
  return {
    autoCwd: expertWorkspacePath(e.id, e.name),
    shared: e.shared === true,
    id: e.id,
    name: e.name,
    description: e.description,
    icon: e.icon,
    avatar: avatarUrl(e),
    color: e.color,
    engine: e.engine,
    access: e.access,
    webSearch: e.webSearch,
    webFetch: e.webFetch,
    memory: e.memory,
    cwd: e.cwd ?? "",
    model: e.model ?? "",
    effort: e.effort ?? "",
    welcome: e.welcome,
    quickPrompts: e.quickPrompts,
  };
}

/** 机器上原有的 MCP，只给管理员。Codex 的要问 app-server，没启用就不问（问一次就会拉起它） */
async function machineMcp(user: User): Promise<{ claude: string[]; codex: string[] } | undefined> {
  if (!isAdmin(user)) return undefined;
  const enabled = new Set(hub.enabledAgents().map((d) => d.id));
  const codex = enabled.has("codex") ? await userMcpServers().catch(() => [] as string[]) : [];
  return { claude: enabled.has("claude") ? Object.keys(claudeMachineMcp()) : [], codex };
}

/** 选工具时列出的 MCP：自己的，加上别人共享的（说明里带上是谁共享的） */
function mcpChoices(user: User) {
  return listUsableMcp(user.id).map((s: McpServer) => ({
    id: s.id,
    name: s.name,
    description: s.owner === user.id ? s.description : `${getUser(s.owner)?.name ?? "别人"}共享${s.description ? ` · ${s.description}` : ""}`,
    type: s.type,
    ...(s.owner === user.id ? {} : { shared: true }),
  }));
}

/** 处理了就返回 true */
export async function handleExpertsApi(req: IncomingMessage, res: ServerResponse, p: string, user: User): Promise<boolean> {
  const method = req.method ?? "GET";

  if (p === "/api/agents/defaults" && method === "GET") {
    sendJson(res, 200, {
      agents: Object.fromEntries(Object.entries(builtinAgentDefaults(user.id)).filter(([id]) => canUseExpert(user.id, id))),
      memoLibraries: memoSources(user.id).map(sourceSettings),
      skills: activeSkills(user.id).map((s) => ({ id: s.id, name: s.name, description: s.description })),
      mcp: mcpChoices(user),
      ...(await machineMcp(user).then((m) => m ? { machineMcp: m, machinePrefix: MACHINE_PREFIX } : {})),
    });
    return true;
  }
  if (p === "/api/agents/defaults" && method === "PUT") {
    const body = await readJsonBody<{ agents?: Record<string, { memoAccess?: unknown }> }>(req);
    if (body.agents && typeof body.agents === "object" && Object.keys(body.agents).some((id) => !canUseExpert(user.id, id))) throw new HttpError(403, "没有使用这个内置 Agent 的权限");
    try {
      const saves = Object.entries(body.agents ?? {}).map(([id, prefs]) => ({ id, apply: prepareMemoAccess(user.id, prefs?.memoAccess) }));
      const agents = setBuiltinAgentDefaults(user.id, body.agents);
      for (const { id, apply } of saves) apply(id);
      sendJson(res, 200, { agents: Object.fromEntries(Object.entries(agents).filter(([id]) => canUseExpert(user.id, id))) });
    } catch (err) {
      throw bad(err);
    }
    return true;
  }

  if (p === "/api/experts" && method === "GET") {
    const enabled = hub.enabledAgents().map((d) => d.id);
    sendJson(res, 200, {
      expertOrder: getExpertOrder(user.id),
      memoLibraries: memoSources(user.id).map(sourceSettings),
      experts: availableExperts(user.id).map((e) => expertView(e, user.id)),
      builtin: enabled.filter((id) => canUseExpert(user.id, id)).map((id) => ({ id, name: hub.label(id), engine: id })),
      // 能建自定义专家的引擎（WorkBuddy、pi 只有内置专家）
      engines: enabled.filter((id) => (EXPERT_ENGINES as readonly string[]).includes(id)),
      templates: EXPERT_TEMPLATES.map((t) => ({ id: t.id, label: t.label, expert: t.expert })),
      access: ACCESS_LEVELS.map((id) => ({ id, label: ACCESS_LABEL[id] })),
      skills: activeSkills(user.id).map((s) => ({ id: s.id, name: s.name, description: s.description })),
      mcp: mcpChoices(user),
      ...(await machineMcp(user).then((m) => (m ? { machineMcp: m, machinePrefix: MACHINE_PREFIX } : {}))),
      limits: EXPERT_LIMITS,
    });
    return true;
  }

  if (p === "/api/experts/brief" && method === "GET") {
    sendJson(res, 200, {
      expertOrder: getExpertOrder(user.id),
      experts: availableExperts(user.id).map(expertBrief),
      builtin: hub.enabledAgents().filter((d) => canUseExpert(user.id, d.id)).map((d) => d.id),
      user: { id: user.id, name: user.name, role: user.role },
      servers: shellInfo(config().servers, user),
    });
    return true;
  }

  if (p === "/api/experts/order" && method === "PUT") {
    const body = await readJsonBody<{ order?: unknown }>(req);
    try {
      sendJson(res, 200, { order: setExpertOrder(user.id, body.order) });
    } catch (err) {
      throw bad(err);
    }
    return true;
  }

  if (p === "/api/experts" && method === "POST") {
    const body = await readJsonBody<ExpertInput & { memoAccess?: unknown }>(req, 1024 * 1024);
    try {
      const apply = prepareMemoAccess(user.id, body.memoAccess);
      const expert = createExpert(user.id, body);
      try { apply(expert.id); }
      catch (err) { deleteExpert(user.id, expert.id); throw err; }
      sendJson(res, 200, expertView(expert, user.id));
    } catch (err) {
      throw bad(err);
    }
    return true;
  }

  // 头像：登录了就能看（管理员看别人的对话时也要显示）。地址带版本号，可以长期缓存
  const am = /^\/api\/experts\/(e_[a-f0-9]+)\/avatar$/.exec(p);
  if (am && method === "GET") {
    const expert = getExpert(am[1]!);
    const img = expert && avatarImage(expert);
    if (!img) throw new HttpError(404, "没有头像");
    res.writeHead(200, { "Content-Type": img.type, "Content-Length": img.data.length, "Cache-Control": "private, max-age=31536000, immutable" });
    res.end(img.data);
    return true;
  }

  const tm = /^\/api\/experts\/(e_[a-f0-9]+)\/tools$/.exec(p);
  if (tm && method === "PUT") {
    if (!canUseExpert(user.id, tm[1]!)) throw new HttpError(404, "这个专家不存在");
    const body = await readJsonBody(req);
    try {
      const apply = prepareMemoAccess(user.id, body.memoAccess);
      const tools = setExpertTools(user.id, tm[1]!, body);
      apply(tm[1]!);
      sendJson(res, 200, tools);
    } catch (err) {
      throw bad(err);
    }
    return true;
  }

  const em = /^\/api\/experts\/(e_[a-f0-9]+)$/.exec(p);
  if (em) {
    const expert = getExpert(em[1]!);
    if (!expert || !canUseExpert(user.id, expert.id)) throw new HttpError(404, "这个专家不存在");
    if (method === "GET") {
      sendJson(res, 200, expertView(expert, user.id));
      return true;
    }
    if (expert.owner !== user.id) throw new HttpError(403, "只有创建者能修改或删除共享专家；你的工具可单独配置");
    if (method === "PATCH") {
      const body = await readJsonBody<ExpertInput & { memoAccess?: unknown }>(req, 1024 * 1024);
      try {
        const apply = prepareMemoAccess(user.id, body.memoAccess);
        const updated = updateExpert(user.id, expert.id, body);
        apply(updated.id);
        sendJson(res, 200, expertView(updated, user.id));
      } catch (err) {
        throw bad(err);
      }
      return true;
    }
    if (method === "DELETE") {
      try {
        deleteExpert(user.id, expert.id);
      } catch (err) {
        throw bad(err);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    return false;
  }

  if (p === "/api/mcp" && method === "GET") {
    const experts = availableExperts(user.id);
    sendJson(res, 200, {
      servers: listUsableMcp(user.id).map((s) => ({ ...mcpView(s, user.id), usedBy: experts.filter((e) => expertTools(user.id, e).mcp.includes(s.id)).map((e) => e.name) })),
      limits: MCP_LIMITS,
      // 成员不能添加 stdio（会在服务器上执行命令）
      stdio: isAdmin(user),
    });
    return true;
  }

  if (p === "/api/mcp" && method === "POST") {
    const body = await readJsonBody<McpInput>(req, 256 * 1024);
    try {
      sendJson(res, 200, mcpView(createMcp(user.id, body)));
    } catch (err) {
      throw bad(err);
    }
    return true;
  }

  const mo = /^\/api\/mcp\/(m_[a-f0-9]+)\/oauth(?:\/(start|status|callback|cancel))?$/.exec(p);
  if (mo) {
    const server = getMcp(mo[1]!);
    if (!server || !canUseMcp(user.id, server)) throw new HttpError(404, "这个 MCP 不存在");
    const action = mo[2];
    if (action === "start" && method === "POST") {
      const body = await readJsonBody<{ redirectOrigin?: unknown }>(req);
      const { redirectUri, manualRecommended } = resolveMcpOAuthRedirect(req, body.redirectOrigin);
      try {
        const flow = await startMcpOAuthFlow({ userId: user.id, server, redirectUri, manualRecommended });
        sendJson(res, 200, { flow, oauth: getMcpOAuthView(server, user.id, server.owner === user.id) });
      } catch (err) {
        throw bad(err);
      }
      return true;
    }
    if (action === "status" && method === "GET") {
      const parsed = new URL(req.url ?? "/", "http://local");
      const flowId = parsed.searchParams.get("flowId") ?? undefined;
      sendJson(res, 200, {
        flow: getMcpOAuthFlow(user.id, server.id, flowId),
        oauth: getMcpOAuthView(server, user.id, server.owner === user.id),
      });
      return true;
    }
    if (action === "callback" && method === "POST") {
      const body = await readJsonBody<{ flowId?: unknown; input?: unknown }>(req);
      try {
        await completeMcpOAuthManual({
          userId: user.id,
          serverId: server.id,
          flowId: typeof body.flowId === "string" ? body.flowId : "",
          input: typeof body.input === "string" ? body.input : "",
        });
        sendJson(res, 200, { ok: true, oauth: getMcpOAuthView(server, user.id, server.owner === user.id) });
      } catch (err) {
        throw bad(err);
      }
      return true;
    }
    if (action === "cancel" && method === "POST") {
      const body = await readJsonBody<{ flowId?: unknown }>(req);
      cancelMcpOAuthFlow(user.id, server.id, typeof body.flowId === "string" ? body.flowId : undefined);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (!action && method === "DELETE") {
      disconnectMcpOAuth(user.id, server.id);
      sendJson(res, 200, { ok: true, oauth: getMcpOAuthView(server, user.id, server.owner === user.id) });
      return true;
    }
    return false;
  }

  const mv = /^\/api\/mcp\/(m_[a-f0-9]+)\/values$/.exec(p);
  if (mv && method === "PUT") {
    const server = getMcp(mv[1]!);
    if (!server || server.owner === user.id || !canUseMcp(user.id, server)) throw new HttpError(404, "这个 MCP 不存在");
    const body = await readJsonBody<{ values?: unknown }>(req);
    try {
      setMcpUserValues(user.id, server.id, body.values ?? {});
    } catch (err) {
      throw bad(err);
    }
    sendJson(res, 200, mcpView(server, user.id));
    return true;
  }

  const mm = /^\/api\/mcp\/(m_[a-f0-9]+)$/.exec(p);
  if (mm) {
    const server = getMcp(mm[1]!);
    if (!server || server.owner !== user.id) throw new HttpError(404, "这个 MCP 不存在");
    if (method === "PATCH") {
      const body = await readJsonBody<McpInput>(req, 256 * 1024);
      try {
        sendJson(res, 200, mcpView(updateMcp(user.id, server.id, body)));
      } catch (err) {
        throw bad(err);
      }
      return true;
    }
    if (method === "DELETE") {
      try {
        deleteMcp(user.id, server.id);
      } catch (err) {
        throw bad(err);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }
    return false;
  }
  return false;
}
