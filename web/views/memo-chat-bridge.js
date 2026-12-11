// Chat <-> Memo bidirectional bridge:
// 1. Save any chat message into a new or existing memo note.
// 2. @mention memo notes inside the chat composer to inject note content as context.
import { api } from "../lib/api.js";
import { fill, h, toast } from "../lib/dom.js";
import { S, ui } from "../state.js";
import { memoModal as modal } from "./memo-modal.js";

function suggestFilename(text) {
  const first = String(text ?? "").trimStart().split(/[\r\n]/, 1)[0].replace(/^#{1,6}(?:\s+|$)/, "");
  const cleaned = first.replace(/[<>:"/\\|?*%\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+|[. ]+$/g, "");
  const stem = Array.from(cleaned).slice(0, 48).join("").trimEnd() || "对话摘录";
  return stem + ".md";
}

function endpointOf(source, action, file = "") {
  return "/api/memos/" + action + "?" + new URLSearchParams({
    source: source.id,
    path: file,
    ...(source.sharedBy ? { owner: source.sharedBy.id } : {}),
  });
}

export async function saveMessageToMemo(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return;
  let sources;
  try {
    sources = (await api("/api/memos/sources")).filter(s => s.permission !== "read");
  } catch (err) {
    toast("读取笔记库失败：" + err.message);
    return;
  }

  const lastKey = "aim.memoChatTarget";
  const sourceSelect = h("select", { class: "input", "aria-label": "选择笔记库" });
  const modeSelect = h("select", { class: "input", "aria-label": "保存方式" },
    h("option", { value: "new" }, "新建笔记"),
    h("option", { value: "append" }, "追加到已有笔记"),
  );
  const pathInput = h("input", { class: "input", value: suggestFilename(text), required: true, placeholder: "例如：摘录/笔记名.md" });
  const existingSelect = h("select", { class: "input", "aria-label": "选择已有笔记" });
  const existingField = h("label", { hidden: true }, "目标笔记", existingSelect);
  const newPathField = h("label", {}, "文件路径", pathInput);
  const contentArea = h("textarea", { class: "input memo-merge-text", rows: 8 });
  contentArea.value = text;
  const status = h("div", { class: "muted", role: "status" });
  const submit = h("button", { type: "submit", class: "btn primary" }, "保存到备忘录");
  const quickCreateLocal = h("button", {
    type: "button", class: "btn primary", hidden: true,
    onclick: async () => {
      quickCreateLocal.disabled = true;
      try {
        const created = await api("/api/memos/sources", { method: "POST", body: { name: "我的笔记", kind: "local", access: "off" } });
        sources = [created];
        fillSources();
        toast("已创建本地笔记库「我的笔记」");
      } catch (err) {
        status.textContent = err.message;
      } finally {
        quickCreateLocal.disabled = false;
      }
    },
  }, "一键创建本地笔记库");

  function fillSources() {
    fill(sourceSelect, sources.map(s => h("option", { value: s.id }, s.sharedBy ? `${s.name}（${s.sharedBy.name}共享）` : s.name)));
    const preferred = localStorage.getItem(lastKey);
    if (preferred && sources.some(s => s.id === preferred)) sourceSelect.value = preferred;
    quickCreateLocal.hidden = sources.length > 0;
    submit.disabled = !sources.length;
    if (!sources.length) status.textContent = "还没有可写的笔记库，可点击下方按钮快速创建一个本地笔记库。";
    else status.textContent = "";
    void loadExistingNotes();
  }

  async function loadExistingNotes() {
    const src = sources.find(s => s.id === sourceSelect.value);
    if (!src || modeSelect.value !== "append") return;
    fill(existingSelect, h("option", { value: "" }, "正在读取笔记列表…"));
    try {
      const quick = await api("/api/memos/quick-list?limit=50");
      let paths = (quick.items || []).filter(i => i.source === src.id).map(i => i.path);
      if (!paths.length) {
        const root = await api(endpointOf(src, "tree", ""));
        paths = (root.entries || []).filter(e => !e.directory && /\.(md|markdown|txt)$/i.test(e.name)).map(e => e.name);
      }
      if (!paths.length) {
        fill(existingSelect, h("option", { value: "" }, "当前库暂无可追加的笔记"));
      } else {
        fill(existingSelect, paths.map(p => h("option", { value: p }, p)));
      }
    } catch (err) {
      fill(existingSelect, h("option", { value: "" }, err.message));
    }
  }

  modeSelect.onchange = () => {
    const append = modeSelect.value === "append";
    newPathField.hidden = append;
    pathInput.required = !append;
    existingField.hidden = !append;
    if (append) void loadExistingNotes();
  };
  sourceSelect.onchange = () => {
    localStorage.setItem(lastKey, sourceSelect.value);
    void loadExistingNotes();
  };

  const form = h("form", { class: "modal-body memo-fields" },
    sources.length ? h("label", {}, "笔记库", sourceSelect) : null,
    quickCreateLocal,
    h("label", {}, "保存方式", modeSelect),
    newPathField,
    existingField,
    h("label", {}, "内容", contentArea),
    status,
    submit,
  );
  const close = modal({ title: "保存到备忘录", body: form, beforeClose: () => !submit.disabled || !sources.length });
  fillSources();

  form.onsubmit = async e => {
    e.preventDefault();
    const src = sources.find(s => s.id === sourceSelect.value);
    if (!src || submit.disabled) return;
    submit.disabled = true;
    status.textContent = "正在保存…";
    try {
      const bodyText = contentArea.value;
      if (modeSelect.value === "append") {
        const target = existingSelect.value;
        if (!target) throw new Error("请选择要追加的笔记");
        const latest = await api(endpointOf(src, "file", target));
        const sep = latest.text && !latest.text.endsWith("\n") ? "\n\n" : latest.text ? "\n" : "";
        await api(endpointOf(src, "file", target), {
          method: "PUT",
          body: { text: latest.text + sep + bodyText, version: latest.version },
        });
        localStorage.setItem(lastKey, src.id);
        close();
        toast(`已追加到「${src.name} / ${target}」`);
      } else {
        let target = pathInput.value.trim().replace(/^\/+/, "");
        if (!target) throw new Error("请填写文件路径");
        if (!target.includes(".")) target += ".md";
        const parts = target.split("/");
        for (let n = 1; n < parts.length; n++) {
          await api(endpointOf(src, "folder", parts.slice(0, n).join("/")), { method: "POST" }).catch(() => {});
        }
        await api(endpointOf(src, "file", target), {
          method: "PUT",
          body: { text: bodyText, version: null },
        });
        localStorage.setItem(lastKey, src.id);
        close();
        toast(`已保存到「${src.name} / ${target}」`);
      }
    } catch (err) {
      status.textContent = err.message;
      submit.disabled = false;
    }
  };
}

// ---- Chat Composer @mention memo autocomplete ----
const mention = { open: false, items: [], index: 0, token: 0, range: null, cache: null, cacheAt: 0 };

function mentionMatch() {
  const input = ui.input;
  if (!input) return null;
  const pos = input.selectionStart ?? input.value.length;
  if (pos !== (input.selectionEnd ?? pos)) return null;
  const before = input.value.slice(0, pos);
  const m = /(?:^|[\s\n])@([^\s@\n]{0,60})$/.exec(before);
  if (!m) return null;
  const atOffset = before.length - m[1].length - 1;
  return { from: atOffset, to: pos, query: m[1] };
}

export function closeMemoMention() {
  mention.token++;
  mention.open = false;
  mention.items = [];
  mention.index = 0;
  mention.range = null;
  if (ui.slashMenu?.dataset.mode === "memo") {
    ui.slashMenu.hidden = true;
    delete ui.slashMenu.dataset.mode;
  }
}

async function fetchMentionCandidates(query) {
  const now = Date.now();
  if (!query && mention.cache && now - mention.cacheAt < 15_000) return mention.cache;
  const data = await api("/api/memos/quick-list?" + new URLSearchParams({ q: query, limit: "12" }));
  const items = data.items || [];
  if (!query) { mention.cache = items; mention.cacheAt = now; }
  return items;
}

function renderMentionMenu() {
  if (!ui.slashMenu) return;
  mention.open = true;
  ui.slashMenu.dataset.mode = "memo";
  ui.slashMenu.hidden = false;
  fill(
    ui.slashMenu,
    ...mention.items.map((item, i) =>
      h("button", {
        class: `slash-item${i === mention.index ? " on" : ""}`,
        type: "button",
        onmousedown: e => { e.preventDefault(); void pickMention(item); },
        onmousemove: () => {
          if (mention.index !== i) {
            mention.index = i;
            highlightMention();
          }
        },
      },
      h("div", { class: "slash-head" },
        h("span", { class: "slash-name" }, item.path.split("/").pop().replace(/\.(md|markdown)$/i, "")),
        h("span", { class: "badge" }, item.library || "备忘录")),
      h("div", { class: "slash-desc" }, item.path)),
    ),
  );
  highlightMention();
}

function highlightMention() {
  ui.slashMenu?.querySelectorAll(".slash-item").forEach((el, i) => el.classList.toggle("on", i === mention.index));
  ui.slashMenu?.querySelector(".slash-item.on")?.scrollIntoView({ block: "nearest" });
}

async function pickMention(item) {
  const range = mention.range;
  closeMemoMention();
  if (!ui.input || !range) return;
  const key = S.current;
  const input = ui.input;
  const val = input.value;
  try {
    const data = await api("/api/memos/file?" + new URLSearchParams({ source: item.source, path: item.path, collab: "0" }));
    if (S.view || S.current !== key || ui.input !== input || input.value !== val) return;
    const raw = data.text ?? "";
    const excerpt = raw.length > 6000 ? raw.slice(0, 6000) + "\n…（已截断）" : raw;
    const block = `\n> 引用备忘录：${item.library} / ${item.path}\n\`\`\`markdown\n${excerpt}\n\`\`\`\n`;
    ui.input.value = val.slice(0, range.from) + block + val.slice(range.to);
    const caret = range.from + block.length;
    ui.input.setSelectionRange(caret, caret);
    ui.input.dispatchEvent(new Event("input", { bubbles: true }));
    ui.input.focus();
  } catch (err) {
    toast("读取备忘录失败：" + err.message);
  }
}

export async function updateMemoMention() {
  const m = mentionMatch();
  if (!m) { closeMemoMention(); return; }
  // Don't compete with an active slash command menu at start of input.
  if (ui.slashMenu && !ui.slashMenu.hidden && ui.slashMenu.dataset.mode !== "memo") return;
  const token = ++mention.token;
  mention.range = { from: m.from, to: m.to };
  let items;
  try {
    items = await fetchMentionCandidates(m.query);
  } catch {
    if (token === mention.token) closeMemoMention();
    return;
  }
  if (token !== mention.token || !mentionMatch()) return;
  if (!items.length) { closeMemoMention(); return; }
  mention.items = items;
  mention.index = Math.min(mention.index, items.length - 1);
  renderMentionMenu();
}

export function memoMentionKeydown(e) {
  if (!mention.open || !mention.items.length || e.isComposing) return false;
  switch (e.key) {
    case "ArrowDown":
      mention.index = (mention.index + 1) % mention.items.length;
      highlightMention();
      return true;
    case "ArrowUp":
      mention.index = (mention.index - 1 + mention.items.length) % mention.items.length;
      highlightMention();
      return true;
    case "Tab":
    case "Enter":
      if (e.key === "Enter" && e.shiftKey) return false;
      void pickMention(mention.items[mention.index]);
      return true;
    case "Escape":
      closeMemoMention();
      return true;
  }
  return false;
}
