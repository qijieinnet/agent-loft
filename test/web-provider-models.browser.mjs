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

for (const engine of ["pi", "omp"]) {
  test(`${engine} 自定义服务商：读取、筛选、批量编辑和保存，只提交改动的参数`, async (t) => {
    const browser = await chromium.launch({
      headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--no-sandbox"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1152, height: 960 }, serviceWorkers: "block" });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    t.after(() => assert.deepEqual(errors, []));
    const provider = {
      id: "my-gateway", name: "团队模型网关", api: "openai-completions", baseUrl: "https://gateway.example.com/v1",
      hasKey: true,
      models: [
        { id: "gpt-5.4", name: "GPT-5.4", reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 65536 },
        { id: "deepseek-chat", contextWindow: 65536, maxTokens: 8192 },
        { id: "qwen3-coder", reasoning: true, contextWindow: 131072, maxTokens: 32768 },
      ],
    };
    const config = { providers: [provider], path: "/home/test/.omp/agent/models.yml", raw: "" };
    const discovered = ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "deepseek-chat", "deepseek-reasoner", "qwen3-coder", "qwen3-vl", "gemini-2.5-pro"];
    const base = engine === "pi" ? "/api/agents/pi/custom" : "/api/agents/omp/models-config";
    const writes = [];
    const reads = [];
    await page.route("**/*", async (route) => {
      const p = new URL(route.request().url()).pathname;
      const json = (value) => route.fulfill({ json: value });
      if (p === "/api/config") return json({ agents: { [engine]: { enabled: true, models: [] } }, web: {} });
      if (p === "/api/bootstrap") return json({ agents: [], bots: [], servers: [] });
      if (p === "/api/agents/health") return json({ agents: [] });
      if (p === "/api/agents/pi/providers") return json({ providers: [] });
      if (p === base) return json(config);
      if (p === base + (engine === "pi" ? "-discover" : "/discover")) {
        reads.push(route.request().postDataJSON());
        return json({ models: discovered, total: discovered.length });
      }
      if (p === base + (engine === "pi" ? "/" : "/providers/") + provider.id) {
        writes.push(route.request().postDataJSON());
        return json(config);
      }
      if (p.startsWith("/api/")) return json({ models: [] });
      if (p === "/") return route.fulfill({ contentType: "text/html", body: `<meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">${styles}
        <div id="app"><div class="layout"></div></div><script type="module">
        import { S, ui } from '/state.js'; import { openSettings } from '/settings/index.js';
        ui.topbar = document.createElement('div'); S.current = 'fixture'; ui.layout = document.querySelector(".layout");
        S.user = { id: 'admin', role: 'admin' }; await openSettings('engines/${engine}');
        </script>` });
      try {
        return route.fulfill({ contentType: p.endsWith(".css") ? "text/css" : "text/javascript",
          body: await fs.readFile(new URL(vendor[p] ?? `web${p}`, root)) });
      } catch { return route.fulfill({ status: 404, body: "" }); }
    });
    await page.goto("http://127.0.0.1/");
    const section = page.locator(engine === "pi" ? ".pi-custom" : ".omp-models-box");
    const form = section.locator(".provider-form");
    const modal = page.locator(".modal");
    const click = (el, name) => el.getByRole("button", { name, exact: true }).click();
    await click(section, "编辑");
    await click(form, "读取模型列表");
    assert.equal(await modal.getByRole("checkbox", { name: /gpt-5.4 已添加/ }).isDisabled(), true);
    await modal.getByRole("searchbox").fill("GPT");
    await click(modal, "全选");
    await click(modal, "反选");
    assert.equal(await modal.getByText("添加所选").isDisabled(), true);
    await click(modal, "全选");
    await modal.getByRole("searchbox").fill("");
    await click(modal, "添加所选");
    assert.equal(await form.locator(".pm-id").count(), 5);
    await click(form, "编辑 gpt-5.4");
    await modal.getByLabel("最大输出").fill("32768");
    await click(modal, "应用");
    await form.getByLabel("选择 gpt-5.4-mini").check();
    await form.getByLabel("选择 gpt-5.4-nano").check();
    await click(form, "批量设置 (2)");
    await modal.getByLabel("思考").selectOption("yes");
    await modal.getByLabel("上下文长度").fill("128000");
    await click(modal, "应用");
    discovered.push(...Array.from({ length: 250 }, (_, i) => "local-" + i));
    await form.getByLabel("清除已保存").check();
    await click(form, "读取模型列表");
    await modal.getByRole("button", { name: /加载更多/ }).click();
    assert.equal(await modal.locator(".pm-choice").count(), 200);
    await click(modal, "全选");
    assert.equal(await modal.getByText("添加所选").isDisabled(), true);
    await click(modal, "取消全选");
    await modal.getByRole("searchbox").fill("local-249");
    await modal.getByRole("checkbox", { name: "local-249" }).check();
    assert.equal(await modal.getByText("添加所选").isDisabled(), false);
    await click(modal, "取消");
    assert.equal(reads[0].id, provider.id);
    assert.equal(reads[1].id, undefined);
    await form.getByLabel("清除已保存").uncheck();
    await page.setViewportSize({ width: 390, height: 920 });
    assert.equal(await form.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await click(form, "保存服务商");
    await form.waitFor({ state: "detached" });
    assert.deepEqual(writes[0].models, [
      { id: "gpt-5.4", maxTokens: 32768 }, { id: "deepseek-chat" }, { id: "qwen3-coder" },
      { id: "gpt-5.4-mini", reasoning: true, contextWindow: 128000 },
      { id: "gpt-5.4-nano", reasoning: true, contextWindow: 128000 },
    ]);
    assert.equal(writes[0].apiKey, undefined);
  });
}
