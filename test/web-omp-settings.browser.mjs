// OMP 设置页浏览器回归：未安装时打开开关弹窗确认自动安装 + models.yml 表单/YAML 双模式闭环。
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
  "/vendor/xterm.js": "node_modules/@xterm/xterm/lib/xterm.mjs",
  "/vendor/xterm-fit.js": "node_modules/@xterm/addon-fit/lib/addon-fit.mjs",
  "/vendor/xterm.css": "node_modules/@xterm/xterm/css/xterm.css",
};
const apis = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];

test("OMP 未安装时开启开关弹窗确认自动安装，并支持 models.yml 表单与 YAML 双模式", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" })).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(() => { window.WebSocket = class { close() {} send() {} }; });

  const cfg = {
    agents: {
      claude: { enabled: true, defaultModel: "", defaultEffort: "", models: [] },
      codex: { enabled: false, path: "codex", home: "", sandbox: "workspace-write", defaultModel: "", defaultEffort: "", models: [] },
      workbuddy: { enabled: false, environment: "workbuddy", cliPath: "", defaultModel: "", defaultEffort: "", models: [] },
      pi: { enabled: false, defaultModel: "", defaultEffort: "", models: [] },
      dsh: { enabled: false, path: "dsh", home: "", patch: "", defaultModel: "", defaultEffort: "", models: [] },
      omp: { enabled: false, path: "omp", home: "", config: "", defaultModel: "", defaultEffort: "", models: [] },
      agy: { enabled: false, path: "agy", defaultModel: "", defaultEffort: "", models: [] },
      trae: { enabled: false, path: "traecli", defaultModel: "", defaultEffort: "", models: [] },
    },
  };

  let installState = {
    installed: false,
    busy: false,
    method: "curl -fsSL https://omp.sh/install | sh",
    platformSupported: true,
  };
  let installStarts = 0;

  let modelsCfg = {
    path: "/home/test/.omp/agent/models.yml",
    exists: false,
    raw: "",
    parseError: null,
    providers: [],
    apis,
  };

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    const m = route.request().method();
    if (p.startsWith("/api/")) {
      if (p === "/api/me") return route.fulfill({ json: { authed: true, user: { id: "u1", role: "admin" } } });
      if (p === "/api/bootstrap") {
        return route.fulfill({
          json: {
            user: { id: "u1", role: "admin" },
            agents: [{ id: "claude", enabled: true, available: true }],
            experts: [],
            bots: [],
            pending: [],
            conversations: [],
            workspaceRoot: "/workspace",
            quotaEnabled: false,
            sidebar: { recent: { next: null }, dirs: [] },
          },
        });
      }
      if (p === "/api/config" && m === "GET") return route.fulfill({ json: cfg });
      if (p === "/api/config" && m === "PUT") {
        const body = route.request().postDataJSON();
        if (body.agents?.omp) Object.assign(cfg.agents.omp, body.agents.omp);
        return route.fulfill({ json: cfg });
      }
      if (p === "/api/agents/health") {
        return route.fulfill({
          json: {
            agents: [{
              id: "omp",
              label: "OMP",
              enabled: cfg.agents.omp.enabled,
              installed: installState.installed,
              version: installState.version,
              loggedIn: installState.installed && modelsCfg.providers.length > 0 ? true : installState.installed ? false : null,
              ...(!installState.installed ? {
                problem: "找不到 omp",
                fix: { action: "install", title: "安装 OMP（omp）", commands: ["curl -fsSL https://omp.sh/install | sh"], note: "默认安装到 ~/.local/bin/omp" },
              } : {}),
            }],
          },
        });
      }
      if (p === "/api/agents/omp/models") {
        if (!cfg.agents.omp.enabled) return route.fulfill({ status: 409, json: { error: "未启用" } });
        const list = modelsCfg.providers.flatMap((pr) => pr.models.map((mo) => ({ id: `${pr.id}/${mo.id}`, label: mo.id })));
        return route.fulfill({ json: { models: list, defaults: {} } });
      }
      if (p === "/api/agents/omp/install" && m === "GET") {
        const current = { ...installState };
        // 第一次轮询后模拟安装完成
        if (installState.busy) {
          installState = {
            installed: true,
            path: "/home/test/.local/bin/omp",
            version: "19.6.1",
            busy: false,
            ok: true,
            via: "omp.sh 安装脚本",
            method: "curl -fsSL https://omp.sh/install | sh",
            platformSupported: true,
          };
          cfg.agents.omp.path = installState.path;
        }
        return route.fulfill({ json: current });
      }
      if (p === "/api/agents/omp/install" && m === "POST") {
        installStarts++;
        installState = {
          installed: false,
          busy: true,
          via: "omp.sh 安装脚本",
          output: "downloading omp...\n",
          method: "curl -fsSL https://omp.sh/install | sh",
          platformSupported: true,
        };
        return route.fulfill({ status: 202, json: installState });
      }
      if (p === "/api/agents/omp/models-config" && m === "GET") {
        return route.fulfill({ json: modelsCfg });
      }
      if (p === "/api/agents/omp/models-config/providers/my-proxy" && m === "PUT") {
        const body = route.request().postDataJSON();
        const provider = {
          id: "my-proxy",
          name: body.name || "my-proxy",
          baseUrl: body.baseUrl,
          api: body.api,
          hasKey: body.apiKey !== undefined ? !!body.apiKey : (modelsCfg.providers[0]?.hasKey ?? false),
          models: body.models,
        };
        modelsCfg = {
          ...modelsCfg,
          exists: true,
          providers: [provider],
          raw: `providers:\n  my-proxy:\n    baseUrl: ${body.baseUrl}\n    api: ${body.api}\n    models:\n      - id: ${body.models[0].id}\n`,
        };
        return route.fulfill({ json: modelsCfg });
      }
      if (p === "/api/agents/omp/models-config/yaml" && m === "PUT") {
        const body = route.request().postDataJSON();
        if (body.raw.includes("BROKEN")) {
          return route.fulfill({ status: 400, json: { error: "YAML 语法有误：测试报错" } });
        }
        modelsCfg = {
          ...modelsCfg,
          exists: true,
          raw: body.raw,
          providers: [{ id: "yaml-p", name: "yaml-p", baseUrl: "https://yaml.example.com/v1", api: "openai-responses", hasKey: true, models: [{ id: "gpt-5.4" }] }],
        };
        return route.fulfill({ json: modelsCfg });
      }
      return route.fulfill({ json: {} });
    }
    if (p === "/") return route.fulfill({
      contentType: "text/html",
      body: `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}<div id="app"><div class="layout"></div></div><script type="module">
        import { S, ui } from '/state.js'; import { openSettings } from '/settings/index.js';
        ui.topbar = document.createElement('div'); S.current = 'fixture'; ui.layout = document.querySelector('.layout');
        S.user = { id: 'u1', role: 'admin' }; S.agents = [{ id: 'claude', enabled: true, available: true }];
        await openSettings('engines/omp');
      </script>`,
    });
    try {
      const file = new URL(vendor[p] || `web${p}`, root);
      const body = await fs.readFile(file);
      const type = p.endsWith(".js") ? "text/javascript" : p.endsWith(".css") ? "text/css" : "image/svg+xml";
      return route.fulfill({ contentType: type, body });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });

  await page.goto("http://127.0.0.1/");
  page.setDefaultTimeout(6000);

  const settingsPage = page.locator(".settings-page");
  const toggle = settingsPage.locator(".engine-enable input[type='checkbox']");
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);

  // 1) 未安装时打开开关 -> 弹确认框；点取消则保持关闭
  await toggle.click();
  await page.getByText("启用时自动安装 OMP？").waitFor();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(await toggle.isChecked(), false);
  assert.equal(installStarts, 0);

  // 2) 再次打开开关 -> 点「安装并启用」-> 触发安装、轮询完成后自动回填路径并启用
  await toggle.click();
  await page.getByRole("button", { name: "安装并启用", exact: true }).click();
  const panel = settingsPage.locator('[data-agent="omp"]');
  await panel.waitFor();
  await page.getByText(/已装好 OMP（19\.6\.1）/).waitFor({ timeout: 6000 });
  assert.equal(installStarts, 1);
  assert.equal(await toggle.isChecked(), true);
  assert.equal(await panel.getByLabel("omp 可执行文件").inputValue(), "/home/test/.local/bin/omp");

  // 3) models.yml 表单模式：新增服务商并渲染卡片
  const modelsBox = panel.locator(".omp-models-box");
  await modelsBox.getByRole("button", { name: "添加服务商", exact: true }).click();
  await modelsBox.getByLabel("服务商 ID").fill("my-proxy");
  await modelsBox.getByLabel("地址（baseUrl）").fill("https://proxy.example.com/v1");
  await modelsBox.getByLabel("API Key").fill("sk-test");
  await modelsBox.getByRole("button", { name: "手动添加" }).click();
  await page.locator(".modal").getByLabel("模型 ID").fill("gpt-5.4");
  await page.locator(".modal").getByRole("button", { name: "添加", exact: true }).click();
  await modelsBox.getByRole("button", { name: "保存服务商", exact: true }).click();
  await modelsBox.getByText("my-proxy · openai-completions · https://proxy.example.com/v1").waitFor();

  // 4) 切换到 YAML 模式：先验证报错保留输入，再保存合法 YAML 并切回表单看到新服务商
  await modelsBox.getByRole("button", { name: "YAML", exact: true }).click();
  const yamlEditor = modelsBox.locator(".omp-yaml-editor");
  await yamlEditor.waitFor();
  assert.match(await yamlEditor.inputValue(), /my-proxy/);

  await yamlEditor.fill("BROKEN: [");
  await modelsBox.getByRole("button", { name: "保存 YAML", exact: true }).click();
  await modelsBox.getByText(/YAML 语法有误/).waitFor();
  assert.equal(await yamlEditor.inputValue(), "BROKEN: [");

  await yamlEditor.fill("providers:\n  yaml-p:\n    baseUrl: https://yaml.example.com/v1\n    api: openai-responses\n    models:\n      - id: gpt-5.4\n");
  await modelsBox.getByRole("button", { name: "保存 YAML", exact: true }).click();
  await page.getByText(/已保存 models\.yml（1 个服务商）/).waitFor();

  await modelsBox.getByRole("button", { name: "表单", exact: true }).click();
  await modelsBox.getByText("yaml-p · openai-responses · https://yaml.example.com/v1").waitFor();
});
