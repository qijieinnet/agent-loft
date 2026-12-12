// 走查完整目录。使用临时实例和虚拟驱动，不依赖机器上的 CLI、账号或用量记录。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { engineLabels, pagesFor } from "../web/settings/tabs.js";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");
const shots = process.env.SETTINGS_SHOTS;

test("设置全目录 · 管理员及成员在窄屏、手机、桌面打开所有详情", { timeout: 180000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loft-pages-"));
  process.env.AGENT_LOFT_HOME = home;
  const { config, loadConfig, saveConfig } = await import("../src/core/config.ts");
  const { createUser } = await import("../src/core/users.ts");
  const { createSession } = await import("../src/channels/web/auth.ts");
  const { startWeb, stopWeb } = await import("../src/channels/web/server.ts");
  const { hub } = await import("../src/core/hub.ts");
  loadConfig();
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const cfg = structuredClone(config());
  for (const [id, label] of Object.entries(engineLabels)) {
    hub.registerDriver({ id, label, capabilities: {}, catalog: async () => [], defaults: async () => ({}), listModels: async () => [] });
  }
  const admin = createUser({ name: "管理员", role: "admin", password: "test-password" });
  const member = createUser({ name: "普通成员", role: "member", password: "test-password" });
  saveConfig({ ...cfg, workspaceRoot: home, web: { ...cfg.web, host: "127.0.0.1", port, quotaEnabled: false } });
  let browser;
  t.after(async () => {
    await browser?.close();
    await stopWeb();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await startWeb();
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox"] });
  const issues = [];
  const review = [];
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const user of [admin, member]) {
    const isAdmin = user === admin;
    const ctx = await browser.newContext({ serviceWorkers: "block" });
    await ctx.addCookies([{ name: "aim_session", value: createSession(user.id, "127.0.0.1", "test"), url: base }]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(6000);
    let step;
    page.on("pageerror", e => issues.push([step, e.message]));
    page.on("response", r => {
      const url = new URL(r.url()).pathname;
      if (url.startsWith("/api/") && r.status() >= 400) issues.push([step, r.status(), url]);
      if (!isAdmin && url === "/api/config") issues.push([step, "成员请求了管理配置"]);
    });
    await page.route("**/api/**", async r => {
      const p = new URL(r.request().url()).pathname;
      const reply = json => r.fulfill({ json });
      if (p === "/api/server/version") return reply({ version: "1.0.0", latest: "1.0.0" });
      // 这两个接口会枚举宿主机 MCP 并按需启动 Codex app-server。
      if (p === "/api/experts") return reply({
        experts: [], engines: ["claude", "codex"], skills: [], mcp: [], access: [], memoLibraries: [],
        builtin: ["claude", "codex"].map(id => ({ id, engine: id, name: engineLabels[id] })),
      });
      if (p === "/api/agents/defaults") return reply({ agents: { claude: {}, codex: {} }, skills: [], mcp: [], memoLibraries: [] });
      if (p === "/api/claude/allowlist") return reply([]);
      if (isAdmin && p === "/api/config") {
        const config = await (await r.fetch()).json();
        for (const engine of Object.values(config.agents)) engine.enabled = true;
        return reply(config);
      }
      if (p === "/api/remote") return reply({ terminal: { available: true }, desktop: { available: true } });
      if (p === "/api/usage") return reply({ admin: isAdmin, rows: [] });
      if (p === "/api/skills") return reply({ skills: [], ...(isAdmin ? { machine: [] } : {}) });
      if (p === "/api/agents/health") return reply({ agents: Object.entries(engineLabels).map(([id, label]) =>
        ({ id, label, enabled: true, loggedIn: true, installed: true })) });
      if (p.startsWith("/api/engine-packages/")) return reply({ current: "1.0.0", checkedAt: Date.now() });
      if (/^\/api\/agents\/\w+\/models/.test(p)) return reply({ models: [{ id: "default", label: "默认", isDefault: true }] });
      if (/^\/api\/agents\/\w+\/commands/.test(p)) return reply({ commands: [{ name: "help", description: "查看可用命令", source: "agent-loft" }] });
      if (p.startsWith("/api/agents/pi/")) return reply({ providers: [] });
      return r.continue();
    });
    await page.goto(base + "/#settings/account");
    await page.locator(".settings-page:not([aria-busy])").waitFor();
    const pages = pagesFor(isAdmin);
    const routes = pages.map(item => item.engine ? item.id + "/codex" : item.id);
    if (isAdmin) routes.push(...Object.keys(engineLabels).filter(id => id !== "codex").map(id => "engines/" + id));
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: width === 320 ? "dark" : "light" });
      for (const route of routes) {
        step = [user.role, width, route.replace("/", "-")].join("-");
        await page.evaluate(async route => {
          const entry = document.querySelector('script[type="module"][src]').src;
          const { openSettings } = await import(new URL("settings/index.js", entry).href);
          await openSettings(route);
        }, route);
        await page.locator(".settings-page:not([aria-busy])").waitFor({ state: "attached" });
        await page.locator(".settings-page .spinner:visible").first().waitFor({ state: "hidden" }).catch(() => issues.push([step, "加载超时"]));
        const result = await page.evaluate(() => {
          const body = document.querySelector(".settings-body");
          const content = body.querySelector(".settings-page");
          const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
          const controls = [...body.querySelectorAll("button, input, select, textarea, summary")].filter(visible);
          const errors = [...content.querySelectorAll(".error-text, [role=alert]")].filter(visible).map(e => e.innerText).filter(Boolean);
          const missing = controls.filter(el => !el.textContent.trim() && !el.ariaLabel && !el.title && !el.placeholder && !el.labels?.length &&
            !el.hasAttribute("aria-labelledby")).map(el => el.outerHTML.slice(0, 80));
          return {
            hash: location.hash, current: document.querySelector(".settings-nav [aria-current]")?.dataset.page,
            heading: body.querySelector("h2").innerText, text: content.innerText.trim().slice(0, 65),
            overflow: body.scrollWidth - body.clientWidth, height: body.scrollHeight, errors, missing,
            tiny: controls.filter(el => el.tagName === "BUTTON" && el.offsetHeight < 32).map(el => el.innerText || el.ariaLabel),
          };
        });
        review.push({ step, ...result });
        if (result.missing.length) issues.push([step, "控件缺少名称", result.missing]);
        if (width <= 390 && result.tiny.length) issues.push([step, "按钮过小", result.tiny]);
        if (route === "experts") assert.equal(await page.locator(".settings-tabs").count(), 0);
        if (route === "account") assert.equal(await page.getByText("当前设备", { exact: true }).count(), 1);
        const item = pages.find(item => item.id === route.split("/")[0]);
        if (result.current !== (item.parent || item.id) || result.hash !== "#settings/" + route || !result.text ||
          result.overflow > 1 || result.errors.length) issues.push([step, result.hash, result.text, result.overflow, result.errors]);
        if (shots && (isAdmin || width === 390)) await page.screenshot({ path: path.join(shots, step + ".png"), animations: "disabled" });
      }
    }
    await ctx.close();
  }
  if (shots) fs.writeFileSync(path.join(shots, "results.json"), JSON.stringify(review, null, 2));
  if (shots) console.log("review", review.length, "issues", issues.length);
  assert.deepEqual(issues, []);
});
