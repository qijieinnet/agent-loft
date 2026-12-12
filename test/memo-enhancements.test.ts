import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { AddressInfo } from "node:net";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-memo-enh-"));
process.env.AGENT_LOFT_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const { handleApi } = await import("../src/channels/web/api.js");
const { HttpError, sendJson } = await import("../src/channels/web/http.js");
const { createUser } = await import("../src/core/users.js");
const { createExpert } = await import("../src/core/experts.js");
const { createSession } = await import("../src/channels/web/auth.js");
const { ensureConversation } = await import("../src/core/store.js");
const { memoToolCall } = await import("../src/core/memos-bridge.js");
const { memoIndexStatus, refreshMemoIndex } = await import("../src/core/memo-index.js");
const { localMemoDir, memoSources } = await import("../src/core/memo-sources.js");
const links = await import("../src/core/instance-links.js");
const memoSync = await import("../src/core/memo-sync.js");

async function listen(server: http.Server) {
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZBoAAAAASUVORK5CYII=", "base64");

test("本地笔记库、配置编辑、独立索引、目录/回收站管理、标签/待办/反向链接、双链自动更新、导入导出与扩展 MCP 工具", async (t) => {
  const server = http.createServer((req, res) => {
    handleApi(req, res, new URL(req.url!, "http://local")).catch(e =>
      sendJson(res, e instanceof HttpError ? e.status : 500, { error: e.message }),
    );
  });
  const base = await listen(server);
  t.after(() => server.close());

  const member = createUser({ name: "普通成员", password: "password-1", role: "member" });
  const cookie = "aim_session=" + createSession(member.id, "127.0.0.1", "test");
  const req = (op: string, method = "GET", body?: unknown) =>
    fetch(base + "/api/memos/" + op, {
      method,
      headers: { Cookie: cookie },
      body: body instanceof Buffer ? body : body !== undefined ? JSON.stringify(body) : undefined,
    });

  // 1) Non-admin member creates a built-in local vault with AI access = off
  const createdRes = await req("sources", "POST", { name: "个人工作台", kind: "local", access: "off" });
  assert.equal(createdRes.status, 201);
  const vault = (await createdRes.json()) as { id: string; kind: string; name: string; syncKey: string };
  assert.equal(vault.kind, "local");
  assert.ok(vault.syncKey);

  // 2) Edit source name without losing id or settings
  const cfgRes = await req("config?source=" + vault.id);
  assert.equal(cfgRes.status, 200);
  const cfg = (await cfgRes.json()) as { kind: string; indexEnabled: boolean };
  assert.equal(cfg.kind, "local");
  assert.equal(cfg.indexEnabled, true);

  const patchRes = await req("sources?source=" + vault.id, "PATCH", { name: "工作知识库", indexEnabled: true });
  assert.equal(patchRes.status, 200);
  assert.equal(((await patchRes.json()) as { name: string }).name, "工作知识库");

  // 3) Create notes with tags, frontmatter, tasks, and wikilinks (even with AI access = off!)
  const route = (action: string, file = "") => action + "?" + new URLSearchParams({ source: vault.id, path: file });
  const noteA = "---\ntags: [架构, 项目A]\n---\n# 软路由排障\n\n参考 [[指南]] 和 [配置](docs/指南.md)。\n\n- [ ] 检查软路由防 DNS 污染配置\n- [x] 已完成基础安装\n\n#网络/排障\n";
  const noteB = "# 指南\n\n详细的安装与配置步骤。\n第二行内容\n第三行内容\n";
  assert.equal((await req(route("folder", "docs"), "POST")).status, 201);
  assert.equal((await req(route("file", "排障.md"), "PUT", { text: noteA, version: null })).status, 200);
  assert.equal((await req(route("file", "docs/指南.md"), "PUT", { text: noteB, version: null })).status, 200);

  // 4) Independent Web full-text search (works with AI access = off!) + Chinese bigram snippet
  await refreshMemoIndex(member.id, memoSources(member.id).find(s => s.id === vault.id)!);
  const searchRes = await (await req("search?source=" + vault.id + "&q=" + encodeURIComponent("软路由防污染"))).json() as {
    ready: boolean; hits: { path: string; snippet: string }[];
  };
  assert.equal(searchRes.ready, true);
  assert.equal(searchRes.hits.length, 1);
  assert.equal(searchRes.hits[0]!.path, "排障.md");
  assert.ok(searchRes.hits[0]!.snippet.includes("软路由"));

  // 5) Tags, global tasks, backlinks, quick-list
  const meta = await (await req("meta?source=" + vault.id)).json() as { ready: boolean; tags: { tag: string; count: number }[]; openTasksCount: number };
  assert.equal(meta.ready, true);
  assert.ok(meta.tags.some(t => t.tag === "架构"));
  assert.ok(meta.tags.some(t => t.tag === "网络/排障"));
  assert.equal(meta.openTasksCount, 1);

  const byTag = await (await req("tag?source=" + vault.id + "&tag=" + encodeURIComponent("网络/排障"))).json() as { hits: { path: string }[] };
  assert.deepEqual(byTag.hits.map(h => h.path), ["排障.md"]);

  const tasks = await (await req("tasks?source=" + vault.id + "&done=0")).json() as { items: { path: string; text: string; done: boolean }[] };
  assert.equal(tasks.items.length, 1);
  assert.match(tasks.items[0]!.text, /软路由/);

  const backlinks = await (await req(route("backlinks", "docs/指南.md"))).json() as { ready: boolean; hits: { path: string }[] };
  assert.equal(backlinks.ready, true);
  assert.deepEqual(backlinks.hits.map(h => h.path), ["排障.md"]);

  const quick = await (await req("quick-list?q=" + encodeURIComponent("指南"))).json() as { items: { path: string }[] };
  assert.ok(quick.items.some(i => i.path === "docs/指南.md"));

  // 6) Rename note with updateLinks: true automatically rewrites [[指南]] & [配置](docs/指南.md)
  const moveRes = await req(route("organize", "docs/指南.md"), "POST", { op: "move", to: "docs/新指南.md", updateLinks: true });
  assert.equal(moveRes.status, 200);
  const moveData = (await moveRes.json()) as { path: string; updatedLinks: number };
  assert.equal(moveData.updatedLinks, 1);
  const updatedNoteA = (await (await req(route("file", "排障.md"))).json()) as { text: string };
  assert.match(updatedNoteA.text, /\[\[新指南\]\]/);
  assert.match(updatedNoteA.text, /docs\/%E6%96%B0%E6%8C%87%E5%8D%97\.md/);

  // 7) Version history records actor name
  const hist = (await (await req(route("history", "排障.md"))).json()) as { id: number; actor: string | null }[];
  assert.equal(hist.length, 1);
  assert.equal(hist[0]!.actor, "普通成员");

  // 8) Folder rename/move & delete
  assert.equal((await req(route("organize", "docs"), "POST", { op: "move-folder", to: "guides" })).status, 200);
  assert.equal((await req(route("file", "guides/新指南.md"))).status, 200);
  assert.equal((await req(route("folder", "temp-dir"), "POST")).status, 201);
  assert.equal((await req(route("file", "temp-dir/a.md"), "PUT", { text: "temp", version: null })).status, 200);
  assert.equal((await req(route("organize", "temp-dir"), "POST", { op: "delete-folder" })).status, 200);
  assert.equal((await req(route("file", "temp-dir/a.md"))).status, 404);

  // 9) Trash purge & empty-trash
  const trashRes = await (await req(route("organize", "排障.md"), "POST", { op: "trash" })).json() as { path: string };
  assert.equal((await req(route("organize", trashRes.path), "POST", { op: "purge" })).status, 200);
  assert.equal((await req(route("organize", ""), "POST", { op: "empty-trash" })).status, 200);

  // 10) Batch import & Export (.md, .html, .zip)
  const impRes = await req(route("import", "导入目录"), "POST", {
    files: [
      { name: "hello.md", text: "# Hello\n\n#导入测试" },
      { name: "pic.png", base64: PNG_1X1.toString("base64") },
    ],
  });
  assert.equal(impRes.status, 200);
  const imp = (await impRes.json()) as { imported: string[]; skipped: unknown[] };
  assert.equal(imp.imported.length, 2);

  const expMd = await req(route("export", "导入目录/hello.md") + "&format=md");
  assert.equal(expMd.status, 200);
  assert.match(await expMd.text(), /# Hello/);

  const expHtml = await req(route("export", "导入目录/hello.md") + "&format=html");
  assert.equal(expHtml.status, 200);
  assert.match(await expHtml.text(), /<!doctype html>/i);

  const expZip = await req(route("export", "") + "&format=zip");
  assert.equal(expZip.status, 200);
  const zipBuf = Buffer.from(await expZip.arrayBuffer());
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50); // Valid ZIP magic header

  // 11) Cloud-synced preferences
  assert.equal((await req("prefs?source=" + vault.id, "PUT", { stars: ["guides/新指南.md"], recent: ["导入目录/hello.md"] })).status, 200);
  const prefs = (await (await req("prefs?source=" + vault.id)).json()) as { stars: string[]; recent: string[] };
  assert.deepEqual(prefs.stars, ["guides/新指南.md"]);
  assert.deepEqual(prefs.recent, ["导入目录/hello.md"]);

  // 12) Extended MCP tools: read_memo line slicing, auto-mkdir create_memo, move_memo, trash_memo, list_memo_tags_and_tasks, get_memo_backlinks
  assert.equal((await req("access?source=" + vault.id, "PUT", { access: "write" })).status, 200);
  const expert = createExpert(member.id, { name: "知识助手", engine: "codex", access: "web" });
  const conv = ensureConversation({ key: "enh-mcp-conv", channel: "web", channelId: "web", agent: "codex", expert: expert.id, owner: member.id });
  const call = (tool: string, args: Record<string, unknown>) => memoToolCall(member.id, conv.key, tool, args);

  await call("create_memo_folder", { source: vault.id, folder: "笔记/子目录" });
  await call("create_memo", { source: vault.id, path: "自动建目录/日报.md", text: "第一行\n第二行 [[新指南]]\n- [ ] AI待办\n#AI标签" });

  const sliced = (await call("read_memo", { source: vault.id, path: "自动建目录/日报.md", start_line: "2", end_line: "3" })) as {
    text: string; totalLines: number; truncated: boolean;
  };
  assert.equal(sliced.totalLines, 4);
  assert.equal(sliced.truncated, true);
  assert.equal(sliced.text, "第二行 [[新指南]]\n- [ ] AI待办");

  const metaMcp = (await call("list_memo_tags_and_tasks", { source: vault.id })) as { tags: { tag: string }[]; tasks: { text: string }[] }[];
  assert.ok(metaMcp[0]!.tags.some(t => t.tag === "AI标签"));
  assert.ok(metaMcp[0]!.tasks.some(t => t.text === "AI待办"));

  const blMcp = (await call("get_memo_backlinks", { source: vault.id, path: "guides/新指南.md" })) as { hits: { path: string }[] };
  assert.ok(blMcp.hits.some(h => h.path === "自动建目录/日报.md"));

  await call("move_memo", { source: vault.id, path: "guides/新指南.md", to: "guides/终极指南.md", update_links: "true" });
  const afterRewrite = (await call("read_memo", { source: vault.id, path: "自动建目录/日报.md" })) as { text: string };
  assert.match(afterRewrite.text, /\[\[终极指南\]\]/);

  // Verify expert actor was recorded in version history
  const aiHist = (await (await req(route("history", "自动建目录/日报.md"))).json()) as { actor: string }[];
  assert.equal(aiHist[0]!.actor, "专家:知识助手");

  await call("trash_memo", { source: vault.id, path: "自动建目录/日报.md" });
  await assert.rejects(call("read_memo", { source: vault.id, path: "自动建目录/日报.md" }), /不存在|404/);
});

test("弱 ETag 的 WebDAV 索引扫描跳过未变化文件，不再重复拉取正文", async (t) => {
  let getCount = 0;
  const dav = http.createServer((req, res) => {
    if (req.method === "PROPFIND") {
      res.writeHead(207).end(
        '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/weak.md</D:href><D:propstat><D:prop>' +
        '<D:resourcetype/><D:getetag>W/"abc-123"</D:getetag><D:getlastmodified>Mon, 07 Dec 2026 00:00:00 GMT</D:getlastmodified><D:getcontentlength>12</D:getcontentlength>' +
        "</D:prop></D:propstat></D:response></D:multistatus>",
      );
      return;
    }
    if (req.method === "GET" && req.url === "/dav/weak.md") {
      getCount++;
      res.writeHead(200, { etag: 'W/"abc-123"' }).end("hello world!");
      return;
    }
    res.writeHead(404).end();
  });
  const davUrl = await listen(dav);
  t.after(() => dav.close());

  const admin = createUser({ name: "dav-admin", password: "password-1", role: "admin" });
  const server = http.createServer((req, res) => {
    handleApi(req, res, new URL(req.url!, "http://local")).catch(e =>
      sendJson(res, e instanceof HttpError ? e.status : 500, { error: e.message }),
    );
  });
  const base = await listen(server);
  t.after(() => server.close());
  const cookie = "aim_session=" + createSession(admin.id, "127.0.0.1", "test");

  const src = (await (await fetch(base + "/api/memos/sources", {
    method: "POST",
    headers: { Cookie: cookie },
    body: JSON.stringify({ name: "WeakDAV", kind: "webdav", endpoint: davUrl + "/dav/", indexEnabled: true }),
  })).json()) as { id: string };

  const sourceObj = memoSources(admin.id).find(s => s.id === src.id)!;
  await refreshMemoIndex(admin.id, sourceObj);
  assert.equal(getCount, 1);
  assert.ok(memoIndexStatus(admin.id, src.id).success > 0);

  // Second scan must skip GET because fingerprint (weak ETag + mtime + size) matches!
  await refreshMemoIndex(admin.id, sourceObj);
  assert.equal(getCount, 1);
});

test("内置本地笔记库跨设备同步：中转/客户端双向同步文本、图片、删除与离线冲突解决", async (t) => {
  const relayUser = createUser({ name: "sync-relay-u", password: "password-1", role: "admin" });
  const clientUser = createUser({ name: "sync-client-u", password: "password-1", role: "admin" });

  // Pair clientUser -> relayUser over instance-links with memo-sync scope
  const invite = links.issueLinkInvite(relayUser.id, ["memo-sync"]);
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body ?? "{}"));
    const headers = new Headers(init?.headers);
    if (url.pathname === "/api/services/link/v1/pair") {
      return Response.json(links.redeemLinkInvite(body.code, body.device, body.name));
    }
    const token = headers.get("authorization")?.slice(7) ?? "";
    const peer = links.authenticatePeer(token, "memo-sync");
    if (!peer) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (url.pathname === "/api/services/memo-sync/v2/push") {
      return Response.json(memoSync.serveMemoPush(peer, body.changes));
    }
    if (url.pathname === "/api/services/memo-sync/v2/pull") {
      return Response.json(memoSync.serveMemoPull(peer, body.cursor, body.keys));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const link = await links.createOutboundLink(clientUser.id, { url: "https://relay.example.com", code: invite.code, name: "家中中转" });
  assert.ok(link.scopes.includes("memo-sync"));

  memoSync.enableMemoRelay(relayUser.id);
  memoSync.connectMemoLink(clientUser.id, link.id);
  assert.deepEqual(links.getOutboundLink(clientUser.id, link.id)!.usedBy, ["memo-sync"]);

  // 1) Create local vault + note + binary PNG on client, sync to relay
  const { addMemoSource, parseMemoSource } = await import("../src/core/memo-sources.js");
  const clientVault = parseMemoSource({ name: "同步测试库", kind: "local" });
  addMemoSource(clientUser.id, clientVault);
  const clientDir = localMemoDir(clientUser.id, clientVault.id);
  fs.mkdirSync(path.join(clientDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(clientDir, "hello.md"), "# 初始内容\n第一行");
  fs.writeFileSync(path.join(clientDir, "assets", "pic.png"), PNG_1X1);

  await memoSync.syncMemosNow(clientUser.id);

  // Relay now has the synced local vault with identical note and PNG!
  const relayVault = memoSources(relayUser.id).find(s => s.kind === "local" && s.syncKey === clientVault.syncKey);
  assert.ok(relayVault, "Relay should receive new local vault");
  assert.equal(relayVault.name, "同步测试库");
  const relayDir = localMemoDir(relayUser.id, relayVault.id);
  assert.equal(fs.readFileSync(path.join(relayDir, "hello.md"), "utf8"), "# 初始内容\n第一行");
  assert.deepEqual(fs.readFileSync(path.join(relayDir, "assets", "pic.png")), PNG_1X1);

  // 2) Edit on relay -> sync pulls cleanly to client
  fs.writeFileSync(path.join(relayDir, "from-relay.md"), "来自中转设备的笔记");
  await memoSync.syncMemosNow(clientUser.id);
  assert.equal(fs.readFileSync(path.join(clientDir, "from-relay.md"), "utf8"), "来自中转设备的笔记");

  // 3) Concurrent offline edit on both relay and client -> conflict detected without data loss!
  fs.writeFileSync(path.join(relayDir, "hello.md"), "# 中转修改\nA");
  fs.writeFileSync(path.join(clientDir, "hello.md"), "# 客户端离线修改\nB");
  await memoSync.syncMemosNow(clientUser.id);

  const conflicts = memoSync.memoSyncConflicts(clientUser.id);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.relPath, "hello.md");
  assert.equal(conflicts[0]!.localText, "# 客户端离线修改\nB");
  assert.equal(conflicts[0]!.remoteText, "# 中转修改\nA");

  // 4) Resolve conflict via "merged" and sync -> both devices converge!
  memoSync.resolveMemoSyncConflict(clientUser.id, conflicts[0]!.id, "merged", "# 合并结果\nA+B");
  assert.equal(memoSync.memoSyncConflicts(clientUser.id).length, 0);
  await memoSync.syncMemosNow(clientUser.id);
  assert.equal(fs.readFileSync(path.join(relayDir, "hello.md"), "utf8"), "# 合并结果\nA+B");
  assert.equal(fs.readFileSync(path.join(clientDir, "hello.md"), "utf8"), "# 合并结果\nA+B");

  // 5) Deletion propagates cleanly
  fs.unlinkSync(path.join(clientDir, "from-relay.md"));
  await memoSync.syncMemosNow(clientUser.id);
  assert.equal(fs.existsSync(path.join(relayDir, "from-relay.md")), false);

  // 6) Removing the link cleanly detaches memo-sync while preserving local files
  links.removeOutboundLink(clientUser.id, link.id);
  assert.equal(memoSync.memoSyncStatus(clientUser.id).mode, "off");
  assert.equal(fs.readFileSync(path.join(clientDir, "hello.md"), "utf8"), "# 合并结果\nA+B");
});
