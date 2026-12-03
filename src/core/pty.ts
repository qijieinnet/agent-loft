// 加载可选原生依赖 node-pty，并在 macOS 上兜底修复 spawn-helper 的执行权限。
// node-pty@1.1.0 的 npm 预编译包里 prebuilds/darwin-*/spawn-helper 缺少 +x，
// 直接 spawn 会报 "posix_spawnp failed."。
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export type PtyModule = typeof import("node-pty");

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

/** node-pty 是原生模块、可选依赖：装不上（没有编译工具）时终端整个不可用，其他功能照常 */
let ptyModule: PtyModule | null | undefined;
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
  return { pty: ptyModule };
}
