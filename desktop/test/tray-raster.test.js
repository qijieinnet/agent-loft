import assert from "node:assert/strict";
import test from "node:test";
import { rasterizeQuotaBars } from "../src/tray-raster.js";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function assertValidPng(buf, expectedW, expectedH) {
  assert.ok(Buffer.isBuffer(buf), "输出必须是 Buffer");
  assert.equal(buf.subarray(0, 8).compare(PNG_SIG), 0, "PNG 文件头签名必须合法");
  assert.equal(buf.readUInt32BE(16), expectedW, "PNG 宽度应匹配");
  assert.equal(buf.readUInt32BE(20), expectedH, "PNG 高度应匹配");
  assert.ok(buf.length > 80, "PNG 内容不应为空");
}

test("rasterizeQuotaBars：split 模式渲染单环、双弧与设备资源图标为合法 @2x PNG", () => {
  const bars = [
    { key: "s1:codex", agent: "codex", ring: 72 },
    { key: "s1:claude", agent: "claude", top: 80, bottom: 35 },
    { key: "s1:agy", agent: "agy", ring: 50 },
    { key: "s1:gemini", agent: "gemini", ring: 100 },
    { key: "s1:cpu", kind: "metric", metric: "cpu", ring: 34 },
    { key: "s1:mem", kind: "metric", metric: "mem", ring: 62 },
    { key: "s1:disk", kind: "metric", metric: "disk", ring: 81 },
  ];
  const images = rasterizeQuotaBars(bars, { height: 22, scale: 2, split: true });
  assert.equal(images.length, bars.length);
  for (const img of images) {
    assert.equal(img.width, 18);
    assert.equal(img.height, 22);
    assertValidPng(img.png, 36, 44);
  }
  // 不同图标渲染出的 PNG 字节应当不同
  assert.notEqual(images[0].png.compare(images[1].png), 0);
  assert.notEqual(images[4].png.compare(images[5].png), 0);
});

test("rasterizeQuotaBars：合并模式与 Windows 深浅色正方形主题正常输出", () => {
  const bars = [
    { agent: "codex", ring: 40 },
    { agent: "claude", top: 60, bottom: 20 },
  ];
  const merged = rasterizeQuotaBars(bars, { height: 22, scale: 2, split: false });
  assert.equal(merged.width, 18 * 2 + 16);
  assertValidPng(merged.png, (18 * 2 + 16) * 2, 44);

  const winDark = rasterizeQuotaBars(bars, {
    height: 18,
    scale: 2,
    split: true,
    theme: { fg: "#ffffff", track: "rgba(255,255,255,0.34)" },
  });
  const winLight = rasterizeQuotaBars(bars, {
    height: 18,
    scale: 2,
    split: true,
    theme: { fg: "#1b1b1f", track: "rgba(0,0,0,0.28)" },
  });
  assertValidPng(winDark[0].png, 36, 36);
  assertValidPng(winLight[0].png, 36, 36);
  assert.notEqual(winDark[0].png.compare(winLight[0].png), 0);
});
