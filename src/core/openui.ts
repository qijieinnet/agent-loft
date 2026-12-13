// 回复里的 ```openui 代码块：
// - 网页端由 web/lib/openui.js 渲染成可流式更新、支持表单/动作交互的动态界面；
// - 飞书卡片与微信纯文本不支持交互界面，由 openuiToMarkdown 降级成结构化 Markdown（含表格、图表数据表与操作提示）。
import {
  createParser,
  createStore,
  evaluateRoot,
  isElementNode,
  isReactiveAssign,
  type ElementNode,
} from "@openuidev/lang-core";
import { chartTable } from "./charts.js";
import { openuiLibrary } from "./openui-library.js";

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*openui(?:-lang)?[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\1[ \t]*$/gim;

const parser = createParser(openuiLibrary.toJSONSchema(), openuiLibrary.root);

type RenderCtx = {
  store: ReturnType<typeof createStore>;
  hasInteractive: boolean;
};

function escCell(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "是" : "否";
  if (typeof v === "number") return Number.isFinite(v) ? v.toLocaleString("en-US") : String(v);
  return String(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function mdTable(head: unknown[], rows: unknown[][]): string {
  return [
    `| ${head.map(escCell).join(" | ")} |`,
    `|${head.map(() => " --- ").join("|")}|`,
    ...rows.map((r) => `| ${r.map(escCell).join(" | ")} |`),
  ].join("\n");
}

/** 兼容模型省略 pie / scatter 的 x 占位参数，把落在 x 位上的 series 数组扶正 */
function normalizeChartSpec(props: Record<string, unknown>): Record<string, unknown> {
  const hasSeries = Array.isArray(props.series) && props.series.length > 0;
  if (!hasSeries && Array.isArray(props.x) && props.x.length > 0 && props.x.every((it) => it && typeof it === "object" && Array.isArray((it as { data?: unknown }).data))) {
    return { ...props, series: props.x, x: undefined };
  }
  return props;
}

function resolveMaybeReactive(val: unknown, ctx: RenderCtx): unknown {
  if (isReactiveAssign(val)) return ctx.store.get(val.target);
  return val;
}

function optionLabels(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  return options
    .map((o) => (typeof o === "string" || typeof o === "number" ? String(o) : o && typeof o === "object" ? String((o as { label?: unknown; value?: unknown }).label ?? (o as { value?: unknown }).value ?? "") : ""))
    .filter(Boolean);
}

function renderList(children: unknown, ctx: RenderCtx): string[] {
  if (!Array.isArray(children)) return [];
  const out: string[] = [];
  for (const child of children) {
    if (isElementNode(child)) {
      const part = renderNodeToMd(child, ctx);
      if (part) out.push(part);
    } else if (typeof child === "string" || typeof child === "number") {
      const s = String(child).trim();
      if (s) out.push(s);
    }
  }
  return out;
}

function renderNodeToMd(node: ElementNode, ctx: RenderCtx): string {
  const p = (node.props ?? {}) as Record<string, unknown>;
  switch (node.typeName) {
    case "Stack":
    case "Grid":
      return renderList(p.children, ctx).join("\n\n");

    case "Card": {
      const parts: string[] = [];
      if (p.title) parts.push(`**${String(p.title)}**${p.subtitle ? `\n${String(p.subtitle)}` : ""}`);
      else if (p.subtitle) parts.push(String(p.subtitle));
      parts.push(...renderList(p.children, ctx));
      return parts.filter(Boolean).join("\n\n");
    }

    case "Divider":
      return "---";

    case "Header":
      return p.subtitle ? `**${String(p.title ?? "")}**\n${String(p.subtitle)}` : `**${String(p.title ?? "")}**`;

    case "Text":
      return String(p.content ?? "");

    case "Metric": {
      const label = String(p.label ?? "");
      const value = p.value !== undefined && p.value !== null ? String(p.value) : "—";
      const delta = p.delta ? `（${String(p.delta)}）` : "";
      return `- **${label}**：${value}${delta}`;
    }

    case "Badge":
      return `[${String(p.label ?? "")}]`;

    case "Callout": {
      const lines = [`> **${String(p.title ?? "")}**`];
      if (p.body) lines.push(`> ${String(p.body).replace(/\r?\n/g, "\n> ")}`);
      return lines.join("\n");
    }

    case "Progress": {
      const max = Number(p.max) > 0 ? Number(p.max) : 100;
      const val = Number.isFinite(Number(p.value)) ? Number(p.value) : 0;
      const pct = Math.min(Math.max(Math.round((val / max) * 100), 0), 100);
      return `- ${String(p.label ?? "进度")}：${pct}%`;
    }

    case "KeyValue": {
      const items = Array.isArray(p.items) ? p.items : [];
      return items
        .map((it) => {
          const obj = it as { label?: unknown; value?: unknown };
          return `- **${String(obj?.label ?? "")}**：${escCell(obj?.value)}`;
        })
        .join("\n");
    }

    case "Table": {
      const cols = (Array.isArray(p.columns) ? p.columns : []).map((col, idx) =>
        typeof col === "string"
          ? { key: col, label: col }
          : {
              key: String((col as { key?: unknown; label?: unknown })?.key ?? (col as { label?: unknown })?.label ?? idx),
              label: String((col as { label?: unknown; key?: unknown })?.label ?? (col as { key?: unknown })?.key ?? `列 ${idx + 1}`),
            },
      );
      if (!cols.length) return "";
      const rows = (Array.isArray(p.rows) ? p.rows : []).map((row) => {
        if (Array.isArray(row)) return cols.map((_, idx) => row[idx]);
        if (row && typeof row === "object") {
          const rec = row as Record<string, unknown>;
          return cols.map((col) => rec[col.key] ?? rec[col.label]);
        }
        return cols.map((_, idx) => (idx === 0 ? row : null));
      });
      const table = mdTable(cols.map((c) => c.label), rows);
      return p.caption ? `**${String(p.caption)}**\n\n${table}` : table;
    }

    case "Chart":
      return chartTable(JSON.stringify(normalizeChartSpec(p))) ?? "";

    case "Tabs": {
      const items = Array.isArray(p.items) ? p.items.filter(isElementNode) : [];
      return items
        .map((item) => {
          const ip = (item.props ?? {}) as Record<string, unknown>;
          const body = renderList(ip.children, ctx).join("\n\n");
          return `**${String(ip.label ?? ip.id ?? "")}**${body ? `\n\n${body}` : ""}`;
        })
        .filter(Boolean)
        .join("\n\n");
    }

    case "TabItem":
      return renderList(p.children, ctx).join("\n\n");

    case "Accordion": {
      const items = Array.isArray(p.items) ? p.items.filter(isElementNode) : [];
      return items.map((item) => renderNodeToMd(item, ctx)).filter(Boolean).join("\n\n");
    }

    case "AccordionItem": {
      const body = renderList(p.children, ctx).join("\n\n");
      return `**${String(p.title ?? "")}**${body ? `\n\n${body}` : ""}`;
    }

    case "Form": {
      ctx.hasInteractive = true;
      const body = renderList(p.children, ctx).join("\n");
      return body;
    }

    case "Input":
    case "TextArea": {
      ctx.hasInteractive = true;
      const val = resolveMaybeReactive(p.value, ctx);
      const valStr = val !== undefined && val !== null && String(val) !== "" ? `（默认：${String(val)}）` : "";
      return `- ${String(p.label ?? p.name ?? "输入项")}${valStr}`;
    }

    case "Select":
    case "RadioGroup": {
      ctx.hasInteractive = true;
      const val = resolveMaybeReactive(p.value, ctx);
      const opts = optionLabels(p.options);
      const parts = [
        val ? `默认：${String(val)}` : "",
        opts.length ? `可选：${opts.join(" / ")}` : "",
      ].filter(Boolean);
      return `- ${String(p.label ?? p.name ?? "选择项")}${parts.length ? `（${parts.join("，")}）` : ""}`;
    }

    case "Switch":
    case "Checkbox": {
      ctx.hasInteractive = true;
      const checked = Boolean(resolveMaybeReactive(p.checked, ctx));
      return `- ${String(p.label ?? p.name ?? "开关")}：${checked ? "开启" : "关闭"}`;
    }

    case "Slider": {
      ctx.hasInteractive = true;
      const val = resolveMaybeReactive(p.value, ctx);
      return `- ${String(p.label ?? p.name ?? "滑块")}：${val ?? p.min ?? 0}`;
    }

    case "Button": {
      ctx.hasInteractive = true;
      return `[按钮：${String(p.label ?? "确定")}]`;
    }

    case "ButtonRow": {
      ctx.hasInteractive = true;
      const labels = renderList(p.buttons, ctx);
      return labels.join("　");
    }

    default:
      return renderList(p.children, ctx).join("\n\n");
  }
}

/** 把单个 openui 代码块解析并降级为 Markdown；解析不出有效根节点时返回 undefined */
export function openuiBlockToMarkdown(source: string): string | undefined {
  try {
    const result = parser.parse(source);
    if (!result.root && !result.rootExpression) return undefined;
    const store = createStore();
    if (result.stateDeclarations) store.initialize(result.stateDeclarations, {});
    const evaluated = evaluateRoot(result, {
      ctx: {
        getState: (name) => store.get(name),
        resolveRef: () => undefined,
      },
      library: openuiLibrary,
      store,
    });
    if (!evaluated) return undefined;
    const ctx: RenderCtx = { store, hasInteractive: false };
    const body = renderNodeToMd(evaluated, ctx).trim();
    if (!body) return undefined;
    return ctx.hasInteractive ? `${body}\n\n*（含交互表单或按钮，请在 Web 中打开操作）*` : body;
  } catch {
    return undefined;
  }
}

/** 回复里的 ```openui 代码块全部降级成结构化 Markdown（用于飞书卡片与微信纯文本） */
export function openuiToMarkdown(text: string): string {
  if (!/openui/i.test(text)) return text;
  return text.replace(FENCE, (whole, _fence: string, source: string) => openuiBlockToMarkdown(source) ?? whole);
}

/**
 * 写入 system prompt 的 OpenUI 写法说明（精简、无歧义，覆盖展示看板、图表与交互表单）。
 * 配合 Web 端 web/lib/openui.js 与 IM 端 openuiToMarkdown 同步维护。
 */
export const OPENUI_PROMPT_LINES = [
  "## 回复里的交互界面与图表（OpenUI）",
  "",
  "- 需要展示数据看板、图表、指标对比、多页签报告，或让用户填表单 / 调参数 / 点击按钮触发后续操作时，在回复里放一个 ```openui 代码块（Web 端会实时流式渲染成交互界面，飞书和微信自动降级为摘要与表格）。",
  "- 语法为 OpenUI Lang：每行一个 `变量 = 组件(...)` 语句，以 `root = ...` 为入口（支持前向引用），响应式状态变量以 `$` 开头（如 `$env = \"staging\"`）。只写合法语句，不要注释。",
  "- 可用组件签名（按位置传参，可选参数可省略）：",
  '  - 布局：`Stack(children, direction?, gap?, align?)`、`Grid(children, columns?, gap?)`、`Card(children, title?, subtitle?)`、`Divider()`',
  '  - 内容：`Header(title, subtitle?)`、`Text(content, size?, tone?)`、`Metric(label, value, delta?, tone?)`、`Badge(label, tone?)`、`Callout(title, body?, tone?)`、`Progress(label, value, max?, tone?)`、`KeyValue([{label, value}])`',
  '  - 数据与图表：`Table(columns, rows, caption?)`、`Chart(type, series, title?, x?, unit?, xName?, stack?, horizontal?, height?)`（type 为 `"line"|"area"|"bar"|"pie"|"scatter"`；series 为 `[{name, data}]`；pie 示例：`Chart("pie", [{name: "占比", data: [{name: "A", value: 60}, {name: "B", value: 40}]}], "渠道占比")`；scatter 示例：`Chart("scatter", [{name: "样本", data: [[1, 2], [3, 4]]}], "相关性")`）',
  '  - 组织：`Tabs([TabItem(id, label, children)], active?)`、`Accordion([AccordionItem(title, children, open?)])`',
  '  - 表单与交互：`Form(name, children, submitLabel?, action?)`、`Input(name, label, placeholder?, value?, required?, type?)`、`TextArea(name, label, placeholder?, value?, required?, rows?)`、`Select(name, label, options, value?, required?)`、`Switch(name, label, checked?, description?)`、`Checkbox(name, label, checked?, description?)`、`RadioGroup(name, label, options, value?, required?)`、`Slider(name, label, min?, max?, step?, value?)`、`Button(label, action?, variant?, size?, disabled?)`、`ButtonRow(buttons, align?)`',
  '- 动作表达式：`@ToAssistant("提示文本", {可选数据})`（回传消息给助手）、`@Set($var, 值)`、`@Reset($var1, ...)`、`@OpenUrl("https://...")`、`Action([步骤1, 步骤2])`。表单控件的 `value`/`checked` 可直接传 `$var` 双向绑定。例如：',
  "  ```openui",
  '  $env = "staging"',
  "  $dryRun = true",
  "  root = Stack([stats, chart, form])",
  '  stats = Grid([Metric("PV", "1,280", "+14%", "success"), Metric("错误率", "0.2%", "-0.1%", "success")], 2)',
  '  chart = Chart("line", [{name: "PV", data: [120, 98, 135]}], "近 3 天访问量", ["10-23", "10-24", "10-25"], "次")',
  '  form = Card([Select("env", "目标环境", ["staging", "production"], $env), Switch("dryRun", "仅预演", $dryRun), ButtonRow([Button("执行发布", @ToAssistant("按配置执行发布", {env: $env, dryRun: $dryRun}), "primary"), Button("重置", @Reset($env, $dryRun), "ghost")])], "发布确认")',
  "  ```",
  "- 流程、时序、状态、结构关系继续用 ```mermaid 代码块画图。",
  "- 只在界面或图表比纯文字更清楚、更省操作时才使用；简单问答直接用文字或 Markdown 表格即可。",
];
