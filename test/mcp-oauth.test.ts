import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-mcp-oauth-"));
process.env.AGENT_LOFT_HOME = home;
const { config, saveConfig } = await import("../src/core/config.js");
saveConfig({ ...structuredClone(config()), workspaceRoot: home });
const { hub } = await import("../src/core/hub.js");
const { createUser } = await import("../src/core/users.js");
const { createExpert } = await import("../src/core/experts.js");
const { createMcp, deleteMcp, getMcp, mcpView, updateMcp } = await import("../src/core/mcp.js");
const {
  completeMcpOAuthByState,
  completeMcpOAuthManual,
  disconnectMcpOAuth,
  ensureFreshMcpOAuthTokens,
  getMcpOAuthFlow,
  resetMcpOAuthState,
  startMcpOAuthFlow,
} = await import("../src/core/mcp-oauth.js");
const { closeMcpHub, mcpHubToolCall } = await import("../src/core/mcp-hub.js");
const { closeDatabaseForTest } = await import("../src/core/db.js");

const admin = createUser({ name: "admin", password: "test-password", role: "admin" }).id;
const member = createUser({ name: "member", password: "test-password", role: "member" }).id;

function sha256Base64Url(v: string): string {
  return crypto.createHash("sha256").update(v).digest("base64url");
}

function readReqBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** 模拟 Notion 官方远程 MCP 的 OAuth 2.1 + RFC 9728 + RFC 8414 + RFC 7591 DCR + PKCE + Streamable HTTP */
async function startMockOAuthMcpServer() {
  const registeredClients = new Map<string, { client_id: string; client_secret?: string; redirect_uris: string[] }>();
  const authCodes = new Map<string, { clientId: string; redirectUri: string; codeChallenge: string; subject: string }>();
  const accessTokens = new Map<string, { subject: string; expiresAt: number }>();
  const refreshTokens = new Map<string, { subject: string; clientId: string }>();
  let dcrCount = 0;
  let refreshCount = 0;
  let tokenSeq = 0;
  let nextExpiresIn = 3600;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const origin = url.origin;

    if (url.pathname === "/.well-known/oauth-protected-resource" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["notion:read", "notion:write"],
        }),
      );
      return;
    }

    if (url.pathname === "/.well-known/oauth-authorization-server" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        }),
      );
      return;
    }

    if (url.pathname === "/register" && req.method === "POST") {
      dcrCount++;
      const body = JSON.parse(await readReqBody(req)) as { redirect_uris?: string[] };
      const client_id = `dcr_client_${dcrCount}`;
      const rec = { client_id, redirect_uris: body.redirect_uris ?? [] };
      registeredClients.set(client_id, rec);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...rec, token_endpoint_auth_method: "none" }));
      return;
    }

    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(await readReqBody(req));
      const grantType = form.get("grant_type");
      let clientId = form.get("client_id") ?? "";
      let clientSecret = form.get("client_secret") ?? "";
      const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? "");
      if (basic) {
        const decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
        const at = decoded.indexOf(":");
        if (at >= 0) {
          clientId = decoded.slice(0, at);
          clientSecret = decoded.slice(at + 1);
        }
      }

      if (grantType === "authorization_code") {
        const code = form.get("code") ?? "";
        const verifier = form.get("code_verifier") ?? "";
        const redirectUri = form.get("redirect_uri") ?? "";
        const rec = authCodes.get(code);
        if (!rec || rec.clientId !== clientId || rec.redirectUri !== redirectUri || sha256Base64Url(verifier) !== rec.codeChallenge) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: "bad code or pkce" }));
          return;
        }
        const registered = registeredClients.get(clientId);
        if (registered?.client_secret && registered.client_secret !== clientSecret) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        authCodes.delete(code);
        tokenSeq++;
        const access_token = `at_${rec.subject}_${tokenSeq}`;
        const refresh_token = `rt_${rec.subject}_${tokenSeq}`;
        accessTokens.set(access_token, { subject: rec.subject, expiresAt: Date.now() + nextExpiresIn * 1000 });
        refreshTokens.set(refresh_token, { subject: rec.subject, clientId });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token, token_type: "Bearer", expires_in: nextExpiresIn, refresh_token }));
        return;
      }

      if (grantType === "refresh_token") {
        refreshCount++;
        const rt = form.get("refresh_token") ?? "";
        const rec = refreshTokens.get(rt);
        if (!rec || rec.clientId !== clientId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", error_description: "refresh token rotated or invalid" }));
          return;
        }
        // 模拟严格刷新令牌轮换：用一次即作废，并发重复刷新会失败
        refreshTokens.delete(rt);
        tokenSeq++;
        const access_token = `at_${rec.subject}_${tokenSeq}`;
        const refresh_token = `rt_${rec.subject}_${tokenSeq}`;
        accessTokens.set(access_token, { subject: rec.subject, expiresAt: Date.now() + 3600 * 1000 });
        refreshTokens.set(refresh_token, { subject: rec.subject, clientId });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token, token_type: "Bearer", expires_in: 3600, refresh_token }));
        return;
      }

      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unsupported_grant_type" }));
      return;
    }

    if (url.pathname === "/mcp") {
      const authHeader = req.headers.authorization ?? "";
      const token = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1];
      const grant = token ? accessTokens.get(token) : undefined;
      if (!grant || Date.now() >= grant.expiresAt) {
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="notion:read"`,
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }

      const rpc = JSON.parse(await readReqBody(req)) as { id?: number | string; method: string; params?: Record<string, unknown> };
      if (rpc.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      let result: unknown = {};
      if (rpc.method === "initialize") {
        result = {
          protocolVersion: (rpc.params?.protocolVersion as string) ?? "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-notion-mcp", version: "1.0.0" },
        };
      } else if (rpc.method === "tools/list") {
        result = {
          tools: [
            {
              name: "notion_search",
              description: "Search Notion pages",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            },
          ],
        };
      } else if (rpc.method === "tools/call") {
        const query = ((rpc.params?.arguments as { query?: string } | undefined)?.query ?? "");
        result = {
          content: [{ type: "text", text: `notion(${grant.subject}):${query}` }],
        };
      }
      res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": `sess_${grant.subject}` });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    addStaticClient(client_id: string, client_secret: string, redirect_uris: string[]) {
      registeredClients.set(client_id, { client_id, client_secret, redirect_uris });
    },
    /** 模拟用户在浏览器点击同意授权，签发 authorization code */
    approveAuthorization(authUrl: string, subject: string): { code: string; state: string; callbackUrl: string } {
      const parsed = new URL(authUrl);
      const clientId = parsed.searchParams.get("client_id") ?? "";
      const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
      const codeChallenge = parsed.searchParams.get("code_challenge") ?? "";
      const state = parsed.searchParams.get("state") ?? "";
      assert.ok(clientId && redirectUri && codeChallenge && state, "authorizationUrl 缺少必要 OAuth/PKCE 参数");
      assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
      const code = `code_${crypto.randomBytes(6).toString("hex")}`;
      authCodes.set(code, { clientId, redirectUri, codeChallenge, subject });
      const cb = new URL(redirectUri);
      cb.searchParams.set("code", code);
      cb.searchParams.set("state", state);
      return { code, state, callbackUrl: cb.toString() };
    },
    expireAllAccessTokens() {
      for (const [k, v] of accessTokens) accessTokens.set(k, { ...v, expiresAt: Date.now() - 1000 });
    },
    setNextExpiresIn(sec: number) {
      nextExpiresIn = sec;
    },
    stats: () => ({ dcrCount, refreshCount }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeConv(userId: string, key: string, expertId: string) {
  hub.ensure({ key, channel: "web", channelId: "web", defaultAgent: "claude", owner: userId, expert: expertId });
  return key;
}

after(async () => {
  await closeMcpHub();
  resetMcpOAuthState();
  await hub.shutdown();
  closeDatabaseForTest();
  fs.rmSync(home, { recursive: true, force: true });
});

test("Notion 式 OAuth 2.1 全流程：自动发现、DCR、PKCE、工具调用、令牌自动刷新与多用户隔离", { timeout: 30_000 }, async (t) => {
  const mock = await startMockOAuthMcpServer();
  t.after(() => mock.close());

  // stdio 不允许开启 OAuth
  assert.throws(
    () => createMcp(admin, { name: "bad-stdio", type: "stdio", command: "echo", oauth: { enabled: true } }),
    /不支持 OAuth/,
  );

  // 创建共享的 OAuth HTTP MCP（类似 Notion 官方 MCP），故意附带一个静态 Authorization 头验证不会被它覆盖
  const notion = createMcp(admin, {
    name: "notion",
    type: "http",
    url: mock.mcpUrl,
    description: "Notion 官方 MCP",
    headers: [{ name: "Authorization", value: "Bearer stale-static", secret: true }],
    oauth: { enabled: true },
    shared: true,
  });

  const adminExpert = createExpert(admin, { name: "Admin Notion", engine: "claude", access: "web", mcp: [notion.id] });
  const memberExpert = createExpert(member, { name: "Member Notion", engine: "claude", access: "web", mcp: [notion.id] });
  const adminConv = makeConv(admin, "web:oauth-admin", adminExpert.id);
  const memberConv = makeConv(member, "web:oauth-member", memberExpert.id);

  // 1. 未登录时：视图为 disconnected，MCP Hub 给出清晰提示
  assert.equal(mcpView(notion, admin).oauth?.status, "disconnected");
  const listBefore = JSON.parse((await mcpHubToolCall(admin, adminConv, "list_mcp_servers", {})).text) as { servers: { server: string; oauth?: string }[] };
  assert.equal(listBefore.servers[0]?.oauth, "disconnected");
  const searchBefore = JSON.parse((await mcpHubToolCall(admin, adminConv, "search_mcp_tools", { query: "notion" })).text) as { warnings?: string[] };
  assert.match(searchBefore.warnings?.[0] ?? "", /尚未完成 OAuth 登录授权/);

  // 2. 管理员发起 OAuth 登录（自动探测 401 -> RFC 9728 -> RFC 8414 -> DCR -> PKCE）
  const redirectUri = "http://127.0.0.1:3800/api/mcp/oauth/callback";
  const flow1 = await startMcpOAuthFlow({ userId: admin, server: notion, redirectUri, manualRecommended: false });
  assert.equal(flow1.status, "pending");
  assert.ok(flow1.authorizationUrl?.startsWith(`${mock.baseUrl}/authorize?`));
  assert.equal(mock.stats().dcrCount, 1);

  const approval1 = mock.approveAuthorization(flow1.authorizationUrl!, "workspace_admin");
  const cb1 = await completeMcpOAuthByState({ state: approval1.state, code: approval1.code });
  assert.equal(cb1.ok, true);
  assert.equal(getMcpOAuthFlow(admin, notion.id, flow1.flowId)?.status, "done");

  // 重复回放同一 state 必须失败
  const replay = await completeMcpOAuthByState({ state: approval1.state, code: approval1.code });
  assert.equal(replay.ok, false);

  // 视图已授权且绝不泄漏敏感令牌
  const viewAdmin = mcpView(notion, admin);
  assert.equal(viewAdmin.oauth?.status, "authorized");
  assert.equal(viewAdmin.oauth?.hasRefreshToken, true);
  assert.doesNotMatch(JSON.stringify(viewAdmin), /at_workspace_admin|rt_workspace_admin/);
  // 成员仍未授权（令牌严格按用户隔离）
  assert.equal(mcpView(notion, member).oauth?.status, "disconnected");

  // 3. 管理员通过 MCP Hub 搜索并调用 Notion 工具
  const searched = JSON.parse((await mcpHubToolCall(admin, adminConv, "search_mcp_tools", { query: "notion" })).text) as {
    tools: { server: string; tool: string }[];
  };
  assert.equal(searched.tools.length, 1);
  assert.equal(searched.tools[0]?.tool, "notion_search");

  const called = await mcpHubToolCall(admin, adminConv, "call_mcp_tool", {
    server: "notion",
    tool: "notion_search",
    arguments: { query: "roadmap" },
  });
  assert.equal(called.isError, undefined);
  assert.equal(called.text, "notion(workspace_admin):roadmap");

  // 4. 服务端令 access_token 过期后，并发刷新只应触发一次 refresh_token 交换（防轮换竞态），调用无缝成功
  mock.expireAllAccessTokens();
  const [r1, r2] = await Promise.all([
    ensureFreshMcpOAuthTokens(admin, notion, { force: true }),
    ensureFreshMcpOAuthTokens(admin, notion, { force: true }),
  ]);
  assert.ok(r1?.access_token && r1.access_token === r2?.access_token);
  assert.equal(mock.stats().refreshCount, 1);

  const calledAfterRefresh = await mcpHubToolCall(admin, adminConv, "call_mcp_tool", {
    server: "notion",
    tool: "notion_search",
    arguments: { query: "after-refresh" },
  });
  assert.equal(calledAfterRefresh.text, "notion(workspace_admin):after-refresh");

  // 5. 成员通过手动粘贴回调地址完成自己的 OAuth 登录
  const flowMember = await startMcpOAuthFlow({ userId: member, server: notion, redirectUri, manualRecommended: true });
  const approvalMember = mock.approveAuthorization(flowMember.authorizationUrl!, "workspace_member");
  // state 不匹配时拒绝
  await assert.rejects(
    () => completeMcpOAuthManual({ userId: member, serverId: notion.id, flowId: flowMember.flowId, input: `${redirectUri}?code=abc&state=wrong` }),
    /state 与当前授权会话不匹配/,
  );
  await completeMcpOAuthManual({ userId: member, serverId: notion.id, flowId: flowMember.flowId, input: approvalMember.callbackUrl });
  assert.equal(mcpView(notion, member).oauth?.status, "authorized");

  // 成员取消共享前应能搜索到工具；取消共享后成员令牌被清空，管理员令牌不受影响
  const memberSearch = JSON.parse((await mcpHubToolCall(member, memberConv, "search_mcp_tools", { query: "notion" })).text) as { tools: unknown[] };
  assert.equal(memberSearch.tools.length, 1);

  updateMcp(admin, notion.id, { shared: false });
  assert.equal(mcpView(getMcp(notion.id)!, member).oauth?.status, "disconnected");
  assert.equal(mcpView(getMcp(notion.id)!, admin).oauth?.status, "authorized");

  // 6. 断开授权后清除令牌
  disconnectMcpOAuth(admin, notion.id);
  assert.equal(mcpView(getMcp(notion.id)!, admin).oauth?.status, "disconnected");

  deleteMcp(admin, notion.id);
});

test("预注册静态 OAuth 客户端（Client ID + Client Secret）跳过 DCR 且不回显 Secret", { timeout: 30_000 }, async (t) => {
  const mock = await startMockOAuthMcpServer();
  t.after(() => mock.close());

  const redirectUri = "http://127.0.0.1:3800/api/mcp/oauth/callback";
  mock.addStaticClient("static_app_id", "super_secret_xyz", [redirectUri]);

  const srv = createMcp(admin, {
    name: "static-oauth",
    type: "http",
    url: mock.mcpUrl,
    oauth: { enabled: true, clientId: "static_app_id", clientSecret: "super_secret_xyz", scope: "notion:read" },
  });

  const view = mcpView(srv, admin);
  assert.equal(view.oauth?.clientId, "static_app_id");
  assert.equal(view.oauth?.hasClientSecret, true);
  assert.doesNotMatch(JSON.stringify(view), /super_secret_xyz/);

  // 留空 clientSecret 更新其它字段时保留旧 Secret
  updateMcp(admin, srv.id, { description: "updated", oauth: { enabled: true, clientId: "static_app_id", clientSecret: "" } });
  assert.equal(getMcp(srv.id)?.oauth?.clientSecret, "super_secret_xyz");

  const flow = await startMcpOAuthFlow({ userId: admin, server: getMcp(srv.id)!, redirectUri, manualRecommended: false });
  assert.equal(mock.stats().dcrCount, 0);
  const approval = mock.approveAuthorization(flow.authorizationUrl!, "static_user");
  const cb = await completeMcpOAuthByState({ state: approval.state, code: approval.code });
  assert.equal(cb.ok, true);
  assert.equal(mcpView(getMcp(srv.id)!, admin).oauth?.status, "authorized");

  // 更换 URL 自动作废旧授权
  updateMcp(admin, srv.id, { url: `${mock.mcpUrl}?v=2` });
  assert.equal(mcpView(getMcp(srv.id)!, admin).oauth?.status, "disconnected");

  deleteMcp(admin, srv.id);
});

test("Web HTTP API：OAuth 启动、免 Cookie 回调页、状态轮询与局域网 HTTP 手动回退", { timeout: 30_000 }, async (t) => {
  const mock = await startMockOAuthMcpServer();
  t.after(() => mock.close());

  const { createSession } = await import("../src/channels/web/auth.js");
  const { COOKIE, handleApi } = await import("../src/channels/web/api.js");
  const sessionToken = createSession(admin, "127.0.0.1", "test-agent");

  const webServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    handleApi(req, res, url).catch((err) => {
      const status = typeof err?.status === "number" ? err.status : 500;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    });
  });
  webServer.listen(0, "127.0.0.1");
  await once(webServer, "listening");
  t.after(() => new Promise<void>((r) => webServer.close(() => r())));
  const webPort = (webServer.address() as { port: number }).port;
  const webOrigin = `http://127.0.0.1:${webPort}`;

  const authHeaders = {
    Cookie: `${COOKIE}=${sessionToken}`,
    Origin: webOrigin,
    "Content-Type": "application/json",
  };

  // 1. 创建 OAuth MCP
  const createRes = await fetch(`${webOrigin}/api/mcp`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      name: "notion-web",
      type: "http",
      url: mock.mcpUrl,
      oauth: { enabled: true },
    }),
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as { id: string; oauth?: { enabled: boolean; status: string } };
  assert.equal(created.oauth?.enabled, true);
  assert.equal(created.oauth?.status, "disconnected");

  // 2. 启动 OAuth 流程（回环地址应支持自动回调 manualRecommended=false）
  const startRes = await fetch(`${webOrigin}/api/mcp/${created.id}/oauth/start`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ redirectOrigin: webOrigin }),
  });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as {
    flow: { flowId: string; authorizationUrl: string; redirectUri: string; manualRecommended: boolean };
  };
  assert.equal(started.flow.manualRecommended, false);
  assert.equal(started.flow.redirectUri, `${webOrigin}/api/mcp/oauth/callback`);

  // 3. 模拟浏览器从 Notion 回调到 /api/mcp/oauth/callback（不带 Cookie，兼容桌面端外部浏览器）
  const approval = mock.approveAuthorization(started.flow.authorizationUrl, "web_user");
  const cbRes = await fetch(approval.callbackUrl, { method: "GET" });
  assert.equal(cbRes.status, 200);
  assert.match(cbRes.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(cbRes.headers.get("referrer-policy"), "no-referrer");
  const cbHtml = await cbRes.text();
  assert.match(cbHtml, /已完成「notion-web」授权/);

  // 4. 轮询状态变为 done + authorized
  const statusRes = await fetch(`${webOrigin}/api/mcp/${created.id}/oauth/status?flowId=${encodeURIComponent(started.flow.flowId)}`, {
    headers: { Cookie: `${COOKIE}=${sessionToken}` },
  });
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as { flow: { status: string }; oauth: { status: string } };
  assert.equal(statusJson.flow.status, "done");
  assert.equal(statusJson.oauth.status, "authorized");

  // 5. 断开授权
  const delOAuthRes = await fetch(`${webOrigin}/api/mcp/${created.id}/oauth`, {
    method: "DELETE",
    headers: authHeaders,
  });
  assert.equal(delOAuthRes.status, 200);
  const delOAuthJson = (await delOAuthRes.json()) as { oauth: { status: string } };
  assert.equal(delOAuthJson.oauth.status, "disconnected");

  deleteMcp(admin, created.id);
});
