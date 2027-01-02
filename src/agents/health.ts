// Agent 环境体检：装没装、登没登录、怎么修。给 Web 设置页和桌面端的「Agent 环境」用。
//
// 修复办法只给命令（给人看、给人复制），这里不替人执行：安装要联网、登录要在浏览器里点，
// 都得在用户眼皮底下的终端里做。
import { codexExecutable } from "./codex/executable.js";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { packageEntry, packageVersion, type PackageEngine } from "./engine-packages.js";
import { agentEnvironment } from "../core/agent-env.js";
import { config } from "../core/config.js";
import { withProbe } from "./claude/probe.js";
import { onLoginDone, readAccount } from "./workbuddy/account.js";
import { desktopCli, ENVIRONMENT_LABEL, environment } from "./workbuddy/sdk.js";
import { listProviders, MIN_NODE, nodeOk } from "./pi/sdk.js";
import { onOAuthDone } from "./pi/oauth.js";
import { dshHome } from "./dsh/sdk.js";
import { ompEnv, ompPath, parseModelsJson } from "./omp/sdk.js";
import { hasPersistedAgyCatalog, invalidateAgyCatalog } from "./agy/catalog.js";
import { hasPersistedAgyQuota } from "./agy/driver.js";
import fs from "node:fs";



export type AgentFix = {
  action: "install" | "login";
  /** 能在网页上直接完成（WorkBuddy 的浏览器登录）：设置页给按钮，不用去终端 */
  web?: boolean;
  title: string;
  /** 每一条是一种做法，任选其一（比如 Homebrew 和 npm 两种装法） */
  commands: string[];
  note?: string;
};

export type AgentHealth = {
  id: "claude" | "codex" | "workbuddy" | "pi" | "dsh" | "omp" | "agy" | "trae";
  label: string;
  enabled: boolean;
  installed: boolean;
  version?: string;
  /** null：判断不了（探测出错、超时） */
  loggedIn: boolean | null;
  account?: string;
  problem?: string;
  fix?: AgentFix;
};

function run(cmd: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let out = "";
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(cmd, args, { env: agentEnvironment(env ?? process.env), stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resolve({ code: -1, out: msg, stdout: "", stderr: msg });
      return;
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => {
      out += d;
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      out += d;
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, out: err.message, stdout: stdout.trim(), stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, out: out.trim(), stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function timeout<T>(ms: number, what: string): Promise<T> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}超时`)), ms).unref());
}

function quote(p: string): string {
  return /^[\w./-]+$/.test(p) ? p : `"${p.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** 登录用哪个 claude：系统里装了 Claude Code 就用它，否则用 SDK 自带的那份（同一个程序） */
export function claudeBinary(): string {
  const found = process.platform === "win32" ? spawnSync("where.exe", ["claude"], { stdio: "ignore" })
    : spawnSync("sh", ["-c", "command -v claude"], { stdio: "ignore" });
  if (found.status === 0) return "claude";
  try {
    const require = createRequire(packageEntry("claude"));
    const musl = process.platform === "linux" && !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
    const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${musl ? "-musl" : ""}/package.json`;
    return path.join(path.dirname(require.resolve(pkg)), process.platform === "win32" ? "claude.exe" : "claude");
  } catch {
    return "claude";
  }
}

async function claudeHealth(): Promise<AgentHealth> {
  const base = { id: "claude" as const, label: "Claude Code", enabled: config().agents.claude.enabled, installed: true };
  const loginFix: AgentFix = {
    action: "login",
    title: "登录 Claude",
    commands: [quote(claudeBinary())],
    note: "打开后输入 /login，按提示在浏览器里登录，完成后输入 /exit。用 API Key 的话，把 ANTHROPIC_API_KEY 写进服务端的环境变量也行。",
  };
  try {
    const info = await Promise.race([withProbe((q) => q.accountInfo()), timeout<never>(25_000, "读取 Claude 账号")]);
    const thirdParty = info.apiProvider && info.apiProvider !== "firstParty";
    const loggedIn = !!(info.email || info.apiKeySource || thirdParty || (info.tokenSource && info.tokenSource !== "none"));
    const account = info.email
      ? `${info.email}${info.subscriptionType ? `（${info.subscriptionType}）` : ""}`
      : info.apiKeySource
        ? `API Key（${info.apiKeySource}）`
        : thirdParty
          ? String(info.apiProvider)
          : undefined;
    return { ...base, loggedIn, ...(account ? { account } : {}), ...(loggedIn ? {} : { fix: loginFix }) };
  } catch (err) {
    return { ...base, loggedIn: null, problem: err instanceof Error ? err.message : String(err), fix: loginFix };
  }
}

async function codexHealth(): Promise<AgentHealth> {
  const cfg = config().agents.codex;
  const base = { id: "codex" as const, label: "Codex", enabled: cfg.enabled };
  const env = { ...process.env, ...(cfg.home ? { CODEX_HOME: cfg.home } : {}) };
  const ver = await run(codexExecutable(cfg.path).file, ["--version"], 10_000, env);
  if (ver.code !== 0) {
    return {
      ...base,
      installed: false,
      loggedIn: null,
      problem: `找不到 ${cfg.path}`,
      fix: {
        action: "install",
        title: "安装 Codex",
        commands: ["brew install --cask codex", "npm install -g @openai/codex"],
        note: "有 Homebrew 用第一条，否则用第二条（需要 Node.js）。agent-loft 以系统服务运行时 PATH 很短，装好后在下面把「codex 可执行文件」填成绝对路径（终端里 command -v codex 可以查到）。",
      },
    };
  }
  const version = ver.out.split("\n")[0]?.trim();
  const st = await run(codexExecutable(cfg.path).file, ["login", "status"], 10_000, env);
  const loggedIn = st.code === 0 && !/not logged in/i.test(st.out);
  return {
    ...base,
    installed: true,
    ...(version ? { version } : {}),
    loggedIn,
    ...(loggedIn ? { account: st.out.split("\n")[0]?.trim() } : {}),
    ...(loggedIn ? {} : { fix: { action: "login" as const, title: "登录 Codex", commands: [`${quote(cfg.path)} login`], note: "会打开浏览器，用 ChatGPT 账号登录；也可以 codex login --with-api-key 用 API Key。" } }),
  };
}

/** WorkBuddy：SDK 自带 CLI，装了 agent-loft 就有；登录在网页上点 */
async function workbuddyHealth(): Promise<AgentHealth> {
  const base = { id: "workbuddy" as const, label: "WorkBuddy", enabled: config().agents.workbuddy.enabled };
  const site = ENVIRONMENT_LABEL[environment()];
  const loginFix: AgentFix = {
    action: "login",
    web: true,
    title: "登录 WorkBuddy",
    commands: [],
    note: `点下面的按钮会打开 ${site} 的登录页，在浏览器里登录完回到这里点「重新检查」。也可以给 agent-loft 服务设 CODEBUDDY_API_KEY 环境变量用 API Key。`,
  };
  let version = "SDK " + packageVersion(base.id);
  if (environment() === "workbuddy") {
    const cli = desktopCli();
    if (!cli) {
      return {
        ...base,
        installed: false,
        loggedIn: null,
        problem: config().agents.workbuddy.cliPath ? `找不到 ${config().agents.workbuddy.cliPath}` : "没找到 WorkBuddy 桌面版",
        fix: {
          action: "install",
          title: "安装 WorkBuddy 桌面版",
          commands: [],
          note: "agent-loft 调用的是 WorkBuddy 桌面版自带的 CLI（账号站点 www.workbuddy.cn）。在这台服务器上装好桌面版（workbuddy.cn 下载）；装在别处的话，在下面填「CLI 路径」（桌面版目录里的 resources/app.asar.unpacked/cli/bin/codebuddy）。不想装桌面版可以把账号站点换成 CodeBuddy。",
        },
      };
    }
    version = "WorkBuddy 桌面版 CLI";
  }
  try {
    const acct = await Promise.race([readAccount(), timeout<never>(25_000, "读取 WorkBuddy 账号")]);
    return {
      ...base,
      installed: true,
      ...(version ? { version } : {}),
      loggedIn: acct.loggedIn,
      account: acct.account ? `${acct.account} · ${site}` : acct.loggedIn ? site : undefined,
      ...(acct.loggedIn ? {} : { fix: loginFix }),
    };
  } catch (err) {
    return { ...base, installed: true, ...(version ? { version } : {}), loggedIn: null, problem: err instanceof Error ? err.message : String(err), fix: loginFix };
  }
}

/** pi：SDK 跟着 agent-loft 装好；「登录」= 至少一家模型服务商配了凭据 */
async function piHealth(): Promise<AgentHealth> {
  const base = { id: "pi" as const, label: "Pi", enabled: config().agents.pi.enabled };
  if (!nodeOk()) {
    return {
      ...base,
      installed: false,
      loggedIn: null,
      problem: `Pi 需要 Node ${MIN_NODE.join(".")} 以上，现在是 ${process.versions.node}`,
      fix: { action: "install", title: "升级 Node.js", commands: [], note: `把运行 agent-loft 的 Node 升级到 ${MIN_NODE.join(".")} 以上，再重启服务。` },
    };
  }
  const version = "SDK " + packageVersion(base.id);
  const keyFix: AgentFix = {
    action: "login",
    web: true,
    title: "填模型服务商的 API Key",
    commands: [],
    note: "在下面 Pi 卡片的「模型服务商」里选一家（DeepSeek、智谱、Kimi、通义、OpenRouter……）填 API Key，保存后点「重新检查」。也可以给 agent-loft 服务设对应的环境变量（如 DEEPSEEK_API_KEY）。",
  };
  try {
    const providers = await Promise.race([listProviders(), timeout<never>(25_000, "读取 Pi 服务商")]);
    const ready = providers.filter((p) => p.configured);
    return {
      ...base,
      installed: true,
      ...(version ? { version } : {}),
      loggedIn: ready.length > 0,
      ...(ready.length ? { account: ready.map((p) => p.name).join("、") } : { fix: keyFix }),
    };
  } catch (err) {
    return { ...base, installed: true, ...(version ? { version } : {}), loggedIn: null, problem: err instanceof Error ? err.message : String(err), fix: keyFix };
  }
}

async function traeHealth(): Promise<AgentHealth> {
  const cfg = config().agents.trae;
  const base = { id: "trae" as const, label: "TRAE 企业版", enabled: cfg.enabled, loggedIn: null };
  if (!cfg.enabled) return { ...base, installed: true };
  const version = await run(cfg.path, ["--version"], 5000);
  if (version.code !== 0) return { ...base, installed: false, problem: "找不到企业版 traecli，请填写可执行文件路径" };
  const status = await run(cfg.path, ["login", "status"], 15000);
  const loggedIn = status.code === 0 ? true : /not logged in/i.test(status.out) ? false : null;
  return { ...base, installed: true, version: version.out.trim().split("\n")[0], loggedIn,
    ...(loggedIn === false ? { fix: { action: "login", title: "登录 TRAE 企业版", commands: [quote(cfg.path) + " login"] } } : {}) };
}

const NULL_LOG = process.platform === "win32" ? "NUL" : "/dev/null";
const AGY_UNLOGGED_RETRY_MS = 30 * 60_000;
let agyLoginCache: { key: string; loggedIn: boolean; at: number } | null = null;

/** 真实 AGY 会话/配额已验证登录态时同步刷新，避免后台体检重复拉起 agy models */
export function markAgyAuthState(loggedIn: boolean): void {
  if (!loggedIn) {
    agyLoginCache = null;
    cache = null;
    return;
  }
  if (agyLoginCache) {
    agyLoginCache = { ...agyLoginCache, loggedIn: true, at: Date.now() };
  }
}

async function agyHealth(refresh = false): Promise<AgentHealth> {
  const cfg = config().agents.agy;
  const base = { id: "agy" as const, label: "Antigravity", enabled: cfg.enabled, loggedIn: null };
  if (!cfg.enabled) return { ...base, installed: true };
  const result = await run(cfg.path, ["--version"], 5000);
  if (result.code !== 0) {
    agyLoginCache = null;
    return { ...base, installed: false, problem: "找不到官方 agy CLI，请安装后填写可执行文件路径" };
  }
  const version = result.out.trim().split(/\r?\n/)[0]?.trim() || result.out;
  const key = JSON.stringify([cfg.path, cfg.owner, version]);
  const loginFix: AgentFix = { action: "login", title: "登录 Antigravity", commands: [quote(cfg.path) + " acp --login"] };
  const now = Date.now();

  if (!refresh) {
    if (agyLoginCache?.key === key) {
      if (agyLoginCache.loggedIn) return { ...base, installed: true, version, loggedIn: true };
      if (now - agyLoginCache.at < AGY_UNLOGGED_RETRY_MS) {
        return { ...base, installed: true, version, loggedIn: false, fix: loginFix };
      }
    } else if (hasPersistedAgyQuota(cfg.path, cfg.owner) || hasPersistedAgyCatalog(cfg.path, cfg.owner, version)) {
      // 重启后若本地已有同路径/账号的有效配额或同版本目录缓存，视为已登录，避免无谓冷启 Language Server
      agyLoginCache = { key, loggedIn: true, at: now };
      return { ...base, installed: true, version, loggedIn: true };
    }
  }

  let models = await run(cfg.path, ["--log-file", NULL_LOG, "models"], 15_000);
  if (models.code !== 0 && /unknown (?:flag|option)|flag provided but not defined|unrecognized (?:option|flag)/i.test(models.out)) {
    models = await run(cfg.path, ["models"], 15_000);
  }
  const loggedIn = models.code === 0 && /^\S+\t.+$/m.test(models.out) ? true
    : /authentication required|not logged in|please (?:log|sign) in/i.test(models.out) ? false : null;
  if (loggedIn !== null) agyLoginCache = { key, loggedIn, at: Date.now() };
  return { ...base, installed: true, version, loggedIn,
    ...(loggedIn === false ? { fix: loginFix } : {}) };
}

let cache: { at: number; value: AgentHealth[] } | null = null;
// 网页上登录完：下次体检别用缓存
onLoginDone(() => {
  cache = null;
});
/** dsh：全局装的 npm 命令；「登录」= DSH_HOME 的凭据里有 DeepSeek API Key，或服务进程有 DEEPSEEK_API_KEY */
async function dshHealth(): Promise<AgentHealth> {
  const cfg = config().agents.dsh;
  const base = { id: "dsh" as const, label: "dsh", enabled: cfg.enabled };
  const ver = await run(cfg.path || "dsh", ["--version"], 15_000);
  if (ver.code !== 0) {
    return {
      ...base,
      installed: false,
      loggedIn: null,
      problem: `找不到 ${cfg.path || "dsh"}`,
      fix: {
        action: "install",
        title: "安装 dsh",
        commands: ["npm install -g @deepseek-ai/dsh"],
        note: "需要 Node.js 22 以上。agent-loft 以系统服务运行时 PATH 很短，装好后在下面把「dsh 可执行文件」填成绝对路径（终端里 command -v dsh 可以查到）。升级也是这条命令。",
      },
    };
  }
  const version = ver.out.trim().split("\n").pop()?.trim();
  let stored = false;
  try {
    stored = /^\s+DEEPSEEK_API_KEY:/m.test(fs.readFileSync(path.join(dshHome(), ".credentials.yaml"), "utf8"));
  } catch {
    // 还没有凭据文件
  }
  const loggedIn = stored || !!process.env.DEEPSEEK_API_KEY;
  return {
    ...base,
    installed: true,
    ...(version ? { version } : {}),
    loggedIn,
    ...(loggedIn
      ? { account: stored ? "DeepSeek API Key（dsh 凭据）" : "DeepSeek API Key（环境变量）" }
      : {
          fix: {
            action: "login" as const,
            title: "配 DeepSeek API Key",
            commands: [`${quote(cfg.path || "dsh")} web`],
            note: "在服务器上运行这条命令，打开它给出的网页，在设置里填 DeepSeek API Key（存进 ~/.dsh/.credentials.yaml）；也可以给 agent-loft 服务设 DEEPSEEK_API_KEY 环境变量。填好后点「重新检查」。",
          },
        }),
  };
}

/** Oh My Pi（omp）：独立安装的 CLI；通过 `omp --version` 与 `omp models --json` 判定安装与模型可用性 */
async function ompHealth(): Promise<AgentHealth> {
  const cfg = config().agents.omp;
  const base = { id: "omp" as const, label: "OMP", enabled: cfg.enabled };
  let cmd: string;
  let env: NodeJS.ProcessEnv;
  try {
    cmd = ompPath();
    env = ompEnv();
  } catch (err) {
    return { ...base, installed: false, loggedIn: null, problem: err instanceof Error ? err.message : String(err) };
  }
  const ver = await run(cmd, ["--version"], 15_000, env);
  if (ver.code !== 0) {
    return {
      ...base,
      installed: false,
      loggedIn: null,
      problem: `找不到 ${cmd}`,
      fix: {
        action: "install",
        title: "安装 OMP（omp）",
        commands: ["curl -fsSL https://omp.sh/install | sh", "bun install -g @oh-my-pi/pi-coding-agent"],
        note: "默认安装到 ~/.local/bin/omp。agent-loft 以系统服务运行时 PATH 很短，装好后建议在下面把「omp 可执行文件」填成绝对路径（终端里 command -v omp 可查到）。",
      },
    };
  }
  const version = (ver.stdout || ver.out).trim().split("\n").pop()?.trim();
  const extra = cfg.config ? ["--config", cfg.config] : [];
  const listed = await run(cmd, ["models", "--json", ...extra], 15_000, env);
  const models = listed.code === 0 ? parseModelsJson(listed.stdout) : [];
  const loggedIn = models.length > 0;
  const providers = [...new Set(models.map((m) => m.description).filter((p): p is string => !!p))];
  const summary = providers.length ? `已配置 ${models.length} 个模型（${providers.slice(0, 4).join("、")}${providers.length > 4 ? " 等" : ""}）` : `已配置 ${models.length} 个模型`;
  return {
    ...base,
    installed: true,
    ...(version ? { version } : {}),
    loggedIn,
    ...(loggedIn
      ? { account: summary }
      : {
          fix: {
            action: "login" as const,
            title: "配置 OMP 模型或登录服务商",
            commands: [`${quote(cmd)} login`],
            note: "在服务器上运行 omp login 登录模型服务商，或在 ~/.omp/agent/models.yml 配置自定义服务商 / 代理（如 CPA）。配好后点「重新检查」。",
          },
        }),
  };
}

onOAuthDone(() => {
  cache = null;
});

/**
 * 不等体检、立刻给出的「这个 agent 能不能用」：用最近一次体检的结果（多旧都算），
 * 结果超过 5 分钟就顺手在后台再查一次。还没查过返回 null（当作能用，不挡人）。
 * 新对话里只列出能用的 agent，没装、没登录的不出现。
 */
export function agentAvailability(id: AgentHealth["id"]): { available: boolean; reason?: string } | null {
  if (!cache && (id === "claude" || id === "workbuddy" || id === "pi") && !packageVersion(id)) {
    return { available: false, reason: "未安装 SDK" };
  }
  if (!cache || Date.now() - cache.at > 5 * 60_000) void agentHealth().catch(() => {});
  const h = cache?.value.find((a) => a.id === id);
  if (!h) return null;
  if (!h.installed) return { available: false, reason: "未安装" };
  if (h.loggedIn === false) return { available: false, reason: "未登录" };
  return { available: true };
}

/** 装了 / 登录了什么之后，下次体检不用缓存 */
export function invalidateHealth(): void {
  cache = null;
  agyLoginCache = null;
  invalidateAgyCatalog(false);
}
let inflight: Promise<AgentHealth[]> | null = null;

/** 几个 agent 一起查，结果缓存一分钟；refresh 跳过缓存（点了「重新检查」） */
export function agentHealth(refresh = false): Promise<AgentHealth[]> {
  if (!refresh && cache && Date.now() - cache.at < 60_000) return Promise.resolve(cache.value);
  function managed(id: PackageEngine, label: string, check: () => Promise<AgentHealth>) {
    const enabled = config().agents[id].enabled;
    const version = packageVersion(id);
    if (enabled && version) return check();
    return Promise.resolve<AgentHealth>({ id, label, enabled, installed: !!version, loggedIn: null,
      ...(version ? { version: "SDK " + version } : { problem: "请在引擎的运行环境中安装 SDK" }) });
  }
  const dsh = () =>
    config().agents.dsh.enabled ? dshHealth() : Promise.resolve<AgentHealth>({ id: "dsh", label: "dsh", enabled: false, installed: true, loggedIn: null });
  const omp = () =>
    config().agents.omp.enabled ? ompHealth() : Promise.resolve<AgentHealth>({ id: "omp", label: "OMP", enabled: false, installed: true, loggedIn: null });
  inflight ??= Promise.all([managed("claude", "Claude Code", claudeHealth), codexHealth(), managed("workbuddy", "WorkBuddy", workbuddyHealth), managed("pi", "Pi", piHealth), dsh(), omp(), agyHealth(refresh), traeHealth()])
    .then((value) => {
      cache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
