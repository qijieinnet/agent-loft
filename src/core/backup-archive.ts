// 流式 TAR 归档（USTAR + PAX 扩展头）与可选 AES-256-GCM 流式加密/解密。
// 零第三方依赖，内存占用恒定，支持任意长度 UTF-8 路径与大文件。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

export const ENCRYPTED_MAGIC = Buffer.from("ALBK01", "ascii");
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = ENCRYPTED_MAGIC.length + SALT_LEN + IV_LEN;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;

export function isSafeArchivePath(raw: string): boolean {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return false;
  const parts = raw.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const max = Math.pow(8, length - 1) - 1;
  const v = Math.max(0, Math.min(Math.floor(value), max));
  const str = v.toString(8).padStart(length - 1, "0");
  buf.write(str, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function finalizeHeader(header: Buffer): Buffer {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  const chk = sum.toString(8).padStart(6, "0");
  header.write(chk, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildHeader(name: string, size: number, mtimeSec: number, typeflag: string, mode = 0o600): Buffer {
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

function formatPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const line = `${len}${body}`;
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen === len) return Buffer.from(line, "utf8");
    len = byteLen;
  }
}

async function writeChunk(stream: Writable, chunk: Buffer): Promise<void> {
  if (!stream.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => { cleanup(); resolve(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const cleanup = () => {
        stream.off("drain", onDrain);
        stream.off("error", onError);
      };
      stream.once("drain", onDrain);
      stream.once("error", onError);
    });
  }
}

/** 流式 TAR 写入器（支持 PAX 长路径与大文件）。 */
export class TarWriter {
  constructor(private readonly out: Writable) {}

  private async writeEntryHeader(entryPath: string, size: number, mtimeMs: number, mode = 0o600): Promise<void> {
    if (!isSafeArchivePath(entryPath)) throw new Error(`归档路径非法: ${entryPath}`);
    const mtimeSec = Math.floor((mtimeMs || Date.now()) / 1000);
    const nameBuf = Buffer.from(entryPath, "utf8");
    const needsPax = nameBuf.length > 99 || /[^\x20-\x7e]/.test(entryPath) || size > 0o77777777777;
    if (needsPax) {
      const records: Buffer[] = [formatPaxRecord("path", entryPath)];
      if (size > 0o77777777777) records.push(formatPaxRecord("size", String(size)));
      const paxData = Buffer.concat(records);
      const paxName = `PaxHeader/${crypto.createHash("sha1").update(entryPath).digest("hex").slice(0, 16)}`;
      await writeChunk(this.out, buildHeader(paxName, paxData.length, mtimeSec, "x", 0o644));
      await writeChunk(this.out, paxData);
      const pad = (512 - (paxData.length % 512)) % 512;
      if (pad > 0) await writeChunk(this.out, Buffer.alloc(pad, 0));
    }
    const shortName = needsPax
      ? `entry-${crypto.createHash("sha1").update(entryPath).digest("hex").slice(0, 16)}`
      : entryPath;
    await writeChunk(this.out, buildHeader(shortName, needsPax && size > 0o77777777777 ? 0 : size, mtimeSec, "0", mode));
  }

  async addBuffer(entryPath: string, data: Buffer, mtimeMs = Date.now(), mode = 0o600): Promise<string> {
    await this.writeEntryHeader(entryPath, data.length, mtimeMs, mode);
    if (data.length > 0) await writeChunk(this.out, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) await writeChunk(this.out, Buffer.alloc(pad, 0));
    return crypto.createHash("sha256").update(data).digest("hex");
  }

  async addFile(entryPath: string, filePath: string, mtimeMs?: number, mode = 0o600): Promise<{ size: number; sha256: string }> {
    const st = fs.statSync(filePath);
    const expectedSize = st.size;
    await this.writeEntryHeader(entryPath, expectedSize, mtimeMs ?? st.mtimeMs, mode);
    const hash = crypto.createHash("sha256");
    let written = 0;
    const reader = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    for await (const chunk of reader) {
      const buf = chunk as Buffer;
      if (written + buf.length > expectedSize) {
        reader.destroy();
        throw new Error(`文件在备份期间变大: ${entryPath}`);
      }
      hash.update(buf);
      written += buf.length;
      await writeChunk(this.out, buf);
    }
    if (written !== expectedSize) {
      // 文件在读取期间缩短：用 0 补足 tar 块边界会破坏内容，直接判失败以保证快照一致性
      throw new Error(`文件在备份期间发生变化: ${entryPath}`);
    }
    const pad = (512 - (expectedSize % 512)) % 512;
    if (pad > 0) await writeChunk(this.out, Buffer.alloc(pad, 0));
    return { size: expectedSize, sha256: hash.digest("hex") };
  }

  async finish(): Promise<void> {
    await writeChunk(this.out, Buffer.alloc(1024, 0));
    await new Promise<void>((resolve, reject) => {
      this.out.once("error", reject);
      this.out.end(resolve);
    });
  }
}

function parseOctal(buf: Buffer, offset: number, length: number): number {
  const raw = buf.subarray(offset, offset + length).toString("ascii").replace(/\0.*$/, "").trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error("TAR 头八进制字段损坏");
  return parseInt(raw, 8);
}

function verifyTarChecksum(header: Buffer): void {
  const stored = parseOctal(header, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsignedSum += b;
    signedSum += b >= 128 ? b - 256 : b;
  }
  if (stored !== unsignedSum && stored !== signedSum) {
    throw new Error("TAR 头部校验和验证失败");
  }
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) break;
    const len = parseInt(buf.subarray(pos, sp).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) break;
    const line = buf.subarray(sp + 1, pos + len - 1).toString("utf8");
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
    pos += len;
  }
  return out;
}

function isZeroBlock(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) if (buf[i] !== 0) return false;
  return true;
}

class AsyncByteReader {
  private readonly iter: AsyncIterator<Buffer>;
  private chunks: Buffer[] = [];
  private buffered = 0;
  private ended = false;

  constructor(stream: Readable) {
    this.iter = stream[Symbol.asyncIterator]();
  }

  private async pull(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.iter.next();
    if (next.done) {
      this.ended = true;
      return false;
    }
    const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    if (buf.length > 0) {
      this.chunks.push(buf);
      this.buffered += buf.length;
    }
    return true;
  }

  async readExact(n: number): Promise<Buffer | null> {
    while (this.buffered < n) {
      if (!(await this.pull())) break;
    }
    if (this.buffered === 0) return null;
    if (this.buffered < n) throw new Error("TAR 归档截断或损坏");
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = this.chunks[0]!;
      const take = Math.min(head.length, n - offset);
      head.copy(out, offset, 0, take);
      offset += take;
      this.buffered -= take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    return out;
  }

  async pipeExact(n: number, onChunk: (chunk: Buffer) => Promise<void> | void): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      while (this.buffered === 0) {
        if (!(await this.pull())) throw new Error("TAR 归档截断或损坏");
      }
      const head = this.chunks[0]!;
      const take = Math.min(head.length, remaining);
      let slice: Buffer;
      if (take === head.length) {
        this.chunks.shift();
        slice = head;
      } else {
        this.chunks[0] = head.subarray(take);
        slice = head.subarray(0, take);
      }
      this.buffered -= take;
      remaining -= take;
      await onChunk(slice);
    }
  }

  async drainToEnd(): Promise<void> {
    this.chunks = [];
    this.buffered = 0;
    while (await this.pull()) {
      this.chunks = [];
      this.buffered = 0;
    }
  }
}

export type TarEntryMeta = {
  path: string;
  size: number;
  mtimeMs: number;
  type: "file" | "dir";
};

/** 流式遍历 TAR 中的条目；回调可选择直接消费或落盘，不把大文件读爆内存。 */
export async function readTarStream(
  stream: Readable,
  onEntry: (
    meta: TarEntryMeta,
    readBody: (onChunk: (chunk: Buffer) => Promise<void> | void) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const reader = new AsyncByteReader(stream);
  let pax: Record<string, string> | null = null;
  let sawEndMarker = false;
  while (true) {
    const header = await reader.readExact(512);
    if (!header) break;
    if (isZeroBlock(header)) {
      sawEndMarker = true;
      break;
    }
    verifyTarChecksum(header);
    const typeflag = String.fromCharCode(header[156] || 0x30);
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const rawSize = parseOctal(header, 124, 12);
    const mtimeMs = parseOctal(header, 136, 12) * 1000;
    const pad = (size: number) => (512 - (size % 512)) % 512;

    if (typeflag === "x") {
      const data = rawSize > 0 ? (await reader.readExact(rawSize))! : Buffer.alloc(0);
      const p = pad(rawSize);
      if (p > 0) await reader.readExact(p);
      pax = { ...(pax ?? {}), ...parsePaxRecords(data) };
      continue;
    }

    const fullName = pax?.path ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    const size = pax?.size ? Number(pax.size) : rawSize;
    pax = null;

    if (!Number.isFinite(size) || size < 0) throw new Error("TAR 条目大小非法");

    const normalized = fullName.replace(/\/+$/, "");
    const isDir = typeflag === "5" || fullName.endsWith("/");
    let consumed = false;

    const readBody = async (onChunk: (chunk: Buffer) => Promise<void> | void) => {
      if (consumed) throw new Error("TAR 条目体不能重复读取");
      consumed = true;
      if (size > 0) await reader.pipeExact(size, onChunk);
      const p = pad(size);
      if (p > 0) await reader.readExact(p);
    };

    if (typeflag === "0" || typeflag === "\0" || isDir) {
      if (!isSafeArchivePath(normalized)) throw new Error(`TAR 包含不安全路径: ${fullName}`);
      await onEntry({ path: normalized, size, mtimeMs, type: isDir ? "dir" : "file" }, readBody);
    }

    if (!consumed) {
      await readBody(() => {});
    }
  }
  // 必须把上游流完整读完到真正的 end 事件，确保 gzip CRC32/ISIZE 与 AES-GCM AuthTag 全部校验完成
  await reader.drainToEnd();
  if (!sawEndMarker) {
    throw new Error("TAR 归档缺少结束标记或已截断");
  }
}

export function isEncryptedBackupFile(filePath: string): boolean {
  const fd = fs.openSync(filePath, "r");
  try {
    const head = Buffer.alloc(ENCRYPTED_MAGIC.length);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return n === ENCRYPTED_MAGIC.length && head.equals(ENCRYPTED_MAGIC);
  } finally {
    fs.closeSync(fd);
  }
}

/** 打开归档为解压缩后的 TAR 可读流（自动检测是否加密）。 */
export function openBackupTarStream(filePath: string, password?: string): { stream: Readable; encrypted: boolean } {
  const encrypted = isEncryptedBackupFile(filePath);
  const gunzip = zlib.createGunzip();

  if (!encrypted) {
    const src = fs.createReadStream(filePath);
    src.on("error", (err) => gunzip.destroy(err));
    src.pipe(gunzip);
    return { stream: gunzip, encrypted: false };
  }

  if (!password) {
    throw new Error("此备份文件已加密，请提供解密口令");
  }
  const stat = fs.statSync(filePath);
  if (stat.size < HEADER_LEN + TAG_LEN) {
    throw new Error("加密备份文件已损坏或截断");
  }
  const fd = fs.openSync(filePath, "r");
  const header = Buffer.alloc(HEADER_LEN);
  const authTag = Buffer.alloc(TAG_LEN);
  try {
    fs.readSync(fd, header, 0, HEADER_LEN, 0);
    fs.readSync(fd, authTag, 0, TAG_LEN, stat.size - TAG_LEN);
  } finally {
    fs.closeSync(fd);
  }
  const salt = header.subarray(ENCRYPTED_MAGIC.length, ENCRYPTED_MAGIC.length + SALT_LEN);
  const iv = header.subarray(ENCRYPTED_MAGIC.length + SALT_LEN, HEADER_LEN);
  const key = crypto.scryptSync(password, salt, 32, SCRYPT_PARAMS);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  const cipherEnd = stat.size - TAG_LEN - 1;
  const src = cipherEnd >= HEADER_LEN
    ? fs.createReadStream(filePath, { start: HEADER_LEN, end: cipherEnd })
    : Readable.from([]);

  src.on("error", (err: Error) => decipher.destroy(err));
  decipher.on("error", () => gunzip.destroy(new Error("备份解密失败：口令错误或文件已损坏")));
  src.pipe(decipher).pipe(gunzip);
  return { stream: gunzip, encrypted: true };
}

/** 创建一个流式写入目标文件的加密/明文 gzip 输出流。调用方把 TAR 数据写入 `tarInput`，然后等待 `done`。 */
export function createBackupWritePipeline(
  targetPath: string,
  encryptionPassword?: string,
): { tarInput: Writable; done: Promise<void> } {
  const gzip = zlib.createGzip({ level: 6 });

  if (!encryptionPassword) {
    const out = fs.createWriteStream(targetPath, { mode: 0o600 });
    const done = pipeline(gzip, out);
    return { tarInput: gzip, done };
  }

  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = crypto.scryptSync(encryptionPassword, salt, 32, SCRYPT_PARAMS);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const out = fs.createWriteStream(targetPath, { mode: 0o600 });

  const envelope = new Transform({
    construct(cb) {
      this.push(Buffer.concat([ENCRYPTED_MAGIC, salt, iv]));
      cb();
    },
    transform(chunk, _enc, cb) {
      try {
        const encrypted = cipher.update(chunk as Buffer);
        if (encrypted.length > 0) this.push(encrypted);
        cb();
      } catch (err) {
        cb(err instanceof Error ? err : new Error(String(err)));
      }
    },
    flush(cb) {
      try {
        const finalBuf = cipher.final();
        if (finalBuf.length > 0) this.push(finalBuf);
        this.push(cipher.getAuthTag());
        cb();
      } catch (err) {
        cb(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });

  const done = pipeline(gzip, envelope, out);
  return { tarInput: gzip, done };
}

/** 快捷辅助：从备份归档中提取全部条目到目标目录（或仅返回 manifest）。 */
export async function extractBackupArchive(
  archivePath: string,
  destDir: string,
  opts: { password?: string; filter?: (entryPath: string) => boolean } = {},
): Promise<{ files: string[]; encrypted: boolean }> {
  const { stream, encrypted } = openBackupTarStream(archivePath, opts.password);
  const files: string[] = [];
  await readTarStream(stream, async (meta, readBody) => {
    if (meta.type !== "file") return;
    if (opts.filter && !opts.filter(meta.path)) return;
    const outPath = path.resolve(destDir, ...meta.path.split("/"));
    const resolvedRoot = path.resolve(destDir);
    if (outPath !== resolvedRoot && !outPath.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`解压目标越界: ${meta.path}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
    const ws = fs.createWriteStream(outPath, { mode: 0o600 });
    try {
      await readBody((chunk) => writeChunk(ws, chunk));
      await new Promise<void>((resolve, reject) => {
        ws.once("error", reject);
        ws.end(resolve);
      });
    } catch (err) {
      ws.destroy();
      fs.rmSync(outPath, { force: true });
      throw err;
    }
    files.push(meta.path);
  });
  return { files, encrypted };
}
