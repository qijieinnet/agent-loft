import { h, toast } from "../lib/dom.js";

// A manual button also works for keyboard navigation and retrying a failed page.
export function earlierMessagesButton(scroller, { stopFollowing, read, insert, reload, isCurrent = () => true }) {
  const btn = h("button", { type: "button", class: "btn ghost small history-more", onclick: load }, "加载更早消息");
  let stale = false;
  async function load() {
    if (btn.disabled) return;
    if (stale) return reload();
    stopFollowing();
    btn.disabled = true;
    btn.textContent = "正在加载…";
    try {
      const page = await read();
      // Another conversation or a fresh snapshot replaced this timeline.
      if (!btn.isConnected || !isCurrent()) return;
      const anchor = btn.nextElementSibling;
      const top = anchor?.getBoundingClientRect().top;
      const more = insert(page, btn);
      if (!more) btn.remove();
      btn.textContent = "加载更早消息";
      delete btn.dataset.retry;
      if (anchor?.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().top - top;
    } catch (err) {
      if (!btn.isConnected || !isCurrent()) return;
      stale = err.status === 409 && !!reload;
      btn.dataset.retry = "true";
      btn.textContent = stale ? "重新加载会话" : "重试加载更早消息";
      toast(err.message);
    } finally {
      btn.disabled = false;
    }
  }
  return btn;
}

export function watchEarlierMessages(scroller, inner, isFollowing) {
  let previous = scroller.scrollTop;
  scroller.addEventListener("scroll", () => {
    const top = scroller.scrollTop;
    if (top < previous && top < 180 && !isFollowing()) {
      const button = inner.firstElementChild;
      if (button?.classList.contains("history-more") && !button.dataset.retry && !button.disabled) button.click();
    }
    previous = top;
  }, { passive: true });
}
