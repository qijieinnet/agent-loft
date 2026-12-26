// 设备控制（浏览器控制 agent-browser + 桌面控制 cua-driver）：
// 默认不安装、不开启；管理员在设置页一键安装/启用后，强制通过 MCP 网关（agent_loft_mcp_hub）
// 按实际任务发起人权限注入，并保证浏览器按用户隔离会话与配置目录、桌面调用串行且可中断取消。
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { dataDir, home, writeJsonAtomic } from "../home.js";
import { config, saveConfig } from "./config.js";
import { desktopAvailability } from "./desktop.js";
import type { ResolvedMcp } from "./experts.js";
import { npmBin } from "./npm-run.js";
import { expandHomePath } from "./paths.js";
import type { PermissionLevel } from "./permission.js";
import { canUseDeviceBrowser, canUseDeviceDesktop, getUser } from "./users.js";

export const DEVICE_TOOL_IDS = ["browser", "desktop"] as const;
export type DeviceToolId = (typeof DEVICE_TOOL_IDS)[number];

export const DEVICE_BROWSER_MCP_NAME = "agent_loft_browser";
export const DEVICE_DESKTOP_MCP_NAME = "agent_loft_desktop";

export const deviceControlEvents = new EventEmitter<{ changed: [tool?: DeviceToolId] }>();

export type DeviceDoctorReport = {
  ok: boolean;
  summary: string;
  details: string[];
};

export type DeviceToolStatus = {
  id: DeviceToolId;
  enabled: boolean;
  ask: boolean;
  customPath: string;
  installed: boolean;
  managed: boolean;
  binaryPath?: string;
  version?: string;
  ready: boolean;
  busy: boolean;
  stage?: string;
  output?: string;
  error?: string;
  doctor?: DeviceDoctorReport;
  platformSupported: boolean;
  unsupportedReason?: string;
};

type ProbeSnapshot = {
  installed: boolean;
  managed: boolean;
  binaryPath?: string;
  version?: string;
  doctor?: DeviceDoctorReport;
  checkedAt: number;
};

type RunResult = { code: number; out: string };

type ReleaseAsset = { name: string; browser_download_url: string };
type GitHubRelease = { tag_name: string; draft?: boolean; prerelease?: boolean; assets?: ReleaseAsset[] };

type DeviceControlDeps = {
  probe?: (id: DeviceToolId) => Promise<Omit<ProbeSnapshot, "checkedAt">>;
  install?: (id: DeviceToolId, report: (stage: string, chunk?: string) => void) => Promise<void>;
  uninstall?: (id: DeviceToolId) => Promise<void>;
  resolveBinary?: (id: DeviceToolId) => string | undefined;
};

const MAX_OUTPUT = 6000;
const PROBE_TTL_MS = 60_000;
const INSTALL_TIMEOUT_MS = 12 * 60_000;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 350 * 1024 * 1024;
const MAX_ARG_DEPTH = 16;
const RELEASE_API_BASE = "https://api.github.com/repos/trycua/cua/releases";
const RELEASE_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 5;
/** trycua/cua 上游为了不覆盖仓库 Latest Release，会给正式版 cua-driver-rs-vX.Y.Z 标记 prerelease=true，严格按稳定版 tag 白名单筛选 */
const STABLE_CUA_DRIVER_TAG_RE = /^cua-driver(?:-rs)?-v\d+\.\d+\.\d+$/i;
const CHROMIUM_MARKER = ".chromium-ready";

/** 禁止调用方通过浏览器工具参数越过用户隔离的字段名（大小写不敏感） */
export const FORBIDDEN_BROWSER_OVERRIDE_KEYS = new Set([
  "session",
  "sessionname",
  "session_name",
  "profile",
  "profiledir",
  "profile_dir",
  "userdatadir",
  "user_data_dir",
  "cdp",
  "cdpurl",
  "cdp_url",
  "cdpport",
  "cdp_port",
  "executablepath",
  "executable_path",
]);

let testDeps: DeviceControlDeps = {};
const probeCache = new Map<DeviceToolId, ProbeSnapshot>();
const jobStates: Record<DeviceToolId, { busy: boolean; stage?: string; output: string; error?: string }> = {
  browser: { busy: false, output: "" },
  desktop: { busy: false, output: "" },
};

export function _setDeviceControlDepsForTest(next?: DeviceControlDeps): void {
  testDeps = next ?? {};
  probeCache.clear();
  jobStates.browser = { busy: false, output: "" };
  jobStates.desktop = { busy: false, output: "" };
}

export function invalidateDeviceControlCache(id?: DeviceToolId): void {
  if (id) probeCache.delete(id);
  else probeCache.clear();
}

export function mcpHubEnabled(): boolean {
  return process.env.AGENT_LOFT_MCP_HUB !== "0";
}

export function deviceToolsRoot(): string {
  return path.join(home, "device-tools");
}

function managedDir(id: DeviceToolId): string {
  return path.join(deviceToolsRoot(), id === "browser" ? "agent-browser" : "cua-driver");
}

const MANAGED_APP_MARKER = ".managed-app.json";
const SYSTEM_CUA_APP_PATH = "/Applications/CuaDriver.app";

type ManagedAppMarker = {
  appPath: string;
  instance: string;
  binSha256: string;
  plistSha256: string;
  installedAt?: string;
};

// 同版本外部重装也会改变目录的文件标识。拒绝目录或内部文件被重定向到符号链接。
function macAppInstance(app: string): string | undefined {
  const stat = fs.lstatSync(app, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() ? [stat.dev, stat.ino, stat.birthtimeNs].join(":") : undefined;
}

type AppIdentity = Pick<ManagedAppMarker, "instance" | "binSha256" | "plistSha256">;
// 每次网关权限复核都会解析路径。只有文件元数据变化时才重新读取数十 MB 的二进制。
let lastIdentity: { stamp: string; value: AppIdentity } | undefined;
export function computeMacAppIdentity(app: string, fresh = false): AppIdentity | undefined {
  try {
    const instance = macAppInstance(app);
    if (!instance) return;
    const contents = path.join(app, "Contents");
    const mac = path.join(contents, "MacOS");
    if (!fs.lstatSync(contents).isDirectory() || !fs.lstatSync(mac).isDirectory()) return;
    const files = [path.join(mac, "cua-driver"), path.join(contents, "Info.plist")];
    const stats = files.map(f => fs.lstatSync(f, { bigint: true }));
    if (stats.some(st => !st.isFile() || st.size > MAX_EXTRACTED_BYTES)) return;
    const stamp = [instance, ...stats.map(st => [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":"))].join("/");
    if (!fresh && lastIdentity?.stamp === stamp) return lastIdentity.value;
    const hash = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const value = { instance, binSha256: hash(files[0]!), plistSha256: hash(files[1]!) };
    lastIdentity = { stamp, value };
    return value;
  } catch {
    return;
  }
}

function sameApp(a: AppIdentity | undefined, b: AppIdentity): boolean {
  return !!a && a.instance === b.instance && a.binSha256 === b.binSha256 && a.plistSha256 === b.plistSha256;
}

export function verifiedMacApp(dir: string, expected: string, fresh = false): ManagedAppMarker | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, MANAGED_APP_MARKER), "utf8")) as ManagedAppMarker;
    if (parsed.appPath === expected && sameApp(computeMacAppIdentity(expected, fresh), parsed)) return parsed;
  } catch { /* 缺失、旧格式、损坏的标记均视为非托管 */ }
}

function readVerifiedManagedAppPath(): string | undefined {
  return verifiedMacApp(managedDir("desktop"), SYSTEM_CUA_APP_PATH)?.appPath;
}

function managedBinaryCandidates(id: DeviceToolId): string[] {
  const dir = managedDir(id);
  if (id === "browser") {
    return [
      path.join(dir, "node_modules", ".bin", process.platform === "win32" ? "agent-browser.cmd" : "agent-browser"),
    ];
  }
  if (process.platform === "darwin") {
    const appPath = readVerifiedManagedAppPath();
    return [
      ...(appPath ? [path.join(appPath, "Contents", "MacOS", "cua-driver")] : []),
      path.join(dir, "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
      path.join(dir, "bin", "cua-driver"),
    ];
  }
  return [path.join(dir, "bin", process.platform === "win32" ? "cua-driver.exe" : "cua-driver")];
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findInPath(cmd: string, extraDirs: string[]): string | undefined {
  if (!cmd || /[\x00-\x1f\x7f]/.test(cmd)) return undefined;
  if (/[\\/]/.test(cmd)) {
    const resolved = path.resolve(expandHomePath(cmd));
    return isExecutable(resolved) ? resolved : undefined;
  }
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd.endsWith(ext) ? cmd : `${cmd}${ext}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

/** 解析当前可用的设备控制可执行文件：自定义路径 > Loft 托管安装 > 系统常见位置 / PATH */
export function resolveDeviceBinary(id: DeviceToolId): string | undefined {
  if (testDeps.resolveBinary) return testDeps.resolveBinary(id);
  const cfg = config().deviceControl[id];
  const custom = expandHomePath(cfg.path ?? "");
  if (custom) {
    return findInPath(custom, []);
  }
  for (const managed of managedBinaryCandidates(id)) {
    if (isExecutable(managed)) return managed;
  }
  const userHome = os.homedir();
  if (id === "desktop" && process.platform === "darwin") {
    for (const appBin of [
      "/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
      path.join(userHome, "Applications", "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
    ]) {
      if (isExecutable(appBin)) return appBin;
    }
  }
  const extraDirs = process.platform === "win32"
    ? [path.join(userHome, ".local", "bin"), path.join(userHome, "AppData", "Roaming", "npm")]
    : [path.join(userHome, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  return findInPath(id === "browser" ? "agent-browser" : "cua-driver", extraDirs);
}

function isManagedBinary(id: DeviceToolId, binPath: string | undefined): boolean {
  if (!binPath) return false;
  const roots = [managedDir(id)];
  if (id === "desktop" && process.platform === "darwin") {
    const appPath = readVerifiedManagedAppPath();
    if (appPath) roots.push(appPath);
  }
  const resolved = (() => {
    try {
      return fs.existsSync(binPath) ? fs.realpathSync(binPath) : path.resolve(binPath);
    } catch {
      return path.resolve(binPath);
    }
  })();
  return roots.some((root) => {
    const managedRoot = (() => {
      try {
        return fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
      } catch {
        return path.resolve(root);
      }
    })();
    return resolved === managedRoot || resolved.startsWith(`${managedRoot}${path.sep}`);
  });
}

/** 构造最小化运行环境：避免把服务端环境变量中的密钥传给安装、探测或外部驱动进程 */
export function minimalToolEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const allowKeys = [
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TERM", "TMPDIR", "TMP", "TEMP",
    "SYSTEMROOT", "COMSPEC", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "npm_config_registry", "NPM_CONFIG_REGISTRY",
  ];
  for (const key of allowKeys) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) out[key] = val;
  }
  const nodeDir = path.dirname(process.execPath);
  out.PATH = out.PATH ? `${nodeDir}${path.delimiter}${out.PATH}` : nodeDir;
  for (const [k, v] of Object.entries(extra)) {
    if (v) out[k] = v;
  }
  return out;
}

/** Linux 图形桌面所需的显示与会话总线环境变量（systemd 服务下常缺失） */
export function desktopRuntimeEnv(): Record<string, string> {
  const extra: Record<string, string> = {};
  if (process.platform === "linux") {
    for (const key of ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE"]) {
      const val = process.env[key];
      if (typeof val === "string" && val.trim()) extra[key] = val;
    }
    if (!extra.DISPLAY) {
      const disp = desktopAvailability().display;
      if (disp) extra.DISPLAY = disp;
    }
    if (!extra.XAUTHORITY) {
      const uid = os.userInfo().uid;
      for (const candidate of [`/run/user/${uid}/gdm/Xauthority`, path.join(os.homedir(), ".Xauthority")]) {
        if (fs.existsSync(candidate)) {
          extra.XAUTHORITY = candidate;
          break;
        }
      }
    }
    if (!extra.XDG_RUNTIME_DIR) {
      const runtimeDir = `/run/user/${os.userInfo().uid}`;
      if (fs.existsSync(runtimeDir)) extra.XDG_RUNTIME_DIR = runtimeDir;
    }
    if (!extra.DBUS_SESSION_BUS_ADDRESS && extra.XDG_RUNTIME_DIR) {
      const bus = path.join(extra.XDG_RUNTIME_DIR, "bus");
      if (fs.existsSync(bus)) extra.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`;
    }
  }
  return minimalToolEnv(extra);
}

/** Windows .cmd / .bat 不能直接 execFile，需要走 cmd.exe /d /s /c */
function commandSpec(cmd: string, args: string[]): { command: string; args: string[] } {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd)) {
    const comspec = process.env.COMSPEC || "cmd.exe";
    return { command: comspec, args: ["/d", "/s", "/c", cmd, ...args] };
  }
  return { command: cmd, args };
}

function platformSupport(id: DeviceToolId): { supported: boolean; reason?: string } {
  if (id === "browser") {
    if (process.platform === "darwin" || process.platform === "linux" || process.platform === "win32") {
      return { supported: true };
    }
    return { supported: false, reason: `暂不支持当前系统（${process.platform}）` };
  }
  const ok =
    (process.platform === "darwin" && (process.arch === "arm64" || process.arch === "x64")) ||
    (process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")) ||
    (process.platform === "win32" && process.arch === "x64");
  if (!ok) {
    return { supported: false, reason: `cua-driver 暂未提供 ${process.platform}/${process.arch} 预编译包，可手动安装后填写路径` };
  }
  return { supported: true };
}

function execText(cmd: string, args: string[], timeoutMs = 15_000, env: NodeJS.ProcessEnv = minimalToolEnv()): Promise<{ ok: boolean; code: number; out: string }> {
  return new Promise((resolve) => {
    const spec = commandSpec(cmd, args);
    execFile(spec.command, spec.args, { env, timeout: timeoutMs, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
      if (err) {
        const code = typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === "number"
          ? ((err as unknown as { code: number }).code)
          : -1;
        resolve({ ok: false, code, out: out || err.message });
        return;
      }
      resolve({ ok: true, code: 0, out });
    });
  });
}

function spawnStream(cmd: string, args: string[], env: NodeJS.ProcessEnv, onChunk: (chunk: string) => void, timeoutMs = INSTALL_TIMEOUT_MS): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = "";
    const npmCli = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    let finalCmd = cmd;
    let finalArgs = args;
    if (process.platform === "win32" && cmd === npmBin() && fs.existsSync(npmCli)) {
      finalCmd = process.execPath;
      finalArgs = [npmCli, ...args];
    } else {
      const spec = commandSpec(cmd, args);
      finalCmd = spec.command;
      finalArgs = spec.args;
    }
    const child = spawn(finalCmd, finalArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const push = (d: Buffer) => {
      const s = d.toString("utf8");
      out = (out + s).slice(-MAX_OUTPUT);
      onChunk(s);
    };
    child.stdout?.on("data", push);
    child.stderr?.on("data", push);
    child.on("error", (err) => {
      clearTimeout(timer);
      onChunk(`${err.message}\n`);
      resolve({ code: -1, out: out || err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: timedOut ? `安装超时（${Math.round(timeoutMs / 60_000)} 分钟）。${out.trim()}` : out.trim() });
    });
  });
}

function parseVersion(raw: string): string | undefined {
  const line = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (!line) return undefined;
  const m = /v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(line);
  return m ? m[1] : line.slice(0, 60);
}

/** 严格解析 doctor 输出：扫描全部输出行（不因截断漏掉后面的权限失败），再保留展示摘要 */
export function parseDoctorReport(id: DeviceToolId, res: { ok: boolean; out: string }): DeviceDoctorReport {
  const allLines = res.out
    .split(/\r?\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter(Boolean);
  const problemPattern = /(✗|✘|❌|\[fail\]|\[error\]|\[warn\]|not granted|permission denied|missing|not installed|not running|unavailable|cannot connect|failed|denied)/i;
  // 忽略驱动明确标记为 [ok] 且属于可选能力的提示行（例如 macOS input monitoring: not granted (optional...)）
  const isBenignOptionalOk = (line: string) => /^\[ok\s*\]/i.test(line) && /\(optional\b/i.test(line);
  const problemLines = allLines.filter((l) => !isBenignOptionalOk(l) && problemPattern.test(l));
  const problemLine = problemLines[0];
  if (res.ok && !problemLine) {
    return {
      ok: true,
      summary: id === "desktop" ? "桌面环境与系统权限就绪" : "浏览器运行环境就绪",
      details: allLines.slice(0, 16),
    };
  }
  // 展示详情优先包含报错行，避免超过 16 行时关键诊断被裁掉
  const details = [...new Set([...problemLines, ...allLines])].slice(0, 16);
  return {
    ok: false,
    summary: problemLine || allLines[0] || (id === "desktop" ? "桌面权限或图形环境未就绪" : "浏览器环境检查未通过"),
    details,
  };
}

/** 校验托管目录的 Chromium 就绪标记：必须存在且记录的真实 Chromium 可执行文件存在并具备执行权限 */
export function verifyManagedChromiumMarker(dir: string): { ok: boolean; reason?: string } {
  const markerPath = path.join(dir, CHROMIUM_MARKER);
  if (!fs.existsSync(markerPath)) {
    return { ok: false, reason: "内置 Chromium 尚未安装完成，请点击「重新安装」" };
  }
  try {
    const raw = fs.readFileSync(markerPath, "utf8").trim();
    const parsed = JSON.parse(raw) as { browserPath?: string };
    if (typeof parsed.browserPath !== "string" || !parsed.browserPath.trim()) {
      return { ok: false, reason: "未记录内置 Chromium 可执行文件路径，请点击「重新安装」" };
    }
    if (!isExecutable(parsed.browserPath)) {
      return { ok: false, reason: "内置 Chromium 可执行文件不存在或缺少执行权限，请点击「重新安装」" };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "内置 Chromium 就绪标记已损坏，请点击「重新安装」" };
  }
}

/** 扫描已安装的 Chromium 可执行文件（优先安装日志路径，其次标准 Playwright / agent-browser 缓存目录） */
function findInstalledChromiumExecutable(installLog = ""): string | undefined {
  const logMatch = installLog.match(/(?:\/[^\s'"]+|(?:[A-Za-z]:\\[^\s'"]+))(?:chrome(?:\.exe)?|chromium|headless_shell|Google Chrome for Testing)/i);
  if (logMatch && isExecutable(logMatch[0])) return logMatch[0];
  const candidates = [
    path.join(os.homedir(), ".agent-browser", "browsers"),
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "ms-playwright") : "",
  ].filter((d) => d && fs.existsSync(d));
  const targetNames = new Set(
    process.platform === "win32"
      ? ["chrome.exe", "chrome-headless-shell.exe"]
      : process.platform === "darwin"
        ? ["Google Chrome for Testing", "Chromium", "chrome-headless-shell", "headless_shell"]
        : ["chrome", "chromium", "chrome-headless-shell", "headless_shell"],
  );
  for (const root of candidates) {
    const hit = findEntryRecursive(root, (e, full) => e.isFile() && !e.isSymbolicLink() && targetNames.has(e.name) && isExecutable(full));
    if (hit) return hit;
  }
  return undefined;
}

/** 从二进制路径反推其所属 macOS .app 应用包（仅标准 *.app/Contents/MacOS/cua-driver 布局返回） */
export function resolveMacAppBundleFromBinary(binPath: string): string | undefined {
  if (!binPath) return undefined;
  const norm = path.resolve(binPath);
  if (path.basename(norm) !== "cua-driver") return;
  const macosDir = path.dirname(norm);
  if (path.basename(macosDir) !== "MacOS") return undefined;
  const contentsDir = path.dirname(macosDir);
  if (path.basename(contentsDir) !== "Contents") return undefined;
  const appDir = path.dirname(contentsDir);
  if (!appDir.toLowerCase().endsWith(".app")) return undefined;
  return appDir;
}

/** 解析 macOS `cua-driver diagnose` 输出中的真实 TCC 权限状态 */
export function parseMacDesktopDiagnose(raw: string): DeviceDoctorReport | undefined {
  const accMatch = /accessibility\s*\(AXIsProcessTrusted\)\s*:\s*(true|false|unknown)/i.exec(raw);
  const scrMatch = /screen recording\s*\(CGPreflightScreenCaptureAccess\)\s*:\s*(true|false|unknown)/i.exec(raw);
  if (!accMatch && !scrMatch) return undefined;
  const acc = accMatch?.[1]?.toLowerCase();
  const scr = scrMatch?.[1]?.toLowerCase();
  if (acc === "true" && scr === "true") {
    return {
      ok: true,
      summary: "macOS 辅助功能与录屏权限均已就绪",
      details: ["accessibility (AXIsProcessTrusted): true", "screen recording (CGPreflightScreenCaptureAccess): true"],
    };
  }
  const missing: string[] = [];
  if (acc === "false") missing.push("辅助功能");
  if (scr === "false") missing.push("录屏与系统录音");
  if (missing.length > 0) {
    return {
      ok: false,
      summary: `缺少 macOS 系统权限：${missing.join("、")}（请在「系统设置 → 隐私与安全性」为 CuaDriver 开启后点击刷新）`,
      details: [
        `accessibility (AXIsProcessTrusted): ${acc ?? "unknown"}`,
        `screen recording (CGPreflightScreenCaptureAccess): ${scr ?? "unknown"}`,
      ],
    };
  }
  return undefined;
}

type DaemonExec = (cmd: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv) => Promise<{ ok: boolean; code: number; out: string }>;

const daemonStartInFlight = new Map<string, Promise<void>>();
const offline = (out: string) => /^Cua Driver daemon is not running\b/im.test(out);
const running = (out: string) => /^Cua Driver daemon is running\b/im.test(out);

async function checkDaemonOwner(bin: string, out: string, exec: DaemonExec): Promise<boolean> {
  const pid = /^\s*pid:\s*(\d+)\s*$/im.exec(out)?.[1];
  if (!pid) return false;
  const ps = await exec("/bin/ps", ["-p", pid, "-o", "comm="], 3000, desktopRuntimeEnv());
  if (!ps.ok || !path.isAbsolute(ps.out.trim())) return false;
  const canonical = (p: string) => fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
  return canonical(ps.out.trim()) === canonical(bin);
}

async function stopDaemon(bin: string, exec: DaemonExec, pause: number, signal?: AbortSignal) {
  const env = desktopRuntimeEnv();
  const state = await exec(bin, ["status"], 3000, env);
  if (offline(state.out)) return;
  if (!state.ok || !running(state.out) || !await checkDaemonOwner(bin, state.out, exec)) {
    throw new Error("无法确认 CuaDriver 后台服务归属，已取消停止操作");
  }
  signal?.throwIfAborted();
  const stopped = await exec(bin, ["stop"], 3000, env);
  if (!stopped.ok) throw new Error("停止 CuaDriver 后台服务失败");
  const deadline = Date.now() + 3000;
  do {
    const state = await exec(bin, ["status"], 2000, env);
    if (offline(state.out)) return;
    await new Promise(r => setTimeout(r, pause));
  } while (Date.now() < deadline);
  throw new Error("无法确认旧 CuaDriver 后台服务已退出");
}

/** 只在确认离线时启动。首次权限门控仅允许重启 Loft 托管的同路径进程。 */
export async function ensureDesktopDaemonReady(
  bin: string,
  opts: { exec?: DaemonExec; sleepMs?: number; timeoutMs?: number; signal?: AbortSignal; managed?: boolean } = {},
): Promise<void> {
  if (!opts.exec && (process.platform !== "darwin" || testDeps.probe || testDeps.resolveBinary)) return;
  const app = resolveMacAppBundleFromBinary(bin);
  if (!app) return;
  const key = opts.exec ? app : fs.realpathSync(app);
  const exec = opts.exec ?? execText;
  const env = desktopRuntimeEnv();
  const signal = opts.signal;
  const pause = opts.sleepMs ?? 250;
  const sleep = () => new Promise(r => setTimeout(r, pause));
  signal?.throwIfAborted();
  const existing = daemonStartInFlight.get(key);
  if (existing) return existing;
  const run = (async () => {
    const deadline = Date.now() + (opts.timeoutMs ?? 10000);
    let launched = false;
    do {
      signal?.throwIfAborted();
      const state = await exec(bin, ["status"], 2500, env);
      signal?.throwIfAborted();
      if (state.ok && running(state.out)) {
        if (!await checkDaemonOwner(bin, state.out, exec)) throw new Error("其他路径的 CuaDriver 正在运行，请先退出该版本");
        if (/tool calls:\s*open\b/i.test(state.out)) return;
        if (!/waiting for permissions/i.test(state.out) || launched || !(opts.managed ?? isManagedBinary("desktop", bin))) {
          throw new Error("CuaDriver 尚未开放工具调用，请检查权限或重启应用");
        }
        await stopDaemon(bin, exec, pause, signal);
      } else if (launched || /daemon is starting/i.test(state.out)) {
        await sleep();
        continue;
      } else if (!offline(state.out)) {
        throw new Error("无法确认 CuaDriver 后台服务状态，已取消重复启动");
      }
      signal?.throwIfAborted();
      const launch = await exec("/usr/bin/open", ["-g", "-n", app, "--args", "serve", "--no-permissions-gate"], 5000, env);
      if (!launch.ok) throw new Error("启动 CuaDriver.app 失败：" + launch.out.slice(0, 200));
      launched = true;
      await sleep();
    } while (Date.now() < deadline);
    throw new Error("等待 CuaDriver.app 后台服务就绪超时");
  })();
  daemonStartInFlight.set(key, run);
  try { await run; } finally { daemonStartInFlight.delete(key); }
}

async function probeRaw(id: DeviceToolId, installing: boolean): Promise<Omit<ProbeSnapshot, "checkedAt">> {
  if (testDeps.probe) return testDeps.probe(id);
  const bin = resolveDeviceBinary(id);
  if (!bin) {
    const doctor = id === "desktop" ? hostDesktopPrecheck() : undefined;
    return { installed: false, managed: false, ...(doctor ? { doctor } : {}) };
  }
  const managed = isManagedBinary(id, bin);
  const env = id === "desktop" ? desktopRuntimeEnv() : minimalToolEnv();
  const ver = await execText(bin, ["--version"], 10_000, env);
  if (!ver.ok) {
    return {
      installed: false,
      managed,
      binaryPath: bin,
      doctor: { ok: false, summary: "可执行文件无法运行", details: [ver.out.slice(0, 240)] },
    };
  }
  const version = parseVersion(ver.out);
  if (id === "desktop") {
    if (process.platform === "darwin" && resolveMacAppBundleFromBinary(bin)) {
      try {
        if (mcpHubEnabled() && (installing || (!jobStates.desktop.busy && config().deviceControl.desktop.enabled))) {
          await ensureDesktopDaemonReady(bin);
        } else {
          const state = await execText(bin, ["status"], 3000, env);
          if (!state.ok || !running(state.out) || !/tool calls:\s*open\b/i.test(state.out) || !await checkDaemonOwner(bin, state.out, execText)) {
            throw new Error("CuaDriver 未就绪，开启后可重新检测");
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          installed: true,
          managed,
          binaryPath: bin,
          ...(version ? { version } : {}),
          doctor: { ok: false, summary: msg, details: [msg] },
        };
      }
      const diag = await execText(bin, ["diagnose"], 10_000, env);
      const macReport = parseMacDesktopDiagnose(diag.out);
      if (macReport && (diag.ok || !macReport.ok)) {
        return { installed: true, managed, binaryPath: bin, ...(version ? { version } : {}), doctor: macReport };
      }
      if (!diag.ok || /AXIsProcessTrusted|CGPreflightScreenCaptureAccess/i.test(diag.out)) {
        return { installed: true, managed, binaryPath: bin, version,
          doctor: { ok: false, summary: "无法确认 macOS 辅助功能或录屏权限，请刷新重试", details: [] } };
      }
    }
    const doc = await execText(bin, ["doctor"], 15_000, env);
    return { installed: true, managed, binaryPath: bin, ...(version ? { version } : {}), doctor: parseDoctorReport("desktop", doc) };
  }
  if (managed) {
    const mark = verifyManagedChromiumMarker(managedDir("browser"));
    if (!mark.ok) {
      return {
        installed: true,
        managed: true,
        binaryPath: bin,
        ...(version ? { version } : {}),
        doctor: { ok: false, summary: mark.reason ?? "内置 Chromium 不可用", details: [] },
      };
    }
  }
  return {
    installed: true,
    managed,
    binaryPath: bin,
    ...(version ? { version } : {}),
    doctor: { ok: true, summary: "浏览器引擎就绪（支持无头运行）", details: [] },
  };
}

function hostDesktopPrecheck(): DeviceDoctorReport | undefined {
  if (process.platform === "darwin") {
    return { ok: true, summary: "macOS 图形桌面可用（安装后需授予辅助功能与录屏权限）", details: [] };
  }
  if (process.platform === "linux") {
    const st = desktopAvailability();
    if (st.available || process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      return { ok: true, summary: "检测到 Linux 图形桌面环境", details: [] };
    }
    return { ok: false, summary: "当前未检测到图形桌面（无头 Linux 需 X11 / Xvfb）", details: [] };
  }
  return undefined;
}

async function getProbe(id: DeviceToolId, refresh = false, installing = false): Promise<ProbeSnapshot> {
  const cached = probeCache.get(id);
  if (!refresh && cached && Date.now() - cached.checkedAt < PROBE_TTL_MS) return cached;
  const fresh = { ...(await probeRaw(id, installing)), checkedAt: Date.now() };
  if (jobStates[id].busy && !installing) return fresh;
  probeCache.set(id, fresh);
  return fresh;
}

export async function getDeviceToolStatus(id: DeviceToolId, refresh = false): Promise<DeviceToolStatus> {
  const cfg = config().deviceControl[id];
  const probe = await getProbe(id, refresh);
  const job = jobStates[id];
  const support = platformSupport(id);
  const hubOn = mcpHubEnabled();
  const doctor: DeviceDoctorReport | undefined = !hubOn
    ? { ok: false, summary: "已禁用 MCP 网关（AGENT_LOFT_MCP_HUB=0），设备控制不可用", details: probe.doctor?.details ?? [] }
    : probe.doctor;
  const ready = hubOn && probe.installed && (doctor ? doctor.ok : true);
  return {
    id,
    enabled: cfg.enabled,
    ask: cfg.ask,
    customPath: cfg.path ?? "",
    installed: probe.installed,
    managed: probe.managed,
    ...(probe.binaryPath ? { binaryPath: probe.binaryPath } : {}),
    ...(probe.version ? { version: probe.version } : {}),
    ready,
    busy: job.busy,
    ...(job.stage ? { stage: job.stage } : {}),
    ...(job.output ? { output: job.output } : {}),
    ...(job.error ? { error: job.error } : {}),
    ...(doctor ? { doctor } : {}),
    platformSupported: support.supported,
    ...(support.reason ? { unsupportedReason: support.reason } : {}),
  };
}

export async function getDeviceControlStatus(refresh = false): Promise<Record<DeviceToolId, DeviceToolStatus>> {
  const [browser, desktop] = await Promise.all([getDeviceToolStatus("browser", refresh), getDeviceToolStatus("desktop", refresh)]);
  return { browser, desktop };
}

// ---------- 安全下载、归档校验与原子替换 ----------

/** 匹配 cua-driver 发行包：macOS 优先含 CuaDriver.app 的 -cli.tar.gz，再回退通用包 */
export function matchCuaReleaseAsset(assets: ReleaseAsset[], platform: NodeJS.Platform = process.platform, arch: string = process.arch): ReleaseAsset | undefined {
  const clean = assets.filter((a) => !/\.(sha256|sha256sum|sha512|sig|asc|minisig|sbom|txt)$/i.test(a.name));
  const patterns: RegExp[] = [];
  if (platform === "darwin") {
    if (arch === "arm64") {
      patterns.push(
        /cua-driver.*darwin.*arm64.*cli.*\.tar\.gz$/i,
        /cua-driver.*darwin.*universal.*cli.*\.tar\.gz$/i,
        /cua-driver.*darwin.*arm64(?!.*binary).*\.tar\.gz$/i,
        /cua-driver.*darwin.*universal(?!.*binary).*\.tar\.gz$/i,
        /cua-driver.*darwin.*arm64.*\.tar\.gz$/i,
        /cua-driver.*darwin.*universal.*\.tar\.gz$/i,
      );
    } else if (arch === "x64") {
      patterns.push(
        /cua-driver.*darwin.*(x86_64|amd64|x64).*cli.*\.tar\.gz$/i,
        /cua-driver.*darwin.*universal.*cli.*\.tar\.gz$/i,
        /cua-driver.*darwin.*(x86_64|amd64|x64)(?!.*binary).*\.tar\.gz$/i,
        /cua-driver.*darwin.*universal(?!.*binary).*\.tar\.gz$/i,
        /cua-driver.*darwin.*(x86_64|amd64|x64).*\.tar\.gz$/i,
        /cua-driver.*darwin.*universal.*\.tar\.gz$/i,
      );
    }
  } else if (platform === "linux") {
    if (arch === "arm64") patterns.push(/cua-driver.*linux.*(arm64|aarch64).*\.tar\.gz$/i);
    else if (arch === "x64") patterns.push(/cua-driver.*linux.*(x86_64|amd64|x64).*\.tar\.gz$/i);
  } else if (platform === "win32" && arch === "x64") {
    patterns.push(/cua-driver.*windows.*(x86_64|amd64|x64).*\.zip$/i);
  }
  for (const re of patterns) {
    const hit = clean.find((a) => re.test(a.name));
    if (hit) return hit;
  }
  return undefined;
}

/** 从单文件 .sha256 或正式 SHA256SUMS / checksums.txt 中解析指定资产的预期 SHA-256（失败即抛错） */
export function parseExpectedSha256(manifestText: string, assetName: string, singleAssetFile: boolean): string {
  const lines = manifestText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (singleAssetFile && lines.length === 1) {
    const single = /^([0-9a-f]{64})(?:\s+\*?(.+))?$/i.exec(lines[0]!);
    if (single && (!single[2] || path.basename(single[2].trim()) === assetName)) {
      return single[1]!.toLowerCase();
    }
  }
  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (m && path.basename(m[2]!.trim()) === assetName) {
      return m[1]!.toLowerCase();
    }
  }
  throw new Error(`校验清单中未找到 ${assetName} 的有效 SHA-256 摘要`);
}

type SelectedCuaRelease = { tag: string; asset: ReleaseAsset; shaAsset: ReleaseAsset; singleSha: boolean };

function isEligibleCuaRelease(rel: GitHubRelease): boolean {
  if (rel.draft || !Array.isArray(rel.assets)) return false;
  return STABLE_CUA_DRIVER_TAG_RE.test(rel.tag_name ?? "");
}

/** 在单页发行版列表中尝试挑选目标平台发行包及其必填 SHA-256 校验资产（缺失校验清单立即 fail-closed 抛错） */
function trySelectCuaRelease(
  releases: GitHubRelease[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SelectedCuaRelease | undefined {
  for (const rel of releases) {
    if (!isEligibleCuaRelease(rel)) continue;
    const asset = matchCuaReleaseAsset(rel.assets ?? [], platform, arch);
    if (!asset) continue;
    const perAssetSha = (rel.assets ?? []).find((a) => a.name === `${asset.name}.sha256` || a.name === `${asset.name}.sha256sum`);
    const manifestSha = (rel.assets ?? []).find((a) => /^(SHA256SUMS(\.txt)?|checksums\.(txt|sha256))$/i.test(a.name));
    const shaAsset = perAssetSha ?? manifestSha;
    if (!shaAsset) {
      throw new Error(`发行版 ${rel.tag_name} 缺少 SHA-256 校验清单，已拒绝安装`);
    }
    return { tag: rel.tag_name, asset, shaAsset, singleSha: !!perAssetSha };
  }
  return undefined;
}

/** 从 GitHub Releases 中挑选目标平台发行包及其必填 SHA-256 校验资产（缺失校验清单即拒绝） */
export function selectCuaRelease(
  releases: GitHubRelease[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SelectedCuaRelease {
  const found = trySelectCuaRelease(releases, platform, arch);
  if (found) return found;
  throw new Error(`未找到适配 ${platform}/${arch} 的 cua-driver 发行包，请手动安装后填写路径`);
}

/** 分页查询 trycua/cua Releases，避免被同仓其他子包（lume / cua-sdk / cua-spaces）挤出首页 */
export async function fetchLatestCuaRelease(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  fetchImpl: typeof fetch = fetch,
): Promise<SelectedCuaRelease> {
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const url = `${RELEASE_API_BASE}?per_page=${RELEASE_PER_PAGE}&page=${page}`;
    const res = await fetchImpl(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "agent-loft" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`拉取 GitHub Release 列表失败（HTTP ${res.status}）`);
    const releases = (await res.json()) as GitHubRelease[];
    if (!Array.isArray(releases) || releases.length === 0) break;
    const found = trySelectCuaRelease(releases, platform, arch);
    if (found) return found;
    if (releases.length < RELEASE_PER_PAGE) break;
  }
  throw new Error(`未找到适配 ${platform}/${arch} 的 cua-driver 发行包，请手动安装后填写路径`);
}

/** 解压前流式校验 gzip 压缩流的展开总体积，拦截压缩炸弹（在任何文件落盘之前中止） */
export async function assertGzipUncompressedLimit(buf: Buffer, maxBytes = MAX_EXTRACTED_BYTES): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const gunzip = zlib.createGunzip();
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(err);
    };
    gunzip.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(new Error(`归档解压体积超过上限（${Math.round(maxBytes / 1024 / 1024)} MB），已提前中止`));
      }
    });
    gunzip.on("error", (err) => fail(new Error(`归档解压流校验失败：${err.message}`)));
    gunzip.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(total);
      }
    });
    gunzip.end(buf);
  });
}

/** 校验归档条目路径（绝对路径与 .. 目录穿越） */
export function validateArchiveEntries(entries: string[]): void {
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("\\") || /^[A-Za-z]:/.test(entry)) {
      throw new Error(`归档包含非法绝对路径：${entry}`);
    }
    const parts = entry.split(/[\\/]+/);
    if (parts.includes("..")) {
      throw new Error(`归档包含非法越界路径：${entry}`);
    }
  }
}

/** 校验解压后目录树：拒绝越界符号链接与超大体积（防压缩炸弹） */
export function verifyExtractedTree(rootDir: string, maxBytes = MAX_EXTRACTED_BYTES): void {
  const realRoot = fs.realpathSync(rootDir);
  let totalBytes = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        const resolved = path.resolve(path.dirname(full), target);
        const rel = path.relative(realRoot, resolved);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(`归档包含指向解压目录外的非法符号链接：${entry.name}`);
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        totalBytes += fs.statSync(full).size;
        if (totalBytes > maxBytes) {
          throw new Error(`归档解压体积超过上限（${Math.round(maxBytes / 1024 / 1024)} MB）`);
        }
      }
    }
  };
  walk(realRoot);
}

async function downloadBounded(url: string, maxBytes = MAX_DOWNLOAD_BYTES): Promise<Buffer> {
  const res = await fetch(url, {
    headers: { "User-Agent": "agent-loft" },
    signal: AbortSignal.timeout(5 * 60_000),
  });
  if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > maxBytes) throw new Error(`下载文件过大（超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限）`);
  const chunks: Buffer[] = [];
  let total = 0;
  if (!res.body) return Buffer.alloc(0);
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new Error(`下载文件过大（超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限）`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

function findEntryRecursive(dir: string, predicate: (entry: fs.Dirent, full: string) => boolean): string | undefined {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (predicate(entry, full)) return full;
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const nested = findEntryRecursive(full, predicate);
      if (nested) return nested;
    }
  }
  return undefined;
}

/** 原子替换目标目录：支持传入验证回调，验证失败时自动回滚到旧版本 */
async function atomicSwapDir(stagingDir: string, targetDir: string, verifyAfterSwap?: () => Promise<void>): Promise<void> {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const backupDir = `${targetDir}.bak-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const hadOld = fs.existsSync(targetDir);
  if (hadOld) fs.renameSync(targetDir, backupDir);
  try {
    fs.renameSync(stagingDir, targetDir);
    if (verifyAfterSwap) await verifyAfterSwap();
  } catch (err) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    if (hadOld && fs.existsSync(backupDir)) {
      fs.renameSync(backupDir, targetDir);
    }
    throw err;
  }
  if (hadOld) fs.rmSync(backupDir, { recursive: true, force: true });
}

async function installBrowserReal(report: (stage: string, chunk?: string) => void): Promise<void> {
  const root = deviceToolsRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(root, "agent-browser-staging-"));
  const env = minimalToolEnv();
  try {
    fs.writeFileSync(path.join(staging, "package.json"), '{"private":true}\n', { mode: 0o600 });
    report("正在安装 agent-browser 包…", "$ npm install agent-browser\n");
    const install = await spawnStream(
      npmBin(),
      ["install", "--global=false", "--prefix", staging, "--no-audit", "--no-fund", "--omit=dev", "agent-browser"],
      env,
      (chunk) => report("正在安装 agent-browser 包…", chunk),
    );
    if (install.code !== 0) {
      throw new Error(`安装 agent-browser 失败：${install.out.slice(-400) || `退出码 ${install.code}`}`);
    }
    const bin = path.join(staging, "node_modules", ".bin", process.platform === "win32" ? "agent-browser.cmd" : "agent-browser");
    if (!isExecutable(bin)) throw new Error("未找到安装后的 agent-browser 可执行文件");

    report("正在下载内置 Chromium（首次较慢）…", "\n$ agent-browser install\n");
    const browserSetup = await spawnStream(
      bin,
      ["install"],
      env,
      (chunk) => report("正在下载内置 Chromium（首次较慢）…", chunk),
    );
    if (browserSetup.code !== 0) {
      throw new Error(`下载内置浏览器失败：${browserSetup.out.slice(-400) || `退出码 ${browserSetup.code}`}`);
    }
    const check = await execText(bin, ["--version"], 10_000, env);
    if (!check.ok) throw new Error(`验证 agent-browser 失败：${check.out.slice(0, 240)}`);
    const browserPath = findInstalledChromiumExecutable(browserSetup.out);
    if (!browserPath) {
      throw new Error("未检测到已安装的 Chromium 可执行文件，内置浏览器安装未完成");
    }
    fs.writeFileSync(
      path.join(staging, CHROMIUM_MARKER),
      JSON.stringify({ installedAt: new Date().toISOString(), browserPath }),
      { mode: 0o600 },
    );
    const targetDir = managedDir("browser");
    await atomicSwapDir(staging, targetDir, async () => {
      const targetBin = path.join(targetDir, "node_modules", ".bin", process.platform === "win32" ? "agent-browser.cmd" : "agent-browser");
      const postCheck = await execText(targetBin, ["--version"], 10_000, env);
      if (!postCheck.ok) throw new Error(`切换后校验 agent-browser 失败：${postCheck.out.slice(0, 240)}`);
      const mark = verifyManagedChromiumMarker(targetDir);
      if (!mark.ok) throw new Error(mark.reason ?? "切换后未检测到内置 Chromium");
    });
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

// 不通过用户自定义路径停止守护进程。安装/卸载只管理本实例持有的副本。
async function stopManagedDesktop() {
  const managed = managedBinaryCandidates("desktop").find(bin => isExecutable(bin) && isManagedBinary("desktop", bin));
  if (!managed) return;
  const state = await execText(managed, ["status"], 3000, desktopRuntimeEnv());
  if (offline(state.out)) return;
  if (state.ok && running(state.out) && !await checkDaemonOwner(managed, state.out, execText)) {
    throw new Error("正在运行的 CuaDriver 归属不明，请先退出后重试");
  }
  await stopDaemon(managed, execText, 150);
}

// 先移入私有目录并复核同一个实例，再递归清理。遇到外部替换，保留并尽量原路还原。
function moveOwnedApp(app: string, dest: string, owner: AppIdentity) {
  if (!sameApp(computeMacAppIdentity(app, true), owner)) throw new Error("CuaDriver.app 已被替换，停止操作");
  fs.renameSync(app, dest);
  if (!sameApp(computeMacAppIdentity(dest, true), owner)) {
    if (!fs.lstatSync(app, { throwIfNoEntry: false })) fs.renameSync(dest, app);
    throw new Error("CuaDriver.app 归属已变化，已保留该副本");
  }
}

export function removeManagedMacApp(dir: string, app: string): boolean {
  const marker = verifiedMacApp(dir, app, true);
  if (!marker) return false;
  const trash = fs.mkdtempSync(path.join(path.dirname(app), ".loft-remove-"));
  moveOwnedApp(app, path.join(trash, "CuaDriver.app"), marker);
  fs.rmSync(trash, { recursive: true });
  return true;
}

/** 只在目标卷内 rename。应用和标记均准备完成后才切换，失败时保留旧托管标记及应用。 */
export function deployMacApp(src: string, dir: string, app: string): boolean {
  const previous = verifiedMacApp(dir, app, true);
  const exists = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false });
  if (exists(app) && !previous) return false;
  let tmp: string;
  try {
    tmp = fs.mkdtempSync(path.join(path.dirname(app), ".loft-install-"));
  } catch (err) {
    if (!previous && ["EPERM", "EACCES", "EROFS"].includes((err as NodeJS.ErrnoException).code ?? "")) return false;
    throw err;
  }
  const staged = path.join(tmp, "new.app");
  const backup = path.join(tmp, "old.app");
  let installed: AppIdentity | undefined;
  let committed = false;
  try {
    fs.cpSync(src, staged, { recursive: true, verbatimSymlinks: true });
    const identity = computeMacAppIdentity(staged, true);
    const source = computeMacAppIdentity(src, true);
    if (!identity || !source || identity.binSha256 !== source.binSha256 || identity.plistSha256 !== source.plistSha256) {
      throw new Error("CuaDriver.app 复制后校验失败");
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (previous) moveOwnedApp(app, backup, previous);
    if (exists(app)) throw new Error("检测到外部 CuaDriver.app，已停止安装");
    fs.renameSync(staged, app);
    installed = identity;
    if (!sameApp(computeMacAppIdentity(app, true), identity)) throw new Error("CuaDriver.app 切换后校验失败");
    writeJsonAtomic(path.join(dir, MANAGED_APP_MARKER), {
      appPath: app, ...identity, installedAt: new Date().toISOString(),
    } satisfies ManagedAppMarker);
    committed = true;
  } catch (err) {
    if (installed) moveOwnedApp(app, staged, installed);
    if (previous && exists(backup) && !exists(app)) fs.renameSync(backup, app);
    throw err;
  } finally {
    // 回滚失败时保留备份以便恢复。
    if (committed || !exists(backup)) fs.rmSync(tmp, { recursive: true, force: true });
  }
  fs.rmSync(path.join(dir, "CuaDriver.app"), { recursive: true, force: true });
  fs.rmSync(path.join(dir, "bin"), { recursive: true, force: true });
  return true;
}

async function prepareDeviceChange(id: DeviceToolId) {
  deviceControlEvents.emit("changed", id);
  if (id !== "desktop" || process.platform !== "darwin" || testDeps.install || testDeps.uninstall) return;
  // busy 阻止新调用，旧调用须先收到上游完成回执，才允许停止 daemon。
  const { waitForDesktopIdle } = await import("./mcp-hub.js");
  await waitForDesktopIdle();
  await Promise.allSettled([...daemonStartInFlight.values()]);
}

async function installDesktopReal(report: (stage: string, chunk?: string) => void): Promise<void> {
  const support = platformSupport("desktop");
  if (!support.supported) throw new Error(support.reason ?? "当前平台不支持自动安装 cua-driver");

  report("正在查询 cua-driver 最新发行版…", "$ fetch trycua/cua releases\n");
  const chosen = await fetchLatestCuaRelease();

  report(`正在下载 ${chosen.asset.name}…`, `找到版本 ${chosen.tag}：${chosen.asset.name}\n`);
  const buf = await downloadBounded(chosen.asset.browser_download_url);

  report("正在校验安装包 SHA-256 摘要…", `校验 ${chosen.shaAsset.name}…\n`);
  const shaBuf = await downloadBounded(chosen.shaAsset.browser_download_url, 256 * 1024);
  const expected = parseExpectedSha256(shaBuf.toString("utf8"), chosen.asset.name, chosen.singleSha);
  const actual = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
  if (actual !== expected) {
    throw new Error("安装包 SHA-256 校验失败，已中止安装");
  }

  const root = deviceToolsRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-loft-cua-"));
  const staging = fs.mkdtempSync(path.join(root, "cua-driver-staging-"));
  try {
    const archive = path.join(tmpRoot, path.basename(chosen.asset.name));
    const extractDir = path.join(tmpRoot, "out");
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(archive, buf);

    report("正在校验并解压 cua-driver…", `下载完成（${Math.round(buf.length / 1024)} KB），正在校验归档…\n`);
    if (chosen.asset.name.endsWith(".zip")) {
      const listZip = await execText(
        "powershell",
        ["-NoProfile", "-Command", `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::OpenRead('${archive.replace(/'/g, "''")}').Entries | ForEach-Object { "$($_.Length)\`t$($_.FullName)" }`],
        20_000,
        minimalToolEnv(),
      );
      if (!listZip.ok) throw new Error(`读取 ZIP 目录失败：${listZip.out.slice(0, 240)}`);
      const zipLines = listZip.out.split(/\r?\n/).filter(Boolean);
      let declaredBytes = 0;
      const zipNames: string[] = [];
      for (const line of zipLines) {
        const sep = line.indexOf("\t");
        if (sep > 0) {
          declaredBytes += Number(line.slice(0, sep)) || 0;
          zipNames.push(line.slice(sep + 1));
        } else {
          zipNames.push(line);
        }
        if (declaredBytes > MAX_EXTRACTED_BYTES) {
          throw new Error(`ZIP 解压前声明体积超过上限（${Math.round(MAX_EXTRACTED_BYTES / 1024 / 1024)} MB），已拒绝解压`);
        }
      }
      validateArchiveEntries(zipNames);
      const extract = await spawnStream(
        "powershell",
        ["-NoProfile", "-Command", `Expand-Archive -Force -Path '${archive.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}'`],
        minimalToolEnv(),
        (c) => report("正在解压 cua-driver…", c),
        60_000,
      );
      if (extract.code !== 0) throw new Error(`解压失败：${extract.out.slice(-300)}`);
    } else {
      await assertGzipUncompressedLimit(buf, MAX_EXTRACTED_BYTES);
      const listed = await execText("tar", ["-tzf", archive], 20_000, minimalToolEnv());
      if (!listed.ok) throw new Error(`读取归档目录失败：${listed.out.slice(0, 240)}`);
      validateArchiveEntries(listed.out.split(/\r?\n/));
      const extract = await spawnStream("tar", ["-xzf", archive, "-C", extractDir], minimalToolEnv(), (c) => report("正在解压 cua-driver…", c), 60_000);
      if (extract.code !== 0) throw new Error(`解压失败：${extract.out.slice(-300)}`);
    }

    verifyExtractedTree(extractDir);

    let stagedBin: string | undefined;
    if (process.platform === "darwin") {
      // macOS 必须保留完整签名的 CuaDriver.app 包，不回退到裸二进制，避免 TCC 权限与守护进程异常
      const appBundle = findEntryRecursive(extractDir, (e) => e.isDirectory() && e.name.toLowerCase() === "cuadriver.app");
      if (!appBundle) {
        throw new Error("发行包中未包含 CuaDriver.app；macOS 需使用官方应用包（可先通过 brew install --cask cuadriver 安装后点击刷新检测）");
      }
      const destApp = path.join(staging, "CuaDriver.app");
      fs.cpSync(appBundle, destApp, { recursive: true, verbatimSymlinks: true });
      const innerBin = path.join(destApp, "Contents", "MacOS", "cua-driver");
      if (!isExecutable(innerBin)) throw new Error("CuaDriver.app 中未找到可执行文件 cua-driver");
      const signCheck = await execText("codesign", ["--verify", "--deep", "--strict", destApp], 15_000, minimalToolEnv());
      if (!signCheck.ok) {
        throw new Error(`CuaDriver.app 代码签名校验失败：${signCheck.out.slice(0, 240)}`);
      }
      stagedBin = innerBin;
    } else {
      const targetName = process.platform === "win32" ? "cua-driver.exe" : "cua-driver";
      const found = findEntryRecursive(extractDir, (e) => e.isFile() && !e.isSymbolicLink() && e.name === targetName);
      if (!found) throw new Error(`压缩包内未找到 ${targetName}`);
      const binDir = path.join(staging, "bin");
      fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
      stagedBin = path.join(binDir, targetName);
      fs.copyFileSync(found, stagedBin);
      if (process.platform !== "win32") fs.chmodSync(stagedBin, 0o755);
    }

    report("正在校验运行环境…", `已安装到 ${stagedBin}\n`);
    const check = await execText(stagedBin, ["--version"], 10_000, desktopRuntimeEnv());
    if (!check.ok) throw new Error(`验证 cua-driver 失败：${check.out.slice(0, 240)}`);

    const targetDir = managedDir("desktop");
    if (process.platform === "darwin") {
      await stopManagedDesktop();
      if (deployMacApp(path.join(staging, "CuaDriver.app"), targetDir, SYSTEM_CUA_APP_PATH)) {
        fs.rmSync(staging, { recursive: true, force: true });
        return;
      }
    }
    await atomicSwapDir(staging, targetDir, async () => {
      const swappedBin =
        process.platform === "darwin"
          ? path.join(targetDir, "CuaDriver.app", "Contents", "MacOS", "cua-driver")
          : path.join(targetDir, "bin", process.platform === "win32" ? "cua-driver.exe" : "cua-driver");
      const postCheck = await execText(swappedBin, ["--version"], 10_000, desktopRuntimeEnv());
      if (!postCheck.ok) throw new Error(`切换后校验 cua-driver 失败：${postCheck.out.slice(0, 240)}`);
    });
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export async function startDeviceToolInstall(id: DeviceToolId, opts: { autoEnable?: boolean } = {}): Promise<DeviceToolStatus> {
  if (!DEVICE_TOOL_IDS.includes(id)) throw new Error("未知的设备控制组件");
  if (jobStates[id].busy) return getDeviceToolStatus(id, false);
  const support = platformSupport(id);
  if (!support.supported && !testDeps.install) throw new Error(support.reason ?? "当前平台不支持自动安装");

  const state = jobStates[id];
  state.busy = true;
  state.stage = "准备安装…";
  state.output = "";
  state.error = undefined;

  const report = (stage: string, chunk?: string) => {
    state.stage = stage;
    if (chunk) {
      const next = state.output + chunk;
      state.output = next.length > MAX_OUTPUT ? next.slice(-MAX_OUTPUT) : next;
    }
  };

  void (async () => {
    try {
      await prepareDeviceChange(id);
      if (testDeps.install) {
        await testDeps.install(id, report);
      } else if (id === "browser") {
        await installBrowserReal(report);
      } else {
        await installDesktopReal(report);
      }
      // 托管安装成功后清除可能失效的自定义路径，确保优先使用新安装的托管二进制
      if (config().deviceControl[id].path) {
        const cleared = structuredClone(config());
        cleared.deviceControl[id].path = "";
        saveConfig(cleared);
      }
      invalidateDeviceControlCache(id);
      const probe = await getProbe(id, true, opts.autoEnable !== false);
      if (!probe.installed) throw new Error("安装已完成，但未检测到可执行文件");
      const readyNow = mcpHubEnabled() && probe.doctor?.ok !== false;
      if (readyNow) {
        if (opts.autoEnable !== false && !config().deviceControl[id].enabled) {
          const next = structuredClone(config());
          next.deviceControl[id].enabled = true;
          saveConfig(next);
        }
      } else if (config().deviceControl[id].enabled) {
        // 重新安装后若体检未通过，必须同步关闭启用态，杜绝 ready=false 但 enabled=true 仍注入 MCP
        const next = structuredClone(config());
        next.deviceControl[id].enabled = false;
        saveConfig(next);
      }
      deviceControlEvents.emit("changed", id);
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
      invalidateDeviceControlCache(id);
      const latest = await getProbe(id, true).catch(() => undefined);
      if (config().deviceControl[id].enabled && (!latest || !latest.installed || latest.doctor?.ok === false)) {
        const next = structuredClone(config());
        next.deviceControl[id].enabled = false;
        saveConfig(next);
        deviceControlEvents.emit("changed", id);
      }
    } finally {
      state.busy = false;
      state.stage = undefined;
    }
  })();

  return getDeviceToolStatus(id, false);
}

export async function uninstallDeviceTool(id: DeviceToolId): Promise<DeviceToolStatus> {
  if (!DEVICE_TOOL_IDS.includes(id)) throw new Error("未知的设备控制组件");
  if (jobStates[id].busy) throw new Error("正在安装或卸载，请稍后再试");
  jobStates[id].busy = true;
  try {
    await prepareDeviceChange(id);
    await removeDeviceTool(id);
  } finally {
    jobStates[id].busy = false;
    invalidateDeviceControlCache(id);
  }
  return getDeviceToolStatus(id, true);
}

async function removeDeviceTool(id: DeviceToolId) {
  if (id === "browser" && !testDeps.uninstall) {
    const profilesRoot = browserProfilesRoot();
    if (fs.existsSync(profilesRoot)) {
      for (const entry of fs.readdirSync(profilesRoot)) {
        if (entry.startsWith(".")) continue;
        await closeBrowserSessionByName(`loft-${instanceHash()}-${entry}`);
      }
    }
  }
  if (testDeps.uninstall) {
    await testDeps.uninstall(id);
  } else {
    if (id === "desktop" && process.platform === "darwin") {
      await stopManagedDesktop();
      removeManagedMacApp(managedDir("desktop"), SYSTEM_CUA_APP_PATH);
    }
    fs.rmSync(managedDir(id), { recursive: true, force: true });
    if (id === "browser") {
      fs.rmSync(path.join(deviceToolsRoot(), "agent-browser-profiles"), { recursive: true, force: true });
      clearAllBrowserIsolationBlocks();
    }
  }
  const cur = config();
  if (cur.deviceControl[id].enabled) {
    const next = structuredClone(cur);
    next.deviceControl[id].enabled = false;
    saveConfig(next);
  }
  jobStates[id] = { busy: false, output: "" };
  invalidateDeviceControlCache(id);
  deviceControlEvents.emit("changed", id);
}

// ---------- 用户隔离：浏览器会话与配置目录 ----------

function safeUserToken(userId: string): string {
  return userId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "user";
}

function instanceHash(): string {
  return crypto.createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 8);
}

function browserProfilesRoot(): string {
  return path.join(deviceToolsRoot(), "agent-browser-profiles");
}

function browserEpochsPath(): string {
  return path.join(browserProfilesRoot(), ".epochs.json");
}

const browserIsolationBlocked = new Set<string>();

/** 独立于浏览器配置目录的持久化阻断表，确保代次推进失败后的 fail-closed 状态跨进程重启依然有效 */
function browserBlockedStatePath(): string {
  return path.join(dataDir, "device-browser-blocked.json");
}

function readPersistedBlockedUsersStrict(): Set<string> {
  const file = browserBlockedStatePath();
  if (!fs.existsSync(file)) return new Set();
  const raw = fs.readFileSync(file, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
    throw new Error("浏览器阻断状态文件格式非法");
  }
  return new Set(parsed);
}

function persistBrowserIsolationBlock(userId: string, blocked: boolean): void {
  if (blocked) browserIsolationBlocked.add(userId);
  else browserIsolationBlocked.delete(userId);
  try {
    const file = browserBlockedStatePath();
    const set = fs.existsSync(file) ? readPersistedBlockedUsersStrict() : new Set<string>();
    if (blocked) set.add(userId);
    else set.delete(userId);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeJsonAtomic(file, [...set].sort());
  } catch (err) {
    console.warn(`[设备控制] 持久化浏览器阻断状态失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function clearAllBrowserIsolationBlocks(): void {
  browserIsolationBlocked.clear();
  try {
    fs.rmSync(browserBlockedStatePath(), { force: true });
  } catch {
    // best-effort
  }
}

function readBrowserEpochsStrict(): Record<string, number> {
  const file = browserEpochsPath();
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("浏览器隔离代次文件格式非法");
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
      throw new Error(`浏览器隔离代次条目非法：${k}`);
    }
    out[k] = v;
  }
  return out;
}

/** 校验该用户的浏览器代次隔离状态是否健康（内存阻断、跨重启持久化阻断、或任一状态文件损坏均 fail-closed） */
export function isBrowserIsolationHealthy(userId: string): boolean {
  if (browserIsolationBlocked.has(userId)) return false;
  try {
    if (readPersistedBlockedUsersStrict().has(userId)) return false;
    readBrowserEpochsStrict();
    return true;
  } catch {
    return false;
  }
}

function browserUserEpoch(userId: string): number {
  const key = safeUserToken(userId);
  return readBrowserEpochsStrict()[key] ?? 1;
}

function bumpBrowserUserEpoch(userId: string): number {
  const key = safeUserToken(userId);
  const epochs = readBrowserEpochsStrict();
  const next = (epochs[key] ?? 1) + 1;
  epochs[key] = next;
  fs.mkdirSync(browserProfilesRoot(), { recursive: true, mode: 0o700 });
  writeJsonAtomic(browserEpochsPath(), epochs);
  persistBrowserIsolationBlock(userId, false);
  return next;
}

export function browserUserSession(userId: string): string {
  return `loft-${instanceHash()}-${safeUserToken(userId)}-v${browserUserEpoch(userId)}`;
}

export function browserUserProfileDir(userId: string): string {
  return path.join(browserProfilesRoot(), `${safeUserToken(userId)}-v${browserUserEpoch(userId)}`);
}

const browserProfilePurgeQueues = new Map<string, Promise<void>>();

async function closeBrowserSessionByName(session: string): Promise<void> {
  const bin = resolveDeviceBinary("browser");
  if (!bin) return;
  const res = await execText(bin, ["--session", session, "close"], 3_000, minimalToolEnv({ AGENT_BROWSER_SESSION: session })).catch(
    (err) => ({ ok: false, out: err instanceof Error ? err.message : String(err) }),
  );
  if (!res.ok && res.out && !/not found|no active|no session|ENOENT/i.test(res.out)) {
    console.warn(`[设备控制] 关闭浏览器会话 ${session} 异常：${res.out.slice(0, 200)}`);
  }
}

/** 尽力关闭该用户当前代次的 agent-browser 后台守护会话 */
export async function closeUserBrowserSession(userId: string, opts: { force?: boolean } = {}): Promise<void> {
  if (!opts.force && canUseDeviceBrowser(getUser(userId))) return;
  try {
    await closeBrowserSessionByName(browserUserSession(userId));
  } catch (err) {
    console.warn(`[设备控制] 读取用户 ${userId} 浏览器会话名失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 撤权/删号时清理用户浏览器 Profile（版本代次隔离 + fail-closed）：
 * 1) 同步记录旧目录与旧 session，并严格持久化推进代次（v1 → v2）；
 * 2) 若代次持久化失败（例如目录只读 EACCES 或 .epochs.json 损坏），立即将该用户加入 browserIsolationBlocked，
 *    禁止重新注入浏览器 MCP 与 TRAE 指引（绝不回退复用旧 v1 目录或会话），直至重新清理并推进代次成功；
 * 3) 仅在代次推进成功后，同步迁移旧目录并在串行队列中关闭旧会话与清理退役目录（异常全捕获日志，绝不抛出未捕获拒绝）。
 */
export function purgeUserBrowserProfile(userId: string): Promise<void> {
  let oldSession: string;
  let oldDir: string;
  try {
    oldSession = browserUserSession(userId);
    oldDir = browserUserProfileDir(userId);
    bumpBrowserUserEpoch(userId);
  } catch (err) {
    persistBrowserIsolationBlock(userId, true);
    console.warn(`[设备控制] 推进用户 ${userId} 浏览器代次失败，已持久化 fail-closed 阻断浏览器注入：${err instanceof Error ? err.message : String(err)}`);
    deviceControlEvents.emit("changed", "browser");
    return Promise.resolve();
  }

  let cleanupTarget: string | undefined;
  if (fs.existsSync(oldDir)) {
    const parent = path.dirname(oldDir);
    const trashDir = path.join(parent, `.purge-${safeUserToken(userId)}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`);
    try {
      fs.renameSync(oldDir, trashDir);
      cleanupTarget = trashDir;
    } catch (err) {
      // 旧代次目录与新代次目录不同，可安全记录并在关闭旧会话后重试删除；绝不会命中新代次目录
      console.warn(
        `[设备控制] 迁移用户 ${userId} 旧浏览器配置目录失败，将在关闭旧会话后重试删除：${err instanceof Error ? err.message : String(err)}`,
      );
      cleanupTarget = oldDir;
    }
  }

  const prev = browserProfilePurgeQueues.get(userId) ?? Promise.resolve();
  const task = prev
    .catch(() => {})
    .then(async () => {
      await closeBrowserSessionByName(oldSession);
      let currentDir: string | undefined;
      try {
        currentDir = browserUserProfileDir(userId);
      } catch {
        return;
      }
      if (!cleanupTarget || cleanupTarget === currentDir) return;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          fs.rmSync(cleanupTarget, { recursive: true, force: true });
          return;
        } catch (err) {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 150));
          } else {
            console.warn(
              `[设备控制] 清理用户 ${userId} 退役浏览器目录 ${cleanupTarget} 失败：${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    })
    .catch((err) => {
      console.warn(`[设备控制] 浏览器配置清理任务异常：${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      if (browserProfilePurgeQueues.get(userId) === task) browserProfilePurgeQueues.delete(userId);
    });
  browserProfilePurgeQueues.set(userId, task);
  return task;
}

/** 递归校验浏览器 MCP 工具入参（覆盖对象与数组）：禁止跨越当前用户的隔离 session / profile / 外部 CDP */
export function assertIsolatedBrowserArgs(args: unknown): void {
  const seen = new WeakSet<object>();
  const walk = (val: unknown, depth: number) => {
    if (depth > MAX_ARG_DEPTH) {
      throw new Error("浏览器工具参数嵌套层级过深，已拒绝执行。");
    }
    if (!val || typeof val !== "object") return;
    if (seen.has(val as object)) return;
    seen.add(val as object);
    if (Array.isArray(val)) {
      for (const item of val) walk(item, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_BROWSER_OVERRIDE_KEYS.has(k.toLowerCase())) {
        throw new Error(`浏览器已按用户隔离，禁止在工具参数中覆盖「${k}」。`);
      }
      walk(v, depth + 1);
    }
  };
  walk(args, 0);
}

// ---------- 权限归属：防止多人群组与共享 Bot 越权 ----------

let activeChannelActorResolver: ((convKey: string) => string | undefined) | undefined;

export function registerActiveChannelActorResolver(fn: ((convKey: string) => string | undefined) | undefined): void {
  activeChannelActorResolver = fn;
}

export function activeChannelActorOf(convKey: string): string | undefined {
  return activeChannelActorResolver?.(convKey);
}

function isReadOnlyTopicKey(key: string): boolean {
  return key.startsWith("ch:") && (key.includes(":topic:read_") || key.includes(":topic:ask_"));
}

/**
 * 解析当前对话中可用于校验设备控制权限的真实 Loft 用户 ID；返回 null 表示明确禁止（绝不回退到 owner）。
 * - 只读话题（read_ / ask_）与历史多人共享 Bot 房间（botRole === "shared"）：返回 null。
 * - 群组对话（botRole === "channel"）：
 *   - 只要存在明确的任务发起人（activeActorId !== undefined），始终绑定该发起人并校验其当前群成员资格，
 *     绝不因群组移除成员退化为单人群而回退到群主 owner；外部用户（fs:...）或已不再是群成员返回 null。
 *   - 若无明确发起人且群组为多人群或缺少群 ID：返回 null。
 * - 私聊 / 单人房间 / 单人群组（无在途外部发起人）：返回对话所属用户 ID（无主人时返回 null）。
 */
export function effectiveDeviceActor(
  conv: { key: string; botRole?: string; botChannelId?: string },
  ownerUserId: string | undefined,
  opts: { readOnly?: boolean; multiActorChannel?: boolean; activeActorId?: string; isActorChannelMember?: boolean } = {},
): string | null {
  if (opts.readOnly || isReadOnlyTopicKey(conv.key)) return null;
  if (conv.botRole === "shared") return null;
  if (conv.botRole === "channel") {
    const actor = opts.activeActorId;
    if (actor !== undefined) {
      if (!actor || actor.startsWith("fs:")) return null;
      if (opts.isActorChannelMember === false) return null;
      return actor;
    }
    if (opts.multiActorChannel || !conv.botChannelId) return null;
  }
  return ownerUserId ?? null;
}

/** 用于判断多人群组切换任务发起人后，设备控制作用域是否发生变化 */
export function deviceControlScopeSignature(deviceActor: string | null): string {
  if (!deviceActor || !mcpHubEnabled()) return "none";
  const user = getUser(deviceActor);
  if (!user || user.disabled) return "none";
  const dc = config().deviceControl;
  const parts: string[] = [];
  if (dc.browser.enabled && canUseDeviceBrowser(user) && isBrowserIsolationHealthy(user.id) && resolveDeviceBinary("browser")) {
    parts.push(`b:${user.id}:v${browserUserEpoch(user.id)}`);
  }
  if (dc.desktop.enabled && canUseDeviceDesktop(user) && resolveDeviceBinary("desktop")) parts.push(`d:${user.id}`);
  return parts.length ? parts.join(",") : "none";
}

// ---------- 会话自动注入（MCP 与 TRAE CLI 提示） ----------

export function resolvedDeviceControlMcp(
  userId: string | null | undefined,
  opts: { readOnly?: boolean } = {},
): { mcp: Record<string, ResolvedMcp>; descriptions: Record<string, string>; ask: string[] } {
  const mcp: Record<string, ResolvedMcp> = {};
  const descriptions: Record<string, string> = {};
  const ask: string[] = [];
  if (!mcpHubEnabled() || opts.readOnly || !userId) return { mcp, descriptions, ask };
  const user = getUser(userId);
  if (!user || user.disabled) return { mcp, descriptions, ask };

  const dc = config().deviceControl;
  if (!jobStates.browser.busy && dc.browser.enabled && canUseDeviceBrowser(user) && isBrowserIsolationHealthy(user.id)) {
    const bin = resolveDeviceBinary("browser");
    if (bin) {
      try {
        const profileDir = browserUserProfileDir(user.id);
        const session = browserUserSession(user.id);
        fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
        const spec = commandSpec(bin, ["mcp"]);
        mcp[DEVICE_BROWSER_MCP_NAME] = {
          type: "stdio",
          command: spec.command,
          args: spec.args,
          env: minimalToolEnv({
            AGENT_BROWSER_SESSION: session,
            AGENT_BROWSER_PROFILE: profileDir,
          }),
        };
        descriptions[DEVICE_BROWSER_MCP_NAME] = "浏览器控制（agent-browser）：打开网页、读取无障碍快照、点击输入、截屏与提取网页内容（已按当前用户隔离会话）";
        if (dc.browser.ask) ask.push(DEVICE_BROWSER_MCP_NAME);
      } catch (err) {
        console.warn(`[设备控制] 准备用户 ${user.id} 浏览器隔离环境失败，已跳过注入：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  if (!jobStates.desktop.busy && dc.desktop.enabled && canUseDeviceDesktop(user)) {
    const bin = resolveDeviceBinary("desktop");
    if (bin) {
      // 传入 --foreground 允许窗口聚焦、原生菜单及 macOS 系统保存/打开对话框交互
      const spec = commandSpec(bin, ["mcp", "--foreground"]);
      mcp[DEVICE_DESKTOP_MCP_NAME] = {
        type: "stdio",
        command: spec.command,
        args: spec.args,
        env: desktopRuntimeEnv(),
      };
      descriptions[DEVICE_DESKTOP_MCP_NAME] = "电脑桌面控制（cua-driver）：查看屏幕与窗口、点击鼠标、输入键盘、操作本机图形桌面应用。原生对话框请先用 apps 聚焦目标应用并确认当前窗口。";
      if (dc.desktop.ask) ask.push(DEVICE_DESKTOP_MCP_NAME);
    }
  }
  return { mcp, descriptions, ask };
}

/**
 * TRAE 不支持外接 MCP；仅在 MCP 网关启用（与设置页全局可用态一致）、浏览器控制启用、用户有权限、
 * 且满足审批策略（ask=false 或 TRAE 处于默认/显式 ask 模式）时提供用户隔离 CLI 指引。
 */
export function traeDeviceBrowserPrompt(
  userId: string | null | undefined,
  opts: { readOnly?: boolean; permission?: PermissionLevel } = {},
): string | undefined {
  if (!mcpHubEnabled() || opts.readOnly || !userId) return undefined;
  const user = getUser(userId);
  const dc = config().deviceControl.browser;
  if (!user || user.disabled || !dc.enabled || !canUseDeviceBrowser(user) || !isBrowserIsolationHealthy(user.id)) return undefined;
  // TRAE 未指定 permission 时默认走 read-only + on-request（等同 ask）；edit / auto / full 不再绕过 browser.ask
  const effectivePerm = opts.permission ?? "ask";
  if (dc.ask && effectivePerm !== "ask") return undefined;
  const bin = resolveDeviceBinary("browser");
  if (!bin) return undefined;
  const session = browserUserSession(user.id);
  const profileDir = browserUserProfileDir(user.id);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  return [
    "## 浏览器控制（agent-browser）",
    `本机已启用浏览器控制工具：\`${bin}\`（请始终带上 \`--session "${session}" --profile "${profileDir}"\` 保持用户会话隔离）：`,
    `- \`"${bin}" --session "${session}" --profile "${profileDir}" open <url>\` 打开网页`,
    `- \`"${bin}" --session "${session}" snapshot -i\` 获取可交互元素编号（如 @e1、@e2）`,
    `- \`"${bin}" --session "${session}" click @e1\` / \`fill @e2 "文本"\` 交互操作`,
    `- \`"${bin}" --session "${session}" screenshot <路径>\` 截屏验证`,
  ].join("\n");
}
