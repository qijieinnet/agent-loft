// 卡片构造，全部使用 JSON 2.0。
//
// 2.0 与 1.0 的三处硬差异（踩过坑，别改回去）：
//   1. 没有 `tag: "action"` 容器，按钮直接作为 element；横排要用 column_set 包 column
//   2. 回调数据不在按钮的 value 上，而是 behaviors: [{ type: "callback", value }]
//   3. 没有 `tag: "note"`，小字提示只能并进 markdown
import { createEnvelope, type CardCtx, type EnvelopeAction } from "./envelope.js";
import { answerTextOf, SETTLEMENT_LABEL, type Interaction } from "../../core/interactions.js";
import { usageOf, type CommandEntry } from "../../core/command-catalog.js";
import { chartsToTables } from "../../core/charts.js";
import { openuiToMarkdown } from "../../core/openui.js";
import type { ModelInfo, SessionSummary } from "../../core/types.js";

function button(
  label: string,
  action: EnvelopeAction,
  ctx: CardCtx,
  type: "default" | "primary" | "danger" = "default",
) {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label },
    type,
    behaviors: [{ type: "callback", value: createEnvelope(action, ctx) }],
  };
}

function buttonRow(buttons: ReturnType<typeof button>[]) {
  return {
    tag: "column_set",
    flex_mode: "flow",
    horizontal_spacing: "8px",
    columns: buttons.map((b) => ({ tag: "column", width: "auto", elements: [b] })),
  };
}

/** 截断过长的文本，避免卡片超限；保留头尾更利于判断。 */
export function clip(text: string, max = 1500): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.7));
  const tail = text.slice(-Math.floor(max * 0.2));
  return `${head}\n\n… (省略 ${text.length - head.length - tail.length} 字) …\n\n${tail}`;
}

// update_multi 必须显式为 true：更新卡片接口要求前后 config 都声明它
const baseConfig = { width_mode: "fill", update_multi: true };

function card(elements: unknown[], header?: { title: string; template: string }) {
  return {
    schema: "2.0",
    config: baseConfig,
    ...(header ? { header: { title: { tag: "plain_text", content: header.title }, template: header.template } } : {}),
    body: { elements },
  };
}

// ---------- 交互 ----------

/** 审批卡：三档决策。请求 id 印在正文里，卡片失效时还能手打 /approve 兜底。 */
/** 定时任务 / 主动 Bot 通知卡：带「接上此 Bot 追问」一键按钮 */
export function botNoticeCard(params: {
  title: string;
  body: string;
  sessionKey: string;
  webKey: string;
  ctx: CardCtx;
}) {
  return card(
    [
      { tag: "markdown", content: clip(params.body, 3200) },
      { tag: "hr" },
      buttonRow([button("接上此 Bot 追问", { a: "attach", k: params.sessionKey, w: params.webKey }, params.ctx, "primary")]),
    ],
    { title: `🤖 ${clip(params.title, 60)}`, template: "blue" },
  );
}

export function approvalCard(interaction: Interaction, ctx: CardCtx) {
  const spec = interaction.spec;
  if (spec.kind !== "approval") throw new Error("不是审批");
  const id = interaction.id;
  const scoped = spec.scopedToolTask && (spec.allowTask || (spec.allowToolSession && spec.toolKey));
  const once = button(spec.allowLabel ?? "允许一次", { a: "approval", r: id, d: "allow-once" }, ctx, scoped ? "default" : "primary");
  const buttons = [
    ...(scoped ? [] : [once]),
    ...(spec.allowTask
      ? [button(spec.scopedToolTask && (spec.toolLabel ?? spec.toolKey) ? `本次任务允许「${spec.toolLabel ?? spec.toolKey}」` : "本次任务全部允许", { a: "approval", r: id, d: "allow-task" }, ctx, scoped ? "primary" : "default")]
      : []),
    ...(spec.allowActorSession ? [button("我的本会话全部允许", { a: "approval", r: id, d: "allow-actor-session" }, ctx)] : []),
    ...(spec.allowToolSession && spec.toolKey
      ? [button(spec.scopedToolTask ? `本会话允许「${spec.toolLabel ?? spec.toolKey}」` : "本会话允许此类", { a: "approval", r: id, d: "allow-tool-session" }, ctx, scoped ? "primary" : "default")]
      : []),
    ...(scoped ? [once] : []),
    ...(spec.allowSession ? [button("本会话全部允许", { a: "approval", r: id, d: "allow-session" }, ctx)] : []),
    ...(spec.alwaysLabel ? [button(spec.alwaysLabel, { a: "approval", r: id, d: "allow-always" }, ctx)] : []),
    button(spec.denyLabel ?? "拒绝", { a: "approval", r: id, d: "deny" }, ctx, "danger"),
  ];
  const riskLine = spec.highRisk && spec.riskLabel ? `⚠️ **高风险操作类别**：${spec.riskLabel}\n\n` : "";
  return card(
    [
      { tag: "markdown", content: clip(`${riskLine}${spec.detail}`) },
      { tag: "hr" },
      buttonRow(buttons),
      { tag: "markdown", content: interaction.convKey.startsWith("ch:")
        ? "仅限本人处理。也可在 Agent Loft 对应群组查看。"
        : `请求 \`${id}\`　按钮失效时可发送：\`/approve ${id} allow-once\`` },
    ],
    { title: spec.title, template: spec.highRisk ? "red" : "orange" },
  );
}

/** 批量审批卡：将同会话并行的多条常规待授权合并到一张飞书卡，避免连续发卡刷屏。 */
export function batchApprovalCard(items: Interaction[], ctx: CardCtx, titlePrefix?: string) {
  const approvals = items.filter((i) => i.spec.kind === "approval");
  const pending = approvals.filter((i) => !i.settled);
  if (pending.length === 0) return batchSettledCard(approvals, titlePrefix);
  if (approvals.length === 1) {
    const one = approvals[0]!;
    const titled = titlePrefix ? { ...one, spec: { ...one.spec, title: `${titlePrefix} · ${one.spec.title}` } } : one;
    return approvalCard(titled, ctx);
  }
  const rs = pending.map((i) => i.id).slice(0, 20);
  const canSession = pending.every((i) => i.spec.kind === "approval" && i.spec.allowSession);
  const canTask = pending.every((i) => i.spec.kind === "approval" && i.spec.allowTask);
  const canActorSession = pending.every((i) => i.spec.kind === "approval" && i.spec.allowActorSession);
  const firstToolKey = pending[0]?.spec.kind === "approval" ? pending[0].spec.toolKey : undefined;
  const sameToolKey =
    !!firstToolKey &&
    pending.every((i) => i.spec.kind === "approval" && i.spec.allowToolSession && i.spec.toolKey === firstToolKey);

  const summaryLines = approvals.map((i, idx) => {
    const cleanTitle = i.spec.title.replace(/^需要授权：/, "");
    if (i.settled) {
      const ok = i.settled.settlement !== "deny" && i.settled.settlement !== "timeout" && i.settled.settlement !== "cancelled";
      return `${idx + 1}. ${ok ? "✅" : "⛔"} ~~${clip(cleanTitle, 80)}~~（${SETTLEMENT_LABEL[i.settled.settlement]}）`;
    }
    return `${idx + 1}. ⚠️ **${clip(cleanTitle, 100)}**`;
  });
  const detailLines = pending.map((i, idx) => {
    const cleanTitle = i.spec.title.replace(/^需要授权：/, "");
    const detail = i.spec.kind === "approval" ? i.spec.detail : "";
    return `**${idx + 1}. ${clip(cleanTitle, 100)}**\n${clip(detail, 400)}`;
  });
  const buttons = [
    button(`全部允许一次 (${pending.length})`, { a: "approval-batch", rs, d: "allow-once" }, ctx, canSession ? "default" : "primary"),
    ...(canSession ? [button("本会话全部允许", { a: "approval-batch", rs, d: "allow-session" }, ctx, "primary")] : []),
    ...(sameToolKey ? [button("本会话允许此类", { a: "approval-batch", rs, d: "allow-tool-session" }, ctx)] : []),
    ...(canTask ? [button("本次任务全部允许", { a: "approval-batch", rs, d: "allow-task" }, ctx)] : []),
    ...(canActorSession ? [button("我的本会话全部允许", { a: "approval-batch", rs, d: "allow-actor-session" }, ctx)] : []),
    button("全部拒绝", { a: "approval-batch", rs, d: "deny" }, ctx, "danger"),
  ];
  const isChannel = approvals[0]?.convKey.startsWith("ch:");
  const head = titlePrefix ? `${titlePrefix} · ${pending.length} 项待授权` : `${pending.length} 项待授权`;
  return card(
    [
      { tag: "markdown", content: clip(summaryLines.join("\n"), 1800) },
      {
        tag: "collapsible_panel",
        expanded: false,
        header: {
          title: { tag: "plain_text", content: `查看 ${pending.length} 项参数详情` },
          vertical_align: "center",
          icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
        },
        padding: "8px 8px 8px 8px",
        elements: [{ tag: "markdown", content: clip(detailLines.join("\n\n---\n\n"), 2200) }],
      },
      { tag: "hr" },
      buttonRow(buttons),
      {
        tag: "markdown",
        content: isChannel
          ? "仅限本人处理。也可在 Agent Loft 对应群组逐项处理。"
          : `共 ${pending.length} 项请求，也可在 Agent Loft 页面逐项处理。`,
      },
    ],
    { title: head, template: "orange" },
  );
}

/** 批量审批全部收束后的静态卡片 */
export function batchSettledCard(items: Interaction[], titlePrefix?: string) {
  if (items.length === 1) return settledCard(items[0]!);
  const allowedCount = items.filter((i) => {
    const s = i.settled?.settlement;
    return s === "allow-once" || s === "allow-always" || s === "allow-session" || s === "allow-task" || s === "allow-actor-session" || s === "allow-tool-session";
  }).length;
  const allAllowed = allowedCount === items.length && items.length > 0;
  const by = items.find((i) => i.settled?.by)?.settled?.by ?? "";
  const lines = items.map((i, idx) => {
    const s = i.settled?.settlement ?? "cancelled";
    const ok = s === "allow-once" || s === "allow-always" || s === "allow-session" || s === "allow-task" || s === "allow-actor-session" || s === "allow-tool-session";
    return `${idx + 1}. ${ok ? "✅" : "⛔"} ${clip(i.spec.title.replace(/^需要授权：/, ""), 80)}（${SETTLEMENT_LABEL[s]}）`;
  });
  const summary = allAllowed
    ? `已全部允许（${items.length} 项）`
    : allowedCount === 0
      ? `已处理（${items.length} 项未放行）`
      : `已处理（允许 ${allowedCount}/${items.length} 项）`;
  return card(
    [
      { tag: "markdown", content: clip(lines.join("\n"), 1800) },
      ...(by ? [{ tag: "markdown", content: by }] : []),
    ],
    { title: titlePrefix ? `${titlePrefix} · ${summary}` : summary, template: allAllowed ? "green" : "grey" },
  );
}

/** 提问卡：有状态，每点一下就用最新的勾选重渲。全单选且都选完自动收束，多选要点「提交」。 */
export function questionCard(interaction: Interaction, ctx: CardCtx, agentLabel: string) {
  const spec = interaction.spec;
  if (spec.kind !== "question") throw new Error("不是提问");
  const id = interaction.id;
  const needsSubmit = spec.questions.some((q) => q.multiSelect);
  const elements: unknown[] = [];
  spec.questions.forEach((q, qi) => {
    if (qi > 0) elements.push({ tag: "hr" });
    const picked = interaction.selections[qi] ?? [];
    elements.push({ tag: "markdown", content: `**${q.header}**　${q.question}${q.multiSelect ? "（可多选）" : ""}` });
    if (q.options.length > 0) {
      elements.push(
        buttonRow(
          q.options.map((opt, oi) => {
            const on = picked.includes(oi);
            const next: 0 | 1 = q.multiSelect && on ? 0 : 1;
            return button(
              `${on ? "✅ " : ""}${clip(opt.label, 30)}`,
              { a: "ask", r: id, q: qi, o: oi, v: next },
              ctx,
              on ? "primary" : "default",
            );
          }),
        ),
      );
      const notes = q.options
        .filter((opt) => opt.description)
        .map((opt) => `**${opt.label}** — ${opt.description}`)
        .join("\n");
      if (notes) elements.push({ tag: "markdown", content: clip(notes, 800) });
    } else {
      elements.push({ tag: "markdown", content: "_这一问需要你直接回一句话。_" });
    }
  });
  elements.push({ tag: "hr" });
  elements.push(
    buttonRow([
      ...(needsSubmit ? [button("提交", { a: "ask-submit", r: id }, ctx, "primary")] : []),
      button("跳过", { a: "ask-skip", r: id }, ctx),
    ]),
  );
  elements.push({ tag: "markdown", content: "选项都不合适？**直接发一条消息**就当作你的回答。" });
  return card(elements, { title: spec.title || `${agentLabel} 想确认一下`, template: "violet" });
}

/** 收束后的卡：原地替换，避免重复点击和状态歧义。 */
export function settledCard(interaction: Interaction) {
  const settled = interaction.settled;
  const settlement = settled?.settlement ?? "cancelled";
  const by = settled?.by ?? "";
  if (interaction.spec.kind === "approval") {
    const ok =
      settlement === "allow-once" ||
      settlement === "allow-always" ||
      settlement === "allow-session" ||
      settlement === "allow-task" ||
      settlement === "allow-actor-session" ||
      settlement === "allow-tool-session";
    const spec = interaction.spec;
    const label =
      settlement === "allow-always"
        ? `已允许（${spec.alwaysLabel ?? "后续同类自动放行"}）`
        : settlement === "allow-once" && spec.allowLabel
          ? `已选「${spec.allowLabel}」`
          : settlement === "deny" && spec.denyLabel
            ? `已选「${spec.denyLabel}」`
            : SETTLEMENT_LABEL[settlement];
    return card([{ tag: "markdown", content: `请求 \`${interaction.id}\`　${by}` }], {
      title: `${label}：${interaction.spec.title.replace(/^需要授权：/, "")}`,
      template: ok ? "green" : "grey",
    });
  }
  const answers = answerTextOf(interaction);
  const answered = interaction.spec.questions.filter((q) => answers[q.question]);
  const empty = answered.length === 0;
  const lines = answered.map((q) => `**${q.header}**　${q.question}\n→ ${answers[q.question]}`);
  return card(
    [
      { tag: "markdown", content: clip(empty ? `${SETTLEMENT_LABEL[settlement]}。${by ? `（${by}）` : ""}` : lines.join("\n\n"), 2000) },
      ...(!empty && by ? [{ tag: "markdown", content: by }] : []),
    ],
    { title: empty ? "未作答" : "已回答", template: empty ? "grey" : "green" },
  );
}

// ---------- 过程与回复 ----------

/** 过程卡：进行中展开，完成后折叠成一行摘要。 */
export function progressCard(params: { steps: string[]; done?: boolean; footer?: string }) {
  const body = clip(params.steps.length > 0 ? params.steps.join("\n") : "…", 2000);
  if (!params.done) return card([{ tag: "markdown", content: body }]);
  const summary = `已完成 ${params.steps.length} 步${params.footer ? `　${params.footer}` : ""}`;
  return card([
    {
      tag: "collapsible_panel",
      expanded: false,
      header: {
        title: { tag: "plain_text", content: summary },
        vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
      },
      padding: "8px 8px 8px 8px",
      elements: [{ tag: "markdown", content: body }],
    },
  ]);
}

/** 回复卡：飞书纯文本不渲染 markdown，所以回复走卡片。OpenUI 降级为摘要/表格，旧图表换成表格。 */
export function replyCard(text: string) {
  return card([{ tag: "markdown", content: clip(chartsToTables(openuiToMarkdown(text)), 4000) }]);
}

// ---------- 命令结果 ----------

export function modelPickerCard(params: {
  agentLabel: string;
  models: ModelInfo[];
  current?: string;
  currentEffort?: string;
  effortSupported: boolean;
  sessionKey: string;
  ctx: CardCtx;
}) {
  const elements: unknown[] = [
    {
      tag: "markdown",
      content: `${params.agentLabel}　当前：**${params.current ?? "默认模型"}**${
        params.currentEffort ? `　思考 **${params.currentEffort}**` : ""
      }`,
    },
    { tag: "hr" },
    buttonRow(
      params.models
        .slice(0, 12)
        .map((m) =>
          button(
            `${m.label}${m.id === params.current ? " ✅" : ""}`,
            { a: "model", m: m.id, k: params.sessionKey },
            params.ctx,
          ),
        ),
    ),
  ];
  const efforts =
    params.models.find((m) => m.id === params.current)?.efforts ??
    params.models.find((m) => m.efforts?.length)?.efforts ??
    [];
  if (params.effortSupported && efforts.length > 0) {
    elements.push({ tag: "hr" }, { tag: "markdown", content: "**思考程度**" });
    elements.push(
      buttonRow(
        efforts
          .slice(0, 8)
          .map((e) =>
            button(`${e}${e === params.currentEffort ? " ✅" : ""}`, { a: "effort", f: e, k: params.sessionKey }, params.ctx),
          ),
      ),
    );
  }
  return card(elements, { title: "切换模型", template: "blue" });
}

/** 卡片太大会被飞书拒收（JSON 上限约 30KB），列表截到这么多条 */
const COMMAND_CARD_MAX = 30;

/**
 * 只发「/」时回的命令表。顺序就是设置里排好的顺序；不带参数的命令给一个「执行」按钮，
 * 要参数的只展示用法，让用户自己打。
 */
export function commandListCard(params: {
  agentLabel: string;
  commands: CommandEntry[];
  sessionKey: string;
  ctx: CardCtx;
}) {
  const shown = params.commands.slice(0, COMMAND_CARD_MAX);
  const rest = params.commands.length - shown.length;
  const oneLine = (s: string) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > 60 ? `${t.slice(0, 60)}…` : t;
  };
  const elements: unknown[] = [
    {
      tag: "markdown",
      content: `当前 agent：**${params.agentLabel}**。点「执行」直接运行；带 \`<参数>\` 的请手动输入。\n顺序和显示哪些可以在 Web 设置 → 智能体 → 专家与引擎 → 对应引擎的设置 → 斜杠命令里调整。`,
    },
    { tag: "hr" },
  ];
  for (const c of shown) {
    const tag =
      c.source === "agent"
        ? ` <font color='grey'>· ${params.agentLabel}</font>`
        : c.source === "custom"
          ? " <font color='grey'>· 自定义</font>"
          : "";
    const text = `**${usageOf(c)}**${tag}\n<font color='grey'>${oneLine(c.description) || "（无说明）"}</font>`;
    elements.push({
      tag: "column_set",
      horizontal_spacing: "8px",
      columns: [
        { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [{ tag: "markdown", content: text }] },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: c.runnable ? [button("执行", { a: "cmd", c: c.name, k: params.sessionKey }, params.ctx)] : [],
        },
      ],
    });
  }
  if (rest > 0) {
    elements.push({ tag: "markdown", content: `<font color='grey'>还有 ${rest} 个没列出，可以在设置里把常用的排到前面、隐藏用不到的。</font>` });
  }
  return card(elements, { title: "可用命令", template: "blue" });
}

export function agentPickerCard(params: {
  agents: { id: string; label: string }[];
  current: string;
  sessionKey: string;
  ctx: CardCtx;
}) {
  return card(
    [
      { tag: "markdown", content: "换专家会开一条新会话，之前的对话不接着聊。自己的专家在网页「设置 → 智能体 → 专家与引擎」里建。" },
      buttonRow(
        params.agents.map((a) =>
          button(
            `${a.label}${a.id === params.current ? " ✅" : ""}`,
            { a: "agent", g: a.id, k: params.sessionKey },
            params.ctx,
            a.id === params.current ? "primary" : "default",
          ),
        ),
      ),
    ],
    { title: "换专家", template: "blue" },
  );
}

export function sessionListCard(params: {
  agentLabel: string;
  sessions: SessionSummary[];
  current?: string;
  cwd: string;
  allDirs: boolean;
  fellBack: boolean;
  sessionKey: string;
  ctx: CardCtx;
}) {
  const elements: unknown[] = [
    {
      tag: "markdown",
      content: `${params.agentLabel}　${
        params.allDirs
          ? params.fellBack
            ? `\`${params.cwd}\` 下没有历史会话，已列出**所有目录**的最近会话`
            : "所有目录的最近会话"
          : `目录 \`${params.cwd}\``
      }`,
    },
  ];
  params.sessions.forEach((entry, index) => {
    const isCurrent = entry.id === params.current;
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content:
        `**${index + 1}. ${entry.title}**${isCurrent ? "　✅ 当前" : ""}\n` +
        (params.allDirs && entry.cwd ? `\`${entry.cwd}\`\n` : "") +
        `\`${entry.id}\`　${relativeTime(entry.updatedAt)}`,
    });
    if (!isCurrent) {
      elements.push(
        buttonRow([
          button(
            "恢复这条",
            { a: "resume", s: entry.id, k: params.sessionKey, ...(entry.cwd ? { c: entry.cwd } : {}) },
            params.ctx,
          ),
        ]),
      );
    }
  });
  return card(elements, { title: "历史会话", template: "blue" });
}

export function relativeTime(ts: number, now = Date.now()): string {
  const minutes = Math.floor((now - ts) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(ts).toLocaleDateString("zh-CN");
}

// ---------- 接着 Web 会话 ----------

export type WebConvEntry = {
  key: string;
  title: string;
  agentLabel: string;
  cwd: string;
  busy: boolean;
  activeAt: number;
};

/** /web：最近的 Web 会话，点「接上」后这个聊天就接着它聊 */
export function webListCard(params: {
  convs: WebConvEntry[];
  /** 当前挂着的 Web 会话 */
  current?: string;
  /** 这个飞书聊天自己的会话键 */
  sessionKey: string;
  ctx: CardCtx;
}) {
  const elements: unknown[] = [
    {
      tag: "markdown",
      content: params.current
        ? "这个聊天正接着下面标 ✅ 的 Web 会话。点别的「接上」换一条，或者回到这个聊天自己的会话。"
        : "点「接上」后，在这里说的话都发进那条 Web 会话，它的回复、授权和提问也会发到这里。发 `/detach` 回到这个聊天自己的会话。",
    },
  ];
  if (params.current) {
    elements.push(buttonRow([button("回到本聊天", { a: "detach", k: params.sessionKey }, params.ctx)]));
  }
  if (params.convs.length === 0) {
    elements.push({ tag: "hr" }, { tag: "markdown", content: "还没有 Web 会话。" });
  }
  params.convs.forEach((c, index) => {
    const isCurrent = c.key === params.current;
    elements.push({ tag: "hr" });
    elements.push({
      tag: "column_set",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [
            {
              tag: "markdown",
              content:
                `**${index + 1}. ${clip(c.title, 60)}**${isCurrent ? "　✅ 当前" : ""}${c.busy ? "　⏳ 回复中" : ""}\n` +
                `<font color='grey'>${c.agentLabel} · \`${c.cwd}\` · ${relativeTime(c.activeAt)}</font>`,
            },
          ],
        },
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: isCurrent ? [] : [button("接上", { a: "attach", w: c.key, k: params.sessionKey }, params.ctx)],
        },
      ],
    });
  });
  return card(elements, { title: "Web 会话", template: "blue" });
}

/** 接上之后发一张：接的是哪条、最近聊到哪，以及回来的按钮 */
export function attachedCard(params: {
  conv: WebConvEntry;
  recent: { role: "user" | "assistant"; text: string }[];
  sessionKey: string;
  ctx: CardCtx;
}) {
  const { conv } = params;
  const elements: unknown[] = [
    {
      tag: "markdown",
      content: `**${clip(conv.title, 80)}**\n<font color='grey'>${conv.agentLabel} · \`${conv.cwd}\`</font>`,
    },
  ];
  if (params.recent.length > 0) {
    const lines = params.recent.map((m) => {
      const who = m.role === "user" ? "**你**" : `**${conv.agentLabel}**`;
      return `${who}：${clip(m.text.trim(), 400)}`;
    });
    elements.push({ tag: "hr" }, { tag: "markdown", content: clip(`最近的对话：\n\n${lines.join("\n\n")}`, 3000) });
  }
  elements.push({ tag: "hr" });
  elements.push({
    tag: "markdown",
    content: `${conv.busy ? "它正在回复，后面的进度会接着发到这里。\n" : ""}直接在这里说话就会发进这条会话；Web 上说的话也会同步过来。发 \`/detach\` 回到这个聊天自己的会话。`,
  });
  elements.push(buttonRow([button("回到本聊天", { a: "detach", k: params.sessionKey }, params.ctx)]));
  return card(elements, { title: "已接上 Web 会话", template: "turquoise" });
}
