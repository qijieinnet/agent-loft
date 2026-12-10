import { after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http, { type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-mcp-hub-"));
process.env.AGENT_LOFT_HOME = home;
const { config, saveConfig } = await import("../src/core/config.js");
saveConfig({ ...structuredClone(config()), workspaceRoot: home });
const { hub } = await import("../src/core/hub.js");
const { createBot } = await import("../src/core/bots.js");
const { createUser } = await import("../src/core/users.js");
const { createExpert } = await import("../src/core/experts.js");
const { createMcp, updateMcp } = await import("../src/core/mcp.js");
const { setBuiltinAgentDefaults } = await import("../src/core/builtin-agents.js");
const { startTasksBridge, stopTasksBridge } = await import("../src/core/tasks-bridge.js");
const { closeMcpHub, mcpHubToolCall } = await import("../src/core/mcp-hub.js");
const { mcpHubSpawn } = await import("../src/core/tasks-mcp.js");
const { interactions } = await import("../src/core/interactions.js");
const { closeDatabaseForTest } = await import("../src/core/db.js");

const owner = createUser({ name: "owner", password: "test-password", role: "admin" }).id;
const other = createUser({ name: "other", password: "test-password", role: "admin" }).id;
const logPath = path.join(home, "upstream.jsonl");
const indexPath = path.join(home, "data", "mcp-tool-cache.json");
const fixture = path.join(home, "mock-stdio.mjs");
fs.writeFileSync(fixture, `
import fs from "node:fs";
import readline from "node:readline";
const log = (method) => fs.appendFileSync(process.env.LOG_FILE, JSON.stringify({
  label: process.env.LABEL, method, pid: process.pid,
}) + "\\n");
log("spawn");
const tool = (name, description) => ({
  name, description, inputSchema: { type: "object", properties: { message: { type: "string" } } },
});
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result;
  if (method === "initialize") result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "fixture", version: "1" },
  };
  if (method === "tools/list") {
    log("list");
    result = params.cursor ? { tools: [tool("other", "文本辅助")] } : {
      tools: [tool("echo_text", "回显文本"), tool("echo_summary", "摘要")], nextCursor: "page-2",
    };
  }
  if (method === "tools/call") {
    log(params.name);
    if (params.name === "disconnect") process.exit(0);
    if (params.name === "large") result = { content: [{ type: "text", text: "中".repeat(100000) }] };
    else result = {
      content: [
        { type: "text", text: params.arguments.message ?? "echo" },
        { type: "image", mimeType: "image/png", data: "AA==" },
        { type: "resource", resource: { uri: "test://fixture", text: "resource body" } },
      ],
      structuredContent: { ok: true },
    };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`);

function records(label: string, method: string): { pid: number }[] {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((item) => item.label === label && item.method === method);
}

function fixtureServer(userId: string, name: string, ask = false, label = name) {
  return createMcp(userId, {
    name, type: "stdio", command: process.execPath, args: [fixture], description: `测试 ${name}`, ask,
    env: [{ name: "LOG_FILE", value: logPath }, { name: "LABEL", value: label }],
  });
}

function conversation(userId: string, key: string, expert?: string) {
  hub.ensure({ key, channel: "web", channelId: "web", defaultAgent: "claude", owner: userId, expert });
  return key;
}

function textOf(result: CallToolResult): string {
  return result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
}

async function gateway(userId: string, key: string) {
  const spec = mcpHubSpawn(userId, key, "test");
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport(spec));
  return client;
}

after(async () => {
  await stopTasksBridge();
  await hub.shutdown();
  closeDatabaseForTest();
  fs.rmSync(home, { recursive: true, force: true });
});

test("stdio 网关懒启动、持久索引、跨会话复用、逐次审批、作用域与关停", { timeout: 30_000 }, async (t) => {
  const echo = fixtureServer(owner, "echo");
  const ask = fixtureServer(owner, "careful", true);
  const hidden = fixtureServer(owner, "hidden");
  const broken = createMcp(owner, { name: "broken", type: "stdio", command: path.join(home, "missing") });
  const secondEcho = fixtureServer(other, "echo");
  assert.throws(() => fixtureServer(owner, "agent_loft_mcp_hub"), /自己用的名字/);

  const expert = createExpert(owner, { name: "网关测试", engine: "claude", access: "web", mcp: [echo.id, ask.id, broken.id] });
  const key = conversation(owner, "web:mcp-hub", expert.id);
  const anotherKey = conversation(owner, "web:mcp-hub-peer");
  const otherKey = conversation(other, "web:mcp-hub-other");
  setBuiltinAgentDefaults(owner, { claude: { mcp: [echo.id] } });
  setBuiltinAgentDefaults(other, { claude: { mcp: [secondEcho.id] } });

  startTasksBridge();
  const client = await gateway(owner, key);
  const peer = await gateway(owner, anotherKey);
  t.after(async () => { await Promise.all([client.close(), peer.close()]); });
  const call = (name: string, args = {}, session = client) => session.callTool({ name, arguments: args }) as Promise<CallToolResult>;
  const invoke = (server: string, tool: string, args = {}) => call("call_mcp_tool", { server, tool, arguments: args });
  const staticTools = (await client.listTools()).tools;
  assert.deepEqual(staticTools.map(({ name }) => name), ["list_mcp_servers", "search_mcp_tools", "call_mcp_tool"]);
  assert.equal(fs.existsSync(logPath), false, "打开本地网关只返回固定元工具");

  const listed = JSON.parse(textOf(await call("list_mcp_servers")));
  assert.deepEqual(listed.servers.map(({ server, ask, cached }: { server: string; ask: boolean; cached: boolean }) => [server, ask, cached]), [
    ["broken", false, false], ["careful", true, false], ["echo", false, false],
  ]);
  assert.equal(listed.servers[2].description, "测试 echo");
  assert.equal(fs.existsSync(logPath), false, "列服务也不能启动外接进程");

  const search = () => call("search_mcp_tools", { server: "echo", query: "echo-text" });
  const [first, concurrent] = await Promise.all([search(), search()]);
  const match = JSON.parse(textOf(first)).tools[0];
  assert.equal(match.tool, "echo_text");
  assert.equal(match.inputSchema.properties.message.type, "string");
  assert.deepEqual(concurrent, first);
  assert.equal(records("echo", "spawn").length, 1);
  assert.equal(records("echo", "list").length, 2, "并发搜索共享一次分页查询");
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(indexPath, "utf8"))).length, 1);
  assert.deepEqual(await search(), first);
  assert.equal(records("echo", "list").length, 2);
  assert.equal((await call("search_mcp_tools", { server: "echo", refresh: true })).isError, undefined);
  assert.equal(records("echo", "list").length, 4);
  assert.equal(records("echo", "spawn").length, 1);
  assert.deepEqual((await client.listTools()).tools, staticTools, "发现工具后元工具定义完全一致");

  const called = await call("call_mcp_tool", { server: "echo", tool: "echo_text", arguments: { message: "来自同账号另一会话" } }, peer);
  for (const fragment of ["来自同账号另一会话", "[图片", "resource body", '"ok": true']) assert.ok(textOf(called).includes(fragment));
  assert.equal(records("echo", "echo_text")[0]!.pid, records("echo", "spawn")[0]!.pid);
  const large = textOf(await invoke("echo", "large"));
  assert.ok(Buffer.byteLength(large) <= 200 * 1024);
  assert.match(large, /已截断/);
  assert.ok(!large.includes("\ufffd"));

  for (const decision of ["deny", "cancelled", "allow-once"] as const) {
    const created = once(interactions, "created");
    const waiting = invoke("careful", "echo_text");
    const [card] = await created;
    assert.equal(card.convKey, key);
    assert.equal(card.spec.allowToolSession, false);
    assert.equal(card.spec.allowSession, undefined);
    assert.equal(card.spec.alwaysLabel, undefined);
    assert.equal(records("careful", "spawn").length, 0);
    assert.equal(interactions.decide(card.id, "allow-tool-session", "test"), undefined);
    if (decision === "cancelled") interactions.cancelAll(key, "test");
    else interactions.decide(card.id, decision, "test");
    const reply = await waiting;
    assert.equal(!!reply.isError, decision !== "allow-once");
    assert.equal(records("careful", "echo_text").length, decision === "allow-once" ? 1 : 0);
  }

  assert.equal((await invoke("hidden", "echo_text")).isError, true);
  assert.equal((await invoke("constructor", "echo_text")).isError, true);
  assert.equal(records("hidden", "spawn").length, 0);
  const bot = createBot(owner, { name: "MCP Bot", engine: "claude", tools: { skills: [], mcp: [hidden.id] } }, ["claude"]);
  const botScope = JSON.parse((await mcpHubToolCall(owner, bot.mainConvKey, "list_mcp_servers", {})).text);
  assert.deepEqual(botScope.servers.map((s: { server: string }) => s.server), ["hidden"]);
  assert.equal((await mcpHubToolCall(other, key, "list_mcp_servers", {})).isError, true);

  const partial = JSON.parse(textOf(await call("search_mcp_tools", { query: "文本" })));
  assert.deepEqual(partial.tools.map(({ server, tool, ask }: { server: string; tool: string; ask: boolean }) => [server, tool, ask]), [
    ["careful", "echo_text", true], ["careful", "other", true], ["echo", "echo_text", false], ["echo", "other", false],
  ]);
  assert.match(partial.warnings[0], /^broken/);
  assert.equal((await mcpHubToolCall(other, otherKey, "search_mcp_tools", { server: "echo" })).isError, undefined);
  assert.equal(records("echo", "spawn").length, 2, "相同配置也不能跨用户复用进程");

  const created = once(interactions, "created");
  const waiting = invoke("careful", "echo_text");
  const [card] = await created;
  updateMcp(owner, ask.id, { env: [{ name: "LOG_FILE", value: logPath }, { name: "LABEL", value: "changed" }] });
  interactions.decide(card.id, "allow-once", "test");
  assert.match(textOf(await waiting), /已变更/);
  assert.equal(records("changed", "spawn").length, 0, "旧卡片不能批准新配置");
  const cache = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.deepEqual(Object.values(cache).map((entry: any) => entry.userId), [other]);
  const otherPid = records("echo", "spawn")[1]!.pid;
  assert.doesNotThrow(() => process.kill(otherPid, 0));
  const firstPid = records("echo", "spawn")[0]!.pid;
  await closeMcpHub();
  for (const pid of [firstPid, otherPid, records("careful", "spawn")[0]!.pid]) {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  await mcpHubToolCall(other, otherKey, "search_mcp_tools", { server: "echo" });
  assert.equal(records("echo", "spawn").length, 2, "重载磁盘索引可零进程检索");

  assert.match(textOf(await invoke("echo", "disconnect")), /网关未重试/);
  assert.equal(records("echo", "disconnect").length, 1, "断线不重放写操作");
  const next = await invoke("echo", "echo_text");
  assert.equal(next.isError, undefined);
  assert.equal(records("echo", "spawn").length, 4, "下一次调用重新连接");
});

test("远程 MCP 支持 Streamable HTTP、显式 SSE 和 HTTP 自动降级", { timeout: 15_000 }, async (t) => {
  let sse: ServerResponse | undefined;
  let legacyProbe = 0;
  let streams = 0;
  let terminated = 0;
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer fixture") {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/legacy") {
      if (req.method !== "GET") {
        legacyProbe++;
        res.writeHead(405).end();
      } else {
        streams++;
        sse = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages\n\n");
      }
      return;
    }
    if (req.url === "/mcp" && req.method === "DELETE") {
      if (req.headers["mcp-session-id"] === "fixture-session") terminated++;
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const part of req) body += part;
    const { id, method, params } = JSON.parse(body);
    const result = method === "initialize" ? {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    } : method === "tools/list" ? {
      tools: [{ name: "check", inputSchema: { type: "object" } }],
    } : { content: [{ type: "text", text: req.url === "/messages" ? "SSE OK" : "HTTP OK" }] };
    const message = JSON.stringify({ jsonrpc: "2.0", id, result });
    if (req.url === "/messages") {
      if (id !== undefined) sse?.write(`event: message\ndata: ${message}\n\n`);
      res.writeHead(202).end();
    } else if (id === undefined) {
      res.writeHead(202).end();
    } else {
      if (method === "initialize") res.setHeader("mcp-session-id", "fixture-session");
      res.writeHead(200, { "Content-Type": "application/json" }).end(message);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await closeMcpHub();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = [{ name: "Authorization", value: "Bearer fixture", secret: true }];
  const key = conversation(owner, "web:mcp-hub-http");

  for (const [type, endpoint, expected] of [["http", "/mcp", "HTTP OK"], ["http", "/legacy", "SSE OK"], ["sse", "/legacy", "SSE OK"]] as const) {
    const remote = createMcp(owner, { name: `${endpoint.slice(1)}-${type}`, type, url: base + endpoint, headers });
    setBuiltinAgentDefaults(owner, { claude: { mcp: [remote.id] } });
    const search = await mcpHubToolCall(owner, key, "search_mcp_tools", { server: remote.name });
    assert.equal(JSON.parse(search.text).tools[0]?.tool, "check", search.text);
    assert.deepEqual(await mcpHubToolCall(owner, key, "call_mcp_tool", { server: remote.name, tool: "check" }), { text: expected });
  }
  await closeMcpHub();
  assert.equal(streams, 2);
  assert.equal(legacyProbe, 1, "只有自动降级需要探测 Streamable HTTP");
  assert.equal(terminated, 1, "回收连接时关闭服务端会话");
});
