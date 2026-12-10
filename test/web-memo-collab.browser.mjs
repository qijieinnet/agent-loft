// Run with node --import tsx --test, plus the browser paths used by the other Web tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");

test("两个独立账号同时编辑同一行，自动合并、预览同步并保留 CRLF 和历史", {timeout: 120000}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-memo-browser-"));
  process.env.AGENT_LOFT_HOME = home;
  const { config, loadConfig, saveConfig } = await import("../src/core/config.ts");
  const { createUser } = await import("../src/core/users.ts");
  const { createExpert } = await import("../src/core/experts.ts");
  const { createSession } = await import("../src/channels/web/auth.ts");
  const { startWeb, stopWeb } = await import("../src/channels/web/server.ts");
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    fs.rmSync(home, {recursive:true, force:true});
  });
  loadConfig();
  let note = "共同编辑\r\n第二行";
  const paragraphs = "用于检验章节定位的段落。\n\n".repeat(32);
  const guides = new Map([
    ["/notes/guide.md", "## 导览\n\n[看第二段](#%E6%91%98%E5%BD%95-1)\n\n[打开附录](appendix.md#Final%20Notes)\n\n" +
      paragraphs + "## 摘录\n\n" + paragraphs + "### **摘录**\n\n" + paragraphs],
    ["/notes/appendix.md", paragraphs + "## Final Notes\n\n" + paragraphs],
    ["/notes/journal/reading.md", paragraphs + "## 阅读进度\n\n" + paragraphs],
  ]);
  const etag = () => '"' + createHash("sha256").update(note).digest("hex") + '"';
  const dav = http.createServer(async (req,res) => {
    if (req.headers.authorization !== "Basic " + Buffer.from("shared:secret").toString("base64")) return res.writeHead(401).end();
    if (req.method === "MKCOL") return res.writeHead(201).end();
    if (req.method === "MOVE") {
      const target = decodeURI(new URL(req.headers.destination).pathname);
      const from = decodeURI(req.url);
      if (!guides.has(from) || guides.has(target)) return res.writeHead(412).end();
      guides.set(target,guides.get(from)); guides.delete(from); return res.writeHead(201).end();
    }
    if (req.method === "PROPFIND") {
      const children = new Map();
      for (const file of ["/notes/team.md", ...guides.keys()]) {
        if (!file.startsWith(req.url)) continue;
        const parts = file.slice(req.url.length).split("/");
        children.set(req.url+parts[0],parts.length > 1);
      }
      return res.writeHead(207).end('<D:multistatus xmlns:D="DAV:">' + [...children].map(([url,folder]) =>
        "<D:response><D:href>"+url+(folder ? "/" : "")+"</D:href>"+(folder ? "<D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>" : "")+"</D:response>").join("") + "</D:multistatus>");
    }
    if (req.method === "GET" && guides.has(req.url)) return res.writeHead(200,{etag:'"guide"'}).end(guides.get(req.url));
    if (req.url !== "/notes/team.md") return res.writeHead(404).end();
    if (req.method === "PUT") {
      if (req.headers["if-match"] !== etag()) return res.writeHead(412).end();
      const body = [];
      for await (const chunk of req) body.push(chunk);
      note = Buffer.concat(body).toString();
      return res.writeHead(200, {etag:etag()}).end();
    }
    res.writeHead(200, {etag:etag()}).end(note);
  });
  async function listen(server) {
    await new Promise((resolve,reject) => server.once("error",reject).listen(0,"127.0.0.1",resolve));
    return server.address().port;
  }
  const davPort = await listen(dav);
  cleanup.push(() => new Promise(resolve => dav.close(resolve)));
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const base = "http://127.0.0.1:" + port;
  saveConfig({...config(), workspaceRoot:home, web:{...config().web, host:"127.0.0.1",port,quotaEnabled:false}});
  const users = ["alice","bob"].map(name => createUser({ name, password:"test-password", role:name === "alice" ? "admin" : "member" }));
  const { hub } = await import("../src/core/hub.ts");
  hub.registerDriver({ id: "claude", label: "Claude", capabilities: {}, defaults: async () => ({}), catalog: async () => [] });
  const expert = createExpert(users[0].id, { name: "笔记专家", engine: "claude", access: "web" });
  await startWeb();
  cleanup.push(stopWeb);
  const browser = await chromium.launch({headless:true, executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args:["--no-sandbox"]});
  cleanup.push(() => browser.close());
  const errors = [], httpErrors = [];
  const button = (scope, name) => scope.getByRole("button", {name, exact:true});
  const fileRow = (page, path) => page.locator(`.memo-row[data-path="${path}"]`);
  const noteMore = page => button(page.locator(".memo-pane, .memo-top-actions"), "更多").click();
  const manageLibrary = async page => {
    await button(page, "笔记库更多操作").click();
    await button(page, "管理当前库").click();
  };
  const switchLibrary = async (page, name) => {
    await button(page, "切换笔记库").click();
    await button(page, name).click();
  };
  async function open(user) {
    const ctx = await browser.newContext({serviceWorkers:"block"});
    await ctx.addCookies([{name:"aim_session",value:createSession(user.id,"127.0.0.1","test"),url:base}]);
    if (user.id === users[0].id) {
      const response = await ctx.request.post(base+"/api/memos/sources", {data:{
        kind:"webdav",name:user.name,username:"shared",secret:"secret",endpoint:`http://127.0.0.1:${davPort}/notes/`,
      }});
      assert.equal(response.status(),201);
    }
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", msg => { if (msg.type() === "error" && /CodeMirror/.test(msg.text())) errors.push(msg.text()); });
    page.on("response", r => { if (r.status() >= 400) httpErrors.push(r.status() + " " + new URL(r.url()).pathname); });
    await page.goto(base+"/#memos", {waitUntil:"domcontentloaded"});
    try { await page.locator('.memo-tree [data-path="team.md"]').click({timeout: 10000}); }
    catch (err) { throw new Error([err.message, ...errors, ...httpErrors, await page.locator("body").innerText()].join("\n")); }
    return page;
  }
  const a = await open(users[0]);
  await t.test("排版编辑隐藏标记，原文与预览往返保留内容并自动保存", async () => {
    await button(a, "笔记库更多操作").click();
    await button(a, "新建文件夹").waitFor();
    await a.keyboard.press("Escape");
    await button(a, "编辑").click();
    const content = a.locator(".memo-editor .cm-content");
    const format = a.getByRole("toolbar", {name:"快捷排版"});
    await content.press("Control+End");
    await content.press("Enter");
    await format.getByRole("combobox", {name:"段落样式"}).selectOption("2");
    await a.keyboard.insertText("新增章节");
    assert.equal(await content.locator(".memo-live-h2").innerText(), "新增章节");
    const sourceText = "# 小标题\n\n待修改\n\n- [ ] 清单\n\n`**字面量**`";
    await content.press("Control+a");
    await a.keyboard.insertText(sourceText);
    assert.equal(await content.locator(".memo-live-h1").innerText(), "小标题");
    assert.equal(await content.locator(".memo-live-code").innerText(), "**字面量**");
    await content.getByRole("checkbox", {name:"清单"}).check();
    await content.getByText("待修改", {exact:true}).click();
    await content.press("Home");
    await content.press("Shift+End");
    await format.getByRole("button", {name:/^加粗/}).click();
    await a.keyboard.insertText("粗体正文");
    assert.equal(await content.locator(".memo-live-strong").innerText(), "粗体正文");
    await button(format, "更多排版操作").click();
    await button(a, "编辑 Markdown 原文").click();
    const saved = sourceText.replace("待修改", "**粗体正文**").replace("[ ]", "[x]");
    const rawLines = await content.locator(".cm-line").allTextContents();
    assert.equal(rawLines.join("\n"), saved);
    await button(format, "更多排版操作").click();
    await button(a, "返回排版编辑").click();
    await a.waitForFunction(() => document.querySelector(".memo-status")?.textContent === "已保存");
    assert.equal(note, saved.replaceAll("\n", "\r\n"));
    await a.keyboard.press("Control+e");
    assert.equal(await a.locator(".memo-reading strong").innerText(), "粗体正文");
    await button(a, "编辑").click();
    await content.press("Control+a");
    await a.keyboard.insertText("共同编辑\n第二行");
    await button(a, "预览").click();
    await a.waitForFunction(() => document.querySelector(".memo-status")?.textContent === "已保存");
  });
  await t.test("快速打开、收藏、全文搜索、阅读勾选和双链", async () => {
    const edit = a.getByRole("button",{name:"编辑",exact:true});
    const read = button(a, "预览");
    const content = a.locator(".memo-editor .cm-content");
    await edit.click();
    await content.press("Control+End");
    await a.keyboard.insertText("\n\n- [ ] 重复待办\n- [ ] 重复待办\n\n[[guide#导览|查阅指南]]");
    await read.click();
    const boxes = a.locator(".memo-reading input[type=checkbox]");
    await boxes.nth(1).check();
    await a.waitForFunction(() => document.querySelector(".memo-status")?.textContent === "已保存");
    assert.match(note,/- \[ \] 重复待办\r\n- \[x\] 重复待办/);
    await a.getByRole("link",{name:"查阅指南"}).click();
    await a.locator(".memo-reading h2:focus").filter({hasText:"导览"}).waitFor();
    const originalRow = fileRow(a, "guide.md");
    await noteMore(a);
    await button(a, "重命名").click();
    await a.getByText("查看引用", {exact:true}).click();
    await a.locator(".memo-refs li").filter({hasText:"team.md"}).waitFor();
    const fileName = a.getByRole("textbox", {name:"文件名"});
    await fileName.fill("guide-moved.md");
    await fileName.press("Enter");
    await fileRow(a, "guide-moved.md").click();
    await noteMore(a);
    await button(a, "移入回收站").click();
    await button(a, "移入回收站").click();
    await fileRow(a, "guide-moved.md").waitFor({state:"detached"});
    await button(a, "笔记库更多操作").click();
    await button(a, "回收站").click();
    await button(a, "恢复").click();
    await button(a, "文件").click();
    await fileRow(a, "guide-moved.md").click();
    await noteMore(a);
    await button(a, "重命名").click();
    await fileName.fill("guide.md");
    await fileName.press("Enter");
    await button(a, "guide.md的更多操作").click();
    await button(a, "移动").click();
    const destination = a.getByRole("combobox", {name:"目标文件夹"});
    await destination.selectOption("journal");
    await button(a, "移动").click();
    await originalRow.waitFor({state:"detached"});
    assert.ok(guides.has("/notes/journal/guide.md"));
    await noteMore(a);
    await button(a, "移动").click();
    await destination.selectOption("");
    await button(a, "移动").click();
    await originalRow.click();
    await noteMore(a);
    await button(a, "收藏").click();
    await a.keyboard.press("Control+o");
    const query = a.getByRole("searchbox", {name:"搜索笔记"});
    assert.equal(await query.evaluate(el => el === document.activeElement), true);
    await a.locator(".memo-found").filter({hasText:"guide.md"}).waitFor();
    await query.fill("共同编辑");
    await button(a, "搜索正文").click();
    await a.locator(".memo-found").filter({hasText:"team.md"}).click();
    await a.waitForFunction(() => CSS.highlights.has("memo-search"));
    await edit.click();
    await content.press("Control+a"); await a.keyboard.insertText("共同编辑\n第二行"); await read.click();
    await a.waitForFunction(() => document.querySelector(".memo-status")?.textContent === "已保存");
  });
  const divider = a.getByRole("separator", {name:"文件树宽度"});
  const treeWidth = async () => (await a.locator(".memo-side").boundingBox()).width;
  const initialWidth = await treeWidth();
  const grip = await divider.boundingBox();
  await a.mouse.move(grip.x + grip.width / 2, grip.y + 80);
  await a.mouse.down();
  await a.mouse.move(grip.x + grip.width / 2 + 90, grip.y + 80);
  await a.mouse.up();
  assert.equal(await treeWidth(), initialWidth + 90);
  await divider.press("ArrowRight");
  const fold = a.getByRole("button", {name:"收起文件树"});
  const unfold = a.getByRole("button", {name:"展开文件树"});
  await fold.click();
  assert.equal(await divider.isVisible(), false);
  await unfold.click();
  assert.equal(await treeWidth(), initialWidth + 106);
  await a.reload();
  await divider.waitFor();
  assert.equal(await treeWidth(), initialWidth + 106);
  await divider.dblclick();
  assert.equal(await treeWidth(), initialWidth);
  await a.setViewportSize({width:390,height:844});
  assert.equal(await divider.isVisible(), false);
  await a.locator(".memo-reading p").filter({hasText:"共同编辑"}).waitFor();
  const side = a.locator(".memo-side");
  const canvas = a.locator(".memo-pane");
  assert.equal(await side.isVisible(), false);
  await button(a, "返回列表").click();
  assert.equal(await canvas.isVisible(), false);
  assert.ok(await side.isVisible());
  await a.setViewportSize({width:320,height:640});
  assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const capsule = a.locator(".topbar").getByRole("group", {name:"笔记库操作"});
  const mobileMore = button(capsule, "笔记库更多操作");
  const mobileNew = button(capsule, "新建笔记");
  const menuBox = await a.locator(".topbar .menu-btn").boundingBox();
  const newBox = await mobileNew.boundingBox();
  const moreBox = await mobileMore.boundingBox();
  assert.equal(newBox.y, menuBox.y);
  assert.equal(moreBox.y, menuBox.y);
  assert.ok(newBox.x > menuBox.x && moreBox.x >= newBox.x + newBox.width);
  assert.equal(await a.locator(".memo-list-bar").isVisible(), false);
  const mobileSearch = button(capsule, "搜索笔记");
  const mobileQuery = capsule.getByRole("searchbox", {name:"搜索笔记"});
  assert.equal(await a.getByRole("searchbox", {name:"搜索笔记"}).count(), 0);
  const searchBox = await mobileSearch.boundingBox();
  assert.equal(searchBox.y, menuBox.y);
  assert.ok(searchBox.x + searchBox.width <= newBox.x);
  await mobileSearch.click();
  assert.ok(await mobileQuery.evaluate(el => el === document.activeElement));
  await mobileQuery.fill("team");
  assert.equal(await button(a, "搜索正文").count(), 0);
  assert.equal(await mobileQuery.getAttribute("type"), "text");
  assert.ok(await button(capsule, "取消搜索").isVisible());
  await a.locator(".memo-found").filter({hasText:"team.md"}).click();
  await side.waitFor({state:"hidden"});
  await button(a, "返回列表").click();
  assert.equal(await mobileQuery.inputValue(), "team");
  await button(capsule, "取消搜索").click();
  assert.equal(await mobileQuery.count(), 0);
  assert.ok(await mobileSearch.evaluate(el => el === document.activeElement));
  await fileRow(a, "team.md").waitFor();
  await a.keyboard.press("Control+o");
  assert.ok(await mobileQuery.evaluate(el => el === document.activeElement));
  await mobileQuery.press("Escape");
  await mobileMore.click();
  await button(a, "切换笔记库").click();
  await button(a, "alice").waitFor();
  await a.keyboard.press("Escape");
  assert.equal(await mobileMore.evaluate(el => el === document.activeElement), true);
  await mobileNew.click();
  await a.locator(".memo-editor .cm-content").waitFor();
  assert.equal(await capsule.isVisible(), false);
  const noteBar = a.locator(".memo-topbar");
  const noteActions = noteBar.getByRole("group", {name:"笔记操作"});
  assert.equal(await a.locator(".memo-bar").isVisible(), false);
  assert.equal(await noteBar.locator(".memo-top-title").innerText(), "未命名");
  const returnToList = button(noteActions, "返回列表");
  const returnBox = await returnToList.boundingBox();
  const previewBox = await button(noteActions, "预览").boundingBox();
  assert.equal(returnBox.y, previewBox.y);
  assert.ok(returnBox.x + returnBox.width <= previewBox.x);
  await button(noteActions, "预览").click();
  await button(noteActions, "编辑").click();
  await returnToList.click();
  await fileRow(a, "team.md").click();
  await side.waitFor({state:"hidden"});
  await button(a, "编辑").click();
  await button(a, "预览").click();
  await a.locator(".memo-reading").waitFor();
  await a.setViewportSize({width:1280,height:720});
  await fold.click();
  const paper = await a.locator(".memo-paper").boundingBox();
  await a.getByRole("button", {name:"编辑",exact:true}).click();
  const line = await a.locator(".memo-editor .cm-line").first().boundingBox();
  assert.ok(Math.abs(line.x - paper.x) <= 1 && Math.abs(line.width - paper.width) <= 1,
    "Markdown 编辑与阅读应使用相同的正文宽度和左边距");
  await a.getByRole("button", {name:"预览",exact:true}).click();
  await unfold.click();
  await t.test("章节大纲与 Markdown 链接可定位同名章节和其他笔记", async () => {
    const outline = button(a, "文章目录");
    await noteMore(a);
    assert.equal(await outline.isVisible(), false);
    await a.keyboard.press("Escape");
    await button(a, "文件").click();
    const guide = a.locator('.memo-tree [data-path="guide.md"]');
    const routePattern = "**/api/memos/file?*path=guide.md*";
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await a.route(routePattern, async route => { await gate; await route.continue(); });
    try {
      await guide.click();
      assert.equal(await guide.getAttribute("aria-busy"), "true");
      assert.equal(await a.locator('.memo-row[aria-current="page"]').getAttribute("data-path"), "team.md");
    } finally { release(); }
    await a.locator('.memo-row[aria-current="page"][data-path="guide.md"]').waitFor();
    await a.unroute(routePattern);
    await button(a, "编辑").waitFor();
    await noteMore(a);
    await outline.click();
    const nav = a.getByRole("navigation", {name:"章节大纲"});
    await nav.getByRole("button",{name:"导览"}).press("ArrowDown");
    await a.keyboard.press("Enter");
    assert.equal(await a.locator(".memo-reading h2:focus").textContent(), "摘录");
    await a.getByRole("link", {name:"看第二段"}).click();
    assert.equal(await a.locator(".memo-reading h3:focus").textContent(), "摘录");
    const top = await a.locator(".memo-reading").evaluate(el => el.getBoundingClientRect().top);
    assert.ok(Math.abs((await a.locator(".memo-reading h3").boundingBox()).y - top - 16) <= 1);
    await a.setViewportSize({width:390,height:844});
    await noteMore(a);
    await outline.click();
    assert.equal(await nav.locator("[aria-current]").textContent(), "摘录");
    await a.keyboard.press("Escape");
    await a.getByRole("link", {name:"打开附录"}).click();
    await a.locator(".memo-reading h2:focus").filter({hasText:"Final Notes"}).waitFor();
    assert.equal(await outline.isVisible(), false);
    assert.equal(new URL(a.url()).hash, "#memos");
    await a.setViewportSize({width:1280,height:720});
    await a.locator('.memo-tree [data-path="team.md"]').click();
  });
  await t.test("刷新与切库恢复目录、章节位置，草稿优先，移走文件后返回目录", async () => {
    const tree = a.locator(".memo-tree");
    const first = (await (await a.request.get(base + "/api/memos/sources")).json())[0].id;
    const path = "journal/reading.md";
    const folder = tree.locator('[data-path="journal"]');
    if (await folder.getAttribute("aria-expanded") !== "true") await folder.click();
    await tree.locator('[data-path="journal/reading.md"]').click();
    const marker = a.getByRole("heading", {name:"阅读进度"});
    await a.setViewportSize({width:390,height:844});
    await marker.evaluate(el => {
      const pane = el.closest(".memo-reading");
      pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top + 34;
    });
    const offset = () => marker.evaluate(el => el.getBoundingClientRect().top - el.closest(".memo-reading").getBoundingClientRect().top);
    const initial = await offset();
    const res = await a.request.post(base + "/api/memos/sources", {data:{
      kind:"webdav",name:"第二个库",username:"shared",secret:"secret",endpoint:`http://127.0.0.1:${davPort}/notes/`,
    }});
    assert.equal(res.status(), 201);
    const second = (await res.json()).id;
    // Content inserted above the recorded heading must not shift the restored section.
    const remote = "/notes/" + path;
    guides.set(remote, "刷新后新增的段落。\n\n".repeat(12) + guides.get(remote));
    await a.reload();
    await fileRow(a, path).click();
    await marker.waitFor();
    assert.ok(Math.abs(await offset() - initial) <= 1);
    assert.equal(await tree.isVisible(), false);
    await a.setViewportSize({width:1280,height:720});
    const desktopOffset = await offset();
    await tree.locator('[data-path="journal/reading.md"].selected').waitFor();
    await switchLibrary(a, "第二个库");
    await a.getByRole("heading", {name:"选择一篇笔记"}).waitFor();
    await tree.locator('[data-path="team.md"]').click();
    await a.locator(".memo-reading p").filter({hasText:"共同编辑"}).waitFor();
    await switchLibrary(a, "alice");
    await marker.waitFor();
    assert.ok(Math.abs(await offset() - desktopOffset) <= 1);
    const recoveryContext = await browser.newContext({storageState: await a.context().storageState()});
    const recovery = await recoveryContext.newPage();
    await recovery.addInitScript(({source,owner}) => sessionStorage.setItem("aim.memoDraft." + owner,
      JSON.stringify({source, path:"team.md", version:"old-version", text:"待恢复的本地草稿"})), {source:first,owner:users[0].id});
    await recovery.goto(base + "/#memos");
    await recovery.locator(".memo-editor .cm-content").filter({hasText:"待恢复的本地草稿"}).waitFor();
    await recovery.getByText("远端已更改",{exact:true}).waitFor();
    await recoveryContext.close();
    assert.equal(note, "共同编辑\r\n第二行");
    await switchLibrary(a, "第二个库");
    await a.locator(".memo-reading p").filter({hasText:"共同编辑"}).waitFor();
    await switchLibrary(a, "alice");
    await marker.waitFor();
    guides.delete(remote);
    await a.reload();
    await a.getByRole("heading", {name:"选择一篇笔记"}).waitFor();
    await a.getByText("找不到上次阅读的「journal/reading.md」，请从文件目录重新选择。").waitFor();
    await tree.locator('[data-path="team.md"]').click();
    await a.locator(".memo-reading p").filter({hasText:"共同编辑"}).waitFor();
    await a.setViewportSize({width:390,height:844});
    await button(a, "返回列表").click();
    await mobileMore.click();
    await switchLibrary(a, "第二个库");
    await mobileMore.click();
    await button(a, "切换笔记库").click();
    assert.equal(await button(a, "第二个库").getAttribute("aria-current"), "true");
    await a.keyboard.press("Escape");
    await a.setViewportSize({width:1280,height:720});
    await switchLibrary(a, "alice");
    assert.ok((await a.request.delete(base + "/api/memos/sources?source=" + second)).ok());
  });
  const disconnectAction = a.getByRole("button", {name:"断开笔记库",exact:true});
  assert.equal(await disconnectAction.count(), 0);
  await manageLibrary(a);
  await disconnectAction.click();
  const confirm = a.getByRole("button", {name:"断开连接",exact:true});
  const libraryName = a.getByLabel("输入库名", {exact:false});
  assert.equal(await confirm.isDisabled(), true);
  await libraryName.fill("wrong");
  await libraryName.press("Enter");
  assert.equal(await confirm.isDisabled(), true);
  await libraryName.fill("alice");
  assert.equal(await confirm.isEnabled(), true);
  await a.getByRole("button", {name:"取消",exact:true}).click();
  assert.equal((await (await a.request.get(base+"/api/memos/sources")).json()).length, 1);
  async function share(access) {
    await manageLibrary(a);
    await a.getByRole("button", {name:"共享给成员"}).click();
    try { await a.getByRole("combobox", {name:"bob",exact:true}).selectOption(access, {timeout:5000}); }
    catch (err) { throw new Error([err.message, ...errors, ...httpErrors, await a.locator("body").innerText()].join("\n")); }
    await a.getByRole("button", {name:"保存共享"}).click();
    await a.getByRole("button", {name:"保存共享"}).waitFor({state:"hidden"});
  }
  await share("read");
  const b = await open(users[1]);
  await b.locator(".memo-reading p").filter({hasText:"共同编辑"}).waitFor();
  await b.reload();
  await b.locator(".memo-reading p").filter({hasText:"共同编辑"}).waitFor();
  for (const name of ["编辑","共享给成员","智能体访问","新建笔记"]) assert.equal(await b.getByRole("button",{name,exact:true}).count(),0);
  await button(b, "笔记库更多操作").click();
  assert.equal(await button(b, "管理当前库").count(), 0);
  for (const name of ["断开笔记库","共享给成员","智能体访问"]) assert.equal(await b.getByRole("button",{name,exact:true}).count(),0);
  await b.keyboard.press("Escape");
  await share("write");
  await b.reload();
  await b.locator('.memo-tree [data-path="team.md"]').click();
  for (const page of [a,b]) await page.getByRole("button",{name:"编辑",exact:true}).click();
  // Hold both outgoing requests until both editors have made a local insertion at offset zero.
  let arrived = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  for (const page of [a,b]) await page.route("**/api/memos/changes?**", async route => {
    if (route.request().method() === "POST" && arrived < 2) {
      if (++arrived === 2) release();
      await gate;
    }
    return route.continue();
  });
  const insert = async (page, text) => {
    const doc = page.locator(".memo-editor .cm-content");
    await doc.click(); await doc.press("Control+Home"); await page.keyboard.insertText(text);
  };
  await Promise.all([insert(a,"甲"), insert(b,"乙")]);
  const merged = /^[甲乙]{2}共同编辑\n第二行$/;
  for (const page of [a,b]) await page.waitForFunction(() => {
    const text = document.querySelector(".memo-editor .cm-content")?.innerText;
    return text?.includes("甲") && text.includes("乙") && document.querySelector(".memo-status").textContent === "已保存";
  });
  const doc = page => page.locator(".memo-editor .cm-content").innerText();
  assert.match(await doc(a), merged);
  assert.equal(await doc(a), await doc(b));
  assert.equal(note, (await doc(a)).replaceAll("\n","\r\n"));
  await b.getByRole("button",{name:"预览",exact:true}).click();
  await insert(a,"同步");
  await b.locator(".memo-reading p").filter({hasText:"同步"}).waitFor();
  const settings = await a.context().newPage();
  await settings.goto(base + "/#assistants/experts");
  await settings.getByRole("button", {name:"笔记专家", exact:true}).click();
  await settings.getByRole("combobox", {name:"alice", exact:true}).selectOption("write");
  await settings.getByRole("button", {name:"保存", exact:true}).click();
  await settings.locator(".expert-form").waitFor({state:"detached"});
  await settings.close();
  await manageLibrary(a);
  await a.getByRole("button", {name:"智能体访问"}).click();
  assert.equal(await a.getByRole("combobox", {name:"笔记专家", exact:true}).count(), 0);
  await a.getByText(/最近成功：/).waitFor();
  await a.getByRole("button", {name:"关闭", exact:true}).last().click();

  const { startTasksBridge, stopTasksBridge } = await import("../src/core/tasks-bridge.ts");
  const { memosMcpSpawn } = await import("../src/core/tasks-mcp.ts");
  const { ensureConversation } = await import("../src/core/store.ts");
  const conv = ensureConversation({key:"web:memo-browser",channel:"web",channelId:"web",agent:"claude",expert:expert.id,owner:users[0].id});
  startTasksBridge();
  cleanup.push(stopTasksBridge);
  const spec = memosMcpSpawn(users[0].id, conv.key, "test");
  const child = spawn(spec.command, spec.args, {env:{...process.env,...spec.env},stdio:["pipe","pipe","inherit"]});
  cleanup.push(() => child.kill());
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function call(method, params) {
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:++id,method,params}) + "\n");
    const response = JSON.parse((await lines.next()).value);
    assert.equal(response.id, id);
    assert.ok(!response.error);
    return response.result;
  }
  const invoke = async (name, args) => {
    const result = await call("tools/call", {name, arguments:args});
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await call("tools/list", {})).tools.length, 12);
  const {hits} = await invoke("search_memos", {query:"第二行"});
  const target = {source:hits[0].source,path:hits[0].path};
  const latest = await invoke("read_memo", target);
  // Hold a real user's unsaved change while the agent appends to the remote note.
  let held, resume;
  const pending = new Promise(r => { held = r; }), proceed = new Promise(r => { resume = r; });
  await a.route("**/api/memos/changes?**", async route => {
    if (route.request().method() === "POST") { held(); await proceed; }
    return route.continue();
  });
  await insert(a, "待提交");
  await pending;
  try {
    await invoke("append_memo", {...target, version:latest.version, text:"\n智能体追加"});
    await b.locator(".memo-reading").getByText(/智能体追加/).waitFor();
  } finally { resume(); }
  await b.locator(".memo-reading").getByText(/待提交/).waitFor();
  assert.ok(note.includes("待提交") && note.endsWith("\r\n智能体追加"));
  await t.test("协作续写保留已渲染的标题和打开的大纲", async () => {
    await insert(a, "## 开场\n\n## 进展\n\n");
    // The second client can open its menu once it has received the new sections.
    const heading = await b.getByRole("heading", {name:"开场",exact:true}).elementHandle();
    await noteMore(b);
    await button(b, "文章目录").click();
    const current = await invoke("read_memo", target);
    await invoke("append_memo", {...target, version:current.version, text:"\n\n追加进展"});
    await b.locator(".memo-reading p").filter({hasText:"追加进展"}).waitFor();
    assert.equal(await heading.evaluate(el => el.isConnected), true);
    await b.getByRole("navigation", {name:"章节大纲"}).getByRole("button", {name:"进展"}).click();
    assert.equal(await b.locator(".memo-reading h2:focus").textContent(), "进展");
  });
  await noteMore(a);
  await button(a, "版本历史").click();
  await a.locator(".memo-snapshot").waitFor();
  await a.getByRole("button",{name:"关闭",exact:true}).last().click();
  note = "由外部应用修改";
  await insert(a,"本地草稿");
  await a.getByText("远端已更改",{exact:true}).waitFor();
  assert.equal(await a.locator(".memo-status").getAttribute("data-state"), "error");
  assert.equal(note,"由外部应用修改");
  assert.ok((await doc(a)).includes("本地草稿"));
  const clean = await a.context().newPage();
  await clean.goto(base + "/#memos");
  await manageLibrary(clean);
  await clean.getByRole("button", {name:"断开笔记库",exact:true}).click();
  await clean.getByLabel("输入库名", {exact:false}).fill("alice");
  await clean.getByRole("button", {name:"断开连接",exact:true}).click();
  await clean.getByRole("button", {name:"连接笔记库",exact:true}).waitFor();
  assert.deepEqual(await (await clean.request.get(base+"/api/memos/sources")).json(), []);
  assert.equal(note,"由外部应用修改");
  assert.deepEqual(errors, []);
});
