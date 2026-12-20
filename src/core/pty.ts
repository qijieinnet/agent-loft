// 加载可选原生依赖 node-pty，并在 macOS 上：
// 1. 兜底修复 spawn-helper 的执行权限（node-pty@1.1.0 预编译包缺少 +x，直接 spawn 会报 "posix_spawnp failed."）；
// 2. 通过短命子进程（pty-worker.cjs）隔离每次 pty.spawn()，规避 node-pty@1.1.0 在 macOS 下的
//    原生 FD 泄漏（pty_posix_spawn 漏关 low_fds[0] 与 slave、SetupExitCallback 漏关 kqueue）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IDisposable, IPty, IPtyForkOptions, IWindowsPtyForkOptions } from "node-pty";

export type PtyModule = typeof import("node-pty");

const WORKER_PATH = fileURLToPath(new URL("./pty-worker.cjs", import.meta.url));

export type HelperCheckResult =
  | { ok: true; fixed: boolean; path?: string }
  | { ok: false; path: string; reason: string };

/**
 * macOS 下 node-pty 通过 posix_spawnp 启动自带的 spawn-helper。
 * 按 node-pty 自身查找原生模块的顺序定位实际会用到的 spawn-helper，缺少执行权限时自动补上 +x。
 */
export function ensureSpawnHelperExecutable(
  ptyRoot: string,
  opts?: { platform?: string; arch?: string; chmod?: (p: string, mode: number) => void },
): HelperCheckResult {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "darwin") return { ok: true, fixed: false };
  const arch = opts?.arch ?? process.arch;
  const dirs = ["build/Release", "build/Debug", `prebuilds/${platform}-${arch}`];

  let helper: string | undefined;
  for (const d of dirs) {
    const dir = path.join(ptyRoot, d);
    if (fs.existsSync(path.join(dir, "pty.node"))) {
      const p = path.join(dir, "spawn-helper");
      if (fs.existsSync(p)) helper = p;
      break;
    }
  }
  if (!helper) {
    for (const d of dirs) {
      const p = path.join(ptyRoot, d, "spawn-helper");
      if (fs.existsSync(p)) {
        helper = p;
        break;
      }
    }
  }
  if (!helper) return { ok: true, fixed: false };

  let mode = 0;
  try {
    mode = fs.statSync(helper).mode & 0o777;
    if ((mode & 0o111) !== 0) {
      fs.accessSync(helper, fs.constants.X_OK);
      return { ok: true, fixed: false, path: helper };
    }
  } catch {
    // 缺少执行权限，下面尝试自动修复
  }

  try {
    (opts?.chmod ?? fs.chmodSync)(helper, (mode || 0o644) | 0o111);
    fs.accessSync(helper, fs.constants.X_OK);
    return { ok: true, fixed: true, path: helper };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      path: helper,
      reason: `node-pty 的 spawn-helper 缺少执行权限且自动修复失败（${detail}）。请在终端运行：sudo chmod +x "${helper}"`,
    };
  }
}

type WorkerMessage =
  | { type: "ready"; pid?: number }
  | { type: "exit"; exitCode?: number; signal?: number }
  | { type: "error"; message?: string };

/**
 * 在独立的短命 Node 子进程里运行单个 node-pty 实例。
 * 子进程退出后由操作系统内核自动回收全部 FD，避免主进程积累泄漏的 /dev/ptmx、revoked slave 与 kqueue。
 */
export function spawnIsolatedPty(
  resolvedPtyRoot: string,
  file: string,
  args: string[] | string,
  options: IPtyForkOptions | IWindowsPtyForkOptions = {},
): IPty {
  const { NODE_OPTIONS: _ignored, ...workerEnv } = process.env;
  const child = spawn(process.execPath, [WORKER_PATH], {
    stdio: ["pipe", "pipe", "ignore", "ipc"],
    env: workerEnv,
  });
  const stdin = child.stdin!;
  const stdout = child.stdout!;

  let pid = child.pid ?? -1;
  let cols = options.cols ?? 80;
  let rows = options.rows ?? 24;
  let handleFlowControl = Boolean(options.handleFlowControl);
  const procName = path.basename(file);

  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(e: { exitCode: number; signal?: number }) => void>();
  let exitInfo: { exitCode: number; signal?: number } | null = null;
  let stdoutEnded = false;
  let childExited = false;
  let exitEmitted = false;
  let killTimer: NodeJS.Timeout | null = null;

  const maybeEmitExit = (): void => {
    if (exitEmitted || !stdoutEnded || !childExited) return;
    exitEmitted = true;
    const payload = exitInfo ?? { exitCode: 0 };
    for (const fn of [...exitListeners]) fn(payload);
  };

  stdin.on("error", () => {});
  stdout.on("error", () => {});
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    for (const fn of [...dataListeners]) fn(chunk);
  });
  stdout.on("end", () => {
    stdoutEnded = true;
    maybeEmitExit();
  });
  stdout.on("close", () => {
    stdoutEnded = true;
    maybeEmitExit();
  });

  child.on("message", (raw: unknown) => {
    const msg = raw as WorkerMessage;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ready" && typeof msg.pid === "number") {
      pid = msg.pid;
    } else if (msg.type === "exit") {
      exitInfo = { exitCode: msg.exitCode ?? 0, signal: msg.signal };
      maybeEmitExit();
    } else if (msg.type === "error") {
      exitInfo = { exitCode: 1 };
    }
  });

  child.on("exit", (code, signal) => {
    childExited = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (!exitInfo) exitInfo = { exitCode: code ?? (signal ? 1 : 0) };
    maybeEmitExit();
  });

  child.on("error", () => {
    childExited = true;
    stdoutEnded = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (!exitInfo) exitInfo = { exitCode: 1 };
    maybeEmitExit();
  });

  try {
    child.send({ type: "spawn", ptyRoot: resolvedPtyRoot, file, args, options });
  } catch {
    // 子进程已提前退出，exit/error 事件会收尾
  }

  return {
    get pid() {
      return pid;
    },
    get cols() {
      return cols;
    },
    get rows() {
      return rows;
    },
    get process() {
      return procName;
    },
    get handleFlowControl() {
      return handleFlowControl;
    },
    set handleFlowControl(v: boolean) {
      handleFlowControl = v;
    },
    onData(listener): IDisposable {
      dataListeners.add(listener);
      return { dispose: () => { dataListeners.delete(listener); } };
    },
    onExit(listener): IDisposable {
      exitListeners.add(listener);
      return { dispose: () => { exitListeners.delete(listener); } };
    },
    resize(columns: number, newRows: number): void {
      if (columns <= 0 || newRows <= 0 || Number.isNaN(columns) || Number.isNaN(newRows)) return;
      cols = columns;
      rows = newRows;
      if (childExited || !child.connected) return;
      try {
        child.send({ type: "resize", cols: columns, rows: newRows });
      } catch {
        // 正在退出
      }
    },
    clear(): void {},
    write(data: string | Buffer): void {
      if (childExited || stdin.destroyed || stdin.writableEnded) return;
      try {
        stdin.write(data);
      } catch {
        // 正在退出
      }
    },
    kill(signal?: string): void {
      if (childExited) return;
      if (child.connected) {
        try {
          child.send({ type: "kill", signal });
        } catch {
          // IPC 已断开
        }
      }
      try {
        stdin.end();
      } catch {
        // 忽略
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null;
          if (!childExited) {
            try {
              child.kill("SIGKILL");
            } catch {
              // 已退出
            }
          }
        }, 1000);
        killTimer.unref();
      }
    },
    pause(): void {
      if (childExited || !child.connected) return;
      try {
        child.send({ type: "pause" });
      } catch {
        // 忽略
      }
    },
    resume(): void {
      if (childExited || !child.connected) return;
      try {
        child.send({ type: "resume" });
      } catch {
        // 忽略
      }
    },
  };
}

/** node-pty 是原生模块、可选依赖：装不上（没有编译工具）时终端整个不可用，其他功能照常 */
let ptyModule: PtyModule | null | undefined;
let wrappedPtyModule: PtyModule | null = null;
let ptyRoot: string | null = null;
let ptyLoadError = "";
let helperVerified = false;

export function loadNodePty(): { pty: PtyModule; error?: undefined } | { pty: null; error: string } {
  if (ptyModule === undefined) {
    const req = createRequire(import.meta.url);
    try {
      ptyModule = req("node-pty") as PtyModule;
      try {
        ptyRoot = path.dirname(req.resolve("node-pty/package.json"));
      } catch {
        ptyRoot = null;
      }
    } catch (err) {
      ptyModule = null;
      ptyLoadError = err instanceof Error ? err.message.split("\n")[0]! : String(err);
    }
  }
  if (!ptyModule) {
    return {
      pty: null,
      error: `没装好 node-pty（${ptyLoadError}）。在 agent-loft 的安装目录里运行 npm install node-pty 后重启`,
    };
  }
  if (!helperVerified && ptyRoot) {
    const check = ensureSpawnHelperExecutable(ptyRoot);
    if (!check.ok) return { pty: null, error: check.reason };
    helperVerified = true;
  }
  if (process.platform === "darwin" && ptyRoot) {
    wrappedPtyModule ??= {
      ...ptyModule,
      spawn: (file, args, options) => spawnIsolatedPty(ptyRoot!, file, args, options),
    };
    return { pty: wrappedPtyModule };
  }
  return { pty: ptyModule };
}
