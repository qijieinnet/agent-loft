import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveStateField } from "@openuidev/lang-core";
import { createRendererRuntime } from "@openuidev/lang-core/runtime";
import { openuiLibrary } from "../src/core/openui-library.js";
import { openuiBlockToMarkdown, openuiFileReferences, openuiToMarkdown } from "../src/core/openui.js";
import { mentions } from "../src/core/reply-files.js";
import { RICH_REPLY_LINES } from "../src/core/expert-prompt.js";
import { replyCard } from "../src/channels/feishu/cards.js";
import { toWeixinText } from "../src/channels/weixin/format.js";
// @ts-expect-error 前端模块没有类型声明
import { formatOpenUIActionMessage, isLocalImagePath, isOpenUILang, normalizeChartProps, normalizeGalleryProps, normalizeImageItem, normalizeOptions, normalizeTableData, sanitizeOpenUrl } from "../web/lib/openui-helpers.js";

test("OpenUI Phase 1 + Phase 2：流式解析、$variable 响应式绑定与 Action 执行", async () => {
  const actions: Array<{ type: string; humanFriendlyMessage: string; params: Record<string, unknown> }> = [];
  const runtime = createRendererRuntime({
    library: openuiLibrary,
    callbacks: () => ({
      onAction: (ev) => actions.push(ev),
    }),
  });

  // 1) 流式半截代码：先出现 root，引用的子组件尚未到达
  const partial = [
    '$env = "staging"',
    "$dryRun = true",
    "root = Stack([stats, form])",
    'stats = Grid([Metric("PV", "1,280", "+14%", "success")], 2)',
  ].join("\n");
  const r1 = runtime.render(partial, true);
  runtime.mount();
  assert.equal(r1.view.isStreaming, true);
  assert.equal(r1.tree.root?.typeName, "Stack");

  // 2) 流式补齐交互表单与动作按钮
  const full = [
    partial,
    'form = Card([sel, sw, btns], "发布确认")',
    'sel = Select("env", "目标环境", ["staging", "production"], $env)',
    'sw = Switch("dryRun", "仅预演", $dryRun)',
    'btns = ButtonRow([Button("执行发布", @ToAssistant("按配置执行发布", {env: $env, dryRun: $dryRun}), "primary"), Button("切换生产", @Set($env, "production"), "secondary"), Button("重置", @Reset($env, $dryRun), "ghost"), Button("文档", @OpenUrl("https://openui.com"), "ghost")])',
  ].join("\n");
  const r2 = runtime.render(full, false);
  runtime.commit();
  assert.equal(r2.view.isStreaming, false);
  assert.equal(r2.view.store.get("$env"), "staging");
  assert.equal(r2.view.store.get("$dryRun"), true);

  // 通过 resolveStateField 模拟用户输入修改 $env
  const card = (r2.tree.root?.props.children as Array<{ props: Record<string, unknown> }>)[1]!;
  const cardChildren = card.props.children as Array<{ props: Record<string, unknown> }>;
  const selectNode = cardChildren[0]!;
  const sf = resolveStateField("env", selectNode.props.value, r2.view.store, r2.view.evaluationContext, () => undefined, () => {});
  assert.equal(sf.isReactive, true);
  assert.equal(sf.value, "staging");
  sf.setValue("production");
  assert.equal(r2.view.store.get("$env"), "production");

  // 重新渲染以读取最新绑定值，触发 @ToAssistant、@Reset 与 @OpenUrl
  const r3 = runtime.render(full, false);
  runtime.commit();
  const card3 = (r3.tree.root?.props.children as Array<{ props: Record<string, unknown> }>)[1]!;
  const btnRow = (card3.props.children as Array<{ props: Record<string, unknown> }>)[2]!;
  const buttons = btnRow.props.buttons as Array<{ props: Record<string, unknown> }>;

  await r3.view.triggerAction("执行发布", undefined, buttons[0]!.props.action as never);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.type, "continue_conversation");
  assert.equal(actions[0]!.humanFriendlyMessage, "按配置执行发布");
  assert.deepEqual(actions[0]!.params.context, { env: "production", dryRun: true });

  // 触发 @Reset 还原 $env
  await r3.view.triggerAction("重置", undefined, buttons[2]!.props.action as never);
  assert.equal(r3.view.store.get("$env"), "staging");

  // 触发 @OpenUrl
  await r3.view.triggerAction("文档", undefined, buttons[3]!.props.action as never);
  assert.equal(actions.length, 2);
  assert.equal(actions[1]!.type, "open_url");
  assert.equal(actions[1]!.params.url, "https://openui.com");

  runtime.unmount();
});

test("OpenUI 前端辅助函数：语言识别、URL 安全校验、表单回传格式化与表格整理", () => {
  assert.equal(isOpenUILang("openui"), true);
  assert.equal(isOpenUILang("OPENUI-LANG"), true);
  assert.equal(isOpenUILang("json"), false);

  assert.equal(sanitizeOpenUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(sanitizeOpenUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/");
  assert.equal(sanitizeOpenUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeOpenUrl("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(sanitizeOpenUrl(""), null);

  assert.equal(
    formatOpenUIActionMessage({ humanFriendlyMessage: "查看详细日志", params: {} }),
    "查看详细日志",
  );
  const withCtx = formatOpenUIActionMessage({
    humanFriendlyMessage: "按配置执行发布",
    params: { context: { env: "production", dryRun: false } },
  });
  assert.match(withCtx, /^按配置执行发布\n\n```json\n/);
  assert.match(withCtx, /"env": "production"/);

  const withForm = formatOpenUIActionMessage(
    { humanFriendlyMessage: "提交配置", params: {} },
    { branch: "main", force: false },
  );
  assert.match(withForm, /"branch": "main"/);

  // 同时存在表单值与显式 context 对象时合并，显式 context 同名键优先
  const merged = formatOpenUIActionMessage(
    { humanFriendlyMessage: "发布", params: { context: { env: "prod", tag: "v1" } } },
    { env: "staging", note: "hotfix" },
  );
  assert.match(merged, /"env": "prod"/);
  assert.match(merged, /"note": "hotfix"/);
  assert.match(merged, /"tag": "v1"/);

  // pie / scatter 省略 x 的 null 占位时自动扶正 series
  const fixedPie = normalizeChartProps({
    type: "pie",
    title: "占比",
    x: [{ name: "占比", data: [{ name: "A", value: 60 }, { name: "B", value: 40 }] }],
  });
  assert.equal(fixedPie.x, undefined);
  assert.equal(Array.isArray(fixedPie.series), true);
  assert.equal(fixedPie.series.length, 1);

  assert.deepEqual(normalizeOptions(["a", { label: "标签B", value: "b" }]), [
    { label: "a", value: "a" },
    { label: "标签B", value: "b" },
  ]);

  const tbl = normalizeTableData(
    [{ key: "name", label: "名称" }, { key: "count", label: "次数", align: "right" }],
    [{ name: "API", count: 1200 }, ["Web", null]],
  );
  assert.equal(tbl.cols[1].align, "right");
  assert.deepEqual(tbl.rows[0], ["API", "1,200"]);
  assert.deepEqual(tbl.rows[1], ["Web", "—"]);
});

test("OpenUI IM 降级：看板/图表/表单转为结构化 Markdown，坏块与非 openui 块保持原样", () => {
  const md = [
    "这是今日概览：",
    "```openui",
    '$env = "staging"',
    "root = Stack([kpi, chart, tbl, form])",
    'kpi = Grid([Metric("PV", "1,280", "+14%", "success")], 1)',
    'chart = Chart("line", [{name: "PV", data: [100, 150]}], "近 2 天趋势", ["12-12", "12-13"], "次")',
    'tbl = Table(["模块", "状态"], [["Web", "正常"], ["IM", "正常"]], "服务状态")',
    'form = Card([Select("env", "环境", ["staging", "production"], $env), Button("发布", @ToAssistant("发布", {env: $env}), "primary")], "操作")',
    "```",
    "结束。",
  ].join("\n");

  const out = openuiToMarkdown(md);
  assert.match(out, /^这是今日概览：/);
  assert.match(out, /\*\*PV\*\*：1,280（\+14%）/);
  assert.match(out, /\*\*📊 近 2 天趋势\*\*/);
  assert.match(out, /\| 12-12 \| 100 \|/);
  assert.match(out, /\*\*服务状态\*\*/);
  assert.match(out, /\| Web \| 正常 \|/);
  assert.match(out, /默认：staging/);
  assert.match(out, /\[按钮：发布\]/);
  assert.match(out, /请在 Web 中打开操作/);
  assert.doesNotMatch(out, /```openui/);
  assert.match(out, /结束。$/);

  // 飞书卡片与微信纯文本都接入了 openuiToMarkdown
  const card = replyCard(md) as { body: { elements: Array<{ content: string }> } };
  assert.doesNotMatch(card.body.elements[0]!.content, /```openui/);
  assert.match(card.body.elements[0]!.content, /近 2 天趋势/);

  const wx = toWeixinText(md);
  assert.doesNotMatch(wx, /```openui/);
  assert.match(wx, /近 2 天趋势/);

  // 含竖线的表格单元格只转义一次，不产生双重反斜杠
  const pipeTable = openuiBlockToMarkdown('root = Table(["选项", "值"], [["A|B", "1|2"]])');
  assert.ok(pipeTable);
  assert.match(pipeTable, /\| A\\\|B \| 1\\\|2 \|/);
  assert.doesNotMatch(pipeTable, /\\\\\|/);

  // 饼图与散点图无需 x 占位参数即可直接解析并降级成表格
  const pieChart = openuiBlockToMarkdown('root = Chart("pie", [{name: "占比", data: [{name: "A", value: 60}, {name: "B", value: 40}]}], "占比")');
  assert.ok(pieChart);
  assert.match(pieChart, /\*\*📊 占比\*\*/);
  assert.match(pieChart, /\| A \| 60 \|/);

  const scatterChart = openuiBlockToMarkdown('root = Chart("scatter", [{name: "样本", data: [[1, 2], [3, 4]]}], "相关性")');
  assert.ok(scatterChart);
  assert.match(scatterChart, /\*\*📊 相关性\*\*/);
  assert.match(scatterChart, /\| 样本 \| 1 \| 2 \|/);

  // 损坏的 openui 块与其它语言代码块保持原样
  const broken = "```openui\n这不是合法的 openui\n```";
  assert.equal(openuiToMarkdown(broken), broken);
  assert.equal(openuiBlockToMarkdown("not valid"), undefined);
  const other = "```ts\nconst openui = 1;\n```";
  assert.equal(openuiToMarkdown(other), other);
});

test("OpenUI 图片与多图网格：前端辅助校验、路径授权提取与 IM 降级", () => {
  // 1) 前端路径与图集规格校验
  assert.equal(isLocalImagePath("/tmp/a.png"), true);
  assert.equal(isLocalImagePath("C:\\photos\\a.jpg"), true);
  assert.equal(isLocalImagePath("https://remote.example/a.png"), false);
  assert.equal(isLocalImagePath("//server/share/a.png"), false);
  assert.equal(isLocalImagePath("/tmp/bad\npath.png"), false);

  const strItem = normalizeImageItem("/tmp/a.png");
  assert.deepEqual(strItem, { src: "/tmp/a.png", preview: "/tmp/a.png", title: "", date: "", caption: "" });
  assert.equal(normalizeImageItem({ src: "https://remote.example/a.png" }), null);
  assert.equal(normalizeImageItem({ src: "/tmp/a.png", preview: "https://remote.example/b.png" }), null);

  const g1 = normalizeGalleryProps({ items: ["/tmp/1.png", "/tmp/2.png"], title: 3 });
  assert.equal("error" in g1, false);
  if (!("error" in g1)) {
    assert.equal(g1.columns, 3);
    assert.equal(g1.title, "");
    assert.equal(g1.total, 2);
  }
  assert.deepEqual(normalizeGalleryProps({ items: ["https://remote.example/a.png"] }), { error: "path" });
  assert.deepEqual(normalizeGalleryProps({ items: Array.from({ length: 201 }, () => "/tmp/a.png") }), { error: "limit" });

  // 2) openuiFileReferences 与 reply-files mentions 集成（含转义路径与嵌套组件）
  const src = "/tmp/相册/thumb.webp";
  const preview = "/tmp/相册/preview.jpg";
  const escapedReply = [
    "```openui",
    "root = Card([gallery, single], \"图片\")",
    `gallery = ImageGallery([{src: ${JSON.stringify(src).replace("相册", "\\u76f8\\u518c")}, preview: ${JSON.stringify(preview)}, name: "海边合影", date: "2026-10-31", caption: "香港"}], "家庭相片", 3, 30)`,
    'single = Image("/tmp/single.png", "单张附图", "/tmp/single-full.png")',
    "```",
  ].join("\n");

  const refs = openuiFileReferences(escapedReply);
  assert.deepEqual(refs.paths, [src, preview, "/tmp/single.png", "/tmp/single-full.png"]);
  assert.equal(mentions(escapedReply, src), true);
  assert.equal(mentions(escapedReply, preview), true);
  assert.equal(mentions(escapedReply, "/tmp/other.png"), false);

  // 波浪线围栏同样支持
  const tilde = '~~~openui\r\nroot = ImageGallery(["/tmp/a.webp"])\r\n~~~';
  assert.deepEqual(openuiFileReferences(tilde).paths, ["/tmp/a.webp"]);

  // 非法远程路径与超过 200 张不提取路径，且不能经普通正文回退被误放行
  const spacedReply = '```openui\nroot = Image("/tmp/合照 大图.jpg", "合照")\n```\n\n正文附带 /tmp/report.md';
  assert.equal(mentions(spacedReply, "/tmp/合照 大图.jpg"), true);
  assert.equal(mentions(spacedReply, "/tmp/合照"), false);
  assert.equal(mentions(spacedReply, "/tmp/report.md"), true);

  const mixedRemote = '```openui\nroot = ImageGallery(["/tmp/local.jpg", "https://remote.example/photo.jpg"])\n```';
  assert.deepEqual(openuiFileReferences(mixedRemote).paths, []);
  assert.equal(mentions(mixedRemote, "/tmp/local.jpg"), false);

  const invalidLimit = `\`\`\`openui\nroot = ImageGallery(${JSON.stringify(Array.from({ length: 201 }, () => "/tmp/a.jpg"))})\n\`\`\``;
  assert.deepEqual(openuiFileReferences(invalidLimit).paths, []);
  assert.equal(mentions(invalidLimit, "/tmp/a.jpg"), false);

  // 3) IM 降级：不泄露服务器绝对路径，超 12 张截断，支持空图集；非法图片返回安全提示不回吐源码
  const items = Array.from({ length: 15 }, (_, i) => ({
    src: `/srv/secret/t${i}.webp`,
    preview: `/srv/secret/p${i}.jpg`,
    title: `照片 ${i + 1}`,
    date: "2026-10-31",
    caption: "香港",
  }));
  const galleryMd = `找到这些图片：\n\n\`\`\`openui\nroot = ImageGallery(${JSON.stringify(items)}, "旅行记录", 3, 80)\n\`\`\``;
  const degraded = openuiToMarkdown(galleryMd);
  assert.match(degraded, /\*\*旅行记录\*\* · 共 80 张（已载入 15 张）/);
  assert.match(degraded, /12\. 照片 12 · 2026-10-31 · 香港/);
  assert.match(degraded, /还有 3 张/);
  assert.match(degraded, /请在 Web 中打开查看图片/);
  assert.doesNotMatch(degraded, /\/srv\/secret/);

  const singleDegraded = openuiToMarkdown('```openui\nroot = Image("/srv/secret/arch.png", "系统架构图")\n```');
  assert.equal(singleDegraded, "[图片] 系统架构图");
  assert.doesNotMatch(singleDegraded, /\/srv\/secret/);

  const emptyDegraded = openuiToMarkdown('```openui\nroot = ImageGallery([], "空图集")\n```');
  assert.match(emptyDegraded, /没有图片/);

  // 非法 preview、混合远程路径、超 200 张均返回安全摘要，绝不把服务器路径原样发给飞书/微信
  const invalidPreview = '```openui\nroot = Image("/srv/secret/a.png", "图", "https://remote.example/p.png")\n```';
  const invalidMixed = '```openui\nroot = ImageGallery(["/srv/secret/local.jpg", "https://remote.example/p.jpg"])\n```';
  const invalidOverLimit = `\`\`\`openui\nroot = ImageGallery(${JSON.stringify(Array.from({ length: 201 }, () => "/srv/secret/x.jpg"))})\n\`\`\``;
  for (const bad of [invalidPreview, invalidMixed, invalidOverLimit]) {
    const mdOut = openuiToMarkdown(bad);
    assert.doesNotMatch(mdOut, /\/srv\/secret/);
    assert.doesNotMatch(mdOut, /```openui/);
    const badCard = replyCard(bad) as { body: { elements: Array<{ content: string }> } };
    assert.doesNotMatch(badCard.body.elements[0]!.content, /\/srv\/secret/);
    assert.doesNotMatch(toWeixinText(bad), /\/srv\/secret/);
  }

  // 飞书卡片与微信纯文本同步降级
  const card = replyCard(galleryMd) as { body: { elements: Array<{ content: string }> } };
  assert.match(card.body.elements[0]!.content, /旅行记录/);
  assert.doesNotMatch(card.body.elements[0]!.content, /\/srv\/secret/);
  const wx = toWeixinText(galleryMd);
  assert.match(wx, /旅行记录/);
  assert.doesNotMatch(wx, /\/srv\/secret/);
});

test("系统提示词 RICH_REPLY_LINES：包含 OpenUI（含 ImageGallery / Image）与 Mermaid，移除旧 album 与 chart 引导", () => {
  const joined = RICH_REPLY_LINES.join("\n");
  assert.match(joined, /```openui/);
  assert.match(joined, /ImageGallery/);
  assert.match(joined, /Image\(/);
  assert.match(joined, /@ToAssistant/);
  assert.match(joined, /```mermaid/);
  assert.doesNotMatch(joined, /```album/);
  assert.doesNotMatch(joined, /```chart/);
});
