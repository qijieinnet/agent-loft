// 冒烟测试：npm run smoke（AGENT_LOFT_DESKTOP_SMOKE=1 electron .）
//
// 用临时配置目录启动，验证无顶栏全窗口模式、首次向导、独立设置/用量窗口、⌘N 多开窗口、
// 服务端冷启动重试、菜单栏面板与设备资源轮询均正常渲染且无脚本报错。
import { app, BaseWindow, Menu, powerMonitor, webContents } from "electron";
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
    const fallbackWc = await until(
      () => webContents.getAllWebContents().find((w) => w.getURL().includes("shell/index.html?mode=fallback")),
      "主窗口兜底向导页",
    );
    const fb = (code) => fallbackWc.executeJavaScript(code);
    const isMac = process.platform === "darwin";
    const clickMenu = (id) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById(id);
      if (!item || !item.enabled || !item.visible) throw new Error(`系统菜单入口不可用：${id}`);
      item.click();
    };

    // 1. 首次启动向导：点「只连接其他服务器」添加一台服务器
    await until(() => fb(`document.querySelectorAll(".choice").length === 2`), "首次启动向导的两个选项");
    if (!(await fb(`document.getElementById("utility-nav").hidden`))) return fail("主窗口兜底页不应显示设置侧栏");
    await fb(`[...document.querySelectorAll(".choice")].find((b) => b.textContent.includes("只连接其他服务器")).click()`);
    await until(() => fb(`!!(document.getElementById("d-url") && document.querySelectorAll(".emoji-btn").length > 10)`), "添加服务器弹窗");
    let junk = junkIn(await fb(`document.querySelector(".dialog").innerText`));
    if (junk) return fail(`添加服务器弹窗里有渲染残渣：「${junk}」`);
    await fb(`(() => {
      document.querySelector('.emoji-btn[data-emoji="🚀"]').click();
      const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event("input")); };
      set("d-url", "127.0.0.1:9");
      set("d-name", "冒烟测试");
      document.querySelector(".dialog").requestSubmit();
    })()`);
    await until(() => fb(`!document.querySelector(".dialog")`), "弹窗提交后关闭");
    await until(() => fb(`document.getElementById("panel").innerText.includes("冒烟测试")`), "主窗口离线兜底页显示主入口名称");

    // 2. 通过系统菜单（⌘,）打开独立「桌面端设置」原生窗口
    clickMenu("desktop-settings");
    const utilWc = await until(
      () => webContents.getAllWebContents().find((w) => w.getURL().includes("shell/index.html?mode=utility")),
      "独立桌面端设置窗口",
    );
    const ut = (code) => utilWc.executeJavaScript(code);
    await until(() => ut(`!document.getElementById("utility-nav").hidden && document.querySelectorAll(".server-list > .server-item").length === 1`), "独立设置窗口渲染完成");
    junk = junkIn(await ut(`document.getElementById("panel").innerText`));
    if (junk) return fail(`设置窗口里有渲染残渣：「${junk}」`);

    // 切到「启动与休眠」测试防休眠开关
    await ut(`document.querySelector('.nav-item[data-tab="power"]').click()`);
    await until(() => ut(`!!document.getElementById("p-keepAwake")`), "启动与休眠页");
    await ut(`document.getElementById("p-keepAwake").click()`);
    await until(() => ut(`window.loft.state().then((s) => s.prefs.keepAwake === true)`), "「不休眠」设置保存");
    if (isMac) {
      await ut(`[...document.querySelectorAll("#panel .pick button")].find((b) => b.textContent === "定时休眠").click()`);
      await until(() => ut(`document.querySelectorAll(".sleep-window").length === 1 && !!document.getElementById("p-sleepRequireLocked")`), "定时休眠时段列表");
      await ut(`document.querySelector(".add-window").click()`);
      await until(() => ut(`window.loft.state().then((s) => s.prefs.sleepWindows.length === 2)`), "添加休眠时段");
      await ut(`window.loft.call("setPref", "awakeMode", "system")`);
    }

    // 切回「服务器」页添加更多服务器并测试拖动排序
    await ut(`document.querySelector('.nav-item[data-tab="servers"]').click()`);
    await ut(`window.loft.call("addServer", "排序二", "127.0.0.1:10", null, "🐢").then(() => window.loft.call("addServer", "排序三", "127.0.0.1:11", null, "🦊"))`);
    await until(() => ut(`document.querySelectorAll(".server-list > .server-item").length === 3`), "三台服务器");
    const names = () => ut(`window.loft.state().then((s) => s.servers.map((x) => x.name).join(","))`);
    const center = (sel) => ut(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    const drag = async ([x0, y0], [x1, y1], wc = utilWc) => {
      wc.sendInputEvent({ type: "mouseDown", x: Math.round(x0), y: Math.round(y0), button: "left", clickCount: 1 });
      for (let i = 1; i <= 12; i++) {
        const x = Math.round(x0 + ((x1 - x0) * i) / 12);
        const y = Math.round(y0 + ((y1 - y0) * i) / 12);
        wc.sendInputEvent({ type: "mouseMove", x, y, modifiers: ["leftButtonDown"] });
        await sleep(16);
      }
      wc.sendInputEvent({ type: "mouseUp", x: Math.round(x1), y: Math.round(y1), button: "left", clickCount: 1 });
      await sleep(300);
    };
    await drag(await center(".server-list > .server-item:nth-child(1) .name"), await center(".server-list > .server-item:nth-child(3) .sub"));
    await until(async () => (await names()) === "排序二,排序三,冒烟测试", `列表拖动后的顺序（现在是 ${await names()}）`, 3000);

    // 3. 切换到用量汇总（系统菜单 & 左侧导航）
    clickMenu("usage-summary");
    await until(() => ut(`document.querySelector(".usage-stats")?.innerText.includes("没算进去")`), "用量汇总页");
    if (!(await ut(`document.querySelector('.nav-item[data-tab="usage"]').classList.contains("on")`))) return fail("用量汇总导航未高亮");
    await ut(`document.querySelector('.us-nav [aria-label="上一个"]').click()`);
    await until(() => ut(`document.querySelector(".usage-stats")?.innerText.includes("没算进去")`), "用量汇总翻到上个月");
    junk = junkIn(await ut(`document.getElementById("panel").innerText`));
    if (junk) return fail(`用量汇总里有渲染残渣：「${junk}」`);

    // 切到苹果应用（仅 macOS）与更新与关于
    if (isMac) {
      await ut(`document.querySelector('.nav-item[data-tab="apple"]').click()`);
      await until(() => ut(`document.getElementById("panel").innerText.includes("苹果应用")`), "苹果应用设置页");
    }
    await ut(`document.querySelector('.nav-item[data-tab="about"]').click()`);
    await until(() => ut(`!!document.getElementById("update-card")`), "更新与关于页");

    // 4. 菜单栏面板与圆环图标渲染
    const pop = openPopover();
    await until(() => pop.executeJavaScript(`document.body.innerText.includes("冒烟测试")`), "菜单栏面板里的服务器");
    junk = junkIn(await pop.executeJavaScript("document.body.innerText"));
    if (junk) return fail(`菜单栏面板里有渲染残渣：「${junk}」`);

    {
      const demo = [{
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
        ],
      }];
      const allBars = [...quotaBars(demo, ["qnap:codex", "qnap:claude"]), ...metricBars(demo, ["qnap:cpu", "qnap:mem", "qnap:disk"])];
      const image = await renderQuotaImage(allBars);
      if (!image || image.isEmpty()) return fail("菜单栏圆环和设备资源图标没有画出来");
      const splitImages = await renderQuotaImages(allBars);
      if (!splitImages || splitImages.length !== allBars.length) return fail("菜单栏独立圆环数量不对");
      if (isMac) {
        await setTrayQuota(demo, ["qnap:codex"], "remaining", ["qnap:cpu"]);
        if (trayStateForTest().items.length !== 2) return fail("独立菜单栏图标数量不对");
        await setTrayQuota(demo, [], "remaining", []);
      }
    }

    // 5. 冷启动自动重试 + 全窗口占满（y=0 无顶栏）+ ⌘N 新开独立窗口 + 资源轮询与权限
    let signedIn = false;
    let role = "member";
    let metricRequests = 0;
    let metricStatus = 200;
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
    const delayedId = await ut(`window.loft.call("addServer", "启动重试测试", ${JSON.stringify(delayedUrl)})`);
    await ut(`window.loft.call("setPrimary", ${JSON.stringify(delayedId)})`);
    const connection = () => ut(`window.loft.state().then((s) => s.servers.find((x) => x.id === ${JSON.stringify(delayedId)}))`);
    await until(() => fb(`document.getElementById("panel").innerText.includes("正在连接「启动重试测试」")`), "服务未启动时的连接中提示");
    await sleep(2500);
    const waiting = await connection();
    if (!waiting.connecting || waiting.loadFailed || waiting.status === "offline") return fail("服务启动前提前显示了连接失败");
    await new Promise((resolve, reject) => delayed.once("error", reject).listen(delayedPort, "127.0.0.1", resolve));
    await until(async () => {
      const s = await connection();
      return !s.connecting && !s.loadFailed && s.status === "login";
    }, "服务启动后自动连接成功");

    const loaded = webContents.getAllWebContents().find((wc) => wc.getURL() === `${delayedUrl}/`);
    if (!loaded || !(await loaded.executeJavaScript('document.body.innerText.includes("服务端已启动")'))) return fail("自动重试后没有加载服务端页面");
    const hostWin = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === loaded));
    if (!hostWin) return fail("自动重试成功后页面没有挂进主窗口");
    const pageView = hostWin.contentView.children.find((v) => v.webContents === loaded);
    const pBounds = pageView.getBounds();
    const cBounds = hostWin.getContentBounds();
    if (pBounds.y !== 0 || pBounds.height !== cBounds.height || pBounds.width !== cBounds.width) {
      return fail(`全窗口 Web 视图未占满窗口：page=${JSON.stringify(pBounds)} content=${JSON.stringify(cBounds)}`);
    }
    // 验证 preload v6 能力暴露给页面
    const bridgeInfo = await loaded.executeJavaScript(`({
      v: window.agentLoftDesktop?.version,
      frameless: window.agentLoftDesktop?.frameless,
      webServers: window.agentLoftDesktop?.webServers,
    })`);
    if (bridgeInfo.v !== 6 || !bridgeInfo.frameless || !bridgeInfo.webServers) {
      return fail(`preload v6 能力不完整：${JSON.stringify(bridgeInfo)}`);
    }

    // 6. ⌘N 新开独立全窗口（共享 session、各自独立 WebContentsView，关闭后释放）
    const beforePages = webContents.getAllWebContents().filter((wc) => wc.getURL() === `${delayedUrl}/`).length;
    clickMenu("new-window");
    await until(
      () => webContents.getAllWebContents().filter((wc) => wc.getURL() === `${delayedUrl}/`).length === beforePages + 1,
      "⌘N 新开独立全窗口并加载主入口页面",
    );
    const secondPage = webContents.getAllWebContents().find((wc) => wc !== loaded && wc.getURL() === `${delayedUrl}/`);
    const secondWin = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === secondPage));
    if (!secondWin || secondWin === hostWin) return fail("⌘N 未生成独立窗口");
    secondWin.close();
    await until(() => secondWin.isDestroyed(), "关闭第二窗口");
    if (loaded.isDestroyed()) return fail("关闭第二窗口不应影响主窗口页面");

    // 7. 托盘资源轮询与权限隔离
    signedIn = true;
    role = "admin";
    await probe(delayedId);
    openPopover(true);
    await until(() => pop.executeJavaScript('document.querySelectorAll(".metric-cell").length === 3'), "菜单栏面板显示设备资源条");
    await pop.executeJavaScript('document.querySelector(".metrics-bar").dispatchEvent(new MouseEvent("mouseenter"))');
    await until(() => metricDetailForTest().visible && metricDetailForTest().serverId === delayedId, "悬停设备资源条弹出详情");
    hidePopover();
    if (metricDetailForTest().visible) return fail("主面板收起后详情未联动隐藏");
    const count = metricRequests;
    powerMonitor.emit("lock-screen");
    await sleep(1500);
    if (metricRequests !== count) return fail("锁屏后仍在轮询资源");
    powerMonitor.emit("unlock-screen");
    metricStatus = 401;
    await refreshMetrics([delayedId]);
    const expired = await connection();
    if (expired.status !== "login" || expired.isAdmin) return fail("登录过期后未清理状态");
    delayed.close();

    await sleep(400);
    if (errors.length) return fail("界面里有脚本报错");
    console.log("冒烟测试通过：无顶栏全窗口、preload v6、独立设置/用量窗、⌘N 多窗口、托盘与冷启动重试全部正常");
    app.exit(0);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}
