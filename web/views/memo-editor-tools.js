// Visual, beginner-friendly Markdown editing helpers so users who don't know MD syntax can edit effortlessly:
// 1. Grouped rich formatting toolbar with live cursor state sync
// 2. Visual dialogs for links, tables (interactive grid picker), code blocks, and shortcut help
// 3. Notion-style `/` slash insert menu (Chinese + English/pinyin search)
// 4. Floating selection toolbar when highlighting text
import { fill, h, icon } from "../lib/dom.js";
import { actionMenu } from "./memo-dialogs.js";
import { memoModal as modal } from "./memo-modal.js";

function todayDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function buildMarkdownTable(rows, cols) {
  const r = Math.max(2, Math.min(12, Number(rows) || 3));
  const c = Math.max(1, Math.min(8, Number(cols) || 3));
  const header = "| " + Array.from({ length: c }, (_, i) => `列${i + 1}`).join(" | ") + " |";
  const divider = "| " + Array.from({ length: c }, () => "---").join(" | ") + " |";
  const body = Array.from({ length: r - 1 }, () => "| " + Array.from({ length: c }, () => "   ").join(" | ") + " |");
  const text = [header, divider, ...body].join("\n");
  // Select the first header cell ("列1") so user can type right away
  return { text, selectRange: [2, 4] };
}

export function insertCollapsibleBlock(editor) {
  const text = "<details>\n<summary>点击展开详情</summary>\n\n在这里填写折叠内容…\n\n</details>";
  const start = text.indexOf("点击展开详情");
  editor.insertBlock(text, [start, start + 6]);
}

export function openLinkDialog(editor) {
  if (!editor) return;
  const info = editor.selectionInfo();
  const initialText = info.text && !/^https?:\/\//i.test(info.text) ? info.text : "";
  const initialUrl = /^https?:\/\//i.test(info.text) ? info.text : "";
  const textInput = h("input", { class: "input", value: initialText, placeholder: "例如：参考文档", autocomplete: "off" });
  const urlInput = h("input", { class: "input", value: initialUrl, placeholder: "https://example.com", required: true, autocomplete: "off" });
  const cancel = h("button", { type: "button", class: "btn ghost", onclick: () => close() }, "取消");
  const submit = h("button", { type: "submit", class: "btn primary" }, "插入链接");
  const form = h("form", { class: "modal-body memo-fields" },
    h("label", {}, "显示文字（可选）", textInput),
    h("label", {}, "链接地址", urlInput),
    h("div", { class: "memo-dialog-actions" }, cancel, submit),
  );
  const close = modal({ title: "插入链接", body: form });
  form.onsubmit = e => {
    e.preventDefault();
    let url = urlInput.value.trim();
    if (!url) return;
    if (!/^[a-z][a-z\d+.-]*:/i.test(url) && !url.startsWith("/") && !url.startsWith("#")) {
      url = "https://" + url;
    }
    close();
    editor.insertLink(textInput.value.trim(), url);
  };
  (initialText ? urlInput : textInput).focus();
}

export function openTableDialog(editor) {
  if (!editor) return;
  let hoverR = 3, hoverC = 3;
  const maxR = 6, maxC = 6;
  const label = h("div", { class: "memo-table-size" }, "3 行 × 3 列（含表头）");
  const grid = h("div", { class: "memo-table-grid", role: "group", "aria-label": "选择表格大小" });
  const cells = [];

  function paint(r, c) {
    hoverR = r;
    hoverC = c;
    label.textContent = `${r} 行 × ${c} 列（含表头）`;
    rowsInput.value = String(r);
    colsInput.value = String(c);
    for (const cell of cells) {
      cell.classList.toggle("on", cell.r <= r && cell.c <= c);
    }
  }

  for (let r = 1; r <= maxR; r++) {
    for (let c = 1; c <= maxC; c++) {
      const btn = h("button", {
        type: "button",
        class: "memo-table-cell",
        "aria-label": `${r} 行 ${c} 列`,
        onpointerenter: () => paint(Math.max(2, r), c),
        onfocus: () => paint(Math.max(2, r), c),
        onclick: () => {
          const { text, selectRange } = buildMarkdownTable(Math.max(2, r), c);
          close();
          editor.insertBlock(text, selectRange);
        },
      });
      btn.r = r;
      btn.c = c;
      cells.push(btn);
      grid.append(btn);
    }
  }

  const rowsInput = h("input", { class: "input", type: "number", min: 2, max: 12, value: "3" });
  const colsInput = h("input", { class: "input", type: "number", min: 1, max: 8, value: "3" });
  const form = h("form", { class: "modal-body memo-fields" },
    h("small", {}, "移动并点击下方格子快速插入，或手动填写行列数："),
    grid,
    label,
    h("div", { class: "memo-table-custom" },
      h("label", {}, "行数", rowsInput),
      h("label", {}, "列数", colsInput),
    ),
    h("div", { class: "memo-dialog-actions" },
      h("button", { type: "button", class: "btn ghost", onclick: () => close() }, "取消"),
      h("button", { type: "submit", class: "btn primary" }, "插入表格"),
    ),
  );
  const close = modal({ title: "插入表格", body: form });
  paint(3, 3);
  form.onsubmit = e => {
    e.preventDefault();
    const { text, selectRange } = buildMarkdownTable(rowsInput.value, colsInput.value);
    close();
    editor.insertBlock(text, selectRange);
  };
}

export function openCodeBlockDialog(editor) {
  if (!editor) return;
  const presets = [
    ["", "纯文本"],
    ["python", "Python"],
    ["javascript", "JavaScript"],
    ["typescript", "TypeScript"],
    ["bash", "Bash / Shell"],
    ["sql", "SQL"],
    ["json", "JSON"],
    ["yaml", "YAML"],
    ["mermaid", "Mermaid 流程图"],
  ];
  const insertLang = (lang) => {
    const selected = editor.selectionInfo().text;
    const body = selected || "在这里粘贴或输入代码";
    const block = "```" + lang + "\n" + body + "\n```";
    const start = 3 + lang.length + 1;
    close();
    editor.insertBlock(block, [start, start + body.length]);
  };
  const customInput = h("input", { class: "input", placeholder: "其他语言（如 go / java / css）", autocomplete: "off" });
  const form = h("form", { class: "modal-body memo-fields" },
    h("div", { class: "memo-lang-grid" }, presets.map(([id, title]) =>
      h("button", { type: "button", class: "btn small", onclick: () => insertLang(id) }, title),
    )),
    h("label", {}, "或输入自定义语言", customInput),
    h("div", { class: "memo-dialog-actions" },
      h("button", { type: "button", class: "btn ghost", onclick: () => close() }, "取消"),
      h("button", { type: "submit", class: "btn primary" }, "插入代码块"),
    ),
  );
  const close = modal({ title: "插入代码块", body: form });
  form.onsubmit = e => {
    e.preventDefault();
    insertLang(customInput.value.trim().replace(/[^a-z0-9_+-]/gi, ""));
  };
}

export function openEditorHelpDialog() {
  const rows = [
    ["输入 / 或 ／", "弹出插入菜单（标题、待办、表格、图片、代码块、折叠块、日期等）"],
    ["选中文字", "自动弹出浮动格式条，点一下即可加粗、斜体、加链接"],
    ["选中文字后粘贴网址", "自动转成可点击的超链接，无需手写括号"],
    ["列表 / 待办行末按回车", "自动续写下一条，空行再按回车自动结束列表"],
    ["输入 [[", "自动联想并关联同一笔记库中的其他笔记"],
    ["粘贴或拖入图片", "自动上传并插入图片，无需手动管理附件路径"],
    ["Ctrl/⌘ + B / I / K", "加粗 / 斜体 / 插入链接"],
    ["Ctrl/⌘ + E / \\", "切换阅读与编辑模式 / 桌面端分屏实时预览"],
    ["Ctrl/⌘ + Shift + D", "快速打开或新建今日日记"],
  ];
  const body = h("div", { class: "modal-body memo-fields" },
    h("small", {}, "不需要背诵任何 Markdown 语法，直接用工具栏、斜杠菜单或常用快捷键即可排版："),
    h("div", { class: "memo-help-list" }, rows.map(([key, desc]) =>
      h("div", { class: "memo-help-row" }, h("kbd", {}, key), h("span", {}, desc)),
    )),
  );
  modal({ title: "编辑快捷操作指南", body });
}

export function createFormatBar({ getEditor, isBusy, onUploadImage }) {
  const bar = h("div", { class: "memo-format-bar", role: "toolbar", "aria-label": "快捷排版", hidden: true });
  const runCmd = fn => {
    const ed = getEditor();
    if (!ed || isBusy()) return;
    fn(ed);
  };

  const headingSelect = h("select", {
    class: "memo-fmt-select",
    "aria-label": "段落样式",
    title: "切换正文或标题级别",
    onchange: () => runCmd(ed => ed.setHeading(Number(headingSelect.value))),
  },
    h("option", { value: "0" }, "正文"),
    h("option", { value: "1" }, "大标题"),
    h("option", { value: "2" }, "中标题"),
    h("option", { value: "3" }, "小标题"),
  );

  const btn = (label, title, action) => h("button", {
    type: "button",
    class: "memo-fmt-btn",
    title,
    "aria-label": title,
    onmousedown: e => e.preventDefault(),
    onclick: () => runCmd(action),
  }, label);

  const sep = () => h("span", { class: "memo-fmt-sep", "aria-hidden": "true" });

  const taskBtn = btn(icon("taskBox"), "待办清单（Ctrl/⌘+Shift+9）", ed => ed.toggleBlockList("task"));
  const ulBtn = btn(icon("bullets"), "无序列表（Ctrl/⌘+Shift+8）", ed => ed.toggleBlockList("ul"));
  const more = btn(icon("more"), "更多排版操作", ed => {
    const item = (label, symbol, action) => ({ label, symbol, action: () => runCmd(action) });
    actionMenu(more, "更多排版操作", "right", [
      item("撤销", "undo", ed => ed.undo()),
      item("重做", "redo", ed => ed.redo()),
      "separator",
      item("删除线", "minus", ed => ed.toggleInline("~~", "~~", "删除线")),
      item("行内代码", "terminal", ed => ed.toggleInline("`", "`", "代码")),
      item("有序列表", "outline", ed => ed.toggleBlockList("ol")),
      item("引用", "reply", ed => ed.toggleBlockList("quote")),
      "separator",
      item("插入图片", "library", onUploadImage),
      item("插入表格", "panel", openTableDialog),
      item("插入代码块", "terminal", openCodeBlockDialog),
      item("插入分割线", "minus", ed => ed.insertBlock("---")),
      item("插入折叠块", "down", insertCollapsibleBlock),
      item("关联其他笔记", "link", ed => ed.insertAtSelection("[[")),
      item("插入标签", "bookmark", ed => ed.toggleInline("#", " ", "标签名")),
      item("插入今天日期", "clock", ed => ed.insertAtSelection(todayDate())),
      "separator",
      item(ed.isLiveMarkdown() ? "编辑 Markdown 原文" : "返回排版编辑", "file", ed => ed.toggleLiveMarkdown()),
      item("快捷操作指南", "help", openEditorHelpDialog),
    ]);
  });

  fill(bar, headingSelect, sep(),
    btn(icon("bold"), "加粗（Ctrl/⌘+B）", ed => ed.toggleInline("**", "**", "加粗文字")),
    btn(icon("italic"), "斜体（Ctrl/⌘+I）", ed => ed.toggleInline("*", "*", "斜体文字")),
    btn(icon("link"), "插入链接（Ctrl/⌘+K）", openLinkDialog),
    sep(), ulBtn, taskBtn, more,
  );

  function syncState() {
    const ed = getEditor();
    if (!ed || bar.hidden) return;
    const info = ed.selectionInfo();
    const level = String(info.headingLevel || 0);
    if (document.activeElement !== headingSelect && headingSelect.value !== level) {
      headingSelect.value = level;
    }
    taskBtn.classList.toggle("active", info.listType === "task");
    ulBtn.classList.toggle("active", info.listType === "ul");
    taskBtn.setAttribute("aria-pressed", String(info.listType === "task"));
    ulBtn.setAttribute("aria-pressed", String(info.listType === "ul"));
  }

  return { el: bar, syncState };
}

export function createSelectionToolbar({ pane, getEditor, isActive }) {
  const pop = h("div", { class: "memo-sel-bar", role: "toolbar", "aria-label": "选中文本快捷格式", hidden: true });
  const act = (label, title, fn, cls = "") => h("button", {
    type: "button",
    class: "memo-fmt-btn" + (cls ? " " + cls : ""),
    title,
    "aria-label": title,
    onmousedown: e => e.preventDefault(),
    onclick: () => {
      const ed = getEditor();
      if (!ed) return;
      fn(ed);
      update();
    },
  }, label);

  fill(pop,
    act(icon("bold"), "加粗", ed => ed.toggleInline("**", "**", "加粗文字")),
    act(icon("italic"), "斜体", ed => ed.toggleInline("*", "*", "斜体文字")),
    act("S", "删除线", ed => ed.toggleInline("~~", "~~", "删除线"), "fmt-strike"),
    act("</>", "行内代码", ed => ed.toggleInline("`", "`", "代码")),
    act(icon("link"), "转为超链接", ed => openLinkDialog(ed)),
    act("标题", "设为中标题", ed => ed.setHeading(2)),
  );
  pane.append(pop);

  function hide() { pop.hidden = true; }
  function update() {
    const ed = getEditor();
    if (!ed || !isActive()) { hide(); return; }
    const info = ed.selectionInfo();
    if (info.empty || !info.text.trim() || !info.coords || info.text.length > 2000) { hide(); return; }
    if (!pop.isConnected) pane.append(pop);
    pop.hidden = false;
    const paneRect = pane.getBoundingClientRect();
    const popWidth = pop.offsetWidth || 240;
    const midX = info.endCoords && Math.abs(info.endCoords.top - info.coords.top) < 8
      ? (info.coords.left + info.endCoords.left) / 2
      : info.coords.left + 40;
    const left = Math.max(10, Math.min(paneRect.width - popWidth - 10, midX - paneRect.left - popWidth / 2));
    const above = info.coords.top - paneRect.top - 42;
    const top = above >= 52 ? above : Math.min(paneRect.height - 48, info.coords.bottom - paneRect.top + 8);
    pop.style.left = Math.round(left) + "px";
    pop.style.top = Math.round(top) + "px";
  }

  return { update, hide };
}

export function createEditorSlashMenu({ pane, editorHost, getEditor, isActive, onUploadImage }) {
  let pop = null, items = [], activeIdx = 0, range = null;

  const commands = [
    { icon: "H1", label: "大标题", desc: "一级标题", keys: "h1 标题 大标题 biaoti title", run: ed => ed.setHeading(1) },
    { icon: "H2", label: "中标题", desc: "二级章节标题", keys: "h2 标题 中标题 zhongbiaoti heading", run: ed => ed.setHeading(2) },
    { icon: "H3", label: "小标题", desc: "三级小节标题", keys: "h3 标题 小标题 xiaobiaoti", run: ed => ed.setHeading(3) },
    { icon: "☑", label: "待办清单", desc: "可勾选的任务项", keys: "todo task 待办 清单 daiban qingdan checkbox", run: ed => ed.toggleBlockList("task") },
    { icon: "•", label: "无序列表", desc: "圆点项目符号列表", keys: "ul list 列表 无序 liebiao bullet", run: ed => ed.toggleBlockList("ul") },
    { icon: "1.", label: "有序列表", desc: "自动编号 1. 2. 3.", keys: "ol number 编号 有序 bianhao", run: ed => ed.toggleBlockList("ol") },
    { icon: "▦", label: "插入表格", desc: "可视化选择行列数", keys: "table 表格 biaoge", run: ed => openTableDialog(ed) },
    { icon: "</>", label: "代码块", desc: "带语法高亮的代码块", keys: "code 代码 daima mermaid", run: ed => openCodeBlockDialog(ed) },
    { icon: "❝", label: "引用块", desc: "高亮摘录或备注说明", keys: "quote 引用 备注 yinyong", run: ed => ed.toggleBlockList("quote") },
    { icon: "—", label: "分割线", desc: "横向分隔段落", keys: "hr divider 分割线 fengexian line", run: ed => ed.insertBlock("---") },
    { icon: "▸", label: "折叠详情块", desc: "可点击展开/收起的内容", keys: "details toggle 折叠 展开 zhedie", run: ed => insertCollapsibleBlock(ed) },
    { icon: "🖼", label: "上传图片", desc: "从本地选择图片并插入", keys: "image img pic 图片 tupian photo", run: () => onUploadImage() },
    { icon: "🔗", label: "插入链接", desc: "填写文字与网址", keys: "link url 链接 网址 lianjie", run: ed => openLinkDialog(ed) },
    { icon: "[[]]", label: "关联其他笔记", desc: "插入双链跳转到库内笔记", keys: "wiki 双链 笔记 关联 shuanglian note", run: ed => ed.insertAtSelection("[[") },
    { icon: "#", label: "插入标签", desc: "添加 #标签 便于归类筛选", keys: "tag 标签 biaoqian", run: ed => ed.toggleInline("#", " ", "标签名") },
    { icon: "📅", label: "今日日期", desc: `插入 ${todayDate()}`, keys: "date today 日期 今天 riqi", run: ed => ed.insertAtSelection(todayDate()) },
  ];

  function close() {
    pop?.remove();
    pop = null;
    items = [];
    range = null;
    activeIdx = 0;
  }

  function apply(cmd) {
    const ed = getEditor();
    const r = range;
    close();
    if (!ed || !r) return;
    // Remove the `/query` trigger first, then execute the insert/format command cleanly
    ed.replaceRange(r.from, r.to, "");
    cmd.run(ed);
  }

  function draw(coords) {
    if (!items.length || !coords) { close(); return; }
    if (!pop) {
      pop = h("div", { class: "memo-slash-pop", role: "listbox", "aria-label": "快捷插入菜单" });
      pane.append(pop);
    }
    const paneRect = pane.getBoundingClientRect();
    const left = Math.max(12, Math.min(paneRect.width - 280, coords.left - paneRect.left));
    const maxBottom = paneRect.height - 270;
    const top = Math.min(Math.max(52, maxBottom), Math.max(52, coords.bottom - paneRect.top + 4));
    pop.style.left = Math.round(left) + "px";
    pop.style.top = Math.round(top) + "px";
    fill(pop, items.map((cmd, idx) => h("button", {
      type: "button",
      class: "memo-slash-opt" + (idx === activeIdx ? " active" : ""),
      onmousedown: e => { e.preventDefault(); apply(cmd); },
      onmousemove: () => {
        if (activeIdx !== idx) {
          activeIdx = idx;
          pop.querySelectorAll(".memo-slash-opt").forEach((el, i) => el.classList.toggle("active", i === activeIdx));
        }
      },
    },
    h("span", { class: "memo-slash-ico", "aria-hidden": "true" }, cmd.icon),
    h("span", { class: "memo-slash-meta" }, h("strong", {}, cmd.label), h("small", {}, cmd.desc)))));
    pop.querySelector(".memo-slash-opt.active")?.scrollIntoView({ block: "nearest" });
  }

  function update() {
    const ed = getEditor();
    if (!ed || !isActive()) { close(); return; }
    const st = ed.slashState();
    if (!st) { close(); return; }
    range = { from: st.from, to: st.to };
    const q = st.query.trim().toLowerCase();
    items = q
      ? commands.filter(c => c.label.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q) || c.keys.toLowerCase().includes(q))
      : commands;
    activeIdx = Math.max(0, Math.min(activeIdx, items.length - 1));
    draw(st.coords);
  }

  editorHost.addEventListener("keydown", e => {
    if (!pop || !items.length || e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      activeIdx = (activeIdx + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
      const st = getEditor()?.slashState();
      draw(st?.coords);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      apply(items[activeIdx]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }, true);

  return { update, close, isOpen: () => !!pop };
}
