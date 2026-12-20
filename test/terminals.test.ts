import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-terminals-"));
process.env.AGENT_LOFT_HOME = home;

const { loadConfig, config, saveConfig } = await import("../src/core/config.js");
loadConfig();
const users = await import("../src/core/users.js");
const pty = await import("../src/core/pty.js");
const terms = await import("../src/core/terminals.js");

test("node-pty spawn-helper：macOS 缺少执行权限时自动补 +x，无权限修改时给出明确提示", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aim-pty-helper-"));
  const prebuildDir = path.join(root, "prebuilds", "darwin-arm64");
  fs.mkdirSync(prebuildDir, { recursive: true });
  fs.writeFileSync(path.join(prebuildDir, "pty.node"), "");
  const helper = path.join(prebuildDir, "spawn-helper");
  fs.writeFileSync(helper, "");
  fs.chmodSync(helper, 0o644);

  // 非 macOS 不处理
  const linuxRes = pty.ensureSpawnHelperExecutable(root, { platform: "linux", arch: "arm64" });
  assert.deepEqual(linuxRes, { ok: true, fixed: false });
  assert.equal(fs.statSync(helper).mode & 0o777, 0o644);

  // 自动修复失败（如 sudo 安装后普通用户运行）：给出 sudo chmod 提示
  const failRes = pty.ensureSpawnHelperExecutable(root, {
    platform: "darwin",
    arch: "arm64",
    chmod: () => {
      throw new Error("EPERM: operation not permitted");
    },
  });
  assert.equal(failRes.ok, false);
  if (!failRes.ok) {
    assert.equal(failRes.path, helper);
    assert.match(failRes.reason, /sudo chmod \+x/);
    assert.ok(failRes.reason.includes(helper));
  }

  // 有写权限时自动补 +x，再次检查不再重复修改
  const fixedRes = pty.ensureSpawnHelperExecutable(root, { platform: "darwin", arch: "arm64" });
  assert.deepEqual(fixedRes, { ok: true, fixed: true, path: helper });
  assert.equal(fs.statSync(helper).mode & 0o111, 0o111);
  const againRes = pty.ensureSpawnHelperExecutable(root, { platform: "darwin", arch: "arm64" });
  assert.deepEqual(againRes, { ok: true, fixed: false, path: helper });

  // build/Release 存在 pty.node 时优先检查 build/Release/spawn-helper
  const releaseDir = path.join(root, "build", "Release");
  fs.mkdirSync(releaseDir, { recursive: true });
  fs.writeFileSync(path.join(releaseDir, "pty.node"), "");
  const relHelper = path.join(releaseDir, "spawn-helper");
  fs.writeFileSync(relHelper, "");
  fs.chmodSync(relHelper, 0o644);
  const relRes = pty.ensureSpawnHelperExecutable(root, { platform: "darwin", arch: "arm64" });
  assert.deepEqual(relRes, { ok: true, fixed: true, path: relHelper });
  assert.equal(fs.statSync(relHelper).mode & 0o111, 0o111);

  fs.rmSync(root, { recursive: true, force: true });
});

test("输出记录：重连时只补 since 之后的，早于记录开头的整屏重画", () => {
  const log = new terms.OutputLog(100);
  log.append("hello ");
  log.append("world");
  assert.deepEqual(log.since(6), { reset: false, data: "world" });
  assert.deepEqual(log.since(11), { reset: false, data: "" });
  // 第一次打开（-1）、来自别的进程的数（比 total 大）：整屏重画
  assert.deepEqual(log.since(-1), { reset: true, data: "hello world" });
  assert.equal(log.since(99).reset, true);

  // 超出上限后从换行处截掉前面的
  for (let i = 0; i < 30; i++) log.append(`line ${i}\n`);
  const all = log.since(-1).data;
  assert.ok(all.length <= 125);
  assert.ok(all.startsWith("line "), all);
  assert.ok(all.endsWith("line 29\n"));
  assert.equal(log.since(0).reset, true);
  const tail = log.since(log.total - 8);
  assert.deepEqual(tail, { reset: false, data: "line 29\n" });
});

test("权限：管理员能用，成员要单独开；停用、总开关关掉都不能用", () => {
  const admin = users.createUser({ name: "boss", password: "password-1", role: "admin" });
  const member = users.createUser({ name: "guest", password: "password-2" });
  assert.equal(terms.canUseTerminal(users.getUser(admin.id)), true);
  assert.equal(terms.canUseTerminal(users.getUser(member.id)), false);

  users.updateUser(member.id, { remote: true });
  assert.equal(terms.canUseTerminal(users.getUser(member.id)), true);
  users.updateUser(member.id, { disabled: true });
  assert.equal(terms.canUseTerminal(users.getUser(member.id)), false);
  users.updateUser(member.id, { disabled: false, remote: false });
  assert.equal(users.getUser(member.id)!.remote, undefined);
  assert.equal(terms.canUseTerminal(users.getUser(member.id)), false);

  const cfg = structuredClone(config());
  cfg.remote.terminal = false;
  saveConfig(cfg);
  assert.equal(terms.canUseTerminal(users.getUser(admin.id)), false);
  cfg.remote.terminal = true;
  saveConfig(cfg);
  assert.equal(terms.canUseTerminal(undefined), false);
});

test("开终端、收发、按 since 接上；成员不能开；权限收回时 shell 结束", { skip: !terms.terminalAvailability().available }, async () => {
  terms.watchTerminalAccess();
  const admin = users.findUserByName("boss")!;
  const member = users.findUserByName("guest")!;
  assert.throws(() => terms.createTerminal(member, {}), /权限/);

  const info = terms.createTerminal(admin, { cwd: home, cols: 100, rows: 30 });
  assert.equal(info.cwd, home);
  assert.equal(terms.getTerminal(info.id, member.id), undefined, "别人的终端当不存在");

  const got: unknown[] = [];
  let closed: number | null = null;
  const peer = { send: (m: unknown) => got.push(m), close: (code: number) => (closed = code) };
  assert.equal(terms.attachTerminal(info.id, member.id, peer, -1), false);
  assert.equal(terms.attachTerminal(info.id, admin.id, peer, -1), true);
  terms.writeTerminal(info.id, "echo aloft-$((40+2))\r");
  const output = () => got.map((m) => (m as { d?: string }).d ?? "").join("");
  for (let i = 0; i < 50 && !output().includes("aloft-42"); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(output(), /aloft-42/);

  // 断开再接上：since 等于收到的总数，就不用重放
  terms.detachTerminal(info.id, peer);
  const seen = got.reduce<number>((n, m) => {
    const msg = m as { t: string; d: string; total?: number };
    return msg.t === "a" ? msg.total! : n + msg.d.length;
  }, 0);
  const again: { t: string; reset?: boolean; d?: string }[] = [];
  terms.attachTerminal(info.id, admin.id, { send: (m) => again.push(m as never), close: () => {} }, seen);
  assert.equal(again[0]!.t, "a");
  assert.equal(again[0]!.reset, false);

  // 降成成员：shell 立刻结束
  const other = users.createUser({ name: "boss2", password: "password-3", role: "admin" });
  users.updateUser(admin.id, { role: "member" });
  assert.equal(terms.getTerminal(info.id, admin.id), undefined);
  assert.ok(again.some((m) => m.t === "x"));
  users.updateUser(admin.id, { role: "admin" });
  users.removeUser(other.id);
  assert.equal(closed, null, "已经断开的页面不会再被通知");
  terms.killAllTerminals();
});

test("对话终端按用户、会话和启动目录复用；目录失效时拒绝打开", { skip: !terms.terminalAvailability().available }, (t) => {
  const admin = users.findUserByName("boss")!;
  const member = users.createUser({ name: "remote-member", password: "password-3", remote: true });
  t.after(() => terms.killAllTerminals());
  const cwd = fs.mkdtempSync(path.join(home, "project-"));
  const open = () => terms.createTerminal(admin, { cwd }, "web:a");
  const first = open();
  assert.equal(first.cwd, cwd);
  assert.equal(open().id, first.id);
  assert.notEqual(terms.createTerminal(admin, { cwd }, "web:b").id, first.id);
  assert.notEqual(terms.createTerminal(users.getUser(member.id)!, { cwd }, "web:a").id, first.id);
  assert.notEqual(terms.createTerminal(admin, { cwd: home }, "web:a").id, first.id);
  assert.notEqual(terms.createTerminal(admin, { cwd }).id, first.id);
  terms.killTerminal(first.id);
  assert.notEqual(open().id, first.id);
  fs.rmdirSync(cwd);
  assert.throws(open, /当前会话目录/);
});

test("远程桌面：权限跟着远程控制走，总开关关了谁都不能用；用已有的 VNC 服务时直接给配置里的地址", async () => {
  const desktop = await import("../src/core/desktop.js");
  const admin = users.findUserByName("boss")!;
  const member = users.findUserByName("guest")!;
  assert.equal(desktop.canUseDesktop(admin), true);
  assert.equal(desktop.canUseDesktop(member), false);
  users.updateUser(member.id, { remote: true });
  assert.equal(desktop.canUseDesktop(users.getUser(member.id)), true);
  users.updateUser(member.id, { remote: false });

  const cfg = structuredClone(config());
  cfg.remote.desktopSource = "vnc";
  cfg.remote.vncHost = "127.0.0.1";
  cfg.remote.vncPort = 5999;
  cfg.remote.vncPassword = "secret";
  saveConfig(cfg);
  assert.deepEqual(desktop.desktopAvailability(), { available: true, source: "vnc" });
  assert.deepEqual(await desktop.desktopTarget(), { host: "127.0.0.1", port: 5999, password: "secret" });
  assert.equal(desktop.desktopRunning(), false, "用已有的服务时不起 x11vnc");

  cfg.remote.desktop = false;
  saveConfig(cfg);
  assert.equal(desktop.canUseDesktop(admin), false);
  cfg.remote.desktop = true;
  cfg.remote.desktopSource = "auto";
  cfg.remote.display = ":987";
  saveConfig(cfg);
  const st = desktop.desktopAvailability();
  if (process.platform === "linux") {
    assert.equal(st.available, false);
    assert.match(st.reason!, /:987/);
  }
});

test("macOS 隔离 PTY：多次 spawn/kill 后主进程零 /dev/ptmx、revoked 与 kqueue 泄漏", { skip: process.platform !== "darwin" || !terms.terminalAvailability().available }, async () => {
  const { pty: ptyMod } = pty.loadNodePty();
  assert.ok(ptyMod);

  const countLeaks = () => {
    const out = execFileSync("lsof", ["-p", String(process.pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    let ptmx = 0;
    let revoked = 0;
    let kqueue = 0;
    for (const line of out.split("\n")) {
      if (line.endsWith(" /dev/ptmx")) ptmx++;
      if (line.endsWith(" (revoked)")) revoked++;
      if (line.includes(" KQUEUE ")) kqueue++;
    }
    return { ptmx, revoked, kqueue };
  };

  const before = countLeaks();

  // 1) 连续 8 次正常退出的 PTY，验证输出完整与退出码准确
  for (let i = 0; i < 8; i++) {
    const out: string[] = [];
    const code = await new Promise<number>((resolve) => {
      const proc = ptyMod.spawn("/bin/sh", ["-c", `echo pty-run-${i}`], { cols: 80, rows: 24, cwd: home });
      proc.onData((chunk) => out.push(chunk));
      proc.onExit(({ exitCode }) => resolve(exitCode));
    });
    assert.equal(code, 0);
    assert.match(out.join(""), new RegExp(`pty-run-${i}`));
  }

  // 2) 连续 4 次主动 kill 的长驻 PTY（模拟 quota 探测读完后主动 kill），验证 resize/kill 都能干净回收
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => {
      const proc = ptyMod.spawn("/bin/sh", ["-c", "sleep 30"], { cols: 100, rows: 30, cwd: home });
      proc.onExit(() => resolve());
      proc.resize(132, 42);
      setTimeout(() => proc.kill(), 40);
    });
  }

  // 给内核极短时间回收已退出的子进程 FD
  await new Promise((r) => setTimeout(r, 100));
  const after = countLeaks();
  assert.equal(after.ptmx, before.ptmx, `主进程 /dev/ptmx 泄漏：before=${before.ptmx}, after=${after.ptmx}`);
  assert.equal(after.revoked, before.revoked, `主进程 revoked FD 泄漏：before=${before.revoked}, after=${after.revoked}`);
  assert.equal(after.kqueue, before.kqueue, `主进程 kqueue 泄漏：before=${before.kqueue}, after=${after.kqueue}`);
});
