// Oh My Pi（omp，can1357/oh-my-pi）：独立 ACP 引擎的进程启动、目录解析、模型目录与临时探测。
//
// omp 是独立安装的 CLI（curl -fsSL https://omp.sh/install | sh 或 bun/npm 全局安装），
// 与 agent-loft 内置的 pi（@earendil-works/pi-coding-agent）完全隔离，互不共享配置、凭据与会话：
//   默认目录：~/.omp/agent（或配置里的 agents.omp.home / 环境变量 PI_CODING_AGENT_DIR）
//   模型配置：models.yml / config.yml / auth.db
//   会话记录：sessions/<目录编码>/<时间戳>_<uuid>.jsonl
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { agentEnvironment } from "../../core/agent-env.js";
import { config } from "../../core/config.js";
import type { ModelInfo } from "../../core/types.js";
import { dataDir } from "../../home.js";
import { AcpConnection, flatOptions, initialize, type AcpSpawn, type ConfigOption } from "../acp/connection.js";
import { withAcpConnection } from "../acp/protocol.js";
import { cachedProbe } from "../claude/probe.js";

/** 临时 --config 覆盖文件与 --append-system-prompt 文件目录（进程退出即删，启动时顺手清理残留） */
const OVERLAY_DIR = path.join(dataDir, "omp");

const BUILTIN_PI_DIR = path.resolve(dataDir, "pi");

export function ompPath(): string {
  const configured = config().agents.omp.path || "omp";
  if (/[\\/]/.test(configured) && !path.isAbsolute(configured)) {
    throw new Error(`omp 可执行文件路径不安全：${configured}（请使用命令名或绝对路径）`);
  }
  return configured;
}

export function ompHome(): string {
  const c = config().agents.omp;
  const resolved = path.resolve(c.home || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omp", "agent"));
  if (resolved === BUILTIN_PI_DIR) {
    throw new Error("OMP 配置目录不能与内置 pi 数据目录（data/pi）重合");
  }
  return resolved;
}

export function sessionsRoot(): string {
  return path.join(ompHome(), "sessions");
}

/**
 * 构造 OMP 子进程环境变量：
 * 1. 过滤技能等外部 extra 传入的 PI_* / OMP_* 控制变量，防止劫持配置目录或行为；
 * 2. 强制写入由服务端解析的 PI_CODING_AGENT_DIR，并剔除 OMP_PROFILE，保证与 Loft 历史读取目录一致且与内置 pi 隔离。
 */
export function ompEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const safeExtra: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (/^(PI_|OMP_)/.test(k)) continue;
    safeExtra[k] = v;
  }
  const env: NodeJS.ProcessEnv = {
    ...agentEnvironment(process.env),
    ...safeExtra,
    PI_CODING_AGENT_DIR: ompHome(),
  };
  delete env.OMP_PROFILE;
  return env;
}

export type LaunchSpec = {
  cwd: string;
  /** 完全允许模式：向 omp 传递 --auto-approve，工具调用不弹审批 */
  autoApprove?: boolean;
  /** 后台纯问答（如记忆整理）：禁用所有工具 */
  noTools?: boolean;
  /** 成员不加载机器上的技能 */
  noMachineSkills?: boolean;
  /** 不继承机器/项目自带的 .mcp.json（成员或显式取消继承时关闭） */
  disableProjectMcp?: boolean;
  /** 追加在 omp 系统提示后面的内容（通过 0600 临时文件传递，避免私密记忆暴露在进程参数中） */
  append?: string;
  /** 额外可读目录（如上传附件目录） */
  addDirs?: string[];
  /** 临时会话目录（用于 probe / complete，不污染用户正式 sessions） */
  sessionDir?: string;
  env?: Record<string, string>;
};

/** 生成 omp --mode acp 启动参数；隔离覆盖文件写入失败时直接报错拒绝启动（fail-closed）。 */
export function launchSpec(spec: LaunchSpec): { spawn: AcpSpawn; cleanup: () => void } {
  const c = config().agents.omp;
  const command = ompPath();
  const env = ompEnv(spec.env);
  const args = ["--mode", "acp"];
  if (spec.autoApprove) args.push("--auto-approve");
  if (spec.noTools) args.push("--no-tools");
  if (spec.noMachineSkills) args.push("--no-skills");
  if (spec.sessionDir) args.push("--session-dir", spec.sessionDir);
  for (const dir of spec.addDirs ?? []) {
    if (dir) args.push("--add-dir", dir);
  }
  if (c.config) args.push("--config", c.config);

  const tempFiles: string[] = [];
  const cleanup = () => {
    for (const file of tempFiles) fs.rmSync(file, { force: true });
  };

  try {
    fs.mkdirSync(OVERLAY_DIR, { recursive: true, mode: 0o700 });
    const tag = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;

    // 为每次 ACP 会话关闭共享 MCP 守护进程，避免多用户/多会话的 Loft MCP 参数互相串用。
    const overlay: Record<string, unknown> = {
      mcp: {
        shared: false,
        ...(spec.disableProjectMcp ? { enableProjectConfig: false } : {}),
      },
    };
    const overlayFile = path.join(OVERLAY_DIR, `overlay-${tag}.yml`);
    // YAML 是 JSON 的超集，直接写 JSON 避免手工转义
    fs.writeFileSync(overlayFile, JSON.stringify(overlay, null, 2), { mode: 0o600 });
    tempFiles.push(overlayFile);
    args.push("--config", overlayFile);

    // 系统提示（含个人记忆/备忘录背景）通过 0600 临时文件传入，不在 ps 命令行暴露
    if (spec.append) {
      const promptFile = path.join(OVERLAY_DIR, `prompt-${tag}.txt`);
      fs.writeFileSync(promptFile, spec.append, { mode: 0o600 });
      tempFiles.push(promptFile);
      args.push("--append-system-prompt", promptFile);
    }
  } catch (err) {
    cleanup();
    throw new Error(`无法创建 Oh My Pi 隔离配置文件：${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    spawn: { command, args, cwd: spec.cwd, env },
    cleanup,
  };
}

/** 清理上次异常退出遗留的临时覆盖文件与系统提示文件。 */
export function sweepOverlays(): void {
  try {
    for (const name of fs.readdirSync(OVERLAY_DIR)) {
      if (name.startsWith("overlay-") || name.startsWith("prompt-")) {
        fs.rmSync(path.join(OVERLAY_DIR, name), { force: true });
      }
    }
  } catch {
    // 目录尚未创建
  }
}

/** 给容易阻塞的 ACP 关闭/取消 RPC 加短超时，防止远端卡死导致进程无法回收。 */
export function withShortTimeout<T>(promise: Promise<T>, ms = 1500): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/** 建立一条严格隔离的短命连接执行简单 ACP 查询（list / load / fork 等）。 */
export function withConnection<T>(cwd: string | undefined, fn: (conn: AcpConnection) => Promise<T>): Promise<T> {
  const { spawn, cleanup } = launchSpec({
    cwd: cwd ?? os.tmpdir(),
    noTools: true,
    noMachineSkills: true,
    disableProjectMcp: true,
  });
  const conn = new AcpConnection(spawn);
  return withAcpConnection(conn, fn).finally(cleanup);
}

/** 拉一个临时进程与临时会话目录，带硬超时强制回收进程并删除临时目录。 */
export async function withProbe<T>(
  fn: (conn: AcpConnection, sessionId: string, options: ConfigOption[]) => Promise<T>,
  launch: Partial<LaunchSpec> = {},
  timeoutMs = 120_000,
): Promise<T> {
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-loft-omp-probe-"));
  const probeCwd = launch.cwd ?? probeRoot;
  fs.mkdirSync(probeCwd, { recursive: true });
  let conn: AcpConnection | undefined;
  let cleanup = () => {};
  let sessionId: string | undefined;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;

  try {
    const spec = launchSpec({
      noMachineSkills: true,
      disableProjectMcp: true,
      ...launch,
      cwd: probeCwd,
      sessionDir: probeRoot,
    });
    cleanup = spec.cleanup;
    conn = new AcpConnection(spec.spawn);
    const activeConn = conn;

    const work = (async () => {
      await initialize(activeConn);
      const res = await activeConn.request<{ sessionId?: string; configOptions?: ConfigOption[] }>("session/new", {
        cwd: probeCwd,
        mcpServers: [],
      });
      if (!res.sessionId) throw new Error("Oh My Pi 未返回会话 ID");
      sessionId = res.sessionId;
      return await fn(activeConn, sessionId, res.configOptions ?? []);
    })();
    // 超时分支先 reject 时防止滞后 rejection 变成 unhandledRejection
    work.catch(() => {});

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (sessionId && activeConn.alive) activeConn.notify("session/cancel", { sessionId });
        void activeConn.shutdown(200).catch(() => {});
        reject(new Error("Oh My Pi 后台调用超时"));
      }, timeoutMs);
      timer.unref?.();
    });

    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    if (conn) {
      if (sessionId && conn.alive && !timedOut) {
        await withShortTimeout(conn.request("session/close", { sessionId }), 1500);
      }
      await conn.shutdown(timedOut ? 200 : 1000).catch(() => {});
    }
    cleanup();
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }
}

// ---------- 模型目录 ----------

type OmpModelsJson = {
  models?: {
    provider?: string;
    kind?: string;
    id?: string;
    selector?: string;
    name?: string;
    reasoning?: boolean;
    thinking?: string[] | null;
  }[];
};

function runOmpJson(args: string[], timeoutMs = 15_000): Promise<string> {
  const extra = config().agents.omp.config ? ["--config", config().agents.omp.config] : [];
  return new Promise((resolve, reject) => {
    execFile(ompPath(), [...args, ...extra], { env: ompEnv(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message).trim();
        reject(new Error(detail || `执行 ${ompPath()} 失败`));
        return;
      }
      resolve(stdout);
    });
  });
}

function readConfiguredDefaultModel(): string | undefined {
  for (const name of ["config.yml", "config.yaml"]) {
    const file = path.join(ompHome(), name);
    try {
      const text = fs.readFileSync(file, "utf8");
      const block = /modelRoles:\s*\n((?:[ \t]+.*\n?)*)/.exec(text)?.[1];
      const match = block ? /^[ \t]+default:\s*["']?([^\s"'#]+)/m.exec(block) : null;
      if (match?.[1]) return match[1];
    } catch {
      // 文件不存在
    }
  }
  return undefined;
}

/** 解析 `omp models --json` 输出为 Loft 的 ModelInfo 列表。 */
export function parseModelsJson(stdout: string, defaultModel?: string): ModelInfo[] {
  let parsed: OmpModelsJson;
  try {
    const raw = JSON.parse(stdout) as unknown;
    if (!raw || typeof raw !== "object") return [];
    parsed = raw as OmpModelsJson;
  } catch {
    return [];
  }
  const items = Array.isArray(parsed.models) ? parsed.models : [];
  const out: ModelInfo[] = [];
  for (const m of items) {
    if (!m || typeof m !== "object") continue;
    if (m.kind && m.kind !== "chat") continue;
    const id = m.selector || (m.provider && m.id ? `${m.provider}/${m.id}` : m.id);
    if (!id) continue;
    const thinking = Array.isArray(m.thinking) ? m.thinking.filter((t): t is string => typeof t === "string" && !!t) : [];
    const efforts = thinking.length ? [...new Set(["off", "auto", ...thinking])] : [];
    const isDefault = defaultModel ? id === defaultModel || m.id === defaultModel : false;
    out.push({
      id,
      label: m.name || m.id || id,
      ...(m.provider ? { description: m.provider } : {}),
      efforts,
      ...(isDefault ? { isDefault: true } : {}),
    });
  }
  if (out.length && !out.some((m) => m.isDefault)) out[0]!.isDefault = true;
  return out;
}

/** 从 ACP configOptions 提取模型列表（作为 session 内的回退或实时补充）。 */
export function modelsOf(options: ConfigOption[]): ModelInfo[] {
  const model = options.find((o) => o.id === "model");
  const thinking = options.find((o) => o.id === "thinking");
  const currentEfforts = flatOptions(thinking).map((o) => o.value);
  return flatOptions(model).map((o) => {
    const isCurrent = o.value === model?.currentValue;
    return {
      id: o.value,
      label: o.name || o.value,
      ...(o.description ? { description: o.description } : {}),
      ...(isCurrent && currentEfforts.length ? { efforts: currentEfforts } : {}),
      ...(isCurrent && thinking?.currentValue ? { defaultEffort: thinking.currentValue } : {}),
      ...(isCurrent ? { isDefault: true } : {}),
    };
  });
}

/** 从 ACP configOptions 提取当前运行时模型与思考程度。 */
export function runtimeOf(options: ConfigOption[]): { model?: string; effort?: string } {
  const model = options.find((o) => o.id === "model")?.currentValue;
  const effort = options.find((o) => o.id === "thinking")?.currentValue;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

async function probeModels(): Promise<ModelInfo[]> {
  try {
    const stdout = await runOmpJson(["models", "--json"]);
    const models = parseModelsJson(stdout, readConfiguredDefaultModel());
    if (models.length) return models;
  } catch {
    // 回退到 ACP probe
  }
  return withProbe(async (_conn, _sid, opts) => modelsOf(opts), { noTools: true }, 30_000);
}

let catalogCache: { key: string; read: () => Promise<ModelInfo[]> } | undefined;

/** 读取 OMP 可用模型目录（带 5 分钟缓存，配置路径/目录变更自动失效）。 */
export function catalog(): Promise<ModelInfo[]> {
  const c = config().agents.omp;
  const key = JSON.stringify([c.path, c.home, c.config]);
  if (catalogCache?.key !== key) {
    catalogCache = { key, read: cachedProbe(300_000, "Oh My Pi 模型", probeModels) };
  }
  return catalogCache.read();
}

export function resetCatalogCache(): void {
  catalogCache = undefined;
}
