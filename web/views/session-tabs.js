// 只负责标签栏交互。调用方提供 { id, title, fixed?, busy?, pending?, unread?, branch?, icon?, hint?, canDelete? }，
// 以及按 id 操作的回调。归档列表、创建选项和持久化由各自页面决定。
import { fill, h, icon } from "../lib/dom.js";
import { closeMenu, placePopover, showMenu, showPopover } from "../lib/overlay.js";

export function sessionStatus(tab) {
  const state = tab.pending ? "ask" : tab.busy ? "busy" : tab.unread ? "unread" : null;
  const title = { ask: "待处理", busy: "运行中", unread: "有未读回复" }[state];
  return state && h("span", {
    class: state === "busy" ? "conv-spin" : `dot ${state}`, role: "img", title, "aria-label": title,
  });
}

export function createSessionTabs() {
  const pinned = h("div", { class: "session-pinned" });
  const track = h("div", { class: "session-track" });
  const actions = h("div", { class: "session-actions" });
  const el = h("nav", { class: "session-tabs", "aria-label": "会话窗口" }, pinned, track, actions);
  let lastClick;
  let signature;
  let options;
  const rename = (tab, anchor) => {
    const pop = showPopover(anchor, { place: "below", align: "left" });
    const input = h("input", { class: "rename-input", value: tab.title, maxlength: "80", "aria-label": options.noun + "标题" });
    const submit = options.onRename;
    pop.append(h("form", {
      class: "session-rename",
      onsubmit: (e) => {
        e.preventDefault();
        const title = input.value.trim();
        if (!title) return input.focus();
        closeMenu();
        if (title !== tab.title) submit(tab.id, title);
      },
    }, input, h("button", { type: "submit" }, "保存")));
    placePopover(pop, anchor);
    input.select();
  };

  function item(tab) {
    const active = tab.id === options.activeId;
    const editable = !tab.fixed && options.onRename;
    const select = h("button", {
      class: "session-select", type: "button", "aria-current": active ? "page" : null,
      title: [tab.title, tab.branch, tab.hint].filter(Boolean).join(" · "),
      onclick: (e) => {
        // 切换窗口时顶栏可能重绘，两次点击按 id 配对。
        const now = performance.now();
        if (editable && e.detail && lastClick?.id === tab.id && now - lastClick.at < 380) {
          lastClick = null;
          return rename(tab, select);
        }
        lastClick = e.detail ? { id: tab.id, at: now } : null;
        if (!active) options.onSelect(tab.id);
      },
      onkeydown: (e) => {
        if (editable && e.key === "F2") {
          e.preventDefault();
          rename(tab, select);
        }
      },
    }, sessionStatus(tab), tab.icon && icon(tab.icon), h("span", { class: "session-label" }, tab.title),
    tab.branch && h("span", { class: "session-branch", title: tab.branch }, icon("fork")));
    return h("div", {
      class: `session-tab${active ? " selected" : ""}`,
      oncontextmenu: tab.fixed ? null : (e) => {
        const { onClose, onDelete } = options;
        e.preventDefault();
        showMenu({ x: e.clientX, y: e.clientY }, [
          editable && { label: "重命名", onclick: () => rename(tab, select) },
          onClose && { label: "归档关闭", onclick: () => onClose(tab.id) },
          onDelete && tab.canDelete !== false && { label: "删除" + options.noun, danger: true, onclick: () => onDelete(tab.id) },
        ].filter(Boolean));
      },
    }, select, !tab.fixed && options.onClose && h("button", {
      type: "button", class: "session-close", title: "归档关闭", "aria-label": `归档关闭 ${tab.title}`,
      onclick: () => options.onClose(tab.id),
    }, "×"));
  }

  function update(next) {
    const { tabs, activeId, onCreateMenu, onHistory } = next;
    const changed = activeId !== options?.activeId;
    options = { noun: "窗口", ...next };
    const addTitle = "新建并行" + options.noun;
    el.setAttribute("aria-label", next.label ?? "会话窗口");
    const sig = JSON.stringify([tabs, activeId, !!onCreateMenu, !!onHistory]);
    if (sig === signature) return;
    signature = sig;
    const left = track.scrollLeft;
    fill(pinned, tabs.filter((t) => t.fixed).map(item));
    fill(track, tabs.filter((t) => !t.fixed).map(item));
    track.scrollLeft = left;
    fill(actions,
      h("button", { class: "session-add", title: addTitle, "aria-label": addTitle,
        onclick: () => options.onCreate(), oncontextmenu: onCreateMenu && ((e) => { e.preventDefault(); options.onCreateMenu(e.currentTarget); }),
      }, icon("plus")),
      onCreateMenu && h("button", { class: "session-options", title: "更多新建选项", "aria-label": "更多新建选项",
        "aria-haspopup": "menu", onclick: (e) => options.onCreateMenu(e.currentTarget) }, icon("down")),
      onHistory && h("button", { class: "session-history", title: "已归档" + options.noun, "aria-haspopup": "true",
        onclick: (e) => options.onHistory(e.currentTarget) }, "历史", icon("down")),
    );
    if (changed) requestAnimationFrame(() => {
      if (el.isConnected) track.querySelector(".selected")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }
  return { el, update };
}
