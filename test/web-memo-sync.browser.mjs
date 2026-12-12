// Use the same Chromium and Playwright environment as web-memo-collab.browser.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");

test("备忘录同步 · 旧通道自动刷新、同名空库预览、选择和接收", { timeout: 60000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-memo-sync-ui-"));
  process.env.AGENT_LOFT_HOME = home;
  const { config, loadConfig, saveConfig } = await import("../src/core/config.ts");
  const { createUser } = await import("../src/core/users.ts");
  const { createSession } = await import("../src/channels/web/auth.ts");
  const { startWeb, stopWeb } = await import("../src/channels/web/server.ts");
  const m = await import("../src/core/memo-sync.ts");
  const l = await import("../src/core/instance-links.ts");
  const s = await import("../src/core/memo-sources.ts");
  const fetchReal = globalThis.fetch;
  let browser;
  t.after(async () => {
    globalThis.fetch = fetchReal;
    await browser?.close();
    await stopWeb();
    fs.rmSync(home, { recursive: true, force: true });
  });
  loadConfig();
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const base = "http://127.0.0.1:" + port;
  saveConfig({ ...config(), workspaceRoot: home, web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });
  const [relay, client] = ["relay", "client"].map(
    (name) => createUser({ name, password: "test-password", role: "admin" }).id,
  );
  const [remote, local] = [relay, client].map((u) => {
    const v = s.parseMemoSource({ name: "note", kind: "local" });
    s.addMemoSource(u, v);
    return v;
  });
  fs.writeFileSync(path.join(s.localMemoDir(relay, remote.id), "sample.md"), "content");
  m.enableMemoRelay(relay);
  await startWeb();
  // Only redirect the fictitious relay origin, preserving all real API handlers.
  globalThis.fetch = (input, init) => fetchReal(String(input).replace("https://relay.example.com", base), init);
  const invite = l.issueLinkInvite(relay, ["memory-sync"]);
  await l.createOutboundLink(client, { url: "https://relay.example.com", code: invite.code, name: "家中中转" });
  l.updateInboundScopes(relay, l.getIdentity(client), ["memory-sync", "memo-sync"]);
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ["--no-sandbox"],
  });
  const ctx = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });
  await ctx.addCookies([{ name: "aim_session", value: createSession(client, "127.0.0.1", "test"), url: base }]);
  const page = await ctx.newPage(),
    errors = [];
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    if (r.status() >= 400) errors.push(r.status() + " " + new URL(r.url()).pathname);
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  try {
    await page.goto(base + "/#settings/memo-sync", { waitUntil: "domcontentloaded" });
    await button("选择笔记库").click();
    const confirm = button("确认同步范围");
    assert.ok(await confirm.isDisabled());
    await page.locator(".memo-sync-choice").filter({ hasText: "下载 · 中转" }).locator("input").check();
    await page.getByLabel("下载到同名本机空库", { exact: false }).check();
    assert.equal(await page.locator(".settings-body").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await confirm.click();
    await page.getByText("已与中转同步", { exact: true }).waitFor();
    assert.equal(s.memoSources(client).length, 1);
    assert.equal(fs.readFileSync(path.join(s.localMemoDir(client, local.id), "sample.md"), "utf8"), "content");
    await page.setViewportSize({ width: 1280, height: 800 });
    await button("调整同步范围").click();
    assert.equal(await page.locator(".memo-sync-choice input:checked").count(), 1);
    await button("返回").click();
    await button("立即同步").click();
    await button("刷新状态").waitFor();
    await page.goto(base + "/?view=notes#memos", { waitUntil: "domcontentloaded" });
    await page.locator('.memo-tree [data-path="sample.md"]').click();
    await button("笔记库更多操作").click();
    await button("管理当前库").click();
    await button("跨设备同步（本地库）").click();
    await button("重置同步模式").click();
    await button("确认重置").waitFor();
    await button("取消").click();
    await button("调整同步范围").click();
    await page.locator("dialog").getByRole("button", { name: "返回", exact: true }).click();
    await button("管理实例通道").click();
    await page.locator(".settings-view").waitFor();
    assert.equal(await page.locator("dialog[open]").count(), 0);
    assert.equal(m.memoSyncStatus(client).mode, "client");
    assert.deepEqual(errors, []);
  } catch (e) {
    throw new Error([e.message, ...errors, (await page.locator("body").innerText()).slice(-900)].join("\n"));
  }
});
