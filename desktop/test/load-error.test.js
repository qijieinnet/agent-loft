import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  attachLoadErrorHandler,
  describeLoadFailure,
  isLocalNetworkError,
  renderLoadErrorHtml,
} from "../src/load-error.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function mockWebContents(initialUrl = "") {
  const wc = new EventEmitter();
  let destroyed = false;
  let currentUrl = initialUrl;
  const loads = [];
  wc.isDestroyed = () => destroyed;
  wc.getURL = () => currentUrl;
  wc.loadURL = (target) => {
    loads.push(target);
    currentUrl = target;
    return Promise.resolve();
  };
  wc.destroy = () => {
    destroyed = true;
    wc.emit("destroyed");
  };
  return { wc, loads, setUrl: (u) => { currentUrl = u; } };
}

test("desktop/package.json configures NSLocalNetworkUsageDescription for macOS", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, "../package.json"), "utf8"));
  const desc = pkg?.build?.mac?.extendInfo?.NSLocalNetworkUsageDescription;
  assert.equal(typeof desc, "string");
  assert.ok(desc.trim().length > 0, "NSLocalNetworkUsageDescription 不能为空");
});

test("isLocalNetworkError detects macOS -109 / ERR_ADDRESS_UNREACHABLE only", () => {
  assert.equal(isLocalNetworkError({ code: -109, message: "ERR_ADDRESS_UNREACHABLE", platform: "darwin" }), true);
  assert.equal(isLocalNetworkError({ code: -109, message: "", platform: "darwin" }), true);
  assert.equal(isLocalNetworkError({ code: -1, message: "net::ERR_ADDRESS_UNREACHABLE", platform: "darwin" }), true);
  assert.equal(isLocalNetworkError({ code: -109, message: "ERR_ADDRESS_UNREACHABLE", platform: "win32" }), false);
  assert.equal(isLocalNetworkError({ code: -102, message: "ERR_CONNECTION_REFUSED", platform: "darwin" }), false);
});

test("describeLoadFailure gives local network guidance for macOS LAN -109 and generic guidance otherwise", () => {
  const lanMac = describeLoadFailure({
    code: -109,
    message: "net::ERR_ADDRESS_UNREACHABLE",
    url: "http://192.168.8.10:8800/?allow-embed=http%3A%2F%2F127.0.0.1%3A8800",
    platform: "darwin",
  });
  assert.equal(lanMac.localNetwork, true);
  assert.match(lanMac.title, /本地网络/);
  assert.deepEqual(lanMac.hintSteps, ["系统设置", "隐私与安全性", "本地网络", "开启 Agent Loft"]);

  const loopbackMac = describeLoadFailure({
    code: -109,
    message: "ERR_ADDRESS_UNREACHABLE",
    url: "http://127.0.0.1:8800/",
    platform: "darwin",
  });
  assert.equal(loopbackMac.localNetwork, false);

  const lanWin = describeLoadFailure({
    code: -109,
    message: "ERR_ADDRESS_UNREACHABLE",
    url: "http://192.168.8.10:8800/",
    platform: "win32",
  });
  assert.equal(lanWin.localNetwork, false);
  assert.equal(lanWin.title, "无法访问该地址");

  const refused = describeLoadFailure({ code: -102, message: "net::ERR_CONNECTION_REFUSED", url: "http://192.168.8.10:8800/", platform: "darwin" });
  assert.equal(refused.localNetwork, false);
  assert.equal(refused.title, "连接被拒绝");
});

test("renderLoadErrorHtml escapes untrusted inputs and includes macOS settings button only when localNetwork", () => {
  const html = renderLoadErrorHtml({
    url: 'http://192.168.1.2:8800/?x="><script>alert(1)</script>',
    code: -109,
    message: "net::ERR_ADDRESS_UNREACHABLE",
    platform: "darwin",
    kind: "auth-popup",
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /打开本地网络设置/);
  assert.match(html, /id="retry"/);
  assert.match(html, /id="close-win"/);

  const winHtml = renderLoadErrorHtml({
    url: "http://192.168.1.2:8800/",
    code: -109,
    message: "ERR_ADDRESS_UNREACHABLE",
    platform: "win32",
    kind: "server",
    serverName: "家里 NAS",
  });
  assert.doesNotMatch(winHtml, /打开本地网络设置/);
  assert.doesNotMatch(winHtml, /id="close-win"/);
  assert.match(winHtml, /连不上「家里 NAS」/);
});

test("attachLoadErrorHandler renders error page on did-fail-load, supports retry and opening settings", () => {
  const { wc, loads } = mockWebContents();
  let openedSettings = 0;
  const target = "http://192.168.8.20:8800/?allow-embed=http%3A%2F%2F127.0.0.1%3A8800";
  const handle = attachLoadErrorHandler(wc, {
    initialUrl: target,
    kind: "auth-popup",
    platform: "darwin",
    openLocalNetworkSettings: () => { openedSettings++; },
  });

  // 忽略子框架失败与 -3 取消导航
  wc.emit("did-fail-load", {}, -109, "ERR_ADDRESS_UNREACHABLE", target, false);
  wc.emit("did-fail-load", {}, -3, "ERR_ABORTED", target, true);
  assert.equal(loads.length, 0);

  // 主框架 -109 失败：渲染 data:text/html 可读错误页
  wc.emit("did-fail-load", {}, -109, "ERR_ADDRESS_UNREACHABLE", target, true);
  assert.equal(loads.length, 1);
  assert.ok(loads[0].startsWith("data:text/html;charset=utf-8,"));
  const decoded = decodeURIComponent(loads[0].slice("data:text/html;charset=utf-8,".length));
  assert.match(decoded, /本地网络/);
  assert.match(decoded, /-109 · ERR_ADDRESS_UNREACHABLE/);

  // 忽略 data: 页面自身失败，避免递归
  wc.emit("did-fail-load", {}, -1, "ERR_FAILED", loads[0], true);
  assert.equal(loads.length, 1);

  // 点击「打开本地网络设置」
  wc.emit("did-navigate-in-page", {}, `${loads[0]}#open-local-network-123`);
  assert.equal(openedSettings, 1);

  // 点击「重试」重新加载原目标 URL
  wc.emit("did-navigate-in-page", {}, `${loads[0]}#retry-456`);
  assert.equal(loads.length, 2);
  assert.equal(loads[1], target);

  // 加载成功后正常页面不能通过 hash 触发打开设置或重试
  wc.emit("did-finish-load");
  wc.emit("did-navigate-in-page", {}, `${target}#open-local-network-999`);
  wc.emit("did-navigate-in-page", {}, `${target}#retry-999`);
  assert.equal(openedSettings, 1);
  assert.equal(loads.length, 2);

  handle.dispose();
  wc.emit("did-fail-load", {}, -109, "ERR_ADDRESS_UNREACHABLE", target, true);
  assert.equal(loads.length, 2);
});
