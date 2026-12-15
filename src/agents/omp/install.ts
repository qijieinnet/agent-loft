// OMP（Oh My Pi）服务端自动安装与探测：异步单飞任务 + 轮询状态，装好后自动回填绝对路径。
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config, saveConfig } from "../../core/config.js";
import { invalidateHealth } from "../health.js";
import { ompEnv, ompPath, resetCatalogCache } from "./sdk.js";

export type OmpInstallStatus = {
  installed: boolean;
  path?: string;
  version?: string;
  needsPathUpdate?: boolean;
  busy: boolean;
  ok?: boolean;
  via?: string;
  method: string;
  platformSupported: boolean;
  unsupportedReason?: string;
  output?: string;
  error?: string;
};

type InstallPlan = {
  supported: boolean;
  via: string;
  cmd?: string;
  args?: string[];
  display: string;
  reason?: string;
};

type ProbeResult = {
  installed: boolean;
  path?: string;
  version?: string;
  needsPathUpdate?: boolean;
};

type RunResult = { code: number; out: string };
type InstallerDeps = {
  probe?: () => Promise<ProbeResult>;
  plan?: () => Promise<InstallPlan>;
  exec?: (cmd: string, args: string[], env: NodeJS.ProcessEnv, onChunk: (chunk: string) => void) => Promise<RunResult>;
  onInstalled?: (foundPath: string) => void;
};

const MAX_OUTPUT = 4000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

let deps: InstallerDeps = {};
let activeJob: Promise<void> | null = null;
let startFlight: Promise<OmpInstallStatus> | null = null;
let lastState: {
  busy: boolean;
  ok?: boolean;
  via?: string;
  output: string;
  error?: string;
} = { busy: false, output: "" };

/** 测试辅助：注入探测/安装执行器，不触网也不改系统环境。 */
export function _setOmpInstallerDepsForTest(next?: InstallerDeps): void {
  deps = next ?? {};
  activeJob = null;
  startFlight = null;
  lastState = { busy: false, output: "" };
}

function appendTail(prev: string, chunk: string): string {
  const next = prev + chunk;
  return next.length > MAX_OUTPUT ? next.slice(-MAX_OUTPUT) : next;
}

function execVersion(cmd: string, env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<{ ok: boolean; version?: string }> {
  return new Promise((resolve) => {
    execFile(cmd, ["--version"], { env, timeout: timeoutMs, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false });
        return;
      }
      const line = (stdout || stderr).trim().split("\n").pop()?.trim();
      resolve({ ok: true, ...(line ? { version: line } : {}) });
    });
  });
}

function candidatePaths(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") {
    return [
      path.join(home, ".local", "bin", "omp.exe"),
      path.join(home, ".bun", "bin", "omp.exe"),
    ];
  }
  return [
    path.join(home, ".local", "bin", "omp"),
    path.join(home, ".bun", "bin", "omp"),
    "/opt/homebrew/bin/omp",
    "/usr/local/bin/omp",
  ];
}

export async function probeOmpInstalled(): Promise<ProbeResult> {
  if (deps.probe) return deps.probe();
  let configured: string;
  let env: NodeJS.ProcessEnv;
  try {
    configured = ompPath();
    env = ompEnv();
  } catch {
    return { installed: false };
  }
  const direct = await execVersion(configured, env);
  if (direct.ok) {
    return { installed: true, path: configured, version: direct.version, needsPathUpdate: false };
  }
  // 只有配置为裸命令名 "omp" 时，才自动探测常见安装位置（系统服务 PATH 通常不含 ~/.local/bin）
  if (configured === "omp") {
    for (const candidate of candidatePaths()) {
      if (!fs.existsSync(candidate)) continue;
      const check = await execVersion(candidate, env);
      if (check.ok) {
        return { installed: true, path: candidate, version: check.version, needsPathUpdate: true };
      }
    }
  }
  return { installed: false };
}

function findTool(names: string[], extraPaths: string[]): Promise<string | null> {
  const env = ompEnv();
  return (async () => {
    for (const candidate of [...names, ...extraPaths]) {
      if (path.isAbsolute(candidate) && !fs.existsSync(candidate)) continue;
      const ok = await new Promise<boolean>((resolve) => {
        execFile(candidate, ["--version"], { env, timeout: 5_000 }, (err) => resolve(!err));
      });
      if (ok) return candidate;
    }
    return null;
  })();
}

async function detectInstallPlan(): Promise<InstallPlan> {
  if (deps.plan) return deps.plan();
  const home = os.homedir();
  const bunPaths = process.platform === "win32"
    ? [path.join(home, ".bun", "bin", "bun.exe")]
    : [path.join(home, ".bun", "bin", "bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"];
  if (process.platform === "win32") {
    const bun = await findTool(["bun"], bunPaths);
    if (bun) {
      return {
        supported: true,
        via: "bun",
        cmd: bun,
        args: ["install", "-g", "@oh-my-pi/pi-coding-agent"],
        display: "bun install -g @oh-my-pi/pi-coding-agent",
      };
    }
    return {
      supported: false,
      via: "",
      display: "bun install -g @oh-my-pi/pi-coding-agent",
      reason: "Windows 下自动安装需要 bun，请先安装 bun 或在终端手动安装 OMP。",
    };
  }
  const curl = await findTool(["curl"], ["/usr/bin/curl", "/usr/local/bin/curl", "/opt/homebrew/bin/curl"]);
  if (curl) {
    return {
      supported: true,
      via: "omp.sh 安装脚本",
      cmd: "/bin/sh",
      args: ["-c", `"${curl}" -fsSL https://omp.sh/install | /bin/sh`],
      display: "curl -fsSL https://omp.sh/install | sh",
    };
  }
  const bun = await findTool(["bun"], bunPaths);
  if (bun) {
    return {
      supported: true,
      via: "bun",
      cmd: bun,
      args: ["install", "-g", "@oh-my-pi/pi-coding-agent"],
      display: "bun install -g @oh-my-pi/pi-coding-agent",
    };
  }
  return {
    supported: false,
    via: "",
    display: "curl -fsSL https://omp.sh/install | sh",
    reason: "服务器上未找到 curl 或 bun，请先安装其中之一或在终端手动安装 OMP。",
  };
}

function runInstaller(cmd: string, args: string[], env: NodeJS.ProcessEnv, onChunk: (chunk: string) => void): Promise<RunResult> {
  if (deps.exec) return deps.exec(cmd, args, env, onChunk);
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let finished = false;
    const done = (code: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code, out });
    };
    const push = (buf: Buffer) => {
      const text = buf.toString("utf8");
      out = appendTail(out, text);
      onChunk(text);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("error", (err) => {
      out = appendTail(out, `\n${err.message}`);
      done(1);
    });
    child.on("close", (code) => done(code ?? 1));
    const timer = setTimeout(() => {
      out = appendTail(out, "\n安装超时（超过 10 分钟），已中止。");
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      done(124);
    }, INSTALL_TIMEOUT_MS);
    timer.unref();
  });
}

function persistInstalledPath(foundPath: string): void {
  if (deps.onInstalled) {
    deps.onInstalled(foundPath);
    return;
  }
  const cfg = config();
  if (cfg.agents.omp.path === foundPath) return;
  const next = structuredClone(cfg);
  next.agents.omp.path = foundPath;
  saveConfig(next);
  resetCatalogCache();
  console.log(`[omp] 已自动定位可执行路径：${foundPath}`);
}

export async function getOmpInstallStatus(): Promise<OmpInstallStatus> {
  const plan = await detectInstallPlan();
  if (lastState.busy) {
    return {
      installed: false,
      busy: true,
      via: lastState.via,
      method: plan.display,
      platformSupported: plan.supported,
      ...(plan.reason ? { unsupportedReason: plan.reason } : {}),
      output: lastState.output,
    };
  }
  const probe = await probeOmpInstalled();
  return {
    installed: probe.installed,
    ...(probe.path ? { path: probe.path } : {}),
    ...(probe.version ? { version: probe.version } : {}),
    ...(probe.needsPathUpdate ? { needsPathUpdate: true } : {}),
    busy: false,
    ...(lastState.ok !== undefined ? { ok: lastState.ok } : {}),
    ...(lastState.via ? { via: lastState.via } : {}),
    method: plan.display,
    platformSupported: plan.supported,
    ...(plan.reason ? { unsupportedReason: plan.reason } : {}),
    ...(lastState.output ? { output: lastState.output } : {}),
    ...(lastState.error ? { error: lastState.error } : {}),
  };
}

export function startOmpInstall(): Promise<OmpInstallStatus> {
  if (activeJob && lastState.busy) {
    return getOmpInstallStatus();
  }
  if (startFlight) return startFlight;
  startFlight = doStartOmpInstall().finally(() => { startFlight = null; });
  return startFlight;
}

async function doStartOmpInstall(): Promise<OmpInstallStatus> {
  const already = await probeOmpInstalled();
  if (already.installed && already.path) {
    if (already.needsPathUpdate) persistInstalledPath(already.path);
    resetCatalogCache();
    invalidateHealth();
    lastState = { busy: false, ok: true, via: "已安装", output: "" };
    return getOmpInstallStatus();
  }
  const plan = await detectInstallPlan();
  if (!plan.supported || !plan.cmd || !plan.args) {
    throw new Error(plan.reason || "当前环境暂不支持自动安装 OMP，请在终端手动安装。");
  }
  const env = ompEnv();
  lastState = { busy: true, via: plan.via, output: "" };

  activeJob = (async () => {
    try {
      const res = await runInstaller(plan.cmd!, plan.args!, env, (chunk) => {
        lastState.output = appendTail(lastState.output, chunk);
      });
      if (res.code !== 0) {
        lastState = {
          busy: false,
          ok: false,
          via: plan.via,
          output: res.out,
          error: `安装失败（退出码 ${res.code}）：${res.out.trim().slice(-240) || "请查看输出或手动执行安装命令"}`,
        };
        return;
      }
      const verified = await probeOmpInstalled();
      if (!verified.installed || !verified.path) {
        lastState = {
          busy: false,
          ok: false,
          via: plan.via,
          output: res.out,
          error: "安装命令已执行完成，但未能找到可用的 omp 可执行文件，请检查路径并手动填入「omp 可执行文件」。",
        };
        return;
      }
      if (verified.needsPathUpdate) persistInstalledPath(verified.path);
      resetCatalogCache();
      invalidateHealth();
      lastState = {
        busy: false,
        ok: true,
        via: plan.via,
        output: res.out,
      };
    } catch (err) {
      lastState = {
        busy: false,
        ok: false,
        via: plan.via,
        output: lastState.output,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      activeJob = null;
    }
  })();

  return getOmpInstallStatus();
}
