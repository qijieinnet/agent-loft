import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-device-control-"));
process.env.AGENT_LOFT_HOME = home;
fs.mkdirSync(path.join(home, "data"), { recursive: true });

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
loadConfig();
const users = await import("../src/core/users.js");
const dc = await import("../src/core/device-control.js");
const builtin = await import("../src/core/builtin-agents.js");
const experts = await import("../src/core/experts.js");
const mcp = await import("../src/core/mcp.js");

const admin = users.createUser({ name: "boss", password: "boss-password", role: "admin" });
const alice = users.createUser({ name: "alice", password: "alice-password", role: "member" });

after(async () => {
  const { closeMcpHub } = await import("../src/core/mcp-hub.js");
  await closeMcpHub();
  dc._setDeviceControlDepsForTest();
  fs.rmSync(home, { recursive: true, force: true });
});

test("默认配置：浏览器与桌面控制均默认关闭且调用前询问", () => {
  const cfg = config();
  assert.deepEqual(cfg.deviceControl.browser, { enabled: false, path: "", ask: true });
  assert.deepEqual(cfg.deviceControl.desktop, { enabled: false, path: "", ask: true });
});

test("成员权限：管理员默认全开，成员默认关闭且可独立授权浏览器或桌面控制", () => {
  assert.equal(users.canUseDeviceBrowser(users.getUser(admin.id)), true);
  assert.equal(users.canUseDeviceDesktop(users.getUser(admin.id)), true);
  assert.equal(users.canUseDeviceBrowser(users.getUser(alice.id)), false);
  assert.equal(users.canUseDeviceDesktop(users.getUser(alice.id)), false);

  users.updateUser(alice.id, { deviceBrowser: true });
  assert.equal(users.canUseDeviceBrowser(users.getUser(alice.id)), true);
  assert.equal(users.canUseDeviceDesktop(users.getUser(alice.id)), false);

  users.updateUser(alice.id, { deviceDesktop: true });
  assert.equal(users.canUseDeviceDesktop(users.getUser(alice.id)), true);

  users.updateUser(alice.id, { disabled: true });
  assert.equal(users.canUseDeviceBrowser(users.getUser(alice.id)), false);
  assert.equal(users.canUseDeviceDesktop(users.getUser(alice.id)), false);

  users.updateUser(alice.id, { disabled: false, deviceBrowser: false, deviceDesktop: false });
  assert.equal(users.canUseDeviceBrowser(users.getUser(alice.id)), false);
  assert.equal(users.canUseDeviceDesktop(users.getUser(alice.id)), false);
});

test("保留 MCP 名不能被自定义 MCP 占用", () => {
  assert.throws(
    () => mcp.createMcp(admin.id, { name: dc.DEVICE_BROWSER_MCP_NAME, type: "http", url: "https://example.com" }),
    /自己用的名字/,
  );
  assert.throws(
    () => mcp.createMcp(admin.id, { name: dc.DEVICE_DESKTOP_MCP_NAME, type: "http", url: "https://example.com" }),
    /自己用的名字/,
  );
});

test("会话自动注入：按全局开关、成员权限、引擎类型与专家权限精确生效", () => {
  dc._setDeviceControlDepsForTest({
    resolveBinary: (id) => (id === "browser" ? "/mock/bin/agent-browser" : "/mock/bin/cua-driver"),
  });

  // 默认关闭时不注入
  assert.deepEqual(dc.resolvedDeviceControlMcp(admin.id).mcp, {});

  // 全局开启浏览器与桌面控制
  const next = structuredClone(config());
  next.deviceControl.browser.enabled = true;
  next.deviceControl.browser.ask = true;
  next.deviceControl.desktop.enabled = true;
  next.deviceControl.desktop.ask = false;
  saveConfig(next);

  // 管理员内置引擎（claude / codex / agy 等）同时注入浏览器与桌面 MCP
  const adminClaude = builtin.resolveBuiltinMcp(admin.id, "claude");
  assert.equal(adminClaude.mcp[dc.DEVICE_BROWSER_MCP_NAME]?.type, "stdio");
  assert.equal(adminClaude.mcp[dc.DEVICE_DESKTOP_MCP_NAME]?.type, "stdio");
  assert.equal(adminClaude.ask.includes(dc.DEVICE_BROWSER_MCP_NAME), true);
  assert.equal(adminClaude.ask.includes(dc.DEVICE_DESKTOP_MCP_NAME), false);

  // TRAE 不挂外部 MCP，但获得浏览器 CLI 提示；ask=true 时仅 permission=ask 才注入，只读模式不给提示
  const adminTrae = builtin.resolveBuiltinMcp(admin.id, "trae");
  assert.equal(dc.DEVICE_BROWSER_MCP_NAME in adminTrae.mcp, false);
  assert.equal(dc.traeDeviceBrowserPrompt(admin.id, { permission: "full" }), undefined, "browser.ask=true 时 full 模式不绕过确认");
  const traeAskPrompt = dc.traeDeviceBrowserPrompt(admin.id, { permission: "ask" });
  assert.match(traeAskPrompt ?? "", /\/mock\/bin\/agent-browser/);
  assert.match(traeAskPrompt ?? "", new RegExp(dc.browserUserSession(admin.id)));
  assert.equal(dc.traeDeviceBrowserPrompt(admin.id, { readOnly: true, permission: "ask" }), undefined);

  // 未授权成员不注入任何设备控制
  assert.deepEqual(dc.resolvedDeviceControlMcp(alice.id).mcp, {});
  assert.equal(dc.traeDeviceBrowserPrompt(alice.id, { permission: "ask" }), undefined);

  // 给成员仅开通浏览器控制
  users.updateUser(alice.id, { deviceBrowser: true });
  const aliceMcp = builtin.resolveBuiltinMcp(alice.id, "codex");
  assert.equal(dc.DEVICE_BROWSER_MCP_NAME in aliceMcp.mcp, true);
  assert.equal(dc.DEVICE_DESKTOP_MCP_NAME in aliceMcp.mcp, false);
  assert.match(dc.traeDeviceBrowserPrompt(alice.id, { permission: "ask" }) ?? "", /agent-browser/);

  // 自定义专家：仅 exec 权限注入，web / read / edit 不注入
  const webExpert = experts.createExpert(admin.id, { name: "纯联网", engine: "claude", access: "web", prompt: "hi" });
  const execExpert = experts.createExpert(admin.id, { name: "可跑命令", engine: "claude", access: "exec", prompt: "hi" });
  const webRt = experts.expertRuntime(webExpert, () => "");
  const execRt = experts.expertRuntime(execExpert, () => "");
  assert.equal(dc.DEVICE_BROWSER_MCP_NAME in webRt.mcp, false);
  assert.equal(dc.DEVICE_DESKTOP_MCP_NAME in webRt.mcp, false);
  assert.equal(dc.DEVICE_BROWSER_MCP_NAME in execRt.mcp, true);
  assert.equal(dc.DEVICE_DESKTOP_MCP_NAME in execRt.mcp, true);

  // 还原配置
  const reset = structuredClone(config());
  reset.deviceControl.browser.enabled = false;
  reset.deviceControl.desktop.enabled = false;
  saveConfig(reset);
  users.updateUser(alice.id, { deviceBrowser: false, deviceDesktop: false });
});

test("按需安装与卸载生命周期：安装自动启用，卸载关闭并清理状态", async () => {
  let installed = false;
  dc._setDeviceControlDepsForTest({
    probe: async (id) =>
      installed
        ? {
            installed: true,
            managed: true,
            binaryPath: `/mock/${id}`,
            version: "1.2.3",
            doctor: { ok: true, summary: "环境就绪", details: ["ok"] },
          }
        : { installed: false, managed: false },
    install: async (_id, report) => {
      report("下载中…", "downloading\n");
      installed = true;
    },
    uninstall: async () => {
      installed = false;
    },
  });

  const before = await dc.getDeviceToolStatus("browser", true);
  assert.equal(before.installed, false);
  assert.equal(before.enabled, false);

  await dc.startDeviceToolInstall("browser", { autoEnable: true });
  // 等待异步安装任务完成
  for (let i = 0; i < 30; i++) {
    const st = await dc.getDeviceToolStatus("browser", false);
    if (!st.busy) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const afterInstall = await dc.getDeviceToolStatus("browser", false);
  assert.equal(afterInstall.busy, false);
  assert.equal(afterInstall.installed, true);
  assert.equal(afterInstall.ready, true);
  assert.equal(afterInstall.enabled, true);
  assert.equal(afterInstall.version, "1.2.3");

  const afterUninstall = await dc.uninstallDeviceTool("browser");
  assert.equal(afterUninstall.installed, false);
  assert.equal(afterUninstall.enabled, false);
});

test("cua-driver GitHub Release 资产匹配正确忽略校验文件、macOS 优先 cli 包并解析正式校验清单", () => {
  const assets = [
    { name: "cua-driver-rs-0.5.0-darwin-arm64.tar.gz.sha256", browser_download_url: "https://example.com/sha" },
    { name: "cua-driver-rs-0.5.0-darwin-arm64-binary.tar.gz", browser_download_url: "https://example.com/mac-bin" },
    { name: "cua-driver-rs-0.5.0-darwin-arm64-cli.tar.gz", browser_download_url: "https://example.com/mac-cli" },
    { name: "cua-driver-rs-0.5.0-linux-x86_64-binary.tar.gz", browser_download_url: "https://example.com/linux-x64" },
    { name: "cua-driver-rs-0.5.0-linux-arm64-binary.tar.gz", browser_download_url: "https://example.com/linux-arm64" },
    { name: "cua-driver-rs-0.5.0-windows-x86_64.zip", browser_download_url: "https://example.com/win-x64" },
  ];
  assert.equal(dc.matchCuaReleaseAsset(assets, "darwin", "arm64")?.browser_download_url, "https://example.com/mac-cli");
  assert.equal(dc.matchCuaReleaseAsset(assets, "linux", "x64")?.browser_download_url, "https://example.com/linux-x64");
  assert.equal(dc.matchCuaReleaseAsset(assets, "linux", "arm64")?.browser_download_url, "https://example.com/linux-arm64");
  assert.equal(dc.matchCuaReleaseAsset(assets, "win32", "x64")?.browser_download_url, "https://example.com/win-x64");

  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const manifest = `## SHA256 Checksums\n\`\`\`\n${hashA}  cua-driver-rs-0.5.0-linux-x86_64-binary.tar.gz\n${hashB} *cua-driver-rs-0.5.0-darwin-arm64-cli.tar.gz\n\`\`\`\n`;
  assert.equal(dc.parseExpectedSha256(manifest, "cua-driver-rs-0.5.0-darwin-arm64-cli.tar.gz", false), hashB);
  assert.throws(() => dc.parseExpectedSha256("not-a-valid-sha\n", "cua-driver-rs-0.5.0-darwin-arm64-cli.tar.gz", false), /未找到/);
});

test("cua-driver 稳定版筛选：放行标记为 prerelease 的正式版 tag，过滤 nightly/rc 并支持分页查找", async () => {
  const nightly = {
    tag_name: "nightly-cua-driver-rs-v0.86.1-nightly.20261225.123",
    draft: false,
    prerelease: true,
    assets: [
      { name: "cua-driver-rs-0.86.1-nightly.20261225.123-darwin-arm64-cli.tar.gz", browser_download_url: "https://example.com/nightly" },
      { name: "checksums.txt", browser_download_url: "https://example.com/nightly-sums" },
    ],
  };
  const rc = {
    tag_name: "cua-driver-rs-v0.86.1-rc.1",
    draft: false,
    prerelease: true,
    assets: [
      { name: "cua-driver-rs-0.86.1-rc.1-darwin-arm64-cli.tar.gz", browser_download_url: "https://example.com/rc" },
      { name: "checksums.txt", browser_download_url: "https://example.com/rc-sums" },
    ],
  };
  const sneakyNonPrereleases = [
    "cua-driver-rs-v0.86.1rc1",
    "cua-driver-rs-v0.86.1-preview.1",
    "cua-driver-rs-v0.86.1+nightly.1",
  ].map((tag_name) => ({
    tag_name,
    draft: false,
    prerelease: false,
    assets: [
      { name: "cua-driver-rs-0.86.1-darwin-arm64-cli.tar.gz", browser_download_url: "https://example.com/sneaky" },
      { name: "checksums.txt", browser_download_url: "https://example.com/sneaky-sums" },
    ],
  }));
  const stable = {
    tag_name: "cua-driver-rs-v0.86.0",
    draft: false,
    prerelease: true,
    assets: [
      { name: "python-sdk-checksums.txt", browser_download_url: "https://example.com/py-sums" },
      { name: "cua-driver-rs-0.86.0-darwin-arm64-cli.tar.gz.sigstore.json", browser_download_url: "https://example.com/sig" },
      { name: "cua-driver-rs-0.86.0-darwin-arm64-cli.tar.gz", browser_download_url: "https://example.com/stable-cli" },
      { name: "checksums.txt", browser_download_url: "https://example.com/stable-sums" },
    ],
  };
  const chosen = dc.selectCuaRelease([nightly, rc, ...sneakyNonPrereleases, stable], "darwin", "arm64");
  assert.equal(chosen.tag, "cua-driver-rs-v0.86.0");
  assert.equal(chosen.asset.name, "cua-driver-rs-0.86.0-darwin-arm64-cli.tar.gz");
  assert.equal(chosen.shaAsset.name, "checksums.txt");

  // 翻页查询：第一页满 100 条全是其他子包与 nightly，第二页命中正式版即停止
  const fetchedUrls: string[] = [];
  const otherRel = { tag_name: "cua-spaces-v0.45.14", draft: false, prerelease: false, assets: [] as { name: string; browser_download_url: string }[] };
  const page1 = [...Array.from({ length: 99 }, () => otherRel), nightly];
  const page2 = [otherRel, stable];
  const mockFetch = (async (url: string | URL) => {
    fetchedUrls.push(String(url));
    const data = fetchedUrls.length === 1 ? page1 : page2;
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const paged = await dc.fetchLatestCuaRelease("darwin", "arm64", mockFetch);
  assert.equal(paged.tag, "cua-driver-rs-v0.86.0");
  assert.equal(fetchedUrls.length, 2);
  assert.match(fetchedUrls[0]!, /per_page=100&page=1/);
  assert.match(fetchedUrls[1]!, /per_page=100&page=2/);
});

test("HTTP 接口：仅管理员可管理设备控制与成员授权，成员访问被拒", async (t) => {
  const { startWeb, stopWeb } = await import("../src/channels/web/server.js");
  const { createSession } = await import("../src/channels/web/auth.js");
  let installed = false;
  dc._setDeviceControlDepsForTest({
    probe: async (id) =>
      installed
        ? { installed: true, managed: true, binaryPath: `/mock/${id}`, version: "2.0.0", doctor: { ok: true, summary: "就绪", details: [] } }
        : { installed: false, managed: false },
    install: async () => {
      installed = true;
    },
    uninstall: async () => {
      installed = false;
    },
  });

  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  saveConfig({ ...structuredClone(config()), workspaceRoot: home, web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });
  await startWeb();
  t.after(() => stopWeb());

  const base = `http://127.0.0.1:${port}`;
  const adminCookie = `aim_session=${createSession(admin.id, "127.0.0.1", "test")}`;
  const memberCookie = `aim_session=${createSession(alice.id, "127.0.0.1", "test")}`;

  // 成员不可访问设备控制管理接口
  assert.equal((await fetch(`${base}/api/device-control`, { headers: { Cookie: memberCookie } })).status, 403);
  assert.equal(
    (await fetch(`${base}/api/device-control/browser/install`, { method: "POST", headers: { Cookie: memberCookie, Origin: base } })).status,
    403,
  );

  // 管理员拉取状态 & 一键安装并开启
  const st0 = (await (await fetch(`${base}/api/device-control`, { headers: { Cookie: adminCookie } })).json()) as Record<
    "browser" | "desktop",
    { installed: boolean; enabled: boolean; busy: boolean }
  >;
  assert.equal(st0.browser.installed, false);
  assert.equal(st0.browser.enabled, false);

  const instRes = await fetch(`${base}/api/device-control/browser/install`, {
    method: "POST",
    headers: { Cookie: adminCookie, Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ autoEnable: true }),
  });
  assert.equal(instRes.status, 202);
  for (let i = 0; i < 30; i++) {
    const cur = (await (await fetch(`${base}/api/device-control`, { headers: { Cookie: adminCookie } })).json()) as Record<
      "browser" | "desktop",
      { installed: boolean; enabled: boolean; busy: boolean }
    >;
    if (!cur.browser.busy) {
      assert.equal(cur.browser.installed, true);
      assert.equal(cur.browser.enabled, true);
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }

  // 管理员通过 /api/users/:id 为成员开通设备控制权限
  const patchRes = await fetch(`${base}/api/users/${alice.id}`, {
    method: "PATCH",
    headers: { Cookie: adminCookie, Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceBrowser: true, deviceDesktop: true }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { deviceBrowser?: boolean; deviceDesktop?: boolean };
  assert.equal(patched.deviceBrowser, true);
  assert.equal(patched.deviceDesktop, true);

  const meRes = (await (await fetch(`${base}/api/me`, { headers: { Cookie: memberCookie } })).json()) as {
    user?: { deviceBrowser?: boolean; deviceDesktop?: boolean };
  };
  assert.equal(meRes.user?.deviceBrowser, true);
  assert.equal(meRes.user?.deviceDesktop, true);

  // 管理员修改自定义路径并校验非法相对路径被拒
  const badPath = await fetch(`${base}/api/config`, {
    method: "PUT",
    headers: { Cookie: adminCookie, Origin: base, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceControl: { browser: { path: "./rel/agent-browser" } } }),
  });
  assert.equal(badPath.status, 400);

  // 卸载自动关闭
  const unRes = await fetch(`${base}/api/device-control/browser/uninstall`, {
    method: "POST",
    headers: { Cookie: adminCookie, Origin: base },
  });
  assert.equal(unRes.status, 200);
  const unJson = (await unRes.json()) as { installed: boolean; enabled: boolean };
  assert.equal(unJson.installed, false);
  assert.equal(unJson.enabled, false);
});

test("P0-01 全链路回归：null 拒绝绝不回退 owner，历史 shared 房间、无发起人/外部/未授权多人群组在会话与网关侧均被禁止", async () => {
  const { mcpHubToolCall } = await import("../src/core/mcp-hub.js");
  const { ensureConversation } = await import("../src/core/store.js");
  const { createBot } = await import("../src/core/bots.js");
  const { addChannelUser, createBotChannel, ensureChannelBotConversation } = await import("../src/core/bot-channels.js");
  users.updateUser(alice.id, { deviceBrowser: false, deviceDesktop: false });

  dc._setDeviceControlDepsForTest({
    resolveBinary: (id) => (id === "browser" ? "/mock/bin/agent-browser" : "/mock/bin/cua-driver"),
  });
  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  cfg.deviceControl.desktop.enabled = true;
  saveConfig(cfg);

  // 直接验证 null 绝不触发 JS 默认参数回退到 owner
  assert.deepEqual(builtin.resolveBuiltinMcp(admin.id, "claude", undefined, null).mcp, {});
  assert.deepEqual(builtin.builtinAgentSession(admin.id, "claude", undefined, { deviceUserId: null }).builtinMcp?.mcp, {});

  // 历史多人 shared Bot 房间：即使 owner 是管理员，MCP Hub 也不得列出任何设备控制服务
  const sharedConvKey = "web:shared-bot-legacy-room";
  ensureConversation({ key: sharedConvKey, channel: "web", channelId: "web", agent: "claude", owner: admin.id, botRole: "shared" });
  const sharedList = JSON.parse((await mcpHubToolCall(admin.id, sharedConvKey, "list_mcp_servers", {})).text) as { servers: { server: string }[] };
  assert.deepEqual(sharedList.servers, [], "历史 shared 房间绝不能回退到管理员设备权限");

  // 真实多人群组（管理员 + 未授权成员 alice）：无发起人 / 外部 fs: / 未授权成员均无设备权限，管理员发起时可用
  const bot = createBot(admin.id, { name: "群组审查机器人", engine: "claude" });
  const ch = createBotChannel(admin.id, { name: "测试多人群组", botIds: [bot.id] });
  addChannelUser(admin.id, ch.id, alice.id);
  const chConvKey = ensureChannelBotConversation(ch, bot);

  let fakeActor: string | undefined = undefined;
  dc.registerActiveChannelActorResolver((k) => (k === chConvKey ? fakeActor : undefined));
  try {
    // 无发起人
    const noActor = JSON.parse((await mcpHubToolCall(admin.id, chConvKey, "list_mcp_servers", {})).text) as { servers: { server: string }[] };
    assert.deepEqual(noActor.servers, []);
    // 外部飞书发起人
    fakeActor = "fs:ou_external";
    const extActor = JSON.parse((await mcpHubToolCall(admin.id, chConvKey, "list_mcp_servers", {})).text) as { servers: { server: string }[] };
    assert.deepEqual(extActor.servers, []);
    // 未授权成员发起
    fakeActor = alice.id;
    const memberActor = JSON.parse((await mcpHubToolCall(admin.id, chConvKey, "list_mcp_servers", {})).text) as { servers: { server: string }[] };
    assert.deepEqual(memberActor.servers, []);
    // 管理员本人发起
    fakeActor = admin.id;
    const adminActor = JSON.parse((await mcpHubToolCall(admin.id, chConvKey, "list_mcp_servers", {})).text) as { servers: { server: string }[] };
    assert.deepEqual(
      adminActor.servers.map((s) => s.server).sort(),
      [dc.DEVICE_BROWSER_MCP_NAME, dc.DEVICE_DESKTOP_MCP_NAME],
    );
  } finally {
    dc.registerActiveChannelActorResolver(undefined);
  }

  // P2-01：只读话题即使直接调用 mcpHubToolCall 也会被网关拒绝
  ensureConversation({ key: "ch:c1:b1:topic:read_abc", channel: "web", channelId: "web", agent: "claude", owner: admin.id });
  const roRes = await mcpHubToolCall(admin.id, "ch:c1:b1:topic:read_abc", "list_mcp_servers", {});
  assert.equal(roRes.isError, true);
  assert.match(roRes.text, /只读话题/);

  const reset = structuredClone(config());
  reset.deviceControl.browser.enabled = false;
  reset.deviceControl.desktop.enabled = false;
  saveConfig(reset);
});

test("P1-A 回归：多人群组切换任务发起人时，自动重建会话以正确挂载/撤销设备控制网关", async () => {
  const { hub } = await import("../src/core/hub.js");
  const { createBot } = await import("../src/core/bots.js");
  const { addChannelUser, createBotChannel, ensureChannelBotConversation } = await import("../src/core/bot-channels.js");
  users.updateUser(alice.id, { deviceBrowser: false, deviceDesktop: false });

  dc._setDeviceControlDepsForTest({
    resolveBinary: (id) => (id === "browser" ? "/mock/bin/agent-browser" : "/mock/bin/cua-driver"),
  });
  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  cfg.deviceControl.desktop.enabled = true;
  saveConfig(cfg);

  const created: import("../src/core/types.js").SessionOptions[] = [];
  hub.registerDriver({
    id: "claude",
    label: "FakeClaude",
    capabilities: { effort: false, fork: false, cost: false, streaming: true },
    start: async () => {},
    stop: async () => {},
    listSessions: async () => [],
    sessionExists: async () => false,
    readHistory: async () => [],
    listModels: async () => [],
    catalog: async () => [],
    defaults: async () => ({}),
    statusLines: async () => [],
    diagnose: () => ({ chatMessage: "test", consoleHint: "test", kind: "test" }),
    createSession(options) {
      created.push(options);
      return { sessionId: undefined, send() {}, interrupt: async () => {}, setModel: async () => {}, describeRuntime: async () => ({}), dispose: async () => {} };
    },
  });

  const bot = createBot(admin.id, { name: "切人刷新机器人", engine: "claude" });
  const ch = createBotChannel(admin.id, { name: "切人刷新群", botIds: [bot.id] });
  addChannelUser(admin.id, ch.id, alice.id);
  const chConvKey = ensureChannelBotConversation(ch, bot);

  let fakeActor: string | undefined = alice.id;
  dc.registerActiveChannelActorResolver((k) => (k === chConvKey ? fakeActor : undefined));
  try {
    // 第 1 轮：未授权成员发起 → 无设备 MCP
    hub.session(chConvKey);
    assert.equal(created.length, 1);
    assert.deepEqual(created[0]!.builtinMcp?.mcp, {});

    // 第 2 轮：切换为管理员发起 → 必须重建会话并注入两项设备 MCP
    fakeActor = admin.id;
    hub.session(chConvKey);
    assert.equal(created.length, 2);
    assert.equal(dc.DEVICE_BROWSER_MCP_NAME in (created[1]!.builtinMcp?.mcp ?? {}), true);
    assert.equal(dc.DEVICE_DESKTOP_MCP_NAME in (created[1]!.builtinMcp?.mcp ?? {}), true);

    // 第 3 轮：再切回未授权成员 → 必须重建会话并移除设备 MCP
    fakeActor = alice.id;
    hub.session(chConvKey);
    assert.equal(created.length, 3);
    assert.deepEqual(created[2]!.builtinMcp?.mcp, {});
  } finally {
    dc.registerActiveChannelActorResolver(undefined);
    await hub.drop(chConvKey, "test-cleanup");
    const reset = structuredClone(config());
    reset.deviceControl.browser.enabled = false;
    reset.deviceControl.desktop.enabled = false;
    saveConfig(reset);
  }
});

test("P0-02 回归：不同用户的浏览器会话与配置目录严格隔离，且禁止参数越界覆盖", () => {
  users.updateUser(alice.id, { deviceBrowser: true });
  dc._setDeviceControlDepsForTest({
    resolveBinary: () => "/mock/bin/agent-browser",
  });
  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  saveConfig(cfg);

  const adminSpec = dc.resolvedDeviceControlMcp(admin.id).mcp[dc.DEVICE_BROWSER_MCP_NAME];
  const aliceSpec = dc.resolvedDeviceControlMcp(alice.id).mcp[dc.DEVICE_BROWSER_MCP_NAME];
  assert.equal(adminSpec?.type, "stdio");
  assert.equal(aliceSpec?.type, "stdio");
  if (adminSpec?.type === "stdio" && aliceSpec?.type === "stdio") {
    assert.ok(adminSpec.env.AGENT_BROWSER_SESSION);
    assert.ok(aliceSpec.env.AGENT_BROWSER_SESSION);
    assert.notEqual(adminSpec.env.AGENT_BROWSER_SESSION, aliceSpec.env.AGENT_BROWSER_SESSION);
    assert.notEqual(adminSpec.env.AGENT_BROWSER_PROFILE, aliceSpec.env.AGENT_BROWSER_PROFILE);
  }

  assert.throws(() => dc.assertIsolatedBrowserArgs({ session: "other" }), /禁止/);
  assert.throws(() => dc.assertIsolatedBrowserArgs({ nested: { userDataDir: "/tmp/x" } }), /禁止/);
  assert.throws(() => dc.assertIsolatedBrowserArgs({ steps: [{ profile: "/tmp/other" }] }), /禁止/);
  assert.throws(() => dc.assertIsolatedBrowserArgs({ cdpUrl: "http://127.0.0.1:9222" }), /禁止/);
  let deep: Record<string, unknown> = { ok: 1 };
  for (let i = 0; i < 20; i++) deep = { next: deep };
  assert.throws(() => dc.assertIsolatedBrowserArgs(deep), /层级过深/);
  assert.doesNotThrow(() => dc.assertIsolatedBrowserArgs({ url: "https://example.com", selector: "@e1", items: [{ text: "ok" }] }));

  const reset = structuredClone(config());
  reset.deviceControl.browser.enabled = false;
  saveConfig(reset);
  users.updateUser(alice.id, { deviceBrowser: false });
});

test("P1-02 & P1-C 回归：TRAE 真实 appendPrompt 保留 devicePrompt，默认权限与 MCP 网关开关一致", async () => {
  const { appendPrompt } = await import("../src/agents/acp/context.js");
  dc._setDeviceControlDepsForTest({ resolveBinary: () => "/mock/bin/agent-browser" });
  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  cfg.deviceControl.browser.ask = true;
  saveConfig(cfg);

  // TRAE 默认未指定 permission 等同 ask，应获得指引；edit/full 在 ask=true 时不注入
  const defaultGuide = dc.traeDeviceBrowserPrompt(admin.id, { permission: undefined });
  assert.ok(defaultGuide);
  assert.equal(dc.traeDeviceBrowserPrompt(admin.id, { permission: "edit" }), undefined);
  assert.equal(dc.traeDeviceBrowserPrompt(admin.id, { permission: "full" }), undefined);

  // AGENT_LOFT_MCP_HUB=0 时 TRAE 也不注入，与设置页提示一致
  const prevHub = process.env.AGENT_LOFT_MCP_HUB;
  process.env.AGENT_LOFT_MCP_HUB = "0";
  assert.equal(dc.traeDeviceBrowserPrompt(admin.id, { permission: "ask" }), undefined);
  if (prevHub === undefined) delete process.env.AGENT_LOFT_MCP_HUB;
  else process.env.AGENT_LOFT_MCP_HUB = prevHub;

  const rendered = appendPrompt(
    { cwd: home, uploadsDir: home, memory: undefined, memoPrompt: undefined, devicePrompt: defaultGuide },
    "trae",
  );
  assert.match(rendered, /agent-browser/);
  assert.match(rendered, new RegExp(dc.browserUserSession(admin.id)));

  const reset = structuredClone(config());
  reset.deviceControl.browser.enabled = false;
  reset.deviceControl.browser.ask = true;
  saveConfig(reset);
});

test("P1-04 回归：禁用 MCP Hub（AGENT_LOFT_MCP_HUB=0）时禁止注入设备控制并报环境异常", async () => {
  dc._setDeviceControlDepsForTest({
    resolveBinary: () => "/mock/bin/agent-browser",
    probe: async () => ({ installed: true, managed: true, binaryPath: "/mock/bin/agent-browser", version: "1.0.0", doctor: { ok: true, summary: "ok", details: [] } }),
  });
  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  saveConfig(cfg);

  const prev = process.env.AGENT_LOFT_MCP_HUB;
  process.env.AGENT_LOFT_MCP_HUB = "0";
  try {
    assert.deepEqual(dc.resolvedDeviceControlMcp(admin.id).mcp, {});
    const st = await dc.getDeviceToolStatus("browser", true);
    assert.equal(st.ready, false);
    assert.match(st.doctor?.summary ?? "", /AGENT_LOFT_MCP_HUB=0/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_LOFT_MCP_HUB;
    else process.env.AGENT_LOFT_MCP_HUB = prev;
    const reset = structuredClone(config());
    reset.deviceControl.browser.enabled = false;
    saveConfig(reset);
  }
});

test("P1-06 & P1-E & P2-06 回归：超过 16 行的 doctor 告警仍判未就绪、重装体检失败自动关闭已启用项、拦截越界归档", async () => {
  const manyLines = Array.from({ length: 18 }, (_, i) => `check-${i + 1}: ok`).concat(["Accessibility: ✗ Permission denied"]).join("\n");
  const report = dc.parseDoctorReport("desktop", { ok: true, out: manyLines });
  assert.equal(report.ok, false);
  assert.match(report.summary, /Permission denied/i);

  assert.throws(() => dc.validateArchiveEntries(["bin/cua-driver", "../escape"]), /越界/);
  assert.throws(() => dc.validateArchiveEntries(["/etc/passwd"]), /绝对路径/);
  assert.doesNotThrow(() => dc.validateArchiveEntries(["CuaDriver.app/Contents/MacOS/cua-driver"]));

  // 原先已启用 + 设置了错误自定义路径；重新安装且 doctor 未就绪：应清除自定义路径并自动关闭启用态
  const cfg = structuredClone(config());
  cfg.deviceControl.desktop.path = "/nonexistent/cua-driver";
  cfg.deviceControl.desktop.enabled = true;
  saveConfig(cfg);

  dc._setDeviceControlDepsForTest({
    install: async () => {},
    probe: async () => ({
      installed: true,
      managed: true,
      binaryPath: "/mock/cua-driver",
      version: "0.5.0",
      doctor: { ok: false, summary: "缺少辅助功能权限", details: ["Accessibility: denied"] },
    }),
  });
  await dc.startDeviceToolInstall("desktop", { autoEnable: true });
  for (let i = 0; i < 30; i++) {
    const st = await dc.getDeviceToolStatus("desktop", false);
    if (!st.busy) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(config().deviceControl.desktop.path, "", "托管安装成功后应清除旧的自定义路径");
  assert.equal(config().deviceControl.desktop.enabled, false, "重装体检未通过时必须同步关闭已启用项");
  assert.deepEqual(dc.resolvedDeviceControlMcp(admin.id).mcp, {}, "体检失败关闭后绝不再注入桌面 MCP");
});

test("P1-03 回归：停止任务后，排队等待桌面互斥锁的操作立即取消且不再执行", async () => {
  const { mcpHubToolCall, closeMcpHub } = await import("../src/core/mcp-hub.js");
  const { hub } = await import("../src/core/hub.js");
  const { ensureConversation } = await import("../src/core/store.js");

  const logFile = path.join(home, "desktop-exec.log");
  const mockMcpScript = path.join(home, "mock-desktop-mcp.mjs");
  fs.writeFileSync(
    mockMcpScript,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const logFile = ${JSON.stringify(logFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-desktop", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "click", description: "click", inputSchema: { type: "object", properties: { label: { type: "string" }, delayMs: { type: "number" } } } }] } });
  } else if (msg.method === "tools/call") {
    const label = msg.params?.arguments?.label || "x";
    const delayMs = Number(msg.params?.arguments?.delayMs || 0);
    fs.appendFileSync(logFile, label + "\\n");
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done:" + label }] } });
  }
});
`,
    { mode: 0o755 },
  );

  dc._setDeviceControlDepsForTest({
    resolveBinary: (id) => (id === "desktop" ? mockMcpScript : undefined),
  });
  const cfg = structuredClone(config());
  cfg.deviceControl.desktop.enabled = true;
  cfg.deviceControl.desktop.ask = false;
  saveConfig(cfg);

  try {
  const convA = "web:desktop-lock-a";
  const convB = "web:desktop-lock-b";
  ensureConversation({ key: convA, channel: "web", channelId: "web", agent: "claude", owner: admin.id });
  ensureConversation({ key: convB, channel: "web", channelId: "web", agent: "claude", owner: admin.id });

  // 即使 ask 关闭也必须先弹卡，且凭据不能落入审批内容或上游调用。
  const { interactions } = await import("../src/core/interactions.js");
  for (const label of ["输入密码", "a".repeat(5000) + "确认支付", "inputPassword", "confirm_payment"]) {
    const approval = mcpHubToolCall(admin.id, convA, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME, tool: "click", arguments: { label, value: "private-text" },
    });
    const card = interactions.listPending(convA)[0]!;
    assert.ok(card && card.spec.kind === "approval" && card.spec.highRisk);
    if (card.spec.riskCategory === "credential") assert.doesNotMatch(card.spec.detail, /private-text/);
    assert.equal(interactions.decide(card.id, "allow-tool-session", "admin", admin.id), undefined);
    interactions.decide(card.id, "deny", "admin", admin.id);
    assert.ok((await approval).isError);
    assert.equal(fs.existsSync(logFile), false);
  }
  const callA = mcpHubToolCall(admin.id, convA, "call_mcp_tool", {
    server: dc.DEVICE_DESKTOP_MCP_NAME,
    tool: "click",
    arguments: { label: "first", delayMs: 280 },
  });
  // 等 A 拿到桌面锁开始执行（最多 3 秒避免并发负载抖动）
  for (let i = 0; i < 150 && !fs.existsSync(logFile); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(logFile), true);

  // B 排队等待桌面锁，随即停止 B
  const callB = mcpHubToolCall(admin.id, convB, "call_mcp_tool", {
    server: dc.DEVICE_DESKTOP_MCP_NAME,
    tool: "click",
    arguments: { label: "second", delayMs: 0 },
  });
  await new Promise((r) => setTimeout(r, 30));
  await hub.stop(convB);

  const [resA, resB] = await Promise.all([callA, callB]);
  assert.equal(resA.isError, undefined);
  assert.match(resA.text, /done:first/);
  assert.equal(resB.isError, true);
  assert.match(resB.text, /已停止|已取消/);

  const executed = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(executed, ["first"], "B 被停止后绝不能再执行排队中的桌面操作");

  // P1-B：持锁中的 A 被停止，上游未立即响应取消时，必须先终止 A 的上游进程再释放锁，绝不出现 first/second 并发重叠
  const overlapLog = path.join(home, "desktop-overlap.log");
  const slowScript = path.join(home, "mock-desktop-slow.mjs");
  fs.writeFileSync(
    slowScript,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const logFile = ${JSON.stringify(overlapLog)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-desktop-slow", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "click", description: "click", inputSchema: { type: "object", properties: { label: { type: "string" }, delayMs: { type: "number" } } } }] } });
  } else if (msg.method === "tools/call") {
    const label = msg.params?.arguments?.label || "x";
    const delayMs = Number(msg.params?.arguments?.delayMs || 0);
    fs.appendFileSync(logFile, "start:" + label + "\\n");
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    fs.appendFileSync(logFile, "end:" + label + "\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done:" + label }] } });
  }
});
`,
    { mode: 0o755 },
  );
  await closeMcpHub();
  dc._setDeviceControlDepsForTest({ resolveBinary: (id) => (id === "desktop" ? slowScript : undefined) });

  const convC = "web:desktop-lock-c";
  const convD = "web:desktop-lock-d";
  ensureConversation({ key: convC, channel: "web", channelId: "web", agent: "claude", owner: admin.id });
  ensureConversation({ key: convD, channel: "web", channelId: "web", agent: "claude", owner: admin.id });

  const callC = mcpHubToolCall(admin.id, convC, "call_mcp_tool", {
    server: dc.DEVICE_DESKTOP_MCP_NAME,
    tool: "click",
    arguments: { label: "first", delayMs: 500 },
  });
  for (let i = 0; i < 150 && !fs.existsSync(overlapLog); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(overlapLog), true);

  const callD = mcpHubToolCall(admin.id, convD, "call_mcp_tool", {
    server: dc.DEVICE_DESKTOP_MCP_NAME,
    tool: "click",
    arguments: { label: "second", delayMs: 20 },
  });
  await new Promise((r) => setTimeout(r, 30));
  // 停止正在持锁的 C
  await hub.stop(convC);

  const [resC, resD] = await Promise.all([callC, callD]);
  assert.equal(resC.isError, true);
  assert.equal(resD.isError, undefined);
  assert.match(resD.text, /done:second/);
  // 再等一会儿确保被终止的 C 进程绝不会晚到写出 end:first
  await new Promise((r) => setTimeout(r, 550));
  const seq = fs.readFileSync(overlapLog, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(seq, ["start:first", "end:first", "start:second", "end:second"], "持锁 C 被停止后，必须等待上游完成确认再放行 D，严格零重叠");

  // P1-02：配置变更（关闭后立刻重新开启桌面控制）触发回收时，必须同样等待在途进程彻底退出后再放行后续操作
  const cfgLog = path.join(home, "desktop-cfg-overlap.log");
  const cfgScript = path.join(home, "mock-desktop-cfg.mjs");
  fs.writeFileSync(
    cfgScript,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const logFile = ${JSON.stringify(cfgLog)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-desktop-cfg", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "click", description: "click", inputSchema: { type: "object", properties: { label: { type: "string" }, delayMs: { type: "number" } } } }] } });
  } else if (msg.method === "tools/call") {
    const label = msg.params?.arguments?.label || "x";
    const delayMs = Number(msg.params?.arguments?.delayMs || 0);
    fs.appendFileSync(logFile, "start:" + label + "\\n");
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    fs.appendFileSync(logFile, "end:" + label + "\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done:" + label }] } });
  }
});
`,
    { mode: 0o755 },
  );
  await closeMcpHub();
  dc._setDeviceControlDepsForTest({ resolveBinary: (id) => (id === "desktop" ? cfgScript : undefined) });

  const convE = "web:desktop-cfg-e";
  const convF = "web:desktop-cfg-f";
  ensureConversation({ key: convE, channel: "web", channelId: "web", agent: "claude", owner: admin.id });
  ensureConversation({ key: convF, channel: "web", channelId: "web", agent: "claude", owner: admin.id });

  const callE = mcpHubToolCall(admin.id, convE, "call_mcp_tool", {
    server: dc.DEVICE_DESKTOP_MCP_NAME,
    tool: "click",
    arguments: { label: "first", delayMs: 500 },
  });
  for (let i = 0; i < 150 && !fs.existsSync(cfgLog); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(cfgLog), true);

  // 在途期间关闭再立即重新开启桌面控制，随即发起第二个操作
  const offCfg = structuredClone(config());
  offCfg.deviceControl.desktop.enabled = false;
  saveConfig(offCfg);
  const onCfg = structuredClone(config());
  onCfg.deviceControl.desktop.enabled = true;
  saveConfig(onCfg);

  const callF = mcpHubToolCall(admin.id, convF, "call_mcp_tool", {
    server: dc.DEVICE_DESKTOP_MCP_NAME,
    tool: "click",
    arguments: { label: "second", delayMs: 20 },
  });
  const [resE, resF] = await Promise.all([callE, callF]);
  assert.equal(resE.isError, true);
  assert.equal(resF.isError, undefined);
  assert.match(resF.text, /done:second/);
  await new Promise((r) => setTimeout(r, 550));
  const cfgSeq = fs.readFileSync(cfgLog, "utf8").trim().split(/\r?\n/);
  assert.deepEqual(cfgSeq, ["start:first", "end:first", "start:second", "end:second"], "配置变更回收连接后，必须等待前序动作结算再执行后续动作，严格零重叠");
  } finally {
    await closeMcpHub();
    const reset = structuredClone(config());
    reset.deviceControl.desktop.enabled = false;
    reset.deviceControl.desktop.ask = true;
    saveConfig(reset);
  }
});

test("三轮 P0-01 & P1-01 回归：移除成员使群组退化为单人群绝不回退 owner，且群组成员撤权精准取消在途调用不影响无关用户", async () => {
  const { mcpHubToolCall, closeMcpHub } = await import("../src/core/mcp-hub.js");
  const { createBot } = await import("../src/core/bots.js");
  const { addChannelUser, createBotChannel, ensureChannelBotConversation, removeChannelUser } = await import("../src/core/bot-channels.js");
  const bob = users.createUser({ name: "bob_r3", password: "bob-password", role: "member" });

  const mockScript = path.join(home, "mock-r3-mcp.mjs");
  const startLog = path.join(home, "mock-r3-start.log");
  fs.writeFileSync(
    mockScript,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const logFile = ${JSON.stringify(startLog)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-r3", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "act", description: "act", inputSchema: { type: "object", properties: { label: { type: "string" }, delayMs: { type: "number" } } } }] } });
  } else if (msg.method === "tools/call") {
    const label = msg.params?.arguments?.label || "x";
    const delayMs = Number(msg.params?.arguments?.delayMs || 0);
    fs.appendFileSync(logFile, label + "\\n");
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done:" + label }] } });
  }
});
`,
    { mode: 0o755 },
  );

  dc._setDeviceControlDepsForTest({ resolveBinary: () => mockScript });
  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  cfg.deviceControl.browser.ask = false;
  cfg.deviceControl.desktop.enabled = true;
  cfg.deviceControl.desktop.ask = false;
  saveConfig(cfg);

  const bot = createBot(admin.id, { name: "三轮群组机器人", engine: "claude" });
  const ch = createBotChannel(admin.id, { name: "三轮测试群", botIds: [bot.id] });
  addChannelUser(admin.id, ch.id, alice.id);
  const chConvKey = ensureChannelBotConversation(ch, bot);

  let fakeActor: string | undefined = alice.id;
  dc.registerActiveChannelActorResolver((k) => (k === chConvKey ? fakeActor : undefined));
  try {
    // 1. P0-01：未授权 alice 为发起人；将其移出群组使群组退化为只有管理员 1 人，仍绝不能回退到管理员权限
    users.updateUser(alice.id, { deviceBrowser: false, deviceDesktop: false });
    const beforeRemove = JSON.parse((await mcpHubToolCall(admin.id, chConvKey, "list_mcp_servers", {})).text) as { servers: { server: string }[] };
    assert.deepEqual(beforeRemove.servers, []);
    removeChannelUser(admin.id, ch.id, alice.id);
    const afterRemove = JSON.parse((await mcpHubToolCall(admin.id, chConvKey, "list_mcp_servers", {})).text) as { servers: { server: string }[] };
    assert.deepEqual(afterRemove.servers, [], "移除成员使群组变单人群后，在途成员任务绝不能回退为群主管理员权限");

    // 2. 重新把 alice 加回群并授予两项权限：
    //    2a) alice 在途执行桌面操作期间被撤销桌面权限 → 必须立即取消，绝不返回 done:A
    addChannelUser(admin.id, ch.id, alice.id);
    users.updateUser(alice.id, { deviceBrowser: true, deviceDesktop: true });
    const callA = mcpHubToolCall(admin.id, chConvKey, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "act",
      arguments: { label: "A", delayMs: 450 },
    });
    for (let i = 0; i < 150 && !(fs.existsSync(startLog) && fs.readFileSync(startLog, "utf8").includes("A")); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    users.updateUser(alice.id, { deviceDesktop: false });
    const resA = await callA;
    assert.equal(resA.isError, true, "群组成员桌面权限被撤销后，在途桌面调用必须被取消");

    //    2b) alice 在途执行浏览器操作期间修改无关成员 bob 权限 → alice 的浏览器调用必须不受影响正常完成
    const callB = mcpHubToolCall(admin.id, chConvKey, "call_mcp_tool", {
      server: dc.DEVICE_BROWSER_MCP_NAME,
      tool: "act",
      arguments: { label: "B", delayMs: 250 },
    });
    for (let i = 0; i < 150 && !(fs.existsSync(startLog) && fs.readFileSync(startLog, "utf8").includes("B")); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    users.updateUser(bob.id, { deviceBrowser: true });
    const resB = await callB;
    assert.equal(resB.isError, undefined, "修改无关成员权限绝不能中断群组内其他成员的浏览器操作");
    assert.match(resB.text, /done:B/);
  } finally {
    dc.registerActiveChannelActorResolver(undefined);
    dc._setDeviceControlDepsForTest();
    await closeMcpHub();
    users.updateUser(alice.id, { deviceBrowser: false, deviceDesktop: false });
    users.removeUser(bob.id);
    const reset = structuredClone(config());
    reset.deviceControl.browser.enabled = false;
    reset.deviceControl.browser.ask = true;
    reset.deviceControl.desktop.enabled = false;
    reset.deviceControl.desktop.ask = true;
    saveConfig(reset);
  }
});

test("三轮 P1-03 & P1-04 & P1-05 & P2-02 回归：撤权即时重授不误删新 Profile、缺失校验清单拒装、Chromium 标记校验、重装探测失败关停及压缩炸弹预检", async () => {
  const zlib = await import("node:zlib");

  // P1-03：浏览器撤权清理与立即重新授权竞态
  const profDir = dc.browserUserProfileDir(alice.id);
  fs.mkdirSync(profDir, { recursive: true });
  const oldFile = path.join(profDir, "old.txt");
  fs.writeFileSync(oldFile, "old-cookie");
  users.updateUser(alice.id, { deviceBrowser: false });
  const purgePromise = dc.purgeUserBrowserProfile(alice.id);
  // 立即重新授权并创建新 Profile
  users.updateUser(alice.id, { deviceBrowser: true });
  fs.mkdirSync(profDir, { recursive: true });
  const newFile = path.join(profDir, "new.txt");
  fs.writeFileSync(newFile, "new-cookie");
  await purgePromise;
  assert.equal(fs.existsSync(newFile), true, "旧清理任务绝不能删除重新授权后新建的 Profile");
  assert.equal(fs.existsSync(oldFile), false, "旧 Profile 文件应已被原子移出并清理");
  users.updateUser(alice.id, { deviceBrowser: false });
  await dc.purgeUserBrowserProfile(alice.id);

  // P1-04：缺失 SHA-256 校验清单的发行版必须 fail-closed 拒绝
  assert.throws(
    () =>
      dc.selectCuaRelease(
        [{ tag_name: "cua-driver-v0.31.0", assets: [{ name: "cua-driver-rs-0.31.0-darwin-arm64-cli.tar.gz", browser_download_url: "https://example.com/a" }] }],
        "darwin",
        "arm64",
      ),
    /缺少 SHA-256/,
  );
  const okRel = dc.selectCuaRelease(
    [
      {
        tag_name: "cua-driver-v0.31.0",
        assets: [
          { name: "cua-driver-rs-0.31.0-darwin-arm64-cli.tar.gz", browser_download_url: "https://example.com/a" },
          { name: "SHA256SUMS", browser_download_url: "https://example.com/sums" },
        ],
      },
    ],
    "darwin",
    "arm64",
  );
  assert.equal(okRel.shaAsset.name, "SHA256SUMS");

  // P1-05 & P2-01：Chromium 就绪标记必须指向具备执行权限的真实文件（目录或不可执行文件均判未就绪）
  const fakeManaged = path.join(home, "fake-chromium-check");
  fs.mkdirSync(fakeManaged, { recursive: true });
  fs.writeFileSync(path.join(fakeManaged, ".chromium-ready"), JSON.stringify({ installedAt: new Date().toISOString() }));
  assert.equal(dc.verifyManagedChromiumMarker(fakeManaged).ok, false, "仅有 installedAt 而无 browserPath 必须判未就绪");
  const fakeDir = path.join(fakeManaged, "a-dir");
  fs.mkdirSync(fakeDir, { recursive: true });
  fs.writeFileSync(path.join(fakeManaged, ".chromium-ready"), JSON.stringify({ installedAt: new Date().toISOString(), browserPath: fakeDir }));
  assert.equal(dc.verifyManagedChromiumMarker(fakeManaged).ok, false, "browserPath 指向目录必须判未就绪");
  const fakeChrome = path.join(fakeManaged, "chrome");
  fs.writeFileSync(fakeChrome, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  fs.writeFileSync(path.join(fakeManaged, ".chromium-ready"), JSON.stringify({ installedAt: new Date().toISOString(), browserPath: fakeChrome }));
  if (process.platform !== "win32") {
    assert.equal(dc.verifyManagedChromiumMarker(fakeManaged).ok, false, "browserPath 指向不可执行文件必须判未就绪");
  }
  fs.chmodSync(fakeChrome, 0o755);
  assert.equal(dc.verifyManagedChromiumMarker(fakeManaged).ok, true, "browserPath 指向具备执行权限的真实文件应判就绪");

  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  saveConfig(cfg);
  dc._setDeviceControlDepsForTest({
    install: async () => {},
    probe: async () => ({ installed: false, managed: false }),
  });
  await dc.startDeviceToolInstall("browser", { autoEnable: true });
  for (let i = 0; i < 30; i++) {
    const st = await dc.getDeviceToolStatus("browser", false);
    if (!st.busy) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(config().deviceControl.browser.enabled, false, "重装后探测未安装必须自动关闭已启用状态");
  assert.deepEqual(dc.resolvedDeviceControlMcp(admin.id).mcp, {});

  // P2-02：解压前流式校验 gzip 展开体积上限（在落盘前中止）
  const bomb = zlib.gzipSync(Buffer.alloc(128 * 1024, 65));
  await assert.rejects(() => dc.assertGzipUncompressedLimit(bomb, 64 * 1024), /超过上限/);
  assert.equal(await dc.assertGzipUncompressedLimit(bomb, 256 * 1024), 128 * 1024);
});

test("四轮 P1-03 回归：renameSync 返回 EBUSY/EPERM 与删除失败时，新授权获得独立代次目录，不复用旧数据、不误删新配置且无未捕获拒绝", async () => {
  const oldDir = dc.browserUserProfileDir(alice.id);
  const oldSession = dc.browserUserSession(alice.id);
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, "stale.txt"), "old-secret");

  // 模拟 renameSync 返回 EBUSY（例如 Windows 句柄占用）
  const origRename = fs.renameSync;
  const origRm = fs.rmSync;
  (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = (from, to) => {
    if (String(from) === oldDir) {
      const err = Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      throw err;
    }
    return origRename(from, to);
  };

  let purgeP: Promise<void>;
  try {
    users.updateUser(alice.id, { deviceBrowser: false });
    purgeP = dc.purgeUserBrowserProfile(alice.id);
  } finally {
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = origRename;
  }

  // 立即重新授权：必须立刻切到新代次目录与新 session，绝不复用旧目录
  users.updateUser(alice.id, { deviceBrowser: true });
  const newDir = dc.browserUserProfileDir(alice.id);
  const newSession = dc.browserUserSession(alice.id);
  assert.notEqual(newDir, oldDir, "EBUSY 时重新授权必须分配新代次 Profile 目录");
  assert.notEqual(newSession, oldSession, "EBUSY 时重新授权必须分配新代次 Session");
  assert.equal(fs.existsSync(path.join(newDir, "stale.txt")), false, "重新授权后绝不能看到旧 Profile 文件");

  fs.mkdirSync(newDir, { recursive: true });
  const newFile = path.join(newDir, "fresh.txt");
  fs.writeFileSync(newFile, "new-data");

  await purgeP;
  assert.equal(fs.existsSync(newFile), true, "旧清理任务绝不能删除重新授权后的新代次 Profile");
  assert.equal(fs.existsSync(oldDir), false, "退役的旧代次目录应被安全清理");

  // 再模拟删除本身返回 EPERM：不能抛出未捕获 Promise rejection，且不影响新目录
  const dirV2 = dc.browserUserProfileDir(alice.id);
  fs.mkdirSync(dirV2, { recursive: true });
  fs.writeFileSync(path.join(dirV2, "locked.txt"), "locked");
  (fs as unknown as { rmSync: typeof fs.rmSync }).rmSync = (target, opts) => {
    if (String(target).includes("agent-browser-profiles")) {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    }
    return origRm(target, opts);
  };
  try {
    users.updateUser(alice.id, { deviceBrowser: false });
    await dc.purgeUserBrowserProfile(alice.id);
  } finally {
    (fs as unknown as { rmSync: typeof fs.rmSync }).rmSync = origRm;
  }
  const dirV3 = dc.browserUserProfileDir(alice.id);
  assert.notEqual(dirV3, dirV2);
  fs.rmSync(dirV2, { recursive: true, force: true });

  // 五轮 P1-03：父目录只读导致 .epochs.json 持久化失败时，恢复权限并重新授权也绝不能复用旧代次目录/会话（fail-closed）
  dc._setDeviceControlDepsForTest({ resolveBinary: () => "/mock/bin/agent-browser" });
  const cfg = structuredClone(config());
  cfg.deviceControl.browser.enabled = true;
  cfg.deviceControl.browser.ask = false;
  saveConfig(cfg);
  const profilesRoot = path.dirname(dirV3);
  fs.mkdirSync(dirV3, { recursive: true });
  fs.writeFileSync(path.join(dirV3, "secret.txt"), "must-not-reuse");
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    fs.chmodSync(profilesRoot, 0o500);
    try {
      users.updateUser(alice.id, { deviceBrowser: false });
      await dc.purgeUserBrowserProfile(alice.id);
    } finally {
      fs.chmodSync(profilesRoot, 0o700);
    }
    users.updateUser(alice.id, { deviceBrowser: true });
    assert.equal(dc.isBrowserIsolationHealthy(alice.id), false, "代次推进失败后必须进入 fail-closed 阻断态");
    assert.equal(dc.DEVICE_BROWSER_MCP_NAME in dc.resolvedDeviceControlMcp(alice.id).mcp, false, "代次未推进时绝不能重新注入浏览器 MCP");
    assert.equal(dc.traeDeviceBrowserPrompt(alice.id, { permission: "ask" }), undefined, "代次未推进时绝不能注入 TRAE 浏览器指引");
    // 六轮 P1-03：验证跨全新 Node 进程重启后，持久化阻断状态依然有效，绝不复用旧 Profile / Session
    const { execFileSync } = await import("node:child_process");
    const crossProc = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `import { loadConfig } from "./src/core/config.ts";
         import * as dc from "./src/core/device-control.ts";
         loadConfig();
         dc._setDeviceControlDepsForTest({ resolveBinary: () => "/mock/bin/agent-browser" });
         const uid = process.env.TEST_UID;
         console.log(JSON.stringify({
           healthy: dc.isBrowserIsolationHealthy(uid),
           hasMcp: dc.DEVICE_BROWSER_MCP_NAME in dc.resolvedDeviceControlMcp(uid).mcp,
           hasTrae: !!dc.traeDeviceBrowserPrompt(uid, { permission: "ask" }),
         }));`,
      ],
      { env: { ...process.env, AGENT_LOFT_HOME: home, TEST_UID: alice.id }, encoding: "utf8" },
    );
    const restarted = JSON.parse(crossProc.trim().split(/\r?\n/).pop()!) as { healthy: boolean; hasMcp: boolean; hasTrae: boolean };
    assert.deepEqual(restarted, { healthy: false, hasMcp: false, hasTrae: false }, "服务重启后持久化阻断状态必须依然有效");
    // 恢复权限后再次执行清理推进代次即可解除阻断并分配全新代次目录
    users.updateUser(alice.id, { deviceBrowser: false });
    await dc.purgeUserBrowserProfile(alice.id);
    users.updateUser(alice.id, { deviceBrowser: true });
    assert.equal(dc.isBrowserIsolationHealthy(alice.id), true);
    assert.notEqual(dc.browserUserProfileDir(alice.id), dirV3);
    assert.equal(dc.DEVICE_BROWSER_MCP_NAME in dc.resolvedDeviceControlMcp(alice.id).mcp, true);
  }

  // 五轮 P1-03：.epochs.json 损坏时绝不静默回退到 v1，而是 fail-closed 禁止注入
  const epochsFile = path.join(profilesRoot, ".epochs.json");
  const backupEpochs = fs.existsSync(epochsFile) ? fs.readFileSync(epochsFile, "utf8") : undefined;
  fs.writeFileSync(epochsFile, "{corrupted-json");
  try {
    assert.equal(dc.isBrowserIsolationHealthy(alice.id), false);
    assert.equal(dc.DEVICE_BROWSER_MCP_NAME in dc.resolvedDeviceControlMcp(alice.id).mcp, false);
    assert.equal(dc.traeDeviceBrowserPrompt(alice.id, { permission: "ask" }), undefined);
  } finally {
    if (backupEpochs !== undefined) fs.writeFileSync(epochsFile, backupEpochs);
    else fs.rmSync(epochsFile, { force: true });
    users.updateUser(alice.id, { deviceBrowser: false });
    dc._setDeviceControlDepsForTest();
    const reset = structuredClone(config());
    reset.deviceControl.browser.enabled = false;
    reset.deviceControl.browser.ask = true;
    saveConfig(reset);
  }
});

test("四轮 P1-02 回归：stdio 代理 + 独立后台守护进程模型下停止/配置变更/无关MCP变更/代理异常退出均严格串行零重叠，失联或排空超时 fail-closed", async () => {
  const http = await import("node:http");
  const { mcpHubToolCall, closeMcpHub, _setDesktopDrainTimeoutForTest } = await import("../src/core/mcp-hub.js");
  const { hub } = await import("../src/core/hub.js");
  const { ensureConversation } = await import("../src/core/store.js");

  // 启动独立后台执行守护进程（独立于 stdio 代理生命周期，模拟 macOS CuaDriver.app 守护进程）
  const events: string[] = [];
  let activeCount = 0;
  let maxConcurrent = 0;
  let hangMode = false;
  const hungResponses: Array<() => void> = [];

  const daemon = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += String(c); });
    req.on("end", () => {
      const { label, delayMs, dropConnAfterMs } = JSON.parse(body || "{}") as { label: string; delayMs: number; dropConnAfterMs?: number };
      activeCount++;
      if (activeCount > maxConcurrent) maxConcurrent = activeCount;
      events.push(`start:${label}`);
      if (hangMode) {
        hungResponses.push(() => {
          activeCount--;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, label }));
        });
        return;
      }
      if (dropConnAfterMs) {
        setTimeout(() => { req.socket.destroy(); }, dropConnAfterMs);
      }
      setTimeout(() => {
        events.push(`end:${label}`);
        activeCount--;
        if (!res.destroyed) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, label }));
        }
      }, delayMs || 0);
    });
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const daemonPort = (daemon.address() as net.AddressInfo).port;

  // 薄 stdio 代理：仅把 tools/call 转发给独立后台守护进程（支持 crashAfterMs 模拟代理意外崩溃）
  const proxyScript = path.join(home, "mock-desktop-proxy.mjs");
  fs.writeFileSync(
    proxyScript,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-proxy", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "click", description: "click", inputSchema: { type: "object", properties: { label: { type: "string" }, delayMs: { type: "number" }, crashAfterMs: { type: "number" }, dropConnAfterMs: { type: "number" } } } }] } });
  } else if (msg.method === "tools/call") {
    const args = msg.params?.arguments || {};
    if (args.crashAfterMs) {
      setTimeout(() => process.exit(1), Number(args.crashAfterMs));
    }
    try {
      const resp = await fetch("http://127.0.0.1:${daemonPort}/act", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      const data = await resp.json();
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "done:" + data.label }] } });
    } catch (err) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "backend disconnected: " + String(err) } });
    }
  }
});
`,
    { mode: 0o755 },
  );

  dc._setDeviceControlDepsForTest({ resolveBinary: (id) => (id === "desktop" ? proxyScript : undefined) });
  const cfg = structuredClone(config());
  cfg.deviceControl.desktop.enabled = true;
  cfg.deviceControl.desktop.ask = false;
  saveConfig(cfg);

  const conv1 = "web:proxy-desktop-1";
  const conv2 = "web:proxy-desktop-2";
  ensureConversation({ key: conv1, channel: "web", channelId: "web", agent: "claude", owner: admin.id });
  ensureConversation({ key: conv2, channel: "web", channelId: "web", agent: "claude", owner: admin.id });

  let createdExtMcpId: string | undefined;
  try {
    // 1. 代理 + 独立守护进程：在途期间关闭再重新开启桌面控制，严禁并发重叠
    const call1 = mcpHubToolCall(admin.id, conv1, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "first", delayMs: 320 },
    });
    for (let i = 0; i < 150 && !events.includes("start:first"); i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.includes("start:first"), true);

    const off = structuredClone(config());
    off.deviceControl.desktop.enabled = false;
    saveConfig(off);
    const on = structuredClone(config());
    on.deviceControl.desktop.enabled = true;
    saveConfig(on);

    const call2 = mcpHubToolCall(admin.id, conv2, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "second", delayMs: 30 },
    });
    const [r1, r2] = await Promise.all([call1, call2]);
    assert.equal(r1.isError, true);
    assert.equal(r2.isError, undefined);
    assert.match(r2.text, /done:second/);
    assert.equal(maxConcurrent, 1, "独立后台守护进程并发数必须始终 <= 1");
    assert.deepEqual(events, ["start:first", "end:first", "start:second", "end:second"]);

    // 2. 五轮 P1-02：在途桌面动作期间新增一个无关的普通外接 MCP，绝不能销毁桌面代理或引发并发
    events.length = 0;
    const callExt1 = mcpHubToolCall(admin.id, conv1, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "ext1", delayMs: 260 },
    });
    for (let i = 0; i < 150 && !events.includes("start:ext1"); i++) await new Promise((r) => setTimeout(r, 15));
    createdExtMcpId = mcp.createMcp(admin.id, { name: "unrelated_ext_mcp", type: "http", url: "https://example.com/mcp" }).id;
    const callExt2 = mcpHubToolCall(admin.id, conv2, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "ext2", delayMs: 20 },
    });
    const [re1, re2] = await Promise.all([callExt1, callExt2]);
    assert.equal(re1.isError, undefined, "新增无关外接 MCP 绝不能中断在途桌面操作");
    assert.equal(re2.isError, undefined);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(events, ["start:ext1", "end:ext1", "start:ext2", "end:ext2"]);

    // 3. 五轮 P1-02：stdio 代理在后台动作执行中途意外退出（无完成回执）→ 必须进入 fail-closed 阻断后续调用，绝不并发重叠
    events.length = 0;
    const callCrash = mcpHubToolCall(admin.id, conv1, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "crash-first", delayMs: 320, crashAfterMs: 50 },
    });
    const rCrash = await callCrash;
    assert.equal(rCrash.isError, true);
    const rAfterCrash = await mcpHubToolCall(admin.id, conv2, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "after-crash", delayMs: 10 },
    });
    assert.equal(rAfterCrash.isError, true);
    assert.match(rAfterCrash.text, /未能确认/);
    assert.equal(maxConcurrent, 1, "代理意外退出后 fail-closed 阻断，后台守护进程并发数必须仍为 1");
    assert.equal(events.includes("start:after-crash"), false);
    // 等待 crash-first 的后台动作自然结束并重置网关状态
    await new Promise((r) => setTimeout(r, 350));
    await closeMcpHub();

    // 3b. 六轮 P1-02：代理存活但后台 HTTP 连接中断（代理返回 JSON-RPC -32603）：
    //     常规调用路径必须 fail-closed 阻断后续调用，严禁与仍在运行的后台动作并发重叠
    events.length = 0;
    const rDrop = await mcpHubToolCall(admin.id, conv1, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "drop-normal", delayMs: 280, dropConnAfterMs: 40 },
    });
    assert.equal(rDrop.isError, true);
    const rAfterDrop = await mcpHubToolCall(admin.id, conv2, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "after-drop-normal", delayMs: 10 },
    });
    assert.equal(rAfterDrop.isError, true);
    assert.match(rAfterDrop.text, /未能确认/);
    assert.equal(maxConcurrent, 1);
    assert.equal(events.includes("start:after-drop-normal"), false);
    await new Promise((r) => setTimeout(r, 320));
    await closeMcpHub();

    // 3c. 六轮 P1-02：软取消（hub.stop）期间代理存活但后台 HTTP 断连返回 -32603，排空必须判定为未确认并 fail-closed
    events.length = 0;
    const callDropCancel = mcpHubToolCall(admin.id, conv1, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "drop-cancel", delayMs: 300, dropConnAfterMs: 80 },
    });
    for (let i = 0; i < 150 && !events.includes("start:drop-cancel"); i++) await new Promise((r) => setTimeout(r, 15));
    await hub.stop(conv1);
    const rDropCancel = await callDropCancel;
    assert.equal(rDropCancel.isError, true);
    const rAfterDropCancel = await mcpHubToolCall(admin.id, conv2, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "after-drop-cancel", delayMs: 10 },
    });
    assert.equal(rAfterDropCancel.isError, true);
    assert.match(rAfterDropCancel.text, /未能确认/);
    assert.equal(maxConcurrent, 1);
    assert.equal(events.includes("start:after-drop-cancel"), false);
    await new Promise((r) => setTimeout(r, 320));
    await closeMcpHub();

    // 4. 守护进程彻底卡死不响应：排空超时后强杀代理并 fail-closed 阻断后续桌面操作
    events.length = 0;
    hangMode = true;
    _setDesktopDrainTimeoutForTest(120);
    const call3 = mcpHubToolCall(admin.id, conv1, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "hung", delayMs: 99999 },
    });
    for (let i = 0; i < 150 && !events.includes("start:hung"); i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.includes("start:hung"), true);
    await hub.stop(conv1);
    const r3 = await call3;
    assert.equal(r3.isError, true);
    const r4 = await mcpHubToolCall(admin.id, conv2, "call_mcp_tool", {
      server: dc.DEVICE_DESKTOP_MCP_NAME,
      tool: "click",
      arguments: { label: "after-hung", delayMs: 10 },
    });
    assert.equal(r4.isError, true);
    assert.match(r4.text, /未能确认/);
    assert.equal(events.includes("start:after-hung"), false, "fail-closed 期间绝不能再派发新桌面动作");
  } finally {
    if (createdExtMcpId) {
      try { mcp.deleteMcp(admin.id, createdExtMcpId); } catch {}
    }
    _setDesktopDrainTimeoutForTest();
    while (hungResponses.length) hungResponses.pop()!();
    await closeMcpHub();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    dc._setDeviceControlDepsForTest();
    const reset = structuredClone(config());
    reset.deviceControl.desktop.enabled = false;
    reset.deviceControl.desktop.ask = true;
    saveConfig(reset);
  }
});

test("桌面控制 --foreground 参数、macOS .app 路径解析与 diagnose 体检解析", () => {
  dc._setDeviceControlDepsForTest({
    resolveBinary: (id) => (id === "desktop" ? "/Applications/CuaDriver.app/Contents/MacOS/cua-driver" : undefined),
  });
  const next = structuredClone(config());
  next.deviceControl.desktop.enabled = true;
  saveConfig(next);
  try {
    const resolved = dc.resolvedDeviceControlMcp(admin.id);
    const spec = resolved.mcp[dc.DEVICE_DESKTOP_MCP_NAME];
    assert.equal(spec?.type, "stdio");
    if (spec?.type === "stdio") {
      assert.deepEqual(spec.args, ["mcp", "--foreground"]);
    }
  } finally {
    dc._setDeviceControlDepsForTest();
    const reset = structuredClone(config());
    reset.deviceControl.desktop.enabled = false;
    saveConfig(reset);
  }

  assert.equal(
    dc.resolveMacAppBundleFromBinary("/Applications/CuaDriver.app/Contents/MacOS/cua-driver"),
    "/Applications/CuaDriver.app",
  );
  assert.equal(
    dc.resolveMacAppBundleFromBinary("/Users/u/.agent-loft/device-tools/cua-driver/CuaDriver.app/Contents/MacOS/cua-driver"),
    "/Users/u/.agent-loft/device-tools/cua-driver/CuaDriver.app",
  );
  assert.equal(dc.resolveMacAppBundleFromBinary("/usr/local/bin/cua-driver"), undefined);

  const okDiag = dc.parseMacDesktopDiagnose(
    "## tcc probes (daemon)\naccessibility     (AXIsProcessTrusted): true\nscreen recording  (CGPreflightScreenCaptureAccess): true\n",
  );
  assert.equal(okDiag?.ok, true);
  assert.match(okDiag?.summary ?? "", /均已就绪/);

  const missingScr = dc.parseMacDesktopDiagnose(
    "accessibility     (AXIsProcessTrusted): true\nscreen recording  (CGPreflightScreenCaptureAccess): false\n",
  );
  assert.equal(missingScr?.ok, false);
  assert.match(missingScr?.summary ?? "", /录屏与系统录音/);

  const unknownDiag = dc.parseMacDesktopDiagnose(
    "accessibility     (AXIsProcessTrusted): unknown (daemon unavailable)\nscreen recording  (CGPreflightScreenCaptureAccess): unknown (daemon unavailable)\n",
  );
  assert.equal(unknownDiag, undefined);
});

test("设备控制会话与任务级授权优化：免重复弹窗、与普通命令严格隔离、高危操作强制确认与配置变更即刻撤销", async () => {
  const { interactions } = await import("../src/core/interactions.js");
  const {
    clearConversationToolAllows,
    endChannelTaskGrant,
    revokeToolAllowEverywhere,
  } = await import("../src/core/approval-policy.js");
  const channels = await import("../src/core/bot-channels.js");

  // 1. 私聊：点一次 allow-tool-session 后同会话后续桌面控制自动放行；命中 payment/credential 仍强制弹窗；revoke 后立即恢复询问
  const dmConv = "web:dm-device-approval";
  clearConversationToolAllows(dmConv);
  const p1 = interactions.create(
    dmConv,
    { kind: "approval", title: "桌面控制：apps", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
    5000,
    1,
  );
  const req1 = interactions.listPending(dmConv)[0]!;
  assert.equal(req1.spec.kind, "approval");
  if (req1.spec.kind === "approval") {
    assert.equal(req1.spec.allowToolSession, true);
    assert.equal(req1.spec.toolKey, "device:desktop");
  }
  interactions.decide(req1.id, "allow-tool-session", "admin", admin.id);
  assert.equal((await p1).settlement, "allow-once");

  // 同会话后续普通桌面控制立即自动放行，不挂 pending
  const autoRes = await interactions.create(
    dmConv,
    { kind: "approval", title: "桌面控制：computer", detail: "{\"actions\":[{\"click\":{\"row\":1}}]}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
    5000,
    1,
  );
  assert.equal(autoRes.settlement, "allow-once");
  assert.equal(interactions.listPending(dmConv).length, 0);

  // 命中资金/凭据语义的高危操作绝不自动放行，且不提供 allowToolSession
  const pPay = interactions.create(
    dmConv,
    { kind: "approval", title: "桌面控制：computer", detail: "点击确认付款 checkout", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
    5000,
    1,
  );
  const reqPay = interactions.listPending(dmConv)[0]!;
  assert.equal(reqPay.spec.kind === "approval" && reqPay.spec.allowToolSession, false, "资金操作绝不放开本会话放行");
  interactions.decide(reqPay.id, "deny", "admin", admin.id);
  assert.equal((await pPay).settlement, "deny");

  // 全局撤销桌面控制放行后，普通桌面控制立即恢复弹卡
  revokeToolAllowEverywhere("device:desktop");
  const pAfterRevoke = interactions.create(
    dmConv,
    { kind: "approval", title: "桌面控制：apps", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
    5000,
    1,
  );
  const reqAfterRevoke = interactions.listPending(dmConv)[0];
  assert.ok(reqAfterRevoke, "全局撤销后必须重新弹窗询问");
  interactions.decide(reqAfterRevoke!.id, "deny", "admin", admin.id);
  await pAfterRevoke;
  clearConversationToolAllows(dmConv);

  // 2. 单人群组：本地本人允许按 toolKey 本会话放行，非本人外部发起禁止，且不与普通命令混用
  const soloCh = channels.createBotChannel(admin.id, { name: "单人审批隔离群" });
  const soloConv = `ch:${soloCh.id}:bot_solo`;
  // 3. 多人群组：普通命令的 allow-task 与桌面控制的 allow-task 严格按 toolKey 隔离，互不串权，任务结束即失效
  const multiCh = channels.createBotChannel(admin.id, { name: "多人审批隔离群" });
  channels.addChannelUser(admin.id, multiCh.id, alice.id);
  const multiConv = `ch:${multiCh.id}:bot_test`;
  const prevResolver = interactions.channelScope;
  let activeTask = "task_1";
  let soloPersonal = true;
  interactions.channelScope = (key) => {
    if (key === soloConv) return { taskId: activeTask, actorId: admin.id, approverId: admin.id, personal: soloPersonal };
    if (key === multiConv) return { taskId: activeTask, actorId: admin.id, approverId: admin.id, personal: true };
    return undefined;
  };
  try {
    // 单人群组：非本地本人（如外部飞书发起）禁止 allowToolSession
    soloPersonal = false;
    const pSoloExt = interactions.create(
      soloConv,
      { kind: "approval", title: "桌面控制：apps", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
      5000,
      9,
    );
    const reqSoloExt = interactions.listPending(soloConv)[0]!;
    assert.equal(reqSoloExt.spec.kind === "approval" && reqSoloExt.spec.allowToolSession, false);
    interactions.decide(reqSoloExt.id, "deny", "admin", admin.id);
    await pSoloExt;

    // 单人群组：本地本人允许「本会话允许桌面控制」，后续调用免重复弹卡
    soloPersonal = true;
    const pSolo1 = interactions.create(
      soloConv,
      { kind: "approval", title: "桌面控制：apps", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
      5000,
      9,
    );
    const reqSolo1 = interactions.listPending(soloConv)[0]!;
    assert.equal(reqSolo1.spec.kind === "approval" && reqSolo1.spec.allowToolSession, true);
    assert.ok(interactions.decide(reqSolo1.id, "allow-tool-session", "admin", admin.id));
    assert.equal((await pSolo1).settlement, "allow-once");

    const soloAuto = await interactions.create(
      soloConv,
      { kind: "approval", title: "桌面控制：computer", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
      5000,
      9,
    );
    assert.equal(soloAuto.settlement, "allow-once");
    assert.equal(interactions.listPending(soloConv).length, 0);

    // 切换任务后旧卡不能建立新授权；普通审批也能兑现同类按钮。
    const browser = { kind: "approval", title: "浏览器控制：open", detail: "{}", toolKey: "device:browser", scopedToolTask: true } as const;
    const old = interactions.create(soloConv, browser, 5000, 9, admin.id);
    const oldId = interactions.listPending(soloConv)[0]!.id;
    activeTask = "task_after_switch";
    assert.equal(interactions.decide(oldId, "allow-tool-session", "admin", admin.id), undefined);
    interactions.decide(oldId, "deny", "admin", admin.id);
    await old;
    const regular = { kind: "approval", title: "运行命令", detail: "ls", scopedApproval: true, allowSession: true } as const;
    const single = interactions.create(soloConv, regular, 5000, 9);
    const regularId = interactions.listPending(soloConv)[0]!.id;
    assert.ok(interactions.decide(regularId, "allow-tool-session", "admin", admin.id));
    await single;
    assert.equal((await interactions.create(soloConv, regular, 5000, 9)).settlement, "allow-once");

    // 多人群组：先给普通命令点 allow-task
    const pCmd = interactions.create(
      multiConv,
      { kind: "approval", title: "运行命令", detail: "ls", scopedApproval: true, allowSession: true },
      5000,
      10,
    );
    const reqCmd = interactions.listPending(multiConv)[0]!;
    assert.equal(reqCmd.spec.kind === "approval" && reqCmd.spec.allowTask, true);
    interactions.decide(reqCmd.id, "allow-task", "admin", admin.id);
    assert.equal((await pCmd).settlement, "allow-once");

    // 普通命令的 allow-task 绝不能顺带放行桌面控制
    const pDesk1 = interactions.create(
      multiConv,
      { kind: "approval", title: "桌面控制：apps", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
      5000,
      10,
    );
    const reqDesk1 = interactions.listPending(multiConv)[0];
    assert.ok(reqDesk1, "普通命令的本次任务放行绝不能顺带放行桌面控制");
    assert.equal(reqDesk1!.spec.kind === "approval" && reqDesk1!.spec.allowToolSession, false, "多人群组禁止 allowToolSession");
    assert.equal(reqDesk1!.spec.kind === "approval" && reqDesk1!.spec.allowTask, true, "多人群组支持本次任务允许桌面控制");
    interactions.decide(reqDesk1!.id, "allow-task", "admin", admin.id);
    assert.equal((await pDesk1).settlement, "allow-once");

    // 同一任务内后续桌面控制自动放行
    const deskAuto = await interactions.create(
      multiConv,
      { kind: "approval", title: "桌面控制：computer", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
      5000,
      10,
    );
    assert.equal(deskAuto.settlement, "allow-once");
    assert.equal(interactions.listPending(multiConv).length, 0);

    const other = interactions.create(multiConv, browser, 5000, 10, admin.id);
    const pendingBrowser = interactions.listPending(multiConv)[0]!;
    assert.ok(pendingBrowser && pendingBrowser.spec.kind === "approval" && pendingBrowser.spec.allowTask);
    revokeToolAllowEverywhere("device:browser");
    assert.equal((await other).settlement, "cancelled");
    assert.equal(interactions.decide(pendingBrowser.id, "allow-task", "admin", admin.id), undefined);

    // 结束任务后立即失效
    endChannelTaskGrant(multiConv, activeTask);
    activeTask = "task_2";
    const pDesk2 = interactions.create(
      multiConv,
      { kind: "approval", title: "桌面控制：apps", detail: "{}", toolKey: "device:desktop", allowToolSession: true, scopedToolTask: true },
      5000,
      10,
    );
    const reqDesk2 = interactions.listPending(multiConv)[0];
    assert.ok(reqDesk2, "任务结束后桌面控制放行必须失效");
    interactions.decide(reqDesk2!.id, "deny", "admin", admin.id);
    await pDesk2;
  } finally {
    interactions.channelScope = prevResolver;
    clearConversationToolAllows(soloConv);
    clearConversationToolAllows(multiConv);
    channels.deleteBotChannel(admin.id, soloCh.id);
    channels.deleteBotChannel(admin.id, multiCh.id);
  }
});

test("临时放行绑定用户与进程，普通命令不能冒用设备键，撤销取消并行旧卡", async () => {
  const { interactions: ix } = await import("../src/core/interactions.js");
  const policy = await import("../src/core/approval-policy.js");
  const key = "web:device-revoke";
  const spec = { kind: "approval", title: "桌面控制：apps", toolKey: "device:desktop", detail: "{}", scopedToolTask: true } as const;
  const add = (owner?: number, actor = admin.id) => ix.create(key, spec, 5000, owner, actor);
  const first = add(1);
  const second = add(1);
  const different = [add(2), add(1, alice.id), add(), ix.create(key, { ...spec, scopedToolTask: false }, 5000, 1)];
  const id = ix.listPending(key)[0]!.id;
  assert.equal(ix.decide(id, "allow-tool-session", "test"), undefined);
  assert.equal(ix.decide(id, "allow-tool-session", "test", alice.id), undefined);
  assert.ok(ix.decide(id, "allow-tool-session", "test", admin.id));
  assert.deepEqual((await Promise.all([first, second, add(1)])).map(x => x.settlement), Array(3).fill("allow-once"));
  assert.equal(ix.listPending(key).length, 4);
  const stale = ix.listPending(key)[0]!.id;
  policy.revokeToolAllowEverywhere(spec.toolKey);
  assert.equal(ix.decide(stale, "allow-tool-session", "test", admin.id), undefined);
  assert.equal(ix.listPending(key).length, 1);
  ix.cancelAll(key, "测试结束");
  assert.ok((await Promise.all(different)).every(x => x.settlement === "cancelled"));
  let nested: unknown = { field: "password" };
  for (let i = 0; i < 30; i++) nested = [nested];
  assert.equal(policy.classifyStructuredActionRisk({ title: "click", args: nested }).category, "credential");
});

test("macOS 托管部署、同版本外部替换、标记写入回滚与受控卸载", () => {
  const root = fs.mkdtempSync(path.join(home, "mac-deploy-"));
  const dir = path.join(root, "managed");
  const src = path.join(root, "staging.app");
  const app = path.join(root, "CuaDriver.app");
  fs.mkdirSync(path.join(src, "Contents", "MacOS"), { recursive: true });
  fs.writeFileSync(path.join(src, "Contents", "MacOS", "cua-driver"), "driver");
  fs.writeFileSync(path.join(src, "Contents", "Info.plist"), "plist");
  assert.ok(dc.deployMacApp(src, dir, app));
  const previous = dc.verifiedMacApp(dir, app)!;
  assert.ok(previous);
  const blocker = path.join(dir, ".managed-app.json." + process.pid + ".tmp");
  fs.mkdirSync(blocker);
  assert.throws(() => dc.deployMacApp(src, dir, app));
  assert.deepEqual(dc.verifiedMacApp(dir, app), previous);
  fs.rmdirSync(blocker);
  assert.ok(dc.deployMacApp(src, dir, app));
  assert.notEqual(dc.verifiedMacApp(dir, app)!.instance, previous.instance);
  fs.renameSync(app, app + ".managed");
  fs.cpSync(src, app, { recursive: true });
  assert.equal(dc.verifiedMacApp(dir, app), undefined);
  assert.equal(dc.removeManagedMacApp(dir, app), false);
  assert.equal(dc.deployMacApp(src, dir, app), false);
  assert.ok(fs.existsSync(app));
  fs.renameSync(app, app + ".external");
  fs.renameSync(app + ".managed", app);
  assert.ok(dc.removeManagedMacApp(dir, app));
  assert.ok(!fs.existsSync(app) && fs.existsSync(src) && fs.existsSync(app + ".external"));
});

test("macOS daemon 并发启动去重、归属核验、停止失败和超时均不误报就绪", async () => {
  const bin = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";
  const ok = (out: string) => ({ ok: true, code: 0, out });
  const offline = { ok: false, code: 1, out: "Cua Driver daemon is not running" };
  const status = (state: string) => ok("Cua Driver daemon is running\n  pid: 101\n  tool calls: " + state);
  let mode = "off", launches = 0, stops = 0;
  const exec = async (cmd: string, args: string[]) => {
    if (cmd === "/bin/ps") return ok(mode === "external" ? "/other" + bin : bin);
    if (args[0] === "status") return mode === "off" ? offline : status(mode === "open" ? "open" : "waiting for permissions");
    if (args[0] === "stop") { stops++; return { ...offline, out: "stop failed" }; }
    assert.equal(cmd, "/usr/bin/open");
    launches++;
    mode = "open";
    return ok("");
  };
  const start = () => dc.ensureDesktopDaemonReady(bin, { exec, managed: true, sleepMs: 1 });
  await Promise.all([start(), start(), start()]);
  assert.equal(launches, 1);
  mode = "external";
  await assert.rejects(start(), /其他路径/);
  assert.equal(stops, 0);
  mode = "gated";
  await assert.rejects(start(), /停止.*失败/);
  assert.equal(stops, 1);
  assert.equal(launches, 1);
  await assert.rejects(dc.ensureDesktopDaemonReady(bin, { exec: async () => ok("unknown") }), /无法确认/);
  await assert.rejects(dc.ensureDesktopDaemonReady(bin, {
    exec: async cmd => cmd === bin ? offline : ok(""), timeoutMs: 10, sleepMs: 1,
  }), /超时/);
  assert.ok(dc.parseDoctorReport("desktop", { ok: true, out: "[ok  ] input monitoring: not granted (optional, not used for sending input)" }).ok);
});
