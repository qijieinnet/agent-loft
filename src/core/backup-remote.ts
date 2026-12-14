// 全量备份的 WebDAV / S3 远端同步客户端：流式上传、S3 分片上传、目录列举、远端轮转清理、连通性测试。
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { DOMParser } from "@xmldom/xmldom";
import { Sha256 } from "@smithy/core/checksum";
import { HttpRequest } from "@smithy/core/protocols";
import { SignatureV4 } from "@smithy/signature-v4";
import type { BackupRemoteTarget } from "./backup-config.js";

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_MULTIPART_THRESHOLD = 50 * 1024 * 1024;
const DEFAULT_PART_SIZE = 8 * 1024 * 1024;
const MAX_XML_BYTES = 8 * 1024 * 1024;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 2 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 2 });

export type RemoteBackupEntry = {
  name: string;
  size?: number;
  mtime?: number;
};

export type UploadOptions = {
  multipartThreshold?: number;
  partSize?: number;
  retries?: number;
  retryDelayMs?: number;
  idleTimeoutMs?: number;
};

export type TestTargetResult = {
  ok: true;
  remoteCount: number;
  writable: boolean;
  latencyMs: number;
};

const encodeSegment = (segment: string) =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

const encodePath = (filePath: string) =>
  filePath
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeSegment)
    .join("/");

/** 严格识别 agent-loft 备份归档文件名（绝不误伤用户同目录下的其他文件）。 */
export function isBackupArchiveName(name: string): boolean {
  return (
    /^agent-loft-backup-\d{4}-\d{2}-\d{2}\.tar\.gz(?:\.enc)?$/.test(name) ||
    /^agent-loft-\d{4}-\d{2}-\d{2}\.db\.gz$/.test(name)
  );
}

export async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("error", reject);
    rs.on("end", () => resolve(hash.digest("hex")));
  });
}

function shouldUseVirtualHost(target: BackupRemoteTarget, url: URL): boolean {
  if (target.pathStyle === "virtual") return true;
  if (target.pathStyle === "path") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host) || host === "localhost" || url.port || target.bucket.includes(".")) return false;
  return (
    /(?:^|\.)amazonaws\.com$/.test(host) ||
    /(?:^|\.)aliyuncs\.com$/.test(host) ||
    /(?:^|\.)myqcloud\.com$/.test(host) ||
    /(?:^|\.)myhuaweicloud\.com$/.test(host)
  );
}

function buildS3Url(
  target: BackupRemoteTarget,
  relKey: string,
  query: Record<string, string> = {},
  bucketRoot = false,
): URL {
  const url = new URL(target.endpoint);
  const fullKey = bucketRoot ? "" : [target.prefix, relKey].filter(Boolean).join("/");
  const encodedKey = encodePath(fullKey);
  if (shouldUseVirtualHost(target, url)) {
    const prefixHost = `${target.bucket}.`;
    if (!url.hostname.toLowerCase().startsWith(prefixHost.toLowerCase())) {
      url.hostname = `${target.bucket}.${url.hostname}`;
    }
    url.pathname = "/" + encodedKey;
  } else {
    const base = url.pathname.replace(/\/*$/, "");
    url.pathname = encodedKey
      ? `${base}/${encodeSegment(target.bucket)}/${encodedKey}`
      : `${base}/${encodeSegment(target.bucket)}/`;
  }
  const keys = Object.keys(query).sort();
  if (keys.length > 0) {
    url.search = keys
      .map((k) => (query[k] === "" ? encodeSegment(k) : `${encodeSegment(k)}=${encodeSegment(query[k]!)}`))
      .join("&");
  }
  return url;
}

function buildWebdavUrl(target: BackupRemoteTarget, relPath: string, asDir = false): URL {
  const url = new URL(target.endpoint);
  const combined = [target.prefix, relPath].filter(Boolean).join("/");
  const encoded = encodePath(combined);
  const base = url.pathname.replace(/\/*$/, "");
  url.pathname = encoded ? `${base}/${encoded}${asDir ? "/" : ""}` : `${base}/`;
  return url;
}

type RawReply = {
  status: number;
  body: Buffer;
  headers: http.IncomingHttpHeaders;
};

async function sendRequest(
  target: BackupRemoteTarget,
  method: string,
  url: URL,
  opts: {
    headers?: Record<string, string>;
    body?: Buffer | fs.ReadStream;
    contentLength?: number;
    payloadSha256?: string;
    idleTimeoutMs?: number;
  } = {},
): Promise<RawReply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}), host: url.host };
  if (opts.contentLength !== undefined) {
    headers["content-length"] = String(opts.contentLength);
  } else if (Buffer.isBuffer(opts.body)) {
    headers["content-length"] = String(opts.body.length);
  }

  if (target.kind === "s3") {
    const payloadHash =
      opts.payloadSha256 ??
      (Buffer.isBuffer(opts.body)
        ? crypto.createHash("sha256").update(opts.body).digest("hex")
        : crypto.createHash("sha256").update("").digest("hex"));
    headers["x-amz-content-sha256"] = payloadHash;
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams.entries()) query[k] = v;
    const signer = new SignatureV4({
      service: "s3",
      region: target.region || "us-east-1",
      sha256: Sha256,
      uriEscapePath: false,
      credentials: {
        accessKeyId: target.username,
        secretAccessKey: target.secret,
      },
    });
    const reqToSign = new HttpRequest({
      method,
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port ? Number(url.port) : undefined,
      path: url.pathname,
      headers,
      query,
    });
    const signed = await signer.sign(reqToSign);
    for (const [k, v] of Object.entries(signed.headers)) {
      if (typeof v === "string") headers[k] = v;
    }
  } else if (target.username || target.secret) {
    headers.authorization = "Basic " + Buffer.from(`${target.username}:${target.secret}`).toString("base64");
  }

  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const isHttps = url.protocol === "https:";
  const client = isHttps ? https : http;

  return await new Promise<RawReply>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      if (opts.body && !Buffer.isBuffer(opts.body)) opts.body.destroy();
      req.destroy();
      reject(err);
    };

    const req = client.request(
      url,
      {
        method,
        headers,
        agent: isHttps ? httpsAgent : httpAgent,
        timeout: idleTimeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_XML_BYTES) {
            fail(new Error("远端存储返回体过大"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => fail(err));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 502,
            body: Buffer.concat(chunks),
            headers: res.headers,
          });
        });
      },
    );

    req.on("timeout", () => fail(new Error(`连接远端存储超时（${Math.round(idleTimeoutMs / 1000)}s 无响应）`)));
    req.on("error", (err) => fail(err));

    if (Buffer.isBuffer(opts.body)) {
      req.end(opts.body);
    } else if (opts.body) {
      opts.body.on("error", (err) => fail(err));
      opts.body.pipe(req);
    } else {
      req.end();
    }
  });
}

function parseXml(body: Buffer, expectedRoot: string) {
  const text = body.toString("utf8");
  if (/<!DOCTYPE/i.test(text)) throw new Error("存储服务返回了不支持的 XML 声明");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.documentElement?.localName === expectedRoot) return doc.documentElement;
  throw new Error(`存储服务返回了异常的 XML 响应（期望 ${expectedRoot}）`);
}

function extractSafeXmlErrorCode(body: Buffer): string | undefined {
  const text = body.toString("utf8").slice(0, 4096);
  if (!text.includes("<") || /<!DOCTYPE/i.test(text)) return undefined;
  try {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    const code = doc.getElementsByTagNameNS("*", "Code")[0]?.textContent?.trim();
    if (code && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) return code;
  } catch {
    // 非 XML 忽略
  }
  return undefined;
}

function assertOk(reply: RawReply, action: string): RawReply {
  if (reply.status >= 200 && reply.status < 300) return reply;
  // 不把原始响应正文透传到状态与 Bot 告警，仅提取标准错误码
  const code = extractSafeXmlErrorCode(reply.body);
  throw new Error(`${action}失败（HTTP ${reply.status}${code ? `：${code}` : ""}）`);
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function ensureWebdavPrefixDirs(target: BackupRemoteTarget, idleTimeoutMs?: number): Promise<void> {
  if (!target.prefix) return;
  const parts = target.prefix.split("/").filter(Boolean);
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    const url = new URL(target.endpoint);
    const base = url.pathname.replace(/\/*$/, "");
    url.pathname = `${base}/${encodePath(acc)}/`;
    const reply = await sendRequest(target, "MKCOL", url, { idleTimeoutMs });
    // 201 Created / 200 / 204 / 405 Method Not Allowed (已存在) / 301 / 409（部分服务对已存在目录返回 409）
    if (reply.status >= 200 && reply.status < 300) continue;
    if (reply.status === 405 || reply.status === 301) continue;
    // 对 409 再用 PROPFIND 确认是否已存在
    if (reply.status === 409) {
      const check = await sendRequest(target, "PROPFIND", url, {
        headers: { depth: "0" },
        idleTimeoutMs,
      });
      if (check.status >= 200 && check.status < 300) continue;
    }
    assertOk(reply, `创建 WebDAV 目录 ${acc}`);
  }
}

async function uploadS3Multipart(
  target: BackupRemoteTarget,
  filePath: string,
  remoteName: string,
  fileSize: number,
  configuredPartSize: number,
  idleTimeoutMs?: number,
): Promise<void> {
  // 动态计算分片大小，防止超大归档超过 S3 单对象 10,000 片上限
  const partSize = Math.max(configuredPartSize, Math.ceil(fileSize / 9900));
  const initUrl = buildS3Url(target, remoteName, { uploads: "" });
  const initReply = assertOk(
    await sendRequest(target, "POST", initUrl, {
      headers: { "content-type": "application/octet-stream" },
      idleTimeoutMs,
    }),
    "初始化 S3 分片上传",
  );
  const initRoot = parseXml(initReply.body, "InitiateMultipartUploadResult");
  const uploadId = initRoot.getElementsByTagNameNS("*", "UploadId")[0]?.textContent?.trim();
  if (!uploadId) throw new Error("S3 未返回有效的 UploadId");

  const uploadedParts: { partNumber: number; etag: string }[] = [];
  const fd = fs.openSync(filePath, "r");
  let completed = false;
  try {
    let offset = 0;
    let partNumber = 1;
    while (offset < fileSize) {
      const len = Math.min(partSize, fileSize - offset);
      const buf = Buffer.allocUnsafe(len);
      let read = 0;
      while (read < len) {
        const n = fs.readSync(fd, buf, read, len - read, offset + read);
        if (n <= 0) {
          throw new Error(`上传读取提前结束（分片 #${partNumber}）`);
        }
        read += n;
      }
      const partUrl = buildS3Url(target, remoteName, {
        partNumber: String(partNumber),
        uploadId,
      });
      const partReply = assertOk(
        await sendRequest(target, "PUT", partUrl, {
          body: buf,
          idleTimeoutMs,
        }),
        `上传 S3 分片 #${partNumber}`,
      );
      const etag = typeof partReply.headers.etag === "string" ? partReply.headers.etag : "";
      if (!etag) throw new Error(`S3 分片 #${partNumber} 未返回 ETag`);
      uploadedParts.push({ partNumber, etag });
      offset += read;
      partNumber += 1;
    }

    const xmlBody =
      `<CompleteMultipartUpload>` +
      uploadedParts
        .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
        .join("") +
      `</CompleteMultipartUpload>`;
    const completeUrl = buildS3Url(target, remoteName, { uploadId });
    const completeReply = assertOk(
      await sendRequest(target, "POST", completeUrl, {
        headers: { "content-type": "application/xml" },
        body: Buffer.from(xmlBody, "utf8"),
        idleTimeoutMs,
      }),
      "合并 S3 分片上传",
    );
    // S3 CompleteMultipartUpload 可能返回 HTTP 200 但 XML 体是 <Error>，必须验证根元素
    try {
      parseXml(completeReply.body, "CompleteMultipartUploadResult");
    } catch {
      const errCode = extractSafeXmlErrorCode(completeReply.body);
      throw new Error(`合并 S3 分片上传失败${errCode ? `（${errCode}）` : "（响应不是有效的 CompleteMultipartUploadResult）"}`);
    }
    completed = true;
  } catch (err) {
    if (!completed) {
      const abortUrl = buildS3Url(target, remoteName, { uploadId });
      await sendRequest(target, "DELETE", abortUrl, { idleTimeoutMs }).catch(() => {});
    }
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

async function uploadOnce(
  target: BackupRemoteTarget,
  filePath: string,
  remoteName: string,
  opts: UploadOptions,
): Promise<{ size: number; sha256: string }> {
  const st = fs.statSync(filePath);
  const sha256 = await sha256File(filePath);
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  if (target.kind === "webdav") {
    await ensureWebdavPrefixDirs(target, idleTimeoutMs);
    const url = buildWebdavUrl(target, remoteName);
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    try {
      const reply = await sendRequest(target, "PUT", url, {
        headers: { "content-type": "application/octet-stream" },
        body: stream,
        contentLength: st.size,
        idleTimeoutMs,
      });
      assertOk(reply, `WebDAV 上传 ${remoteName}`);
      return { size: st.size, sha256 };
    } finally {
      if (!stream.destroyed) stream.destroy();
    }
  }

  const threshold = opts.multipartThreshold ?? DEFAULT_MULTIPART_THRESHOLD;
  const partSize = opts.partSize ?? DEFAULT_PART_SIZE;
  if (st.size > threshold) {
    await uploadS3Multipart(target, filePath, remoteName, st.size, partSize, idleTimeoutMs);
    return { size: st.size, sha256 };
  }

  const url = buildS3Url(target, remoteName);
  const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  try {
    const reply = await sendRequest(target, "PUT", url, {
      headers: { "content-type": "application/octet-stream" },
      body: stream,
      contentLength: st.size,
      payloadSha256: sha256,
      idleTimeoutMs,
    });
    assertOk(reply, `S3 上传 ${remoteName}`);
    return { size: st.size, sha256 };
  } finally {
    if (!stream.destroyed) stream.destroy();
  }
}

/** 上传本地备份文件到指定 WebDAV / S3 目标（内置重试）。 */
export async function uploadBackupToTarget(
  target: BackupRemoteTarget,
  filePath: string,
  remoteName: string,
  opts: UploadOptions = {},
): Promise<{ size: number; sha256: string }> {
  const retries = opts.retries ?? 2;
  const retryDelayMs = opts.retryDelayMs ?? 1500;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await uploadOnce(target, filePath, remoteName, opts);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 列出远端目标下属于 agent-loft 的备份归档文件。 */
export async function listRemoteBackups(
  target: BackupRemoteTarget,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): Promise<RemoteBackupEntry[]> {
  const entries: RemoteBackupEntry[] = [];

  if (target.kind === "webdav") {
    const url = buildWebdavUrl(target, "", true);
    const propBody = '<propfind xmlns="DAV:"><prop><resourcetype/><getlastmodified/><getcontentlength/></prop></propfind>';
    const reply = await sendRequest(target, "PROPFIND", url, {
      headers: { depth: "1", "content-type": "application/xml" },
      body: Buffer.from(propBody, "utf8"),
      idleTimeoutMs,
    });
    if (reply.status === 404) return [];
    const root = parseXml(assertOk(reply, "列举 WebDAV 目录").body, "multistatus");
    const base = decodeURIComponent(url.pathname).replace(/\/*$/, "/");
    for (const item of Array.from(root.getElementsByTagNameNS("DAV:", "response"))) {
      const href = item.getElementsByTagNameNS("DAV:", "href")[0]?.textContent;
      if (!href) continue;
      const isDir = item.getElementsByTagNameNS("DAV:", "collection").length > 0;
      if (isDir) continue;
      const child = new URL(href, url);
      const childPath = decodeURIComponent(child.pathname);
      if (!childPath.startsWith(base)) continue;
      const name = childPath.slice(base.length).replace(/^\/+|\/+$/g, "");
      if (!name || name.includes("/") || !isBackupArchiveName(name)) continue;
      const cl = item.getElementsByTagNameNS("DAV:", "getcontentlength")[0]?.textContent;
      const lm = item.getElementsByTagNameNS("DAV:", "getlastmodified")[0]?.textContent;
      const size = cl ? Number(cl) : undefined;
      const mtime = lm ? Date.parse(lm) : undefined;
      entries.push({
        name,
        ...(size !== undefined && Number.isFinite(size) ? { size } : {}),
        ...(mtime !== undefined && Number.isFinite(mtime) ? { mtime } : {}),
      });
    }
    return entries;
  }

  const keyPrefix = target.prefix ? `${target.prefix}/` : "";
  let token = "";
  const seen = new Set<string>();
  do {
    if (seen.has(token)) break;
    seen.add(token);
    const url = buildS3Url(
      target,
      "",
      {
        "list-type": "2",
        delimiter: "/",
        ...(keyPrefix ? { prefix: keyPrefix } : {}),
        ...(token ? { "continuation-token": token } : {}),
      },
      true,
    );
    const reply = assertOk(await sendRequest(target, "GET", url, { idleTimeoutMs }), "列举 S3 备份对象");
    const root = parseXml(reply.body, "ListBucketResult");
    for (const el of Array.from(root.getElementsByTagNameNS("*", "Contents"))) {
      const key = el.getElementsByTagNameNS("*", "Key")[0]?.textContent;
      if (!key || !key.startsWith(keyPrefix)) continue;
      const name = key.slice(keyPrefix.length);
      if (!name || name.includes("/") || !isBackupArchiveName(name)) continue;
      const sz = el.getElementsByTagNameNS("*", "Size")[0]?.textContent;
      const lm = el.getElementsByTagNameNS("*", "LastModified")[0]?.textContent;
      const size = sz ? Number(sz) : undefined;
      const mtime = lm ? Date.parse(lm) : undefined;
      entries.push({
        name,
        ...(size !== undefined && Number.isFinite(size) ? { size } : {}),
        ...(mtime !== undefined && Number.isFinite(mtime) ? { mtime } : {}),
      });
    }
    token = root.getElementsByTagNameNS("*", "NextContinuationToken")[0]?.textContent?.trim() ?? "";
  } while (token);

  return entries;
}

export async function deleteRemoteBackup(
  target: BackupRemoteTarget,
  remoteName: string,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): Promise<void> {
  const url = target.kind === "webdav" ? buildWebdavUrl(target, remoteName) : buildS3Url(target, remoteName);
  const reply = await sendRequest(target, "DELETE", url, { idleTimeoutMs });
  if (reply.status === 404) return;
  assertOk(reply, `删除远端备份 ${remoteName}`);
}

/** 清理远端过期备份（严格按照 keepFn 返回的集合保留，并强制保护 protectedName）。 */
export async function pruneRemoteBackups(
  target: BackupRemoteTarget,
  keepFn: (names: string[], now: number) => Set<string>,
  protectedName: string,
  now = Date.now(),
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): Promise<{ total: number; deleted: number }> {
  const remote = await listRemoteBackups(target, idleTimeoutMs);
  const names = remote.map((r) => r.name);
  const keep = keepFn(names, now);
  keep.add(protectedName);
  let deleted = 0;
  for (const name of names) {
    if (!keep.has(name)) {
      await deleteRemoteBackup(target, name, idleTimeoutMs);
      deleted += 1;
    }
  }
  return { total: Math.max(0, names.length - deleted), deleted };
}

/** 测试远端目标连通性与读写删权限。 */
export async function testBackupTarget(
  target: BackupRemoteTarget,
  idleTimeoutMs = 20_000,
): Promise<TestTargetResult> {
  const start = Date.now();
  if (target.kind === "webdav") {
    await ensureWebdavPrefixDirs(target, idleTimeoutMs);
  }
  const existing = await listRemoteBackups(target, idleTimeoutMs);

  const probeName = `.agent-loft-backup-probe-${crypto.randomUUID()}.tmp`;
  const probeBody = Buffer.from("agent-loft-backup-probe", "utf8");
  const probeUrl = target.kind === "webdav" ? buildWebdavUrl(target, probeName) : buildS3Url(target, probeName);
  assertOk(
    await sendRequest(target, "PUT", probeUrl, {
      headers: { "content-type": "text/plain" },
      body: probeBody,
      idleTimeoutMs,
    }),
    "写入权限探测",
  );
  await deleteRemoteBackup(target, probeName, idleTimeoutMs);

  return {
    ok: true,
    remoteCount: existing.length,
    writable: true,
    latencyMs: Date.now() - start,
  };
}
