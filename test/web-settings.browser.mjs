// 浏览器回归：通过 AGENT_LOFT_PLAYWRIGHT、PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 指定本地浏览器。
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

async function fixture(t, width, colorScheme, role = "member") {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 850 }, colorScheme, serviceWorkers: "block" });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  let failRefresh = false;
  let reads = 0;
  const mem = {
    enabled: true, about: "测试简介", chatHistory: true, limits: { about: 4000, item: 500 },
    curate: { when: "manual", agent: "auto", scope: "all", experts: [], dailyHour: 3 },
    items: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, text: `记忆条目 ${i}：偏好简洁清晰的回答。`, source: "user", updatedAt: 1000 - i })),
    counts: { core: 0, active: 40, archive: 0, trash: 0 },
    summaries: { conv: 0, month: 1 },
    searchStats: { searches: 12, empty: 3 },
    ...(role === "admin" ? { backup: { dir: "/backups/db", count: 2, last: { name: "x", at: Date.now() - 3600_000, size: 1048576 } } } : {}),
    archived: [],
    trashed: [],
    logEntries: [{ id: 7, itemId: "m1", action: "update", actor: "auto", oldText: "旧内容", newText: "新内容", at: Date.now() - 60_000 }],
    summaryRows: [{ id: 1, kind: "month", scope: "2026-10", title: "折腾软路由", text: "这个月主要在配 OpenClash。", toTs: Date.now(), fromTs: Date.now() }],
  };
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (url.pathname === "/api/config") return route.fulfill({ json: { web: { host: "127.0.0.1", port: 3000 } } });
    if (url.pathname === "/api/skills") return route.fulfill({ json: { skills: [] } });
    if (url.pathname === "/api/push") return route.fulfill({ json: { subscriptions: [] } });
    if (url.pathname === "/api/system") return route.fulfill({ json: { version: "1.0", node: "v22", uptimeMs: 1000, underSystemd: false } });
    if (url.pathname === "/api/server/version") return route.fulfill({ json: { version: "1.0", latest: "1.0", updateAvailable: false } });
    if (url.pathname === "/api/experts") return route.fulfill({ json: { experts: [], builtin: [], engines: ["claude", "codex"], skills: [], mcp: [], machineMcp: {} } });
    if (/\/api\/agents\/\w+\/models/.test(url.pathname)) return route.fulfill({ json: { models: [] } });
    if (url.pathname === "/api/account/memory/sync") return route.fulfill({ json: { mode: "off", conflicts: [], availableLinks: [] } });
    if (url.pathname === "/api/account/memory" && method === "GET") {
      if (reads++) await new Promise((resolve) => setTimeout(resolve, 250));
      if (failRefresh) return route.fulfill({ status: 500, json: { error: "刷新失败" } });
      return route.fulfill({ json: mem });
    }
    if (url.pathname === "/api/account/memory/items" && method === "POST") {
      mem.items.unshift({ id: "new", text: route.request().postDataJSON().text, source: "user", updatedAt: Date.now() });
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === "/api/account/memory/items" && method === "GET") {
      const view = url.searchParams.get("view");
      return route.fulfill({ json: { items: view === "archive" ? mem.archived : mem.trashed } });
    }
    if (url.pathname === "/api/account/memory/log") return route.fulfill({ json: { log: mem.logEntries } });
    if (/\/api\/account\/memory\/log\/\d+\/undo$/.test(url.pathname)) {
      mem.undone = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === "/api/account/memory/summaries") return route.fulfill({ json: { summaries: mem.summaryRows } });
    const restore = /\/api\/account\/memory\/items\/(\w+)\/restore$/.exec(url.pathname);
    if (restore) {
      const i = mem.trashed.findIndex((it) => it.id === restore[1]);
      mem.items.unshift(...mem.trashed.splice(i, 1));
      mem.counts.trash = mem.trashed.length;
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname.startsWith("/api/account/memory/items/")) {
      const id = url.pathname.split("/").at(-1);
      const index = mem.items.findIndex((it) => it.id === id);
      const body = method === "PATCH" ? route.request().postDataJSON() : {};
      if (method === "DELETE") {
        mem.trashed.push(...mem.items.splice(index, 1).map((it) => ({ ...it, deletedAt: Date.now() })));
        mem.counts.trash = mem.trashed.length;
      }
      if (method === "PATCH" && body.tier === "archive") {
        mem.archived.push(...mem.items.splice(index, 1));
      } else if (method === "PATCH" && body.tier === "active" && index < 0) {
        const i = mem.archived.findIndex((it) => it.id === id);
        mem.items.unshift(...mem.archived.splice(i, 1).map((it) => ({ ...it, tier: "active", locked: false })));
      } else if (method === "PATCH" && body.tier) {
        Object.assign(mem.items[index], { tier: body.tier, locked: body.tier === "core" });
      } else if (method === "PATCH") {
        Object.assign(mem.items[index], { text: body.text, updatedAt: Date.now() });
      }
      mem.counts.archive = mem.archived.length;
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === "/api/account/history") return route.fulfill({ json: { conversations: 0, count: 0 } });
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `
      <meta charset="utf-8">${styles}<div id="app"><div class="layout"><main class="main"><textarea aria-label="聊天草稿">未发送的消息</textarea></main></div></div><script type="module">
        import { openSettings } from '/settings/index.js'; import { S, ui } from '/state.js';
        ui.layout = document.querySelector(".layout"); ui.topbar = document.createElement("div"); S.user = { id: 'u_test', role: '${role}' }; await openSettings('记忆');
      </script>` });
    try {
      return route.fulfill({ contentType: url.pathname.endsWith(".css") ? "text/css" : "text/javascript", body: await fs.readFile(new URL(vendor[url.pathname] ?? `web${url.pathname}`, root), "utf8") });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  await page.goto("https://settings.example.test/");
  await page.getByRole("heading", { name: "记住的事（40）", exact: true }).waitFor({ timeout: 10000 }).catch(async (err) => {
    throw new Error(`${err.message}\n页面：${await page.locator("body").innerText()}\n错误：${errors.join("\n")}`);
  });
  return { page, mem, failNextRefresh: () => { failRefresh = true; } };
}

function requestSettingsClose(page) {
  return page.evaluate(async () => { void (await import("/state.js")).ui.settings.close(); });
}

for (const width of [1280, 390]) {
  test(`${width}px：设置替换聊天主区域，返回时保护未保存的修改，编辑弹层保留输入`, async (t) => {
    const { page } = await fixture(t, width, "light");
    await page.getByRole("button", { name: "记忆偏好", exact: true }).click();
    const settings = page.locator(".settings-view");
    const about = settings.locator("textarea").first();
    await about.fill("还没保存的自我介绍");
    assert.equal(await page.locator(".overlay").count(), 0);
    assert.equal(await page.locator(".main").isVisible(), false);
    await page.keyboard.press("Escape");
    assert.equal(await about.inputValue(), "还没保存的自我介绍");
    assert.equal(await page.locator(".confirm-dialog").count(), 0);

    await requestSettingsClose(page);
    const confirm = page.locator(".confirm-dialog");
    await confirm.waitFor();
    await page.locator(".dialog-overlay").click({ position: { x: 1, y: 1 } });
    await page.keyboard.press("Escape");
    assert.equal(await confirm.isVisible(), true);
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await confirm.waitFor({ state: "detached" });
    assert.equal(await about.inputValue(), "还没保存的自我介绍");
    await requestSettingsClose(page);
    await confirm.getByRole("button", { name: "不保存", exact: true }).click();
    await settings.waitFor({ state: "detached" });
    assert.equal(await page.getByRole("textbox", { name: "聊天草稿" }).inputValue(), "未发送的消息");

    await page.evaluate(async () => { const { openSettings } = await import('/settings/index.js'); await openSettings('专家'); });
    await settings.getByRole("button", { name: "新建", exact: true }).click();
    const editor = page.locator(".modal").filter({ has: page.getByRole("heading", { name: "新建专家", exact: true }) });
    const name = editor.getByPlaceholder("比如：证券观察员", { exact: true });
    const prompt = editor.locator("textarea.skill-body-input");
    await name.fill("尚未保存的专家");
    await prompt.fill("编辑中的完整提示词");
    await page.locator(".overlay").last().click({ position: { x: 1, y: 1 } });
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".modal").count(), 1);
    assert.equal(await name.inputValue(), "尚未保存的专家");
    assert.equal(await prompt.inputValue(), "编辑中的完整提示词");
    await editor.getByRole("button", { name: "关闭", exact: true }).click();
    await page.locator(".confirm-dialog").getByRole("button", { name: "不保存" }).click();
    await page.locator(".confirm-dialog").waitFor({ state: "detached" });
    assert.equal(await page.locator(".modal").count(), 0);
    await requestSettingsClose(page);
    await settings.waitFor({ state: "detached" });
    assert.equal(await page.getByRole("textbox", { name: "聊天草稿" }).inputValue(), "未发送的消息");

    await page.evaluate(async () => {
      const { S } = await import('/state.js'); const { renameConv } = await import('/views/conv-actions.js');
      S.convs.set('web:rename', { key: 'web:rename', title: '原名称', agent: 'claude', cwd: '/workspace' }); renameConv('web:rename');
    });
    await page.locator(".rename-input").fill("尚未保存的名称");
    await page.locator(".dialog-overlay").click({ position: { x: 1, y: 1 } });
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".rename-input").inputValue(), "尚未保存的名称");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.locator(".dialog-overlay").waitFor({ state: "detached" });
  });
}

// 在接口等待和最终替换期间持续采样，防止先跳到顶部再恢复也被当成通过。
async function recordScroll(page) {
  return page.evaluate(() => {
    const panel = document.querySelector(".settings-body");
    window.scrollSamples = [panel.scrollTop];
    window.recordScroll = true;
    const sample = () => {
      if (!window.recordScroll) return;
      window.scrollSamples.push(panel.scrollTop);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    return panel.scrollTop;
  });
}

async function checkScroll(page, before) {
  const samples = await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    window.recordScroll = false;
    return [...window.scrollSamples, document.querySelector(".settings-body").scrollTop];
  });
  assert.ok(samples.every((top) => Math.abs(top - before) <= 1), `更新期间应保持位置 ${before}，实际范围 ${Math.min(...samples)}–${Math.max(...samples)}`);
}

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"]) {
    test(`${width}px ${colorScheme}：设置焦点使用主题灰色，增删改记忆不跳动`, async (t) => {
      const { page, failNextRefresh } = await fixture(t, width, colorScheme);
      await page.getByRole("button", { name: "记忆偏好", exact: true }).click();
      for (const selector of [".settings-page textarea", ".settings-page select"]) {
        const input = page.locator(selector).first();
        await input.focus();
        const colors = await input.evaluate((el) => ({
          border: getComputedStyle(el).borderColor,
          theme: getComputedStyle(el).getPropertyValue("--fg-soft").trim(),
        }));
        const expected = await page.evaluate((color) => {
          const el = document.createElement("span");
          el.style.color = color;
          document.body.append(el);
          const rgb = getComputedStyle(el).color;
          el.remove();
          return rgb;
        }, colors.theme);
        assert.equal(colors.border, expected);
      }
      await page.evaluate(async () => (await import("/settings/index.js")).openSettings("记忆"));
      const memories = page.locator(".settings-page > .section").filter({ has: page.getByRole("heading", { name: /^记住的事/ }) });
      const add = memories.getByRole("button", { name: "添加", exact: true });
      await memories.getByPlaceholder(/^手动加一条/).fill("新增的测试记忆");
      await add.scrollIntoViewIfNeeded();
      let before = await recordScroll(page);
      await add.click();
      await page.getByRole("heading", { name: "记住的事（41）", exact: true }).waitFor();
      await checkScroll(page, before);

      let row = memories.locator(".list-item").nth(8);
      await row.getByRole("button", { name: /^编辑：/ }).click();
      assert.equal(await row.getByRole("button", { name: /^编辑：/ }).isVisible(), false);
      assert.equal(await row.getByRole("button", { name: "删除", exact: true }).isVisible(), false);
      await row.locator("textarea").fill("修改后的记忆");
      const save = row.getByRole("button", { name: "保存", exact: true });
      await save.scrollIntoViewIfNeeded();
      before = await recordScroll(page);
      await save.click();
      await memories.getByText("修改后的记忆", { exact: true }).waitFor({ state: "attached" });
      await checkScroll(page, before);

      row = memories.locator(".list-item").nth(10);
      const more = row.getByRole("button", { name: "更多操作" });
      const del = page.locator(".menu").getByRole("button", { name: "删除", exact: true });
      await more.scrollIntoViewIfNeeded();
      await more.click();
      before = await recordScroll(page);
      assert.ok(before > 100, "删除前已向下滚动");
      await del.click();
      await page.getByRole("heading", { name: "记住的事（40）", exact: true }).waitFor({ state: "attached" });
      await checkScroll(page, before);

      failNextRefresh();
      await memories.locator(".list-item").nth(12).getByRole("button", { name: "更多操作" }).click();
      const failedDelete = page.locator(".menu").getByRole("button", { name: "删除", exact: true });
      await failedDelete.scrollIntoViewIfNeeded();
      before = await recordScroll(page);
      await failedDelete.click();
      await page.locator(".toast").filter({ hasText: "刷新失败" }).waitFor();
      assert.equal(await memories.locator(".list-item").count(), 40, "刷新失败保留当前页面");
      await checkScroll(page, before);
    });
  }
}

for (const width of [390, 1280]) {
  for (const role of ["member", "admin"]) {
    test(`${width}px ${role}：设备通知独立成页，保留个人设备设置且管理项按权限显示`, async (t) => {
      const { page } = await fixture(t, width, "light", role);
      await page.evaluate(async () => (await import("/settings/index.js")).openSettings("设备通知"));
      await page.getByRole("heading", { name: "系统通知", exact: true }).waitFor();
      assert.equal(await page.locator('.settings-nav [data-page="service"]').count(), role === "admin" ? 1 : 0);
      assert.equal(await page.locator('.settings-page').getByText("服务端", { exact: true }).count(), 0);
      await page.getByRole('heading', { name: '已开启通知的设备', exact: true }).waitFor();
      assert.equal(await page.locator('.settings-body').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
      // 旧入口和已保存的「通知」标签仍能定位到系统页。
      await page.evaluate(async () => {
        await (await import('/state.js')).ui.settings.close();
        localStorage.setItem('aim.settingsTab', '通知');
        await (await import('/settings/index.js')).openSettings();
      });
      await page.getByRole('heading', { name: '系统通知', exact: true }).waitFor();
      assert.equal(await page.locator('.settings-nav [aria-current="page"]').textContent(), '通知');
    });
  }
}

for (const width of [390, 1280]) {
  test(`${width}px：记忆页的筛选、置顶、归档、回收站、改动记录、摘要、导出`, async (t) => {
    const { page, mem } = await fixture(t, width, "light", "admin");
    const memories = page.locator(".settings-page > .section").filter({ has: page.getByRole("heading", { name: /^记住的事/ }) });
    // 筛选：输入就筛，改了东西刷新之后筛选词还在
    await memories.getByPlaceholder("筛选记住的事").fill("条目 3");
    assert.ok((await memories.locator(".list-item").count()) < 40);
    await memories.locator(".list-item").first().getByRole("button", { name: "更多操作" }).click();
    await page.locator(".menu").getByRole("button", { name: "置顶", exact: true }).click();
    await memories.getByText(/已置顶/).first().waitFor();
    assert.equal(await memories.getByPlaceholder("筛选记住的事").inputValue(), "条目 3");
    assert.match(await memories.locator(".list-item").first().textContent(), /已置顶/);
    await memories.locator(".list-item").first().getByRole("button", { name: "更多操作" }).click();
    await page.locator(".menu").getByRole("button", { name: "归档", exact: true }).click();
    await page.locator("summary").filter({ hasText: "归档（1）" }).waitFor();
    await memories.getByPlaceholder("筛选记住的事").fill("");
    // 归档：点开才读，能恢复；刷新后还开着
    await page.locator("summary").filter({ hasText: "归档（1）" }).click();
    const archived = page.locator(".section").filter({ has: page.locator("summary", { hasText: "归档（" }) });
    await archived.getByRole("button", { name: "恢复", exact: true }).click();
    await page.locator("summary").filter({ hasText: "归档（0）" }).waitFor();
    assert.equal(await page.locator("details").filter({ hasText: "归档（0）" }).evaluate((el) => el.open), true);
    // 回收站：删除进回收站，能恢复
    await memories.locator(".list-item").first().getByRole("button", { name: "更多操作" }).click();
    await page.locator(".menu").getByRole("button", { name: "删除", exact: true }).click();
    await page.locator("summary").filter({ hasText: "回收站（1）" }).waitFor();
    await page.locator("summary").filter({ hasText: "回收站（1）" }).click();
    const trash = page.locator(".section").filter({ has: page.locator("summary", { hasText: "回收站（" }) });
    await trash.getByRole("button", { name: "彻底删除", exact: true }).waitFor();
    await trash.getByRole("button", { name: "恢复", exact: true }).click();
    await page.locator("summary").filter({ hasText: "回收站（0）" }).waitFor();
    // 改动记录能撤销
    await page.locator("summary").filter({ hasText: "改动记录" }).click();
    const logBox = page.locator(".section").filter({ has: page.locator("summary", { hasText: "改动记录" }) });
    await logBox.getByText("改成：新内容（原来是：旧内容）").waitFor();
    await logBox.getByRole("button", { name: "撤销", exact: true }).click();
    await page.locator(".toast").filter({ hasText: "已撤销" }).waitFor();
    assert.ok(mem.undone);
    // 摘要
    await page.locator("summary").filter({ hasText: "摘要（1）" }).click();
    await page.getByText("2026-10 月度：折腾软路由").waitFor();
    // 导出、备份（管理员）
    await page.getByRole("button", { name: "导入导出", exact: true }).click();
    await page.getByRole("link", { name: "导出记忆", exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "导出记忆", exact: true }).getAttribute("href"), "/api/account/memory/export");
    assert.equal(await page.getByRole("link", { name: "导出聊天记录", exact: true }).getAttribute("href"), "/api/account/history/export");
    assert.equal(await page.getByRole("button", { name: "现在备份" }).count(), 0);
    await page.getByText("近 30 天 agent 搜了 12 次聊天记录，3 次没搜到。").waitFor();
    assert.equal(await page.locator(".settings-body").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false, "窄屏不横向溢出");
    if (process.env.MEMORY_SHOTS) await page.screenshot({ path: `${process.env.MEMORY_SHOTS}/memory-${width}.png`, fullPage: false });
  });
}

test("实例互联配对码仅在签发后显示，记忆同步可直接启用中转并二次确认重置", async (t) => {
  const { page } = await fixture(t, 390, "light");
  const linksState = {
    selfName: "home-ubuntu",
    availableScopes: [{ id: "memory-sync", label: "记忆同步", description: "同步记忆与聊天正文" }],
    suggestedServers: [],
    outbound: [],
    inbound: [],
  };
  await page.route("**/api/account/links", (route) => route.fulfill({ json: linksState }));
  await page.route("**/api/account/links/invite", (route) =>
    route.fulfill({ json: { code: "local-test-pairing-code", scopes: ["memory-sync"] } }),
  );
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("links"));
  await page.getByRole("button", { name: "生成配对码" }).click();
  assert.equal(await page.getByLabel("一次性配对码", { exact: true }).inputValue(), "local-test-pairing-code");

  const syncState = { mode: "off", pending: 0, conflicts: [], peers: [], availableLinks: [] };
  let resets = 0;
  await page.route("**/api/account/memory/sync", (route) => route.fulfill({ json: syncState }));
  await page.route("**/api/account/memory/sync/relay", (route) => {
    syncState.mode = "relay";
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/account/memory/sync/reset", (route) => {
    resets++;
    syncState.mode = "off";
    return route.fulfill({ json: { ok: true } });
  });
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("memory/sync"));
  await page.getByRole("button", { name: "设为记忆中转", exact: true }).click();
  await page.getByText("本实例作为中转", { exact: true }).waitFor();
  await page.getByRole("button", { name: "重置同步模式", exact: true }).click();
  const dialog = page.locator(".confirm-dialog");
  await dialog.getByText("重置同步模式？", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(resets, 0);
  await page.getByRole("button", { name: "重置同步模式", exact: true }).click();
  await dialog.getByRole("button", { name: "重置", exact: true }).click();
  await page.getByRole("button", { name: "设为记忆中转", exact: true }).waitFor();
  assert.equal(resets, 1);
});

test("在窄屏上通过实例互联配对 Cloudflare 通道、更新与移除服务令牌，并在记忆同步中选用该通道", async (t) => {
  const { page } = await fixture(t, 390, "dark");
  const url = "https://relay.example.test";
  const linkId = "lnk_abcdef012345";
  const linksState = {
    selfName: "home-ubuntu",
    availableScopes: [{ id: "memory-sync", label: "记忆同步", description: "同步记忆与聊天正文" }],
    suggestedServers: [],
    outbound: [],
    inbound: [],
  };
  const writes = [];
  await page.route("**/api/account/links", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: linksState });
    const body = route.request().postDataJSON();
    writes.push(body);
    linksState.outbound = [
      {
        id: linkId,
        name: body.name || "relay.example.test",
        url: body.url,
        remoteDevice: "11".repeat(16),
        scopes: ["memory-sync"],
        accessConfigured: !!body.access,
        createdAt: Date.now(),
        lastUsed: Date.now(),
        lastError: null,
        usedBy: [],
      },
    ];
    return route.fulfill({ json: { ok: true, link: linksState.outbound[0] } });
  });
  await page.route(`**/api/account/links/${linkId}`, (route) => {
    const body = route.request().postDataJSON();
    writes.push(body);
    if ("access" in body) linksState.outbound[0].accessConfigured = !!body.access;
    if (body.name) linksState.outbound[0].name = body.name;
    return route.fulfill({ json: { ok: true, link: linksState.outbound[0] } });
  });

  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("links"));
  await page.getByLabel("实例地址").fill(url);
  await page.getByLabel("对方实例配对码").fill("test-code");
  const accessToggle = page.locator("summary").filter({ hasText: "Cloudflare Access" });
  await accessToggle.click();
  await page.getByLabel("Client ID").fill("first");
  await page.getByRole("button", { name: "连接实例" }).click();
  assert.equal(writes.length, 0);
  assert.equal(await page.getByLabel("Client Secret").getAttribute("type"), "password");
  await page.getByLabel("Client Secret").fill("first-secret");
  await page.getByLabel("Client Secret").press("Enter");
  await page.getByText("relay.example.test", { exact: true }).waitFor();
  assert.deepEqual(writes[0], { url, code: "test-code", access: { clientId: "first", clientSecret: "first-secret" } });

  await page.locator("summary").filter({ hasText: "管理通道" }).click();
  const cardAccessToggle = page.locator("summary").filter({ hasText: "Cloudflare Access 服务令牌（已配置）" });
  await cardAccessToggle.click();
  assert.equal(await page.getByLabel("Client Secret").first().inputValue(), "");
  await page.getByLabel("Client ID").first().fill("second");
  await page.getByLabel("Client Secret").first().fill("second-secret");
  await page.getByRole("button", { name: "保存服务令牌" }).click();
  await page.getByRole("button", { name: "保存服务令牌" }).waitFor({ state: "hidden" });
  assert.deepEqual(writes[1], { access: { clientId: "second", clientSecret: "second-secret" } });

  await page.locator("summary").filter({ hasText: "管理通道" }).click();
  await page.locator("summary").filter({ hasText: "Cloudflare Access 服务令牌（已配置）" }).click();
  assert.equal(await page.locator(".settings-body").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
  await page.getByRole("button", { name: "移除服务令牌" }).click();
  await page.locator("summary").filter({ hasText: "管理通道" }).click();
  await page.getByText("Cloudflare Access 服务令牌（未配置）", { exact: true }).waitFor();
  assert.deepEqual(writes[2], { access: null });

  // Verify Memory Sync picks up the configured channel
  const syncState = {
    mode: "off",
    pending: 0,
    conflicts: [],
    peers: [],
    availableLinks: [{ id: linkId, name: "relay.example.test", url, accessConfigured: false }],
  };
  let connectedLinkId = null;
  await page.route("**/api/account/memory/sync", (route) => route.fulfill({ json: syncState }));
  await page.route("**/api/account/memory/sync/connect", (route) => {
    connectedLinkId = route.request().postDataJSON().linkId;
    Object.assign(syncState, { mode: "client", linkId, linkName: "relay.example.test", url });
    return route.fulfill({ json: { ok: true } });
  });
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("memory/sync"));
  await page.getByRole("button", { name: "开始同步" }).click();
  await page.getByText("已通过通道同步（relay.example.test）", { exact: true }).waitFor();
  assert.equal(connectedLinkId, linkId);
});

test("系统升级在重启期间收到 502，重连确认运行版本后显示成功", async (t) => {
  const { page } = await fixture(t, 1280, "light", "admin");
  let posts = 0;
  let polls = 0;
  await page.route("**/api/server/version*", route => route.fulfill({ json: {
    version: polls < 2 ? "1.0.0" : "1.1.0", latest: "1.1.0", updateAvailable: polls < 2,
    canUpgrade: true, service: "systemd",
  } }));
  await page.route("**/api/server/upgrade*", route => {
    if (route.request().method() === "POST") {
      posts++;
      assert.equal(new URL(route.request().url()).searchParams.get("background"), "1");
      return route.fulfill({ status: 202, json: { upgrading: true } });
    }
    if (++polls === 1) return route.fulfill({ status: 502, body: "" });
    return route.fulfill({ json: { version: "1.1.0", upgrading: false } });
  });
  await page.evaluate(async () => { const { openSettings } = await import("/settings/index.js"); await openSettings("系统"); });
  await page.getByRole("button", { name: "升级到 1.1.0", exact: true }).click();
  await page.getByText("已验证并启用 1.1.0", { exact: true }).waitFor();
  assert.equal(posts, 1);
  assert.equal(polls, 2);
});

for (const width of [390, 1280]) {
  test(`${width}px：从目录搜索定位字段，跨页时保护输入，返回时恢复原页面`, async t => {
    const { page } = await fixture(t, width, "light", "admin");
    await page.getByRole("button", { name: "记忆偏好", exact: true }).click();
    const about = page.getByPlaceholder(/^比如：我叫小明/);
    await about.fill("正在修改的简介");
    const directory = page.getByRole("navigation", { name: "设置目录" });
    const search = directory.getByRole("searchbox");
    if (width === 390) await page.getByRole("button", { name: "设置目录", exact: true }).click();
    const requests = [];
    page.on("request", req => { if (new URL(req.url()).pathname.startsWith("/api/")) requests.push(req.url()); });
    await search.fill("改端口");
    const result = directory.getByRole("button", { name: /监听端口/ });
    await result.waitFor();
    assert.deepEqual(requests, []);
    await search.press("ArrowDown");
    assert.equal(await result.evaluate(el => el === document.activeElement), true);
    await result.press("Enter");
    const dialog = page.locator(".confirm-dialog");
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await about.inputValue(), "正在修改的简介");
    if (width === 390) {
      assert.equal(await about.isVisible(), true);
      await page.getByRole("button", { name: "设置目录", exact: true }).click();
      await search.fill("改端口");
    }
    await result.click();
    await dialog.getByRole("button", { name: "不保存", exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.dataset.section === "port");
    assert.equal(new URL(page.url()).hash, "#settings/network/port");
    assert.equal(await page.locator(".settings-body").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    if (process.env.SETTINGS_SHOTS) {
      await dialog.waitFor({ state: "detached" });
      await page.screenshot({ path: process.env.SETTINGS_SHOTS + "/network-" + width + ".png" });
    }
    if (width === 390) await page.getByRole("button", { name: "设置目录", exact: true }).click();
    await search.fill("");
    if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: process.env.SETTINGS_SHOTS + "/directory-" + width + ".png" });
    await search.fill("换模型");
    assert.ok(await directory.getByRole("button", { name: /Claude Code/ }).isVisible());
    assert.ok(await directory.getByRole("button", { name: /^专家与引擎/ }).isVisible());
    await search.fill("安装技能");
    await directory.getByRole("button", { name: /技能.*智能体/ }).waitFor();
    await search.press("Enter");
    await page.waitForFunction(() => document.activeElement?.dataset.section === "shared");
    assert.equal(new URL(page.url()).hash, "#settings/skills/shared");
    await page.getByRole("button", { name: "返回原页面" }).click();
    assert.equal(await page.getByRole("textbox", { name: "聊天草稿" }).inputValue(), "未发送的消息");
  });
}

test("网络访问只保存监听配置，成员搜索与旧链接均无法读取实例配置", async t => {
  const { page } = await fixture(t, 1280, "light", "admin");
  const writes = [];
  await page.route("**/api/config", r => {
    const web = { host: "127.0.0.1", port: 8800 };
    if (r.request().method() === "PUT") {
      writes.push(r.request().postDataJSON());
      Object.assign(web, writes.at(-1).web);
    }
    return r.fulfill({ json: { web } });
  });
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("network/port"));
  await page.locator('input[data-section="port"]').fill("8801");
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("network/lan"));
  assert.equal(await page.locator(".confirm-dialog").count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.section), "lan");
  assert.equal(await page.locator('input[data-section="port"]').inputValue(), "8801");
  await page.getByRole("button", { name: "保存网络设置" }).click();
  await page.waitForFunction(() => document.querySelector('input[data-section="port"]')?.value === "8801" &&
    !document.querySelector("[data-dirty]"));
  assert.deepEqual(writes, [{ web: { host: "127.0.0.1", port: 8801 } }]);

  const member = (await fixture(t, 390, "dark", "member")).page;
  let reads = 0;
  member.on("request", req => { if (new URL(req.url()).pathname === "/api/config") reads++; });
  await member.route("**/api/web-sessions", r => r.fulfill({ json: [] }));
  await member.evaluate(async () => (await import("/settings/index.js")).openSettings("network/port"));
  await member.getByRole("heading", { name: "账号与设备", exact: true }).waitFor();
  await member.getByRole("button", { name: "设置目录", exact: true }).click();
  await member.getByRole("searchbox").fill("改端口");
  await member.getByText("没有匹配项，试试其他关键词。").waitFor();
  assert.equal(reads, 0);
});

for (const [width, scheme] of [[320, "light"], [390, "dark"]]) {
  test(width + "px：纵向目录展示四组，横向无溢出，后退和前进恢复页面", async t => {
    const { page } = await fixture(t, width, scheme, "admin");
    const menu = page.getByRole("button", { name: "设置目录" });
    const items = page.getByRole("navigation", { name: "设置目录" });
    await menu.click();
    assert.deepEqual(await items.locator("h2").allTextContents(), ["个人", "智能体", "连接与同步", "实例管理"]);
    assert.equal(await items.getByRole("button").count(), 16);
    assert.equal(await items.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await items.getByRole("button", { name: "技能", exact: true }).click();
    await page.waitForURL("**/#settings/skills");
    await menu.click();
    assert.equal(await items.locator('[aria-current]').textContent(), "技能");
    await items.getByRole("button", { name: "网络访问" }).click();
    await page.locator('[data-section="port"]').waitFor();
    if (process.env.SETTINGS_SHOTS) await page.screenshot({ path: process.env.SETTINGS_SHOTS + "/mobile-nav-" + width + ".png" });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await menu.click();
    await items.getByRole("button", { name: "技能", exact: true }).click();
    await page.waitForURL("**/#settings/skills");
    await page.goBack();
    await page.locator(".settings-view").waitFor({ state: "detached" });
    await page.goForward();
    await page.getByRole("heading", { name: "技能", exact: true }).first().waitFor();
    assert.equal(await page.locator('.settings-nav [aria-current]').textContent(), "技能");
  });
}

test("编辑自定义命令和顺序只在提交当前引擎时写配置", async t => {
  const { page } = await fixture(t, 390, "light", "admin");
  const writes = [];
  const cfg = { agents: { claude: {} }, web: {} };
  await page.route("**/api/config", route => {
    if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
    return route.fulfill({ json: cfg });
  });
  await page.route("**/api/agents/claude/commands", route => route.fulfill({ json: { commands: [
    { name: "help", source: "agent-loft", hidden: false, description: "帮助" },
  ] } }));
  await page.route("**/api/bootstrap", route => route.fulfill({ json: { agents: [], bots: [] } }));
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("commands"));
  const search = page.getByRole("searchbox", { name: "筛选命令" });
  await search.fill("/help");
  await page.getByRole("checkbox", { name: "显示 /help" }).uncheck();
  await search.fill("／missing");
  await page.getByText("没有匹配的命令").waitFor();
  await page.getByRole("button", { name: "清除筛选" }).click();
  assert.equal(await page.getByRole("checkbox", { name: "显示 /help" }).isChecked(), false);
  await page.getByRole("button", { name: "添加命令" }).click();
  await page.getByPlaceholder("比如 review").fill("review");
  await page.locator(".modal textarea").fill("检查改动");
  await page.locator(".modal-foot").getByRole("button", { name: "添加" }).click();
  await page.locator(".cmd-row").filter({ hasText: "/review" }).waitFor();
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "保存快捷命令" }).click();
  await page.waitForFunction(() => !document.querySelector("[data-dirty]"));
  assert.deepEqual(writes, [{ commands: { claude: {
    order: ["help", "review"], hidden: ["help"], custom: [{ name: "review", description: "", prompt: "检查改动" }],
  } } }]);
});

test("整库备份在服务维护页提交，不依赖个人记忆接口", async t => {
  const { page } = await fixture(t, 390, "light", "admin");
  const backup = { dir: "/backups", count: 0 };
  const calls = [];
  await page.route("**/api/system", r => r.fulfill({ json: { version: "1.0", uptimeMs: 1000, backup } }));
  await page.route("**/api/system/backup", r => {
    calls.push(r.request().method());
    return r.fulfill({ json: { ...backup, count: 1, last: { at: Date.now() } } });
  });
  const reads = [];
  page.on("request", req => { if (req.url().includes("/api/account/memory")) reads.push(req.url()); });
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("service/backup"));
  await page.getByRole("button", { name: "现在备份" }).click();
  await page.getByText(/共 1 份/).waitFor();
  assert.deepEqual(calls, ["POST"]);
  assert.deepEqual(reads, []);
});

test("搜索按权限区分个人和实例，技能页名优先，搜索不预取设置", async t => {
  for (const role of ["admin", "member"]) {
    const { page } = await fixture(t, 1280, "light", role);
    await page.evaluate(async () => {
      const { S } = await import("/state.js");
      S.agents = [{ id: "codex", enabled: true }, { id: "claude", enabled: true, allowed: false }];
    });
    const nav = page.locator(".settings-nav");
    const search = nav.getByRole("searchbox");
    const entries = nav.locator(".settings-nav-link");
    assert.equal(await entries.count(), role === "admin" ? 16 : 10);
    const reads = [];
    page.on("request", r => { if (r.url().includes("/api/")) reads.push(r.url()); });
    for (const [query, id] of [["技能", "skills"], ["Codex权限", "defaults"], ["默认权限", "defaults"],
      ["Codex MCP", "defaults"], ["微信Bot", "weixin"], ["记忆同步", "memory-sync"],
      ["安静时段", "notifications"], ["服务器", role === "admin" ? "servers" : "links"]]) {
      await search.fill(query);
      assert.equal(await entries.first().getAttribute("data-page"), id, query);
    }
    await search.fill("Codex 权限");
    assert.equal(await nav.locator('[data-page="engines"]').count(), role === "admin" ? 1 : 0);
    await search.fill("Claude 默认权限");
    assert.equal(await entries.count(), 0);
    assert.deepEqual(reads, []);
    await search.fill("安静时段");
    await search.press("Enter");
    await page.waitForFunction(() => document.activeElement?.dataset.section === "bots");
    await search.fill("技能");
    await search.press("Enter");
    await page.waitForURL("**/#settings/skills");
    assert.ok(!reads.some(url => url.endsWith("/api/config")));
  }
});

test("从记忆配对实例后回到来源，选中新通道但不擅自开启同步，后退恢复条目", async t => {
  const { page } = await fixture(t, 390, "light");
  const link = { id: "new", name: "新中转", url: "https://relay.test", scopes: ["memory-sync"], usedBy: [] };
  let paired = false;
  const posts = [];
  await page.route("**/api/account/memory/sync", r => r.fulfill({ json: {
    mode: "off", conflicts: [], availableLinks: paired ? [{ ...link, id: "existing" }, link] : [],
  } }));
  await page.route("**/api/account/links", r => {
    if (r.request().method() === "POST") {
      paired = true;
      return r.fulfill({ json: { link } });
    }
    return r.fulfill({ json: { selfName: "本机", availableScopes: [], inbound: [], outbound: paired ? [link] : [] } });
  });
  page.on("request", req => { if (req.method() === "POST") posts.push(new URL(req.url()).pathname); });
  await page.getByRole("button", { name: "记忆同步", exact: true }).click();
  await page.getByRole("button", { name: "前往配置实例通道" }).click();
  await page.getByLabel("实例地址").fill(link.url);
  await page.getByLabel("对方实例配对码").fill("test-code");
  await page.getByRole("button", { name: "连接实例", exact: true }).click();
  await page.waitForURL("**/#settings/memory-sync");
  assert.equal(await page.getByLabel("选择实例通道").inputValue(), "new");
  assert.deepEqual(posts, ["/api/account/links"]);
  if (process.env.SETTINGS_SHOTS) {
    await page.locator(".toast").first().waitFor({ state: "hidden" });
    await page.screenshot({ path: process.env.SETTINGS_SHOTS + "/sync-390.png" });
  }
  await page.getByRole("button", { name: "管理实例通道" }).click();
  await page.waitForURL("**/#settings/links/outbound");
  await page.goBack();
  await page.waitForURL("**/#settings/memory-sync");
  await page.getByRole("button", { name: "返回原页面" }).click();
  await page.waitForURL("**/#settings/memory");
  await page.waitForFunction(() => document.activeElement?.textContent === "记忆同步");
  assert.equal(await page.locator(".settings-body").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
});

test("通知页直达 Bot，两个微信入口共用切换确认，刷新后保留通知草稿", async t => {
  const { page } = await fixture(t, 390, "light");
  const bot = { id: "testbot", name: "生活助手", defaultConvKey: "bot:test" };
  const choices = [
    { botId: "work", label: "工作助手", convKey: "bot:work" },
    { botId: bot.id, label: bot.name, convKey: bot.defaultConvKey },
    { botId: bot.id, label: bot.name + "（私聊）", convKey: "bot:dm" },
  ];
  let current = choices[0];
  const writes = [];
  const binding = () => ({ linked: true, boundBotId: current?.botId, boundBotName: current?.label,
    boundConvKey: current?.convKey, bound: current?.botId === bot.id });
  await page.route("**/api/bots/testbot", r => r.fulfill({ json: {
    bot, memories: [], pushOptions: { weixin: true }, weixinBinding: binding(),
  } }));
  await page.route("**/api/account/weixin", r => {
    if (r.request().method() === "PATCH") {
      writes.push(r.request().postDataJSON());
      current = choices.find(b => b.convKey === writes.at(-1).convKey);
      return r.fulfill({ json: { message: "已保存" } });
    }
    return r.fulfill({ json: { ...binding(), status: { state: "running" }, boundAt: Date.now(), expert: "claude", experts: [{ id: "claude", label: "Claude" }, { id: "codex", label: "Codex" }], bots: choices } });
  });
  await page.evaluate(async bot => {
    const { S } = await import("/state.js");
    S.personalBots = [bot];
    S.current = bot.defaultConvKey;
    await (await import("/settings/index.js")).openSettings("notifications/bots");
  }, bot);
  await page.getByRole("button", { name: "打开 Bot 通知" }).click();
  const quiet = page.getByRole("checkbox", { name: /开启安静时段/ });
  await quiet.check();
  const bind = page.getByRole("button", { name: "绑定到我的微信 ClawBot" });
  await bind.click();
  await page.locator(".confirm-dialog").getByText(/工作助手.*生活助手/).waitFor();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  assert.deepEqual(writes, []);
  await bind.click();
  await page.getByRole("button", { name: "切换绑定", exact: true }).click();
  const unbind = page.getByRole("button", { name: "解除微信绑定" });
  await unbind.waitFor();
  assert.equal(await quiet.isChecked(), true);
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("weixin/bot"));
  const expert = page.getByLabel("微信专家", { exact: true });
  await expert.selectOption("codex");
  await page.getByLabel("微信绑定 Bot", { exact: true }).selectOption("bot:dm");
  await page.getByRole("button", { name: "保存绑定" }).click();
  await page.locator(".confirm-dialog").getByText(/生活助手.*私聊/).waitFor();
  await page.getByRole("button", { name: "切换绑定", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[aria-label="微信绑定 Bot"]').disabled);
  assert.equal(await expert.inputValue(), "codex");
  assert.equal(await page.locator(".settings-page [data-dirty]").count(), 1);
  await expert.selectOption("claude");
  assert.equal(await page.locator(".settings-page [data-dirty]").count(), 0);
  await page.getByRole("button", { name: "返回原页面" }).click();
  await unbind.click();
  await bind.waitFor();
  assert.equal(await quiet.isChecked(), true);
  assert.deepEqual(writes, [{ botId: bot.id, convKey: bot.defaultConvKey }, { botId: bot.id, convKey: "bot:dm" }, { botId: null }]);
});

test("手机首次打开直接展示目录，空的授权列表隐藏全部个人引擎选项", async t => {
  const { page } = await fixture(t, 320, "light");
  const reads = [];
  page.on("request", r => { if (r.url().includes("/api/")) reads.push(r.url()); });
  await page.evaluate(async () => {
    await (await import("/state.js")).ui.settings.close();
    localStorage.removeItem("aim.settingsTab");
    await (await import("/settings/index.js")).openSettings();
  });
  const search = page.getByRole("searchbox");
  await search.fill("Codex 默认权限");
  await page.getByText("没有匹配项，试试其他关键词。").waitFor();
  assert.deepEqual(reads, []);
  await page.goBack();
  await page.locator(".settings-view").waitFor({ state: "detached" });
  await page.goForward();
  await search.waitFor();
  await search.fill("记忆同步");
  await search.press("Enter");
  await page.waitForURL("**/#settings/memory-sync");
  await page.getByRole("button", { name: "前往配置实例通道" }).waitFor();
  assert.equal(await page.locator(".settings-body").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
});

test("配对成功但新通道未授权记忆时，禁止自动改选已有中转", async t => {
  const { page } = await fixture(t, 390, "light");
  const old = { id: "old", name: "已授权", url: "https://old.test" };
  const link = { id: "new", name: "仅笔记库", url: "https://notes.test", scopes: ["memo-sync"], usedBy: [] };
  let starts = 0;
  await page.route("**/api/account/memory/sync", r => r.fulfill({ json: { mode: "off", conflicts: [], availableLinks: [old] } }));
  await page.route("**/api/account/memory/sync/connect", r => { starts++; return r.fulfill({ json: {} }); });
  await page.route("**/api/account/links", r => r.fulfill({ json: r.request().method() === "POST" ? { link }
    : { selfName: "本机", availableScopes: [], inbound: [], outbound: [{ ...old, scopes: ["memory-sync"], usedBy: [] }] } }));
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("memory/sync"));
  await page.getByRole("button", { name: "管理实例通道" }).click();
  await page.locator("summary").filter({ hasText: "连接新实例" }).click();
  await page.getByLabel("实例地址").fill(link.url);
  await page.getByLabel("对方实例配对码").fill("test-code");
  await page.getByRole("button", { name: "连接实例", exact: true }).click();
  await page.getByText(/新通道尚未授权记忆同步/).waitFor();
  const target = page.getByLabel("选择实例通道");
  assert.equal(await target.inputValue(), "");
  assert.equal(await target.evaluate(el => el.checkValidity()), false);
  await page.getByRole("button", { name: "开始同步" }).click();
  assert.equal(starts, 0);
});

test("个人默认提交失败可重试，切换引擎或去管理工具前均保护草稿", async t => {
  const { page } = await fixture(t, 320, "light");
  const prefs = { skills: null, mcp: [], machineSkills: false };
  const data = { agents: { codex: prefs, claude: prefs }, skills: [], mcp: [], memoLibraries: [{ id: "notes", name: "笔记", access: "read" }] };
  const writes = [];
  await page.route("**/api/agents/defaults", r => {
    if (r.request().method() === "PUT") {
      writes.push(r.request().postDataJSON());
      if (writes.length === 1) return r.fulfill({ status: 400, json: { error: "保存未成功" } });
    }
    return r.fulfill({ json: data });
  });
  await page.evaluate(async () => {
    const { S } = await import("/state.js");
    S.agents = [{ id: "codex", enabled: true }, { id: "claude", enabled: true }];
    await (await import("/settings/index.js")).openSettings("defaults/codex-memos");
  });
  await page.getByLabel("笔记", { exact: true }).selectOption("write");
  const save = page.getByRole("button", { name: "保存 Codex 默认设置" });
  await save.click();
  await page.getByText("保存未成功", { exact: true }).waitFor();
  await page.getByLabel("选择引擎", { exact: true }).selectOption("claude");
  const cancel = page.locator(".confirm-dialog").getByRole("button", { name: "取消", exact: true });
  await cancel.click();
  await page.getByRole("button", { name: "管理技能" }).click();
  await cancel.click();
  assert.equal(await page.getByLabel("笔记", { exact: true }).inputValue(), "write");
  await save.click();
  await page.waitForFunction(() => !document.querySelector("[data-dirty]"));
  await page.getByLabel("Codex 技能").selectOption("pick");
  await save.click();
  await page.waitForFunction(() => !document.querySelector("[data-dirty]"));
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[1], writes[0]);
  assert.deepEqual(writes[1].agents.codex.memoAccess, { notes: "write" });
  assert.equal(writes[1].agents.codex.skills, null);
  assert.deepEqual(writes[2].agents.codex.skills, []);
  assert.ok(!("memoAccess" in writes[2].agents.codex));
  assert.equal(await page.locator(".settings-body").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
});

test("旧组名、中文书签和额度入口按权限解析，成员无法借旧组内记忆打开管理配置", async t => {
  for (const role of ["member", "admin"]) {
    const { page } = await fixture(t, 1280, "light", role);
    const reads = [];
    page.on("request", r => { if (r.url().endsWith("/api/config")) reads.push(r.url()); });
    const open = name => page.evaluate(async name => (await import("/settings/index.js")).openSettings(name), name);
    await page.evaluate(() => {
      localStorage.setItem("aim.settingsGroup.助手", "skills");
      localStorage.setItem("aim.settingsGroup.连接", "network");
    });
    await open(encodeURIComponent("助手"));
    await page.waitForURL("**/#settings/skills");
    await open(encodeURIComponent("设备通知"));
    await page.waitForURL("**/#settings/notifications");
    await open("engines/quota");
    await page.waitForURL("**/#settings/quota");
    await page.locator("#quota-compact-settings").waitFor({ state: "attached" });
    assert.equal(await page.locator(".settings-scope").innerText(), "当前浏览器");
    assert.equal(await page.getByRole("button", { name: "额度查询", exact: true }).count(), role === "admin" ? 1 : 0);
    assert.deepEqual(reads, []);
    if (role === "admin") {
      await page.getByRole("button", { name: "额度查询", exact: true }).click();
      await page.getByRole("button", { name: "保存额度设置" }).waitFor();
      assert.equal(await page.locator(".settings-scope").innerText(), "本实例");
    }
    await page.route("**/api/account/weixin", r => r.fulfill({ json: { linked: false } }));
    await open("连接");
    await page.waitForURL(role === "admin" ? "**/#settings/network" : "**/#settings/weixin");
    assert.equal(reads.length, role === "admin" ? 1 : 0);
  }
});

test("允许名单失败时仍可编辑会话规则，重试保留工作区，空时长不会当成零提交", async t => {
  const { page } = await fixture(t, 390, "light", "admin");
  const writes = [];
  await page.route("**/api/config", route => {
    if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { workspaceRoot: "/demo", sessionTtlMs: 3600000, approvalTimeoutMs: 60000, web: {} } });
  });
  await page.route("**/api/bootstrap", r => r.fulfill({ json: { agents: [], bots: [] } }));
  let attempt = 0;
  await page.route("**/api/claude/allowlist", r => r.fulfill(++attempt === 1
    ? { status: 503, json: { error: "加载失败" } } : { json: ["Edit:/demo"] }));
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("sessions"));
  const root = page.locator("input[data-section=workspace]");
  await root.fill("/draft");
  await page.getByRole("button", { name: "重试" }).click();
  assert.equal(await page.getByLabel("Claude 总是允许名单").inputValue(), "Edit:/demo");
  assert.equal(await root.inputValue(), "/draft");
  const ttl = page.getByRole("spinbutton", { name: /闲置/ });
  const save = page.getByRole("button", { name: "保存会话设置" });
  await ttl.fill("");
  await save.click();
  assert.equal(await ttl.evaluate(el => el.matches(":invalid") && document.activeElement === el), true);
  assert.deepEqual(writes, []);
  await ttl.fill("0");
  await save.click();
  await page.waitForFunction(() => !document.querySelector(".settings-page [data-dirty]"));
  assert.deepEqual(writes, [{ workspaceRoot: "/draft", sessionTtlMs: 0 }]);
});

test("快速切换用量周期时较慢的旧请求不能覆盖新周期", async t => {
  const { page } = await fixture(t, 320, "dark");
  let first = true;
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  await page.route("**/api/usage?*", async r => {
    if (first) {
      first = false;
      await wait;
      return r.fulfill({ status: 503, json: { error: "先前月份请求已过期" } });
    }
    return r.fulfill({ json: { rows: [] } });
  });
  const opening = page.evaluate(async () => (await import("/settings/index.js")).openSettings("usage"));
  await page.getByRole("button", { name: "按年" }).click();
  await page.locator(".us-empty").waitFor();
  release();
  await opening;
  assert.equal(await page.locator(".usage-stats [aria-pressed=true]").textContent(), "按年");
  assert.equal(await page.locator(".usage-stats [role=alert]").count(), 0);
  assert.equal(await page.locator(".us-empty").count(), 1);
});

test("记忆筛选、置顶与取消编辑不会覆盖其他草稿", async t => {
  const { page } = await fixture(t, 390, "light");
  const add = page.getByLabel("添加记忆", { exact: true });
  const filter = page.getByPlaceholder("筛选记住的事");
  const editor = page.getByLabel("编辑记忆", { exact: true });
  await add.fill("未提交的新条目");
  await page.locator(".memory-text").first().click();
  await editor.fill("正在编辑的草稿");
  await filter.fill("条目 30");
  assert.equal(await editor.inputValue(), "正在编辑的草稿");
  await page.locator(".memory-item").filter({ hasText: "条目 30" }).getByRole("button", { name: "更多操作" }).click();
  await page.locator(".menu").getByRole("button", { name: "置顶", exact: true }).click();
  await page.getByText(/已置顶/).first().waitFor();
  assert.equal(await editor.inputValue(), "正在编辑的草稿");
  await page.locator(".memory-item").getByRole("button", { name: "取消" }).click();
  assert.equal(await add.inputValue(), "未提交的新条目");
  assert.equal(await editor.count(), 0);
});

test("生成连入配对码不会清空正在填写的对端地址", async t => {
  const { page } = await fixture(t, 390, "light");
  await page.route("**/api/account/links", r => r.fulfill({ json: {
    selfName: "本机", availableScopes: [{ id: "memory-sync", label: "记忆同步" }], outbound: [], inbound: [],
  } }));
  await page.route("**/api/account/links/invite", r => r.fulfill({ json: { code: "test-only", scopes: ["memory-sync"] } }));
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("links"));
  const address = page.getByPlaceholder("https://loft.example.com");
  await address.fill("https://second.example.com");
  await page.getByRole("button", { name: "生成配对码" }).click();
  assert.equal(await page.getByLabel("一次性配对码", { exact: true }).inputValue(), "test-only");
  assert.equal(await address.inputValue(), "https://second.example.com");
  assert.equal(await page.locator("form[data-dirty]").count(), 1);
});

test("服务器编辑标题跟随输入，移动后保留展开，保存授权会处理尚未添加的地址", async t => {
  const { page } = await fixture(t, 320, "dark", "admin");
  const writes = [];
  const servers = { selfIcon: "", selfName: "", list: [{ id: "a", name: "家庭", icon: "", url: "https://home.example.com" }], embedders: [] };
  await page.route("**/api/config", r => {
    if (r.request().method() === "PUT") {
      writes.push(r.request().postDataJSON());
      Object.assign(servers, writes.at(-1).servers);
    }
    return r.fulfill({ json: { servers, web: {} } });
  });
  await page.route("**/api/bootstrap", r => r.fulfill({ json: { agents: [], bots: [] } }));
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("servers"));
  await page.getByRole("button", { name: "添加服务器" }).click();
  await page.locator(".srv-edit[open]").getByLabel("服务器名称").fill("工作");
  await page.getByRole("button", { name: "上移服务器" }).click();
  assert.equal(await page.locator(".srv-edit").first().locator("summary").innerText(), "工作");
  assert.equal(await page.locator(".srv-edit").first().evaluate(el => el.open), true);
  await page.getByLabel("允许嵌入的地址").fill("work.example.com");
  await page.getByRole("button", { name: "保存嵌入授权" }).click();
  await page.getByText("https://work.example.com", { exact: true }).waitFor();
  assert.deepEqual(writes, [{ servers: { embedders: ["https://work.example.com"] } }]);
  assert.equal(await page.locator(".srv-edit[open]").getByLabel("服务器名称").inputValue(), "工作");
});

test("记忆开关立即更新手动整理按钮，并保留自我介绍草稿", async t => {
  const { page, mem } = await fixture(t, 320, "dark");
  await page.route("**/api/account/memory", r => {
    if (r.request().method() === "PUT") Object.assign(mem, r.request().postDataJSON());
    return r.fulfill({ json: mem });
  });
  await page.getByRole("button", { name: "记忆偏好", exact: true }).click();
  const enabled = page.getByRole("checkbox", { name: "开启", exact: true });
  const draft = page.locator('[data-section="about"] textarea');
  await draft.fill("未提交的自我介绍");
  for (const value of [false, true]) {
    await enabled.setChecked(value);
    await page.waitForFunction(() => !document.querySelector(".settings-page h4 input[type=checkbox]").disabled);
    assert.equal(mem.enabled, value);
    for (const name of ["现在整理", "现在整顿"]) {
      assert.equal(await page.getByRole("button", { name, exact: true }).isEnabled(), value);
    }
    assert.equal(await draft.inputValue(), "未提交的自我介绍");
  }
});

test("命令加载失败时禁止覆盖现有配置，原地重试成功后才能编辑", async t => {
  const { page } = await fixture(t, 390, "light", "admin");
  let calls = 0;
  await page.route("**/api/agents/claude/commands", r => r.fulfill(++calls === 1
    ? { status: 503, json: { error: "暂时读不到命令" } }
    : { json: { commands: [{ name: "help", source: "agent-loft" }] } }));
  await page.evaluate(async () => (await import("/settings/index.js")).openSettings("commands/claude"));
  const add = page.getByRole("button", { name: "添加命令" });
  assert.equal(await add.isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "恢复默认" }).isDisabled(), true);
  await page.getByRole("button", { name: "重试" }).click();
  await page.getByRole("checkbox", { name: "显示 /help" }).waitFor();
  assert.equal(await add.isEnabled(), true);
});
