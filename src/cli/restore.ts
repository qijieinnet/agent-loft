// CLI 命令：agent-loft restore <备份文件> [--only db,memos,config,uploads] [--password <口令>] [--dry-run] [--yes] [--force]
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { home } from "../home.js";
import { isEncryptedBackupFile } from "../core/backup-archive.js";
import { restoreBackupArchive, type RestoreSection } from "../core/backup-restore.js";

const VALID_SECTIONS = new Set<RestoreSection>(["db", "memos", "config", "uploads"]);

const USAGE = `用法：
  agent-loft restore <备份文件路径> [选项]

选项：
  --only <列表>       仅恢复指定模块，逗号分隔：db,memos,config,uploads（默认全部）
  --password <口令>   加密备份（.tar.gz.enc）的解密口令（也可用环境变量 AGENT_LOFT_BACKUP_PASSWORD）
  --dry-run           仅校验归档完整性和列出将恢复的文件，不写入磁盘
  --yes, -y           跳过覆盖确认直接恢复
  --force             跳过实例运行态检测（仅在确认服务已停但残留锁文件时使用）

提示：恢复前请先停止正在运行的 agent-loft 服务（例如 agent-loft service status）。
`;

async function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

const args = process.argv.slice(2);
let archiveArg = "";
let onlyRaw: string | undefined;
let password = process.env.AGENT_LOFT_BACKUP_PASSWORD ?? "";
let dryRun = false;
let yes = false;
let force = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "-h" || a === "--help") {
    process.stdout.write(USAGE);
    process.exit(0);
  } else if (a === "--dry-run") {
    dryRun = true;
  } else if (a === "--yes" || a === "-y") {
    yes = true;
  } else if (a === "--force") {
    force = true;
  } else if (a === "--only") {
    const val = args[++i];
    if (!val || val.startsWith("-")) {
      throw new Error("--only 缺少模块列表参数（可选：db,memos,config,uploads）");
    }
    onlyRaw = val;
  } else if (a.startsWith("--only=")) {
    const val = a.slice("--only=".length);
    if (!val) throw new Error("--only 不能为空（可选：db,memos,config,uploads）");
    onlyRaw = val;
  } else if (a === "--password") {
    const val = args[++i];
    if (val === undefined) throw new Error("--password 缺少口令参数");
    password = val;
  } else if (a.startsWith("--password=")) {
    password = a.slice("--password=".length);
  } else if (!a.startsWith("-") && !archiveArg) {
    archiveArg = a;
  } else {
    throw new Error(`未知参数：${a}\n\n${USAGE}`);
  }
}

if (!archiveArg) {
  process.stderr.write(USAGE);
  process.exit(1);
}

const archivePath = path.resolve(archiveArg);
if (!fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) {
  throw new Error(`备份文件不存在：${archivePath}`);
}

let only: RestoreSection[] | undefined;
if (onlyRaw !== undefined) {
  const parts = onlyRaw.split(",").map((s) => s.trim()).filter(Boolean) as RestoreSection[];
  if (parts.length === 0) {
    throw new Error("--only 至少需要指定一个模块（可选：db, memos, config, uploads）");
  }
  for (const p of parts) {
    if (!VALID_SECTIONS.has(p)) {
      throw new Error(`不支持的模块：${p}（可选：db, memos, config, uploads）`);
    }
  }
  only = parts;
}

if (!archivePath.endsWith(".db.gz") && isEncryptedBackupFile(archivePath) && !password) {
  if (!process.stdin.isTTY) {
    throw new Error("此备份已加密，请通过 --password 或环境变量 AGENT_LOFT_BACKUP_PASSWORD 提供口令");
  }
  password = await promptLine("请输入备份解密口令：");
}

const preview = await restoreBackupArchive(archivePath, { password, only, dryRun: true });
process.stdout.write(
  `归档校验通过（格式：${preview.format === "full" ? "全量备份" : "旧版数据库备份"}${preview.encrypted ? "，已加密" : ""}）\n` +
    `目标目录：${home}\n` +
    `将恢复 ${preview.restored.length} 个文件${preview.skipped.length ? `（跳过 ${preview.skipped.length} 个）` : ""}\n`,
);

if (dryRun) {
  for (const f of preview.restored.slice(0, 50)) process.stdout.write(`  + ${f}\n`);
  if (preview.restored.length > 50) process.stdout.write(`  ... 共 ${preview.restored.length} 个文件\n`);
  process.exit(0);
}

if (!yes) {
  if (!process.stdin.isTTY) {
    throw new Error("非交互终端执行恢复请加 --yes 确认覆盖");
  }
  const ans = await promptLine("恢复会覆盖目标目录中对应的文件，请确认已停止 agent-loft 服务。继续？(y/N) ");
  if (ans.toLowerCase() !== "y" && ans.toLowerCase() !== "yes") {
    process.stdout.write("已取消恢复。\n");
    process.exit(0);
  }
}

const result = await restoreBackupArchive(archivePath, { password, only, dryRun: false, force });
process.stdout.write(`恢复完成：共写入 ${result.restored.length} 个文件。现在可以重新启动 agent-loft 服务。\n`);
