import test from "node:test";
import assert from "node:assert/strict";
import { detachedBounds, dropTarget, tabIndex, takeTab } from "../src/tab-layout.js";

const order = ["a", "b", "c", "d", "e"];
const group = () => ({ tabs: new Set(["a", "c", "e"]), activeId: "c" });

test("窗口内排序按可见标签计算，其他窗口的相对顺序不变", () => {
  const { tabs } = group();
  for (const [id, slot, result] of [["e", 0, "eac"], ["a", 2, "cea"], ["a", 1, "cae"]]) {
    const moved = order.filter(key => key !== id);
    moved.splice(tabIndex(order, tabs, id, slot), 0, id);
    assert.equal(moved.filter(key => tabs.has(key)).join(""), result);
    assert.equal(moved.filter(key => !tabs.has(key)).join(""), "bd");
  }
});

test("从其他窗口拖入可以插在头部、两标签之间或末尾", () => {
  const { tabs } = group();
  for (const [slot, result] of [[0, "bace"], [1, "abce"], [2, "acbe"], [3, "aceb"]]) {
    const moved = order.filter(key => key !== "b");
    moved.splice(tabIndex(order, tabs, "b", slot), 0, "b");
    assert.equal(moved.filter(key => key !== "d").join(""), result);
  }
  for (const slot of [-1, 4, 1.5, NaN]) assert.equal(tabIndex(order, tabs, "b", slot), -1);
});

test("拖走非当前标签保持选择，拖走当前标签优先右侧，其次左侧", () => {
  const source = group();
  takeTab(source, order, "c");
  assert.equal(source.activeId, "e");
  assert.deepEqual([...source.tabs], ["a", "e"]);
  takeTab(source, order, "e");
  assert.equal(source.activeId, "a");
  takeTab(source, order, "a");
  assert.equal(source.activeId, null);
  assert.equal(source.tabs.size, 0);
  const background = group();
  takeTab(background, order, "a");
  assert.equal(background.activeId, "c");
});

const target = {
  group: { ...group(), tabRects: [{ left: 10, right: 60 }, { left: 62, right: 180 }, { left: 182, right: 250 }] },
  bounds: { x: -900, y: -240, width: 800, height: 640 },
  content: { x: -895, y: -210, width: 790, height: 600 },
};

test("只接受内容区顶部，按标签实际宽度和缩放计算插入位置", () => {
  const hit = (x, y, zoom = 1) => dropTarget([{ ...target, zoom }], { x, y }, 40);
  assert.equal(hit(-875, -225), null);
  assert.equal(hit(-875, -170), null);
  assert.equal(hit(-875, -210).slot, 0);
  assert.equal(hit(-810, -190).slot, 1);
  assert.equal(hit(-810, -190).marker, 62);
  assert.equal(hit(-750, -190).slot, 2);
  assert.equal(hit(-750, -190, 1.5).slot, 1);
  assert.equal(hit(-200, -171).slot, 3);
  assert.equal(hit(-200, -171).marker, 250);
});

test("不能透过前景窗口把标签拖到被遮挡的标签栏", () => {
  const front = { ...target, bounds: { ...target.bounds, y: -400 }, content: { ...target.content, y: -370 } };
  const point = { x: -800, y: -200 };
  assert.equal(dropTarget([front, target], point, 40), null);
  assert.equal(dropTarget([target, front], point, 40).group, target.group);
});

test("缩放后标签栏下边界与原生页面起点一致", () => {
  for (const [zoom, height] of [[0.5, 32], [0.8, 32], [1.25, 50], [1.5, 60], [2, 80]]) {
    const edge = target.content.y + height;
    const hit = y => dropTarget([{ ...target, zoom }], { x: -800, y }, 40);
    assert.equal(hit(edge - 1)?.group, target.group);
    assert.equal(hit(edge), null);
  }
});

test("跨屏分窗限制在目标工作区并尽量露出原窗口标签栏", () => {
  const area = { x: -1280, y: 26, width: 1280, height: 900 };
  const size = { width: 1400, height: 920 };
  const point = { x: -10, y: 840 };
  assert.deepEqual(detachedBounds(point, size, area), area);
  assert.deepEqual(detachedBounds(point, size, area, { x: -1200, y: 100, width: 800 }),
    { x: -1280, y: 160, width: 1280, height: 766 });
  assert.deepEqual(detachedBounds({ x: -1279, y: 26 }, { width: 800, height: 510 }, area),
    { x: -1280, y: 26, width: 800, height: 510 });
});

test("原窗口靠近屏幕底部时，新窗口优先使用上方的可用空间", () => {
  const area = { x: 0, y: 0, width: 1200, height: 900 };
  const source = { x: 0, y: 730, width: 1000, height: 600 };
  const result = detachedBounds({ x: 700, y: 50 }, { width: 1000, height: 820 }, area, source);
  assert.ok(result.y + result.height <= source.y);
  assert.ok(result.height >= 500);
});
