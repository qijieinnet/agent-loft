// 配置：一个 JSON 文件，由 Web 设置页读写，也可以手改。
//
// 和旧桥接器的 .env 不同，这里的配置在运行中会变（Web 上改完立即生效），
// 所以对外是「读当前值 + 订阅变化」，而不是一个启动时冻结的常量。
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { configPath, ensureDirs, readJson, writeJsonAtomic } from "../home.js";
import { cleanCustomCommands, type CommandPrefs } from "./command-catalog.js";
import { connectionOptions, normalizeOrigin, validServerId, type ServerEndpoint } from "./servers.js";
import { expandHomePath } from "./paths.js";
import { defaultBackupConfig, normalizeBackupConfig, type BackupConfig } from "./backup-config.js";


export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type DeviceToolConfig = {
  /** 是否开启该设备控制能力（默认 false，需管理员按需安装并开启） */
  enabled: boolean;
  /** 可选自定义可执行文件路径（支持 ~/）；留空则优先使用 Agent Loft 托管安装目录，再回退系统 PATH */
  path: string;
  /** 调用工具前是否弹授权卡确认（默认 true） */
  ask: boolean;
};

export type DeviceControlConfig = {
  /** 浏览器控制（vercel-labs/agent-browser） */
  browser: DeviceToolConfig;
  /** 电脑桌面控制（trycua/cua cua-driver） */
  desktop: DeviceToolConfig;
};

export type FeishuBotConfig = {
  /** 内部 id，会话键里会用到，创建后不要改 */
  id: string;
  name: string;
  enabled: boolean;
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
  /** owner 白名单（open_id）。配对批准的人另存在 data/pairing-<id>.json */
  allowFrom: string[];
  /** 这个机器人能用哪些 agent。只有一个就是「一个机器人一个 agent」 */
  agents: string[];
  /** 新会话默认用哪个 agent，必须在 agents 里 */
  defaultAgent: string;
  /** 明确选择可用专家（内置 id 或共享专家 id）；未设置时兼容旧的按引擎配置 */
  experts?: string[];
  /** 新聊天默认使用的专家，必须在 experts 中 */
  defaultExpert?: string;
  /** 1:1 专属模式：可选固定映射到一个 Bot id，绑定私聊发消息直接进入该 Bot 对话 */
  boundBotId?: string;
};

export type AppConfig = {
  /** 所有会话的默认工作目录；/cd 只能在它之内 */
  workspaceRoot: string;
  approvalTimeoutMs: number;
  sessionTtlMs: number;
  agents: {
    claude: {
      enabled: boolean;
      defaultModel: string;
      defaultEffort: string;
      /** 输入框模型列表里显示哪些（模型 id），空 = 全部显示 */
      models: string[];
    };
    codex: {
      enabled: boolean;
      /** codex 可执行文件，systemd 下 PATH 很短，最好写绝对路径 */
      path: string;
      /** 留空用 ~/.codex */
      home: string;
      sandbox: SandboxMode;
      defaultModel: string;
      defaultEffort: string;
      /** 同 claude.models */
      models: string[];
      /** app-server 不会给线程起名（那是 Codex App / TUI 自己做的），开了就由这边在第一轮后生成 */
      autoTitle: boolean;
      /** 生成会话名称用的模型，空 = Codex 默认模型 */
      titleModel: string;
    };
    /** 腾讯 WorkBuddy（CodeBuddy Code）：SDK 自带 CLI，登录在 设置 → Agent 里用浏览器完成 */
    workbuddy: {
      enabled: boolean;
      /**
       * 账号所在站点：workbuddy 用本机 WorkBuddy 桌面版的 CLI（www.workbuddy.cn）；
       * internal / external / ioa 用 SDK 自带的 CLI 连 CodeBuddy 国内版、国际版、腾讯内网
       */
      environment: "workbuddy" | "internal" | "external" | "ioa";
      /** WorkBuddy 桌面版里 CLI 的路径，空 = 在常见位置自动找 */
      cliPath: string;
      defaultModel: string;
      /** WorkBuddy 没有思考程度，留着和别的 agent 同形 */
      defaultEffort: string;
      models: string[];
    };
    /**
     * pi（earendil-works/pi）：官方 TypeScript SDK 进程内运行。不是账号制，按模型服务商配 API Key，
     * 凭据和会话记录都在 data/pi/ 下（见 agents/pi/sdk.ts）
     */
    pi: {
      enabled: boolean;
      /** 「服务商/模型」，空 = 能用的里面挑一个 */
      defaultModel: string;
      /** 思考程度（off / minimal / low / medium / high / xhigh），空 = pi 默认 */
      defaultEffort: string;
      models: string[];
      /** SDK 不自动起名，由 agent-loft 在第一轮后后台生成一次 */
      autoTitle: boolean;
      /** 空 = 跟随会话模型 */
      titleModel: string;
    };
    /** 复用运行服务的系统账号的 TRAE 企业版登录。 */
    trae: { enabled: boolean; path: string; owner: string; defaultModel: string; defaultEffort: string; models: string[] };
    /** 首次启用绑定到当前 Loft 用户，只由官方 CLI 管理 Google 登录。 */
    agy: { enabled: boolean; path: string; owner: string; defaultModel: string; defaultEffort: string; models: string[] };
    /**
     * dsh（DeepSeek Harness，npm i -g @deepseek-ai/dsh）：每个会话一个 `dsh --profile acp` 进程。
     * 凭据、会话记录都在 dsh 自己的 DSH_HOME（默认 ~/.dsh）里，见 agents/dsh/sdk.ts
     */
    dsh: {
      enabled: boolean;
      /** dsh 可执行文件，以系统服务运行时 PATH 很短，建议写绝对路径 */
      path: string;
      /** DSH_HOME，空 = ~/.dsh */
      home: string;
      /** 每个进程都加上的 --patch 文件（比如接别家模型的 llm-pi-ai 配置），空 = 不加 */
      patch: string;
      /** 「服务商/模型」，如 deepseek-official/deepseek-v4-pro；空 = dsh 默认 */
      defaultModel: string;
      /** 思考程度（off / low / high / max），空 = dsh 默认 */
      defaultEffort: string;
      models: string[];
    };
    /**
     * Oh My Pi（omp，can1357/oh-my-pi）：独立安装的 CLI，通过标准 ACP 协议接入（`omp --mode acp`）。
     * 与内置 pi 引擎完全独立，使用自己的 ~/.omp/agent（或 PI_CODING_AGENT_DIR）配置、凭据与会话记录。
     */
    omp: {
      enabled: boolean;
      /** omp 可执行文件，默认 "omp"（以系统服务运行时建议填绝对路径，如 ~/.local/bin/omp） */
      path: string;
      /** PI_CODING_AGENT_DIR，空 = ~/.omp/agent */
      home: string;
      /** 额外的 config.yml 覆盖文件路径，空 = 不加 */
      config: string;
      /** 「服务商/模型」，空 = omp 默认 */
      defaultModel: string;
      /** 思考程度（off / auto / minimal / low / medium / high / xhigh / max），空 = omp 默认 */
      defaultEffort: string;
      models: string[];
    };
  };
  web: {
    enabled: boolean;
    host: string;
    port: number;
    /** scrypt 哈希，空 = 还没设密码（首次访问需要终端里打印的设置码） */
    passwordHash: string;
    /**
     * 可信反向代理的 IP。只有从这些地址来的连接，才采信 X-Forwarded-* 头 ——
     * 否则直连的人随手伪造一个 X-Forwarded-For 就能绕过登录限流。
     * 反代（比如 Lucky）不在本机时，把它的 IP 加进来。
     */
    trustedProxies: string[];
    /** 侧栏额度空闲时多久自动刷新一次（分钟），0 = 不自动刷新 */
    quotaRefreshMin: number;
    /** 查不查 agent 的账号额度。关了侧栏、/status、桌面端都不再去问 agent */
    quotaEnabled: boolean;
  };
  /** 输入「/」时命令列表的顺序和隐藏项，按 agent 分开（设置 → 命令） */
  commands: { claude: CommandPrefs; codex: CommandPrefs; workbuddy: CommandPrefs; pi: CommandPrefs; dsh: CommandPrefs; omp: CommandPrefs; trae: CommandPrefs; agy: CommandPrefs };
  /** 远程控制：网页终端和远程桌面。管理员能用；成员要在 设置 → 用户 里单独开（users.json 的 remote） */
  remote: {
    terminal: boolean;
    desktop: boolean;
    /** 没有页面连着多久后结束 shell、停掉共享桌面用的 x11vnc（分钟） */
    keepAliveMin: number;
    /**
     * 桌面从哪来。auto：Linux 上用 x11vnc 共享这台机器当前的图形桌面（按需起、只听本机）；
     * vnc：连一个已有的 VNC 服务，比如 macOS 的屏幕共享（127.0.0.1:5900）
     */
    desktopSource: "auto" | "vnc";
    /** auto 时用哪个 X 显示，留空自动找（如 :0、:1） */
    display: string;
    vncHost: string;
    vncPort: number;
    /** 填了就用 Mac 的用户名 + 登录密码（vncPassword）走苹果认证，由服务端登录；空着就是普通的 VNC 密码 */
    vncUsername: string;
    vncPassword: string;
  };
  /** 智能体设备控制（默认不安装、不开启）：浏览器控制（agent-browser）与桌面控制（cua-driver） */
  deviceControl: DeviceControlConfig;
  feishu: {
    /** 长连接掉线多久就重建，0 关闭 */
    watchdogMs: number;
    bots: FeishuBotConfig[];
  };
  /** 多服务器：网页左上角切换到别的 agent-loft（见 core/servers.ts） */
  servers: {
    /** 切换列表里这台叫什么（空着用主机名）、用什么图标（emoji） */
    selfName: string;
    selfIcon: string;
    /** 左上角能切到的其他服务器，按这个顺序。url 是 origin */
    list: { id: string; name: string; icon: string; url: string; serverId?: string; endpoints?: ServerEndpoint[] }[];
    /** 允许把这台的页面嵌进去的地址（origin）：别的 agent-loft 要切到这台，得先在这里 */
    embedders: string[];
  };
  /** 全量自动备份与 WebDAV / S3 远端同步配置 */
  backup: BackupConfig;
};

export function accountBoundEngine(id: string | undefined): id is "agy" | "trae" {
  return id === "agy" || id === "trae";
}

export const AGENT_IDS = ["claude", "codex", "workbuddy", "pi", "dsh", "omp", "agy", "trae"] as const;

export function defaultConfig(): AppConfig {
  return {
    workspaceRoot: process.env.HOME ? path.join(process.env.HOME, "project") : process.platform === "win32" ? path.join(os.homedir(), "project") : process.cwd(),
    approvalTimeoutMs: 30 * 60 * 1000,
    sessionTtlMs: 12 * 60 * 60 * 1000,
    agents: {
      claude: { enabled: true, defaultModel: "", defaultEffort: "", models: [] },
      codex: {
        enabled: true,
        path: "codex",
        home: "",
        sandbox: "workspace-write",
        defaultModel: "",
        defaultEffort: "",
        models: [],
        autoTitle: false,
        titleModel: "",
      },
      // 默认不开：要先在设置里登录
      workbuddy: { enabled: false, environment: "workbuddy", cliPath: "", defaultModel: "", defaultEffort: "", models: [] },
      // 默认不开：要先填一家服务商的 API Key
      pi: { enabled: false, defaultModel: "", defaultEffort: "", models: [], autoTitle: true, titleModel: "" },
      trae: { enabled: false, path: "traecli", owner: "", defaultModel: "", defaultEffort: "", models: [] },
      agy: { enabled: false, path: "agy", owner: "", defaultModel: "", defaultEffort: "", models: [] },
      // 默认不开：要先装 dsh、配 DeepSeek API Key
      dsh: { enabled: false, path: "dsh", home: "", patch: "", defaultModel: "", defaultEffort: "", models: [] },
      // 默认不开：要先装 omp 并配置模型服务商（omp login 或 ~/.omp/agent/models.yml）
      omp: { enabled: false, path: "omp", home: "", config: "", defaultModel: "", defaultEffort: "", models: [] },
    },
    web: { enabled: true, host: "0.0.0.0", port: 8800, passwordHash: "", trustedProxies: ["127.0.0.1", "::1"], quotaRefreshMin: 10, quotaEnabled: true },
    commands: { claude: { order: [], hidden: [], custom: [] }, codex: { order: [], hidden: [], custom: [] }, workbuddy: { order: [], hidden: [], custom: [] }, pi: { order: [], hidden: [], custom: [] }, trae: { order: [], hidden: [], custom: [] }, agy: { order: [], hidden: [], custom: [] }, dsh: { order: [], hidden: [], custom: [] }, omp: { order: [], hidden: [], custom: [] } },
    remote: {
      terminal: true,
      desktop: true,
      keepAliveMin: 30,
      desktopSource: process.platform === "darwin" ? "vnc" : "auto",
      display: "",
      vncHost: "127.0.0.1",
      vncPort: 5900,
      vncUsername: "",
      vncPassword: "",
    },
    deviceControl: {
      browser: { enabled: false, path: "", ask: true },
      desktop: { enabled: false, path: "", ask: true },
    },
    feishu: { watchdogMs: 10 * 60 * 1000, bots: [] },
    servers: { selfName: "", selfIcon: "", list: [], embedders: [] },
    backup: defaultBackupConfig(),
  };
}

/** 递归补齐缺省字段：老配置文件缺新字段时不至于整个崩掉。 */
function mergeDefaults<T>(base: T, value: unknown): T {
  if (Array.isArray(base)) return (Array.isArray(value) ? value : base) as T;
  if (typeof base !== "object" || base === null) {
    return (value === undefined || value === null || typeof value !== typeof base ? base : value) as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  for (const key of Object.keys(out)) out[key] = mergeDefaults(out[key], v[key]);
  return out as T;
}

function normalizeBot(raw: Partial<FeishuBotConfig>): FeishuBotConfig {
  const agents = (raw.agents ?? []).filter((a) => (AGENT_IDS as readonly string[]).includes(a));
  const list = agents.length > 0 ? agents : ["claude"];
  const experts = Array.isArray(raw.experts) ? [...new Set(raw.experts.filter((id) => typeof id === "string" && (AGENT_IDS.includes(id as typeof AGENT_IDS[number]) || /^e_[a-f0-9]+$/.test(id))))] : undefined;
  const boundBotId = typeof raw.boundBotId === "string" && /^bot_[a-f0-9]+$/.test(raw.boundBotId.trim()) ? raw.boundBotId.trim() : undefined;
  return {
    id: raw.id?.trim() || `bot_${crypto.randomBytes(3).toString("hex")}`,
    name: raw.name?.trim() || "飞书机器人",
    enabled: raw.enabled !== false,
    appId: raw.appId?.trim() ?? "",
    appSecret: raw.appSecret?.trim() ?? "",
    domain: raw.domain === "lark" ? "lark" : "feishu",
    allowFrom: (raw.allowFrom ?? [])
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.startsWith("ou_")),
    agents: list,
    defaultAgent: raw.defaultAgent && list.includes(raw.defaultAgent) ? raw.defaultAgent : list[0]!,
    ...(experts ? { experts, defaultExpert: raw.defaultExpert && experts.includes(raw.defaultExpert) ? raw.defaultExpert : experts[0] ?? "" } : {}),
    ...(boundBotId ? { boundBotId } : {}),
  };
}

/** 多服务器的地址可能是手改的：规范成 origin，坏的、重复的丢掉 */
function normalizeServers(cfg: AppConfig): void {
  const origin = (v: unknown) => {
    try {
      return normalizeOrigin(v);
    } catch {
      return null;
    }
  };
  const seen = new Set<string>();
  const ids = new Set<string>();
  cfg.servers.list = cfg.servers.list.flatMap((s) => {
    const url = origin(s?.url);
    if (!url || seen.has(url) || !validServerId(s.id) || ids.has(s.id)) return [];
    seen.add(url);
    ids.add(s.id);
    const entry = { id: s.id, name: String(s.name ?? ""), icon: String(s.icon ?? ""), url };
    try {
      return [{ ...entry, ...connectionOptions(s) }];
    } catch {
      return [entry];
    }
  });
  cfg.servers.embedders = [...new Set(cfg.servers.embedders.map(origin).filter((o): o is string => !!o))];
}

/** 自定义命令可能是手改进配置文件的：不合规的丢掉，别让一条坏数据把命令列表搞崩 */
function normalizeCommands(cfg: AppConfig): void {
  for (const id of AGENT_IDS) cfg.commands[id].custom = cleanCustomCommands(cfg.commands[id].custom);
}

/** 所有入口统一展开，启动、健康检查和技能扫描读取同一个路径。 */
function normalizeAgentPaths(cfg: AppConfig): void {
  cfg.agents.codex.path = expandHomePath(cfg.agents.codex.path) || "codex";
  cfg.agents.codex.home = expandHomePath(cfg.agents.codex.home);
  cfg.agents.workbuddy.cliPath = expandHomePath(cfg.agents.workbuddy.cliPath);
  cfg.agents.trae.path = expandHomePath(cfg.agents.trae.path) || "traecli";
  cfg.agents.agy.path = expandHomePath(cfg.agents.agy.path) || "agy";
  cfg.agents.dsh.path = expandHomePath(cfg.agents.dsh.path) || "dsh";
  cfg.agents.dsh.home = expandHomePath(cfg.agents.dsh.home);
  cfg.agents.dsh.patch = expandHomePath(cfg.agents.dsh.patch);
  cfg.agents.omp.path = expandHomePath(cfg.agents.omp.path) || "omp";
  cfg.agents.omp.home = expandHomePath(cfg.agents.omp.home);
  cfg.agents.omp.config = expandHomePath(cfg.agents.omp.config);
  cfg.deviceControl.browser.path = expandHomePath(cfg.deviceControl.browser.path);
  cfg.deviceControl.desktop.path = expandHomePath(cfg.deviceControl.desktop.path);
}

let current: AppConfig | null = null;
const listeners = new Set<(next: AppConfig, prev: AppConfig) => void>();

export function loadConfig(): AppConfig {
  if (current) return current;
  ensureDirs();
  const raw = readJson<unknown>(configPath, null);
  const merged = mergeDefaults(defaultConfig(), raw);
  normalizeAgentPaths(merged);
  merged.workspaceRoot = path.resolve(merged.workspaceRoot);
  merged.feishu.bots = merged.feishu.bots.map(normalizeBot);
  normalizeCommands(merged);
  normalizeServers(merged);
  merged.backup = normalizeBackupConfig(merged.backup);
  current = merged;
  if (!raw) {
    if (process.platform === "win32") fs.mkdirSync(merged.workspaceRoot, { recursive: true });
    writeJsonAtomic(configPath, merged);
  }
  watchExternalEdits();
  return current;
}

/**
 * 配置文件被别的进程改了（手改、或终端里跑了 agent-loft passwd）：重新读进来。
 * 自己保存触发的变更内容一致，比较后直接跳过。
 */
let watching = false;
function watchExternalEdits(): void {
  if (watching) return;
  watching = true;
  let timer: NodeJS.Timeout | null = null;
  try {
    fs.watch(path.dirname(configPath), { persistent: false }, (_event, file) => {
      if (file !== path.basename(configPath)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const raw = readJson<unknown>(configPath, null);
        if (!raw || !current) return;
        const next = mergeDefaults(defaultConfig(), raw);
        normalizeAgentPaths(next);
        next.workspaceRoot = path.resolve(next.workspaceRoot);
        next.feishu.bots = next.feishu.bots.map(normalizeBot);
        normalizeCommands(next);
        normalizeServers(next);
        next.backup = normalizeBackupConfig(next.backup);
        if (JSON.stringify(next) === JSON.stringify(current)) return;
        const prev = current;
        current = next;
        console.log("[配置] 检测到配置文件被修改，已重新加载");
        for (const listener of listeners) {
          try {
            listener(next, prev);
          } catch (err) {
            console.error("[配置] 变更回调出错:", err);
          }
        }
      }, 200);
    });
  } catch {
    // 监听不了就算了，重启后生效
  }
}

/** 当前配置。别缓存返回值里的子对象：保存后整个对象会被换掉。 */
export function config(): AppConfig {
  return current ?? loadConfig();
}

export function saveConfig(next: AppConfig): AppConfig {
  const prev = config();
  const normalized = mergeDefaults(defaultConfig(), next);
  normalizeAgentPaths(normalized);
  normalized.workspaceRoot = path.resolve(normalized.workspaceRoot);
  normalized.feishu.bots = normalized.feishu.bots.map(normalizeBot);
  normalizeServers(normalized);
  normalized.backup = normalizeBackupConfig(normalized.backup);
  writeJsonAtomic(configPath, normalized);
  current = normalized;
  for (const listener of listeners) {
    try {
      listener(normalized, prev);
    } catch (err) {
      console.error("[配置] 变更回调出错:", err);
    }
  }
  return normalized;
}

export function onConfigChange(listener: (next: AppConfig, prev: AppConfig) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 把用户给的目录限制在 workspaceRoot 之内，防止 /cd 跳到任意路径。
 *
 * 必须比较真实路径：工作区里一个指向外面的符号链接，字符串上在里面，实际在外面。
 * 目标还必须存在且是目录 —— 不存在的目录拉不起 agent。
 */
export function resolveWorkspacePath(input: string, base?: string): string | null {
  const root = config().workspaceRoot;
  const target = path.resolve(base ?? root, input);
  if (!inside(root, target)) return null;
  try {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(target);
    if (!inside(realRoot, realTarget) || !fs.statSync(realTarget).isDirectory()) return null;
    // 用工作区根目录的写法返回：根目录本身是符号链接时，存下来的路径仍然落在根目录之内
    return path.join(root, path.relative(realRoot, realTarget));
  } catch {
    return null;
  }
}

export type WorkspaceDirListing = {
  root: string;
  /** 绝对路径（工作区根目录的写法） */
  path: string;
  /** 相对工作区根目录，根目录本身是 "" */
  rel: string;
  dirs: { name: string; hidden: boolean }[];
  /** 子目录太多，只列了前一部分 */
  truncated: boolean;
};

const MAX_LISTED_DIRS = 500;

/**
 * 列出工作区内某个目录下的子目录，给 Web 的目录选择器用。只列目录不列文件；
 * 指向工作区外面（或已经失效）的符号链接不列 —— 列出来也 /cd 不进去。
 */
export function listWorkspaceDirs(input: string): WorkspaceDirListing | null {
  const root = config().workspaceRoot;
  const resolved = resolveWorkspacePath(input || ".");
  if (!resolved) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs: { name: string; hidden: boolean }[] = [];
  for (const entry of entries) {
    if (entry.name === ".agent-loft-worktrees" && resolved === root) continue;
    const ok = entry.isDirectory() || (entry.isSymbolicLink() && resolveWorkspacePath(path.join(resolved, entry.name)) !== null);
    if (ok) dirs.push({ name: entry.name, hidden: entry.name.startsWith(".") });
  }
  dirs.sort((a, b) => Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name));
  return {
    root,
    path: resolved,
    rel: path.relative(root, resolved),
    dirs: dirs.slice(0, MAX_LISTED_DIRS),
    truncated: dirs.length > MAX_LISTED_DIRS,
  };
}

export function isInsideWorkspace(dir: string): boolean {
  return resolveWorkspacePath(dir) === path.resolve(dir);
}
