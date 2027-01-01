// 全量备份与远端同步配置：校验、规范化、脱敏、白名单常量，以及每个远端目标的同步状态持久化。
import crypto from "node:crypto";
import path from "node:path";
import { dataDir, readJson, writeJsonAtomic } from "../home.js";
import { validMemoPath } from "./memo-sources.js";

export type BackupRemoteKind = "webdav" | "s3";
export type BackupPathStyle = "auto" | "path" | "virtual";

/** 实例核心配置白名单（备份打包与恢复校验严格共用同一份白名单）。 */
export const CORE_CONFIG_FILES = [
  "users.json",
  "experts.json",
  "expert-tools.json",
  "mcp.json",
  "mcp-values.json",
  "mcp-oauth.json",
  "tasks.json",
  "scheduled.json",
  "feishu-links.json",
  "feishu-attach.json",
  "weixin-accounts.json",
  "ui-prefs.json",
  "builtin-agents.json",
  "claude-allowlist.json",
  "pairing.json",
] as const;

export const CORE_CONFIG_DIRS = ["expert-avatars", "skills"] as const;

export type BackupRemoteTarget = {
  id: string;
  name: string;
  enabled: boolean;
  kind: BackupRemoteKind;
  endpoint: string;
  username: string;
  secret: string;
  bucket: string;
  region: string;
  prefix: string;
  pathStyle: BackupPathStyle;
  /** 上传成功后是否按同样的 7天/4周/12月 规则清理远端旧备份 */
  syncPrune: boolean;
};

export type BackupConfig = {
  /** 是否开启每日自动全量备份（默认开启） */
  enabled: boolean;
  /** 是否包含本地备忘录（data/memos + data/memo-sources） */
  includeMemos: boolean;
  /** 本地备忘录是否包含回收站（.agent-loft-trash） */
  includeMemoTrash: boolean;
  /** 是否包含实例核心配置（config.json、users/experts/skills/mcp/tasks 等） */
  includeConfig: boolean;
  /** 是否包含对话上传/资料库附件（data/uploads，体积可能较大，默认关闭） */
  includeUploads: boolean;
  /** 是否允许在未设置加密口令时将归档明文同步到远端（默认关闭，防凭据意外明文上云） */
  allowUnencryptedRemote: boolean;
  /** 可选静态加密口令（留空 = 不加密，生成 .tar.gz；填写 = AES-256-GCM 加密，生成 .tar.gz.enc） */
  encryptionPassword: string;
  /** 远端同步目标列表（支持同时配多个 WebDAV / S3） */
  targets: BackupRemoteTarget[];
};

export type PublicBackupRemoteTarget = Omit<BackupRemoteTarget, "secret"> & {
  hasSecret: boolean;
};

export type PublicBackupConfig = Omit<BackupConfig, "encryptionPassword" | "targets"> & {
  hasEncryptionPassword: boolean;
  targets: PublicBackupRemoteTarget[];
};

export type BackupTargetSyncState = {
  lastSyncAt?: number;
  lastFile?: string;
  lastSha256?: string;
  lastSize?: number;
  targetSignature?: string;
  remoteCount?: number;
  lastError?: string;
  lastErrorAt?: number;
};

export type BackupSyncStateStore = Record<string, BackupTargetSyncState>;

export function defaultBackupConfig(): BackupConfig {
  return {
    enabled: true,
    includeMemos: true,
    includeMemoTrash: true,
    includeConfig: true,
    includeUploads: false,
    allowUnencryptedRemote: false,
    encryptionPassword: "",
    targets: [],
  };
}

function normalizePathStyle(raw: unknown): BackupPathStyle {
  return raw === "path" || raw === "virtual" ? raw : "auto";
}

function cleanPrefix(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function normalizeEndpoint(kind: BackupRemoteKind, rawEndpoint: string, region: string): string {
  const trimmed = rawEndpoint.trim();
  const fallback = kind === "s3" ? `https://s3.${region || "us-east-1"}.amazonaws.com` : "";
  const url = new URL(trimmed || fallback);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("请输入有效的 HTTP(S) 服务地址，凭据请单独填写");
  }
  url.pathname = url.pathname.replace(/\/*$/, "/");
  return url.href;
}

/** 远端目标身份签名：改变地址、存储桶、区域、前缀或寻址方式后，不再误判为“已同步跳过”。 */
export function backupTargetSignature(target: BackupRemoteTarget): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        target.kind,
        target.endpoint,
        target.bucket,
        target.region,
        target.prefix,
        target.pathStyle,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
}

/** 校验并解析单个远端同步目标（供保存配置与测试连接复用）。 */
export function parseBackupTarget(
  input: Record<string, unknown>,
  existing?: BackupRemoteTarget,
): BackupRemoteTarget {
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : "");
  const kind = (input.kind ?? existing?.kind) as BackupRemoteKind;
  if (kind !== "webdav" && kind !== "s3") {
    throw new Error("远端目标类型只支持 WebDAV 或 S3");
  }
  const name = (str("name").trim() || existing?.name || (kind === "s3" ? "S3 同步" : "WebDAV 同步")).slice(0, 80);
  const enabled = typeof input.enabled === "boolean" ? input.enabled : (existing?.enabled ?? true);
  const syncPrune = typeof input.syncPrune === "boolean" ? input.syncPrune : (existing?.syncPrune ?? true);
  const rawId = str("id").trim();
  const id = existing?.id || (/^[a-z0-9_-]{4,48}$/i.test(rawId) ? rawId : `bak_${crypto.randomBytes(4).toString("hex")}`);

  const prefix = input.prefix === undefined && existing ? existing.prefix : cleanPrefix(input.prefix);
  if (prefix && !validMemoPath(prefix)) {
    throw new Error("目录前缀路径无效");
  }

  const username = input.username === undefined && existing ? existing.username : str("username").trim();
  const secretInput = typeof input.secret === "string" ? input.secret : "";

  if (kind === "s3") {
    const bucket = (input.bucket === undefined && existing ? existing.bucket : str("bucket")).trim();
    const region = ((input.region === undefined && existing ? existing.region : str("region")).trim()) || "us-east-1";
    const pathStyle = input.pathStyle === undefined && existing ? existing.pathStyle : normalizePathStyle(input.pathStyle);
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
      throw new Error("S3 存储桶名称格式无效");
    }
    if (!/^[a-z0-9-]+$/.test(region)) {
      throw new Error("S3 区域格式无效");
    }
    const rawEndpoint = input.endpoint === undefined && existing ? existing.endpoint : str("endpoint");
    const endpoint = normalizeEndpoint("s3", rawEndpoint, region);

    // 改变服务类型、端点、存储桶或账号时，禁止沿用旧密钥（防止凭据发送到其他服务）
    const identityUnchanged =
      !!existing &&
      existing.kind === "s3" &&
      existing.endpoint === endpoint &&
      existing.bucket === bucket &&
      existing.username === username;
    const secret = secretInput || (identityUnchanged ? existing.secret : "");

    if (!username || !secret) {
      throw new Error(
        existing && !identityUnchanged && !secretInput
          ? "修改了 S3 服务地址、存储桶或 Access Key 后，请重新填写 Secret Access Key"
          : "请填写 S3 Access Key ID 和 Secret Access Key",
      );
    }
    return {
      id,
      name,
      enabled,
      kind: "s3",
      endpoint,
      username,
      secret,
      bucket,
      region,
      prefix,
      pathStyle,
      syncPrune,
    };
  }

  const rawEndpoint = input.endpoint === undefined && existing ? existing.endpoint : str("endpoint");
  if (!rawEndpoint.trim()) {
    throw new Error("请填写 WebDAV 服务地址");
  }
  const endpoint = normalizeEndpoint("webdav", rawEndpoint, "");
  const identityUnchanged =
    !!existing &&
    existing.kind === "webdav" &&
    existing.endpoint === endpoint &&
    existing.username === username;
  if (existing && existing.secret && !identityUnchanged && !secretInput) {
    throw new Error("修改了 WebDAV 服务地址或用户名后，请重新填写密码");
  }
  const secret = secretInput || (identityUnchanged ? existing.secret : "");

  return {
    id,
    name,
    enabled,
    kind: "webdav",
    endpoint,
    username,
    secret,
    bucket: "",
    region: "",
    prefix,
    pathStyle: "auto",
    syncPrune,
  };
}

/** 宽容规范化配置（手改 config.json 时丢弃坏条目，不把整个服务搞崩）。 */
export function normalizeBackupConfig(raw: Partial<BackupConfig> | undefined): BackupConfig {
  const base = defaultBackupConfig();
  if (!raw || typeof raw !== "object") return base;
  const seen = new Set<string>();
  const targets: BackupRemoteTarget[] = [];
  if (Array.isArray(raw.targets)) {
    for (const item of raw.targets) {
      if (!item || typeof item !== "object") continue;
      try {
        const parsed = parseBackupTarget(item as Record<string, unknown>);
        if (seen.has(parsed.id)) continue;
        seen.add(parsed.id);
        targets.push(parsed);
      } catch {
        // 跳过配置损坏的远端目标
      }
    }
  }
  return {
    enabled: raw.enabled !== false,
    includeMemos: raw.includeMemos !== false,
    includeMemoTrash: raw.includeMemoTrash !== false,
    includeConfig: raw.includeConfig !== false,
    includeUploads: raw.includeUploads === true,
    allowUnencryptedRemote: raw.allowUnencryptedRemote === true,
    encryptionPassword: typeof raw.encryptionPassword === "string" ? raw.encryptionPassword : "",
    targets,
  };
}

export function publicBackupTarget(target: BackupRemoteTarget): PublicBackupRemoteTarget {
  return {
    id: target.id,
    name: target.name,
    enabled: target.enabled,
    kind: target.kind,
    endpoint: target.endpoint,
    username: target.username,
    hasSecret: Boolean(target.secret),
    bucket: target.bucket,
    region: target.region,
    prefix: target.prefix,
    pathStyle: target.pathStyle,
    syncPrune: target.syncPrune,
  };
}

export function publicBackupConfig(cfg: BackupConfig): PublicBackupConfig {
  return {
    enabled: cfg.enabled,
    includeMemos: cfg.includeMemos,
    includeMemoTrash: cfg.includeMemoTrash,
    includeConfig: cfg.includeConfig,
    includeUploads: cfg.includeUploads,
    allowUnencryptedRemote: cfg.allowUnencryptedRemote,
    hasEncryptionPassword: Boolean(cfg.encryptionPassword),
    targets: cfg.targets.map(publicBackupTarget),
  };
}

export function mergeBackupConfigPatch(
  current: BackupConfig,
  patch: Record<string, unknown>,
): BackupConfig {
  const next: BackupConfig = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    includeMemos: typeof patch.includeMemos === "boolean" ? patch.includeMemos : current.includeMemos,
    includeMemoTrash: typeof patch.includeMemoTrash === "boolean" ? patch.includeMemoTrash : current.includeMemoTrash,
    includeConfig: typeof patch.includeConfig === "boolean" ? patch.includeConfig : current.includeConfig,
    includeUploads: typeof patch.includeUploads === "boolean" ? patch.includeUploads : current.includeUploads,
    allowUnencryptedRemote:
      typeof patch.allowUnencryptedRemote === "boolean"
        ? patch.allowUnencryptedRemote
        : current.allowUnencryptedRemote,
    encryptionPassword: current.encryptionPassword,
    targets: current.targets,
  };

  if (patch.clearEncryptionPassword === true) {
    next.encryptionPassword = "";
  } else if (typeof patch.encryptionPassword === "string" && patch.encryptionPassword.length > 0) {
    if (patch.encryptionPassword.length < 6) {
      throw new Error("备份加密口令至少需要 6 个字符");
    }
    if (patch.encryptionPassword.length > 256) {
      throw new Error("备份加密口令过长");
    }
    next.encryptionPassword = patch.encryptionPassword;
  }

  if (patch.targets !== undefined) {
    if (!Array.isArray(patch.targets)) throw new Error("远端目标列表格式无效");
    if (patch.targets.length > 16) throw new Error("最多配置 16 个远端同步目标");
    const byId = new Map(current.targets.map((t) => [t.id, t]));
    const seen = new Set<string>();
    const parsedTargets: BackupRemoteTarget[] = [];
    for (const raw of patch.targets) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("远端目标配置格式无效");
      }
      const rec = raw as Record<string, unknown>;
      const existing = typeof rec.id === "string" ? byId.get(rec.id) : undefined;
      const parsed = parseBackupTarget(rec, existing);
      if (seen.has(parsed.id)) throw new Error(`远端目标 ID 重复: ${parsed.id}`);
      seen.add(parsed.id);
      parsedTargets.push(parsed);
    }
    next.targets = parsedTargets;
  }

  return next;
}

// ---------- 远端同步状态持久化 ----------

function syncStatePath(): string {
  return path.join(dataDir, "backup-sync-state.json");
}

export function readBackupSyncState(): BackupSyncStateStore {
  return readJson<BackupSyncStateStore>(syncStatePath(), {});
}

export function updateBackupTargetSyncState(
  targetId: string,
  patch: Partial<BackupTargetSyncState>,
): BackupSyncStateStore {
  const state = readBackupSyncState();
  state[targetId] = { ...(state[targetId] ?? {}), ...patch };
  writeJsonAtomic(syncStatePath(), state);
  return state;
}

export function pruneBackupSyncState(validTargetIds: Set<string>): void {
  const state = readBackupSyncState();
  let changed = false;
  for (const id of Object.keys(state)) {
    if (!validTargetIds.has(id)) {
      delete state[id];
      changed = true;
    }
  }
  if (changed) writeJsonAtomic(syncStatePath(), state);
}
