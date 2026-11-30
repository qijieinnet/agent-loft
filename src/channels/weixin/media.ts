// iLink 附件的 CDN 请求不带 bot token。协议见 Tencent/openclaw-weixin 的 docs/protocol.md。
import { createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { adoptFile, ensureUploadsDir } from "../../core/uploads.js";
import type { SavedAttachment } from "../../core/types.js";
import type { InboundAttachment } from "./format.js";

const CDN_BASE = new URL(process.env.AGENT_LOFT_ILINK_CDN_BASE_URL || "https://novac2c.cdn.weixin.qq.com/c2c/");
const MAX_BYTES = 50 * 1024 * 1024;

function downloadUrl(media: InboundAttachment["media"]): URL {
  if (media?.full_url) {
    const url = URL.parse(media.full_url);
    if (url && !url.username && !url.password && (url.origin === CDN_BASE.origin ||
      (url.protocol === "https:" && !url.port && url.hostname.endsWith(".cdn.weixin.qq.com")))) return url;
  }
  if (!media?.encrypt_query_param) throw new Error("缺少有效的微信附件地址");
  const url = new URL(CDN_BASE);
  url.pathname = url.pathname.replace(/\/$/, "") + "/download";
  url.searchParams.set("encrypted_query_param", media.encrypt_query_param);
  return url;
}

function decryptionKey(ref: InboundAttachment): Buffer | undefined {
  if (ref.imageKey && /^[a-f0-9]{32}$/i.test(ref.imageKey)) return Buffer.from(ref.imageKey, "hex");
  if (ref.media?.aes_key) {
    const key = Buffer.from(ref.media.aes_key, "base64");
    if (key.length === 16) return key;
    const hex = key.toString("latin1");
    if (/^[a-f0-9]{32}$/i.test(hex)) return Buffer.from(hex, "hex");
  }
  if (ref.kind === "image" && !ref.imageKey && !ref.media?.aes_key) return undefined;
  throw new Error("微信附件密钥无效");
}

async function download(ref: InboundAttachment, target: string, signal: AbortSignal): Promise<void> {
  const url = downloadUrl(ref.media);
  const key = decryptionKey(ref);
  const decipher = key && createDecipheriv("aes-128-ecb", key, null);
  const maxWire = MAX_BYTES + (key ? 16 : 0);
  const tooLarge = () => new Error("单个附件上限为 50 MB");
  if (Number(ref.len) > MAX_BYTES) throw tooLarge();
  const res = await fetch(url, { redirect: "error", signal });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > maxWire) {
    await res.body?.cancel();
    if (!res.ok || !res.body) throw new Error(`微信附件下载失败（HTTP ${res.status}）`);
    throw tooLarge();
  }

  const hash = ref.md5 ? createHash("md5") : undefined;
  let size = 0;
  async function* plaintext(body: AsyncIterable<Uint8Array>) {
    let wire = 0;
    for await (const chunk of body) {
      wire += chunk.length;
      if (wire > maxWire) throw tooLarge();
      const data = decipher ? decipher.update(chunk) : chunk;
      size += data.length;
      if (size > MAX_BYTES) throw tooLarge();
      hash?.update(data);
      yield data;
    }
    if (decipher) {
      const last = decipher.final();
      size += last.length;
      if (size > MAX_BYTES) throw tooLarge();
      hash?.update(last);
      yield last;
    }
  }
  await pipeline(plaintext(res.body), fs.createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
  if ((ref.len !== undefined && size !== Number(ref.len)) || (hash && hash.digest("hex") !== ref.md5?.toLowerCase())) {
    throw new Error("微信附件校验失败");
  }
}

/** 全部下载并校验后才把附件交给会话；失败、解绑或切换会话时清理这一条的文件。 */
export async function receiveAttachments(key: string, refs: InboundAttachment[], signal: AbortSignal, current: () => boolean) {
  const tmp = fs.mkdtempSync(path.join(ensureUploadsDir(key), ".weixin-"));
  const saved: SavedAttachment[] = [];
  try {
    for (const [i, ref] of refs.entries()) {
      await download(ref, path.join(tmp, String(i)), AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
    }
    signal.throwIfAborted();
    if (!current()) throw new Error("当前会话已切换");
    for (const [i, ref] of refs.entries()) {
      saved.push(adoptFile({ key, tmpPath: path.join(tmp, String(i)), kind: ref.kind, name: ref.name }));
    }
    return saved;
  } catch (err) {
    for (const file of saved) fs.rmSync(file.path, { force: true });
    throw err;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
