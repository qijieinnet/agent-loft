// 全量备份归档的完整性校验与可回滚恢复核心：
// - 强制校验 manifest.json（格式版本、双向文件集合一致、重复路径拦截、逐文件大小与 SHA-256）；
// - 对数据库（含旧版 .db.gz）执行 SQLite PRAGMA quick_check；
// - 单遍解包至独立暂存目录，校验全部通过后再以可回滚方式替换目标文件，防止半恢复状态。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { configPath, dataDir, home } from "../home.js";
import { isSafeArchivePath, openBackupTarStream, readTarStream } from "./backup-archive.js";
import { CORE_CONFIG_DIRS, CORE_CONFIG_FILES } from "./backup-config.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

export type RestoreSection = "db" | "memos" | "config" | "uploads";

export type BackupManifestFile = {
  path: string;
  section: string;
  size: number;
  sha256: string;
};

export type BackupManifest = {
  format: number;
  createdAt: number;
  appVersion?: string;
  encrypted?: boolean;
  includes?: Record<string, boolean>;
  sections?: Record<string, number>;
  fileCount?: number;
  files: BackupManifestFile[];
};

export type RestoreOptions = {
  password?: string;
  only?: RestoreSection[];
  dryRun?: boolean;
  force?: boolean;
  targetHome?: string;
};

export type RestoreReport = {
  format: "full" | "db";
  encrypted: boolean;
  dryRun: boolean;
  restored: string[];
  skipped: string[];
  manifest?: BackupManifest;
};

const ALLOWED_CONFIG_FILES = new Set<string>(CORE_CONFIG_FILES);
const ALLOWED_CONFIG_DIR_PREFIXES = CORE_CONFIG_DIRS.map((d) => `${d}/`);

function isAllowedConfigDataRel(rel: string): boolean {
  if (ALLOWED_CONFIG_FILES.has(rel)) return true;
  return ALLOWED_CONFIG_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix) && rel.length > prefix.length);
}

function sectionOf(entryPath: string): RestoreSection | "manifest" | null {
  if (entryPath === "manifest.json") return "manifest";
  if (entryPath === "db/agent-loft.db") return "db";
  if (entryPath.startsWith("memos/") || entryPath.startsWith("memo-sources/")) return "memos";
  if (entryPath === "config/config.json") return "config";
  if (entryPath.startsWith("config/data/")) {
    const rel = entryPath.slice("config/data/".length);
    return isAllowedConfigDataRel(rel) ? "config" : null;
  }
  if (entryPath.startsWith("uploads/")) return "uploads";
  return null;
}

function mapTargetPath(entryPath: string, targetHome: string, targetData: string, targetConfig: string): string | null {
  if (entryPath === "db/agent-loft.db") return path.join(targetData, "agent-loft.db");
  if (entryPath.startsWith("memos/")) {
    return path.join(targetData, "memos", ...entryPath.slice("memos/".length).split("/"));
  }
  if (entryPath.startsWith("memo-sources/")) {
    return path.join(targetData, "memo-sources", ...entryPath.slice("memo-sources/".length).split("/"));
  }
  if (entryPath === "config/config.json") return targetConfig;
  if (entryPath.startsWith("config/data/")) {
    const rel = entryPath.slice("config/data/".length);
    if (!isAllowedConfigDataRel(rel)) return null;
    return path.join(targetData, ...rel.split("/"));
  }
  if (entryPath.startsWith("uploads/")) {
    return path.join(targetData, "uploads", ...entryPath.slice("uploads/".length).split("/"));
  }
  return null;
}

/** 校验目标路径位于 targetHome 内，且从 targetHome 到目标的每一段已有路径都不是符号链接。 */
function assertSafeTargetPath(targetHome: string, dest: string): void {
  const root = path.resolve(targetHome);
  const resolved = path.resolve(dest);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`恢复路径越界：${dest}`);
  }
  const rel = path.relative(root, resolved);
  if (!rel) return;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new Error(`恢复目标路径包含符号链接，已拒绝写入：${cur}`);
    }
  }
}

function verifySqliteFile(dbFile: string): void {
  let db: InstanceType<typeof DatabaseSync> | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    if (!row || Object.values(row)[0] !== "ok") {
      throw new Error("SQLite 数据库完整性校验失败");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`无效的 SQLite 数据库备份：${msg}`);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function checkInstanceNotRunning(targetData: string, force: boolean): void {
  if (force) return;
  const tokenFile = path.join(targetData, "automation", "token");
  const urlFile = path.join(targetData, "automation", "url");
  if (fs.existsSync(tokenFile) || fs.existsSync(urlFile)) {
    throw new Error(
      `检测到目标实例似乎仍在运行（存在 ${path.join(targetData, "automation")} 运行态令牌）。请先停止 agent-loft 服务后再恢复；若确认服务已停，可加 --force 强制继续`,
    );
  }
}

function validateManifestStrict(
  manifest: BackupManifest | undefined,
  actualFiles: Map<string, { size: number; sha256: string }>,
): BackupManifest {
  if (!manifest || typeof manifest !== "object") {
    throw new Error("全量备份归档缺少 manifest.json，拒绝恢复");
  }
  if (manifest.format !== 2) {
    throw new Error(`不支持的备份归档格式版本：${String(manifest.format)}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("manifest.json 缺少有效的文件清单");
  }
  if (manifest.fileCount !== undefined && manifest.fileCount !== manifest.files.length) {
    throw new Error("manifest.json 的 fileCount 与文件清单长度不一致");
  }

  const manifestPaths = new Set<string>();
  for (const item of manifest.files) {
    if (!item || typeof item !== "object" || typeof item.path !== "string" || !isSafeArchivePath(item.path)) {
      throw new Error("manifest.json 包含非法文件路径");
    }
    if (manifestPaths.has(item.path)) {
      throw new Error(`manifest.json 包含重复文件路径：${item.path}`);
    }
    if (!Number.isInteger(item.size) || item.size < 0) {
      throw new Error(`manifest.json 条目大小无效：${item.path}`);
    }
    if (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw new Error(`manifest.json 条目缺少合法 SHA-256：${item.path}`);
    }
    manifestPaths.add(item.path);

    const actual = actualFiles.get(item.path);
    if (!actual) {
      throw new Error(`归档缺失 manifest 声明的文件：${item.path}`);
    }
    if (actual.size !== item.size || actual.sha256 !== item.sha256) {
      throw new Error(`归档文件校验失败（大小或 SHA-256 不匹配）：${item.path}`);
    }
  }

  // 反向集合核对：禁止归档中混入 manifest 未声明的额外文件
  for (const p of actualFiles.keys()) {
    if (!manifestPaths.has(p)) {
      throw new Error(`归档包含 manifest 未登记的额外文件：${p}`);
    }
  }

  return manifest;
}

/** 将 staging 中的全部文件以可回滚方式替换到目标位置；任何一步失败自动回滚所有已改动文件。 */
function commitStagedFilesWithRollback(
  targetHome: string,
  staged: { archivePath: string; stagedPath: string; destPath: string; isDb: boolean }[],
): void {
  const rollbackDir = path.join(targetHome, `.restore-rollback-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(rollbackDir, { recursive: true, mode: 0o700 });

  const backedUp: { original: string; backup: string }[] = [];
  const newlyCreated: string[] = [];
  let seq = 0;

  const moveAside = (filePath: string) => {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error(`目标位置不是普通文件，无法安全覆盖：${filePath}`);
    }
    const backup = path.join(rollbackDir, `bak-${++seq}`);
    fs.renameSync(filePath, backup);
    backedUp.push({ original: filePath, backup });
    return true;
  };

  try {
    // 先预检查所有目标路径均不含符号链接
    for (const item of staged) {
      assertSafeTargetPath(targetHome, item.destPath);
    }

    for (const item of staged) {
      fs.mkdirSync(path.dirname(item.destPath), { recursive: true, mode: 0o700 });
      const hadExisting = moveAside(item.destPath);
      if (item.isDb) {
        moveAside(`${item.destPath}-wal`);
        moveAside(`${item.destPath}-shm`);
      }
      fs.renameSync(item.stagedPath, item.destPath);
      if (!hadExisting) newlyCreated.push(item.destPath);
    }
  } catch (err) {
    // 回滚：先删掉本次新创建的路径，再把备份的旧文件逐一还原
    for (let i = newlyCreated.length - 1; i >= 0; i--) {
      try { fs.rmSync(newlyCreated[i]!, { force: true }); } catch { /* best effort */ }
    }
    for (let i = backedUp.length - 1; i >= 0; i--) {
      const { original, backup } = backedUp[i]!;
      try {
        fs.rmSync(original, { force: true });
        fs.renameSync(backup, original);
      } catch { /* best effort */ }
    }
    throw err;
  } finally {
    fs.rmSync(rollbackDir, { recursive: true, force: true });
  }
}

export async function restoreBackupArchive(archivePath: string, opts: RestoreOptions = {}): Promise<RestoreReport> {
  const targetHome = opts.targetHome ? path.resolve(opts.targetHome) : home;
  const targetData = opts.targetHome ? path.join(targetHome, "data") : dataDir;
  const targetConfig = opts.targetHome ? path.join(targetHome, "config.json") : configPath;
  const dryRun = opts.dryRun === true;
  const force = opts.force === true;
  const allowed = opts.only && opts.only.length > 0 ? new Set<RestoreSection>(opts.only) : null;

  if (!dryRun) {
    checkInstanceNotRunning(targetData, force);
  }

  fs.mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  const stagingDir = path.join(targetHome, `.restore-staging-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

  try {
    // 1. 旧版纯数据库 .db.gz 兼容（先解压到暂存文件并执行 PRAGMA quick_check）
    if (archivePath.endsWith(".db.gz")) {
      const stagedDb = path.join(stagingDir, "agent-loft.db");
      const raw = zlib.gunzipSync(fs.readFileSync(archivePath));
      fs.writeFileSync(stagedDb, raw, { mode: 0o600 });
      verifySqliteFile(stagedDb);
      if (allowed && !allowed.has("db")) {
        return { format: "db", encrypted: false, dryRun, restored: [], skipped: ["db/agent-loft.db"] };
      }
      if (!dryRun) {
        commitStagedFilesWithRollback(targetHome, [
          {
            archivePath: "db/agent-loft.db",
            stagedPath: stagedDb,
            destPath: path.join(targetData, "agent-loft.db"),
            isDb: true,
          },
        ]);
      }
      return { format: "db", encrypted: false, dryRun, restored: ["db/agent-loft.db"], skipped: [] };
    }

    // 2. 新版全量归档：单遍流式解包到 staging，同时算每个文件的 size & sha256
    const { stream, encrypted } = openBackupTarStream(archivePath, opts.password);
    const actualFiles = new Map<string, { size: number; sha256: string }>();
    const stagedList: { archivePath: string; stagedPath: string; destPath: string; isDb: boolean }[] = [];
    const restored: string[] = [];
    const skipped: string[] = [];
    let manifest: BackupManifest | undefined;
    let stagedDbPath: string | null = null;

    await readTarStream(stream, async (meta, readBody) => {
      if (meta.type !== "file") return;
      if (!isSafeArchivePath(meta.path)) throw new Error(`归档路径非法：${meta.path}`);

      if (meta.path === "manifest.json") {
        if (manifest !== undefined) throw new Error("归档包含重复的 manifest.json");
        const chunks: Buffer[] = [];
        await readBody((chunk) => { chunks.push(chunk); });
        manifest = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BackupManifest;
        return;
      }

      if (actualFiles.has(meta.path)) {
        throw new Error(`归档包含重复条目：${meta.path}`);
      }

      const sec = sectionOf(meta.path);
      if (!sec || sec === "manifest") {
        throw new Error(`归档包含不允许恢复的路径：${meta.path}`);
      }

      const shouldRestore = !allowed || allowed.has(sec);
      const destPath = mapTargetPath(meta.path, targetHome, targetData, targetConfig);
      if (!destPath) {
        throw new Error(`归档路径无法安全映射：${meta.path}`);
      }

      const hash = crypto.createHash("sha256");
      let size = 0;

      // 需要实际落盘或是数据库（需要 quick_check 校验）时写入 staging
      const needStage = (!dryRun && shouldRestore) || sec === "db";
      if (needStage) {
        const stagedPath = path.join(stagingDir, ...meta.path.split("/"));
        fs.mkdirSync(path.dirname(stagedPath), { recursive: true, mode: 0o700 });
        const ws = fs.createWriteStream(stagedPath, { mode: 0o600 });
        try {
          await readBody(async (chunk) => {
            hash.update(chunk);
            size += chunk.length;
            if (!ws.write(chunk)) {
              await new Promise<void>((resolve, reject) => {
                ws.once("drain", resolve);
                ws.once("error", reject);
              });
            }
          });
          await new Promise<void>((resolve, reject) => {
            ws.once("error", reject);
            ws.end(resolve);
          });
        } catch (err) {
          ws.destroy();
          throw err;
        }
        if (sec === "db") stagedDbPath = stagedPath;
        if (!dryRun && shouldRestore) {
          stagedList.push({ archivePath: meta.path, stagedPath, destPath, isDb: sec === "db" });
        }
      } else {
        await readBody((chunk) => {
          hash.update(chunk);
          size += chunk.length;
        });
      }

      actualFiles.set(meta.path, { size, sha256: hash.digest("hex") });
      if (shouldRestore) restored.push(meta.path);
      else skipped.push(meta.path);
    });

    // 3. 严格双向校验 manifest 与 SQLite 数据库有效性
    const validManifest = validateManifestStrict(manifest, actualFiles);
    if (stagedDbPath) {
      verifySqliteFile(stagedDbPath);
    }

    if (!dryRun && stagedList.length > 0) {
      commitStagedFilesWithRollback(targetHome, stagedList);
    }

    return { format: "full", encrypted, dryRun, restored, skipped, manifest: validManifest };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
