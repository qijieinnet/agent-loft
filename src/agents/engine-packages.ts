// SDK 安装在实例目录，独立于服务端的 npm 安装目录和 release slot。
// 每次安装到新目录并验证，再原子替换指针。运行中的进程固定使用已选择的版本。
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { home, writeJsonAtomic } from "../home.js";
import { run, npmBin } from "../core/npm-run.js";
import { markInUse, pidAlive } from "../core/upgrade-releases.js";

export const engineSpecs = {
  claude: { packages: ["@anthropic-ai/claude-agent-sdk"], baseline: "0.3.302", size: "Linux x64 的 Claude 可执行文件约 129 MB，其他平台和版本大小会有差异。" },
  workbuddy: { packages: ["@tencent-ai/agent-sdk"], baseline: "0.3.301", size: "SDK 主包约 59 MB，另有依赖。" },
  pi: { packages: ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"], baseline: "1.6.1", size: "两个主包合计约 9 MB，另有模型服务商和运行时依赖。" },
} as const;
export type PackageEngine = keyof typeof engineSpecs;
export const engineIds = Object.keys(engineSpecs) as PackageEngine[];
export const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const base = path.join(home, "engine-packages");
const running = new Map<PackageEngine, string>();
const jobs = new Map<PackageEngine, Promise<void>>();
const errors = new Map<PackageEngine, string>();
const latest = new Map<PackageEngine, { version: string; checkedAt: number }>();
type Selection = { selected: string; previous?: string };
const directory = (id: PackageEngine) => path.join(base, id);

function selection(id: PackageEngine): Selection | undefined {
  const file = path.join(directory(id), "selection.json");
  if (!fs.existsSync(file)) return;
  const state: Selection = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const slot of [state.selected, state.previous ?? state.selected]) {
    if (slot === "bundled") continue;
    if (!/^sdk-[a-zA-Z0-9]{6}$/.test(slot)) throw new Error("引擎安装目录记录无效");
  }
  return state;
}

function slotRoot(id: PackageEngine, slot: string): string {
  return slot === "bundled" ? projectRoot : path.join(directory(id), slot);
}

export function compatible(id: PackageEngine, version: string): boolean {
  const [major, minor, patch] = version.split(".");
  const [a, b, c] = engineSpecs[id].baseline.split(".");
  return /^\d+\.\d+\.\d+$/.test(version) && major === a && minor === b && Number(patch) >= Number(c);
}

function manifest(root: string, name: string): { version: string; main: string } {
  return JSON.parse(fs.readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8"));
}

export function sdkVersion(root: string, id: PackageEngine): string | undefined {
  try {
    const versions = engineSpecs[id].packages.map(name => manifest(root, name).version);
    if (versions.every(v => v === versions[0] && compatible(id, v))) return versions[0];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

// 源码开发使用 devDependencies。发布安装不把上级目录里碰巧存在的 SDK 当作自己的。
function currentRoot(id: PackageEngine): string | undefined {
  const cached = running.get(id);
  if (cached) return cached;
  const state = selection(id);
  const root = state ? slotRoot(id, state.selected) : projectRoot;
  if (!sdkVersion(root, id)) return;
  if (state && root !== projectRoot) markInUse(root);
  running.set(id, root);
  return root;
}

export function packageVersion(id: PackageEngine): string | undefined {
  const root = currentRoot(id);
  return root && sdkVersion(root, id);
}

export function packageEntry(id: PackageEngine, name: string = engineSpecs[id].packages[0]): string {
  const root = currentRoot(id);
  if (!root) throw new Error("请在「设置 → 智能体 → 专家与引擎 → 对应引擎的设置 → 实例配置」安装 " + id + " SDK");
  return path.join(root, "node_modules", name, manifest(root, name).main);
}

const require = createRequire(import.meta.url);
type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk");
let claude: ClaudeSdk | undefined;
export function claudeSdk(): ClaudeSdk {
  return claude ??= require(packageEntry("claude")) as ClaudeSdk;
}

export async function importSdk<T>(id: PackageEngine, name?: string): Promise<T> {
  return import(pathToFileURL(packageEntry(id, name)).href);
}

export function packageStatus(id: PackageEngine) {
  const state = selection(id);
  const current = packageVersion(id);
  const selected = state ? sdkVersion(slotRoot(id, state.selected), id) : current;
  return { current, selected, previous: state?.previous && sdkVersion(slotRoot(id, state.previous), id),
    latest: latest.get(id)?.version, checkedAt: latest.get(id)?.checkedAt, baseline: engineSpecs[id].baseline, size: engineSpecs[id].size,
    busy: jobs.has(id), error: errors.get(id), restart: current !== selected };
}

// npm view 只在管理员检查时调用。pi 的两个包必须有共同版本。
export async function checkPackages(id: PackageEngine) {
  const spec = engineSpecs[id];
  const lists = await Promise.all(spec.packages.map(async name => {
    const result = await run(npmBin(), ["view", name + "@~" + spec.baseline, "version", "--json", "--loglevel=error"], 30_000);
    if (result.code) throw new Error("查询 SDK 版本失败：" + result.out);
    const value = JSON.parse(result.out);
    return (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === "string" && compatible(id, v));
  }));
  const version = lists[0]?.filter(v => lists.every(list => list.includes(v)))
    .sort((a, b) => Number(b.split(".")[2]) - Number(a.split(".")[2]))[0];
  if (!version) throw new Error("没有适配当前驱动的正式版本");
  latest.set(id, { version, checkedAt: Date.now() });
  return packageStatus(id);
}

async function verify(root: string, id: PackageEngine, version: string) {
  if (sdkVersion(root, id) !== version) throw new Error("安装后的 SDK 版本不匹配");
  const check = await run(process.execPath, [path.join(projectRoot, "bin/verify-engine.mjs"), root, id], 45_000);
  if (check.code) throw new Error("引擎验证失败：" + check.out);
}

// 再升级服务端时，候选驱动也要校验已有的引擎。首次从未安装的引擎继续跳过。
export async function verifySelectedPackage(id: PackageEngine) {
  const state = selection(id);
  if (!state) return;
  const root = slotRoot(id, state.selected);
  const version = sdkVersion(root, id);
  if (!version) throw new Error(id + " 已安装的 SDK 与候选服务端不兼容");
  await verify(root, id, version);
}

export async function stagePackage(id: PackageEngine, version: string, prepare?: (root: string) => void) {
  if (!compatible(id, version)) throw new Error("引擎版本与当前驱动不兼容");
  const old = selection(id);
  const previousRoot = currentRoot(id); // 切换磁盘指针前固定本进程的版本，已有会话仍用旧 SDK。
  const dir = directory(id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(dir, "sdk-"));
  try {
    markInUse(root);
    if (prepare) prepare(root);
    else {
      fs.writeFileSync(path.join(root, "package.json"), '{"private":true}');
      const specs = engineSpecs[id].packages.map(name => name + "@" + version);
      const result = await run(npmBin(), ["install", "--global=false", "--prefix", root, "--prefer-offline", "--no-audit", "--no-fund", "--omit=dev", "--include=optional", ...specs], 30 * 60_000);
      if (result.code) throw new Error("安装失败：" + result.out);
    }
    await verify(root, id, version);
    if (selection(id)?.selected !== old?.selected) throw new Error("引擎版本已变更，请刷新后重试");
    writeJsonAtomic(path.join(dir, "selection.json"), { selected: path.basename(root), previous: old?.selected ?? (previousRoot === projectRoot ? "bundled" : undefined) });
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

export function beginPackage(id: PackageEngine, version: string, done: () => void) {
  if (jobs.has(id)) return;
  const state = packageStatus(id);
  if (state.restart) throw new Error("请先重启使已准备的版本生效");
  if (version !== state.latest && version !== state.baseline) throw new Error("请重新检查可用版本");
  if (state.selected === version) throw new Error("已安装此版本");
  if (state.selected && Number(version.split(".")[2]) < Number(state.selected.split(".")[2])) throw new Error("请使用回退操作");
  errors.delete(id);
  jobs.set(id, stagePackage(id, version).catch(err => { errors.set(id, String(err.message ?? err)); })
    .finally(() => { jobs.delete(id); done(); }));
}

export async function rollbackPackage(id: PackageEngine) {
  const old = selection(id);
  if (jobs.has(id) || !old?.previous) throw new Error("当前无法回退");
  currentRoot(id);
  const root = slotRoot(id, old.previous);
  const version = sdkVersion(root, id);
  if (!version) throw new Error("上一版本不兼容");
  await verify(root, id, version);
  if (selection(id)?.selected !== old.selected || jobs.has(id)) throw new Error("引擎版本已变更，请刷新后重试");
  writeJsonAtomic(path.join(directory(id), "selection.json"), { selected: old.previous, previous: old.selected });
  errors.delete(id);
}

export function prunePackages(id: PackageEngine) {
  const state = selection(id);
  if (!state) return;
  for (const slot of fs.readdirSync(directory(id))) {
    if (!/^sdk-[a-zA-Z0-9]{6}$/.test(slot) || state.selected === slot || state.previous === slot) continue;
    const root = path.join(directory(id), slot);
    const owners = fs.readdirSync(root).filter(f => f.startsWith("pid-"));
    if (owners.length && owners.every(f => !pidAlive(Number(f.slice(4))))) fs.rmSync(root, { recursive: true, force: true });
  }
}
