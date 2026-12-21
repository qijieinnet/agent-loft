import test from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 前端模块没有类型声明
import { bindScrollFollow, createDetailsScrollGuard, isNestedScrollTarget } from "../web/views/scroll-follow.js";

class FakeElement {
  listeners = new Map<string, Array<(e: any) => void>>();
  scrollTop = 0;
  scrollHeight = 1000;
  clientHeight = 400;
  offsetHeight = 0;
  parentElement: FakeElement | null = null;
  overflowY = "visible";
  rectTop = 0;
  rectBottom = 0;
  isConnected = true;

  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: Record<string, any> = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  getBoundingClientRect() {
    return { top: this.rectTop, bottom: this.rectBottom };
  }
}

function withFakeDom(fn: () => void) {
  const prevElement = (globalThis as any).Element;
  const prevGetComputedStyle = (globalThis as any).getComputedStyle;
  (globalThis as any).Element = FakeElement;
  (globalThis as any).getComputedStyle = (el: FakeElement) => ({ overflowY: el.overflowY });
  try {
    fn();
  } finally {
    (globalThis as any).Element = prevElement;
    (globalThis as any).getComputedStyle = prevGetComputedStyle;
  }
}

test("isNestedScrollTarget：仅在内层可滚动容器仍有余量时拦截，到达边界后放行给外层", () => {
  withFakeDom(() => {
    const scroller = new FakeElement();
    scroller.overflowY = "auto";
    const stepsOl = new FakeElement();
    stepsOl.overflowY = "auto";
    stepsOl.scrollHeight = 600;
    stepsOl.clientHeight = 320;
    stepsOl.scrollTop = 100;
    stepsOl.parentElement = scroller;
    const li = new FakeElement();
    li.parentElement = stepsOl;

    assert.equal(isNestedScrollTarget(scroller, li, -60), true);
    assert.equal(isNestedScrollTarget(scroller, li, 60), true);

    // 滚到内层顶部后继续向上滚：放行给外层
    stepsOl.scrollTop = 0;
    assert.equal(isNestedScrollTarget(scroller, li, -60), false);
    assert.equal(isNestedScrollTarget(scroller, li, 60), true);

    // 滚到内层底部后继续向下滚：放行给外层
    stepsOl.scrollTop = 280;
    assert.equal(isNestedScrollTarget(scroller, li, 60), false);
    assert.equal(isNestedScrollTarget(scroller, li, -60), true);
  });
});

test("bindScrollFollow：向上滚停止跟随，滚回底部自动恢复；内层过程滚动不误关外层跟随", () => {
  withFakeDom(() => {
    const scroller = new FakeElement();
    scroller.overflowY = "auto";
    scroller.scrollHeight = 1400;
    scroller.clientHeight = 400;
    scroller.scrollTop = 1000;

    const stepsOl = new FakeElement();
    stepsOl.overflowY = "auto";
    stepsOl.scrollHeight = 600;
    stepsOl.clientHeight = 320;
    stepsOl.scrollTop = 120;
    stepsOl.parentElement = scroller;

    let follow = true;
    let scrollCallbacks = 0;
    bindScrollFollow(scroller, {
      isFollowing: () => follow,
      setFollowing: (v: boolean) => { follow = v; },
      stopFollowing: () => { follow = false; },
      onScroll: () => { scrollCallbacks++; },
    });

    // 在过程列表内向上滚动：外层跟随不受影响
    scroller.dispatch("wheel", { target: stepsOl, deltaY: -80 });
    assert.equal(follow, true);

    // 在消息区向上滚动：立即退出跟随
    scroller.dispatch("wheel", { target: scroller, deltaY: -120 });
    assert.equal(follow, false);
    scroller.scrollTop = 800;
    scroller.dispatch("scroll");
    assert.equal(follow, false);

    // 手动向下滚回底部：自动恢复跟随
    scroller.dispatch("wheel", { target: scroller, deltaY: 220 });
    scroller.scrollTop = 990;
    scroller.dispatch("scroll");
    assert.equal(follow, true);
    assert.ok(scrollCallbacks >= 2);
  });
});

test("createDetailsScrollGuard：底部实时过程展开保持跟随，历史/上方过程展开与折叠钉住 summary 不跳动", () => {
  withFakeDom(() => {
    const scroller = new FakeElement();
    scroller.scrollHeight = 1400;
    scroller.clientHeight = 400;
    scroller.scrollTop = 1000;
    scroller.rectTop = 0;
    scroller.rectBottom = 400;

    const spacer = new FakeElement();
    spacer.offsetHeight = 0;

    let follow = true;
    let afterLayoutCalls = 0;
    let updateBtnCalls = 0;
    let tailMatch = true;

    const guard = createDetailsScrollGuard({
      getScroller: () => scroller,
      getSpacer: () => spacer,
      isFollowing: () => follow,
      setFollowing: (v: boolean) => { follow = v; },
      stopFollowing: () => { follow = false; },
      fitSpacer: () => {},
      afterLayout: () => { afterLayoutCalls++; },
      updateToBottom: () => { updateBtnCalls++; },
      isTailDetails: () => tailMatch,
    });

    // 场景 1：底部正在流式输出的过程展开（下方无长正文）-> 开启跟随并立即对齐到底部
    const liveDetails = new FakeElement();
    const liveSummary = new FakeElement();
    liveSummary.rectTop = 320;
    liveDetails.rectBottom = 380;
    follow = false; // 即使之前手动滚过，只要就在底部展开实时过程也应恢复跟随
    guard.beforeToggle(liveDetails, liveSummary);
    scroller.scrollHeight = 1650;
    liveDetails.rectBottom = 630;
    guard.onToggle(true, liveDetails, liveSummary, { live: true });
    assert.equal(follow, true);
    assert.equal(afterLayoutCalls, 1);

    // 场景 2：长正文已生成在过程下方，用户点击顶部过程展开 -> 退出跟随并锚定 summary，不甩回底部
    const midDetails = new FakeElement();
    const midSummary = new FakeElement();
    scroller.scrollHeight = 2200;
    scroller.scrollTop = 1800;
    midSummary.rectTop = 120;
    midDetails.rectBottom = 150;
    follow = true;
    guard.beforeToggle(midDetails, midSummary);
    // 模拟展开后浏览器把 summary 位置推偏了 +60px
    midSummary.rectTop = 180;
    midDetails.rectBottom = 420; // contentBottom=2200，detailsBottom=2220-? Wait: 420+1800=2220 -> 让正文在下方
    scroller.scrollHeight = 2600;
    guard.onToggle(true, midDetails, midSummary, { live: true });
    assert.equal(follow, false);
    assert.equal(scroller.scrollTop, 1860);
    assert.equal(updateBtnCalls, 1);

    // 场景 3：历史消息展开/折叠 -> 锚定 summary 不跳动
    tailMatch = false;
    const oldDetails = new FakeElement();
    const oldSummary = new FakeElement();
    scroller.scrollTop = 500;
    oldSummary.rectTop = 200;
    follow = true;
    guard.beforeToggle(oldDetails, oldSummary);
    oldSummary.rectTop = 165; // 偏移 -35px
    guard.onToggle(false, oldDetails, oldSummary, { live: false });
    assert.equal(follow, false);
    assert.equal(scroller.scrollTop, 465);
  });
});
