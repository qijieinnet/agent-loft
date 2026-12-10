// 文本编辑器：CodeMirror 6，第一次编辑文件时才加载（web/vendor-built/codemirror.js，打包见 scripts/build-editor.mjs）。
import { detectEol, restoreEol } from "../lib/eol.js";

let loading = null;
function loadCodeMirror() {
  loading ??= import("../vendor-built/codemirror.js").catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

/** 文件名（含后缀）对应的语言。对不上的就是纯文本 */
function languageFor(name, CM) {
  const lower = name.toLowerCase();
  const stream = (mode) => CM.StreamLanguage.define(mode);
  if (lower === "dockerfile" || lower.endsWith(".dockerfile")) return stream(CM.dockerFile);
  if (lower === "makefile") return stream(CM.shell);
  const ext = /\.([a-z0-9]+)$/.exec(lower)?.[1];
  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
      return CM.javascript();
    case "jsx":
      return CM.javascript({ jsx: true });
    case "ts":
    case "mts":
    case "cts":
      return CM.javascript({ typescript: true });
    case "tsx":
      return CM.javascript({ typescript: true, jsx: true });
    case "json":
    case "jsonc":
    case "webmanifest":
      return CM.json();
    case "py":
    case "pyi":
      return CM.python();
    case "html":
    case "htm":
    case "vue":
    case "svelte":
      return CM.html();
    case "css":
    case "scss":
    case "less":
      return CM.css();
    case "md":
    case "markdown":
      return CM.markdown();
    case "yml":
    case "yaml":
      return CM.yaml();
    case "go":
      return CM.go();
    case "rs":
      return CM.rust();
    case "sql":
      return CM.sql();
    case "xml":
    case "svg":
      return CM.xml();
    case "java":
    case "kt":
      return CM.java();
    case "c":
    case "h":
    case "cc":
    case "cpp":
    case "cxx":
    case "hpp":
      return CM.cpp();
    case "sh":
    case "bash":
    case "zsh":
    case "env":
      return stream(CM.shell);
    case "toml":
    case "ini":
      return stream(CM.toml);
    default:
      return null;
  }
}

const isMarkdownFile = (name) => /\.(md|markdown)$/i.test(name || "");
const BLOCK_PREFIX_RE = /^(#{1,6}\s+|-\s+\[[ xX]\]\s+|[-+*]\s+|\d+\.\s+|>\s?)/;

/**
 * 在 parent 里建一个编辑器。onChange：内容变了；onSave：按了 Ctrl / ⌘ + S。
 * 返回 { text, setText, focus, measure, destroy, ... }；text() 给的是还原了换行符、可以直接存的内容
 */
export async function createEditor({
  parent,
  text,
  name,
  onChange,
  onSave,
  onCursorChange,
  onLinkShortcut,
  collaboration,
  liveMarkdown = false,
  imageUrl,
  readOnly = false,
}) {
  const CM = await loadCodeMirror();
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const theme = new CM.Compartment();
  const collaborationSlot = new CM.Compartment();
  const themeOf = () => (dark.matches ? CM.oneDark : []);
  let eol = collaboration ? (collaboration.crlf ? "crlf" : "mixed") : detectEol(text);
  const editorText = value => collaboration?.crlf ? value.replace(/\r\n/g, "\n") : value;
  const liveSlot = new CM.Compartment();
  const liveExtension = liveMarkdown ? CM.memoLiveMarkdown(imageUrl) : [];
  const language = liveMarkdown ? CM.markdown({ base: CM.markdownLanguage }) : languageFor(name, CM);
  const isMd = isMarkdownFile(name);
  // 混用换行符的文件：只认 \n，\r 留在文字里（显示成特殊字符），存回去一字不差
  const separator = new CM.Compartment();
  const separatorOf = () => (collaboration || eol === "mixed" ? CM.EditorState.lineSeparator.of("\n") : []);

  let view;

  function toggleInline(before, after = before, placeholder = "") {
    if (!view || readOnly) return;
    const sel = view.state.selection.main;
    const doc = view.state.doc;
    const selected = doc.sliceString(sel.from, sel.to);
    // Case 1: markers are immediately outside selection -> unwrap
    if (
      sel.from >= before.length &&
      sel.to + after.length <= doc.length &&
      doc.sliceString(sel.from - before.length, sel.from) === before &&
      doc.sliceString(sel.to, sel.to + after.length) === after
    ) {
      view.dispatch({
        changes: { from: sel.from - before.length, to: sel.to + after.length, insert: selected },
        selection: { anchor: sel.from - before.length, head: sel.to - before.length },
      });
      view.focus();
      return;
    }
    // Case 2: markers are inside selection -> unwrap
    if (selected.length >= before.length + after.length && selected.startsWith(before) && selected.endsWith(after)) {
      const inner = selected.slice(before.length, selected.length - after.length);
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inner },
        selection: { anchor: sel.from, head: sel.from + inner.length },
      });
      view.focus();
      return;
    }
    const content = selected || placeholder;
    const insert = before + content + after;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: { anchor: sel.from + before.length, head: sel.from + before.length + content.length },
    });
    view.focus();
  }

  function selectedLines() {
    const sel = view.state.selection.main;
    const startLine = view.state.doc.lineAt(sel.from);
    const endPos = sel.to > sel.from && sel.to === view.state.doc.lineAt(sel.to).from ? sel.to - 1 : sel.to;
    const endLine = view.state.doc.lineAt(endPos);
    const lines = [];
    for (let n = startLine.number; n <= endLine.number; n++) lines.push(view.state.doc.line(n));
    return lines;
  }

  function applyLinePrefixes(edits) {
    const changes = view.state.changes(edits);
    // A caret on an empty paragraph belongs after its new (visually hidden) prefix.
    view.dispatch({ changes, selection: view.state.selection.map(changes, 1) });
    view.focus();
  }

  function setHeading(level) {
    if (!view || readOnly) return;
    const lines = selectedLines();
    const targetPrefix = level > 0 ? "#".repeat(level) + " " : "";
    const allSame = level > 0 && lines.every(l => l.text.startsWith(targetPrefix));
    const changes = lines.map(line => {
      const m = /^(#{1,6}\s+)/.exec(line.text);
      const existingLen = m ? m[1].length : 0;
      const next = allSame || level === 0 ? "" : targetPrefix;
      return { from: line.from, to: line.from + existingLen, insert: next };
    });
    applyLinePrefixes(changes);
  }

  function toggleBlockList(kind) {
    if (!view || readOnly) return;
    const lines = selectedLines();
    const checks = {
      ul: l => /^(\s*)[-+*]\s+(?!\[[ xX]\])/.test(l.text),
      ol: l => /^(\s*)\d+\.\s+/.test(l.text),
      task: l => /^(\s*)[-+*]\s+\[[ xX]\]\s+/.test(l.text),
      quote: l => /^(\s*)>\s?/.test(l.text),
    };
    const allMatch = lines.every(checks[kind]);
    const changes = lines.map((line, idx) => {
      const indent = /^(\s*)/.exec(line.text)?.[1] ?? "";
      const rest = line.text.slice(indent.length);
      const existing = BLOCK_PREFIX_RE.exec(rest);
      const existingLen = existing ? existing[1].length : 0;
      if (allMatch) {
        return { from: line.from + indent.length, to: line.from + indent.length + existingLen, insert: "" };
      }
      const nextPrefix = kind === "ul" ? "- " : kind === "ol" ? `${idx + 1}. ` : kind === "task" ? "- [ ] " : "> ";
      return { from: line.from + indent.length, to: line.from + indent.length + existingLen, insert: nextPrefix };
    });
    applyLinePrefixes(changes);
  }

  function insertBlock(blockText, selectRange = null) {
    if (!view || readOnly) return;
    const sel = view.state.selection.main;
    const doc = view.state.doc;
    const line = doc.lineAt(sel.from);
    const beforeEmpty = line.text.slice(0, sel.from - line.from).trim() === "";
    const needLeading = sel.from > 0 && !beforeEmpty ? "\n\n" : (line.number > 1 && doc.line(line.number - 1).text.trim() !== "" && sel.from === line.from ? "\n" : "");
    const afterChar = sel.to < doc.length ? doc.sliceString(sel.to, sel.to + 1) : "";
    const needTrailing = afterChar && afterChar !== "\n" ? "\n\n" : "\n";
    const full = needLeading + blockText + needTrailing;
    const base = sel.from + needLeading.length;
    const anchor = selectRange ? base + selectRange[0] : base + blockText.length;
    const head = selectRange ? base + selectRange[1] : anchor;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: full },
      selection: { anchor, head },
    });
    view.focus();
  }

  function handleSmartMarkdownEnter() {
    if (!view || !isMd || readOnly) return false;
    const sel = view.state.selection.main;
    if (!sel.empty) return false;
    const line = view.state.doc.lineAt(sel.head);
    const beforeCursor = line.text.slice(0, sel.head - line.from);
    const afterCursor = line.text.slice(sel.head - line.from);

    // Match task list, bullet list, ordered list, or blockquote
    const task = /^(\s*)([-+*])\s+\[([ xX])\]\s+(.*)$/.exec(beforeCursor);
    if (task) {
      const [, indent, bullet, , content] = task;
      if (!content.trim() && !afterCursor.trim()) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: "" } });
        return true;
      }
      const next = `\n${indent}${bullet} [ ] `;
      view.dispatch({ changes: { from: sel.head, to: sel.head, insert: next }, selection: { anchor: sel.head + next.length } });
      return true;
    }
    const ul = /^(\s*)([-+*])\s+(.*)$/.exec(beforeCursor);
    if (ul) {
      const [, indent, bullet, content] = ul;
      if (!content.trim() && !afterCursor.trim()) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: "" } });
        return true;
      }
      const next = `\n${indent}${bullet} `;
      view.dispatch({ changes: { from: sel.head, to: sel.head, insert: next }, selection: { anchor: sel.head + next.length } });
      return true;
    }
    const ol = /^(\s*)(\d+)\.\s+(.*)$/.exec(beforeCursor);
    if (ol) {
      const [, indent, num, content] = ol;
      if (!content.trim() && !afterCursor.trim()) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: "" } });
        return true;
      }
      const next = `\n${indent}${Number(num) + 1}. `;
      view.dispatch({ changes: { from: sel.head, to: sel.head, insert: next }, selection: { anchor: sel.head + next.length } });
      return true;
    }
    const quote = /^(\s*)>\s?(.*)$/.exec(beforeCursor);
    if (quote) {
      const [, indent, content] = quote;
      if (!content.trim() && !afterCursor.trim()) {
        view.dispatch({ changes: { from: line.from, to: line.to, insert: "" } });
        return true;
      }
      const next = `\n${indent}> `;
      view.dispatch({ changes: { from: sel.head, to: sel.head, insert: next }, selection: { anchor: sel.head + next.length } });
      return true;
    }
    return false;
  }

  const mdKeymap = isMd && !readOnly ? [
    { key: "Enter", run: handleSmartMarkdownEnter },
    { key: "Mod-b", preventDefault: true, run: () => { toggleInline("**", "**", "加粗文字"); return true; } },
    { key: "Mod-i", preventDefault: true, run: () => { toggleInline("*", "*", "斜体文字"); return true; } },
    { key: "Mod-Shift-x", preventDefault: true, run: () => { toggleInline("~~", "~~", "删除线"); return true; } },
    { key: "Mod-k", preventDefault: true, run: () => { onLinkShortcut?.(); return true; } },
    { key: "Mod-Alt-0", preventDefault: true, run: () => { setHeading(0); return true; } },
    { key: "Mod-Alt-1", preventDefault: true, run: () => { setHeading(1); return true; } },
    { key: "Mod-Alt-2", preventDefault: true, run: () => { setHeading(2); return true; } },
    { key: "Mod-Alt-3", preventDefault: true, run: () => { setHeading(3); return true; } },
    { key: "Mod-Shift-7", preventDefault: true, run: () => { toggleBlockList("ol"); return true; } },
    { key: "Mod-Shift-8", preventDefault: true, run: () => { toggleBlockList("ul"); return true; } },
    { key: "Mod-Shift-9", preventDefault: true, run: () => { toggleBlockList("task"); return true; } },
  ] : [];

  view = new CM.EditorView({
    parent,
    state: CM.EditorState.create({
      doc: editorText(text),
      extensions: [
        CM.keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => {
              onSave?.();
              return true;
            },
          },
          ...mdKeymap,
          // Tab 缩进。键盘用户按 Esc 再按 Tab 可以离开编辑器（CodeMirror 自带）
          CM.indentWithTab,
        ]),
        collaborationSlot.of(collaboration ? CM.collab(collaboration) : []),
        ...(readOnly ? [CM.EditorState.readOnly.of(true), CM.EditorView.editable.of(false)] : []),
        liveSlot.of(liveExtension),
        CM.basicSetup,
        CM.EditorView.lineWrapping,
        theme.of(themeOf()),
        separator.of(separatorOf()),
        ...(language ? [language] : []),
        CM.EditorView.updateListener.of((update) => {
          if (update.docChanged) onChange?.();
          if (update.docChanged || update.selectionSet) onCursorChange?.();
        }),
      ],
    }),
  });
  const onTheme = () => view.dispatch({ effects: theme.reconfigure(themeOf()) });
  dark.addEventListener("change", onTheme);
  let confirmed = view.state.doc;
  const shared = {
    revision: () => CM.getSyncedVersion(view.state),
    pending: () => CM.sendableUpdates(view.state).length,
    outgoing() {
      const updates = [];
      let size = 0;
      for (const update of CM.sendableUpdates(view.state).slice(0, 128)) {
        const json = update.changes.toJSON();
        const length = JSON.stringify(json).length;
        if (updates.length && size + length > 3_000_000) break;
        size += length;
        updates.push(json);
      }
      return updates;
    },
    receive(packet) {
      const skip = CM.getSyncedVersion(view.state) - packet.from;
      if (skip < 0) throw new Error("缺少协作修改记录");
      if (skip >= packet.updates.length) return false;
      const updates = packet.updates.slice(skip).map(u => ({ clientID: u.clientID, changes: CM.ChangeSet.fromJSON(u.changes) }));
      for (const u of updates) confirmed = u.changes.apply(confirmed);
      view.dispatch(CM.receiveUpdates(view.state, updates));
      return true;
    },
    savedText: () => restoreEol(confirmed.toString(), eol),
  };

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || "");

  return {
    isLiveMarkdown: () => liveMarkdown,
    toggleLiveMarkdown() {
      liveMarkdown = !liveMarkdown;
      view.dispatch({ effects: liveSlot.reconfigure(liveMarkdown ? liveExtension : []) });
      view.focus();
    },
    get collaboration() { return collaboration && shared; },
    joinCollaboration(config) {
      collaboration = config;
      eol = config.crlf ? "crlf" : "mixed";
      confirmed = view.state.doc;
      view.dispatch({ effects: [collaborationSlot.reconfigure(CM.collab(config)), separator.reconfigure(separatorOf())] });
    },
    text: () => restoreEol(view.state.doc.toString(), eol),
    setText(next) {
      if (!collaboration) {
        eol = detectEol(next);
        view.dispatch({ effects: separator.reconfigure(separatorOf()) });
      }
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: editorText(next) } });
    },
    toggleTask(offset, expected) {
      const doc = view.state.doc;
      // Marked counts normalized LF offsets. Mixed-ending editors retain literal CR characters.
      if (eol === "mixed") {
        const source = doc.toString();
        let raw = 0, normalized = 0;
        while (raw < source.length && normalized < offset) {
          if (source[raw] === "\r" && source[raw+1] === "\n") raw++;
          raw++; normalized++;
        }
        offset = raw;
      }
      if (offset < 1 || offset + 2 > doc.length || doc.sliceString(offset - 1, offset + 2) !== "[" + expected + "]") return false;
      view.dispatch({ changes: { from: offset, to: offset + 1, insert: expected === " " ? "x" : " " } });
      return true;
    },
    insertAtSelection: (value) => { view.dispatch(view.state.replaceSelection(value)); view.focus(); },
    wrapSelection: toggleInline,
    toggleInline,
    setHeading,
    toggleBlockList,
    insertBlock,
    insertLink(label, url) {
      if (!view || readOnly) return;
      const sel = view.state.selection.main;
      const textLabel = (label || view.state.sliceDoc(sel.from, sel.to) || url).trim();
      const insert = `[${textLabel}](${url.trim()})`;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: { anchor: sel.from + insert.length },
      });
      view.focus();
    },
    prefixLine(prefix) {
      if (prefix === "## ") return setHeading(2);
      if (prefix === "- [ ] ") return toggleBlockList("task");
      if (prefix === "> ") return toggleBlockList("quote");
      const line = view.state.doc.lineAt(view.state.selection.main.from);
      const already = line.text.startsWith(prefix);
      view.dispatch({
        changes: already
          ? { from: line.from, to: line.from + prefix.length, insert: "" }
          : { from: line.from, to: line.from, insert: prefix },
      });
      view.focus();
    },
    undo() {
      view.focus();
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", {
        key: "z", code: "KeyZ", metaKey: isMac, ctrlKey: !isMac, bubbles: true, cancelable: true,
      }));
    },
    redo() {
      view.focus();
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", {
        key: isMac ? "z" : "y",
        code: isMac ? "KeyZ" : "KeyY",
        metaKey: isMac,
        ctrlKey: !isMac,
        shiftKey: isMac,
        bubbles: true,
        cancelable: true,
      }));
    },
    selectionInfo() {
      const sel = view.state.selection.main;
      const line = view.state.doc.lineAt(sel.head);
      const headingMatch = /^(#{1,3})\s/.exec(line.text);
      const listType = /^\s*[-+*]\s+\[[ xX]\]\s/.test(line.text)
        ? "task"
        : /^\s*[-+*]\s/.test(line.text)
          ? "ul"
          : /^\s*\d+\.\s/.test(line.text)
            ? "ol"
            : /^\s*>\s?/.test(line.text)
              ? "quote"
              : "";
      const selected = sel.empty ? "" : view.state.sliceDoc(sel.from, sel.to);
      const coords = !sel.empty ? view.coordsAtPos(sel.from) : null;
      const endCoords = !sel.empty ? view.coordsAtPos(sel.to) : null;
      return {
        empty: sel.empty,
        text: selected,
        from: sel.from,
        to: sel.to,
        coords,
        endCoords,
        headingLevel: headingMatch ? headingMatch[1].length : 0,
        listType,
      };
    },
    wikilinkState() {
      const sel = view.state.selection.main;
      if (!sel.empty) return null;
      const line = view.state.doc.lineAt(sel.head);
      const before = line.text.slice(0, sel.head - line.from);
      const m = /\[\[([^\]\n|]*)$/.exec(before);
      if (!m) return null;
      const coords = view.coordsAtPos(sel.head);
      return { from: line.from + m.index, to: sel.head, query: m[1], coords };
    },
    slashState() {
      if (!isMd || readOnly) return null;
      const sel = view.state.selection.main;
      if (!sel.empty) return null;
      const line = view.state.doc.lineAt(sel.head);
      const before = line.text.slice(0, sel.head - line.from);
      // Trigger on `/` or Chinese full-width `／` at start of line or after whitespace (not inside URLs like https://)
      const m = /(?:^|\s)([/／])([^\s/／]{0,24})$/.exec(before);
      if (!m) return null;
      const slashIndex = before.length - m[2].length - 1;
      const coords = view.coordsAtPos(sel.head);
      return { from: line.from + slashIndex, to: sel.head, query: m[2], coords };
    },
    replaceRange(from, to, insert) {
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
      });
      view.focus();
    },
    focus: () => view.focus(),
    /** 编辑器被藏起来再放回来之后要重新量尺寸 */
    measure: () => view.requestMeasure(),
    destroy() {
      dark.removeEventListener("change", onTheme);
      view.destroy();
    },
  };
}
