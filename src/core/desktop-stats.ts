// 远程桌面实时性能指标（FPS、码率、网络 RTT、采集/编码耗时、丢帧与引擎模式）。
// 每个活跃连接持有一个 DesktopStatsRecorder，通过 GET /api/desktop/stats 给页面展示，
// 帮用户一眼分清卡顿来自「采集源」「编码」还是「网络延迟/带宽」。

export type DesktopEngine = "macos-native" | "vnc-transcode" | "vnc-bridge";
export type DesktopCodec = "h264" | "jpeg" | "raw";

export interface DesktopStatsSnapshot {
  engine: DesktopEngine;
  codec: DesktopCodec;
  quality: string;
  width: number;
  height: number;
  srcWidth: number;
  srcHeight: number;
  fps: number;
  kbps: number;
  rttMs: number | null;
  captureMs: number | null;
  encodeMs: number | null;
  droppedFrames: number;
  continuous: boolean;
  accessibility: boolean | null;
  updatedAt: number;
}

interface Sample {
  ts: number;
  bytes: number;
  captureMs?: number;
  encodeMs?: number;
}

const WINDOW_MS = 1500;

export class DesktopStatsRecorder {
  private samples: Sample[] = [];
  private rttMs: number | null = null;
  private droppedFrames = 0;
  private continuous = false;
  private accessibility: boolean | null = null;
  private width = 0;
  private height = 0;
  private srcWidth = 0;
  private srcHeight = 0;
  private codec: DesktopCodec;
  private lastActivity = Date.now();

  constructor(
    private readonly engine: DesktopEngine,
    codec: DesktopCodec,
    private readonly quality: string,
  ) {
    this.codec = codec;
  }

  setCodec(codec: DesktopCodec): void {
    this.codec = codec;
  }

  setGeometry(width: number, height: number, srcWidth?: number, srcHeight?: number): void {
    this.width = width;
    this.height = height;
    if (srcWidth !== undefined) this.srcWidth = srcWidth;
    if (srcHeight !== undefined) this.srcHeight = srcHeight;
  }

  setContinuous(on: boolean): void {
    this.continuous = on;
  }

  setAccessibility(ok: boolean | null): void {
    this.accessibility = ok;
  }

  recordRtt(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.rttMs = Math.round(ms);
  }

  recordDrop(): void {
    this.droppedFrames++;
  }

  recordFrame(bytes: number, timing?: { captureMs?: number; encodeMs?: number }): void {
    const now = Date.now();
    this.lastActivity = now;
    this.samples.push({ ts: now, bytes, captureMs: timing?.captureMs, encodeMs: timing?.encodeMs });
    this.prune(now);
  }

  recordTraffic(bytes: number): void {
    const now = Date.now();
    this.lastActivity = now;
    this.samples.push({ ts: now, bytes });
    this.prune(now);
  }

  private prune(now: number): void {
    const cutoff = now - WINDOW_MS;
    while (this.samples.length > 0 && this.samples[0]!.ts < cutoff) {
      this.samples.shift();
    }
  }

  snapshot(): DesktopStatsSnapshot {
    const now = Date.now();
    this.prune(now);
    const n = this.samples.length;
    const spanSec = WINDOW_MS / 1000;
    const totalBytes = this.samples.reduce((sum, s) => sum + s.bytes, 0);
    const capSamples = this.samples.map((s) => s.captureMs).filter((v): v is number => v !== undefined);
    const encSamples = this.samples.map((s) => s.encodeMs).filter((v): v is number => v !== undefined);
    const avg = (arr: number[]) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null);
    return {
      engine: this.engine,
      codec: this.codec,
      quality: this.quality,
      width: this.width,
      height: this.height,
      srcWidth: this.srcWidth || this.width,
      srcHeight: this.srcHeight || this.height,
      fps: this.engine === "vnc-bridge" ? 0 : Math.round((n / spanSec) * 10) / 10,
      kbps: Math.round(((totalBytes * 8) / 1000 / spanSec) * 10) / 10,
      rttMs: this.rttMs,
      captureMs: avg(capSamples),
      encodeMs: avg(encSamples),
      droppedFrames: this.droppedFrames,
      continuous: this.continuous,
      accessibility: this.accessibility,
      updatedAt: this.lastActivity,
    };
  }
}
