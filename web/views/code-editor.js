// 工作区和聊天附件共用的源码视图。Monaco、样式、语言 worker 都从本机按需加载。
import { h, icon } from "../lib/dom.js";
import { detectEol } from "../lib/eol.js";

const assets = new URL("../vendor-built/monaco/", import.meta.url);
const themes = new Map([
  ["auto", "跟随系统"], ["vs", "VS 浅色"], ["vs-dark", "VS 深色"],
  ["midnight", "午夜蓝"], ["hc-black", "高对比黑"], ["hc-light", "高对比白"],
]);
const themeKey = "aim.codeTheme";
const dark = matchMedia("(prefers-color-scheme: dark)");
let preference = "auto";
try {
  const stored = localStorage.getItem(themeKey);
  if (themes.has(stored)) preference = stored;
} catch { /* Storage can be disabled. */ }
const themeChanges = new EventTarget();
function chooseTheme(value) {
  preference = themes.has(value) ? value : "auto";
  themeChanges.dispatchEvent(new Event("change"));
}
window.addEventListener("storage", event => {
  if (event.key === themeKey || event.key === null) chooseTheme(event.newValue);
});

let loading;
function loadMonaco() {
  if (loading) return loading;
  const link = h("link", { rel: "stylesheet", href: new URL("monaco.css", assets) });
  const styled = new Promise((resolve, reject) => {
    link.onload = resolve;
    link.onerror = () => reject(new Error("编辑器样式加载失败"));
  });
  document.head.append(link);
  const workers = { typescript: "ts", javascript: "ts", html: "html", handlebars: "html", razor: "html", css: "css", scss: "css", less: "css", json: "json" };
  self.MonacoEnvironment = {
    getWorkerUrl: (_, label) => new URL((workers[label] ?? "editor") + ".worker.js", assets).href,
  };
  loading = Promise.all([import("../vendor-built/monaco/monaco.js"), styled]).then(([monaco]) => {
    monaco.editor.defineTheme("midnight", {
      base: "vs-dark", inherit: true,
      rules: [
        { token: "comment", foreground: "91A6B8", fontStyle: "italic" },
        { token: "keyword", foreground: "C3A6FF" }, { token: "string", foreground: "9CE3C0" },
        { token: "number", foreground: "FFBE91" }, { token: "type", foreground: "82D9F3" },
      ],
      colors: {
        "editor.background": "#152336", "editor.foreground": "#DFE9F5", "editor.lineHighlightBackground": "#1D3047",
        "editor.selectionBackground": "#345577", "editorLineNumber.foreground": "#91A6B8",
      },
    });
    return monaco;
  }).catch(error => {
    link.remove();
    loading = null;
    throw error;
  });
  return loading;
}

let nextModel = 0;
function languageOverride(name) {
  if (/^(?:makefile|\.env(?:\..*)?)$|\.(env|zsh)$/i.test(name)) return "shell";
  if (/\.(?:vue|svelte)$/i.test(name)) return "html";
  if (/\.(?:jsonc|webmanifest)$/i.test(name)) return "json";
  if (/\.toml$/i.test(name)) return "ini";
  if (/\.pyi$/i.test(name)) return "python";
  return undefined; // Monaco infers the remaining languages from the model URI.
}

export async function createCodeEditor({ parent, name, text, readOnly = false, onChange, onSave, hit }) {
  // Monaco models have one EOL per file. Preserve every byte for mixed-EOL edits.
  if (!readOnly && detectEol(text) === "mixed") {
    const { createEditor } = await import("./file-editor.js");
    return createEditor({ parent, name, text, onChange, onSave });
  }
  const { editor, Uri, KeyMod, KeyCode } = await loadMonaco();
  const uri = Uri.from({ scheme: "inmemory", path: "/source-" + ++nextModel + "/" + name });
  const model = editor.createModel(text, languageOverride(name), uri);
  const canvas = h("div", { class: "code-canvas" });
  const picker = h("select", { title: "代码主题", "aria-label": "代码主题", onchange: () => {
    chooseTheme(picker.value);
    try { localStorage.setItem(themeKey, preference); } catch { /* Keep the session preference. */ }
  } }, [...themes].map(([value, label]) => h("option", { value }, label)));
  const find = h("button", { class: "icon-btn", title: "查找", "aria-label": "查找", onclick: () => {
    view.focus();
    void view.getAction("actions.find").run();
  } }, icon("search"));
  const toolbar = h("div", { class: "code-toolbar" }, h("span", { class: "code-lang" }, model.getLanguageId()), find, h("label", {}, "主题", picker));
  parent.replaceChildren(toolbar, canvas);
  const effectiveTheme = () => preference === "auto" ? (dark.matches ? "vs-dark" : "vs") : preference;
  const view = editor.create(canvas, {
    model, readOnly, domReadOnly: readOnly, theme: effectiveTheme(), ariaLabel: name + (readOnly ? "，源码预览" : "，代码编辑"),
    automaticLayout: true, minimap: { enabled: false }, lineNumbersMinChars: 3, folding: true,
    scrollBeyondLastLine: false, wordWrap: "on", padding: { top: 8, bottom: 8 },
    fontSize: matchMedia("(pointer: coarse)").matches ? 16 : 13,
    links: false, unusualLineTerminators: "off",
    // Monaco 0.55 leaves its delayed occurrence lookup rejected if the panel closes during focus.
    occurrencesHighlight: "off",
  });
  if (hit) {
    const range = model.validateRange({
      startLineNumber: hit.line, startColumn: hit.column,
      endLineNumber: hit.line, endColumn: hit.column + hit.match.length,
    });
    view.setSelection(range);
    view.revealRangeInCenter(range);
  }
  const applyTheme = () => {
    const theme = effectiveTheme();
    editor.setTheme(theme);
    picker.value = preference;
    canvas.style.colorScheme = theme === "vs" || theme === "hc-light" ? "light" : "dark";
  };
  applyTheme();
  themeChanges.addEventListener("change", applyTheme);
  dark.addEventListener("change", applyTheme);
  if (onChange) view.onDidChangeModelContent(onChange);
  const save = onSave && view.addAction({
    id: "workspace.save", label: "保存文件", keybindings: [KeyMod.CtrlCmd | KeyCode.KeyS], run: onSave,
  });
  return {
    text: () => model.getValue(undefined, true), // Include the original BOM on save.
    measure: () => view.layout(),
    focus: () => view.focus(),
    destroy() {
      themeChanges.removeEventListener("change", applyTheme);
      dark.removeEventListener("change", applyTheme);
      save?.dispose();
      view.dispose();
      model.dispose();
    },
  };
}

// Both preview containers replace their DOM on navigation. Dispose the model even
// when the user closes the panel while the first editor bundle is still loading.
class SourcePreview extends HTMLElement {
  async connectedCallback() {
    const request = this.request = {};
    try {
      await loadMonaco();
      if (request !== this.request) return;
      const editor = await createCodeEditor({ parent: this, text: this.source, name: this.filename, readOnly: true, hit: this.hit });
      if (request === this.request) this.editor = editor;
      else editor.destroy();
    } catch {
      if (request === this.request) this.replaceChildren(h("pre", { class: "fv-code" }, this.source));
    }
  }
  disconnectedCallback() {
    this.request = null;
    this.editor?.destroy();
    this.editor = null;
  }
}
if (!customElements.get("loft-source-preview")) customElements.define("loft-source-preview", SourcePreview);

export function sourcePreview(text, name, hit) {
  const host = h("loft-source-preview", {}, h("pre", { class: "fv-code" }, text));
  host.source = text;
  host.hit = hit;
  host.filename = name;
  return host;
}
