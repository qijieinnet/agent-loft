// AGENT_LOFT_PLAYWRIGHT / PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 可指定本地浏览器。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");
const root = new URL("../", import.meta.url);
const styles = (await fs.readFile(new URL("web/index.html", root), "utf8")).match(/<link[^>]+rel="stylesheet"[^>]*>/g).join("\n");
const vendor = {
  "/vendor/marked.js": "node_modules/marked/lib/marked.esm.js",
  "/vendor/purify.js": "node_modules/dompurify/dist/purify.es.mjs",
  "/vendor/hljs.js": "node_modules/@highlightjs/cdn-assets/es/highlight.min.js",
  "/vendor/hljs-light.css": "node_modules/@highlightjs/cdn-assets/styles/github.min.css",
  "/vendor/hljs-dark.css": "node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css",
};

for (const width of [390, 1280]) {
  for (const role of ["member", "admin"]) {
    test(`${width}px ${role}：专家页内置 Agent 的「设置」：默认模型、技能/MCP 分别保存和恢复`, async (t) => {
      const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}), args: ["--no-sandbox"] });
      t.after(() => browser.close());
      const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: "block" });
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      t.after(() => assert.deepEqual(errors, []));
      const prefs = () => ({ skills: null, mcp: role === "admin" ? null : [], machineSkills: role === "admin" });
      const data = { agents: { claude: prefs(), codex: prefs() }, skills: [{ id: "s_nas", name: "nas-portainer" }], mcp: [{ id: "m_nas", name: "nas" }], ...(role === "admin" ? { machineMcp: { claude: ["local"], codex: ["local"] }, machinePrefix: "machine:" } : {}) };
      const cfg = { agents: { trae: { enabled: false, path: "traecli", models: [] }, agy: { enabled: false, path: "agy", models: [] }, claude: { enabled: true, models: [], defaultModel: "", defaultEffort: "" }, codex: { enabled: true, models: [], path: "codex", home: "", sandbox: "workspace-write" } }, web: {} };
      Object.assign(cfg.agents, { pi: { enabled: true }, omp: { enabled: false, path: "omp", home: "", config: "", models: [] }, workbuddy: { enabled: false }, dsh: { enabled: false } });
      const agents = () => Object.entries(cfg.agents).map(([id, { enabled }]) => ({ id, enabled, label: id }));
      let cliChecked = 0;
      const cliInstalls = [];
      let sdkVersion;
      let sdkUpdate;
      let rejectToggle = false;
      let saves = 0;
      const configPuts = [];
      const catalogReads = [];
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const method = route.request().method();
        if (url.pathname === "/api/agents/defaults") {
          if (method === "PUT") { saves++; Object.assign(data.agents, route.request().postDataJSON().agents); }
          return route.fulfill({ json: data });
        }
        if (url.pathname === "/api/config") {
          if (method === "PUT") {
            const patch = route.request().postDataJSON();
            if (rejectToggle && patch.agents?.agy?.enabled === false) {
              rejectToggle = false;
              return route.fulfill({ status: 403, json: { error: "启停失败" } });
            }
            configPuts.push(patch);
            for (const [id, v] of Object.entries(patch.agents ?? {})) Object.assign(cfg.agents[id], v);
          }
          return route.fulfill({ json: cfg });
        }
        if (url.pathname === "/api/bootstrap") return route.fulfill({ json: { agents: agents(), bots: [], servers: [] } });
        if (url.pathname === "/api/experts") return route.fulfill({ json: { expertOrder: [], experts: [], builtin: [{ id: "claude", name: "Claude Code", engine: "claude" }, { id: "codex", name: "Codex", engine: "codex" }], engines: ["claude", "codex"], templates: [], access: [], skills: [], mcp: [], limits: {} } });
        if (url.pathname.startsWith("/api/engine-packages/codex")) {
          if (url.pathname.endsWith("/check")) cliChecked++;
          if (url.pathname.endsWith("/install")) cliInstalls.push(route.request().postDataJSON().version);
          return route.fulfill({ json: { current: cliInstalls.at(-1) ?? "1.9.9", latest: cliChecked ? "2.0.0" : undefined,
            checkedAt: cliChecked ? Date.now() : undefined, updateAvailable: cliChecked > 0 && !cliInstalls.length, restart: !!cliInstalls.length } });
        }
        if (url.pathname.startsWith("/api/engine-packages/")) {
          if (url.pathname.endsWith("/install")) sdkVersion = route.request().postDataJSON().version;
          if (url.pathname.endsWith("/check")) sdkUpdate = "0.3.303";
          return route.fulfill({ json: { current: sdkVersion, baseline: "0.3.302", latest: sdkUpdate, size: "测试下载体积" } });
        }
        if (url.pathname === "/api/agents/health") return route.fulfill({ json: { agents: [{ id: "codex", label: "Codex", enabled: true, installed: true, loggedIn: true }] } });
        if (["/api/agents/pi/providers", "/api/agents/pi/custom"].includes(url.pathname)) return route.fulfill({ json: { providers: [] } });
        if (/\/api\/agents\/\w+\/models/.test(url.pathname)) catalogReads.push(url.pathname);
        if (url.pathname === "/api/agents/trae/models") {
          if (cfg.agents.trae.path === "traecli") return route.fulfill({ status: 409, json: { error: "找不到可执行文件" } });
          return route.fulfill({ json: { models: [{ id: "large", isDefault: true, efforts: ["high"] }, { id: "small", efforts: [] }] } });
        }
        if (/\/api\/agents\/\w+\/models/.test(url.pathname)) return route.fulfill({ json: { models: [{ id: "default", label: "默认", isDefault: true, efforts: ["low", "high"] }, { id: "opus", label: "Opus", efforts: ["low", "high"] }] } });
        if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}<div id="app"><div class="layout"></div></div><script type="module">
          import { S, ui } from '/state.js'; import { openSettings } from '/settings/index.js';
          ui.topbar = document.createElement('div');
          ui.layout = document.querySelector(".layout");
          S.user = { id: 'u_test', role: '${role}' }; S.current = 'fixture'; S.agents = ${JSON.stringify(agents())}; await openSettings('Agent');
        </script>` });
        const contentType = { css: "text/css", svg: "image/svg+xml", png: "image/png" }[url.pathname.split(".").pop()] ?? "text/javascript";
        try { return route.fulfill({ contentType, body: await fs.readFile(new URL(vendor[url.pathname] ?? `web${url.pathname}`, root)) }); }
        catch { return route.fulfill({ status: 404, body: "" }); }
      });
      await page.goto("https://agent-settings.example.test/");
      const nav = page.locator(".settings-nav");
      if (role === "admin") {
        const picker = page.getByRole("combobox", { name: "选择引擎" });
        await picker.waitFor();
        assert.deepEqual(await picker.locator("option").allTextContents(), ["pi", "Oh My Pi", "Codex", "Antigravity", "Claude Code", "WorkBuddy", "dsh（DeepSeek）", "TRAE 企业版"]);
        await page.locator('[data-agent="pi"]').waitFor();
        await picker.focus();
        await picker.press("End");
        await page.locator('[data-agent="trae"]').waitFor({ state: "attached" });
        assert.equal(await picker.inputValue(), "trae");
        await picker.selectOption("workbuddy");
        const wb = page.getByRole("region", { name: "WorkBuddy" });
        await wb.getByRole("switch", { name: "启用此引擎" }).click();
        await page.getByRole("button", { name: "取消", exact: true }).click();
        await wb.getByRole("region", { name: "运行环境" }).waitFor({ state: "hidden" });
        assert.equal(await wb.getByRole("switch").isChecked(), false);
        assert.deepEqual(configPuts, []);
        await picker.selectOption("claude");
        const defaults = page.getByRole("region", { name: "Claude Code" });
        const env = defaults.getByRole("region", { name: "运行环境" });
        assert.equal(await defaults.getByRole("heading", { name: "引擎安装包" }).count(), 0);
        await env.getByRole("button", { name: "安装 0.3.302" }).click();
        await env.getByRole("button", { name: "检查兼容版本" }).click();
        await env.getByRole("button", { name: "更新到 0.3.303" }).click();
        await env.getByText("SDK 版本 0.3.303", { exact: false }).waitFor();
        await defaults.locator(".picker select").first().selectOption("opus");
        await defaults.locator(".picker select").nth(1).selectOption("high");
        await defaults.getByRole("button", { name: "保存默认模型" }).click();
        await page.waitForFunction(() => !document.querySelector("[data-form][data-dirty]"));
        assert.deepEqual(catalogReads, ["/api/agents/pi/models", "/api/agents/workbuddy/models", "/api/agents/claude/models"]);
        await page.evaluate(async () => (await import("/settings/index.js")).openSettings("engines/codex-sandbox"));
        await page.waitForFunction(() => document.activeElement?.dataset.section === "codex-sandbox");
        assert.equal(await page.locator(".engine-advanced").evaluate(el => el.open), true);
        const cliEnv = page.getByRole("region", { name: "Codex" }).getByRole("region", { name: "运行环境" });
        const update = cliEnv.getByRole("button", { name: "更新到 2.0.0" });
        await update.waitFor();
        assert.equal(cliChecked, 1);
        assert.deepEqual(cliInstalls, []);
        await update.click();
        await cliEnv.getByRole("button", { name: "重启生效" }).waitFor();
        assert.deepEqual(cliInstalls, ["2.0.0"]);
        await picker.selectOption("agy");
        await page.locator('[data-agent="agy"]').waitFor({ state: "attached" });
        const agy = page.locator('[data-agent="agy"]');
        const enable = page.getByRole("region", { name: "Antigravity" }).locator(":scope > :first-child")
          .getByRole("switch", { name: "启用此引擎", exact: true });
        assert.equal(await agy.isVisible(), false);
        assert.ok(!catalogReads.includes("/api/agents/agy/models"));
        await enable.focus();
        await enable.press("Space");
        await page.waitForFunction(() => !document.querySelector('[role="switch"]').disabled);
        assert.equal(await enable.isChecked(), true);
        assert.equal(await agy.getByRole("button", { name: "保存 Antigravity 设置" }).isEnabled(), false);
        assert.deepEqual(configPuts.at(-1), { agents: { agy: { enabled: true } } });
        await agy.getByLabel("agy 可执行文件", { exact: false }).fill("/opt/bin/agy");
        await picker.selectOption("codex");
        await page.getByRole("button", { name: "取消", exact: true }).click();
        assert.equal(await picker.inputValue(), "agy");
        assert.equal(await agy.getByLabel("agy 可执行文件", { exact: false }).inputValue(), "/opt/bin/agy");
        assert.equal(await enable.isChecked(), true);
        await agy.getByRole("button", { name: "保存 Antigravity 设置" }).click();
        await page.waitForFunction(() => !document.querySelector("[data-form][data-dirty]"));
        const path = agy.getByLabel("agy 可执行文件", { exact: false });
        rejectToggle = true;
        await enable.click();
        await page.waitForFunction(() => {
          const input = document.querySelector('[role="switch"]');
          return input.checked && !input.disabled;
        });
        assert.equal(await path.isVisible(), true);
        await enable.uncheck();
        await agy.waitFor({ state: "hidden" });
        await page.waitForFunction(() => !document.querySelector('[role="switch"]').disabled);
        assert.equal(await path.isVisible(), false);
        assert.equal(await page.getByRole("heading", { name: "运行环境" }).count(), 0);
        assert.equal(cfg.agents.agy.path, "/opt/bin/agy");
        assert.equal(await enable.isChecked(), false);
        await picker.selectOption("trae");
        await page.locator('[data-agent="trae"]').waitFor({ state: "attached" });
        await page.getByRole("switch").check();
        const traePanel = page.locator('[data-agent="trae"]');
        await traePanel.getByLabel("traecli 可执行文件").fill("/opt/bin/traecli");
        await traePanel.getByRole("button", { name: "保存 TRAE 企业版 设置" }).click();
        await page.waitForFunction(() => !document.querySelector("[data-form][data-dirty]"));
        assert.equal(cfg.agents.trae.path, "/opt/bin/traecli");
        const trae = page.getByRole("region", { name: "TRAE 企业版" });
        await trae.locator(".picker select").first().selectOption("large");
        await trae.locator(".picker select").nth(1).selectOption("high");
        await trae.locator(".picker select").first().selectOption("small");
        assert.equal(await trae.locator(".picker select").nth(1).isDisabled(), true);
        assert.equal(await trae.locator(".picker select").nth(1).inputValue(), "");
        await trae.getByRole("button", { name: "保存默认模型" }).click();
        await page.waitForFunction(() => !document.querySelector("[data-form][data-dirty]"));
        const effortState = await page.evaluate(async () => {
          const { modelPicker } = await import("/settings/commands.js");
          const picker = modelPicker("agy", "large", "high", "默认", Promise.resolve({ models: [
            { id: "large", efforts: ["low", "high"] }, { id: "small", efforts: [] },
          ] }));
          await Promise.resolve();
          const model = picker.modelEl.querySelector("select");
          model.value = "small";
          model.dispatchEvent(new Event("change"));
          const effort = picker.effortEl.querySelector("select");
          return [picker.effort(), effort.disabled, Array.from(effort.options, o => o.value)];
        });
        assert.deepEqual(effortState, ["", true, [""]]);
        await page.evaluate(async () => (await import("/settings/index.js")).openAssistants());
      } else {
        assert.equal(cliChecked, 0);
        // 成员没有 Agent 页，「Agent」打开的是专家页
        await page.locator(".experts-page .expert-sort-card").first().waitFor();
        assert.equal(await nav.getByRole("button", { name: "Agent", exact: true }).count(), 0);
      }
      const openDefaults = async (name) => {
        await page.getByRole("button", { name: `${name} 默认设置`, exact: true }).click();
        const dlg = page.locator(".builtin-agent-defaults");
        assert.equal(await page.getByRole("button", { name: "实例配置", exact: true }).count(), role === "admin" ? 1 : 0);
        await dlg.getByRole("combobox", { name: `${name} 技能`, exact: true }).waitFor();
        return dlg;
      };

      let dlg = await openDefaults("Claude Code");
      if (role === "admin" && process.env.SETTINGS_SHOTS) {
        await page.locator(".toast").first().waitFor({ state: "hidden" });
        await page.screenshot({ path: process.env.SETTINGS_SHOTS + "/defaults-" + width + ".png" });
      }
      const save = dlg.getByRole("button", { name: "保存 Claude Code 默认设置", exact: true });
      assert.equal(await save.isEnabled(), false);
      assert.equal(await dlg.getByText("默认模型", { exact: true }).count(), 0);
      await dlg.getByRole("combobox", { name: "Claude Code 技能", exact: true }).selectOption("pick");
      await dlg.getByRole("checkbox", { name: "nas-portainer", exact: true }).check();
      await dlg.getByRole("combobox", { name: "Claude Code MCP", exact: true }).selectOption("pick");
      await dlg.getByRole("checkbox", { name: "nas", exact: true }).check();
      const overflow = await dlg.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(overflow, false, "手机与桌面布局不应横向溢出");
      await save.click();
      await page.waitForFunction(() => !document.querySelector("[data-form][data-dirty]"));
      await page.getByRole("button", { name: "返回原页面" }).click();
      await dlg.waitFor({ state: "detached" });

      dlg = await openDefaults("Codex");
      await dlg.getByRole("combobox", { name: "Codex 技能", exact: true }).selectOption("pick");
      await dlg.getByRole("combobox", { name: "Codex MCP", exact: true }).selectOption("pick");
      if (role === "admin") await dlg.getByRole("checkbox", { name: "同时加载机器上的技能" }).uncheck();
      else assert.equal(await dlg.getByText("同时加载机器上的技能").count(), 0);
      await dlg.getByRole("button", { name: "保存 Codex 默认设置", exact: true }).click();
      await page.waitForFunction(() => !document.querySelector("[data-form][data-dirty]"));
      await page.getByRole("button", { name: "返回原页面" }).click();
      await dlg.waitFor({ state: "detached" });

      assert.equal(saves, 2);
      assert.deepEqual(data.agents.claude.skills, ["s_nas"]);
      assert.deepEqual(data.agents.claude.mcp, ["m_nas"]);
      assert.deepEqual(data.agents.codex, { permission: null, skills: [], mcp: [], machineSkills: false });
      // 只有管理员改了模型：只存改了的那个 agent 的默认模型，不带别的字段
      assert.deepEqual(configPuts, role === "admin" ? [{ agents: { claude: { defaultModel: "opus", defaultEffort: "high" } } }, { agents: { agy: { enabled: true } } }, { agents: { agy: { path: "/opt/bin/agy", models: [] } } }, { agents: { agy: { enabled: false } } }, { agents: { trae: { enabled: true } } }, { agents: { trae: { models: [], path: "/opt/bin/traecli" } } }, { agents: { trae: { defaultModel: "small", defaultEffort: "" } } }] : []);

      dlg = await openDefaults("Claude Code");
      assert.equal(await dlg.getByRole("checkbox", { name: "nas-portainer", exact: true }).isChecked(), true);
      assert.equal(await dlg.getByRole("checkbox", { name: "nas", exact: true }).isChecked(), true);
      if (role === "admin") {
        await page.route("**/api/agents/claude/commands", r => r.fulfill({ json: { commands: [] } }));
        const tabs = page.locator(".settings-tabs");
        await tabs.getByRole("button", { name: "实例配置" }).click();
        await page.waitForURL("**/#settings/engines/claude");
        await page.locator('[data-agent="claude"]').waitFor();
        await tabs.getByRole("button", { name: "斜杠命令" }).click();
        await page.waitForURL("**/#settings/commands/claude");
        await page.getByRole("button", { name: "添加命令" }).waitFor();
        assert.equal(await page.getByLabel("选择引擎", { exact: true }).inputValue(), "claude");
        await page.goBack();
        await page.waitForURL("**/#settings/experts");
        await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Claude Code 默认设置");
      }
    });
  }
}
