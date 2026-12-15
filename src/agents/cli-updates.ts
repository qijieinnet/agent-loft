// Update the executable used by this instance. The client selects a checked version,
// never a command, installation directory, download URL or npm package.
import { codexExecutable } from "./codex/executable.js";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { config } from "../core/config.js";
import { npmBin, npmEnv, run } from "../core/npm-run.js";
import { newer } from "../core/upgrade.js";
import { agentEnvironment } from "../core/agent-env.js";

export type CliEngine = "codex" | "dsh" | "omp" | "agy" | "trae";
type Plan = { current: string; latest: string; executable: string; realPath: string; command: string; args: string[] };
type State = { path: string; checking?: Promise<void>; plan?: Plan; checkedAt?: number; error?: string; restart?: boolean };
const states = new Map<CliEngine, State>();
const jobs = new Set<CliEngine>();
const stable = /^\d+\.\d+\.\d+$/;
const versions = /(?<![\w.])v?\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?\b/g;

function stateFor(id: CliEngine) {
  const configured = config().agents[id].path || (id === "trae" ? "traecli" : id);
  let state = states.get(id);
  if (state?.path !== configured) {
    state = { path: configured };
    states.set(id, state);
  }
  return state;
}

function executablePath(command: string): string {
  const candidates = /[\\/]/.test(command) ? [path.resolve(command)] :
    (process.env.PATH || "").split(path.delimiter).filter(Boolean).map(dir => path.resolve(dir, command));
  for (const candidate of candidates) {
    for (const file of process.platform === "win32" ? [candidate, candidate + ".exe"] : [candidate]) {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return file;
      } catch { /* try the next PATH entry */ }
    }
  }
  throw new Error("找不到配置的引擎可执行文件：" + command);
}

async function output(cmd: string, args: string[], timeout = 30_000, id?: CliEngine) {
  const env = agentEnvironment(cmd === npmBin() ? npmEnv() : process.env);
  if (id === "codex" && config().agents.codex.home) env.CODEX_HOME = config().agents.codex.home;
  if (id === "omp" && config().agents.omp.home) env.PI_CODING_AGENT_DIR = config().agents.omp.home;
  const result = await run(cmd, args, timeout, env);
  if (result.code !== 0) throw new Error(result.out.slice(-600) || "引擎命令执行失败");
  return stripVTControlCharacters(result.out);
}

async function currentVersion(file: string, id: CliEngine) {
  const value = (await output(file, ["--version"], 10_000, id)).match(versions)?.[0]?.replace(/^v/, "");
  if (!value) throw new Error("无法识别引擎的已安装版本");
  return value;
}

// Resolve links (including custom aliases) to the npm package's declared bin.
// Only target its actual global prefix, even when the service's default npm differs.
function npmPrefix(file: string, name: string, id: string): string | undefined {
  const real = fs.realpathSync(file);
  for (let dir = path.dirname(real); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const modules = path.dirname(path.dirname(dir));
    if (dir !== path.join(modules, name) || path.basename(modules) !== "node_modules") continue;
    const parent = path.dirname(modules);
    if (process.platform !== "win32" && path.basename(parent) !== "lib") continue;
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[id];
    if (manifest.name === name && bin && fs.realpathSync(path.resolve(dir, bin)) === real) {
      return process.platform === "win32" ? parent : path.dirname(parent);
    }
  }
}

function available(latest: string, current: string) {
  const [base, prerelease] = current.split("-");
  return newer(latest, base!) || (latest === base && !!prerelease);
}

async function releaseVersion(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error("查询官方版本失败（HTTP " + res.status + "）");
  return String((await res.json() as { version?: string }).version ?? "").replace(/^v/, "");
}

async function check(id: CliEngine, configured: string): Promise<Plan> {
  const executable = executablePath(id === "codex" ? codexExecutable(configured).file : configured);
  const realPath = fs.realpathSync(executable);
  const current = await currentVersion(executable, id);
  let command = executable, args = ["update"], latest: string;
  if (id === "agy") {
    const os = process.platform === "win32" ? "windows" : process.platform;
    const arch = process.arch === "x64" ? "amd64" : process.arch;
    const musl = os === "linux" && !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
    latest = await releaseVersion(`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${arch}${musl ? "_musl" : ""}.json`);
  } else if (id === "omp") {
    const message = await output(executable, ["update", "--check"], 30_000, id);
    const found = message.match(versions)?.map(v => v.replace(/^v/, "")).filter(v => stable.test(v));
    latest = found?.sort((a, b) => newer(b, a) ? 1 : newer(a, b) ? -1 : 0)[0] ??
      (/up[ -]to[ -]date|already.*latest|已是最新/i.test(message) ? current : "");
    args = ["update"];
  } else if (id === "trae") {
    // Older releases may not implement the read-only 'check' subcommand.
    if (!/\bcheck\b/i.test(await output(executable, ["update", "--help"]))) throw new Error("当前 TRAE CLI 不支持检查更新，请先使用官方更新工具");
    const message = await output(executable, ["update", "check"]);
    const found = message.match(versions)?.map(v => v.replace(/^v/, "")).filter(v => stable.test(v));
    latest = found?.sort((a, b) => newer(b, a) ? 1 : newer(a, b) ? -1 : 0)[0] ??
      (/up[ -]to[ -]date|already.*latest|已是最新|已经是最新/i.test(message) ? current : "");
    args = ["update", "--version", latest];
  } else if (id === "codex" && process.platform === "darwin" && realPath.includes("/Caskroom/codex/")) {
    command = path.join(realPath.split("/Caskroom/codex/")[0]!, "bin", "brew");
    fs.accessSync(command, fs.constants.X_OK);
    latest = await releaseVersion("https://formulae.brew.sh/api/cask/codex.json");
    args = ["upgrade", "--cask", "codex"];
  } else {
    const name = id === "codex" ? "@openai/codex" : "@deepseek-ai/dsh";
    const prefix = (id === "codex" && codexExecutable(configured).npmPrefix) || npmPrefix(executable, name, id);
    const result = await output(npmBin(), ["view", name + "@latest", "version", "--loglevel=error"]);
    latest = result.split(/\s+/).find(v => stable.test(v)) ?? "";
    if (prefix) {
      command = npmBin();
      args = ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", name + "@" + latest];
    } else if (available(latest, current) && (id !== "codex" || !/^\s+update\s+/m.test(await output(executable, ["--help"])))) {
      throw new Error(`发现新版 ${latest}，请使用管理 ${executable} 的安装工具升级`);
    }
  }
  if (!stable.test(latest)) throw new Error("未取得可用的正式版本，请稍后重新检查");
  return { executable, realPath, current, latest, command, args };
}

export function cliStatus(id: CliEngine) {
  const state = stateFor(id);
  const plan = state.plan;
  return { current: plan?.current, latest: plan?.latest, checkedAt: state.checkedAt, busy: jobs.has(id),
    updateAvailable: !!plan && available(plan.latest, plan.current), restart: !!state.restart, error: state.error };
}

export async function checkCliUpdate(id: CliEngine) {
  const state = stateFor(id);
  if (!jobs.has(id)) {
    if (!state.checking) {
      state.checking = check(id, state.path).then(plan => {
        state.plan = plan;
        state.checkedAt = Date.now();
        delete state.error;
      }).catch(err => {
        delete state.plan;
        delete state.checkedAt;
        state.error = String(err.message ?? err);
      }).finally(() => { delete state.checking; });
    }
    await state.checking;
  }
  return cliStatus(id);
}

export function cliUpdating() { return jobs.size > 0; }

export function beginCliUpdate(id: CliEngine, version: string, done: () => void) {
  if (jobs.has(id)) return;
  const state = stateFor(id);
  const plan = state.plan;
  if (state.checking || !plan || version !== plan.latest || !available(version, plan.current)) throw new Error("请先重新检查引擎更新");
  jobs.add(id);
  delete state.error;
  void (async () => {
    if (executablePath(id === "codex" ? codexExecutable(state.path).file : state.path) !== plan.executable || fs.realpathSync(plan.executable) !== plan.realPath
      || await currentVersion(plan.executable, id) !== plan.current || stateFor(id) !== state) {
      throw new Error("引擎路径或版本已变更，请重新检查");
    }
    await output(plan.command, plan.args, 10 * 60_000, id);
    plan.current = await currentVersion(executablePath(id === "codex" ? codexExecutable(state.path).file : state.path), id);
    if (available(version, plan.current)) throw new Error("升级后引擎仍报告 " + plan.current + "，请检查安装路径和写入权限");
    state.restart = true;
  })().catch(err => { state.error = String(err.message ?? err); })
    .finally(() => { jobs.delete(id); done(); });
}
