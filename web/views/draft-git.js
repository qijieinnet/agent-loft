import { S, ui } from "../state.js";
import { api } from "../lib/api.js";
import { fill, h, icon, toast } from "../lib/dom.js";
import { closeMenu, placePopover, showPopover } from "../lib/overlay.js";

let current = null;
const switchingRepos = new Set();

export function assertDraftBranchReady() {
  if (switchingRepos.size && (!current?.repoRoot || switchingRepos.has(current.repoRoot))) throw new Error("正在切换分支，请稍后再试");
}

// 上下文条会随模型等信息重绘，同一目录复用按钮、探测请求和已打开的面板。
export function draftGitButton(cwd) {
  if (current && current.cwd === cwd) return current.button;
  current?.dispose();
  current = null;
  if (!cwd) return null;

  const probe = () => api(`/api/dirs/git?path=${encodeURIComponent(cwd)}`);
  const native = "popover" in HTMLElement.prototype;
  const id = "draft-git-settings";
  const button = h("button", {
    class: "ctx-item ctx-git-more", type: "button", hidden: true, title: "更多设置",
    "aria-label": "更多设置", "aria-haspopup": "dialog", "aria-controls": id, "aria-expanded": "false",
    popovertarget: native ? id : null,
  }, icon("more"));
  const target = native ? h("div", { id, popover: "auto", class: "menu popover draft-git-pop" }) : null;
  let panel = null;
  let generation = 0;
  let data;
  let checkedAt = 0;

  function position() {
    if (!panel) return;
    panel.dataset.place = "above";
    panel.style.setProperty("--room-above", `${Math.max(0, button.getBoundingClientRect().top - 14)}px`);
    placePopover(panel, button);
  }

  function closed() {
    generation++;
    panel = null;
    button.setAttribute("aria-expanded", "false");
    window.removeEventListener("resize", position);
  }

  function dispose() {
    if (panel && ui.menu === panel) closeMenu();
    target?.remove();
    closed();
  }

  function render() {
    const active = !!S.draftWorktree;
    const switching = switchingRepos.has(data.repoRoot);
    const label = active ? "基线分支" : "分支";
    const head = data.branch || data.head || "HEAD";
    const toggle = h("button", {
      type: "button", role: "switch", "aria-checked": String(active), disabled: !data.eligible || switching,
      title: data.reason, onclick: () => {
        S.draftWorktree = !active;
        S.draftWorktreeBranch = "";
        S.draftWorktreeBase = "";
        render();
        panel.querySelector('[role="switch"]').focus();
      },
    }, icon("worktree"), h("span", { class: "grow" }, "新建工作树"),
    h("span", { class: "switch", "aria-hidden": "true" }, h("span", { class: "slider" })));

    const branches = data.branches ?? [];
    const selected = active ? S.draftWorktreeBase : (data.branch ?? "");
    const select = h("select", {
      "aria-label": label, disabled: !branches.length || switching,
      onchange: async () => {
        if (active) {
          S.draftWorktreeBase = select.value;
          return;
        }
        const root = data.repoRoot;
        switchingRepos.add(root);
        select.disabled = toggle.disabled = true;
        try {
          await api("/api/dirs/git-switch", { method: "POST", body: { path: cwd, branch: select.value } });
        } catch (err) {
          toast(err.message);
        } finally {
          switchingRepos.delete(root);
        }
        if (current?.repoRoot === root) current.refresh();
      },
    }, active ? h("option", { value: "" }, `当前（${head}）`) :
      !branches.includes(selected) ? h("option", { value: selected }, head) : null,
    branches.map(b => h("option", { value: b }, b)));
    select.value = selected;
    fill(panel, h("div", { class: "pop-head" }, "更多设置"), toggle,
      !data.eligible && data.reason ? h("div", { class: "pop-head" }, data.reason) : null,
      h("label", { class: "draft-git-branch" }, icon("fork"), h("span", {}, label), select),
      active ? h("input", {
        type: "text", class: "draft-git-name", value: S.draftWorktreeBranch,
        placeholder: "新分支名（留空自动生成）", "aria-label": "新工作树分支名", maxlength: "80",
        spellcheck: "false", autocomplete: "off", oninput: e => { S.draftWorktreeBranch = e.target.value; },
      }) : null);
    position();
  }

  async function loadPanel() {
    const seq = ++generation;
    try {
      const fresh = await probe();
      if (!panel || seq !== generation) return;
      data = fresh;
      checkedAt = Date.now();
      current.repoRoot = data.repoRoot;
      if (!data.eligible) S.draftWorktree = false;
      if (!data.repoRoot) {
        button.hidden = true;
        if (native) target.hidePopover();
        else closeMenu();
        return;
      }
      const focus = document.activeElement;
      render();
      if (focus === panel || focus === button || focus === document.body || !focus.isConnected) {
        (panel.querySelector("button:enabled, select:enabled") ?? panel).focus({ preventScroll: true });
      }
    } catch (err) {
      if (!panel || seq !== generation) return;
      fill(panel, h("div", { class: "pop-error", role: "alert" }, err.message));
      position();
    }
  }

  function opened(pop) {
    panel = pop;
    pop.id = id;
    pop.classList.add("draft-git-pop");
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "更多设置");
    pop.tabIndex = -1;
    const recent = data && Date.now() - checkedAt < 15_000;
    if (recent) {
      render();
    } else {
      fill(pop, h("div", { class: "pop-head" }, "正在读取分支…"));
      position();
    }
    button.setAttribute("aria-expanded", "true");
    (pop.querySelector("button:enabled, select:enabled") ?? pop).focus({ preventScroll: true });
    window.addEventListener("resize", position);
    if (!recent) void loadPanel();
  }

  if (native) {
    document.body.append(target);
    target.addEventListener("beforetoggle", e => {
      if (e.newState === "open") delete target.dataset.place;
    });
    target.addEventListener("toggle", e => {
      if (e.newState === "open") opened(target);
      else closed();
    });
  } else {
    button.onclick = () => {
      if (panel) return closeMenu();
      const pop = showPopover(button);
      pop.onMenuClose = () => {
        if (pop.contains(document.activeElement)) button.focus();
        closed();
      };
      opened(pop);
    };
  }
  current = { cwd, button, dispose, refresh: () => { checkedAt = 0; if (panel) void loadPanel(); } };
  void probe().then(result => {
    if (current?.button !== button) return;
    data = result;
    checkedAt = Date.now();
    current.repoRoot = result.repoRoot;
    button.hidden = !result.repoRoot;
  }).catch(() => {});
  return button;
}
