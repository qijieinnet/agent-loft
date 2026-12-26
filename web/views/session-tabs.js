// 通用会话窗口/话题管理组件：
//   - 仅单个主会话/主频道时隐藏顶栏标签栏与移动端副标，多会话入口收敛至右上角「更多」；
//   - 存在多个进行中会话时：PC 端（>= 769px）单行融合进顶栏，移动端（<= 768px）点按标题在底部列表切换。
import { fill, h, icon, toast } from "../lib/dom.js";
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
  const el = h("nav", { class: "session-tabs", "aria-label": "会话窗口", hidden: true }, pinned, track, actions);

  const mobileTrigger = h("button", {
    class: "session-mobile-trigger",
    type: "button",
    hidden: true,
    "aria-haspopup": "dialog",
    onclick: () => openSheet(),
  });

  const mobileMedia = typeof matchMedia === "function" ? matchMedia("(max-width: 768px)") : null;
  let lastClick;
  let signature;
  let options;
  let sheet;
  let historySheet;

  const syncFade = () => {
    const max = track.scrollWidth - track.clientWidth;
    track.dataset.fadeLeft = track.scrollLeft > 4 ? "1" : "";
    track.dataset.fadeRight = max - track.scrollLeft > 4 ? "1" : "";
  };
  track.addEventListener("scroll", syncFade, { passive: true });
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(syncFade);
    ro.observe(el);
    ro.observe(track);
  }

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

  const tabMenuItems = (tab, anchor, afterAction) => {
    const editable = !tab.fixed && options.onRename;
    const { onClose, onDelete } = options;
    return [
      editable && {
        label: "重命名",
        icon: "edit",
        onclick: () => {
          if (afterAction) {
            afterAction();
            renameModal(tab);
          } else {
            rename(tab, anchor);
          }
        },
      },
      onClose && {
        label: "归档关闭",
        onclick: () => {
          afterAction?.();
          onClose(tab.id);
        },
      },
      onDelete && tab.canDelete !== false && {
        label: "删除" + options.noun,
        icon: "trash",
        danger: true,
        onclick: () => {
          afterAction?.();
          onDelete(tab.id);
        },
      },
    ].filter(Boolean);
  };

  const renameModal = (tab) => {
    const input = h("input", { class: "rename-input", value: tab.title, maxlength: "80", "aria-label": options.noun + "标题" });
    const close = () => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
    };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    const overlay = h("div", {
      class: "overlay dialog-overlay",
      onclick: (e) => { if (e.target === overlay) close(); },
    }, h("form", {
      class: "modal session-rename-modal",
      onsubmit: (e) => {
        e.preventDefault();
        const title = input.value.trim();
        if (!title) return input.focus();
        close();
        if (title !== tab.title) options.onRename?.(tab.id, title);
      },
    },
      h("div", { class: "modal-head" }, h("h3", {}, "重命名" + options.noun), h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: close }, icon("x"))),
      h("div", { class: "session-rename-body" }, input),
      h("div", { class: "modal-foot" },
        h("button", { type: "button", class: "btn ghost", onclick: close }, "取消"),
        h("button", { type: "submit", class: "btn primary" }, "保存"),
      ),
    ));
    document.addEventListener("keydown", onKey);
    document.body.append(overlay);
    input.select();
  };

  async function openHistoryPopover(anchor) {
    if (options.onHistory) return options.onHistory(anchor);
    if (!options.loadHistory) return;
    if (document.querySelector(".popover")?.anchor === anchor) return closeMenu();
    const pop = showPopover(anchor, { place: "below" });
    pop.classList.add("session-history-pop");
    fill(pop, h("div", { class: "pop-head" }, "正在加载…"));
    placePopover(pop, anchor);
    try {
      const list = await options.loadHistory();
      if (!pop.isConnected) return;
      fill(pop, h("div", { class: "pop-head" }, list.length ? "已归档" : "暂无历史" + options.noun),
        list.map((entry) => h("div", { class: "session-history-row" },
          h("button", {
            type: "button",
            title: `恢复 ${entry.title}`,
            onclick: () => { closeMenu(); entry.onRestore(); },
          }, sessionStatus(entry), h("span", { class: "session-label" }, entry.title), entry.branch && icon("fork")),
          entry.canDelete !== false && entry.onDelete && h("button", {
            type: "button",
            title: "删除" + options.noun,
            "aria-label": `删除 ${entry.title}`,
            onclick: () => { closeMenu(); entry.onDelete(); },
          }, icon("trash")),
        )));
      placePopover(pop, anchor);
    } catch (err) {
      if (pop.isConnected) { closeMenu(); toast(err.message); }
    }
  }

  function closeHistorySheet() {
    if (!historySheet) return;
    document.removeEventListener("keydown", historySheet.onKey);
    historySheet.overlay.remove();
    historySheet = null;
  }

  async function openHistorySheet() {
    if (!options?.loadHistory) return;
    closeSheet();
    if (historySheet) return closeHistorySheet();
    const body = h("div", { class: "session-sheet-body" }, h("div", { class: "session-sheet-empty" }, "正在加载…"));
    const onKey = (e) => { if (e.key === "Escape") closeHistorySheet(); };
    const overlay = h("div", {
      class: "overlay session-sheet-overlay",
      onclick: (e) => { if (e.target === overlay) closeHistorySheet(); },
    }, h("div", { class: "modal session-sheet session-history-sheet", role: "dialog", "aria-label": "已归档" + options.noun },
      h("div", { class: "modal-head" },
        h("h3", {}, "已归档" + options.noun),
        h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: closeHistorySheet }, icon("x")),
      ),
      body,
    ));
    const current = { overlay, body, onKey };
    historySheet = current;
    document.addEventListener("keydown", onKey);
    document.body.append(overlay);
    try {
      const list = await options.loadHistory();
      if (historySheet !== current || !overlay.isConnected) return;
      fill(body, list.length
        ? h("div", { class: "session-sheet-history-list" }, list.map((entry) => h("div", { class: "session-sheet-row" },
            h("button", {
              type: "button",
              class: "session-sheet-pick",
              title: `恢复 ${entry.title}`,
              onclick: () => { closeHistorySheet(); entry.onRestore(); },
            },
              sessionStatus(entry),
              h("span", { class: "session-sheet-title" }, entry.title),
              entry.branch && h("span", { class: "session-branch", title: entry.branch }, icon("fork")),
            ),
            entry.canDelete !== false && entry.onDelete && h("button", {
              type: "button",
              class: "icon-btn session-sheet-del",
              "aria-label": `删除 ${entry.title}`,
              onclick: () => { closeHistorySheet(); entry.onDelete(); },
            }, icon("trash")),
          )))
        : h("div", { class: "session-sheet-empty" }, "暂无已归档" + options.noun));
    } catch (err) {
      if (historySheet === current) { closeHistorySheet(); toast(err.message); }
    }
  }

  async function openHistory(anchor) {
    if (!options) return;
    if (mobileMedia?.matches || !anchor?.isConnected) {
      if (options.loadHistory) return openHistorySheet();
    }
    return openHistoryPopover(anchor);
  }

  // ---------- 移动端底部窗口切换面板 ----------

  function closeSheet() {
    if (!sheet) return;
    document.removeEventListener("keydown", sheet.onKey);
    sheet.overlay.remove();
    sheet = null;
  }

  function renderSheetContent() {
    if (!sheet || !options) return;
    const { tabs, activeId, noun, createOptions, hasHistory, loadHistory, onSelect, onCreate } = options;
    const listEl = h("div", { class: "session-sheet-list" },
      tabs.map((tab) => {
        const active = tab.id === activeId;
        const menu = tab.fixed ? [] : tabMenuItems(tab, null, closeSheet);
        return h("div", { class: `session-sheet-row${active ? " selected" : ""}` },
          h("button", {
            type: "button",
            class: "session-sheet-pick",
            "aria-current": active ? "page" : null,
            onclick: () => {
              closeSheet();
              if (!active) onSelect(tab.id);
            },
          },
            sessionStatus(tab),
            h("span", { class: "session-sheet-title" }, tab.title),
            tab.branch && h("span", { class: "session-branch", title: tab.branch }, icon("fork")),
          ),
          menu.length > 0 && h("button", {
            type: "button",
            class: "icon-btn session-sheet-more",
            title: noun + "操作",
            "aria-label": `${tab.title} 操作`,
            onclick: (e) => showMenu(e.currentTarget, menu),
          }, icon("more")),
        );
      }),
    );

    const createRow = createOptions?.length
      ? h("div", { class: "session-sheet-create" },
          createOptions.map((opt) => h("button", {
            type: "button",
            class: "session-sheet-chip",
            onclick: () => { closeSheet(); opt.onclick(); },
          }, icon(opt.icon || "plus"), h("span", {}, opt.shortLabel ?? opt.label))),
        )
      : h("div", { class: "session-sheet-create" },
          h("button", {
            type: "button",
            class: "session-sheet-chip",
            onclick: () => { closeSheet(); onCreate(); },
          }, icon("plus"), h("span", {}, "新建" + noun)),
        );

    let historyBlock = null;
    if (hasHistory && loadHistory) {
      const historyList = h("div", { class: "session-sheet-history-list", hidden: !sheet.historyOpen });
      if (sheet.historyOpen) {
        if (sheet.historyLoading) {
          fill(historyList, h("div", { class: "session-sheet-empty" }, "正在加载…"));
        } else {
          const items = sheet.historyItems ?? [];
          fill(historyList, items.length
            ? items.map((entry) => h("div", { class: "session-sheet-row" },
                h("button", {
                  type: "button",
                  class: "session-sheet-pick",
                  onclick: () => { closeSheet(); entry.onRestore(); },
                },
                  sessionStatus(entry),
                  h("span", { class: "session-sheet-title" }, entry.title),
                  entry.branch && h("span", { class: "session-branch", title: entry.branch }, icon("fork")),
                ),
                entry.canDelete !== false && entry.onDelete && h("button", {
                  type: "button",
                  class: "icon-btn session-sheet-del",
                  "aria-label": `删除 ${entry.title}`,
                  onclick: () => { closeSheet(); entry.onDelete(); },
                }, icon("trash")),
              ))
            : h("div", { class: "session-sheet-empty" }, "暂无已归档" + noun));
        }
      }
      historyBlock = h("div", { class: "session-sheet-history" },
        h("button", {
          type: "button",
          class: "session-sheet-history-toggle",
          "aria-expanded": String(!!sheet.historyOpen),
          onclick: async () => {
            if (!sheet) return;
            sheet.historyOpen = !sheet.historyOpen;
            if (sheet.historyOpen && !sheet.historyLoaded) {
              sheet.historyLoading = true;
              renderSheetContent();
              try {
                sheet.historyItems = await loadHistory();
                sheet.historyLoaded = true;
              } catch (err) {
                toast(err.message);
                sheet.historyOpen = false;
              } finally {
                if (sheet) sheet.historyLoading = false;
              }
            }
            renderSheetContent();
          },
        }, icon("clock"), h("span", {}, "已归档"), icon("down")),
        historyList,
      );
    }

    fill(sheet.body, listEl, createRow, historyBlock);
  }

  function openSheet() {
    if (!options) return;
    closeHistorySheet();
    if (sheet) return closeSheet();
    const body = h("div", { class: "session-sheet-body" });
    const onKey = (e) => { if (e.key === "Escape") closeSheet(); };
    const overlay = h("div", {
      class: "overlay session-sheet-overlay",
      onclick: (e) => { if (e.target === overlay) closeSheet(); },
    }, h("div", { class: "modal session-sheet", role: "dialog", "aria-label": options.label ?? "会话窗口" },
      h("div", { class: "modal-head" },
        h("h3", {}, options.label ?? "会话窗口"),
        h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: closeSheet }, icon("x")),
      ),
      body,
    ));
    sheet = { overlay, body, onKey, historyOpen: false, historyLoaded: false, historyLoading: false, historyItems: [] };
    document.addEventListener("keydown", onKey);
    document.body.append(overlay);
    renderSheetContent();
  }

  // ---------- 桌面端单项渲染 ----------

  function item(tab) {
    const active = tab.id === options.activeId;
    const editable = !tab.fixed && options.onRename;
    const select = h("button", {
      class: "session-select", type: "button", "aria-current": active ? "page" : null,
      title: [tab.title, tab.branch, tab.hint].filter(Boolean).join(" · "),
      onclick: (e) => {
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
    }, sessionStatus(tab), h("span", { class: "session-label" }, tab.title),
    tab.branch && h("span", { class: "session-branch", title: tab.branch }, icon("fork")));
    return h("div", {
      class: `session-tab${active ? " selected" : ""}`,
      oncontextmenu: tab.fixed ? null : (e) => {
        e.preventDefault();
        showMenu({ x: e.clientX, y: e.clientY }, tabMenuItems(tab, select));
      },
    }, select, !tab.fixed && options.onClose && h("button", {
      type: "button", class: "session-close", title: "归档关闭", "aria-label": `归档关闭 ${tab.title}`,
      onclick: () => options.onClose(tab.id),
    }, icon("x")));
  }

  function update(next) {
    const { tabs, activeId, createOptions, onCreateMenu, hasHistory, onHistory } = next;
    const changed = activeId !== options?.activeId;
    const hasMenu = !!(createOptions?.length || onCreateMenu);
    const showHistory = !!(hasHistory || onHistory);
    options = { noun: "窗口", ...next, hasHistory: showHistory };
    const addTitle = "新建并行" + options.noun;
    el.setAttribute("aria-label", next.label ?? "会话窗口");

    const openCreateMenu = createOptions?.length
      ? (anchor) => showMenu(anchor, createOptions)
      : onCreateMenu;

    const sig = JSON.stringify([tabs, activeId, hasMenu, showHistory, options.noun, options.label]);
    if (sig === signature) return;
    signature = sig;

    const multi = tabs.length > 1;
    el.hidden = !multi;

    const prevTrack = track.scrollLeft;
    fill(pinned, multi ? tabs.filter((t) => t.fixed).map(item) : []);
    fill(track, multi ? tabs.filter((t) => !t.fixed).map(item) : []);
    track.scrollLeft = prevTrack;

    fill(actions,
      multi && h("button", {
        class: "icon-btn session-add", type: "button",
        title: hasMenu ? `${addTitle}（右键更多选项）` : addTitle,
        "aria-label": addTitle,
        onclick: () => options.onCreate(),
        oncontextmenu: openCreateMenu && ((e) => { e.preventDefault(); openCreateMenu(e.currentTarget); }),
      }, icon("plus")),
      multi && showHistory && h("button", {
        class: "icon-btn session-history", type: "button",
        title: "已归档" + options.noun, "aria-label": "已归档" + options.noun,
        "aria-haspopup": "true", onclick: (e) => void openHistoryPopover(e.currentTarget),
      }, icon("clock")),
    );

    // 只有多个会话同时进行时才在移动端标题后展示切换入口；单会话时收敛至右上角「更多」。
    const current = tabs.find((t) => t.id === activeId) ?? tabs[0];
    mobileTrigger.hidden = !multi || !current;
    if (multi && current) {
      const others = tabs.filter((t) => t.id !== current.id);
      const otherState = others.some((t) => t.pending) ? "ask"
        : others.some((t) => t.busy) ? "busy"
          : others.some((t) => t.unread) ? "unread" : null;
      fill(mobileTrigger,
        sessionStatus(current),
        h("span", { class: "session-mobile-name" }, current.title),
        h("span", { class: "session-mobile-caret", "aria-hidden": "true" }, icon("down")),
        otherState && h("span", { class: otherState === "busy" ? "conv-spin" : `dot ${otherState}`, "aria-hidden": "true" }),
      );
      mobileTrigger.setAttribute("aria-label", `切换${options.noun}，当前：${current.title}`);
    }

    if (sheet) renderSheetContent();

    requestAnimationFrame(() => {
      if (!el.isConnected || el.hidden) return;
      if (changed) track.querySelector(".selected")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      syncFade();
    });
  }

  return { el, mobileTrigger, update, openHistory };
}
