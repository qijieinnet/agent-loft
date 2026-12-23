import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error 前端模块没有类型声明
import { NEW_DRAFT, channelDraftKey, conversationDraftKey, createDraftStore } from "../web/lib/drafts.js";

function fakeStorage() {
  const entries = new Map<string, string>();
  const writes: string[] = [];
  return {
    writes,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem(key: string, value: string) {
      writes.push(key);
      entries.set(key, value);
    },
    removeItem: (key: string) => entries.delete(key),
  };
}

test("聊天草稿按目标和用户隔离，防抖落盘并支持立即 flush", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const storage = fakeStorage();
  const conv = conversationDraftKey("same");
  const channel = channelDraftKey("same");
  const drafts = createDraftStore({ userId: "u1", storage, now: () => 1000 });
  drafts.save(conv, { text: "旧稿" });
  t.mock.timers.tick(200);
  drafts.save(conv, { text: "会话草稿", selectionStart: 1, selectionEnd: 3 });
  drafts.save(channel, {
    text: "",
    replyTo: { id: "ref", authorName: "Bot", text: "  引用\n正文  ", secret: "ignored" },
    selectedBots: ["b1", "b1", "b2"],
  });
  t.mock.timers.tick(200);
  assert.deepEqual(storage.writes, []);
  t.mock.timers.tick(100);
  assert.deepEqual(storage.writes, ["aim.drafts.u1"]);
  const reload = createDraftStore({ userId: "u1", storage, now: () => 1000 });
  assert.deepEqual(reload.get(conv), { text: "会话草稿", selectionStart: 1, selectionEnd: 3, updatedAt: 1000, uploads: [] });
  assert.deepEqual(reload.get(channel), {
    text: "", selectionStart: 0, selectionEnd: 0, updatedAt: 1000,
    replyTo: { id: "ref", authorName: "Bot", text: "引用 正文" }, selectedBots: ["b1", "b2"], uploads: [],
  });
  assert.equal(createDraftStore({ userId: "u2", storage }).hasDraft(conv), false);
  drafts.save(NEW_DRAFT, { text: "新聊天" });
  drafts.flush();
  t.mock.timers.tick(300);
  assert.equal(storage.writes.length, 2);
  assert.equal(JSON.parse(storage.getItem("aim.drafts.u1")!).new.text, "新聊天");
});

test("聊天草稿淘汰七天前及超出上限的文字记录", () => {
  const storage = fakeStorage();
  const week = 7 * 24 * 60 * 60 * 1000;
  let time = week + 1000;
  const options = { userId: "u", storage, now: () => time };
  const key = "aim.drafts.u";
  storage.setItem(key, JSON.stringify({ "conv:expired": { text: "过期", updatedAt: 999 } }));
  const drafts = createDraftStore(options);
  assert.equal(drafts.hasDraft("conv:expired"), false);
  for (let i = 0; i < 52; i++) {
    drafts.save(conversationDraftKey(String(i)), { text: String(i) });
  }
  assert.equal(drafts.hasDraft("conv:1"), false);
  assert.equal(drafts.hasDraft("conv:2"), true);
  drafts.flush();
  const saved = JSON.parse(storage.getItem(key)!);
  assert.equal(Object.keys(saved).length, 50);
  assert.equal(saved["conv:expired"], undefined);
  assert.equal(saved["conv:51"].text, "51");
  time += week + 1;
  assert.equal(drafts.hasDraft("conv:51"), false);
  drafts.flush();
  assert.equal(storage.getItem(key), null);
});

test("聊天草稿空内容自动清理，侧栏只接收有无草稿的变化", () => {
  const changes: string[] = [];
  const storage = fakeStorage();
  const drafts = createDraftStore({ userId: "u", storage, onPresenceChange: (key: string) => changes.push(key) });
  const chat = conversationDraftKey("chat");
  const channel = channelDraftKey("channel");
  drafts.save(chat, { text: "编辑" });
  drafts.save(chat, { text: "继续编辑" });
  drafts.save(chat, { text: "继续编辑", selectionStart: 1, selectionEnd: 3 });
  drafts.setUploads(chat, [{ id: "upload" }]);
  drafts.save(chat, { text: "" });
  assert.equal(drafts.hasDraft(chat), true);
  drafts.setUploads(chat, []);
  drafts.save(channel, { text: "", selectedBots: ["b1"] });
  assert.equal(drafts.hasDraft(channel), true);
  drafts.save(channel, { text: "", selectedBots: [], replyTo: null });
  drafts.flush();
  assert.deepEqual(changes, [chat, chat, channel, channel]);
  assert.equal(drafts.hasDraft(chat), false);
  assert.equal(drafts.hasDraft(channel), false);
  assert.equal(storage.getItem("aim.drafts.u"), null);
});

test("新聊天草稿迁移时保留附件，附件移除和清空只释放 blob URL", () => {
  const revoked: string[] = [];
  const storage = fakeStorage();
  const options = { userId: "u", storage, revoke: (url: string) => revoked.push(url) };
  const drafts = createDraftStore(options);
  const target = conversationDraftKey("target");
  const channel = channelDraftKey("target");
  const pending = { name: "图", uploading: true, url: "blob:new" };
  const file = { name: "文档", url: "/api/files/from-library" };
  drafts.save(NEW_DRAFT, { text: "问题", selectionStart: 1, selectionEnd: 2 });
  drafts.setUploads(NEW_DRAFT, [pending, file]);
  drafts.setUploads(channel, [{ url: "blob:channel" }]);
  drafts.move(NEW_DRAFT, target);
  drafts.flush();
  assert.equal(drafts.hasDraft(NEW_DRAFT), false);
  assert.equal(drafts.get(target).selectionEnd, 2);
  assert.equal(drafts.getUploads(target)[0], pending);
  assert.equal(drafts.draftPreview(channel), "[附件]");
  assert.deepEqual(revoked, []);
  const reload = createDraftStore(options);
  assert.equal(reload.hasDraft(NEW_DRAFT), false);
  assert.equal(reload.get(target).text, "问题");
  assert.deepEqual(reload.getUploads(target), []);
  assert.equal(reload.hasDraft(channel), false);
  drafts.setUploads(target, [{ ...pending, uploading: false }, file]);
  assert.deepEqual(revoked, []);
  drafts.clear(target);
  assert.deepEqual(revoked, ["blob:new"]);
  drafts.releaseUploads();
  drafts.flush();
  assert.deepEqual(revoked, ["blob:new", "blob:channel"]);
});

test("聊天草稿预览显示首行并按 Unicode 字符截断", () => {
  const drafts = createDraftStore();
  const target = conversationDraftKey("target");
  drafts.save(target, { text: "\n\n    开头   \n后续内容" });
  assert.equal(drafts.draftPreview(target), "开头");
  drafts.save(target, { text: "🙂".repeat(70) + "\n末尾" });
  assert.equal(drafts.draftPreview(target), "🙂".repeat(60) + "…");
});

test("聊天草稿储存异常时仍可使用内存，其他标签页的独立草稿不会被覆盖", () => {
  const storage = fakeStorage();
  const options = { userId: "u", storage };
  const a = createDraftStore(options);
  const b = createDraftStore(options);
  a.save("conv:a", { text: "A" });
  b.save("conv:b", { text: "B" });
  a.flush();
  b.flush();
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem("aim.drafts.u")!)), ["conv:a", "conv:b"]);
  a.clear("conv:a");
  a.flush();
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem("aim.drafts.u")!)), ["conv:b"]);

  const blocked = createDraftStore({
    userId: "u",
    storage: {
      getItem() { throw new Error("storage unavailable"); },
      setItem() { throw new Error("quota exceeded"); },
    },
  });
  blocked.save("conv:a", { text: "保留在内存" });
  assert.doesNotThrow(() => blocked.flush());
  assert.equal(blocked.draftPreview("conv:a"), "保留在内存");
});

test("引用协议保留嵌套符号、空行和缩进，不拆普通文本和 Markdown", async () => {
  // @ts-expect-error 前端模块没有类型声明
  const { formatQuote, parseQuote } = await import("../web/lib/quote.js");
  const quote = { text: "  第一行\n\n> 引用\n    return 42;", authorName: "小明" };
  const text = "这是什么意思？\n\n> 补充";
  const encoded = formatQuote(text, quote);
  assert.match(encoded, /^> 【引用】 小明\n>   第一行/);
  assert.deepEqual(parseQuote(encoded.replaceAll("\n", "\r\n")), { quote, text });
  assert.deepEqual(parseQuote(formatQuote("", { text: "只有附件" }).trim()), { text: "", quote: { text: "只有附件" } });
  for (const plain of [text, "> 普通引用\n> 内容\n\n问题", "> 【引用】\n没有前缀\n\n问题", "普通\n多行"]) {
    assert.equal(formatQuote(plain), plain);
    assert.deepEqual(parseQuote(plain), { text: plain });
  }
});

test("无正文的引用随新对话迁移，替换选段、群组局部引用和取消会落盘", () => {
  const options = { storage: fakeStorage(), userId: "q" };
  const drafts = createDraftStore(options);
  const conv = conversationDraftKey("q");
  const channel = channelDraftKey("q");
  const quote = { text: "引用\n缩进", authorName: "Bot" };
  drafts.save(NEW_DRAFT, { quote });
  drafts.flush();
  assert.deepEqual(createDraftStore(options).get(NEW_DRAFT).quote, quote);
  drafts.move(NEW_DRAFT, conv);
  drafts.save(conv, { quote: { ...quote, text: "新选段" } });
  const replyTo = { id: "ref", authorName: "Bot", text: "完整消息", quoteText: "完整" };
  drafts.save(channel, { replyTo });
  drafts.save(channel, { replyTo: { ...replyTo, quoteText: "消息" } });
  drafts.flush();
  const restored = createDraftStore(options);
  assert.equal(restored.hasDraft(NEW_DRAFT), false);
  assert.equal(restored.get(conv).quote.text, "新选段");
  assert.equal(restored.get(channel).replyTo.quoteText, "消息");
  restored.save(conv, { quote: null });
  restored.flush();
  assert.equal(createDraftStore(options).hasDraft(conv), false);
});

test("群组各话题草稿相互隔离，clearChannel 仅清理本群主频道与所有话题草稿", () => {
  const storage = fakeStorage();
  const drafts = createDraftStore({ userId: "u1", storage });
  const mainKey = channelDraftKey("ch_a");
  const topic1 = channelDraftKey("ch_a", "topic_1");
  const topic2 = channelDraftKey("ch_a", "ask_2");
  const other = channelDraftKey("ch_b", "topic_1");
  drafts.save(mainKey, { text: "主频道稿" });
  drafts.save(topic1, { text: "话题1稿" });
  drafts.save(topic2, { text: "问答2稿" });
  drafts.save(other, { text: "别的群草稿" });
  drafts.flush();
  assert.equal(drafts.get(mainKey).text, "主频道稿");
  assert.equal(drafts.get(topic1).text, "话题1稿");
  assert.equal(drafts.get(topic2).text, "问答2稿");

  drafts.clearChannel("ch_a");
  drafts.flush();
  assert.equal(drafts.hasDraft(mainKey), false);
  assert.equal(drafts.hasDraft(topic1), false);
  assert.equal(drafts.hasDraft(topic2), false);
  assert.equal(drafts.get(other).text, "别的群草稿");
});
