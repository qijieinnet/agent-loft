// Bot 与群组共用的斜杠快捷指令编辑面板与匹配工具。
// 所有快捷指令完全归属对应 Bot 或群组，不混入引擎内置命令。
import { fill, h, icon, toast } from "../lib/dom.js";
import { confirmDialog, modal, showMenu } from "../lib/overlay.js";

export const SCOPED_CMD_NAME_RE = /^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff_-]{0,31}$/;

function oneLine(text, max = 90) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function scopedCommandEntries(commands) {
  const out = [];
  for (const c of commands ?? []) {
    if (!c || typeof c.name !== "string" || !c.name.trim() || typeof c.prompt !== "string" || !c.prompt.trim()) continue;
    const hasArgs = c.prompt.includes("$ARGUMENTS");
    out.push({
      name: c.name,
      ...(hasArgs ? { args: "<参数>" } : {}),
      description: c.description || oneLine(c.prompt, 80),
      prompt: c.prompt,
      runnable: !hasArgs,
      source: "scoped",
    });
  }
  return out;
}

/** 名称前缀 > 名称包含 > 说明/提示词包含；同档内保持用户排序 */
export function matchScopedCommands(list, q) {
  if (!q) return list;
  const tiers = [[], [], []];
  for (const c of list) {
    const name = c.name.toLowerCase();
    const desc = `${c.description ?? ""} ${c.prompt ?? ""}`.toLowerCase();
    if (name.startsWith(q)) tiers[0].push(c);
    else if (name.includes(q)) tiers[1].push(c);
    else if (desc.includes(q)) tiers[2].push(c);
  }
  return tiers.flat();
}

export function summarizeScopedCommands(commands) {
  const list = Array.isArray(commands) ? commands : [];
  if (!list.length) return "未配置";
  const preview = list.slice(0, 2).map((c) => `/${c.name}`).join(" ");
  return list.length > 2 ? `${list.length} 条 · ${preview}` : preview;
}

function insertAtCursor(textarea, token) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  textarea.value = `${textarea.value.slice(0, start)}${token}${textarea.value.slice(end)}`;
  const next = start + token.length;
  textarea.setSelectionRange(next, next);
  textarea.focus();
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function openScopedCommandDialog({ entry, taken, readOnly, scopeLabel }, onCommit) {
  const name = h("input", {
    value: entry?.name ?? "",
    placeholder: "如 review、发布、日报",
    autocomplete: "off",
    spellcheck: "false",
    disabled: readOnly,
  });
  const desc = h("input", {
    value: entry?.description ?? "",
    placeholder: "一句话说明（可选）",
    maxlength: 200,
    disabled: readOnly,
  });
  const prompt = h("textarea", {
    rows: 7,
    placeholder: "发送此指令时自动展开的内容…",
    disabled: readOnly,
  });
  prompt.value = entry?.prompt ?? "";
  const err = h("div", { class: "error-text" });

  const insertBtn = !readOnly
    ? h(
        "button",
        {
          type: "button",
          class: "scmd-var-btn",
          title: "在光标处插入参数占位符",
          onclick: () => insertAtCursor(prompt, "$ARGUMENTS"),
        },
        "+ $ARGUMENTS",
      )
    : null;

  const ok = !readOnly ? h("button", { type: "button", class: "btn primary" }, entry ? "保存" : "添加") : null;
  const copyBtn = readOnly && entry
    ? h("button", {
        type: "button",
        class: "btn primary",
        onclick: () => {
          void navigator.clipboard?.writeText(`/${entry.name}`).then(() => toast(`已复制 /${entry.name}`));
          close();
        },
      }, `复制 /${entry.name}`)
    : null;

  const submit = async () => {
    if (readOnly) return;
    const n = name.value.trim().replace(/^[/／]+/, "").toLowerCase();
    const p = prompt.value.trim();
    let problem = "";
    if (!SCOPED_CMD_NAME_RE.test(n)) problem = "指令名支持中文、小写字母、数字、- 和 _，最长 32 字";
    else if (taken.includes(n)) problem = `已有 /${n}，换一个名称`;
    else if (!p) problem = "提示词不能为空";
    err.textContent = problem;
    if (problem) return;
    ok.disabled = true;
    try {
      const saved = await onCommit({ name: n, description: desc.value.trim(), prompt: p });
      if (saved) close();
    } catch (e) {
      err.textContent = e?.message || "保存失败";
    } finally {
      ok.disabled = false;
    }
  };
  if (ok) ok.onclick = () => void submit();

  const close = modal({
    editor: true,
    title: readOnly ? `/${entry?.name ?? ""}` : entry ? `编辑 /${entry.name}` : `新建${scopeLabel}指令`,
    body: h(
      "div",
      { class: "modal-body scmd-modal" },
      h(
        "label",
        { class: "field" },
        h("span", {}, "指令名"),
        h("div", { class: "cmd-name-input" }, h("span", {}, "/"), name),
      ),
      h("label", { class: "field" }, h("span", {}, "说明"), desc),
      h(
        "div",
        { class: "field" },
        h("div", { class: "scmd-field-head" }, h("span", {}, "触发提示词"), insertBtn),
        prompt,
      ),
      err,
    ),
    foot: h("div", { class: "modal-foot" }, ok, copyBtn),
  });
  if (!readOnly) setTimeout(() => (entry ? prompt : name).focus(), 0);
}

/**
 * 渲染 Bot / 群组抽屉内的「快捷指令」配置子页。
 * 每次增删改或拖拽排序均立即持久化，改完回到输入框打 `/` 立即可用。
 */
export function renderScopedCommandsPanel({ commands = [], readOnly = false, scopeLabel = "快捷", onSave }) {
  let list = (commands ?? []).map((c) => ({ name: c.name, description: c.description ?? "", prompt: c.prompt }));
  let filter = "";
  let saving = false;
  let dragFrom = -1;

  const wrap = h("div", { class: "scmd-panel" });
  const tools = h("div", { class: "scmd-tools" });
  const listEl = h("div", { class: "scmd-list" });
  const search = h("input", {
    class: "scmd-search",
    type: "search",
    placeholder: "筛选指令",
    "aria-label": "筛选指令",
    oninput: () => {
      filter = search.value.trim().replace(/^[/／]+/, "").toLowerCase();
      paint();
    },
  });

  const persist = async (next, msg) => {
    if (saving || readOnly) return false;
    saving = true;
    wrap.classList.add("is-saving");
    try {
      const saved = await onSave(next);
      list = Array.isArray(saved) ? saved.map((c) => ({ name: c.name, description: c.description ?? "", prompt: c.prompt })) : next;
      paint();
      if (msg) toast(msg);
      return true;
    } catch (err) {
      toast(err?.message || "保存失败");
      return false;
    } finally {
      saving = false;
      wrap.classList.remove("is-saving");
    }
  };

  const move = (from, to) => {
    if (readOnly || to < 0 || to >= list.length || from === to) return;
    const next = [...list];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    void persist(next);
  };

  const openAdd = () => {
    if (readOnly) return;
    openScopedCommandDialog({ entry: null, taken: list.map((c) => c.name), readOnly: false, scopeLabel }, (entry) =>
      persist([...list, entry], `已添加 /${entry.name}`),
    );
  };

  const openEdit = (item, idx) => {
    openScopedCommandDialog(
      { entry: item, taken: list.filter((_, i) => i !== idx).map((c) => c.name), readOnly, scopeLabel },
      (entry) => persist(list.map((x, i) => (i === idx ? entry : x)), `已更新 /${entry.name}`),
    );
  };

  const removeItem = async (item, idx) => {
    if (readOnly) return;
    const ok = await confirmDialog({
      title: `删除 /${item.name}？`,
      message: "删除后在输入框输入 / 时将不再出现。",
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    void persist(list.filter((_, i) => i !== idx), `已删除 /${item.name}`);
  };

  const paint = () => {
    const showSearch = list.length > 4 || !!filter;
    fill(
      tools,
      showSearch ? search : h("span", { class: "scmd-count" }, list.length ? `${list.length} 条指令` : "输入 / 呼出"),
      !readOnly
        ? h("button", { type: "button", class: "btn primary small", onclick: openAdd }, icon("plus"), "新建指令")
        : null,
    );

    const rows = list
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => !filter || c.name.toLowerCase().includes(filter) || `${c.description} ${c.prompt}`.toLowerCase().includes(filter));

    if (!list.length) {
      fill(
        listEl,
        h(
          "div",
          { class: "scmd-empty" },
          h("div", { class: "scmd-empty-mark", "aria-hidden": "true" }, "/"),
          h("div", { class: "scmd-empty-title" }, readOnly ? "尚未配置快捷指令" : `配置${scopeLabel}专属斜杠指令`),
          !readOnly
            ? h("button", { type: "button", class: "btn primary small", onclick: openAdd }, icon("plus"), "添加第一条指令")
            : null,
        ),
      );
      return;
    }

    if (!rows.length) {
      fill(
        listEl,
        h(
          "div",
          { class: "scmd-empty compact" },
          h("span", { class: "muted" }, "没有匹配的指令"),
          h("button", {
            type: "button",
            class: "btn ghost small",
            onclick: () => {
              filter = search.value = "";
              paint();
            },
          }, "清除"),
        ),
      );
      return;
    }

    fill(
      listEl,
      ...rows.map(({ c, i }) => {
        const hasArgs = c.prompt.includes("$ARGUMENTS");
        const canDrag = !readOnly && !filter && list.length > 1;
        const card = h(
          "div",
          {
            class: "scmd-card",
            draggable: canDrag ? "true" : "false",
            ondragstart: (e) => {
              if (!canDrag) return;
              dragFrom = i;
              e.dataTransfer.effectAllowed = "move";
              card.classList.add("dragging");
            },
            ondragend: () => card.classList.remove("dragging"),
            ondragover: (e) => {
              if (!canDrag) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
            },
            ondrop: (e) => {
              if (!canDrag) return;
              e.preventDefault();
              if (dragFrom >= 0) move(dragFrom, i);
              dragFrom = -1;
            },
          },
          canDrag ? h("span", { class: "scmd-grip", title: "拖动排序", "aria-hidden": "true" }, "⋮⋮") : null,
          h(
            "button",
            {
              type: "button",
              class: "scmd-card-main",
              onclick: () => openEdit(c, i),
            },
            h(
              "div",
              { class: "scmd-card-head" },
              h("code", { class: "scmd-pill" }, `/${c.name}`),
              hasArgs ? h("span", { class: "scmd-arg-chip" }, "参数") : null,
            ),
            h("div", { class: "scmd-card-desc" }, oneLine(c.description || c.prompt, 84)),
          ),
          !readOnly
            ? h(
                "button",
                {
                  type: "button",
                  class: "icon-btn",
                  "aria-label": `/${c.name} 更多操作`,
                  onclick: (e) =>
                    showMenu(e.currentTarget, [
                      { label: "编辑", onclick: () => openEdit(c, i) },
                      ...(i > 0 ? [{ label: "上移", onclick: () => move(i, i - 1) }] : []),
                      ...(i < list.length - 1 ? [{ label: "下移", onclick: () => move(i, i + 1) }] : []),
                      { label: "删除", danger: true, onclick: () => void removeItem(c, i) },
                    ]),
                },
                icon("more"),
              )
            : null,
        );
        return card;
      }),
    );
  };

  paint();
  wrap.append(tools, listEl);
  return wrap;
}
