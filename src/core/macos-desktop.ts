// macOS 原生远程桌面会话（ScreenCaptureKit + VideoToolbox 硬件 H.264 / Metal JPEG + CGEvent）。
// 对浏览器（noVNC）伪装为一台支持 H.264（50）、Tight JPEG（7）、ContinuousUpdates（-313）与 Fence（-312）
// 的免认证 RFB 3.8 服务端：
//   - HTTPS / localhost（浏览器支持 WebCodecs VideoDecoder）：直接推送 VideoToolbox 硬件 H.264，30–60 FPS、2–6 Mbps；
//   - 纯 HTTP 局域网 IP（浏览器禁用 WebCodecs）：自动切到 ScreenCaptureKit GPU 缩放 + Metal JPEG，仍可达 20–30 FPS；
//   - 完全复用现有 /ws/desktop 通道与前端触控板/手势/快捷键/剪贴板 UI，无需额外端口。
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { home } from "../home.js";
import { ByteReader, serveNoAuth } from "./vnc-auth.js";
import type { DesktopStatsRecorder } from "./desktop-stats.js";

const ENC_TIGHT = 7;
const ENC_H264 = 50;
const ENC_DESKTOP_SIZE = -223;
const ENC_FENCE = -312;
const ENC_CONTINUOUS_UPDATES = -313;

const PKT_READY = 1;
const PKT_H264 = 2;
const PKT_JPEG = 3;
const PKT_CLIPBOARD = 4;
const PKT_ERROR = 6;

const H264_HIGH_WATER = 512 * 1024;
const JPEG_HIGH_WATER = 1024 * 1024;
const FENCE_INTERVAL_MS = 2000;
const IDR_COOLDOWN_MS = 400;

export const MACOS_NATIVE_PRESETS = {
  smooth: { edge: 1280, fps: 30, bitrate: 2_500_000, jpeg: 55 },
  standard: { edge: 1920, fps: 60, bitrate: 5_000_000, jpeg: 72 },
  high: { edge: 2560, fps: 60, bitrate: 10_000_000, jpeg: 82 },
  original: { edge: 5120, fps: 60, bitrate: 18_000_000, jpeg: 90 },
} as const;

export type MacNativeQuality = keyof typeof MACOS_NATIVE_PRESETS;

export function normalizeMacQuality(q: unknown): MacNativeQuality {
  if (typeof q === "string" && Object.hasOwn(MACOS_NATIVE_PRESETS, q)) return q as MacNativeQuality;
  return "standard";
}

export interface MacDisplayInfo {
  id: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  pxW: number;
  pxH: number;
  scale: number;
  primary: boolean;
}

export interface MacDesktopCheckResult {
  screenRecording: boolean;
  accessibility: boolean;
  screens: MacDisplayInfo[];
}

export interface NativePacket {
  type: number;
  flags: number;
  meta: number;
  payload: Buffer;
}

const SWIFT_SOURCE = fileURLToPath(new URL("../native/macos-desktop.swift", import.meta.url));
let building: Promise<string> | null = null;
let cachedScreens: { name: string }[] = [];

function findSwiftc(): string | undefined {
  for (const dir of ["/usr/bin", "/Library/Developer/CommandLineTools/usr/bin", ...(process.env.PATH ?? "").split(path.delimiter)]) {
    if (!dir) continue;
    const p = path.join(dir, "swiftc");
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // continue
    }
  }
  return undefined;
}

export function hasSwiftc(): boolean {
  return process.platform === "darwin" && !!findSwiftc();
}

export function macDesktopScreens(): { name: string }[] {
  return cachedScreens;
}

/** 按源码内容哈希按需编译并缓存 Swift 原生采集器（二进制路径稳定，便于 macOS 权限复用） */
export function ensureMacDesktopHelper(): Promise<string> {
  if (process.platform !== "darwin") {
    return Promise.reject(new Error("原生高速桌面仅支持 macOS"));
  }
  const swiftc = findSwiftc();
  if (!swiftc) {
    return Promise.reject(new Error("未找到 swiftc（请先运行 xcode-select --install 安装命令行工具，或在设置里改用 VNC）"));
  }
  if (!fs.existsSync(SWIFT_SOURCE)) {
    return Promise.reject(new Error("缺少 macos-desktop.swift 源文件"));
  }
  const runDir = path.join(home, "run");
  const binPath = path.join(runDir, "macos-desktop-helper");
  const stampPath = path.join(runDir, "macos-desktop-helper.sha256");
  const srcHash = crypto
    .createHash("sha256")
    .update(fs.readFileSync(SWIFT_SOURCE))
    .update(`\0${process.arch}`)
    .digest("hex");

  try {
    if (fs.existsSync(binPath) && fs.readFileSync(stampPath, "utf8").trim() === srcHash) {
      return Promise.resolve(binPath);
    }
  } catch {
    // rebuild
  }

  building ??= new Promise<string>((resolve, reject) => {
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const cacheDir = path.join(runDir, "swift-cache");
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tmpBin = `${binPath}.${process.pid}.${Date.now()}`;
    execFile(
      swiftc,
      ["-O", "-swift-version", "5", "-module-cache-path", cacheDir, SWIFT_SOURCE, "-o", tmpBin],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          fs.rmSync(tmpBin, { force: true });
          const detail = stderr.trim().split("\n").slice(0, 4).join(" | ");
          reject(new Error(`编译 macOS 原生桌面采集器失败：${detail || err.message}`));
          return;
        }
        try {
          fs.chmodSync(tmpBin, 0o755);
          fs.renameSync(tmpBin, binPath);
          fs.writeFileSync(stampPath, `${srcHash}\n`, { mode: 0o600 });
          resolve(binPath);
        } catch (fsErr) {
          fs.rmSync(tmpBin, { force: true });
          reject(fsErr);
        }
      },
    );
  }).finally(() => {
    building = null;
  });

  return building;
}

/** 检查 macOS 屏幕录制 / 辅助功能权限与显示器列表 */
export async function macDesktopCheck(opts?: { requestPermissions?: boolean }): Promise<MacDesktopCheckResult> {
  const bin = await ensureMacDesktopHelper();
  const arg = opts?.requestPermissions ? "--request-permissions" : "--check";
  return new Promise((resolve, reject) => {
    execFile(bin, [arg], { timeout: 10_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr.trim() || err.message));
      try {
        const parsed = JSON.parse(stdout) as MacDesktopCheckResult;
        cachedScreens = (parsed.screens ?? []).map((s) => ({ name: s.name }));
        resolve(parsed);
      } catch {
        reject(new Error("解析 macOS 显示器信息失败"));
      }
    });
  });
}

// ---------- 二进制帧解析 & RFB 编码辅助 ----------

export class NativePacketParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer, onPacket: (pkt: NativePacket) => void): void {
    if (!chunk.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 8) {
      const len = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + len) break;
      const type = this.buf[0]!;
      const flags = this.buf[1]!;
      const meta = this.buf.readUInt16BE(2);
      const payload = Buffer.from(this.buf.subarray(8, 8 + len));
      this.buf = this.buf.subarray(8 + len);
      onPacket({ type, flags, meta, payload });
    }
  }
}

function rectHeader(x: number, y: number, w: number, h: number, enc: number): Buffer {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(x, 0);
  b.writeUInt16BE(y, 2);
  b.writeUInt16BE(w, 4);
  b.writeUInt16BE(h, 6);
  b.writeInt32BE(enc, 8);
  return b;
}

function compactLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) return Buffer.from([(n & 0x7f) | 0x80, n >> 7]);
  return Buffer.from([(n & 0x7f) | 0x80, ((n >> 7) & 0x7f) | 0x80, n >> 14]);
}

function pixelFormat32(): Buffer {
  const b = Buffer.alloc(16);
  b[0] = 32;
  b[1] = 24;
  b[2] = 0;
  b[3] = 1;
  b.writeUInt16BE(255, 4);
  b.writeUInt16BE(255, 6);
  b.writeUInt16BE(255, 8);
  b[10] = 0;
  b[11] = 8;
  b[12] = 16;
  return b;
}

export function buildRfbH264Update(w: number, h: number, nal: Buffer, resetAll: boolean, resize?: boolean): Buffer {
  const count = resize ? 2 : 1;
  const head = Buffer.alloc(4);
  head.writeUInt16BE(count, 2);
  const h264Meta = Buffer.alloc(8);
  h264Meta.writeUInt32BE(nal.length, 0);
  h264Meta.writeUInt32BE(resetAll ? 2 : 0, 4);
  const parts: Buffer[] = [head];
  if (resize) parts.push(rectHeader(0, 0, w, h, ENC_DESKTOP_SIZE));
  parts.push(rectHeader(0, 0, w, h, ENC_H264), h264Meta, nal);
  return Buffer.concat(parts);
}

export function buildRfbTightJpegUpdate(w: number, h: number, jpeg: Buffer, resize?: boolean): Buffer {
  const count = resize ? 2 : 1;
  const head = Buffer.alloc(4);
  head.writeUInt16BE(count, 2);
  const parts: Buffer[] = [head];
  if (resize) parts.push(rectHeader(0, 0, w, h, ENC_DESKTOP_SIZE));
  parts.push(rectHeader(0, 0, w, h, ENC_TIGHT), Buffer.from([0x90]), compactLength(jpeg.length), jpeg);
  return Buffer.concat(parts);
}

export function buildServerFence(payload: Buffer): Buffer {
  const p = payload.subarray(0, 64);
  const head = Buffer.alloc(9);
  head[0] = 248;
  head.writeUInt32BE(0x80000000, 4); // Request flag (bit 31)
  head[8] = p.length;
  return Buffer.concat([head, p]);
}

function computeEvenSize(pxW: number, pxH: number, edge: number): [number, number] {
  const k = Math.min(1, edge / Math.max(pxW, pxH, 1));
  return [Math.max(2, Math.round(pxW * k) & ~1), Math.max(2, Math.round(pxH * k) & ~1)];
}

// ---------- RFB 会话主循环 ----------

export interface MacosNativeSessionOptions {
  page: { reader: ByteReader; write: (b: Buffer) => void; backlog: () => number };
  quality: MacNativeQuality;
  screen: number;
  stats: DesktopStatsRecorder;
  onReady?: () => void;
}

export async function macosNativeSession(opts: MacosNativeSessionOptions): Promise<void> {
  const { page, stats } = opts;
  const preset = MACOS_NATIVE_PRESETS[opts.quality];

  // 准备 helper 与权限检查与 RFB 握手并行，减少首帧等待
  const prep = (async () => {
    const bin = await ensureMacDesktopHelper();
    const check = await macDesktopCheck();
    if (!check.screenRecording) {
      throw new Error("未授予「屏幕录制」权限：请在 系统设置 → 隐私与安全性 → 屏幕与系统音频录制 中勾选运行 Agent Loft 的应用，或在设置里切换为 VNC");
    }
    if (!check.screens.length) throw new Error("未检测到可用的显示器");
    const chosen =
      (opts.screen > 0 && check.screens[opts.screen - 1]) ||
      check.screens.find((s) => s.primary) ||
      check.screens[0]!;
    const [outW, outH] = computeEvenSize(chosen.pxW, chosen.pxH, preset.edge);
    stats.setAccessibility(check.accessibility);
    stats.setGeometry(outW, outH, chosen.pxW, chosen.pxH);
    return { bin, chosen, outW, outH, check };
  })();
  prep.catch(() => {});

  await serveNoAuth(
    page.reader,
    page.write,
    prep.then(() => {}),
  );
  const { bin, chosen, outW: initW, outH: initH } = await prep;

  // 读 ClientInit，回 ServerInit
  await page.reader.read(1);
  let outW = initW;
  let outH = initH;
  const nameBuf = Buffer.from(chosen.name || "macOS", "utf8");
  const nameLen = Buffer.alloc(4);
  nameLen.writeUInt32BE(nameBuf.length);
  page.write(Buffer.concat([Buffer.from([outW >> 8, outW & 255, outH >> 8, outH & 255]), pixelFormat32(), nameLen, nameBuf]));
  opts.onReady?.();

  let closed = false;
  const childRef: { proc: ChildProcess | null } = { proc: null };
  let codec: "h264" | "jpeg" = "h264";
  let continuous = false;
  let wanted = false;
  let supportsFence = false;
  let supportsDesktopSize = false;
  let sentFirstFrame = false;
  let pendingResize = false;
  let needIdr = true;
  let lastIdrReqAt = 0;
  let idrDrainTimer: NodeJS.Timeout | null = null;
  let fenceTimer: NodeJS.Timeout | null = null;
  const pendingFences = new Map<string, number>();
  let fenceSeq = 0;

  let failure: ((err: unknown) => void) | null = null;
  const fail = (err: unknown): void => failure?.(err);
  const done = new Promise<void>((_resolve, reject) => {
    failure = (err) => {
      if (closed) return;
      closed = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
  });

  const sendCmd = (obj: Record<string, unknown>): void => {
    const p = childRef.proc;
    if (!p || p.killed || !p.stdin?.writable) return;
    try {
      p.stdin.write(`${JSON.stringify(obj)}\n`);
    } catch {
      // ignore broken pipe on shutdown
    }
  };

  const requestIdr = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastIdrReqAt < IDR_COOLDOWN_MS) return;
    lastIdrReqAt = now;
    sendCmd({ t: "idr" });
  };

  const scheduleIdrAfterDrain = (): void => {
    if (idrDrainTimer || closed) return;
    idrDrainTimer = setTimeout(() => {
      idrDrainTimer = null;
      if (closed || !needIdr) return;
      if (page.backlog() > H264_HIGH_WATER / 2) {
        scheduleIdrAfterDrain();
        return;
      }
      requestIdr();
    }, 60);
  };

  const startFenceLoop = (): void => {
    if (fenceTimer || !supportsFence) return;
    const ping = () => {
      if (closed) return;
      const id = `p${++fenceSeq}`;
      pendingFences.set(id, Date.now());
      if (pendingFences.size > 8) {
        const oldest = pendingFences.keys().next().value;
        if (oldest) pendingFences.delete(oldest);
      }
      page.write(buildServerFence(Buffer.from(id, "latin1")));
    };
    ping();
    fenceTimer = setInterval(ping, FENCE_INTERVAL_MS);
  };

  const startHelper = (useCodec: "h264" | "jpeg"): void => {
    if (childRef.proc || closed) return;
    codec = useCodec;
    stats.setCodec(useCodec);
    const args = [
      "--stream",
      "--codec", useCodec,
      "--edge", String(preset.edge),
      "--fps", String(preset.fps),
      "--bitrate", String(preset.bitrate),
      "--jpeg", String(preset.jpeg),
      "--screen", String(opts.screen),
    ];
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    childRef.proc = child;
    let stderrTail = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
    });
    const parser = new NativePacketParser();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (closed) return;
      parser.push(chunk, (pkt) => {
        if (closed) return;
        if (pkt.type === PKT_READY) {
          try {
            const info = JSON.parse(pkt.payload.toString("utf8")) as {
              width: number;
              height: number;
              srcW: number;
              srcH: number;
              accessibility?: boolean;
              screens?: { name: string }[];
            };
            if (info.screens?.length) cachedScreens = info.screens.map((s) => ({ name: s.name }));
            if (typeof info.accessibility === "boolean") stats.setAccessibility(info.accessibility);
            stats.setGeometry(info.width, info.height, info.srcW, info.srcH);
            if ((info.width !== outW || info.height !== outH) && supportsDesktopSize) {
              outW = info.width;
              outH = info.height;
              pendingResize = true;
            }
          } catch {
            // ignore malformed ready json
          }
          return;
        }
        if (pkt.type === PKT_ERROR) {
          fail(new Error(pkt.payload.toString("utf8") || "macOS 原生桌面采集出错"));
          return;
        }
        if (pkt.type === PKT_CLIPBOARD) {
          const text = pkt.payload.toString("utf8");
          const latin = Buffer.from(text, "latin1");
          const head = Buffer.alloc(8);
          head[0] = 3; // ServerCutText
          head.writeUInt32BE(latin.length, 4);
          page.write(Buffer.concat([head, latin]));
          return;
        }
        if (pkt.type === PKT_H264 && pkt.payload.length > 4) {
          const captureMs = pkt.payload.readUInt16BE(0);
          const encodeMs = pkt.payload.readUInt16BE(2);
          const nal = pkt.payload.subarray(4);
          const isKey = (pkt.flags & 1) !== 0;

          if (!continuous && !wanted) {
            // 非持续更新模式：浏览器还没要下一帧，标记需要 IDR 避免跳过 P 帧后花屏
            needIdr = true;
            return;
          }
          if (page.backlog() > H264_HIGH_WATER) {
            stats.recordDrop();
            needIdr = true;
            scheduleIdrAfterDrain();
            return;
          }
          if (needIdr && !isKey) {
            requestIdr();
            return;
          }
          const resetAll = !sentFirstFrame || pendingResize;
          const doResize = pendingResize;
          pendingResize = false;
          sentFirstFrame = true;
          needIdr = false;
          if (!continuous) wanted = false;
          const msg = buildRfbH264Update(outW, outH, nal, resetAll, doResize);
          page.write(msg);
          stats.recordFrame(msg.length, { captureMs, encodeMs });
          return;
        }
        if (pkt.type === PKT_JPEG && pkt.payload.length > 4) {
          const captureMs = pkt.payload.readUInt16BE(0);
          const encodeMs = pkt.payload.readUInt16BE(2);
          const jpeg = pkt.payload.subarray(4);
          // Tight compactLength 最大支持 4MB - 1
          if (jpeg.length >= 0x3fffff) return;
          if (!continuous && !wanted) return;
          if (page.backlog() > JPEG_HIGH_WATER) {
            stats.recordDrop();
            return;
          }
          const doResize = pendingResize;
          pendingResize = false;
          sentFirstFrame = true;
          if (!continuous) wanted = false;
          const msg = buildRfbTightJpegUpdate(outW, outH, jpeg, doResize);
          page.write(msg);
          stats.recordFrame(msg.length, { captureMs, encodeMs });
        }
      });
    });
    child.on("error", (err) => fail(new Error(`启动 macOS 原生桌面采集器失败：${err.message}`)));
    child.on("exit", (code) => {
      if (!closed) {
        const why = stderrTail.trim();
        fail(new Error(`macOS 原生桌面采集器已退出（${code ?? "signal"}）${why ? `：${why}` : ""}`));
      }
    });
  };

  // 页面 → macOS 采集器
  const fromPage = async () => {
    for (;;) {
      const type = (await page.reader.read(1))[0];
      if (type === 0) {
        await page.reader.read(19);
      } else if (type === 2) {
        const n = (await page.reader.read(3)).readUInt16BE(1);
        const list = await page.reader.read(n * 4);
        const set = new Set(Array.from({ length: n }, (_, i) => list.readInt32BE(i * 4)));
        const useH264 = set.has(ENC_H264);
        if (!useH264 && !set.has(ENC_TIGHT)) throw new Error("页面既不支持 H.264 也不支持 Tight 编码");
        supportsDesktopSize = set.has(ENC_DESKTOP_SIZE);
        supportsFence = set.has(ENC_FENCE);
        if (set.has(ENC_CONTINUOUS_UPDATES)) {
          // 通知 noVNC 支持持续推送，客户端会立刻回传 msg 150 开启
          page.write(Buffer.from([150]));
        }
        startHelper(useH264 ? "h264" : "jpeg");
        startFenceLoop();
      } else if (type === 3) {
        const req = await page.reader.read(9);
        wanted = true;
        // 浏览器要整帧（非增量）或此前跳了帧：立刻补一帧 IDR / JPEG
        if (!req[0] || (codec === "h264" && needIdr)) requestIdr(true);
      } else if (type === 4) {
        const ev = await page.reader.read(7);
        const down = ev[0] !== 0;
        const sym = ev.readUInt32BE(3);
        sendCmd({ t: "key", sym, down });
      } else if (type === 5) {
        const ev = await page.reader.read(5);
        const mask = ev[0]!;
        const x = ev.readUInt16BE(1);
        const y = ev.readUInt16BE(3);
        sendCmd({ t: "ptr", x, y, mask });
      } else if (type === 6) {
        const head = await page.reader.read(7);
        const len = head.readUInt32BE(3);
        const raw = await page.reader.read(len);
        sendCmd({ t: "clip", text: raw.toString("latin1") });
      } else if (type === 150) {
        const body = await page.reader.read(9);
        continuous = body[0] !== 0;
        stats.setContinuous(continuous);
        if (continuous) requestIdr(true);
      } else if (type === 248) {
        const head = await page.reader.read(8);
        const len = head[7]!;
        const payload = (await page.reader.read(len)).toString("latin1");
        const sentAt = pendingFences.get(payload);
        if (sentAt !== undefined) {
          pendingFences.delete(payload);
          stats.recordRtt(Date.now() - sentAt);
        }
      } else {
        throw new Error(`页面发来了不认识的消息 ${type}`);
      }
    }
  };

  fromPage().catch(fail);

  try {
    await done;
  } finally {
    closed = true;
    if (idrDrainTimer) clearTimeout(idrDrainTimer);
    if (fenceTimer) clearInterval(fenceTimer);
    const running = childRef.proc;
    if (running && !running.killed) {
      sendCmd({ t: "stop" });
      setTimeout(() => {
        if (!running.killed) running.kill("SIGTERM");
      }, 300).unref();
    }
  }
}
