// 实例全量自动备份：SQLite 数据库 + 本地备忘录（data/memos + data/memo-sources）+ 实例核心配置 + 可选附件。
//
// 每天一份，放在 <家目录>/backups/db/（AGENT_LOFT_BACKUP_DIR 可以改到别的盘，比如外接硬盘或别的共享目录）。
// 在 worker 线程里完成：目录扫描 → VACUUM INTO 数据库快照 → PRAGMA quick_check 校验 → 流式打包 .tar.gz（可选 AES-256-GCM 加密为 .tar.gz.enc）→ 原子改名。
// 本地保留策略：最近 7 天每天一份、最近 4 周每周一份、最近 12 个月每月一份，升级前留的那份不自动删。
// 远端同步：支持配置多个 WebDAV / S3 目标，本地备份成功后自动流式上传（大文件 S3 分片上传），支持断网自动补传与远端轮转清理。
// 恢复：使用 `agent-loft restore <备份文件>` 或直接 `tar -xzf` 解包。
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { configPath, dataDir, home } from "../home.js";
import {
  backupTargetSignature,
  CORE_CONFIG_DIRS,
  CORE_CONFIG_FILES,
  publicBackupConfig,
  readBackupSyncState,
  updateBackupTargetSyncState,
  type BackupConfig,
  type BackupRemoteTarget,
  type BackupSyncStateStore,
  type PublicBackupConfig,
} from "./backup-config.js";
import {
  isBackupArchiveName,
  listRemoteBackups,
  pruneRemoteBackups,
  sha256File,
  uploadBackupToTarget,
  type UploadOptions,
} from "./backup-remote.js";
import { config } from "./config.js";
import { database, dbPath, LEGACY_MEMORY_ITEMS } from "./db.js";

const DAY = 86400_000;
const CHECK_MS = 3600_000;
const FULL_PREFIX = "agent-loft-backup-";
const LEGACY_PREFIX = "agent-loft-";
const FULL_SUFFIX = ".tar.gz";
const ENC_SUFFIX = ".tar.gz.enc";
const LEGACY_SUFFIX = ".db.gz";

const WORKER_URL = new URL("./backup-worker.mjs", import.meta.url);

export function backupDir(): string {
  return process.env.AGENT_LOFT_BACKUP_DIR?.trim() || path.join(home, "backups", "db");
}

const pad = (n: number) => String(n).padStart(2, "0");
const dayName = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function dateStampOf(name: string): number {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(name);
  if (!m) return 0;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

type WorkerResult = {
  ok: boolean;
  error?: string;
  sections?: { db: number; memos: number; config: number; uploads: number };
  fileCount?: number;
  skippedCount?: number;
  encrypted?: boolean;
  archiveSha256?: string;
};

function runSnapshotWorker(target: string, cfg: BackupConfig, createdAt: number): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, {
      workerData: {
        sourceDb: dbPath,
        target,
        scanSpec: {
          dataDir,
          configPath,
          coreConfigFiles: [...CORE_CONFIG_FILES],
          coreConfigDirs: [...CORE_CONFIG_DIRS],
        },
        encryptionPassword: cfg.encryptionPassword,
        appVersion: process.env.npm_package_version ?? "",
        createdAt,
        includes: {
          db: true,
          memos: cfg.includeMemos,
          memoTrash: cfg.includeMemos && cfg.includeMemoTrash,
          config: cfg.includeConfig,
          uploads: cfg.includeUploads,
        },
      },
      execArgv: [],
    });
    let settled = false;
    worker.once("message", (m: WorkerResult) => {
      settled = true;
      if (m.ok) resolve(m);
      else reject(new Error(m.error ?? "备份失败"));
    });
    worker.once("error", (err) => {
      settled = true;
      reject(err);
    });
    worker.once("exit", () => {
      if (!settled) reject(new Error("备份线程意外退出"));
    });
  });
}

export type BackupInfo = {
  name: string;
  at: number;
  size: number;
  format: "full" | "db";
  encrypted: boolean;
};

export type BackupFinishedEvent = {
  run: string;
  ok: boolean;
  name: string;
  at: number;
  size?: number;
  error?: string;
  stage?: "local" | "remote";
  targetId?: string;
  targetName?: string;
};

export type BackupSyncResult = {
  targetId: string;
  targetName: string;
  ok: boolean;
  skipped?: boolean;
  file?: string;
  size?: number;
  remoteCount?: number;
  error?: string;
};

export const backupEvents = new EventEmitter<{ finished: [BackupFinishedEvent] }>();

/** 本地归档 SHA-256 缓存，避免每小时巡检重复读取完整大文件。 */
const archiveHashCache = new Map<string, string>();

async function cachedArchiveSha256(filePath: string): Promise<string> {
  const st = fs.lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error("备份文件无效或为符号链接");
  }
  const key = `${filePath}:${st.size}:${st.mtimeMs}`;
  const hit = archiveHashCache.get(key);
  if (hit) return hit;
  const digest = await sha256File(filePath);
  if (archiveHashCache.size > 32) archiveHashCache.clear();
  archiveHashCache.set(key, digest);
  return digest;
}

/** 现有的每日备份，按文件名日期优先（新的在前），兼容新版全量 .tar.gz/.tar.gz.enc 与旧版 .db.gz。 */
export function listBackups(): BackupInfo[] {
  const dir = backupDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: BackupInfo[] = [];
  for (const name of names) {
    if (!isBackupArchiveName(name)) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const isFull = name.startsWith(FULL_PREFIX);
      out.push({
        name,
        at: st.mtimeMs,
        size: st.size,
        format: isFull ? "full" : "db",
        encrypted: name.endsWith(ENC_SUFFIX),
      });
    } catch {
      // 刚被删掉
    }
  }
  return out.sort((a, b) => dateStampOf(b.name) - dateStampOf(a.name) || b.at - a.at);
}

/**
 * 该留哪些：最近 7 天每天一份，最近 4 周每周最新的一份，最近 12 个月每月最新的一份。
 * 文件名里的日期说了算，不看文件时间（拷过来的文件时间不准）。
 */
export function backupsToKeep(names: string[], now = Date.now()): Set<string> {
  const dated = names
    .map((name) => ({ name, m: /(\d{4})-(\d{2})-(\d{2})/.exec(name) }))
    .filter((x): x is { name: string; m: RegExpExecArray } => !!x.m)
    .map((x) => ({
      name: x.name,
      at: new Date(Number(x.m[1]), Number(x.m[2]) - 1, Number(x.m[3])).getTime(),
      // 同一天若有新版全量归档和旧版 db.gz，排序优先保留新版
      priority: x.name.startsWith(FULL_PREFIX) ? 1 : 0,
    }))
    .sort((a, b) => b.at - a.at || b.priority - a.priority);

  const keep = new Set<string>();
  const weeks = new Set<number>();
  const months = new Set<string>();
  for (const { name, at } of dated) {
    const age = (now - at) / DAY;
    if (age < 7) keep.add(name);
    const week = Math.floor(at / (7 * DAY));
    if (age < 28 && !weeks.has(week)) {
      weeks.add(week);
      keep.add(name);
    }
    const d = new Date(at);
    const month = `${d.getFullYear()}-${d.getMonth()}`;
    if (age < 366 && !months.has(month)) {
      months.add(month);
      keep.add(name);
    }
  }
  return keep;
}

function prune(now: number): void {
  const dir = backupDir();
  const names = listBackups().map((b) => b.name);
  const keep = backupsToKeep(names, now);
  for (const name of names) if (!keep.has(name)) fs.rmSync(path.join(dir, name), { force: true });
}

/** 同一时间只做一份本地备份；远端同步按 targetId 独立串行锁，不互相覆盖结果。 */
let running: Promise<BackupInfo> | undefined;
const syncingByTarget = new Map<string, Promise<BackupSyncResult>>();
let lastError: { at: number; message: string } | undefined;
let lastSkippedCount = 0;

export type BackupNowOptions = {
  /** 本地备份完成后是否触发远端同步（默认 true） */
  syncRemotes?: boolean;
  /** 是否等待远端同步完成后再返回（默认 false，后台异步执行以免阻塞请求） */
  awaitSync?: boolean;
  /** 透传给远端上传的参数（主要供测试控制重试和分片阈值） */
  uploadOptions?: UploadOptions;
};

/** 校验当前本地最新归档是否满足远端同步安全策略（加密一致性 + 明文上云拦截）。 */
function checkRemoteSyncPolicy(cfg: BackupConfig, latest: BackupInfo): string | null {
  const encryptionEnabled = Boolean(cfg.encryptionPassword);
  if (encryptionEnabled && !latest.encrypted) {
    return "当前已开启归档加密，但本地最新备份为明文（.tar.gz），已禁止上传旧明文包；请先点击「现在备份」生成加密归档";
  }
  if (!encryptionEnabled && !latest.encrypted && !cfg.allowUnencryptedRemote) {
    return "未设置归档加密口令，已阻止明文备份同步到远端（归档包含配置与密钥）。请设置加密口令，或在备份选项中显式勾选「允许未加密同步到远端」";
  }
  return null;
}

/** 现在做一份全量备份。同一天再备份就覆盖那天的。 */
export function backupNow(now = Date.now(), opts: BackupNowOptions = {}): Promise<BackupInfo> {
  if (running) return running;
  const task: Promise<BackupInfo> = (async (): Promise<BackupInfo> => {
    const dir = backupDir();
    const cfg = config().backup;
    const encrypted = Boolean(cfg.encryptionPassword);
    const day = dayName(now);
    const name = `${FULL_PREFIX}${day}${encrypted ? ENC_SUFFIX : FULL_SUFFIX}`;
    const target = path.join(dir, name);
    try {
      // 目录建不了（外接盘没挂上、没权限）也算备份失败，要记下来让设置页显示
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      database();
      const workerRes = await runSnapshotWorker(target, cfg, now);
      // 如果同一天之前有另一种加密/非加密后缀的归档，清掉避免当天出现两份
      const altName = `${FULL_PREFIX}${day}${encrypted ? FULL_SUFFIX : ENC_SUFFIX}`;
      if (altName !== name) fs.rmSync(path.join(dir, altName), { force: true });
      // 同一天若有旧版 .db.gz，也一并替换掉
      fs.rmSync(path.join(dir, `${LEGACY_PREFIX}${day}${LEGACY_SUFFIX}`), { force: true });

      prune(now);
      lastError = undefined;
      lastSkippedCount = workerRes.skippedCount ?? 0;
      const st = fs.lstatSync(target);
      const at = Date.now();
      const size = st.size;
      if (workerRes.archiveSha256) {
        archiveHashCache.set(`${target}:${st.size}:${st.mtimeMs}`, workerRes.archiveSha256);
      }

      const s = workerRes.sections;
      const detail = s
        ? `，含数据库、备忘录 ${s.memos} 项、配置 ${s.config} 项${s.uploads ? `、附件 ${s.uploads} 项` : ""}${lastSkippedCount ? `（跳过 ${lastSkippedCount} 项临时/链接）` : ""}`
        : "";
      console.log(`[备份] 实例全量备份已完成：${target}（${(size / 1048576).toFixed(2)} MB${encrypted ? "，已加密" : ""}${detail}）`);
      backupEvents.emit("finished", { run: `${day}-${at}`, ok: true, name, at, size, stage: "local" });

      if (opts.syncRemotes !== false && cfg.targets.some((t) => t.enabled)) {
        const syncPromise = syncBackupsNow({ now, uploadOptions: opts.uploadOptions }).catch(() => []);
        if (opts.awaitSync) await syncPromise;
      }

      return { name, at, size, format: "full" as const, encrypted };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const at = Date.now();
      lastError = { at, message };
      console.error("[备份] 备份失败:", message);
      backupEvents.emit("finished", { run: `${day}-${at}`, ok: false, name, at, error: message, stage: "local" });
      throw err;
    }
  })().finally(() => {
    running = undefined;
  });
  running = task;
  return task;
}

export type SyncBackupsOptions = {
  targetId?: string;
  force?: boolean;
  now?: number;
  uploadOptions?: UploadOptions;
};

async function runSyncForTarget(
  target: BackupRemoteTarget,
  latest: BackupInfo,
  filePath: string,
  fileSha256: string,
  opts: SyncBackupsOptions,
): Promise<BackupSyncResult> {
  const sig = backupTargetSignature(target);
  const state = readBackupSyncState()[target.id];
  if (
    !opts.force &&
    state?.lastFile === latest.name &&
    state?.lastSha256 === fileSha256 &&
    state?.targetSignature === sig
  ) {
    return {
      targetId: target.id,
      targetName: target.name,
      ok: true,
      skipped: true,
      file: latest.name,
      size: latest.size,
      remoteCount: state.remoteCount,
    };
  }

  try {
    const uploaded = await uploadBackupToTarget(target, filePath, latest.name, opts.uploadOptions);
    let remoteCount: number | undefined;
    if (target.syncPrune) {
      const pruned = await pruneRemoteBackups(
        target,
        backupsToKeep,
        latest.name,
        opts.now ?? Date.now(),
        opts.uploadOptions?.idleTimeoutMs,
      );
      remoteCount = pruned.total;
    } else {
      const listed = await listRemoteBackups(target, opts.uploadOptions?.idleTimeoutMs).catch(() => undefined);
      remoteCount = listed?.length;
    }
    const at = Date.now();
    updateBackupTargetSyncState(target.id, {
      lastSyncAt: at,
      lastFile: latest.name,
      lastSha256: uploaded.sha256,
      lastSize: uploaded.size,
      targetSignature: sig,
      remoteCount,
      lastError: undefined,
      lastErrorAt: undefined,
    });
    console.log(`[备份] 已同步到 ${target.name}（${target.kind.toUpperCase()}）：${latest.name}`);
    return {
      targetId: target.id,
      targetName: target.name,
      ok: true,
      file: latest.name,
      size: uploaded.size,
      remoteCount,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const at = Date.now();
    updateBackupTargetSyncState(target.id, {
      lastError: message,
      lastErrorAt: at,
    });
    console.error(`[备份] 同步到 ${target.name} 失败:`, message);
    backupEvents.emit("finished", {
      run: `remote:${target.id}:${dayName(at)}-${at}`,
      ok: false,
      name: latest.name,
      at,
      error: `[${target.name}] ${message}`,
      stage: "remote",
      targetId: target.id,
      targetName: target.name,
    });
    return {
      targetId: target.id,
      targetName: target.name,
      ok: false,
      file: latest.name,
      error: message,
    };
  }
}

async function syncTargetSerialized(
  target: BackupRemoteTarget,
  latest: BackupInfo,
  filePath: string,
  fileSha256: string,
  opts: SyncBackupsOptions,
): Promise<BackupSyncResult> {
  const prev = syncingByTarget.get(target.id);
  if (prev) {
    if (!opts.force) return await prev;
    await prev.catch(() => {});
  }
  const job = runSyncForTarget(target, latest, filePath, fileSha256, opts).finally(() => {
    if (syncingByTarget.get(target.id) === job) syncingByTarget.delete(target.id);
  });
  syncingByTarget.set(target.id, job);
  return await job;
}

/** 把本地最新一份备份同步到已启用的远端目标（或指定 targetId）。 */
export async function syncBackupsNow(opts: SyncBackupsOptions = {}): Promise<BackupSyncResult[]> {
  const cfg = config().backup;
  const allTargets = cfg.targets;
  const targets = opts.targetId
    ? allTargets.filter((t) => t.id === opts.targetId)
    : allTargets.filter((t) => t.enabled);
  if (targets.length === 0) return [];

  const latest = listBackups()[0];
  if (!latest) return [];
  const filePath = path.join(backupDir(), latest.name);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return [];
  }
  if (!st.isFile() || st.isSymbolicLink()) return [];

  const policyError = checkRemoteSyncPolicy(cfg, latest);
  if (policyError) {
    const at = Date.now();
    return targets.map((t) => {
      updateBackupTargetSyncState(t.id, { lastError: policyError, lastErrorAt: at });
      return {
        targetId: t.id,
        targetName: t.name,
        ok: false,
        file: latest.name,
        error: policyError,
      };
    });
  }

  const fileSha256 = await cachedArchiveSha256(filePath);
  const results: BackupSyncResult[] = [];
  for (const target of targets) {
    results.push(await syncTargetSerialized(target, latest, filePath, fileSha256, opts));
  }
  return results;
}

export type BackupStatusPayload = {
  dir: string;
  last?: BackupInfo;
  count: number;
  backups: BackupInfo[];
  running: boolean;
  syncing: boolean;
  skippedCount?: number;
  error?: { at: number; message: string };
  config: PublicBackupConfig;
  sync: BackupSyncStateStore;
};

export function backupStatus(): BackupStatusPayload {
  const all = listBackups();
  return {
    dir: backupDir(),
    ...(all[0] ? { last: all[0] } : {}),
    count: all.length,
    backups: all.slice(0, 30),
    running: Boolean(running),
    syncing: syncingByTarget.size > 0,
    ...(lastSkippedCount > 0 ? { skippedCount: lastSkippedCount } : {}),
    ...(lastError ? { error: lastError } : {}),
    config: publicBackupConfig(config().backup),
    sync: readBackupSyncState(),
  };
}

/** 解析并校验某个本地备份文件名，供下载接口使用（防路径穿越与符号链接）。 */
export function resolveLocalBackupFile(name: string): string | null {
  if (!isBackupArchiveName(name)) return null;
  const full = path.join(backupDir(), name);
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return full;
  } catch {
    return null;
  }
}

/** 最新的备份距今超过一天（或已开启加密但最新备份仍为明文）就备份；否则对未同步的启用目标自动补传。 */
async function backupIfDue(now = Date.now()): Promise<void> {
  const cfg = config().backup;
  const last = listBackups()[0];
  const needsEncryptedRebuild = Boolean(cfg.encryptionPassword) && !!last && !last.encrypted;
  if (cfg.enabled && (!last || now - last.at >= DAY || needsEncryptedRebuild)) {
    await backupNow(now, { syncRemotes: true, awaitSync: true }).catch(() => {});
    return;
  }
  if (last && cfg.targets.some((t) => t.enabled)) {
    await syncBackupsNow({ now }).catch(() => {});
  }
}

let timer: NodeJS.Timeout | undefined;

export function startBackups(): void {
  if (timer) return;
  // 启动时的事多，缓一缓
  setTimeout(() => void backupIfDue(), 120_000).unref();
  timer = setInterval(() => void backupIfDue(), CHECK_MS);
  timer.unref();
}

/**
 * 还有条目存在老格式里要搬表、或者要补删已删除对话的记录：同步留一份升级前的备份（不压缩，这时候也不能等）。
 * 这份不参与自动清理，要手动删。
 */
export function backupBeforeMigration(): string | undefined {
  const d = database();
  const pending =
    d.prepare(`SELECT 1 FROM memory WHERE ${LEGACY_MEMORY_ITEMS} LIMIT 1`).get() ||
    // 从老版本升上来、还没清过已删除对话的：这一步也会删数据（memory-items 搬完后才可能只剩这一步）
    (d.prepare("SELECT 1 FROM history LIMIT 1").get() &&
      !d.prepare("SELECT 1 FROM migrations WHERE name = 'memory-hidden-conversations-purged'").get());
  if (!pending) return undefined;
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `before-memory-upgrade-${Date.now()}.db`);
  d.prepare("VACUUM INTO ?").run(target);
  fs.chmodSync(target, 0o600);
  console.log(`[备份] 升级记忆前留了一份备份：${target}`);
  return target;
}
