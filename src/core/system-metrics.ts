// 宿主机与 agent-loft 进程的资源监控采样：
// - CPU：通过相邻两次 os.cpus() 的时间片差值计算真实占比（跨 Linux / macOS / Windows）；
// - 内存：Linux 优先读 /proc/meminfo 的 MemAvailable，并沿 /proc/self/cgroup 祖先链查找 cgroup v2 有效限额；
//   macOS 异步采样 vm_stat（带缓存）；其余回退 os.freemem()；
// - 磁盘：异步 fs.promises.statfs（带 10 秒缓存），按 df 口径区分实际已用（bfree）与用户可用（bavail）；
// - 按需启停：仅在管理员请求时启动定时采样，闲置超过 idleTimeoutMs 自动停采并清空旧基线与历史，零后台开销。
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type CpuTotals = {
  idle: number;
  total: number;
};

export type MetricsPoint = {
  at: number;
  cpuPercent: number;
  memPercent: number;
};

export type MemoryMetrics = {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  percent: number;
  source: "cgroup" | "proc" | "vm_stat" | "os";
};

export type DiskMetrics = {
  path: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  percent: number;
};

export type SystemMetrics = {
  at: number;
  hostname: string;
  platform: NodeJS.Platform;
  arch: string;
  cpu: {
    percent: number;
    cores: number;
    model: string;
    loadAvg: [number, number, number] | null;
  };
  memory: MemoryMetrics;
  process: {
    rssBytes: number;
    heapUsedBytes: number;
    uptimeSec: number;
  };
  disk: DiskMetrics | null;
  history: MetricsPoint[];
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return round1(Math.max(0, Math.min(100, value)));
}

/** 汇总所有逻辑核的累计 CPU 时间片（毫秒） */
export function cpuTimesTotal(cpus: readonly os.CpuInfo[]): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** 根据两次 CPU 时间片采样计算使用率（0~100，保留 1 位小数） */
export function computeCpuPercent(prev: CpuTotals, next: CpuTotals): number {
  const deltaTotal = next.total - prev.total;
  const deltaIdle = next.idle - prev.idle;
  if (deltaTotal <= 0) return 0;
  return clampPercent(((deltaTotal - Math.max(0, deltaIdle)) / deltaTotal) * 100);
}

/** 解析 Linux /proc/meminfo，优先使用 MemAvailable（与 free -h 口径一致） */
export function parseProcMeminfo(raw: string): { totalBytes: number; availableBytes: number } | null {
  const values = new Map<string, number>();
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i.exec(line);
    if (m) values.set(m[1]!, Number(m[2]!) * 1024);
  }
  const totalBytes = values.get("MemTotal");
  if (!totalBytes || totalBytes <= 0) return null;
  const available = values.get("MemAvailable");
  if (available !== undefined && available >= 0) {
    return { totalBytes, availableBytes: Math.min(totalBytes, available) };
  }
  const free = values.get("MemFree") ?? 0;
  const buffers = values.get("Buffers") ?? 0;
  const cached = values.get("Cached") ?? 0;
  const reclaimable = values.get("SReclaimable") ?? 0;
  return { totalBytes, availableBytes: Math.min(totalBytes, free + buffers + cached + reclaimable) };
}

/** 解析 /proc/self/cgroup 中的 cgroup v2 相对路径（形如 0::/user.slice/...） */
export function parseCgroupV2Path(raw: string): string | null {
  for (const line of raw.split(/\r?\n/)) {
    const m = /^0::(.+)$/.exec(line.trim());
    if (m) {
      const rel = m[1]!.trim();
      return rel.startsWith("/") ? rel : `/${rel}`;
    }
  }
  return null;
}

/** 构造从当前 cgroup 目录逐级向上到根 /sys/fs/cgroup 的路径列表 */
export function cgroupV2Ancestors(relPath: string, root = "/sys/fs/cgroup"): string[] {
  const normalized = path.posix.normalize(relPath.startsWith("/") ? relPath : `/${relPath}`);
  const dirs: string[] = [];
  let curr = normalized;
  while (true) {
    const full = curr === "/" ? root : path.posix.join(root, curr);
    if (!dirs.includes(full)) dirs.push(full);
    if (curr === "/" || curr === ".") break;
    const parent = path.posix.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return dirs;
}

/** 解析 cgroup v2 内存限额与当前用量（优先扣除可回收文件页缓存 inactive_file） */
export function parseCgroupMemory(
  maxRaw: string,
  currentRaw: string,
  statRaw?: string,
  hostTotalBytes?: number,
): { totalBytes: number; usedBytes: number; availableBytes: number } | null {
  const maxStr = maxRaw.trim();
  if (!maxStr || maxStr === "max") return null;
  const limit = Number(maxStr);
  const current = Number(currentRaw.trim());
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(current) || current < 0) return null;
  if (hostTotalBytes && limit >= hostTotalBytes) return null;
  let inactiveFile = 0;
  if (statRaw) {
    const m = /^inactive_file\s+(\d+)/m.exec(statRaw);
    if (m) inactiveFile = Number(m[1]!);
  }
  const usedBytes = Math.min(limit, Math.max(0, current - inactiveFile));
  const availableBytes = Math.max(0, limit - usedBytes);
  return { totalBytes: limit, usedBytes, availableBytes };
}

/** 解析 macOS vm_stat 输出，估算含可回收缓存的可用内存 */
export function parseVmStat(raw: string, totalBytes: number): { totalBytes: number; availableBytes: number } | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const pageMatch = /page size of (\d+) bytes/i.exec(raw);
  const pageSize = pageMatch ? Number(pageMatch[1]!) : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const readPages = (label: string): number => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?`, "mi").exec(raw);
    return m ? Number(m[1]!) : 0;
  };
  const free = readPages("Pages free");
  const inactive = readPages("Pages inactive");
  const speculative = readPages("Pages speculative");
  const purgeable = readPages("Pages purgeable");
  const totalPages = free + inactive + speculative + purgeable;
  if (totalPages <= 0) return null;
  return { totalBytes, availableBytes: Math.min(totalBytes, totalPages * pageSize) };
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

/** 沿进程所属 cgroup v2 祖先链查找最严格的有效内存限额 */
async function readCgroupV2Memory(hostTotalBytes: number): Promise<{ totalBytes: number; usedBytes: number; availableBytes: number } | null> {
  const procCgroup = await readOptionalFile("/proc/self/cgroup");
  const rel = procCgroup ? parseCgroupV2Path(procCgroup) : "/";
  const dirs = cgroupV2Ancestors(rel ?? "/");
  let strictest: { totalBytes: number; usedBytes: number; availableBytes: number } | null = null;

  for (const dir of dirs) {
    const [cgMax, cgCur] = await Promise.all([
      readOptionalFile(path.posix.join(dir, "memory.max")),
      readOptionalFile(path.posix.join(dir, "memory.current")),
    ]);
    if (!cgMax || !cgCur) continue;
    const cgStat = (await readOptionalFile(path.posix.join(dir, "memory.stat"))) ?? undefined;
    const parsed = parseCgroupMemory(cgMax, cgCur, cgStat, hostTotalBytes);
    if (parsed && (!strictest || parsed.totalBytes < strictest.totalBytes)) {
      strictest = parsed;
    }
  }
  return strictest;
}

let cachedVmStat: { at: number; data: MemoryMetrics | null } = { at: 0, data: null };

export async function readMemoryMetrics(platform: NodeJS.Platform = process.platform): Promise<MemoryMetrics> {
  const osTotal = os.totalmem();
  const osFree = os.freemem();

  if (platform === "linux") {
    const procRaw = await readOptionalFile("/proc/meminfo");
    const hostMem = procRaw ? parseProcMeminfo(procRaw) : null;
    const hostTotal = hostMem?.totalBytes ?? osTotal;

    const cg = await readCgroupV2Memory(hostTotal);
    if (cg) {
      return {
        ...cg,
        percent: clampPercent((cg.usedBytes / cg.totalBytes) * 100),
        source: "cgroup",
      };
    }

    if (hostMem) {
      const usedBytes = Math.max(0, hostMem.totalBytes - hostMem.availableBytes);
      return {
        totalBytes: hostMem.totalBytes,
        usedBytes,
        availableBytes: hostMem.availableBytes,
        percent: clampPercent((usedBytes / hostMem.totalBytes) * 100),
        source: "proc",
      };
    }
  }

  if (platform === "darwin") {
    const now = Date.now();
    if (now - cachedVmStat.at < 2000 && cachedVmStat.data) return cachedVmStat.data;
    try {
      const { stdout } = await execFileAsync("vm_stat", [], { encoding: "utf8", timeout: 1000 });
      const parsed = parseVmStat(stdout, osTotal);
      if (parsed) {
        const usedBytes = Math.max(0, parsed.totalBytes - parsed.availableBytes);
        const result: MemoryMetrics = {
          totalBytes: parsed.totalBytes,
          usedBytes,
          availableBytes: parsed.availableBytes,
          percent: clampPercent((usedBytes / parsed.totalBytes) * 100),
          source: "vm_stat",
        };
        cachedVmStat = { at: now, data: result };
        return result;
      }
    } catch {
      // 回退到 os.freemem()
    }
  }

  const usedBytes = Math.max(0, osTotal - osFree);
  return {
    totalBytes: osTotal,
    usedBytes,
    availableBytes: osFree,
    percent: osTotal > 0 ? clampPercent((usedBytes / osTotal) * 100) : 0,
    source: "os",
  };
}

/** 读取目标路径所在挂载点磁盘容量（按 df 口径：已用基于 bfree，可用基于 bavail，不把 root 保留块算进已用） */
export async function readDiskMetrics(targetPath: string): Promise<DiskMetrics | null> {
  try {
    const resolved = path.resolve(targetPath);
    const probePath = fs.existsSync(resolved) ? resolved : path.dirname(resolved);
    const st = await fsp.statfs(probePath);
    const blockSize = Number(st.bsize);
    const blocks = Number(st.blocks);
    const bfree = Number(st.bfree);
    const bavail = Number(st.bavail);
    const totalBytes = blockSize * blocks;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(bfree) || !Number.isFinite(bavail)) {
      return null;
    }
    const freeBytes = Math.max(0, Math.min(totalBytes, blockSize * bfree));
    const availableBytes = Math.max(0, Math.min(totalBytes, blockSize * bavail));
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usableTotal = usedBytes + availableBytes;
    return {
      path: probePath,
      totalBytes,
      usedBytes,
      availableBytes,
      percent: usableTotal > 0 ? clampPercent((usedBytes / usableTotal) * 100) : 0,
    };
  } catch {
    return null;
  }
}

export type SamplerOptions = {
  sampleIntervalMs?: number;
  idleTimeoutMs?: number;
  firstSampleDelayMs?: number;
  diskCacheMs?: number;
  maxHistory?: number;
  now?: () => number;
  readCpus?: () => os.CpuInfo[];
  readMemory?: () => MemoryMetrics | Promise<MemoryMetrics>;
  readDisk?: (dir: string) => DiskMetrics | null | Promise<DiskMetrics | null>;
  readLoadAvg?: () => [number, number, number] | null;
  readProcess?: () => { rssBytes: number; heapUsedBytes: number; uptimeSec: number };
};

export class SystemMetricsSampler {
  private readonly sampleIntervalMs: number;
  private readonly idleTimeoutMs: number;
  private readonly firstSampleDelayMs: number;
  private readonly diskCacheMs: number;
  private readonly maxHistory: number;
  private readonly now: () => number;
  private readonly readCpus: () => os.CpuInfo[];
  private readonly readMemory: () => MemoryMetrics | Promise<MemoryMetrics>;
  private readonly readDisk: (dir: string) => DiskMetrics | null | Promise<DiskMetrics | null>;
  private readonly readLoadAvg: () => [number, number, number] | null;
  private readonly readProcess: () => { rssBytes: number; heapUsedBytes: number; uptimeSec: number };

  private timer: NodeJS.Timeout | null = null;
  private generation = 0;
  private lastCpu: CpuTotals | null = null;
  private lastAccessAt = 0;
  private lastDiskPath = process.cwd();
  private cachedDisk: { path: string; at: number; data: DiskMetrics | null } | null = null;
  private lastSnapshot: SystemMetrics | null = null;
  private history: MetricsPoint[] = [];
  private inflight: Promise<SystemMetrics> | null = null;

  constructor(opts: SamplerOptions = {}) {
    this.sampleIntervalMs = opts.sampleIntervalMs ?? 2_000;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30_000;
    this.firstSampleDelayMs = opts.firstSampleDelayMs ?? 120;
    this.diskCacheMs = opts.diskCacheMs ?? 10_000;
    this.maxHistory = opts.maxHistory ?? 30;
    this.now = opts.now ?? (() => Date.now());
    this.readCpus = opts.readCpus ?? (() => os.cpus());
    this.readMemory = opts.readMemory ?? (() => readMemoryMetrics());
    this.readDisk = opts.readDisk ?? ((dir) => readDiskMetrics(dir));
    this.readLoadAvg =
      opts.readLoadAvg ??
      (() => {
        if (process.platform === "win32") return null;
        const [m1, m5, m15] = os.loadavg();
        return [round1(m1 ?? 0), round1(m5 ?? 0), round1(m15 ?? 0)];
      });
    this.readProcess =
      opts.readProcess ??
      (() => {
        const mem = process.memoryUsage();
        return {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          uptimeSec: Math.round(process.uptime()),
        };
      });
  }

  /** 是否正在后台定时采样（供测试断言按需启停） */
  get active(): boolean {
    return this.timer !== null;
  }

  /** 立即拉取最新资源快照；首次请求会做一次短窗口采样，并发请求共享同一次在途采样 */
  async get(diskPath = process.cwd()): Promise<SystemMetrics> {
    const gen = this.generation;
    this.lastAccessAt = this.now();
    this.lastDiskPath = diskPath;

    // 优先复用在途采样（含首次短窗口 priming），彻底避免并发竞争与重复历史点
    if (this.inflight) {
      const snap = await this.inflight;
      if (this.generation === gen) this.ensureTimer(gen);
      return this.cloneSnapshot(snap);
    }

    if (this.lastSnapshot && this.now() - this.lastSnapshot.at < this.sampleIntervalMs) {
      this.ensureTimer(gen);
      return this.cloneSnapshot(this.lastSnapshot);
    }

    const work = !this.lastCpu
      ? this.primeFirstSample(diskPath, gen)
      : this.sampleOnce(diskPath, gen);

    const tracked = work.finally(() => {
      if (this.inflight === tracked) this.inflight = null;
    });
    this.inflight = tracked;

    const snap = await tracked;
    if (this.generation === gen) this.ensureTimer(gen);
    return this.cloneSnapshot(snap);
  }

  /** 停止后台定时器并重置旧基线与历史，避免闲置恢复后 CPU 变成跨小时均值或折线跨时段断层 */
  stop(): void {
    this.generation++;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.inflight = null;
    this.lastCpu = null;
    this.lastSnapshot = null;
    this.cachedDisk = null;
    this.history = [];
  }

  private async primeFirstSample(diskPath: string, gen: number): Promise<SystemMetrics> {
    const baseline = cpuTimesTotal(this.readCpus());
    if (this.firstSampleDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.firstSampleDelayMs).unref());
    }
    return this.sampleOnce(diskPath, gen, baseline);
  }

  private async readDiskCached(diskPath: string): Promise<DiskMetrics | null> {
    const at = this.now();
    if (this.cachedDisk && this.cachedDisk.path === diskPath && at - this.cachedDisk.at < this.diskCacheMs) {
      return this.cachedDisk.data;
    }
    const data = await this.readDisk(diskPath);
    this.cachedDisk = { path: diskPath, at: this.now(), data };
    return data;
  }

  private async sampleOnce(diskPath: string, gen: number, explicitPrevCpu?: CpuTotals): Promise<SystemMetrics> {
    const [memory, disk] = await Promise.all([
      Promise.resolve(this.readMemory()),
      this.readDiskCached(diskPath),
    ]);
    const at = this.now();
    const cpus = this.readCpus();
    const currCpu = cpuTimesTotal(cpus);
    const prevCpu = explicitPrevCpu ?? this.lastCpu;
    const cpuPercent = prevCpu ? computeCpuPercent(prevCpu, currCpu) : 0;
    const proc = this.readProcess();

    const firstModel = cpus[0]?.model?.trim() || "";
    const point: MetricsPoint = { at, cpuPercent, memPercent: memory.percent };

    if (this.generation === gen) {
      this.lastCpu = currCpu;
      this.history.push(point);
      if (this.history.length > this.maxHistory) {
        this.history.splice(0, this.history.length - this.maxHistory);
      }
    }

    const snap: SystemMetrics = {
      at,
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpu: {
        percent: cpuPercent,
        cores: cpus.length,
        model: firstModel,
        loadAvg: this.readLoadAvg(),
      },
      memory,
      process: proc,
      disk,
      history: this.generation === gen ? this.history.slice() : [point],
    };
    if (this.generation === gen) this.lastSnapshot = snap;
    return snap;
  }

  private ensureTimer(gen: number): void {
    if (this.timer || this.generation !== gen) return;
    this.timer = setInterval(() => {
      if (this.generation !== gen) return;
      if (this.now() - this.lastAccessAt > this.idleTimeoutMs) {
        this.stop();
        return;
      }
      if (this.inflight) return;
      const tracked = this.sampleOnce(this.lastDiskPath, gen).finally(() => {
        if (this.inflight === tracked) this.inflight = null;
      });
      this.inflight = tracked;
      void tracked.catch(() => {});
    }, this.sampleIntervalMs);
    this.timer.unref();
  }

  private cloneSnapshot(snap: SystemMetrics): SystemMetrics {
    return {
      ...snap,
      cpu: { ...snap.cpu, loadAvg: snap.cpu.loadAvg ? [...snap.cpu.loadAvg] : null },
      memory: { ...snap.memory },
      process: { ...snap.process },
      disk: snap.disk ? { ...snap.disk } : null,
      history: snap.history.map((p) => ({ ...p })),
    };
  }
}

export function createSystemMetricsSampler(opts?: SamplerOptions): SystemMetricsSampler {
  return new SystemMetricsSampler(opts);
}

const defaultSampler = new SystemMetricsSampler();

export function getSystemMetrics(workspacePath: string): Promise<SystemMetrics> {
  return defaultSampler.get(workspacePath);
}

export function stopSystemMetrics(): void {
  defaultSampler.stop();
}
