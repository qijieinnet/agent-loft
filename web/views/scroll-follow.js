// 普通聊天与群组共用的滚动跟随与折叠面板定位控制：
//   - 嵌套可滚动容器（如过程列表 .steps ol、代码块）内滚动时不误关外层自动跟随；
//   - 仅向上滚离底部时退出跟随，手动滚回底部时自动恢复跟随；
//   - 展开/折叠过程（.steps）或委托（.ch-collab）时区分底部进行中与历史回顾：
//     底部进行中保持/开启跟随并随内容增长滚到底，历史或折叠时把点击的 summary 锚定在原视口位置不突跳。

const REENGAGE_GAP = 24;

/** 判断事件目标是否位于可独立纵向滚动的内层容器内，且该容器在本次方向上还能继续滚动 */
export function isNestedScrollTarget(scroller, target, deltaY = 0) {
  for (let el = target instanceof Element ? target : target?.parentElement; el && el !== scroller; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1) continue;
    const oy = getComputedStyle(el).overflowY;
    if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") continue;
    if (deltaY < 0 && el.scrollTop > 0) return true;
    if (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
    if (deltaY === 0) return true;
  }
  return false;
}

/**
 * 绑定聊天滚动容器的用户滚动监听：
 * - 向上滚 / 拖滚动条 / 键盘翻页退出跟随；
 * - 用户手动向下滚回底部（距离底部 <= 24px）时自动恢复跟随；
 * - 内层过程列表/代码块滚动不误伤外层跟随状态。
 */
export function bindScrollFollow(scroller, {
  isFollowing,
  setFollowing,
  stopFollowing,
  onScroll,
  isProgrammatic = () => false,
}) {
  let lastTop = scroller.scrollTop;
  let touchY = null;
  let userScrolling = false;
  let userScrollTimer = 0;

  const markUserScrolling = () => {
    userScrolling = true;
    clearTimeout(userScrollTimer);
    userScrollTimer = setTimeout(() => {
      userScrolling = false;
    }, 350);
  };

  scroller.addEventListener("wheel", (e) => {
    if (isNestedScrollTarget(scroller, e.target, e.deltaY)) return;
    markUserScrolling();
    if (e.deltaY < 0) {
      stopFollowing();
    } else if (e.deltaY > 0 && !isFollowing()) {
      const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (dist <= REENGAGE_GAP) setFollowing(true);
    }
  }, { passive: true });

  scroller.addEventListener("touchstart", (e) => {
    touchY = e.touches[0]?.clientY ?? null;
  }, { passive: true });

  scroller.addEventListener("touchmove", (e) => {
    const y = e.touches[0]?.clientY;
    const deltaY = touchY != null && y != null ? touchY - y : 0;
    if (y != null) touchY = y;
    if (isNestedScrollTarget(scroller, e.target, deltaY)) return;
    markUserScrolling();
    if (deltaY < -2) stopFollowing();
  }, { passive: true });

  scroller.addEventListener("touchend", () => {
    touchY = null;
  }, { passive: true });

  // 点在滚动条轨道/滑块上时事件目标是滚动容器本身
  scroller.addEventListener("pointerdown", (e) => {
    if (e.target !== scroller) return;
    markUserScrolling();
    stopFollowing();
  });

  scroller.addEventListener("keydown", (e) => {
    if (["PageUp", "ArrowUp", "Home"].includes(e.key)) {
      markUserScrolling();
      stopFollowing();
    } else if (["PageDown", "ArrowDown", "End", " "].includes(e.key)) {
      markUserScrolling();
      if (e.key === "End") setFollowing(true);
    }
  });

  scroller.addEventListener("scroll", () => {
    const top = scroller.scrollTop;
    const dist = scroller.scrollHeight - top - scroller.clientHeight;
    if (!isFollowing() && userScrolling && !isProgrammatic() && top > lastTop && dist <= REENGAGE_GAP) {
      setFollowing(true);
    }
    lastTop = top;
    onScroll?.();
  }, { passive: true });
}

/**
 * 保护 <details>（过程 .steps / 委托 .ch-collab）展开与折叠时的滚动条稳定性：
 * - 展开底部或进行中的过程/委托时，保持或开启自动跟随，确保后续新增步骤/流式内容自动滚到最后；
 * - 展开上方历史消息的过程/委托或折叠面板时，把点击的 <summary> 锚定在原视口位置，避免滚动条突跳。
 */
export function createDetailsScrollGuard({
  getScroller,
  getSpacer,
  isFollowing,
  setFollowing,
  stopFollowing,
  fitSpacer,
  afterLayout,
  updateToBottom,
  isTailDetails,
}) {
  const snapshots = new WeakMap();

  function beforeToggle(details, summary) {
    const scroller = getScroller();
    if (!scroller || !details || !summary?.isConnected) return;
    const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    snapshots.set(details, {
      top: summary.getBoundingClientRect().top,
      wasFollowing: isFollowing(),
      wasNearBottom: dist < 120,
    });
  }

  function isDetailsNearContentBottom(scroller, details) {
    const spacerH = getSpacer?.()?.offsetHeight ?? 0;
    const scrollerRect = scroller.getBoundingClientRect();
    const detailsBottom = details.getBoundingClientRect().bottom - scrollerRect.top + scroller.scrollTop;
    const contentBottom = Math.max(0, scroller.scrollHeight - spacerH);
    return contentBottom - detailsBottom < 180;
  }

  function onToggle(open, details, summary, { live = false } = {}) {
    const scroller = getScroller();
    const snap = snapshots.get(details);
    snapshots.delete(details);
    if (!scroller || !snap || !summary?.isConnected) return;

    const tail = !!isTailDetails?.(details);

    if (open) {
      const atContentBottom = isDetailsNearContentBottom(scroller, details);
      if (tail && atContentBottom && (snap.wasFollowing || snap.wasNearBottom || live)) {
        setFollowing(true);
        afterLayout?.();
        return;
      }
      // 展开上方历史或回复中间的过程/委托：退出跟随，钉住被点击的 summary
      if (snap.wasFollowing) stopFollowing();
      const delta = summary.getBoundingClientRect().top - snap.top;
      if (Math.abs(delta) > 1) scroller.scrollTop += delta;
      updateToBottom?.();
      return;
    }

    // 折叠过程/委托
    if (tail && snap.wasFollowing) {
      // 底部跟随态折叠：同步重算留白并贴合，避免留白与布局跨帧闪跳
      fitSpacer?.();
      afterLayout?.();
      return;
    }
    if (!tail && snap.wasFollowing) stopFollowing();
    const delta = summary.getBoundingClientRect().top - snap.top;
    if (Math.abs(delta) > 1) scroller.scrollTop += delta;
    updateToBottom?.();
  }

  return { beforeToggle, onToggle };
}
