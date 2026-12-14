// 全量备份 Worker：在独立线程完成目录扫描、SQLite VACUUM INTO + quick_check、
// 流式 TAR/GZIP/可选 AES-256-GCM 加密，以及归档 SHA-256 计算。
// 纯 ESM，不依赖 tsx loader，保证主线程事件循环零卡顿。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parentPort, workerData } from "node:worker_threads";
import zlib from "node:zlib";

const emit = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  if (/SQLite/i.test(typeof w === "string" ? w : (w && w.message) || "")) return;
  return emit.call(process, w, ...rest);
};
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

const ENCRYPTED_MAGIC = Buffer.from("ALBK01", "ascii");
const SALT_LEN = 16;
const IV_LEN = 12;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const CHUNK_SIZE = 256 * 1024;

function writeOctal(buf, offset, length, value) {
  const max = Math.pow(8, length - 1) - 1;
  const v = Math.max(0, Math.min(Math.floor(value), max));
  buf.write(v.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function finalizeHeader(header) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildHeader(name, size, mtimeSec, typeflag, mode = 0o600) {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(name, "utf8");
  nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100));
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSec);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar", 257, 5, "ascii");
  header[262] = 0;
  header.write("00", 263, 2, "ascii");
  return finalizeHeader(header);
}

function formatPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const line = `${len}${body}`;
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen === len) return Buffer.from(line, "utf8");
    len = byteLen;
  }
}

async function writeChunk(stream, chunk) {
  if (!stream.write(chunk)) {
    await new Promise((resolve, reject) => {
      const onDrain = () => { cleanup(); resolve(); };
      const onError = (err) => { cleanup(); reject(err); };
      const cleanup = () => {
        stream.off("drain", onDrain);
        stream.off("error", onError);
      };
      stream.once("drain", onDrain);
      stream.once("error", onError);
    });
  }
}

async function writeEntryHeader(stream, entryPath, size, mtimeMs) {
  const mtimeSec = Math.floor((mtimeMs || Date.now()) / 1000);
  const nameBuf = Buffer.from(entryPath, "utf8");
  const needsPax = nameBuf.length > 99 || /[^\x20-\x7e]/.test(entryPath) || size > 0o77777777777;
  if (needsPax) {
    const records = [formatPaxRecord("path", entryPath)];
    if (size > 0o77777777777) records.push(formatPaxRecord("size", String(size)));
    const paxData = Buffer.concat(records);
    const paxName = `PaxHeader/${crypto.createHash("sha1").update(entryPath).digest("hex").slice(0, 16)}`;
    await writeChunk(stream, buildHeader(paxName, paxData.length, mtimeSec, "x", 0o644));
    await writeChunk(stream, paxData);
    const pad = (512 - (paxData.length % 512)) % 512;
    if (pad > 0) await writeChunk(stream, Buffer.alloc(pad, 0));
  }
  const shortName = needsPax
    ? `entry-${crypto.createHash("sha1").update(entryPath).digest("hex").slice(0, 16)}`
    : entryPath;
  await writeChunk(stream, buildHeader(shortName, needsPax && size > 0o77777777777 ? 0 : size, mtimeSec, "0", 0o600));
}

async function addBuffer(stream, entryPath, data, mtimeMs = Date.now()) {
  await writeEntryHeader(stream, entryPath, data.length, mtimeMs);
  if (data.length > 0) await writeChunk(stream, data);
  const pad = (512 - (data.length % 512)) % 512;
  if (pad > 0) await writeChunk(stream, Buffer.alloc(pad, 0));
  return { size: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex") };
}

/**
 * 基于已打开 fd 写入文件条目：
 * - 先 openSync + fstatSync，确保不跟随符号链接且在写 TAR Header 之前确认文件存在；
 * - 一旦开始写 TAR Header，读取期间若发生任何异常直接抛出失败，绝不造成 TAR 条目错位。
 */
async function addFromOpenFd(stream, entryPath, fd, st) {
  const expectedSize = st.size;
  await writeEntryHeader(stream, entryPath, expectedSize, st.mtimeMs);
  const hash = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, Math.max(1, expectedSize)));
  let offset = 0;
  while (offset < expectedSize) {
    const toRead = Math.min(buf.length, expectedSize - offset);
    const n = fs.readSync(fd, buf, 0, toRead, offset);
    if (n <= 0) {
      throw new Error(`文件在备份读取期间缩短或提前结束: ${entryPath}`);
    }
    const slice = Buffer.from(buf.subarray(0, n));
    hash.update(slice);
    await writeChunk(stream, slice);
    offset += n;
  }
  // 检查文件是否在读取期间变大
  const postStat = fs.fstatSync(fd);
  if (postStat.size !== expectedSize) {
    throw new Error(`文件在备份期间发生变化: ${entryPath}`);
  }
  const pad = (512 - (expectedSize % 512)) % 512;
  if (pad > 0) await writeChunk(stream, Buffer.alloc(pad, 0));
  return { size: expectedSize, sha256: hash.digest("hex") };
}

/** 严格扫描目录：仅允许 ENOENT（目录尚未创建或文件刚消失），权限/IO 错误直接抛出失败。 */
function walkDirStrict(rootDir, archivePrefix, section, out, skipped, opts = {}) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return;

  const stack = [{ dir: rootDir, rel: "" }];
  while (stack.length > 0) {
    const cur = stack.pop();
    let items;
    try {
      items = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (item.name.endsWith(".tmp")) continue;
      if (item.isSymbolicLink()) {
        skipped.push({ path: `${archivePrefix}/${cur.rel ? `${cur.rel}/` : ""}${item.name}`, reason: "symlink" });
        continue;
      }
      if (opts.skipTrash && item.name === ".agent-loft-trash") continue;
      const full = path.join(cur.dir, item.name);
      const rel = cur.rel ? `${cur.rel}/${item.name}` : item.name;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          skipped.push({ path: `${archivePrefix}/${rel}`, reason: "disappeared" });
          continue;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        skipped.push({ path: `${archivePrefix}/${rel}`, reason: "symlink" });
        continue;
      }
      if (st.isDirectory()) {
        stack.push({ dir: full, rel });
      } else if (st.isFile()) {
        out.push({ archivePath: `${archivePrefix}/${rel}`, sourcePath: full, section });
      }
    }
  }
}

function collectEntriesInWorker(scanSpec) {
  const entries = [];
  const skipped = [];
  const { dataDir, configPath, includes, coreConfigFiles = [], coreConfigDirs = [] } = scanSpec;

  if (includes.memos) {
    walkDirStrict(path.join(dataDir, "memos"), "memos", "memos", entries, skipped, {
      skipTrash: !includes.memoTrash,
    });
    walkDirStrict(path.join(dataDir, "memo-sources"), "memo-sources", "memos", entries, skipped);
  }

  if (includes.config) {
    try {
      const st = fs.lstatSync(configPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        entries.push({ archivePath: "config/config.json", sourcePath: configPath, section: "config" });
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    for (const name of coreConfigFiles) {
      const full = path.join(dataDir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isFile() && !st.isSymbolicLink()) {
          entries.push({ archivePath: `config/data/${name}`, sourcePath: full, section: "config" });
        }
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
    }
    for (const dirName of coreConfigDirs) {
      walkDirStrict(path.join(dataDir, dirName), `config/data/${dirName}`, "config", entries, skipped);
    }
  }

  if (includes.uploads) {
    walkDirStrict(path.join(dataDir, "uploads"), "uploads", "uploads", entries, skipped);
  }

  return { entries, skipped };
}

function createOutputPipeline(tmpPath, encryptionPassword) {
  const gzip = zlib.createGzip({ level: 6 });
  const archiveHash = crypto.createHash("sha256");
  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      archiveHash.update(chunk);
      cb(null, chunk);
    },
  });
  const out = fs.createWriteStream(tmpPath, { mode: 0o600 });

  if (!encryptionPassword) {
    const done = pipeline(gzip, hasher, out).then(() => archiveHash.digest("hex"));
    return { tarInput: gzip, done };
  }

  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = crypto.scryptSync(encryptionPassword, salt, 32, SCRYPT_PARAMS);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const envelope = new Transform({
    construct(cb) {
      this.push(Buffer.concat([ENCRYPTED_MAGIC, salt, iv]));
      cb();
    },
    transform(chunk, _enc, cb) {
      try {
        const enc = cipher.update(chunk);
        if (enc.length > 0) this.push(enc);
        cb();
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        const finalBuf = cipher.final();
        if (finalBuf.length > 0) this.push(finalBuf);
        this.push(cipher.getAuthTag());
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });
  const done = pipeline(gzip, envelope, hasher, out).then(() => archiveHash.digest("hex"));
  return { tarInput: gzip, done };
}

(async () => {
  const {
    sourceDb,
    target,
    scanSpec,
    encryptionPassword = "",
    appVersion = "",
    createdAt = Date.now(),
    includes = {},
  } = workerData;

  const rawDb = `${target}.tmp-db`;
  const tmpArchive = `${target}.tmp`;
  let result = { ok: true };

  try {
    fs.rmSync(rawDb, { force: true });
    fs.rmSync(tmpArchive, { force: true });

    // 1. 一致性 SQLite 快照与完整性校验
    const db = new DatabaseSync(sourceDb);
    db.exec("PRAGMA busy_timeout = 30000");
    db.prepare("VACUUM INTO ?").run(rawDb);
    db.close();

    const check = new DatabaseSync(rawDb, { readOnly: true });
    const ok = check.prepare("PRAGMA quick_check").get();
    check.close();
    if (Object.values(ok)[0] !== "ok") {
      throw new Error("备份校验没通过：" + JSON.stringify(ok));
    }

    // 2. 在 Worker 内扫描待备份文件（严格上报权限/磁盘错误）
    const { entries, skipped } = collectEntriesInWorker({ ...scanSpec, includes });

    // 3. 流式打包 DB + 备忘录 + 配置 + 可选附件 + manifest.json
    const { tarInput, done } = createOutputPipeline(tmpArchive, encryptionPassword);
    done.catch(() => {});

    const manifestFiles = [];
    const sections = { db: 0, memos: 0, config: 0, uploads: 0 };

    const dbFd = fs.openSync(rawDb, "r");
    try {
      const dbStat = fs.fstatSync(dbFd);
      const dbMeta = await addFromOpenFd(tarInput, "db/agent-loft.db", dbFd, dbStat);
      manifestFiles.push({ path: "db/agent-loft.db", section: "db", size: dbMeta.size, sha256: dbMeta.sha256 });
      sections.db += 1;
    } finally {
      fs.closeSync(dbFd);
    }

    for (const item of entries) {
      let fd;
      try {
        // 先 lstat 防符号链接，再 openSync 锁定 inode
        const lst = fs.lstatSync(item.sourcePath);
        if (!lst.isFile() || lst.isSymbolicLink()) continue;
        fd = fs.openSync(item.sourcePath, "r");
      } catch (err) {
        if (err && err.code === "ENOENT") {
          skipped.push({ path: item.archivePath, reason: "disappeared" });
          continue;
        }
        throw err;
      }

      // 一旦拿到 fd 并进入 addFromOpenFd，任何读取错误均向上抛出失败，绝不写出残缺 TAR
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) continue;
        const meta = await addFromOpenFd(tarInput, item.archivePath, fd, st);
        manifestFiles.push({
          path: item.archivePath,
          section: item.section,
          size: meta.size,
          sha256: meta.sha256,
        });
        if (Object.hasOwn(sections, item.section)) sections[item.section] += 1;
      } finally {
        fs.closeSync(fd);
      }
    }

    const manifest = {
      format: 2,
      createdAt,
      appVersion,
      encrypted: Boolean(encryptionPassword),
      includes,
      sections,
      fileCount: manifestFiles.length,
      files: manifestFiles,
      ...(skipped.length ? { skipped } : {}),
    };
    await addBuffer(tarInput, "manifest.json", Buffer.from(JSON.stringify(manifest, null, 2), "utf8"), createdAt);

    await writeChunk(tarInput, Buffer.alloc(1024, 0));
    tarInput.end();
    const archiveSha256 = await done;

    fs.renameSync(tmpArchive, target);
    result = {
      ok: true,
      sections,
      fileCount: manifestFiles.length,
      skippedCount: skipped.length,
      encrypted: Boolean(encryptionPassword),
      archiveSha256,
    };
  } catch (err) {
    fs.rmSync(tmpArchive, { force: true });
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    fs.rmSync(rawDb, { force: true });
  }

  parentPort.postMessage(result);
})();
