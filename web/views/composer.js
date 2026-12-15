import { openQuickAsk } from "./quick-ask.js";
import { formatQuote } from "../lib/quote.js";
import { appendQuestion, renderQuoteBar } from "./quote-bar.js";
import { closeSelectionActions } from "./selection-actions.js";
import { assertDraftBranchReady } from "./draft-git.js";
import { openModelPicker } from "./composer-models.js";
import { fill, h, icon, ICON, isTouch, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { NEW_DRAFT, conversationDraftKey } from "../lib/drafts.js";
import { desktop, S, setContentHash, ui } from "../state.js";
import { WS } from "../lib/ws.js";
import { agentLabel, renderSidebar } from "./sidebar.js";
import { draftPick, renderContext, renderTopbar, sentKeys, updateCtxVisibility } from "./topbar.js";
import { addItem, openConversation, renderEmpty, scrollToBottom } from "./messages.js";
import { renderUploadChipNodes } from "./chat-primitives.js";
import { renderScheduled } from "./schedule.js";
import { renderTodos } from "./todos.js";
import { cancelVoice, SpeechRec, toggleVoice } from "./voice.js";
import { callButton, canCall } from "./voice-call.js";
import { closeSlashMenu, commandUsage, oneLine, slashKeydown, updateSlashMenu } from "./slash.js";
import { closeMemoMention, memoMentionKeydown, updateMemoMention } from "./memo-chat-bridge.js";
import { doAction, openSessions } from "./conv-actions.js";
import { drafts, inputDraftState, replaceDraftUpload, restoreDraftInput, uploadDraftFiles } from "./drafts.js";

// ---------- 输入框 ----------

/**
 * 手机上「/」「@」菜单刚弹出来时收起键盘：不然键盘加菜单把屏幕占满了。
 * 菜单留着，点一条就选；想接着打字筛选就点一下输入框，点别处菜单关掉
 */
let keepMenus = false;
let composerTarget = null;
const sendingDrafts = new Set();
let composerQuote = null;

function showQuote(quote) {
  composerQuote = quote ?? null;
  renderQuoteBar(ui.quoteBar, composerQuote, () => quoteInComposer(null));
  updateSendBtn();
}

export function quoteInComposer(quote, question) {
  if (!composerTarget || S.sending) return false;
  showQuote(quote);
  appendQuestion(ui.input, question);
  saveComposerDraft();
  return true;
}

export function saveComposerDraft() {
  if (!composerTarget || !ui.input) return;
  drafts.setUploads(composerTarget, S.uploads);
  drafts.save(composerTarget, { ...inputDraftState(ui.input), quote: composerQuote });
}

export function switchComposerDraft(target) {
  if (composerTarget === target) return;
  closeSelectionActions();
  saveComposerDraft();
  drafts.flush();
  cancelVoice();
  keepMenus = false;
  closeSlashMenu();
  closeMemoMention();
  composerTarget = target;
  if (ui.deliveryMode) ui.deliveryMode.value = "queue";
  S.sending = sendingDrafts.has(target);
  const draft = drafts.get(target);
  showQuote(draft.quote);
  restoreDraftInput(ui.input, draft);
  S.uploads = draft.uploads;
  autosize();
  renderChips();
}

document.addEventListener("aim:leave-view", () => switchComposerDraft(null));

export function discardConversationDraft(key) {
  const target = conversationDraftKey(key);
  drafts.clear(target);
  if (composerTarget === target) {
    cancelVoice();
    closeSlashMenu();
    closeMemoMention();
    showQuote(null);
    restoreDraftInput(ui.input, {});
    autosize();
    refreshComposerUploads(target);
  }
  drafts.flush();
}

export function replaceComposerUploads(uploads) {
  drafts.setUploads(composerTarget, uploads);
  refreshComposerUploads(composerTarget);
}

function refreshComposerUploads(target) {
  if (composerTarget !== target) return;
  S.uploads = drafts.getUploads(target);
  renderChips();
}

export function clearScheduledDraftText(key, text) {
  const target = conversationDraftKey(key);
  if (composerTarget === target) saveComposerDraft();
  if (drafts.get(target).text !== text) return;
  drafts.save(target, { text: "", quote: drafts.get(target).quote });
  drafts.flush();
  if (composerTarget === target) {
    ui.input.value = "";
    ui.input.dispatchEvent(new Event("input"));
  }
}

export function hideKeyboardForMenu() {
  if (!isTouch || document.activeElement !== ui.input) return;
  keepMenus = true;
  ui.input.blur();
}
document.addEventListener("pointerdown", (e) => {
  if (!keepMenus || [ui.input, ui.slashMenu].some((el) => el?.contains(e.target))) return;
  keepMenus = false;
  closeSlashMenu();
});

export function renderComposer() {
  cancelVoice();
  ui.input = h("textarea", {
    rows: 1,
    placeholder: "随心输入",
    oninput: () => {
      // 识别过程中用户自己动了输入框，以用户为准，停掉识别
      cancelVoice();
      autosize();
      saveComposerDraft();
      void updateSlashMenu();
      void updateMemoMention();
    },
    onselect: saveComposerDraft,
    onselectionchange: saveComposerDraft,
    onfocus: () => (keepMenus = false),
    onblur: () =>
      setTimeout(() => {
        // 为了让出地方收起的键盘（见 hideKeyboardForMenu）：菜单留着；点回输入框也不关
        if (keepMenus || document.activeElement === ui.input) return;
        closeSlashMenu();
        closeMemoMention();
      }, 150),
    onkeydown: (e) => {
      if (slashKeydown(e) || memoMentionKeydown(e)) {
        e.preventDefault();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isTouch) {
        e.preventDefault();
        void sendMessage();
      }
    },
    onpaste: (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length) {
        e.preventDefault();
        void addFiles(files);
      }
    },
  });
  ui.fileInput = h("input", {
    type: "file",
    multiple: true,
    style: { display: "none" },
    onchange: (e) => {
      void addFiles([...e.target.files]);
      e.target.value = "";
    },
  });
  ui.sendBtn = h("button", { class: "send-btn", title: "发送", onclick: () => (S.busy && !hasDraft() ? stopTurn() : sendMessage()) });
  // 桌面端（Electron）里不放语音输入
  ui.micBtn = SpeechRec && !desktop
    ? h("button", { class: "icon-btn mic-btn", title: "语音输入", onclick: toggleVoice }, icon("mic"))
    : null;
  ui.deliveryMode = h("select", { class: "delivery-mode", "aria-label": "发送方式",
    title: "下一轮按顺序处理。独立问答不读取当前会话，也不调用工具。",
    onchange: () => { ui.deliveryMode.steerId = S.turnAi?.steerId; ui.input.focus(); } },
    h("option", { value: "queue" }, "下一轮发送"),
    h("option", { value: "steer" }, "补充当前任务"),
    h("option", { value: "ask" }, "独立问答"));
  ui.ctxBar = h("div", { class: "ctx-bar" });
  ui.modelSlot = h("span", { class: "model-slot" });
  ui.permSlot = h("span", { class: "perm-slot" });
  ui.ctxRing = h("span", { class: "ctx-ring-slot" });
  ui.quoteBar = h("div", { class: "ch-reply-bar", hidden: true });
  ui.chips = h("div", { class: "chips" });
  ui.schedBar = h("div", { class: "sched-bar", hidden: true });
  ui.todoBar = h("div", { class: "todo-bar", hidden: true });
  ui.slashMenu = h("div", { class: "slash-menu", hidden: true });
  ui.composer = h(
    "div",
    { class: "composer" },
    ui.slashMenu,
    ui.quoteBar,
    ui.deliveryMode,
    ui.chips,
    ui.input,
    h(
      "div",
      { class: "composer-row" },
      h("button", { class: "icon-btn add-btn", title: "上传文件", onclick: () => ui.fileInput.click() }, icon("plus")),
      ui.fileInput,
      ui.permSlot,
      h("span", { class: "spacer" }),
      ui.ctxRing,
      ui.modelSlot,
      ui.micBtn,
      callButton(),
      ui.sendBtn,
    ),
  );
  fill(ui.composerWrap,
    ui.toBottom,
    h("div", { class: "composer-box" }, ui.todoBar, ui.schedBar, ui.ctxBar, ui.composer),
  );
  ui.input.addEventListener("input", updateSendBtn);
  updateSendBtn();
  renderContext();
  renderScheduled();
  renderTodos();
}

/**
 * 文件拖到聊天区域（el，整个 main）任何地方都能上传，输入框框线高亮提示。
 * 只认拖进来的文件（页面里拖文字之类不管）；定时任务、远程控制页、底部终端上不接
 */
export function bindFileDrop(el) {
  const accepts = (e) =>
    e.dataTransfer?.types.includes("Files") && !S.view && ui.composer?.isConnected && !ui.termDock?.contains(e.target);
  const clear = () => ui.composer?.classList.remove("drag");
  el.addEventListener("dragover", (e) => {
    if (!accepts(e)) return clear();
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    ui.composer.classList.add("drag");
  });
  el.addEventListener("dragleave", (e) => {
    if (!el.contains(e.relatedTarget)) clear();
  });
  el.addEventListener("drop", (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    clear();
    void addFiles([...e.dataTransfer.files]);
  });
}

export function autosize() {
  ui.input.style.height = "auto";
  ui.input.style.height = `${Math.min(ui.input.scrollHeight, innerHeight * 0.4)}px`;
}

function hasDraft() {
  return !!ui.input?.value.trim() || S.uploads.length > 0;
}

export function updateSendBtn() {
  if (!ui.sendBtn) return;
  ui.input.readOnly = !!S.sending;
  ui.input.classList.toggle("sending", !!S.sending);
  // 最右侧共用一个位置：空闲且没有草稿时通话，有文字/附件时发送；回复中仍保留停止。
  const draft = hasDraft();
  if (ui.deliveryMode) {
    const mode = ui.deliveryMode;
    mode.hidden = !draft || (!S.busy && mode.value === "queue");
    mode.disabled = !!S.sending;
    const steering = !!S.turnAi?.steerId && !S.turnAi.done && S.convs.get(S.current)?.botRole !== "shared";
    mode.options[1].disabled = !steering || S.uploads.length > 0;
    mode.options[2].disabled = S.uploads.length > 0;
    mode.options[0].textContent = S.busy ? "下一轮发送" : "普通发送";
  }
  const editing = S.editingMessage === S.current && !!S.current;
  const showCall = canCall() && !composerQuote && !draft && !S.busy && !S.sending && !editing;
  if (ui.callBtn) ui.callBtn.hidden = !showCall;
  ui.sendBtn.hidden = showCall;
  if (editing) {
    ui.sendBtn.disabled = true;
    ui.sendBtn.title = "正在恢复消息…";
    return;
  }
  // 已经点了发送、还在等服务器确认：转圈，不能再点，避免以为没点上又点一次
  if (S.sending) {
    ui.sendBtn.innerHTML = '<span class="send-spinner"></span>';
    ui.sendBtn.title = "发送中…";
    ui.sendBtn.disabled = true;
    return;
  }
  const stop = S.busy && !draft;
  ui.sendBtn.innerHTML = stop ? ICON.stop : ICON.send;
  ui.sendBtn.title = stop ? "停止" : composerQuote && !draft ? "输入正文或添加附件后发送" : "发送";
  ui.sendBtn.disabled = !stop && !draft;
}

export function setBusy(busy) {
  S.busy = !!busy;
  updateSendBtn();
  renderTodos();
}

export function renderChips() {
  if (!ui.chips) return;
  if (composerTarget) drafts.setUploads(composerTarget, S.uploads);
  const remove = (u) => {
    replaceDraftUpload(composerTarget, u);
    refreshComposerUploads(composerTarget);
  };
  fill(ui.chips, ...renderUploadChipNodes(S.uploads, { onRemove: remove }));
  updateSendBtn();
}

let creatingConversation;

export async function ensureConversation() {
  if (!composerTarget) throw new Error("请先打开对话");
  if (S.current) return S.current;
  if (!creatingConversation) {
    creatingConversation = createConversation().finally(() => { creatingConversation = null; });
  }
  return creatingConversation;
}

async function createConversation() {
  assertDraftBranchReady();
  if (!S.draftAgent) throw new Error("没有可用的 agent");
  saveComposerDraft();
  const cwd = S.draftCwd;
  const expert = S.draftExpert ?? S.draftAgent;
  // 权限只对这一条新对话有效，不留给下一条（不放进按专家记住的 draftPick）
  const pick = { ...draftPick(), fastModel: S.draftFastModel, permission: S.draftPermission, plan: S.draftPlan ? "on" : null };
  const worktree = S.draftWorktree
    ? S.draftWorktreeBranch.trim() || S.draftWorktreeBase.trim()
      ? {
          ...(S.draftWorktreeBranch.trim() ? { branch: S.draftWorktreeBranch.trim() } : {}),
          ...(S.draftWorktreeBase.trim() ? { baseBranch: S.draftWorktreeBase.trim() } : {}),
        }
      : true
    : undefined;
  let info;
  try {
    info = await api("/api/conversations", {
      method: "POST",
      body: { expert, cwd: cwd ?? undefined, ...(worktree ? { worktree } : {}) },
    });
  } catch (err) {
    // 选的目录没了（被删、或工作区改了）：恢复自动目录，让用户重新确认
    if (err.status === 400 && composerTarget === NEW_DRAFT && cwd && S.draftCwd === cwd && !worktree) {
      S.draftCwd = null;
      renderEmpty();
    }
    throw err;
  }
  const FAILED = { model: "切换模型", effort: "切换思考程度", fastModel: "开启快速模式", permission: "设置权限", plan: "打开计划模式" };
  for (const [action, value] of [["model", pick.model], ["effort", pick.effort], ["fastModel", pick.fastModel], ["permission", pick.permission], ["plan", pick.plan]]) {
    if (!value) continue;
    try {
      const res = await api(`/api/conversations/${encodeURIComponent(info.key)}/action`, { method: "POST", body: { action, value } });
      info = res.info;
    } catch (err) {
      toast(`${FAILED[action]}失败：${err.message}`);
    }
  }
  S.convs.set(info.key, info);
  const target = conversationDraftKey(info.key);
  const stillNew = composerTarget === NEW_DRAFT;
  if (stillNew) saveComposerDraft();
  drafts.move(NEW_DRAFT, target);
  drafts.flush();
  if (sendingDrafts.delete(NEW_DRAFT)) sendingDrafts.add(target);
  if (S.draftPermission === pick.permission) S.draftPermission = null;
  if (pick.plan) S.draftPlan = false;
  if (S.draftFastModel === pick.fastModel) S.draftFastModel = null;
  if (stillNew) {
    S.draftWorktree = false;
    S.draftWorktreeBranch = "";
    S.draftWorktreeBase = "";
    S.current = info.key;
    composerTarget = target;
    S.sending = sendingDrafts.has(target);
    refreshComposerUploads(target);
    S.allowedAgents = S.agents.filter((a) => a.enabled).map((a) => a.id);
    S.seq.set(info.key, 0);
    setContentHash(`#${encodeURIComponent(info.key)}`);
    WS.presence();
    fill(ui.msgInner);
    WS.subscribe(info.key, 0);
    renderTopbar();
  }
  renderSidebar();
  return info.key;
}

/** 资料库里的文件放进输入框：服务端放进这条对话的上传目录，领到和上传一样的编号 */
export async function attachLibraryFiles(ids) {
  if (!ids.length) return;
  let key;
  try {
    key = await ensureConversation();
  } catch (err) {
    toast(err.message);
    return;
  }
  const target = conversationDraftKey(key);
  const pending = { name: ids.length === 1 ? "资料库文件" : `资料库文件（${ids.length}）`, kind: "file", uploading: true };
  drafts.setUploads(target, [...drafts.getUploads(target), pending]);
  refreshComposerUploads(target);
  try {
    const res = await api(`/api/conversations/${encodeURIComponent(key)}/attach`, { method: "POST", body: { ids } });
    replaceDraftUpload(target, pending, res.uploads.map((u) => ({ ...u, serverName: u.name })));
  } catch (err) {
    replaceDraftUpload(target, pending);
    toast(`添加失败：${err.message}`);
  }
  refreshComposerUploads(target);
}

async function addFiles(files) {
  if (!files.length) return;
  let key;
  try {
    key = await ensureConversation();
  } catch (err) {
    toast(err.message);
    return;
  }
  await uploadDraftFiles(conversationDraftKey(key), files, (file, name) =>
    api(`/api/conversations/${encodeURIComponent(key)}/upload?name=${encodeURIComponent(name)}`, {
      method: "POST",
      body: file,
      headers: { "Content-Type": file.type || "application/octet-stream" },
    }), refreshComposerUploads);
}

export async function sendMessage() {
  const originalTarget = composerTarget;
  if (!originalTarget || S.sending) return;
  cancelVoice();
  const body = ui.input.value;
  const text = formatQuote(body, composerQuote);
  const mode = ui.deliveryMode?.value || "queue";
  const steerId = ui.deliveryMode?.steerId;
  const uploads = S.uploads;
  if (!body.trim() && uploads.length === 0) return;
  if (uploads.some((u) => u.uploading)) {
    toast("附件还在上传，稍等");
    return;
  }
  if (mode !== "queue" && uploads.length) return toast("请移除附件，或选择下一轮发送");
  if (mode === "steer" && (!steerId || S.turnAi?.done || S.turnAi?.steerId !== steerId)) {
    return toast("原任务已结束，请重新选择发送方式");
  }
  if (mode === "ask") {
    if (text.length > 4000) return toast("独立问答最多支持 4000 字");
    const key = S.current;
    openQuickAsk({ initialQuestion: text, selectedText: "独立问答", surroundingText: "", convKey: key, last: ui.input.getBoundingClientRect() },
      question => S.current === key && quoteInComposer(null, question), () => {});
    ui.input.value = "";
    ui.deliveryMode.value = "queue";
    showQuote(null);
    autosize();
    saveComposerDraft();
    return;
  }
  closeSlashMenu();
  closeMemoMention();
  saveComposerDraft();
  let key;
  let target = originalTarget;
  let res;
  sendingDrafts.add(target);
  S.sending = true;
  updateSendBtn();
  try {
    key = await ensureConversation();
    target = conversationDraftKey(key);
    // 普通消息回显后定位到顶部，排队消息等开始回复时再定位（见 applyEvent）。
    if (composerTarget === target) S.pinNext = true;
    if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
    // 命令（比如 /status 要现读额度）可能比普通发送慢，多给点时间
    res = await WS.request({ t: "send", key, text, uploads: uploads.map((u) => u.id),
      ...(mode === "steer" ? { mode, steerId } : {}) }, 45000);
    if (composerTarget === target && ui.deliveryMode) ui.deliveryMode.value = "queue";
    if (mode === "steer") toast("已发送补充指令");
  } catch (err) {
    if (composerTarget === target) S.pinNext = false;
    toast(err.message);
    return;
  } finally {
    sendingDrafts.delete(target);
    S.sending = sendingDrafts.has(composerTarget);
    updateSendBtn();
  }
  if (composerTarget === target) saveComposerDraft();
  const draft = drafts.get(target);
  const remaining = draft.uploads.filter((upload) => !uploads.includes(upload));
  const sentText = formatQuote(draft.text ?? "", draft.quote) === text;
  if (sentText && !remaining.length) drafts.clear(target);
  else {
    if (sentText) drafts.save(target, { text: "" });
    drafts.setUploads(target, remaining);
  }
  drafts.flush();
  if (!res?.reply) {
    sentKeys.add(key);
    updateCtxVisibility();
  }
  if (composerTarget !== target) {
    if (res?.info) S.convs.set(res.info.key, res.info);
    return;
  }
  if (sentText) {
    showQuote(null);
    ui.input.value = "";
    autosize();
  }
  refreshComposerUploads(target);
  if (res?.reply) {
    // 命令不进会话记录，没有回显：直接贴到底看结果
    S.pinNext = false;
    await showCommandReply(key, text.trim(), res.reply, res.info);
    if (composerTarget === target) scrollToBottom();
  } else if (!ui.pinEl) ui.follow = true;
}

/** 供 OpenUI 交互按钮 / 表单回传使用：直接往当前会话发消息，不改动输入框草稿与引用 */
export async function sendTextMessage(text) {
  const body = String(text ?? "").trim();
  if (!body) return;
  if (!composerTarget) throw new Error("请先打开对话");
  if (S.sending) throw new Error("上一条消息正在发送中，请稍候");
  const originalTarget = composerTarget;
  let key;
  let target = originalTarget;
  sendingDrafts.add(target);
  S.sending = true;
  updateSendBtn();
  try {
    key = await ensureConversation();
    target = conversationDraftKey(key);
    if (composerTarget === target) S.pinNext = true;
    // OpenUI 交互回传强制跳过斜杠命令解析，防止生成的按钮文本意外触发系统命令
    const res = await WS.request({ t: "send", key, text: body, uploads: [], skipCommand: true }, 45000);
    if (!res?.reply) {
      sentKeys.add(key);
      updateCtxVisibility();
    }
    if (composerTarget === target && res?.reply) {
      S.pinNext = false;
      await showCommandReply(key, body, res.reply, res.info);
      if (composerTarget === target) scrollToBottom();
    } else if (composerTarget === target && !ui.pinEl) {
      ui.follow = true;
    }
  } catch (err) {
    if (composerTarget === target) S.pinNext = false;
    throw err;
  } finally {
    sendingDrafts.delete(target);
    S.sending = sendingDrafts.has(composerTarget);
    updateSendBtn();
  }
}

/** 会改变当前会话（换会话、换目录、换 agent）的命令，执行完要重拉一遍 */
const RELOADING_COMMANDS = new Set(["new", "fork", "resume", "agent", "claude", "codex", "workbuddy", "pi", "dsh", "omp", "agy", "trae", "cd"]);

/** agent-loft 命令的结果：只显示给发命令的这个页面，不进会话记录 */
async function showCommandReply(key, text, reply, info) {
  if (info) S.convs.set(info.key, info);
  renderTopbar();
  const head = text.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
  if (RELOADING_COMMANDS.has(head)) {
    await openConversation(key);
    if (S.view || S.current !== key) return;
  }
  const note = (md) => addItem({ type: "notice", text: md });
  switch (reply.type) {
    case "text":
      note(`\`${text}\`\n\n${reply.text}`);
      return;
    case "sessions":
      await openSessions(reply.allDirs);
      return;
    case "models":
      await openModelPicker(head === "effort" ? "effort" : "model", reply);
      return;
    case "agents":
      note(
        `当前 agent：**${agentLabel(reply.current)}**\n\n可切换：${reply.agents.map((a) => `\`/${a.id}\` ${a.label}`).join("　")}`,
      );
      return;
    case "commands":
      note(reply.commands.map((c) => `\`${commandUsage(c)}\` ${oneLine(c.description)}`).join("\n\n") || "没有可用命令");
      return;
  }
}

async function stopTurn() {
  await doAction("stop");
}
