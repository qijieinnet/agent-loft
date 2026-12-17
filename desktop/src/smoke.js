// 冒烟测试：npm run smoke（AGENT_LOFT_DESKTOP_SMOKE=1 electron .）
//
// 用临时配置目录启动，检查自己的几个界面真的画得出来、没有脚本报错：
// 首次启动向导 → 点「只连接其他服务器」→ 设置页的各个区块 → 用量汇总 → 菜单栏面板。
// 这些界面是普通脚本拼的，没有类型检查，改坏了只会表现成「一片空白、点什么都没反应」。
import { app, BaseWindow, Menu, powerMonitor, screen, webContents } from "electron";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { metricBars } from "./metric-selection.js";
import { quotaBars, renderQuotaImage, renderQuotaImages } from "./tray-image.js";
import { probe, refreshMetrics } from "./servers.js";
import { hidePopover, metricDetailForTest, setTrayQuota, trayStateForTest } from "./tray.js";

export const smoke = process.env.AGENT_LOFT_DESKTOP_SMOKE === "1";

const errors = [];

/** 在任何窗口创建之前调用：配置目录换成临时的，开始收集所有页面的报错 */
export function prepareSmoke() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-loft-smoke-"));
  app.setPath("userData", path.join(tmp, "desktop"));
  // 本机服务端检测指向一个空目录，别连到这台机器上真在跑的 agent-loft
  process.env.AGENT_LOFT_HOME = path.join(tmp, "server");
  app.on("web-contents-created", (_e, wc) => {
    const name = () => path.basename(wc.getURL()) || "页面";
    wc.on("console-message", (event) => {
      if (event.level === "error") errors.push(`[${name()}] ${event.message}`);
    });
    wc.on("preload-error", (_e2, file, err) => errors.push(`[${name()}] preload ${file}: ${err.message}`));
    wc.on("render-process-gone", (_e2, d) => errors.push(`[${name()}] 渲染进程退出：${d.reason}`));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await Promise.resolve()
      .then(check)
      .catch(() => null);
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`等不到：${what}`);
}

/** 界面上不该出现的东西：null、undefined、[object …]、NaN */
function junkIn(text) {
  return /.{0,20}(\bnull\b|\bundefined\b|\[object [^\]]*\]|\bNaN\b).{0,20}/.exec(text)?.[0] ?? null;
}

/** @param {{ openPopover: (show?: boolean) => Electron.WebContents }} hooks */
export async function runSmoke({ openPopover }) {
  const fail = (msg) => {
    console.error(`冒烟测试失败：${msg}`);
    for (const e of errors) console.error(`  ${e}`);
    app.exit(1);
  };
  setTimeout(() => fail("超时"), 90_000).unref();
  try {
    const shell = await until(() => webContents.getAllWebContents().find((w) => w.getURL().endsWith("shell/index.html")), "侧栏页面");
    const js = (code) => shell.executeJavaScript(code);
    const isMac = process.platform === "darwin";
    const clickMenu = (id) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById(id);
      if (!item || !item.enabled || !item.visible) throw new Error(`系统菜单入口不可用：${id}`);
      item.click();
    };

    await until(() => js(`document.querySelectorAll(".choice").length === 2`), "首次启动向导的两个选项");
    await js(`[...document.querySelectorAll(".choice")].find((b) => b.textContent.includes("只连接其他服务器")).click()`);
    // 「只连接其他服务器」之后弹出添加服务器的弹窗：真的填一遍（地址连不上也没关系，要看的是画出来的东西）
    await until(() => js(`!!(document.getElementById("d-url") && document.querySelectorAll(".emoji-btn").length > 10)`), "添加服务器弹窗");
    let junk = junkIn(await js(`document.querySelector(".dialog").innerText`));
    if (junk) return fail(`添加服务器弹窗里有渲染残渣：「${junk}」`);
    await js(`(() => {
      document.querySelector('.emoji-btn[data-emoji="🚀"]').click();
      const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event("input")); };
      set("d-url", "127.0.0.1:9");
      set("d-name", "冒烟测试");
      document.querySelector(".dialog").requestSubmit();
    })()`);
    await until(() => js(`!document.querySelector(".dialog")`), "弹窗提交后关闭").catch(async (err) => {
      throw new Error(`${err.message}（弹窗里的错误：${await js(`document.querySelector(".dialog .error-text")?.textContent`)}）`);
    });
    await until(() => js(`document.getElementById("panel").innerText.includes("冒烟测试")`), "服务器列表里的新服务器");
    if (!(await js(`[...document.querySelectorAll("#servers .tab")].some((t) => t.textContent.includes("🚀") && t.textContent.includes("冒烟测试"))`))) return fail("顶栏没有显示选的图标 🚀 和名称");
    junk = junkIn(await js(`document.getElementById("panel").innerText`));
    if (junk) return fail(`设置页（有服务器时）里有渲染残渣：「${junk}」`);

    // 防休眠开关：画得出来，点了能存上（新服务器连不上时面板显示的是出错页，先切回设置页）
    await js(`window.loft.call("manage")`);
    await until(() => js(`!!document.getElementById("p-keepAwake")`), "「不休眠」开关");
    await js(`document.getElementById("p-keepAwake").click()`);
    await until(() => js(`window.loft.state().then((s) => s.prefs.keepAwake === true)`), "「不休眠」设置保存");
    // 防休眠模式：切到定时休眠（只有 macOS 有），时段列表画得出来，加一个时段能存上；最后切回跟随系统
    if (process.platform === "darwin") {
      await js(`[...document.querySelectorAll("#panel .pick button")].find((b) => b.textContent === "定时休眠").click()`);
      await until(() => js(`document.querySelectorAll(".sleep-window").length === 1 && !!document.getElementById("p-sleepRequireLocked")`), "定时休眠的时段列表");
      await js(`document.querySelector(".add-window").click()`);
      await until(() => js(`window.loft.state().then((s) => s.prefs.sleepWindows.length === 2)`), "添加休眠时段");
      if (!(await js(`window.loft.state().then((s) => !!s.awake && typeof s.awake.keeping === "boolean")`))) return fail("状态里没有防休眠信息");
      await js(`window.loft.call("setPref", "awakeMode", "system")`);
    }

    // 拖动排序：再加两台，用真的鼠标事件在设置页列表里竖着拖、在顶栏里横着拖
    await js(`window.loft.call("addServer", "排序二", "127.0.0.1:10", null, "🐢").then(() => window.loft.call("addServer", "排序三", "127.0.0.1:11", null, "🦊"))`);
    await js(`window.loft.call("manage")`);
    await until(() => js(`document.querySelectorAll(".server-list > .server-item").length === 3 && document.querySelectorAll("#servers .tab").length === 3`), "三台服务器");
    const names = () => js(`window.loft.state().then((s) => s.servers.map((x) => x.name).join(","))`);
    const center = (sel) => js(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    const drag = async ([x0, y0], [x1, y1], wc = shell, beforeDrop) => {
      wc.sendInputEvent({ type: "mouseDown", x: Math.round(x0), y: Math.round(y0), button: "left", clickCount: 1 });
      for (let i = 1; i <= 12; i++) {
        const x = Math.round(x0 + ((x1 - x0) * i) / 12);
        const y = Math.round(y0 + ((y1 - y0) * i) / 12);
        wc.sendInputEvent({ type: "mouseMove", x, y, modifiers: ["leftButtonDown"] });
        await sleep(16);
      }
      await beforeDrop?.();
      wc.sendInputEvent({ type: "mouseUp", x: Math.round(x1), y: Math.round(y1), button: "left", clickCount: 1 });
      await sleep(300);
    };
    // 第一行（名字上按住）拖到最后一行下半截
    await drag(await center(".server-list > .server-item:nth-child(1) .name"), await center(".server-list > .server-item:nth-child(3) .sub"));
    await until(async () => (await names()) === "排序二,排序三,冒烟测试", `列表拖动后的顺序（现在是 ${await names()}）`, 3000);
    // 顶栏：最后一个标签拖到最前面
    const [tx, ty] = await center("#servers .tab:nth-child(3)");
    const [fx] = await center("#servers .tab:nth-child(1)");
    await drag([tx, ty], [fx - 30, ty]);
    await until(async () => (await names()) === "冒烟测试,排序二,排序三", `顶栏拖动后的顺序（现在是 ${await names()}）`, 3000);
    // 拖完不能顺带算一次点击：还停在设置页，没有切到被拖的那台
    if (!(await js(`window.loft.state().then((s) => s.managing)`))) return fail("顶栏拖完被当成了点击，切走了设置页");
    // 页面上的顺序和存下来的一致
    const shown = await js(`[...document.querySelectorAll("#servers .tab .name")].map((n) => n.textContent).join(",")`);
    if (shown !== (await names())) return fail(`顶栏显示的顺序 ${shown} 和保存的 ${await names()} 不一致`);
    // 不拖、只点一下标签：照常切换服务器
    const [cx, cy] = await center("#servers .tab:nth-child(2)");
    shell.sendInputEvent({ type: "mouseDown", x: Math.round(cx), y: Math.round(cy), button: "left", clickCount: 1 });
    shell.sendInputEvent({ type: "mouseUp", x: Math.round(cx), y: Math.round(cy), button: "left", clickCount: 1 });
    await until(() => js(`window.loft.state().then((s) => !s.managing && s.servers.find((x) => x.id === s.activeId)?.name === "排序二")`), "点标签切换到「排序二」", 3000);
    await js(`window.loft.call("manage")`);

    // macOS 的顶栏只留服务器标签，用量汇总、设置从系统菜单打开；其他平台仍用按钮。
    if (isMac && !(await js(`["usage", "settings"].every((id) => document.getElementById(id).getClientRects().length === 0)`))) {
      return fail("macOS 顶栏仍然显示用量汇总或设置按钮");
    }
    // 三台都连不上，注明哪几台没算进去；翻到上个月也正常。
    if (isMac) clickMenu("usage-summary");
    else await js(`document.getElementById("usage").click()`);
    await until(() => js(`document.querySelector(".usage-stats")?.innerText.includes("没算进去")`), "用量汇总页");
    if (!(await js(`window.loft.state().then((s) => s.managing && s.panel === "usage")`))) return fail("用量汇总菜单没有切换面板");
    if (!isMac && !(await js(`document.getElementById("usage").classList.contains("on") && !document.getElementById("settings").classList.contains("on")`))) {
      return fail("用量汇总打开了，顶栏的用量按钮没有亮");
    }
    await js(`document.querySelector('.us-nav [aria-label="上一个"]').click()`);
    await until(() => js(`document.querySelector(".usage-stats")?.innerText.includes("没算进去")`), "用量汇总翻到上个月");
    junk = junkIn(await js(`document.getElementById("panel").innerText`));
    if (junk) return fail(`用量汇总里有渲染残渣：「${junk}」`);
    // 系统菜单里的服务器选项能从汇总页切回服务器；其他平台再点用量按钮返回。
    if (isMac) {
      const name = await js(`window.loft.state().then((s) => s.servers.find((x) => x.id === s.activeId).name)`);
      const item = Menu.getApplicationMenu()?.items.find((m) => m.label === "服务器")?.submenu?.items.find((m) => m.label === name);
      if (!item) return fail("系统菜单中没有当前服务器");
      item.click();
    } else await js(`document.getElementById("usage").click()`);
    await until(() => js(`window.loft.state().then((s) => !s.managing && !!s.activeId)`), "再点用量按钮回到服务器", 3000);
    // 设置菜单（macOS）或设置按钮（其他平台）打开桌面端设置。
    if (isMac) clickMenu("desktop-settings");
    else await js(`document.getElementById("settings").click()`);
    await until(
      () => js(`window.loft.state().then((s) => s.managing && s.panel === "manage" && !!document.getElementById("p-keepAwake"))`),
      "打开桌面端设置",
      3000,
    );

    // 苹果应用（只有 macOS）：默认没连接，「连接」按钮和签名方式画得出来
    if (isMac) {
      await until(() => js(`document.getElementById("panel").innerText.includes("苹果应用")`), "苹果日历设置区块");
      if (!(await js(`window.loft.state().then((s) => s.apple && s.apple.installed === false)`))) return fail("苹果日历默认应该是没连接");
      if (!(await js(`[...document.querySelectorAll("#panel .pick button")].some((b) => b.textContent.includes("本机证书"))`))) return fail("苹果日历区块没有签名方式选项");
    }

    const pop = openPopover();
    await until(() => pop.executeJavaScript(`document.body.innerText.includes("冒烟测试")`), "菜单栏面板里的服务器");
    junk = junkIn(await pop.executeJavaScript("document.body.innerText"));
    if (junk) return fail(`菜单栏面板里有渲染残渣：「${junk}」`);

    {
      const servers = [{
        id: "qnap",
        status: "online",
        isAdmin: true,
        metrics: {
          cpu: { percent: 34.2, cores: 8, loadAvg: [1.2, 0.9, 0.7] },
          memory: { percent: 62.5, usedBytes: 10 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
          disk: { percent: 81.0, availableBytes: 120 * 1024 ** 3 },
          process: { rssBytes: 256 * 1024 ** 2 },
        },
        quotas: [
          { agent: "codex", windows: [{ short: "7d", percent: 2 }] },
          { agent: "claude", windows: [{ short: "5h", percent: 20 }, { short: "7d", percent: 45 }] },
          { agent: "agy", windows: [
            { id: "3p-weekly", short: "3P 7d", percent: 30 },
            { id: "gemini-5h", short: "G 5h", percent: 10 },
            { id: "gemini-weekly", short: "G 7d", percent: 25 },
          ] },
        ],
      }];
      const codexOnly = quotaBars(servers, ["qnap:codex"]);
      if (codexOnly.length !== 1 || codexOnly[0].ring !== 98) return fail("只有周额度时应显示剩余 98% 的 Codex 圆环");
      const allBars = quotaBars(servers, ["qnap:codex", "qnap:claude", "qnap:agy:3p-weekly", "qnap:agy:gemini-5h", "qnap:agy:gemini-weekly"]);
      if (allBars.length !== 4 || allBars[1].top !== 80 || allBars[1].bottom !== 55 || allBars[2].top !== 90 || allBars[3].ring !== 70) {
        return fail(`菜单栏额度圆环分组或顺序不对：${JSON.stringify(allBars)}`);
      }
      const resBars = metricBars(servers, ["qnap:cpu", "qnap:mem", "qnap:disk"]);
      if (resBars.length !== 3 || resBars[0].ring !== 34 || resBars[1].ring !== 63 || resBars[2].ring !== 81) {
        return fail(`菜单栏设备资源圆环数值不对：${JSON.stringify(resBars)}`);
      }
      const combinedBars = [...allBars, ...resBars];
      const image = await renderQuotaImage(combinedBars);
      if (!image || image.isEmpty()) return fail("菜单栏圆环和设备资源图标没有画出来");
      const splitImages = await renderQuotaImages(combinedBars);
      if (!splitImages || splitImages.length !== combinedBars.length || splitImages.some((img) => !img || img.isEmpty() || img.getSize().width !== 18 || img.getSize().height !== 22)) {
        return fail("菜单栏独立圆环图标尺寸不对（应为每项 18×22 pt）");
      }
      // 固定外圈，确认三种中心图标不同。
      const centers = await renderQuotaImages(resBars.map(b => ({ ...b, ring: 50 })));
      if (!centers || new Set(centers.map(img => img.toDataURL())).size !== 3) return fail("设备资源中心图标无法区分");
      if (isMac) {
        const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
        await setTrayQuota(servers, ["qnap:codex", "qnap:claude"], "remaining", ["qnap:cpu"]);
        const three = trayStateForTest();
        if (three.hasDefault || three.items.length !== 3) return fail(`应渲染 3 个独立菜单栏图标（额度 + 设备资源），实际：${JSON.stringify(three)}`);
        if (new Set(three.items.map((x) => x.guid)).size !== 3 || three.items.some((x) => !uuidRe.test(x.guid || ""))) {
          return fail(`独立菜单栏图标 GUID 不合法：${JSON.stringify(three.items)}`);
        }
        await setTrayQuota(servers, [], "remaining", ["qnap:cpu"]);
        const metricOnly = trayStateForTest();
        if (metricOnly.hasDefault || metricOnly.items.length !== 1 || metricOnly.items[0].key !== '["metric","qnap","cpu"]') {
          return fail(`只留设备资源项时应仅保留设备资源图标，实际：${JSON.stringify(metricOnly)}`);
        }
        await setTrayQuota(servers, ["qnap:codex"], "remaining");
        const one = trayStateForTest();
        if (one.hasDefault || one.items.length !== 1 || one.items[0].key !== '["qnap","codex",""]') {
          return fail(`只选额度时应只保留额度图标，实际：${JSON.stringify(one)}`);
        }
        await setTrayQuota(servers, [], "remaining", []);
        const back = trayStateForTest();
        if (!back.hasDefault || back.items.length !== 0 || !uuidRe.test(back.defaultGuid || "")) {
          return fail(`清空额度和设备资源项后应恢复默认图标，实际：${JSON.stringify(back)}`);
        }
      }
    }

    // 冷启动：页面先连一个还没监听的端口，服务稍后启动，应该自动恢复并挂回窗口。
    let signedIn = false;
    let role = "member";
    let metricRequests = 0;
    let metricStatus = 200;
    let minimalMetrics = false;
    const delayed = http.createServer((req, res) => {
      if (req.url === "/api/me") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ authed: signedIn, ...(signedIn ? { user: { id: "u1", name: "smoke", role } } : {}) }));
      } else if (req.url === "/api/system/metrics") {
        metricRequests++;
        if (metricStatus !== 200) {
          res.writeHead(metricStatus);
          return res.end();
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          at: Date.now(),
          hostname: "smoke-host",
          platform: "darwin",
          arch: "arm64",
          cpu: { percent: 28.4, cores: 8, model: "Smoke CPU", loadAvg: [1.2, 0.8, 0.5] },
          memory: { percent: 75, usedBytes: 12 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, availableBytes: 6.2 * 1024 ** 3, source: "vm_stat" },
          disk: { path: "/tmp", percent: 90, usedBytes: 180 * 1024 ** 3, totalBytes: 200 * 1024 ** 3, availableBytes: 20 * 1024 ** 3 },
          process: { rssBytes: 180 * 1024 ** 2, heapUsedBytes: 60 * 1024 ** 2, uptimeSec: 120 },
          ...(minimalMetrics ? { cpu: { percent: 19, cores: 8, loadAvg: null }, disk: null, process: null } : {}),
          history: [],
        }));
      } else if (req.url.startsWith("/api/")) {
        res.setHeader("Content-Type", "application/json");
        const windows = ["G 5h", "G 7d", "3P 5h", "3P 7d"].map((short, i) => ({ short, label: short, id: String(i), percent: i * 10 }));
        res.end(JSON.stringify({ quotas: [{ agent: "agy", label: "Antigravity", windows }] }));
      } else {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end('<!doctype html><meta charset="utf-8"><title>启动重试测试</title><p>服务端已启动</p>');
      }
    });
    await new Promise((resolve, reject) => delayed.once("error", reject).listen(0, "127.0.0.1", resolve));
    const delayedPort = delayed.address().port;
    await new Promise((resolve) => delayed.close(resolve));
    const delayedUrl = `http://127.0.0.1:${delayedPort}`;
    const delayedId = await js(`window.loft.call("addServer", "启动重试测试", ${JSON.stringify(delayedUrl)})`);
    const connection = () => js(`window.loft.state().then((s) => s.servers.find((x) => x.id === ${JSON.stringify(delayedId)}))`);
    await until(() => js(`document.getElementById("panel").innerText.includes("正在连接「启动重试测试」")`), "服务未启动时的连接中提示");
    await sleep(2500); // 至少经历一次真正的 ERR_CONNECTION_REFUSED 和自动重试。
    const waiting = await connection();
    if (!waiting.connecting || waiting.loadFailed || waiting.status === "offline") return fail("服务启动前提前显示了连接失败");
    await new Promise((resolve, reject) => delayed.once("error", reject).listen(delayedPort, "127.0.0.1", resolve));
    await until(async () => {
      const s = await connection();
      return !s.connecting && !s.loadFailed && s.status === "login";
    }, "服务启动后自动连接成功");
    const loaded = webContents.getAllWebContents().find((wc) => wc.getURL() === `${delayedUrl}/`);
    if (!loaded || !(await loaded.executeJavaScript('document.body.innerText.includes("服务端已启动")'))) return fail("自动重试后没有加载服务端页面");
    if (!BaseWindow.getAllWindows().some((w) => w.contentView.children.some((v) => v.webContents === loaded))) return fail("自动重试成功后页面没有显示在窗口里");
    // 在真实窗口之间拖动同一个已加载的服务器，页面内存和原生视图都要保留。
    const containing = wc => BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === wc));
    const original = containing(shell);
    const area = screen.getPrimaryDisplay().workArea;
    original.setBounds({ x: area.x, y: area.y, width: 780, height: 510 });
    const page = original.contentView.children.find(v => v.webContents === loaded);
    shell.setBackgroundThrottling(false);
    await sleep(250);
    for (const zoom of [1.5, 0.8, 0.5, 1]) {
      shell.setZoomFactor(zoom);
      await until(async () => {
        const [width, bottom, left] = await js('[innerWidth, document.querySelector(".topbar").getBoundingClientRect().bottom, document.querySelector("#servers").getBoundingClientRect().left]');
        const bounds = page.getBounds();
        return Math.abs(width * zoom - bounds.width) < 2 && Math.round(bottom * zoom) === bounds.y &&
          bounds.y >= 32 && (!isMac || Math.round(left * zoom) === 86);
      }, `缩放 ${zoom} 时标签栏与服务页面、窗口按钮互不遮挡`, 3000);
    }
    await loaded.executeJavaScript(`document.body.append(document.createElement("textarea"));
      document.querySelector("textarea").value = "保留草稿";`);
    const detachedShell = () => webContents.getAllWebContents().find(w => w !== shell && w.getURL().endsWith("shell/index.html"));
    const split = async () => {
      const start = await center(`#servers .tab[data-id="${delayedId}"]`);
      await drag(start, [start[0], 190]);
      const other = await until(detachedShell, "拖出标签栏生成新窗口", 5000);
      await until(() => other.executeJavaScript('document.querySelectorAll("#servers .tab").length === 1'), "独立窗口只显示被拖出的标签");
      if (containing(loaded) !== containing(other) || !(await js('document.querySelectorAll("#servers .tab").length === 3'))) {
        return fail("拆分后标签或服务器页面归属错误");
      }
      return other;
    };
    await sleep(250);
    const other = await split();
    const detached = containing(other);
    const menuServers = () => Menu.getApplicationMenu().items.find(m => m.label === "服务器").submenu.items;
    const firstShortcut = () => menuServers().find(m => m.accelerator === "CmdOrCtrl+1")?.label;
    await until(() => firstShortcut() === "启动重试测试", "分窗数字快捷键指向本窗口第一个标签", 3000);
    // CI 中分窗可能没有系统焦点，避免 pointermove 被合并到松手之后。
    other.setBackgroundThrottling(false);
    detached.setBounds({ x: area.x + 32, y: area.y + 100, width: 780, height: 500 });
    await js('window.loft.call("manage")');
    if (firstShortcut() !== "冒烟测试") return fail("切回原窗口后数字快捷键未恢复");
    if (!(await js('document.querySelectorAll(".server-list > .server-item").length === 4')) ||
        await other.executeJavaScript('window.loft.state().then(s => s.managing)')) return fail("多窗口设置页未独立或遗漏服务器");
    await other.executeJavaScript('window.loft.call("manage")');
    if (containing(loaded)) return fail("切到设置页后仍挂着服务器页面");
    await pop.executeJavaScript(`window.loft.call("open", "${delayedId}", "smoke")`);
    await until(() => detached.isVisible() && containing(loaded) === detached, "托盘入口定位到独立窗口", 2500);
    const from = detached.getContentBounds();
    const to = original.getContentBounds();
    shell.setZoomFactor(1.5);
    await until(async () => {
      // innerWidth 先变化，resize 回调再计算原生窗口按钮的留白。等布局稳定后测量落点。
      const [width, left] = await js('[innerWidth, document.querySelector("#servers").getBoundingClientRect().left]');
      return Math.abs(width * 1.5 - to.width) < 2 && (!isMac || Math.round(left * 1.5) === 86);
    }, "目标窗口放大到 150%", 3000);
    if (other.getZoomFactor() !== 1) return fail("缩放目标窗口时影响了源窗口");
    const start = await other.executeJavaScript(`(() => {
      const r = document.querySelector("#servers .tab").getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    })()`);
    const left = await js('document.querySelector("#servers .tab:nth-child(2)").getBoundingClientRect().left');
    // y=50 在放大到 150% 后才属于标签栏。
    const destination = [to.x - from.x + left * 1.5, to.y - from.y + 50];
    const marker = () => until(() => js(`(() => {
      const line = document.querySelector(".tab-marker");
      return !line.hidden && Math.abs(parseFloat(line.style.left) - ${left}) < 1;
    })()`), "目标窗口第二个标签前显示插入线", 2500);
    await drag(start, destination, other, async () => {
      await marker();
      const move = ([x, y]) => other.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y), modifiers: ["leftButtonDown"] });
      move(start);
      await until(() => js('document.querySelector(".tab-marker").hidden'), "拖回源窗口后清除插入线", 2500);
      move(destination);
      await marker();
      other.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      other.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      await until(() => js('document.querySelector(".tab-marker").hidden'), "Esc 取消拖动", 2500);
    });
    if (containing(loaded) !== detached) return fail("取消拖动后页面归属发生了变化");
    await drag(start, destination, other, marker);
    await until(() => other.isDestroyed() && containing(loaded) === original, "拖回后关闭空窗口并恢复页面");
    await until(() => js(`document.querySelector("#servers .tab:nth-child(2).active")?.dataset.id === "${delayedId}"`), "拖回后在第二个位置激活标签，当前顺序 " + await names(), 3000);
    shell.setZoomFactor(1);
    await until(() => page.getBounds().y === 40, "合并后恢复缩放", 3000);
    const again = await split();
    // 在松手前关闭目标窗口，迟到的 mouseUp 不应再拆出一个新窗口。
    const target = containing(again);
    target.setPosition(area.x, area.y);
    original.setPosition(area.x, area.y + 100);
    await js('window.loft.call("manage")');
    const offset = target.getContentBounds().y - original.getContentBounds().y;
    await drag(await center("#servers .tab"), [180, offset + 20], shell, async () => {
      await until(() => again.executeJavaScript('!document.querySelector(".tab-marker").hidden'), "拖动时命中待关闭的分窗", 3000);
      target.close();
      await until(() => again.isDestroyed(), "松手前关闭目标窗口", 3000);
    });
    await until(() => js('document.querySelectorAll("#servers .tab").length === 4'), "取消后标签自动归回", 3000);
    if (detachedShell()) return fail("关闭拖动目标后意外弹出了新窗口");

    // 截取右键菜单，执行实际的菜单项，避免原生弹出菜单阻塞 CI。
    const chooseTabMenu = async (id, label) => {
      const popup = Menu.prototype.popup;
      let menu;
      try {
        Menu.prototype.popup = function () { menu = this; };
        await js(`window.loft.call("tabMenu", "${id}")`);
      } finally {
        Menu.prototype.popup = popup;
      }
      const action = menu?.items.find(item => item.label === label);
      if (!action?.enabled) throw new Error("找不到标签菜单项 " + label);
      action.click();
    };
    await chooseTabMenu(delayedId, "移到新窗口");
    const multi = await until(detachedShell, "右键移到新窗口");
    await until(() => multi.executeJavaScript('document.querySelectorAll("#servers .tab").length === 1'), "标签菜单创建分窗");
    await chooseTabMenu(await js('document.querySelector("#servers .tab").dataset.id'), "移到窗口「启动重试测试」");
    await until(() => multi.executeJavaScript('document.querySelectorAll("#servers .tab").length === 2'), "分窗中有两个标签");
    await multi.executeJavaScript(`window.loft.call("select", "${delayedId}")`);
    containing(multi).close();
    await until(() => multi.isDestroyed() && js('document.querySelectorAll("#servers .tab").length === 4'), "关闭多标签分窗后全部归回");
    await js(`window.loft.call("select", "${delayedId}")`);
    if (containing(loaded) !== original || !(await loaded.executeJavaScript('document.querySelector("textarea")?.value === "保留草稿"'))) return fail("跨窗口移动时页面被重新加载");
    signedIn = true;
    await js('window.loft.call("refresh")');
    await until(() => pop.executeJavaScript('document.querySelectorAll(".quota-row").length === 4'), "菜单栏面板显示全部四个窗口");
    await js('window.loft.call("manage")');
    if (isMac) await until(() => js(`document.querySelector('.metric-picks input[value="${delayedId}:cpu"]')?.disabled`), "非管理员不能勾选设备资源");
    await js(`(() => {
      const input = document.getElementById("p-metricsRefreshSec");
      input.value = "3";
      input.dispatchEvent(new Event("change"));
    })()`);
    await until(() => js('window.loft.state().then(s => s.prefs.metricsRefreshSec === 3)'), "设备资源刷新间隔保存");
    role = "admin";
    await probe(delayedId);
    if (metricRequests) return fail("面板未打开且未勾选时不应自动拉取资源");
    openPopover(true);
    await until(() => pop.executeJavaScript('document.querySelectorAll(".metric-cell").length === 3 && !document.querySelector(".metric-details")'), "菜单栏面板显示紧凑设备资源条");
    if (!(await pop.executeJavaScript(`document.querySelector(".metric-cell.warn .pct")?.textContent === "75%" &&
        document.querySelector(".metric-cell.bad .pct")?.textContent === "90%"`))) return fail("资源告警色阈值不正确");
    await pop.executeJavaScript('document.querySelector(".metrics-bar").dispatchEvent(new MouseEvent("mouseenter"))');
    await until(() => {
      const d = metricDetailForTest();
      return d.visible && d.serverId === delayedId && !!d.webContents;
    }, "悬停设备资源条在旁弹出详情 Popover");
    const detailWc = metricDetailForTest().webContents;
    await until(() => detailWc.executeJavaScript('!!document.querySelector(".detail-card") && document.body.innerText.includes("RSS 180 MB")'), "侧边详情 Popover 渲染设备资源明细");
    const detail = await detailWc.executeJavaScript('document.querySelector(".detail-card").innerText');
    for (const text of ["28.4%", "8 核", "负载 1.2 / 0.8 / 0.5", "已用 12 GB / 16 GB", "可用 20 GB", "RSS 180 MB"]) {
      if (!detail.includes(text)) return fail(`侧边设备资源详情缺少「${text}」`);
    }
    await until(() => metricRequests >= 2, "面板展开期间定时拉取设备资源", 6000);
    // 只向 Electron 事件监听器发送模拟事件，不触发系统锁屏或休眠。
    const beforeLock = metricRequests;
    powerMonitor.emit("lock-screen");
    powerMonitor.emit("suspend");
    powerMonitor.emit("resume");
    await sleep(3300);
    if (metricRequests !== beforeLock) return fail("休眠恢复后仍锁屏时不应轮询");
    minimalMetrics = true;
    powerMonitor.emit("unlock-screen");
    await until(async () => {
      const cells = await pop.executeJavaScript('document.querySelectorAll(".metric-cell").length');
      const txt = await detailWc.executeJavaScript('document.querySelector(".detail-card")?.innerText || ""');
      return cells === 2 && !txt.includes("RSS") && txt.includes("19%");
    }, "解锁后立即恢复采样，缺少磁盘、负载和进程时隐藏对应明细", 2500);
    minimalMetrics = false;
    await pop.executeJavaScript('document.querySelector(".tool").click()');
    await until(() => pop.executeJavaScript('document.querySelectorAll(".metric-cell").length === 3'), "面板刷新按钮更新设备资源", 2500);
    hidePopover();
    if (metricDetailForTest().visible) return fail("主面板收起后侧边设备资源详情未联动隐藏");
    const count = metricRequests;
    await sleep(3300);
    if (metricRequests !== count) return fail("关闭面板后仍在空闲轮询");
    if (await js('!!document.querySelector("#toolbar-quota")')) return fail("窗口顶栏不应再显示额度按钮");
    if (isMac) {
      await js('window.loft.call("manage")');
      await until(() => js('!!document.querySelector(".quota-picks input")'), "菜单栏快捷额度设置");
      const pick = '[...document.querySelectorAll(".quota-picks label")].find(el => el.textContent === "Antigravity · 3P 7d").querySelector("input")';
      await js(pick + ".click()");
      await until(() => js('window.loft.state().then((s) => s.prefs.trayItems.includes("*:agy:3"))'), "勾选后保存到 trayItems");
      await js(pick + ".click()");
      await until(() => js('window.loft.state().then((s) => !s.prefs.trayItems.includes("*:agy:3"))'), "取消勾选后从 trayItems 移除");

      const metricKey = `${delayedId}:cpu`;
      const metricPick = `document.querySelector('.metric-picks input[value=${JSON.stringify(metricKey)}]')`;
      await until(() => js(`!!(${metricPick}) && !(${metricPick}).disabled`), "菜单栏设备资源设置项可用");
      await js(`(${metricPick}).click()`);
      await until(() => js(`window.loft.state().then((s) => s.prefs.trayMetricItems.includes(${JSON.stringify(metricKey)}))`), "勾选后保存到 trayMetricItems");
      await until(() => metricRequests > count && trayStateForTest().items.some(x => x.key === JSON.stringify(["metric", delayedId, "cpu"])), "面板关闭时常驻 CPU 圆环");
      metricStatus = 403;
      await refreshMetrics([delayedId]);
      await js(`(${metricPick}).click()`);
      await until(() => js(`window.loft.state().then((s) => !s.prefs.trayMetricItems.includes(${JSON.stringify(metricKey)}))`), "取消勾选后从 trayMetricItems 移除");
    }
    for (const [status, flag] of [[403, "metricsForbidden"], [404, "metricsUnsupported"]]) {
      metricStatus = status;
      await refreshMetrics([delayedId]);
      const before = metricRequests;
      await probe(delayedId);
      await refreshMetrics([delayedId]);
      const s = await connection();
      if (metricRequests !== before || !s[flag] || s.metrics || s.metricsAt) return fail(`HTTP ${status} 后未清空缓存或停止请求`);
      role = "member";
      await probe(delayedId);
      role = "admin";
      await probe(delayedId);
    }
    metricStatus = 200;
    await js('window.loft.call("refresh")');
    await until(async () => (await connection()).metrics?.cpu?.cores === 8, "手动刷新设备资源");
    metricStatus = 401;
    await refreshMetrics([delayedId]);
    const expired = await connection();
    if (expired.status !== "login" || expired.isAdmin || expired.metrics || expired.quotas) return fail("登录过期后未清理状态");
    delayed.close();

    await sleep(500);
    if (errors.length) return fail("界面里有脚本报错");
    console.log("冒烟测试通过：向导、设置页、标签分窗和合并、菜单栏图标和面板、资源轮询与权限、服务端冷启动重试都正常");
    app.exit(0);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
