// Decorations leave the Markdown document and collaborative change offsets intact.
import { syntaxTree } from "@codemirror/language";
import { Decoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";

class Marker extends WidgetType {
  constructor(kind, value = "", label = "") {
    super();
    this.kind = kind;
    this.value = value;
    this.label = label;
  }
  eq(other) {
    return this.kind === other.kind && this.value === other.value && this.label === other.label;
  }
  toDOM(view) {
    if (this.kind === "image") {
      const img = document.createElement("img");
      img.className = "memo-live-image";
      img.src = this.value;
      img.alt = this.label;
      img.onload = () => view.requestMeasure();
      return img;
    }
    if (this.kind === "task") {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = this.value !== " ";
      box.setAttribute("aria-label", this.label || "待办");
      box.onchange = () => {
        const pos = view.posAtDOM(box) + 1;
        if (!view.state.readOnly && view.state.sliceDoc(pos - 1, pos + 2) === "[" + this.value + "]") {
          view.dispatch({ changes: { from: pos, to: pos + 1, insert: box.checked ? "x" : " " } });
        }
      };
      return box;
    }
    const span = document.createElement("span");
    span.className = "memo-live-" + this.kind;
    span.textContent = this.value;
    return span;
  }
}

const inlineClasses = {
  StrongEmphasis: "strong", Emphasis: "em", Strikethrough: "strike", InlineCode: "code",
};
const hidden = Decoration.replace({});

export function memoLiveMarkdown(imageUrl) {
  function decorate(view) {
    const { state } = view;
    const doc = state.doc;
    const styles = [], markers = [];
    const hide = (from, to, widget) => {
      if (from >= to) return;
      // Inline decorations cannot replace line breaks (e.g. a multiline link title).
      const deco = widget ? Decoration.replace({ widget }) : hidden;
      while (from < to) {
        const end = Math.min(doc.lineAt(from).to, to);
        if (from < end) markers.push(deco.range(from, end));
        from = end + 1;
      }
    };
    const mark = (from, to, style) => {
      if (from < to) styles.push(Decoration.mark({ class: "memo-live-" + style }).range(from, to));
    };
    const lineStyle = (line, style) => styles.push(Decoration.line({ class: "memo-live-" + style }).range(line.from));
    const tree = syntaxTree(state);
    for (const visible of view.visibleRanges) {
      tree.iterate({ from: visible.from, to: visible.to, enter(ref) {
        const { from, to, name } = ref;
        if (inlineClasses[name]) {
          mark(from, to, inlineClasses[name]);
        } else if (/^(?:ATX|Setext)Heading[1-6]$/.test(name)) {
          lineStyle(doc.lineAt(from), "h" + name.slice(-1));
        } else if (name === "HeaderMark") {
          const line = doc.lineAt(from);
          const space = /^[ \t]+/.exec(line.text.slice(to - line.from));
          hide(from, to + (space?.[0].length || 0));
        } else if (name === "EmphasisMark" || name === "StrikethroughMark" || name === "CodeMark") {
          hide(from, to);
        } else if (name === "FencedCode" || name === "CodeBlock") {
          const first = doc.lineAt(Math.max(visible.from, from)).number;
          const last = doc.lineAt(Math.min(visible.to, to)).number;
          for (let n = first; n <= last; n++) lineStyle(doc.line(n), "code-line");
          // Only the outer fences are Markdown. The code itself is literal text.
          if (name === "FencedCode") {
            for (const child of ref.node.getChildren("CodeMark")) hide(child.from, child.to);
          }
          return false;
        } else if (name === "ListMark") {
          const list = ref.node.parent?.parent;
          if (list?.name === "BulletList") {
            const task = ref.node.nextSibling?.name === "Task";
            hide(from, to + (task ? 1 : 0), task ? null : new Marker("bullet", "•"));
          }
        } else if (name === "TaskMarker") {
          hide(from, to, new Marker("task", doc.sliceString(from + 1, from + 2), doc.sliceString(to, doc.lineAt(to).to).trim()));
        } else if (name === "QuoteMark") {
          hide(from, to, new Marker("quote"));
        } else if (name === "HorizontalRule") {
          hide(from, to, new Marker("rule"));
        } else if (name === "Link" || name === "Image") {
          const node = ref.node;
          const url = node.getChild("URL");
          const [open, close] = node.getChildren("LinkMark");
          if (!open || !close) return;
          const wiki = !url && from > 0 && doc.sliceString(from - 1, from) === "[" && doc.sliceString(to, to + 1) === "]";
          if (!url && !wiki) return; // Unresolved reference-style text may be literal.
          const label = doc.sliceString(open.to, close.from);
          if (name === "Image") {
            const src = url && imageUrl?.(doc.sliceString(url.from, url.to));
            if (src) {
              hide(from, to, new Marker("image", src, label));
              return false;
            }
          }
          // Preserve formatting nested inside a link label.
          const start = open.to + (wiki ? label.lastIndexOf("|") + 1 : 0);
          hide(wiki ? from - 1 : from, start);
          mark(start, close.from, "link");
          hide(close.from, wiki ? to + 1 : to);
        } else if (name === "TableHeader" || name === "TableRow") {
          // Keep each cell directly editable. The hidden pipes still delimit cells in storage.
          const row = ref.node;
          const header = row.parent.firstChild;
          const cols = Math.max(1, header.getChildren("TableCell").length);
          const line = doc.lineAt(from);
          styles.push(Decoration.line({ class: "memo-live-table-row", attributes: {
            style: "--memo-columns: " + cols,
          } }).range(line.from));
          const pipes = row.getChildren("TableDelimiter");
          let start = from;
          for (const pipe of pipes) {
            if (start < pipe.from) mark(start, pipe.from, name === "TableHeader" ? "th" : "td");
            hide(pipe.from, pipe.to);
            start = pipe.to;
          }
          if (start < to) mark(start, to, name === "TableHeader" ? "th" : "td");
        } else if (name === "TableDelimiter" && ref.node.parent.name === "Table") {
          hide(from, to, new Marker("rule"));
          lineStyle(doc.lineAt(from), "table-divider");
        }
      } });
    }
    return { decorations: Decoration.set([...styles, ...markers], true), atomic: Decoration.set(markers, true) };
  }

  const plugin = ViewPlugin.fromClass(class {
    constructor(view) { Object.assign(this, decorate(view)); }
    update(update) {
      if (update.docChanged || update.viewportChanged || syntaxTree(update.state) !== syntaxTree(update.startState)) {
        Object.assign(this, decorate(update.view));
      }
    }
  }, {
    decorations: plugin => plugin.decorations,
    provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.atomic ?? Decoration.none),
  });
  return [plugin, EditorView.editorAttributes.of({ class: "memo-live" })];
}
