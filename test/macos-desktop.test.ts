import { test } from "node:test";
import assert from "node:assert/strict";
import { DesktopStatsRecorder } from "../src/core/desktop-stats.js";
import {
  buildRfbH264Update,
  buildRfbTightJpegUpdate,
  buildServerFence,
  hasSwiftc,
  macDesktopCheck,
  NativePacketParser,
  normalizeMacQuality,
} from "../src/core/macos-desktop.js";

test("NativePacketParser：分片与粘包都能准确还原二进制帧", () => {
  const mk = (type: number, flags: number, meta: number, body: Buffer) => {
    const h = Buffer.alloc(8);
    h[0] = type;
    h[1] = flags;
    h.writeUInt16BE(meta, 2);
    h.writeUInt32BE(body.length, 4);
    return Buffer.concat([h, body]);
  };
  const p1 = mk(2, 1, 0, Buffer.from([0, 10, 0, 2, 0, 0, 0, 1, 0x67]));
  const p2 = mk(4, 0, 0, Buffer.from("hello", "utf8"));
  const stream = Buffer.concat([p1, p2]);

  const got: { type: number; flags: number; payload: Buffer }[] = [];
  const parser = new NativePacketParser();
  // 按奇数长度切碎模拟任意 pipe 分片
  for (let i = 0; i < stream.length; i += 3) {
    parser.push(stream.subarray(i, Math.min(stream.length, i + 3)), (pkt) => got.push(pkt));
  }
  assert.equal(got.length, 2);
  assert.equal(got[0]!.type, 2);
  assert.equal(got[0]!.flags, 1);
  assert.deepEqual(got[0]!.payload, Buffer.from([0, 10, 0, 2, 0, 0, 0, 1, 0x67]));
  assert.equal(got[1]!.type, 4);
  assert.equal(got[1]!.payload.toString("utf8"), "hello");
});

test("RFB H.264 / Tight JPEG / ServerFence 封包格式符合 noVNC 1.7 规范", () => {
  const nal = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xaa, 0xbb]);
  const h264 = buildRfbH264Update(1920, 1080, nal, true, false);
  assert.equal(h264[0], 0); // FramebufferUpdate
  assert.equal(h264.readUInt16BE(2), 1); // 1 rect
  assert.equal(h264.readUInt16BE(8), 1920);
  assert.equal(h264.readUInt16BE(10), 1080);
  assert.equal(h264.readInt32BE(12), 50); // ENC_H264
  assert.equal(h264.readUInt32BE(16), nal.length);
  assert.equal(h264.readUInt32BE(20), 2); // resetAllContextsFlag
  assert.deepEqual(h264.subarray(24), nal);

  const h264Resize = buildRfbH264Update(1280, 720, nal, true, true);
  assert.equal(h264Resize.readUInt16BE(2), 2); // DesktopSize + H264
  assert.equal(h264Resize.readInt32BE(12), -223); // ENC_DESKTOP_SIZE
  assert.equal(h264Resize.readInt32BE(24), 50); // ENC_H264

  const fakeJpeg = Buffer.alloc(200, 0xab);
  const tight = buildRfbTightJpegUpdate(1280, 720, fakeJpeg);
  assert.equal(tight.readInt32BE(12), 7); // ENC_TIGHT
  assert.equal(tight[16], 0x90); // Tight JPEG subencoding
  // compactLength(200) = [0xc8, 0x01]
  assert.equal(tight[17], (200 & 0x7f) | 0x80);
  assert.equal(tight[18], 200 >> 7);
  assert.equal(tight.subarray(19).length, 200);

  const fence = buildServerFence(Buffer.from("p1", "latin1"));
  assert.equal(fence[0], 248);
  assert.equal(fence.readUInt32BE(4), 0x80000000);
  assert.equal(fence[8], 2);
  assert.equal(fence.subarray(9).toString("latin1"), "p1");
});

test("DesktopStatsRecorder 统计 FPS、码率、RTT、丢帧与采集/编码耗时", () => {
  const stats = new DesktopStatsRecorder("macos-native", "h264", "standard");
  stats.setGeometry(1920, 1080, 5120, 2880);
  stats.setContinuous(true);
  stats.setAccessibility(true);
  stats.recordRtt(14.6);
  stats.recordFrame(15_000, { captureMs: 16, encodeMs: 2 });
  stats.recordFrame(15_000, { captureMs: 17, encodeMs: 3 });
  stats.recordDrop();

  const snap = stats.snapshot();
  assert.equal(snap.engine, "macos-native");
  assert.equal(snap.codec, "h264");
  assert.equal(snap.width, 1920);
  assert.equal(snap.height, 1080);
  assert.equal(snap.srcWidth, 5120);
  assert.equal(snap.srcHeight, 2880);
  assert.equal(snap.rttMs, 15);
  assert.equal(snap.captureMs, 16.5);
  assert.equal(snap.encodeMs, 2.5);
  assert.equal(snap.droppedFrames, 1);
  assert.equal(snap.continuous, true);
  assert.equal(snap.accessibility, true);
  assert.ok(snap.fps > 0);
  assert.ok(snap.kbps > 0);
  assert.equal(normalizeMacQuality("invalid"), "standard");
  assert.equal(normalizeMacQuality("high"), "high");
});

test("macOS 原生采集器：编译并枚举本机显示器与权限状态", { skip: process.platform !== "darwin" || !hasSwiftc() }, async () => {
  const res = await macDesktopCheck();
  assert.equal(typeof res.screenRecording, "boolean");
  assert.equal(typeof res.accessibility, "boolean");
  assert.ok(Array.isArray(res.screens));
  if (res.screens.length > 0) {
    assert.ok(res.screens[0]!.pxW > 0 && res.screens[0]!.pxH > 0);
    assert.ok(res.screens[0]!.scale >= 1);
  }
});
