import { readFileSync, renameSync } from "node:fs";
// Local directories, WebDAV collections, and S3 prefixes all expose one directory level at a time.
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import { isIP } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import ipaddr from "ipaddr.js";
import { DOMParser } from "@xmldom/xmldom";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@smithy/core/checksum";
import { HttpRequest } from "@smithy/core/protocols";
import { localMemoDir, validMemoPath, type MemoSource } from "../../core/memo-sources.js";
import { HttpError } from "./http.js";

export const TEXT_LIMIT = 2 * 1024 * 1024;
export const IMAGE_LIMIT = 12 * 1024 * 1024;
export const editable = (filePath: string) => /\.(?:md|markdown|txt|json|ya?ml|toml|ini|csv|tsv|log|css|js|ts|xml|html)$/i.test(filePath);
const encode = (filePath: string) => filePath.split("/").map(s => encodeURIComponent(s).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())).join("/");
type Reply = { status: number; body: Buffer; etag?: string; contentType?: string };
export type MemoListEntry = { name: string; directory: boolean; etag?: string; mtime?: number; size?: number; fingerprint?: string };

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 });

const conflict = () => new HttpError(409, "文件已存在或已被其他设备修改。请保留草稿并重新打开远端版本。");
function checked(r: Reply) {
  if (r.status === 412 || r.status === 409) throw conflict();
  if (r.status < 200 || r.status >= 300) throw new HttpError(r.status === 404 ? 404 : 502, `存储服务返回 HTTP ${r.status}，请检查地址、凭据和目录权限`);
  return r;
}
function sha256Version(bytes: Buffer) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}
function revision(r: Reply) {
  return r.etag && /^"[^"\r\n]*"$/.test(r.etag) ? r.etag : sha256Version(r.body);
}

function makeFingerprint(rawEtag?: string | null, mtime?: number, size?: number): string | undefined {
  const cleaned = rawEtag?.trim();
  const parts = [cleaned || "", mtime ? String(mtime) : "", size !== undefined ? String(size) : ""].filter(Boolean);
  return parts.length ? parts.join("|") : undefined;
}

function xml(r: Reply, root: string) {
  const value = checked(r).body.toString("utf8");
  if (/<!DOCTYPE/i.test(value)) throw new HttpError(502, "目录响应包含不支持的 XML 声明");
  try {
    const doc = new DOMParser().parseFromString(value, "application/xml");
    if (doc.documentElement?.localName === root) return doc.documentElement;
  } catch { /* generic error without remote response content */ }
  throw new HttpError(502, "存储服务没有返回有效的目录列表");
}

export class MemoStorage {
  constructor(
    readonly source: MemoSource,
    private readonly allowPrivate: boolean,
    private readonly ownerId?: string,
  ) {}

  private localRoot(): string {
    if (!this.ownerId) throw new HttpError(500, "缺少本地笔记库所属账号");
    return path.resolve(localMemoDir(this.ownerId, this.source.id));
  }

  private localPath(rel: string): string {
    const root = this.localRoot();
    if (!rel) return root;
    if (!validMemoPath(rel)) throw new HttpError(400, "笔记路径无效");
    const full = path.resolve(root, ...rel.split("/"));
    if (full !== root && !full.startsWith(root + path.sep)) throw new HttpError(400, "笔记路径无效");
    return full;
  }

  objectURL(filePath: string, listing = false) {
    if (this.source.kind === "local") {
      return new URL(`http://local.memo/${encodeURIComponent(this.ownerId ?? "")}/${encodeURIComponent(this.source.id)}/${encode(filePath)}`);
    }
    const { kind, bucket, prefix, endpoint } = this.source;
    const url = new URL(endpoint);
    if (kind === "s3") url.pathname += bucket + "/" + (listing ? "" : encode([prefix, filePath].filter(Boolean).join("/")));
    else url.pathname += encode(filePath);
    return url;
  }

  private async request(method: string, url: URL, headers: Record<string, string> = {}, body?: Buffer, limit = TEXT_LIMIT): Promise<Reply> {
    const { kind, username, secret, region } = this.source;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    try {
      // Pin the resolved public address for member connections (including literal IPs).
      let address: string | undefined;
      let family: 4 | 6 | undefined;
      if (!this.allowPrivate) {
        address = isIP(host) ? host : (await dns.lookup(host)).address;
        if (ipaddr.process(address).range() !== "unicast") throw new HttpError(403, "内网存储地址需要使用管理员账号连接");
        family = isIP(address) === 6 ? 6 : 4;
      }
      headers = { ...headers, host: url.host };
      if (body) headers["content-length"] = String(body.length);
      if (kind === "s3") {
        const signer = new SignatureV4({ service: "s3", region, sha256: Sha256, uriEscapePath: false, credentials: { accessKeyId: username, secretAccessKey: secret } });
        const request = new HttpRequest({ method, protocol: url.protocol, hostname: host, path: url.pathname, headers, query: Object.fromEntries(url.searchParams), body });
        headers = (await signer.sign(request)).headers;
      } else if (username || secret) headers.authorization = "Basic " + Buffer.from(username + ":" + secret).toString("base64");
      return await new Promise<Reply>((resolve, reject) => {
        const isHttps = url.protocol === "https:";
        const client = isHttps ? https : http;
        const reqOptions: https.RequestOptions = {
          method,
          headers,
          agent: address ? false : (isHttps ? httpsAgent : httpAgent),
          signal: AbortSignal.timeout(30_000),
          ...(address ? { hostname: address, family, servername: isIP(host) ? undefined : host } : {}),
        };
        const req = client.request(url, reqOptions, async res => {
          try {
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of res) {
              size += chunk.length;
              if (size > limit) throw new HttpError(413, "文件或目录超出预览大小限制");
              chunks.push(chunk);
            }
            resolve({ body: Buffer.concat(chunks), status: res.statusCode ?? 502, etag: res.headers.etag, contentType: res.headers["content-type"] });
          } catch (err) { res.destroy(); reject(err); }
        });
        req.on("error", reject);
        req.end(body);
      });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "无法连接存储服务，请检查地址、网络和 TLS 证书");
    }
  }

  async list(dir: string, cursor = ""): Promise<{ entries: MemoListEntry[]; next: string }> {
    const entries: MemoListEntry[] = [];
    const add = (name: string, directory: boolean, rawEtag?: string | null, mtime?: number, size?: number) => {
      if (!name.includes("/") && validMemoPath(name)) {
        const etag = rawEtag && /^"[^"\r\n]*"$/.test(rawEtag) ? rawEtag : undefined;
        const fingerprint = directory ? undefined : makeFingerprint(rawEtag, mtime, size);
        entries.push({
          name,
          directory,
          ...(etag ? { etag } : {}),
          ...(mtime && Number.isFinite(mtime) ? { mtime } : {}),
          ...(size !== undefined && Number.isFinite(size) ? { size } : {}),
          ...(fingerprint ? { fingerprint } : {}),
        });
      }
    };
    if (this.source.kind === "local") {
      const full = this.localPath(dir);
      await fs.mkdir(this.localRoot(), { recursive: true, mode: 0o700 });
      let dirents;
      try {
        dirents = await fs.readdir(full, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (!dir) return { entries: [], next: "" };
          throw new HttpError(404, "目录不存在");
        }
        throw new HttpError(502, "读取本地目录失败");
      }
      for (const item of dirents) {
        if (item.isSymbolicLink() || item.name.endsWith(".tmp")) continue;
        if (!item.isDirectory() && !item.isFile()) continue;
        const childPath = path.join(full, item.name);
        try {
          const st = await fs.lstat(childPath);
          if (st.isSymbolicLink()) continue;
          const mtime = Math.floor(st.mtimeMs);
          add(item.name, st.isDirectory(), undefined, mtime, st.isDirectory() ? undefined : st.size);
        } catch { /* disappeared concurrently */ }
      }
      return {
        entries: entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, "zh-CN", { numeric: true })),
        next: "",
      };
    }
    let next = "";
    if (this.source.kind === "s3") {
      const url = this.objectURL("", true);
      const prefix = [this.source.prefix, dir].filter(Boolean).map(s => s + "/").join("");
      url.search = new URLSearchParams({ "list-type": "2", delimiter: "/", prefix, ...(cursor ? { "continuation-token": cursor } : {}) }).toString().replace(/\+/g, "%20");
      const root = xml(await this.request("GET", url), "ListBucketResult");
      for (const [tag, key, directory] of [["Contents", "Key", false], ["CommonPrefixes", "Prefix", true]] as const) {
        for (const el of Array.from(root.getElementsByTagNameNS("*", tag))) {
          const val = el.getElementsByTagNameNS("*", key)[0]?.textContent;
          if (!val?.startsWith(prefix)) continue;
          const rawEtag = directory ? undefined : el.getElementsByTagNameNS("*", "ETag")[0]?.textContent;
          const lm = directory ? undefined : el.getElementsByTagNameNS("*", "LastModified")[0]?.textContent;
          const sz = directory ? undefined : el.getElementsByTagNameNS("*", "Size")[0]?.textContent;
          const mtime = lm ? Date.parse(lm) : undefined;
          const size = sz !== undefined && sz !== null && sz !== "" ? Number(sz) : undefined;
          add(val.slice(prefix.length).replace(/\/$/, ""), directory, rawEtag, Number.isFinite(mtime) ? mtime : undefined, Number.isFinite(size) ? size : undefined);
        }
      }
      next = root.getElementsByTagNameNS("*", "NextContinuationToken")[0]?.textContent ?? "";
    } else {
      const url = this.objectURL(dir ? dir + "/" : "");
      const propBody = '<propfind xmlns="DAV:"><prop><resourcetype/><getetag/><getlastmodified/><getcontentlength/></prop></propfind>';
      const r = await this.request("PROPFIND", url, { depth: "1", "content-type": "application/xml" }, Buffer.from(propBody));
      const root = xml(r, "multistatus");
      const base = decodeURIComponent(url.pathname);
      for (const item of Array.from(root.getElementsByTagNameNS("DAV:", "response"))) {
        const href = item.getElementsByTagNameNS("DAV:", "href")[0]?.textContent;
        if (!href) continue;
        const child = new URL(href, url);
        const childPath = decodeURIComponent(child.pathname);
        if (child.origin === url.origin && childPath.startsWith(base)) {
          const isDir = item.getElementsByTagNameNS("DAV:", "collection").length > 0;
          const rawEtag = item.getElementsByTagNameNS("DAV:", "getetag")[0]?.textContent;
          const lm = item.getElementsByTagNameNS("DAV:", "getlastmodified")[0]?.textContent;
          const cl = item.getElementsByTagNameNS("DAV:", "getcontentlength")[0]?.textContent;
          const mtime = lm ? Date.parse(lm) : undefined;
          const size = !isDir && cl ? Number(cl) : undefined;
          add(childPath.slice(base.length).replace(/\/$/, ""), isDir, rawEtag, Number.isFinite(mtime) ? mtime : undefined, Number.isFinite(size) ? size : undefined);
        }
      }
    }
    return { entries: entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, "zh-CN", { numeric: true })), next };
  }

  async read(filePath: string, limit = TEXT_LIMIT): Promise<{ bytes: Buffer; version: string; mtime?: number }> {
    if (this.source.kind === "local") {
      const full = this.localPath(filePath);
      let st;
      try { st = await fs.lstat(full); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "文件不存在");
        throw new HttpError(502, "读取本地文件失败");
      }
      if (!st.isFile() || st.isSymbolicLink()) throw new HttpError(404, "文件不存在");
      if (st.size > limit) throw new HttpError(413, "文件超出预览大小限制");
      const bytes = await fs.readFile(full);
      if (bytes.length > limit) throw new HttpError(413, "文件超出预览大小限制");
      return { bytes, version: sha256Version(bytes), mtime: Math.floor(st.mtimeMs) };
    }
    const r = checked(await this.request("GET", this.objectURL(filePath), {}, undefined, limit));
    return { bytes: r.body, version: revision(r) };
  }

  async readText(filePath: string) {
    const { bytes, version, mtime } = await this.read(filePath);
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new HttpError(415, "仅支持 UTF-8 文本"); }
    if (text.includes("\0")) throw new HttpError(415, "此文件包含二进制数据");
    return { text, version, mtime };
  }

  async put(filePath: string, bytes: Buffer, type: string, version: string | null, beforeReplace?: (bytes: Buffer) => void) {
    if (this.source.kind === "local") {
      const full = this.localPath(filePath);
      await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
      let existing: Buffer | null = null;
      try {
        const st = await fs.lstat(full);
        if (st.isDirectory() || st.isSymbolicLink()) throw conflict();
        existing = await fs.readFile(full);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new HttpError(502, "读取本地文件失败");
      }
      if (version === null) {
        if (existing !== null) throw conflict();
      } else {
        if (existing === null) throw conflict();
        const currentVersion = sha256Version(existing);
        if (existing.equals(bytes)) return currentVersion;
        if (currentVersion !== version) throw conflict();
        beforeReplace?.(existing);
      }
      const tmp = `${full}.${randomUUID()}.tmp`;
      await fs.writeFile(tmp, bytes, { mode: 0o600 });
      try {
        // A sync pull can run while the temporary file is being written. Compare
        // and rename without yielding, just like the local sync writer.
        let current: Buffer | null = null;
        try { current = readFileSync(full); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        if (existing ? !current?.equals(existing) : current !== null) throw conflict();
        renameSync(tmp, full);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      return sha256Version(bytes);
    }
    const headers: Record<string, string> = { "content-type": type };
    if (version === null) headers["if-none-match"] = "*";
    else {
      const hashed = /^sha256:[a-f0-9]{64}$/.test(version);
      if (!hashed && !/^"[^"\r\n]*"$/.test(version)) throw new HttpError(400, "文件版本无效");
      const current = await this.request("GET", this.objectURL(filePath));
      if (current.status === 404) throw conflict();
      checked(current);
      const currentVersion = revision(current);
      // A retry after a lost PUT response can acknowledge an already committed edit.
      if (current.body.equals(bytes)) return currentVersion;
      if ((hashed ? revision({ ...current, etag: undefined }) : currentVersion) !== version) throw conflict();
      if (currentVersion === current.etag) headers["if-match"] = currentVersion;
      beforeReplace?.(current.body);
    }
    const result = checked(await this.request("PUT", this.objectURL(filePath), headers, bytes));
    return revision({ ...result, body: bytes });
  }

  async deleteFile(filePath: string, check: () => unknown) {
    if (this.source.kind === "local") {
      const full = this.localPath(filePath);
      let st;
      try { st = await fs.lstat(full); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "文件不存在");
        throw new HttpError(502, "删除本地文件失败");
      }
      if (!st.isFile() || st.isSymbolicLink()) throw new HttpError(404, "文件不存在");
      check();
      await fs.unlink(full);
      return;
    }
    check();
    checked(await this.request("DELETE", this.objectURL(filePath)));
  }

  async moveFile(from: string, to: string, check: () => unknown) {
    if (this.source.kind === "local") {
      const src = this.localPath(from), dst = this.localPath(to);
      let srcStat;
      try { srcStat = await fs.lstat(src); }
      catch { throw new HttpError(404, "文件已移动或不存在"); }
      if (!srcStat.isFile() || srcStat.isSymbolicLink()) throw new HttpError(404, "文件已移动或不存在");
      try { await fs.lstat(dst); throw conflict(); }
      catch (err) {
        if (err instanceof HttpError) throw err;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      check();
      await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
      await fs.rename(src, dst);
      return;
    }
    const original = this.objectURL(from), target = this.objectURL(to);
    const parent = from.split("/").slice(0, -1).join("/");
    const name = from.split("/").pop();
    let cursor = "", matched: MemoListEntry | undefined;
    const seen = new Set<string>();
    do {
      if (seen.has(cursor)) throw new HttpError(502, "目录分页重复");
      seen.add(cursor);
      const page = await this.list(parent, cursor);
      matched = page.entries.find(entry => entry.name === name && !entry.directory);
      cursor = page.next;
    } while (!matched && cursor);
    if (!matched) throw new HttpError(404, "文件已移动或不存在");
    check();
    if (this.source.kind === "webdav") {
      checked(await this.request("MOVE", original, { destination: target.href, overwrite: "F" }));
      return;
    }
    // Use S3 server-side CopyObject for large files (> IMAGE_LIMIT); keep verified GET+PUT for smaller files so S3 clones without CopyObject still work.
    if (matched.size !== undefined && matched.size > IMAGE_LIMIT) {
      const srcKey = [this.source.prefix, from].filter(Boolean).join("/");
      const copySource = `/${this.source.bucket}/${encode(srcKey)}`;
      checked(await this.request("PUT", target, { "x-amz-copy-source": copySource, "if-none-match": "*" }));
      try { check(); checked(await this.request("DELETE", original, matched.etag ? { "if-match": matched.etag } : {})); }
      catch { throw new HttpError(409, "目标副本已建立，原文件移除未确认，请刷新目录核对两处文件"); }
      return;
    }
    const file = checked(await this.request("GET", original, {}, undefined, IMAGE_LIMIT));
    if (!file.etag || !/^"[^"\r\n]*"$/.test(file.etag)) throw new HttpError(409, "存储未提供可校验的版本，无法移动文件");
    check();
    checked(await this.request("PUT", target, { "if-none-match": "*", "content-type": file.contentType ?? "application/octet-stream" }, file.body));
    try { check(); checked(await this.request("DELETE", original, { "if-match": file.etag })); }
    catch { throw new HttpError(409, "目标副本已建立，原文件移除未确认，请刷新目录核对两处文件"); }
  }

  private async listAllUnder(dir: string): Promise<{ files: string[]; dirs: string[] }> {
    const files: string[] = [];
    const dirs: string[] = [];
    const queue = [dir];
    for (const currentDir of queue) {
      let cursor = "";
      const seen = new Set<string>();
      do {
        if (seen.has(cursor)) throw new HttpError(502, "目录分页重复");
        seen.add(cursor);
        const page = await this.list(currentDir, cursor);
        for (const entry of page.entries) {
          const child = currentDir ? `${currentDir}/${entry.name}` : entry.name;
          if (entry.directory) {
            dirs.push(child);
            queue.push(child);
          } else {
            files.push(child);
          }
        }
        cursor = page.next;
      } while (cursor);
    }
    return { files, dirs };
  }

  async moveFolder(from: string, to: string, check: () => unknown): Promise<string[]> {
    if (to === from || to.startsWith(from + "/")) throw new HttpError(400, "不能将文件夹移动到自身或其子目录下");
    if (this.source.kind === "local") {
      const src = this.localPath(from), dst = this.localPath(to);
      let st;
      try { st = await fs.lstat(src); }
      catch { throw new HttpError(404, "文件夹不存在"); }
      if (!st.isDirectory() || st.isSymbolicLink()) throw new HttpError(404, "文件夹不存在");
      try { await fs.lstat(dst); throw conflict(); }
      catch (err) {
        if (err instanceof HttpError) throw err;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const { files } = await this.listAllUnder(from);
      check();
      await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
      await fs.rename(src, dst);
      return files;
    }
    const { files, dirs } = await this.listAllUnder(from);
    check();
    if (this.source.kind === "webdav") {
      const original = this.objectURL(from + "/"), target = this.objectURL(to + "/");
      checked(await this.request("MOVE", original, { destination: target.href, overwrite: "F" }));
      return files;
    }
    // S3: create target marker, move every child file and directory marker, then delete old markers.
    await this.mkdir(to, false);
    for (const d of dirs) {
      check();
      await this.mkdir(to + "/" + d.slice(from.length + 1), true);
    }
    for (const f of files) {
      check();
      await this.moveFile(f, to + "/" + f.slice(from.length + 1), check);
    }
    for (const d of [...dirs].reverse()) {
      await this.request("DELETE", this.objectURL(d + "/")).catch(() => {});
    }
    await this.request("DELETE", this.objectURL(from + "/")).catch(() => {});
    return files;
  }

  async deleteFolder(dir: string, check: () => unknown): Promise<string[]> {
    if (this.source.kind === "local") {
      const full = this.localPath(dir);
      let st;
      try { st = await fs.lstat(full); }
      catch { throw new HttpError(404, "文件夹不存在"); }
      if (!st.isDirectory() || st.isSymbolicLink()) throw new HttpError(404, "文件夹不存在");
      const { files } = await this.listAllUnder(dir);
      check();
      await fs.rm(full, { recursive: true, force: true });
      return files;
    }
    const { files, dirs } = await this.listAllUnder(dir);
    check();
    if (this.source.kind === "webdav") {
      checked(await this.request("DELETE", this.objectURL(dir + "/")));
      return files;
    }
    for (const f of files) {
      check();
      await this.deleteFile(f, check);
    }
    for (const d of [...dirs].reverse()) {
      await this.request("DELETE", this.objectURL(d + "/")).catch(() => {});
    }
    await this.request("DELETE", this.objectURL(dir + "/")).catch(() => {});
    return files;
  }

  async mkdir(dirPath: string, existingOK = false) {
    if (this.source.kind === "local") {
      const full = this.localPath(dirPath);
      try {
        const st = await fs.lstat(full);
        if (st.isDirectory() && existingOK) return;
        throw conflict();
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      await fs.mkdir(full, { recursive: existingOK, mode: 0o700 });
      return;
    }
    if (this.source.kind === "s3") {
      try { await this.put(dirPath + "/", Buffer.alloc(0), "application/x-directory", null); }
      catch (err) { if (!(existingOK && err instanceof HttpError && err.status === 409)) throw err; }
    } else {
      const r = await this.request("MKCOL", this.objectURL(dirPath + "/"));
      if (r.status === 405 && existingOK) return; // PUT of the child verifies the collection.
      checked(r);
    }
  }
}
