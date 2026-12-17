import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-sys-metrics-"));
process.env.AGENT_LOFT_HOME = home;

const { config, loadConfig, saveConfig } = await import("../src/core/config.js");
const { createUser, updateUser } = await import("../src/core/users.js");
const { createSession } = await import("../src/channels/web/auth.js");
const { startWeb, stopWeb } = await import("../src/channels/web/server.js");
const {
  cgroupV2Ancestors,
  computeCpuPercent,
  cpuTimesTotal,
  createSystemMetricsSampler,
  parseCgroupMemory,
  parseCgroupV2Path,
  parseProcMeminfo,
  parseVmStat,
  readDiskMetrics,
  stopSystemMetrics,
} = await import("../src/core/system-metrics.js");

loadConfig();

function fakeCpu(user: number, sys: number, idle: number): os.CpuInfo {
  return {
    model: "Test CPU @ 3.0GHz",
    speed: 3000,
    times: { user, nice: 0, sys, idle, irq: 0 },
  };
}

test("CPU 时间片差值计算：正常占比、满载、全空闲与零增量保护", () => {
  const prev = cpuTimesTotal([fakeCpu(100, 50, 850), fakeCpu(100, 50, 850)]);
  const next = cpuTimesTotal([fakeCpu(250, 100, 1150), fakeCpu(250, 100, 1150)]);
  assert.equal(computeCpuPercent(prev, next), 40);
  assert.equal(computeCpuPercent(prev, prev), 0);
  assert.equal(computeCpuPercent({ idle: 100, total: 200 }, { idle: 100, total: 500 }), 100);
  assert.equal(computeCpuPercent({ idle: 100, total: 200 }, { idle: 400, total: 500 }), 0);
});

test("Linux /proc/meminfo 解析：优先 MemAvailable，老内核回退 MemFree+Buffers+Cached+SReclaimable", () => {
  const modern = parseProcMeminfo([
    "MemTotal:        8000000 kB",
    "MemFree:          500000 kB",
    "MemAvailable:    3200000 kB",
    "Buffers:          200000 kB",
    "Cached:          2000000 kB",
  ].join("\n"));
  assert.deepEqual(modern, { totalBytes: 8000000 * 1024, availableBytes: 3200000 * 1024 });

  const legacy = parseProcMeminfo([
    "MemTotal:        4000000 kB",
    "MemFree:          500000 kB",
    "Buffers:          100000 kB",
    "Cached:           900000 kB",
    "SReclaimable:     100000 kB",
  ].join("\n"));
  assert.deepEqual(legacy, { totalBytes: 4000000 * 1024, availableBytes: 1600000 * 1024 });

  assert.equal(parseProcMeminfo("invalid"), null);
});

test("cgroup v2 嵌套路径与内存限额解析：扣除 inactive_file，忽略 max 或超限额", () => {
  assert.equal(parseCgroupV2Path("0::/user.slice/user-1000.slice/agent-loft.service\n"), "/user.slice/user-1000.slice/agent-loft.service");
  assert.equal(parseCgroupV2Path("1:name=systemd:/foo\n"), null);
  assert.deepEqual(cgroupV2Ancestors("/user.slice/user-1000.slice/agent-loft.service"), [
    "/sys/fs/cgroup/user.slice/user-1000.slice/agent-loft.service",
    "/sys/fs/cgroup/user.slice/user-1000.slice",
    "/sys/fs/cgroup/user.slice",
    "/sys/fs/cgroup",
  ]);

  const limited = parseCgroupMemory(
    String(2 * 1024 ** 3),
    String(1.5 * 1024 ** 3),
    "anon 1073741824\ninactive_file 536870912\n",
    8 * 1024 ** 3,
  );
  assert.deepEqual(limited, {
    totalBytes: 2 * 1024 ** 3,
    usedBytes: 1 * 1024 ** 3,
    availableBytes: 1 * 1024 ** 3,
  });

  assert.equal(parseCgroupMemory("max\n", "1048576", undefined, 8 * 1024 ** 3), null);
  assert.equal(parseCgroupMemory(String(16 * 1024 ** 3), "1048576", undefined, 8 * 1024 ** 3), null);
});

test("macOS vm_stat 解析：识别 16384 字节页大小并汇总可回收页", () => {
  const raw = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                               10000.",
    "Pages active:                             80000.",
    "Pages inactive:                           20000.",
    "Pages speculative:                         5000.",
    "Pages purgeable:                           5000.",
  ].join("\n");
  const total = 16 * 1024 ** 3;
  const parsed = parseVmStat(raw, total);
  assert.deepEqual(parsed, { totalBytes: total, availableBytes: 40000 * 16384 });
});

test("工作区磁盘读取：真实目录返回容量、一级缺失路径回退父目录、深层不存在路径返回 null", async () => {
  const disk = await readDiskMetrics(home);
  assert.ok(disk !== null);
  assert.ok(disk.totalBytes > 0);
  assert.ok(disk.percent >= 0 && disk.percent <= 100);

  const missingChild = await readDiskMetrics(path.join(home, "not-yet-created"));
  assert.ok(missingChild !== null);
  assert.equal(missingChild.path, home);

  const missingDeep = await readDiskMetrics(path.join(home, "missing-a", "missing-b", "missing-c"));
  assert.equal(missingDeep, null);
});

test("SystemMetricsSampler：首次并发共享、缓存复用、历史截断、闲置重置与 stop 防重启", async () => {
  let clock = 10_000;
  let cpuStep = 0;
  let diskReads = 0;
  const cpuSeq = [
    [fakeCpu(100, 0, 900)],
    [fakeCpu(350, 0, 1650)],  // priming 25%
    [fakeCpu(850, 0, 2150)],  // next 50%
    [fakeCpu(1600, 0, 2400)], // next 75%
    [fakeCpu(2000, 0, 3000)], // 闲置恢复后的新 baseline
    [fakeCpu(2800, 0, 3200)], // 恢复后首次 Δtotal=1000, Δidle=200 => 80%
  ];
  const sampler = createSystemMetricsSampler({
    sampleIntervalMs: 40,
    idleTimeoutMs: 90,
    firstSampleDelayMs: 20,
    diskCacheMs: 100,
    maxHistory: 2,
    now: () => clock,
    readCpus: () => cpuSeq[Math.min(cpuStep++, cpuSeq.length - 1)]!,
    readMemory: () => ({
      totalBytes: 4 * 1024 ** 3,
      usedBytes: 2 * 1024 ** 3,
      availableBytes: 2 * 1024 ** 3,
      percent: 50,
      source: "proc",
    }),
    readDisk: () => {
      diskReads++;
      return {
        path: home,
        totalBytes: 100 * 1024 ** 3,
        usedBytes: 40 * 1024 ** 3,
        availableBytes: 60 * 1024 ** 3,
        percent: 40,
      };
    },
    readLoadAvg: () => [0.5, 0.4, 0.3],
    readProcess: () => ({ rssBytes: 128 * 1024 ** 2, heapUsedBytes: 64 * 1024 ** 2, uptimeSec: 120 }),
  });

  // 首次采样的计时器使用 unref。独立运行这条用例时没有 HTTP 监听器，需要保持事件循环直到断言结束。
  const keepAlive = setTimeout(() => {}, 20_000);
  try {
    // 1. 两个并发首次请求应共享同一次短窗口采样，无竞争且只记录 1 条历史
    const [a, b] = await Promise.all([sampler.get(home), sampler.get(home)]);
    assert.equal(a.cpu.percent, 25);
    assert.equal(b.cpu.percent, 25);
    assert.equal(a.history.length, 1);
    assert.equal(b.history.length, 1);
    assert.equal(diskReads, 1);
    assert.equal(sampler.active, true);

    // 2. 仍在采样间隔内：命中缓存不重复采样
    clock += 10;
    const cached = await sampler.get(home);
    assert.equal(cached.cpu.percent, 25);
    assert.equal(cached.history.length, 1);

    // 3. 超过采样间隔：再次采样并按 maxHistory=2 截断，且磁盘命中 100ms 缓存
    clock += 50;
    const second = await sampler.get(home);
    assert.equal(second.cpu.percent, 50);
    assert.equal(second.history.length, 2);
    assert.equal(diskReads, 1, "磁盘在 diskCacheMs 内不重复 statfs");

    clock += 50;
    const third = await sampler.get(home);
    assert.equal(third.cpu.percent, 75);
    assert.equal(third.history.length, 2);
    assert.deepEqual(third.history.map((p) => p.cpuPercent), [50, 75]);

    // 4. 模拟闲置超过 idleTimeoutMs：后台定时器自动停止并清空旧基线与历史
    clock += 200;
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(sampler.active, false, "闲置超时后应自动停止后台采样定时器");

    // 5. 闲置恢复：重新短窗口采样，不拼接跨时段旧历史
    const resumed = await sampler.get(home);
    assert.equal(resumed.cpu.percent, 80);
    assert.equal(resumed.history.length, 1, "闲置恢复后应从新历史开始，不连接跨时段旧折线");
    assert.equal(sampler.active, true);

    // 6. stop() 期间存在在途请求：完成后不应重新激活定时器
    sampler.stop();
    const pending = sampler.get(home);
    sampler.stop();
    await pending;
    assert.equal(sampler.active, false, "stop() 后在途请求落盘不得重新开启定时器");
  } finally {
    clearTimeout(keepAlive);
    sampler.stop();
  }
});

test("GET /api/system/metrics：仅管理员可访问，管理员降级后立即返回 403", { timeout: 20000 }, async (t) => {
  const root = path.join(home, "workspace");
  fs.mkdirSync(root, { recursive: true });
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  const base = `http://127.0.0.1:${port}`;
  saveConfig({ ...structuredClone(config()), workspaceRoot: root, web: { ...config().web, host: "127.0.0.1", port, quotaEnabled: false } });

  const admin = createUser({ name: "admin", password: "password-1", role: "admin" });
  const backupAdmin = createUser({ name: "admin2", password: "password-3", role: "admin" });
  const member = createUser({ name: "member", password: "password-2", role: "member" });
  const adminCookie = `aim_session=${createSession(admin.id, "127.0.0.1", "test")}`;
  const memberCookie = `aim_session=${createSession(member.id, "127.0.0.1", "test")}`;
  assert.ok(backupAdmin.id);

  await startWeb();
  t.after(async () => {
    stopSystemMetrics();
    await stopWeb();
  });

  assert.equal((await fetch(`${base}/api/system/metrics`)).status, 401, "未登录拒绝访问");
  assert.equal((await fetch(`${base}/api/system/metrics`, { headers: { Cookie: memberCookie } })).status, 403, "普通成员禁止访问宿主机监控");

  const res = await fetch(`${base}/api/system/metrics`, { headers: { Cookie: adminCookie } });
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    hostname: string;
    cpu: { percent: number; cores: number };
    memory: { totalBytes: number; usedBytes: number; availableBytes: number; percent: number };
    process: { rssBytes: number; heapUsedBytes: number };
    disk: { totalBytes: number; availableBytes: number; percent: number } | null;
    history: { at: number; cpuPercent: number; memPercent: number }[];
  };
  assert.ok(data.hostname.length > 0);
  assert.ok(data.cpu.cores >= 1);
  assert.ok(data.cpu.percent >= 0 && data.cpu.percent <= 100);
  assert.ok(data.memory.totalBytes > 0);
  assert.ok(data.memory.percent >= 0 && data.memory.percent <= 100);
  assert.ok(data.process.rssBytes > 0);
  assert.ok(data.disk && data.disk.totalBytes > 0);
  assert.ok(Array.isArray(data.history) && data.history.length >= 1);

  // 管理员降级为普通成员后，同一会话立即被拒绝
  updateUser(admin.id, { role: "member" });
  assert.equal((await fetch(`${base}/api/system/metrics`, { headers: { Cookie: adminCookie } })).status, 403, "管理员降级后立即失去监控访问权限");
});
