// 浏览器回归：与 web-messages.browser.mjs 一样，通过环境变量指定 Playwright 和 Chromium。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

const { chromium } = await import(process.env.AGENT_LOFT_PLAYWRIGHT || "playwright-core");
const root = new URL("../", import.meta.url);
const vendor = {
  "/vendor/marked.js": "node_modules/marked/lib/marked.esm.js",
  "/vendor/purify.js": "node_modules/dompurify/dist/purify.es.mjs",
  "/vendor/hljs.js": "node_modules/@highlightjs/cdn-assets/es/highlight.min.js",
  "/vendor/hljs-light.css": "node_modules/@highlightjs/cdn-assets/styles/github.min.css",
  "/vendor/hljs-dark.css": "node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css",
};
const styles = (await fs.readFile(new URL("web/index.html", root), "utf8")).match(/<link[^>]+rel="stylesheet"[^>]*>/g).join("\n");

async function fixture(t, width, colorScheme = "light", tasks = [], taskTimeZone = "Asia/Hong_Kong") {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: "zh-CN", timezoneId: "UTC", deviceScaleFactor: 2, colorScheme, serviceWorkers: "block" });
  const calls = [];
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript(() => {
    window.WebSocket = class { readyState = 0; close() {} send() {} };
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) {
      calls.push({ path: url.pathname, method: route.request().method(), body: route.request().postDataJSON() });
      let data = { ok: true };
      if (url.pathname === "/api/me") data = { authed: true, user: { id: "u1", role: "admin" } };
      if (url.pathname === "/api/bootstrap") data = {
        user: { id: "u1", role: "admin" }, agents: [{ id: "claude", enabled: true, available: true }], bots: [], pending: [], conversations: [],
        taskTimeZone, workspaceRoot: "/tmp", quotaEnabled: false, sidebar: { recent: { next: null }, dirs: [] },
      };
      if (url.pathname === "/api/tasks/timezone") {
        taskTimeZone = route.request().postDataJSON().tz;
        data = { tz: taskTimeZone };
      }
      if (url.pathname === "/api/web-sessions") data = [];
      if (url.pathname === "/api/tasks" && route.request().method() === "GET") data = { tasks, tz: taskTimeZone };
      return route.fulfill({ json: data });
    }
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: `
      ${styles}<div id="app"></div><script type="module">
        import { boot } from '/views/layout.js';
        import { openTasks, openTaskForm } from '/views/tasks.js';
        window.openTaskForm = openTaskForm;
        await boot(); await openTasks(); window.booted = true;
      </script>` });
    try {
      return route.fulfill({ contentType: url.pathname.endsWith(".css") ? "text/css" : "text/javascript", body: await fs.readFile(new URL(vendor[url.pathname] ?? `web${url.pathname}`, root), "utf8") });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  await page.goto("https://host.example.test/#tasks");
  await page.waitForFunction(() => window.booted);
  return { page, calls };
}

test("UTC 浏览器使用保存的香港时区显示计划、历史和一次性任务表单", async (t) => {
  const at = Date.parse("2030-12-20T02:00Z");
  const { page, calls } = await fixture(t, 1280, "light", [{
    id: "t_tz", enabled: true, title: "时区检查", prompt: "提醒", agent: "claude",
    target: { kind: "dedicated" }, schedule: { kind: "once", at }, nextRunAt: at,
    runs: [{ at: at - 3600000, status: "notified" }],
  }]);
  assert.equal(calls.some((c) => c.path === "/api/tasks/timezone"), false);
  assert.match(await page.locator(".task-meta").textContent(), /下次 .*10:00/);
  assert.match(await page.locator(".task-run-at").first().textContent(), /09:00/);
  await page.locator(".task-title").click();
  const time = page.locator('input[type="datetime-local"]');
  assert.equal(await time.inputValue(), "2030-12-20T10:00");
  await time.fill("2030-12-20T11:30");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".overlay").waitFor({ state: "detached" });
  assert.deepEqual(calls.find((c) => c.method === "PATCH").body.schedule, { kind: "once", at: "2030-12-20T11:30" });
});

test("首次打开初始化时区，账号设置可切换到北京时间", async (t) => {
  const { page, calls } = await fixture(t, 390, "light", [], null);
  assert.deepEqual(calls.find((c) => c.path === "/api/tasks/timezone").body, { tz: "UTC", initialize: true });
  await page.evaluate(async () => {
    const { openSettings } = await import("/settings/index.js");
    await openSettings("account");
  });
  const zone = page.getByRole("combobox", { name: "定时任务时区" });
  await zone.selectOption("Asia/Shanghai", { timeout: 5000 });
  await page.getByRole("button", { name: "保存时区" }).click({ timeout: 5000 });
  await page.waitForFunction(() => document.querySelector(".tasks-head")?.textContent.includes("Asia/Shanghai"), null, { timeout: 5000 });
  assert.deepEqual(calls.filter((c) => c.path === "/api/tasks/timezone").at(-1).body, { tz: "Asia/Shanghai" });
});

for (const width of [1280, 390, 320]) {
  for (const colorScheme of ["light", "dark"]) {
    test(`${width}px ${colorScheme}：星期文字保持单行等宽，执行时刻独立排列`, async (t) => {
      const { page } = await fixture(t, width, colorScheme);
      await page.evaluate(() => window.openTaskForm({
        id: "preview", title: "ETF 投资跟踪", prompt: "查看关注的 ETF 最近 15 个交易日的价格和份额变化，整理走势图与简短摘要。",
        schedule: { kind: "weekly", days: [1, 3, 5], time: "08:00" },
        target: { kind: "dedicated" }, expert: "claude", notify: "always",
      }));
      const chips = page.getByRole("group", { name: "执行星期（可多选）" });
      await chips.scrollIntoViewIfNeeded();
      const geometry = await chips.locator("button").evaluateAll((buttons) => buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(button);
        const text = range.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, bottom: rect.bottom, right: rect.right, textX: text.x, textRight: text.right, lines: range.getClientRects().length };
      }));
      for (const button of geometry) {
        assert.equal(button.lines, 1, "周一至周日不能折成两行");
        assert.ok(Math.abs(button.width - geometry[0].width) < 1, "七个按钮等宽");
        assert.equal(button.y, geometry[0].y, "七个星期保持同一行");
        assert.ok(button.textX >= button.x && button.textRight <= button.right, "文字不能超出按钮");
        assert.ok(button.x >= 0 && button.right <= width, "按钮不能超出屏幕");
      }
      const clock = page.getByRole("textbox", { name: "执行时刻" });
      const clockBounds = await clock.boundingBox();
      assert.ok(clockBounds.y > geometry[0].bottom, "时间框排在星期下一行");
      await chips.getByRole("button", { name: "周日", exact: true }).focus();
      await page.keyboard.press("Space");
      assert.equal(await chips.getByRole("button", { name: "周日", exact: true }).getAttribute("aria-pressed"), "true");
      await page.keyboard.press("Space");
      if (process.env.AGENT_LOFT_UI_SCREENSHOTS) {
        await chips.getByRole("button", { name: "周日", exact: true }).blur();
        const dir = process.env.AGENT_LOFT_UI_SCREENSHOTS;
        await fs.mkdir(dir, { recursive: true });
        await page.locator(".task-weekly-controls").screenshot({ path: `${dir}/schedule-${width}-${colorScheme}.png` });
        await page.locator(".modal").screenshot({ path: `${dir}/form-${width}-${colorScheme}.png` });
      }
    });
  }
}

for (const width of [1280, 390]) {
  test(`${width}px：执行星期可多选，保存后编辑回填，空选择不提交`, async (t) => {
    const { page, calls } = await fixture(t, width);
    await page.evaluate(() => window.openTaskForm());
    const chips = page.getByRole("group", { name: "执行星期（可多选）" });
    assert.deepEqual(await chips.locator("button").allTextContents(), ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]);
    assert.equal(await chips.locator('[aria-pressed="true"]').count(), 7);
    await page.locator(".task-form textarea").fill("检查更新");
    for (const name of ["周二", "周四", "周六"]) await chips.getByRole("button", { name, exact: true }).click();
    await page.locator('.task-form input[type="time"]').fill("08:45");
    const bounds = await chips.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, "手机上星期选择不溢出");
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await page.locator(".overlay").waitFor({ state: "detached" });
    const created = calls.find((c) => c.path === "/api/tasks" && c.method === "POST");
    assert.deepEqual(created.body.schedule, { kind: "weekly", days: [1, 3, 5, 0], time: "08:45" });

    await page.evaluate((body) => window.openTaskForm({ ...body, id: "t1" }), created.body);
    assert.deepEqual(await chips.locator('[aria-pressed="true"]').allTextContents(), ["周一", "周三", "周五", "周日"]);
    assert.equal(await page.locator('.task-form input[type="time"]').inputValue(), "08:45");
    for (const name of ["周一", "周三", "周五", "周日"]) await chips.getByRole("button", { name, exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    assert.equal(calls.filter((c) => c.method === "PATCH").length, 0);
    assert.match(await page.locator(".toast").last().textContent(), /至少选择一个执行星期/);
    await chips.getByRole("button", { name: "周日", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.locator(".overlay").waitFor({ state: "detached" });
    assert.deepEqual(calls.find((c) => c.method === "PATCH").body.schedule, { kind: "weekly", days: [0], time: "08:45" });

    await page.evaluate(() => window.openTaskForm(null, { schedule: { kind: "weekdays", time: "18:00" } }));
    assert.deepEqual(await chips.locator('[aria-pressed="true"]').allTextContents(), ["周一", "周二", "周三", "周四", "周五"]);
    const freq = page.locator(".task-form select").first();
    await freq.selectOption("daily");
    assert.equal(await chips.locator('[aria-pressed="true"]').count(), 7);
    await freq.selectOption("once");
    assert.equal(await chips.count(), 0);
    await freq.selectOption("weekly");
    assert.equal(await chips.locator("button").count(), 7);
    assert.equal(await page.locator('.task-form input[type="time"]').inputValue(), "18:00");
  });
}

for (const width of [1280, 390]) {
  test(`${width}px：配置多时间重复执行（默认单时间、可添加删除、编辑回填、拒绝重复）`, async (t) => {
    const { page, calls } = await fixture(t, width);
    await page.evaluate(() => window.openTaskForm());
    const form = page.locator(".task-form");
    const chips = page.getByRole("group", { name: "执行星期（可多选）" });
    const timeInputs = form.locator('input[type="time"]');
    const addBtn = page.getByRole("button", { name: "添加时间" });

    // 默认只有一个时间，且不显示删除按钮
    assert.equal(await timeInputs.count(), 1);
    assert.equal(await form.locator(".task-time-remove").count(), 0);

    // 选每周一 08:00，再添加 09:00、10:00
    await form.locator("textarea").fill("每周一多时间巡检");
    for (const name of ["周二", "周三", "周四", "周五", "周六", "周日"]) {
      await chips.getByRole("button", { name, exact: true }).click();
    }
    await timeInputs.nth(0).fill("08:00");
    await addBtn.click();
    assert.equal(await timeInputs.count(), 2);
    assert.equal(await timeInputs.nth(1).inputValue(), "09:00");
    await addBtn.click();
    assert.equal(await timeInputs.count(), 3);
    assert.equal(await timeInputs.nth(2).inputValue(), "10:00");
    assert.equal(await form.locator(".task-time-remove").count(), 3);

    // 添加按钮在最后一个时间输入框下方，且不溢出屏幕
    const lastTimeBox = await timeInputs.nth(2).boundingBox();
    const addBtnBox = await addBtn.boundingBox();
    assert.ok(addBtnBox.y > lastTimeBox.y, "添加时间按钮排在时间配置下方");
    assert.ok(addBtnBox.x >= 0 && addBtnBox.x + addBtnBox.width <= width, "按钮不溢出视口");

    // 故意填入重复时间：阻止提交并提示
    await timeInputs.nth(2).fill("08:00");
    await page.getByRole("button", { name: "创建", exact: true }).click();
    assert.equal(calls.filter((c) => c.path === "/api/tasks" && c.method === "POST").length, 0);
    assert.match(await page.locator(".toast").last().textContent(), /不能重复/);

    // 改回 10:00 后正常创建
    await timeInputs.nth(2).fill("10:00");
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await page.locator(".overlay").waitFor({ state: "detached" });
    const created = calls.find((c) => c.path === "/api/tasks" && c.method === "POST");
    assert.deepEqual(created.body.schedule, { kind: "weekly", days: [1], time: "08:00", times: ["08:00", "09:00", "10:00"] });

    // 编辑回填全部三个时间，并可删到剩一个时间（退回单时间格式）
    await page.evaluate((body) => window.openTaskForm({ ...body, id: "t_multi" }), created.body);
    assert.equal(await timeInputs.count(), 3);
    assert.deepEqual(
      await timeInputs.evaluateAll((els) => els.map((el) => el.value)),
      ["08:00", "09:00", "10:00"],
    );
    await form.locator(".task-time-remove").nth(1).click();
    assert.deepEqual(
      await timeInputs.evaluateAll((els) => els.map((el) => el.value)),
      ["08:00", "10:00"],
    );
    await form.locator(".task-time-remove").nth(1).click();
    assert.equal(await timeInputs.count(), 1);
    assert.equal(await form.locator(".task-time-remove").count(), 0);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.locator(".overlay").waitFor({ state: "detached" });
    const patched = calls.find((c) => c.path === "/api/tasks/t_multi" && c.method === "PATCH");
    assert.deepEqual(patched.body.schedule, { kind: "weekly", days: [1], time: "08:00" });
  });
}

test("定时任务的对话：右上角更多里能编辑和立即运行，改完留在对话页", async (t) => {
  const task = {
    id: "t_conv", title: "ETF 投资跟踪", prompt: "查一下", schedule: { kind: "daily", time: "08:00" },
    target: { kind: "dedicated", key: "web:task" }, agent: "claude", notify: "smart", enabled: true, runs: [], freshContext: true,
  };
  const { page, calls } = await fixture(t, 1280, "light", [task]);
  const menuOf = (taskList) => page.evaluate(async (taskList) => {
    const { S } = await import("/state.js");
    const { renderTopbar } = await import("/views/topbar.js");
    S.view = null;
    S.current = "web:task";
    S.convs.set("web:task", { key: "web:task", agent: "claude", channel: "web", cwd: "/tmp", title: "ETF", ...(taskList ? { tasks: taskList } : {}) });
    renderTopbar();
    document.querySelector(".top-more").click();
    const labels = [...document.querySelectorAll(".top-menu .pop-item")].map((el) => el.textContent.trim());
    return labels;
  }, taskList);

  // 普通对话没有这两项
  const plain = await menuOf(undefined);
  assert.ok(!plain.includes("编辑定时任务") && !plain.includes("立即运行"));
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);

  // 发到聊天对话的任务也一样；绑了好几个时先选
  const many = await menuOf([{ id: "t_conv", title: "ETF 投资跟踪" }, { id: "t_b", title: "早报" }]);
  assert.ok(many.includes("定时任务（2 个）") && !many.includes("立即运行"));
  await page.locator(".top-menu .pop-item", { hasText: "定时任务（2 个）" }).click();
  await page.locator(".conv-task-row").first().waitFor();
  assert.equal(await page.locator(".conv-task-row").count(), 2);
  await page.locator(".modal .modal-head .icon-btn").click();

  const labels = await menuOf([{ id: "t_conv", title: "ETF 投资跟踪" }]);
  assert.ok(labels.includes("编辑定时任务") && labels.includes("立即运行"));

  await page.locator(".top-menu .pop-item", { hasText: "立即运行" }).click();
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("已开始运行"));
  assert.ok(calls.some((c) => c.path === "/api/tasks/t_conv/run" && c.method === "POST"));

  await page.locator(".top-more").click();
  await page.locator(".top-menu .pop-item", { hasText: "编辑定时任务" }).click();
  await page.locator(".task-form").waitFor();
  assert.equal(await page.locator(".task-form textarea").inputValue(), "查一下");
  assert.equal(await page.locator(".task-form .task-context").inputValue(), "fresh", "表单回填不携带上下文");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.locator(".overlay").waitFor({ state: "detached" });
  const patched = calls.find((c) => c.path === "/api/tasks/t_conv" && c.method === "PATCH");
  assert.equal(patched.body.freshContext, true);
  assert.equal(await page.evaluate(async () => (await import("/state.js")).S.view), null, "保存后还在对话页");
});

test("发到聊天对话的任务：表单和专用对话一致，专家目录只读，权限和上下文能改，改回携带要确认", async (t) => {
  const task = {
    id: "t_chat", title: "早报", prompt: "看看", schedule: { kind: "daily", time: "08:00" },
    target: { kind: "conv", key: "web:chat" }, agent: "claude", notify: "smart", enabled: true, runs: [], freshContext: true,
    convKey: "web:chat", convTitle: "在聊的", convPermission: "ask", convPermissionMax: "full", convExpert: { id: "claude", name: "Claude Code" }, convCwd: "/tmp/proj",
  };
  const { page, calls } = await fixture(t, 1280, "light", [task]);
  await page.evaluate(async (task) => {
    const { S } = await import("/state.js");
    S.convs.set("web:other", { key: "web:other", agent: "claude", channel: "web", cwd: "/tmp/other", title: "另一条", personal: true, activeAt: 1, permission: "edit", permissionMax: "edit", expert: { id: "claude", name: "Claude Code" } });
    S.convs.set("web:dedicated", { key: "web:dedicated", agent: "claude", channel: "web", cwd: "/tmp", title: "别的任务", personal: true, activeAt: 2, taskId: "t_x", permission: "ask", permissionMax: "full", expert: { id: "claude", name: "Claude Code" } });
    window.openTaskForm(task);
  }, task);
  const form = page.locator(".task-form");
  const options = await form.locator(".task-target option").allTextContents();
  assert.deepEqual(options, ["专用对话（第一次运行时新建，之后都发到这条）", "对话「在聊的」", "对话「另一条」"], "别的任务的专用对话不能选");
  assert.equal(await form.locator(".task-target").inputValue(), "web:chat");
  assert.equal(await form.locator(".task-context").inputValue(), "fresh");
  assert.match(await form.locator(".task-conv").textContent(), /Claude Code/);
  assert.match(await form.locator(".task-conv").textContent(), /proj/);
  assert.equal(await form.locator(".task-conv-permission").inputValue(), "ask");

  // 换一条对话：显示跟着换，权限上限按那条对话
  await form.locator(".task-target").selectOption("web:other");
  assert.deepEqual(await form.locator(".task-conv-permission option").evaluateAll((els) => els.map((el) => el.value)), ["ask", "edit"]);
  await form.locator(".task-target").selectOption("web:chat");

  // 改回携带：先确认，取消就不保存
  await form.locator(".task-context").selectOption("keep");
  await form.locator(".task-conv-permission").selectOption("edit");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("改回携带上下文？").waitFor();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(calls.filter((c) => c.method === "PATCH").length, 0);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "改回携带", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector(".task-form"));
  const patched = calls.find((c) => c.path === "/api/tasks/t_chat" && c.method === "PATCH");
  assert.deepEqual(patched.body.target, { kind: "conv", key: "web:chat" });
  assert.equal(patched.body.freshContext, false);
  assert.equal(patched.body.convPermission, "edit");
  assert.equal(patched.body.expert, undefined);

  // 新建：也能选已有对话
  await page.evaluate(() => window.openTaskForm());
  await page.locator(".task-form textarea").fill("新任务");
  await page.locator(".task-form .task-target").selectOption("web:other");
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector(".task-form"));
  assert.deepEqual(calls.find((c) => c.path === "/api/tasks" && c.method === "POST").body.target, { kind: "conv", key: "web:other" });
});

test("专用对话的任务也能改发到聊天对话；从不携带改回携带提示说的是运行记录", async (t) => {
  const task = {
    id: "t_d", title: "专用", prompt: "看看", schedule: { kind: "daily", time: "08:00" },
    target: { kind: "dedicated", key: "web:d" }, agent: "claude", notify: "smart", enabled: true, runs: [], freshContext: true, convKey: "web:d", convTitle: "专用",
  };
  const { page, calls } = await fixture(t, 390, "light", [task]);
  await page.evaluate(async (task) => {
    const { S } = await import("/state.js");
    S.convs.set("web:other", { key: "web:other", agent: "claude", channel: "web", cwd: "/tmp/other", title: "另一条", personal: true, activeAt: 1, permission: "ask", permissionMax: "ask", expert: { id: "claude", name: "Claude Code" } });
    window.openTaskForm(task);
  }, task);
  await page.locator(".task-form .task-context").selectOption("keep");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByText("之后只能接上最后一次运行的内容").waitFor();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.locator(".task-form .task-context").selectOption("fresh");
  await page.locator(".task-form .task-target").selectOption("web:other");
  assert.equal(await page.locator(".task-form .task-conv-permission").count(), 0, "只有一级可选时不给下拉框");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector(".task-form"));
  const patched = calls.find((c) => c.path === "/api/tasks/t_d" && c.method === "PATCH");
  assert.deepEqual(patched.body.target, { kind: "conv", key: "web:other" });
  assert.equal(patched.body.freshContext, true);
});
