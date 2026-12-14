import { h, fill, icon, toast } from "../lib/dom.js";
import { closeMenu, placePopover, showPopover } from "../lib/overlay.js";
import { createUnifiedDiff } from "../lib/text-diff.js";
import { memoModal as modal } from "./memo-modal.js";
import { renderDiff } from "./diff-view.js";
import { renderMemoSyncPanel } from "./memo-sync-ui.js";
import { ui } from "../state.js";
import { api } from "../lib/api.js";
import { memoAccessSelect } from "../lib/memo-access.js";
import { vaultFiles } from "./memo-find.js";

export function actionMenu(anchor, label, align, items) {
  if (ui.menu?.anchor === anchor) { closeMenu(); return; }
  const menu = showPopover(anchor, { place: "below", align });
  menu.classList.add("memo-settings");
  menu.setAttribute("role", "group");
  menu.setAttribute("aria-label", label);
  anchor.setAttribute("aria-expanded", "true");
  let prevWasSep = true;
  for (const item of items) {
    if (item === "separator") {
      if (!prevWasSep) { menu.append(h("div", { class: "sep" })); prevWasSep = true; }
      continue;
    }
    if (!item || !item.action) continue;
    prevWasSep = false;
    menu.append(h("button", {
      type: "button", class: item.danger ? "danger" : "",
      "aria-current": item.current ? "true" : null,
      onclick: () => { closeMenu(); anchor.focus({ preventScroll: true }); item.action(); },
    }, icon(item.symbol), h("span", { class: "grow" }, item.label), item.current ? icon("check") : null));
  }
  if (menu.lastElementChild?.classList.contains("sep")) menu.lastElementChild.remove();
  menu.onkeydown = e => {
    const buttons = [...menu.querySelectorAll("button")];
    const index = buttons.indexOf(e.target);
    if (e.key === "Tab") { closeMenu(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(index + (e.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    }
  };
  menu.addEventListener("focusout", e => {
    if (e.relatedTarget && !menu.contains(e.relatedTarget) && e.relatedTarget !== anchor) closeMenu();
  });
  document.addEventListener("aim:leave-view", closeMenu);
  menu.onMenuClose = () => {
    document.removeEventListener("aim:leave-view", closeMenu);
    anchor.setAttribute("aria-expanded", "false");
    if (menu.contains(document.activeElement)) anchor.focus({ preventScroll: true });
  };
  placePopover(menu, anchor);
  (menu.querySelector("[aria-current]") || menu.querySelector("button"))?.focus();
}

export function openFileMenu(anchor, { favorite, onFavorite, onOutline, onHistory, splitMode, onSplit, onAskAi, onCopyLink, onExportMd, onExportHtml, onOrganize }) {
  const items = [
    { label: favorite ? "取消收藏" : "收藏", symbol: "bookmark", action: onFavorite },
    { label: "文章目录", symbol: "outline", action: onOutline },
    { label: splitMode ? "关闭分屏预览" : "分屏预览", symbol: "panel", action: onSplit },
    { label: "版本历史", symbol: "clock", action: onHistory },
    { label: "围绕此笔记对话", symbol: "chat", action: onAskAi },
    "separator",
    { label: "复制笔记链接", symbol: "copy", action: onCopyLink },
    { label: "导出 Markdown", symbol: "file", action: onExportMd },
    { label: "导出 HTML", symbol: "eye", action: onExportHtml },
  ];
  if (onOrganize) items.push(
    "separator",
    { label: "重命名", symbol: "edit", action: () => onOrganize("rename") },
    { label: "移动", symbol: "folder", action: () => onOrganize("move") },
    { label: "移入回收站", symbol: "trash", action: () => onOrganize("trash"), danger: true },
  );
  actionMenu(anchor, "笔记操作", "right", items);
}

export function openFolderMenu(anchor, { onNewNote, onNewFolder, onImport, onRename, onMove, onDelete }) {
  const items = [
    ...(onNewNote ? [{ label: "在此新建笔记", symbol: "compose", action: onNewNote }] : []),
    ...(onNewFolder ? [{ label: "在此新建子文件夹", symbol: "folderPlus", action: onNewFolder }] : []),
    { label: "导入文件到此目录", symbol: "plus", action: onImport },
    "separator",
    { label: "重命名文件夹", symbol: "edit", action: onRename },
    { label: "移动文件夹", symbol: "folder", action: onMove },
    { label: "删除文件夹", symbol: "trash", action: onDelete, danger: true },
  ];
  actionMenu(anchor, "文件夹操作", "right", items);
}

export function openLibraryMenu(anchor, { source, sources, onSelect, align }) {
  const items = sources.map(s => ({
    label: s.sharedBy
      ? s.name + " · " + s.sharedBy.name + "共享（" + (s.permission === "read" ? "只读" : "读写") + "）"
      : s.name + (sources.some(other => other.id !== s.id && other.name === s.name) ? " · " + (s.syncKey || s.id).slice(0,8) : ""),
    symbol: "notebook", current: s.id === source.id, action: () => onSelect(s),
  }));
  actionMenu(anchor, "笔记库", align, items);
}

export function openLibraryActions(anchor, { onSwitch, treeActions, onConnect, onDailyNote, onTemplate, onTrash, onManage }) {
  actionMenu(anchor, "笔记库操作", "right", [
    { label: "切换笔记库", symbol: "notebook", action: onSwitch },
    ...treeActions,
    "separator",
    { label: "今日日记", symbol: "compose", action: onDailyNote },
    { label: "从模板新建", symbol: "clipboard", action: onTemplate },
    "separator",
    { label: "连接笔记库", symbol: "plus", action: onConnect },
    { label: "回收站", symbol: "trash", action: onTrash },
    { label: "管理当前库", symbol: "gear", action: onManage },
  ]);
}

export function manageMemoSource(source, { onEdit, onSync, onAccess, onShare, onImport, onExportZip, onDisconnect }) {
  if (source.sharedBy) return;
  const action = (label, symbol, fn, danger = false) => fn ? h("button", {
    type: "button", class: danger ? "memo-row danger" : "memo-row", onclick: () => { close(); fn(); },
  }, icon(symbol), label) : null;
  const body = h("div", { class: "modal-body memo-fields" },
    action("编辑库配置与索引", "edit", onEdit),
    source.kind === "local" ? action("跨设备同步（本地库）", "refresh", onSync) : null,
    action("共享给成员", "handoff", onShare),
    action("智能体访问", "spark", onAccess),
    action("批量导入文件", "plus", onImport),
    action("导出整库（ZIP）", "folder", onExportZip),
    action(source.kind === "local" ? "删除本地笔记库" : "断开笔记库", "unplug", onDisconnect, true));
  const close = modal({ title: "管理当前库 · " + source.name, body });
  body.querySelector("button")?.focus();
}

export function openMemoSyncDialog(onSynced, focusId) {
  const body = h("div", { class: "modal-body memo-fields" }, h("div", { class: "muted" }, "正在读取同步状态…"));
  const close = modal({ title: "本地笔记库 · 跨设备同步", body });
  void renderMemoSyncPanel(body, { onSynced, focusId, onNavigate: close });
}

function memoAccessField() {
  const select = memoAccessSelect("智能体访问", "off");
  select.name = "access";
  const hint = h("small", {}, "授权后，你的对话专家可以检索或编辑此笔记库。");
  const update = () => { hint.hidden = select.value === "off"; };
  select.addEventListener("change", update);
  update();
  return { select, field: h("label", {}, "智能体访问", select, hint) };
}

// Menu actions sometimes need data before the form can open.
async function loadDialogData(url) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  document.addEventListener("aim:leave-view", cancel);
  try { return await api(url, { signal: controller.signal }); }
  catch (err) { if (!controller.signal.aborted) throw err; return null; }
  finally { document.removeEventListener("aim:leave-view", cancel); }
}

export async function editMemoSource(source, onUpdated) {
  const cfg = await loadDialogData("/api/memos/config?" + new URLSearchParams({ source: source.id }));
  if (!cfg) return;
  const isLocal = cfg.kind === "local";
  const isS3 = cfg.kind === "s3";
  const input = (name, value = "", placeholder = "", type = "text") =>
    h("input", { class: "input", name, value, placeholder, type, autocomplete: "off" });
  const name = input("name", cfg.name, "我的笔记");
  name.required = true;
  const endpoint = input("endpoint", cfg.endpoint, isS3 ? "兼容存储填写端点，AWS 可留空" : "https://nas.example.com/dav/Notes/", "url");
  const username = input("username", cfg.username);
  const secret = input("secret", "", cfg.hasSecret ? "留空保持原密码/密钥不变" : "", "password");
  const bucket = input("bucket", cfg.bucket);
  const region = input("region", cfg.region || "us-east-1", "us-east-1");
  const prefix = input("prefix", cfg.prefix, "可选，如 Notes");
  const indexBox = h("input", { type: "checkbox", checked: !!cfg.indexEnabled });
  const label = (caption, field) => h("label", {}, caption, field);
  const error = h("div", { class: "memo-error", role: "alert" });
  const submit = h("button", { class: "btn primary", type: "submit" }, "保存修改");
  const form = h("form", { class: "modal-body memo-fields" },
    label("名称", name),
    !isLocal ? label("服务地址", endpoint) : null,
    isS3 ? [label("存储桶", bucket), label("区域", region), label("目录前缀", prefix)] : null,
    !isLocal ? [label(isS3 ? "Access Key ID" : "用户名", username), label(isS3 ? "Secret Access Key" : "密码 / 应用专用密码", secret)] : null,
    h("label", { class: "memo-check-row" }, indexBox, h("span", {}, "启用本地全文索引（高速搜索正文、标签、待办和反向链接）")),
    error, submit,
  );
  const close = modal({ title: `编辑配置 · ${source.name}`, body: form, beforeClose: () => !submit.disabled });
  form.onsubmit = async e => {
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.textContent = "正在保存…";
    error.textContent = "";
    try {
      const payload = {
        name: name.value.trim(),
        indexEnabled: indexBox.checked,
        ...(!isLocal ? {
          endpoint: endpoint.value.trim(),
          username: username.value,
          ...(secret.value ? { secret: secret.value } : {}),
        } : {}),
        ...(isS3 ? { bucket: bucket.value.trim(), region: region.value.trim(), prefix: prefix.value.trim() } : {}),
      };
      const updated = await api("/api/memos/sources?" + new URLSearchParams({ source: source.id }), {
        method: "PATCH", body: payload,
      });
      close();
      toast("笔记库配置已更新");
      await onUpdated?.(updated);
    } catch (err) { error.textContent = err.message; }
    finally { submit.disabled = false; submit.textContent = "保存修改"; }
  };
  name.focus();
}

export async function memoAccessSettings(source) {
  const url = action => "/api/memos/" + action + "?" + new URLSearchParams({ source: source.id });
  const settings = await loadDialogData(url("access"));
  if (!settings) return;
  Object.assign(source, settings);
  const select = memoAccessSelect("默认权限", source.access ?? "off");
  const indexCheck = h("input", { type: "checkbox", checked: source.kind === "local" ? source.indexEnabled !== false : source.indexEnabled === true || source.access !== "off" });
  const status = h("p", { role: "status" });
  const refresh = h("button", { class: "btn", type: "button" }, "立即刷新索引");
  const save = h("button", { class: "btn primary", type: "submit" }, "保存权限");
  const form = h("form", { class: "modal-body memo-fields" },
    h("label", {}, "默认权限", select),
    h("small", {}, "专家默认沿用此权限。可在「设置 → 智能体 → 专家与引擎」中为指定专家单独设置。"),
    h("label", { class: "memo-check-row" }, indexCheck, h("span", {}, "启用本地全文索引（不授权智能体也可高速搜正文、标签与待办）")),
    h("small", {}, "授权给智能体后，在对话里直接说「帮我搜笔记」或「把这段记到笔记里」即可。"),
    status, refresh, save);
  let timer, sequence = 0;
  async function load(method = "GET") {
    clearTimeout(timer);
    const request = ++sequence;
    try {
      const index = await api(url("index"), { method });
      if (!form.isConnected || sequence !== request) return;
      refresh.hidden = !index.indexEnabled;
      if (refresh.hidden) { status.textContent = "未开启全文索引"; return; }
      const last = index.success ? "最近成功：" + new Date(index.success).toLocaleString() : "首次索引尚未完成";
      status.textContent = [index.running ? "正在扫描，已检查 " + index.scanned + " 份文本" : "", index.error, last].filter(Boolean).join(" · ");
      refresh.disabled = index.running;
      if (index.running) timer = setTimeout(load, 1500);
    } catch (err) { if (sequence === request) status.textContent = err.message; }
  }
  modal({ title: source.name + " · 智能体访问与索引", body: form, beforeClose: () => { if (save.disabled) return false; clearTimeout(timer); ++sequence; } });
  select.focus();
  refresh.onclick = () => void load("POST");
  form.onsubmit = async e => {
    e.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    try {
      Object.assign(source, await api(url("access"), {
        method: "PUT",
        body: { access: select.value, defaultOnly: true, indexEnabled: indexCheck.checked },
      }));
      await load();
      toast("已保存");
    } catch (err) { status.textContent = err.message; }
    finally { save.disabled = false; }
  };
  void load();
}

export async function shareMemoSource(source) {
  const url = "/api/memos/sharing?" + new URLSearchParams({ source: source.id });
  const members = await loadDialogData(url);
  if (!members) return;
  const fields = members.map(member => {
    const select = memoAccessSelect(member.name, member.access);
    if (member.disabled) for (const option of select.options) option.disabled = option.value !== "off" && option.value !== member.access;
    return { member, select };
  });
  const error = h("div", { class: "memo-error", role: "alert" });
  const save = h("button", { class: "btn primary", type: "submit", disabled: !fields.length }, "保存共享");
  const form = h("form", { class: "modal-body memo-fields" },
    h("small", {}, "成员可在自己的备忘录里打开整个笔记库，包括文件和版本历史。共享给成员不会同时授权给对方的专家。"),
    fields.length ? fields.map(({ member, select }) => h("label", { class: "memo-expert-access" },
      member.name + (member.disabled ? "（已停用）" : ""), select)) : h("p", {}, "还没有其他可共享的账号。"), error, save);
  let saving = false;
  const close = modal({ title: source.name + " · 共享给成员", body: form, beforeClose: () => !saving });
  fields[0]?.select.focus();
  form.onsubmit = async e => {
    e.preventDefault();
    if (saving) return;
    saving = save.disabled = true;
    try {
      const changes = Object.fromEntries(fields.filter(({ member, select }) => member.access !== select.value)
        .map(({ member, select }) => [member.id, select.value]));
      await api(url, { method: "PUT", body: { changes } });
      close();
      toast("共享设置已保存");
    } catch (err) { error.textContent = err.message; }
    finally { saving = save.disabled = false; }
  };
}

export function connectSource(onConnect) {
  const kind = h("select", { class: "input" },
    h("option", { value: "local" }, "本地笔记库（本机存储，支持设备同步）"),
    h("option", { value: "webdav" }, "WebDAV"),
    h("option", { value: "s3" }, "S3 / 兼容存储"),
  );
  const input = (name, placeholder = "", type = "text") => h("input", { class: "input", name, placeholder, type, autocomplete: "off" });
  const name = input("name", "我的笔记"), endpoint = input("endpoint", "https://nas.example.com/dav/Notes/", "url");
  const username = input("username"), secret = input("secret", "", "password");
  const bucket = input("bucket"), region = input("region", "us-east-1"), prefix = input("prefix", "可选，如 Notes");
  const label = (caption, field) => h("label", {}, caption, field);
  const userLabel = h("span"), secretLabel = h("span");
  const remoteFields = h("div", { class: "memo-fields" }, label("服务地址", endpoint));
  const s3 = h("div", { class: "memo-fields" }, label("存储桶", bucket), label("区域", region), label("目录前缀", prefix));
  const creds = h("div", { class: "memo-fields" }, label(userLabel, username), label(secretLabel, secret));
  const indexBox = h("input", { type: "checkbox", checked: true });
  const indexRow = h("label", { class: "memo-check-row" }, indexBox, h("span", {}, "启用本地全文索引（高速搜索正文、标签、待办和反向链接）"));
  const localHint = h("small", {}, "数据直接保存在 Agent Loft 实例本地目录，自动启用全文索引并纳入系统每日全量备份（支持在「设置 → 服务维护」同步到 WebDAV / S3），也可配置跨设备同步。");

  const configure = () => {
    const local = kind.value === "local";
    const aws = kind.value === "s3";
    localHint.hidden = !local;
    remoteFields.hidden = creds.hidden = indexRow.hidden = local;
    s3.hidden = !aws;
    bucket.required = username.required = secret.required = aws;
    endpoint.required = !local && !aws;
    endpoint.placeholder = aws ? "兼容存储填写端点，AWS 可留空" : "https://nas.example.com/dav/Notes/";
    userLabel.textContent = aws ? "Access Key ID" : "用户名";
    secretLabel.textContent = aws ? "Secret Access Key" : "密码 / 应用专用密码";
    submit.textContent = local ? "创建本地笔记库" : "连接笔记库";
  };
  const error = h("div", { class: "memo-error", role: "alert" });
  const submit = h("button", { class: "btn primary", type: "submit" }, "创建本地笔记库");
  configure();
  kind.onchange = configure;
  name.required = true;
  const form = h("form", { class: "modal-body memo-fields" },
    label("名称", name), label("数据源", kind), localHint, remoteFields, s3, creds, indexRow, memoAccessField().field, error, submit);
  const close = modal({ title: "连接 / 新建笔记库", body: form, beforeClose: () => !submit.disabled });
  form.onsubmit = async e => {
    e.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.textContent = kind.value === "local" ? "正在创建…" : "正在验证连接…";
    error.textContent = "";
    try {
      const payload = {
        ...Object.fromEntries(new FormData(form)),
        kind: kind.value,
        ...(kind.value !== "local" ? { indexEnabled: indexBox.checked } : {}),
      };
      const source = await api("/api/memos/sources", { method: "POST", body: payload });
      close();
      await onConnect(source);
    } catch (err) { error.textContent = err.message; }
    finally { submit.disabled = false; configure(); }
  };
  name.focus();
}

export function confirmDisconnect(source) {
  return new Promise(resolve => {
    const isLocal = source.kind === "local";
    const input = h("input", { class: "input", autocomplete: "off", spellcheck: "false" });
    const submit = h("button", { type: "submit", class: "btn danger-fill", disabled: true }, isLocal ? "确认删除" : "断开连接");
    const cancel = h("button", { type: "button", class: "btn ghost", onclick: () => finish(false) }, "取消");
    const form = h("form", { class: "modal-body memo-fields" },
      h("p", {}, isLocal
        ? "删除本地笔记库将移除本机存储的该库全部笔记文件，并撤回共享和智能体权限。如该库参与同步，删除也会传到其他实例。只想停止同步，请先在「跨设备同步」中取消勾选。"
        : "断开会移除连接配置，并撤回此库的成员共享和智能体访问权限。远端文件和本地版本历史会保留。"),
      h("label", {}, "输入库名「" + source.name + "」确认", input),
      h("div", { class: "memo-dialog-actions" }, cancel, submit));
    const close = modal({ title: isLocal ? "删除本地笔记库" : "断开笔记库", body: form, beforeClose: () => resolve(false) });
    function finish(result) { close(); resolve(result); }
    input.oninput = () => { submit.disabled = input.value !== source.name; };
    form.onsubmit = e => { e.preventDefault(); if (input.value === source.name) finish(true); };
    input.focus();
  });
}

export function askMemoName(title, initial, directory) {
  return new Promise(resolve => {
    const input = h("input", { class: "input", required: true, value: initial, "aria-label": "名称" });
    const form = h("form", { class: "modal-body memo-fields" },
      h("label", {}, "位置", h("span", { class: "memo-path" }, "/" + directory)),
      h("label", {}, "名称", input), h("button", { class: "btn primary" }, "确定"));
    const close = modal({ title, body: form, beforeClose: () => { resolve(null); } });
    input.oninput = () => input.setCustomValidity("");
    form.onsubmit = e => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name || name === "." || name === ".." || /[\\/]/.test(name)) {
        input.setCustomValidity("请输入单个文件或文件夹名称");
        input.reportValidity();
        return;
      }
      close();
      resolve(name);
    };
    input.focus();
    input.setSelectionRange(0, initial.lastIndexOf(".") > 0 ? initial.lastIndexOf(".") : initial.length);
  });
}

/** Only fetch the selected snapshot. Supports Diff view against current text + actor badges. */
export async function chooseMemoVersion(url, readOnly = false, currentText = "", filePath = "note.md") {
  const versions = await loadDialogData(url);
  if (!versions) return null;
  return new Promise(resolve => {
    let request = 0, selected = null, viewMode = "diff";
    const select = h("select", { class: "input", "aria-label": "选择历史版本" },
      versions.map(v => h("option", { value: v.id },
        new Date(v.at).toLocaleString() + (v.actor ? ` · ${v.actor}` : "") + " · #" + v.id)));
    const modeToggle = h("div", { class: "memo-ver-modes" },
      h("button", { type: "button", class: "btn small primary", onclick: () => setMode("diff") }, "与当前对比 (Diff)"),
      h("button", { type: "button", class: "btn small", onclick: () => setMode("full") }, "完整正文"),
    );
    const preview = h("div", { class: "memo-snapshot-wrap", "aria-label": "版本正文" });
    const apply = h("button", { class: "btn primary", disabled: true, onclick: () => { close(); resolve(selected); } }, "恢复此版本");
    const body = h("div", { class: "modal-body memo-fields" },
      versions.length ? [select, modeToggle, preview, readOnly ? null : apply] : h("p", {}, "还没有历史版本。下次保存修改时，会保留修改前的正文。"));
    const close = modal({ title: "版本历史", body, beforeClose: () => { resolve(null); } });

    function drawContent() {
      if (selected === null) return;
      if (viewMode === "diff") {
        const diff = createUnifiedDiff(selected, currentText, { oldLabel: "历史版本", newLabel: "当前版本" });
        if (!diff) fill(preview, h("div", { class: "muted memo-snapshot" }, "该历史版本与当前正文完全一致"));
        else fill(preview, h("div", { class: "memo-snapshot memo-diff-box" }, renderDiff(diff, { path: filePath, mode: "unified" }).el));
      } else {
        fill(preview, h("pre", { class: "memo-snapshot" }, selected || "（空文件）"));
      }
    }
    function setMode(next) {
      viewMode = next;
      const [diffBtn, fullBtn] = modeToggle.children;
      diffBtn.classList.toggle("primary", next === "diff");
      fullBtn.classList.toggle("primary", next === "full");
      drawContent();
    }
    async function load() {
      const seq = ++request;
      selected = null;
      apply.disabled = true;
      fill(preview, h("pre", { class: "memo-snapshot" }, "正在读取…"));
      try {
        const { text } = await api(url + "&id=" + encodeURIComponent(select.value));
        if (seq !== request) return;
        selected = text;
        drawContent();
        apply.disabled = false;
      } catch (err) { if (seq === request) fill(preview, h("pre", { class: "memo-snapshot" }, err.message)); }
    }
    select.onchange = load;
    if (versions.length) { select.focus(); void load(); }
  });
}

export function conflictMergeDialog({ path, localText, remoteText }) {
  return new Promise(resolve => {
    const unified = createUnifiedDiff(remoteText, localText, { oldLabel: "远端最新", newLabel: "本地草稿" });
    const diffBox = h("div", { class: "memo-diff-box" },
      unified ? renderDiff(unified, { path, mode: "unified" }).el : h("div", { class: "muted" }, "正文无差异"));
    const draft = h("textarea", { class: "input memo-merge-text", rows: 8 });
    draft.value = localText;
    const finish = result => { close(); resolve(result); };
    const body = h("div", { class: "modal-body memo-fields" },
      h("small", {}, "远端文件已被其他设备修改。可对比差异后选择采用远端、覆盖保存或编辑合并。"),
      diffBox,
      h("label", {}, "合并后的正文（编辑后点击「保存合并」）", draft),
      h("div", { class: "memo-dialog-actions" },
        h("button", { type: "button", class: "btn", onclick: () => finish({ action: "remote" }) }, "采用远端"),
        h("button", { type: "button", class: "btn", onclick: () => finish({ action: "copy" }) }, "另存副本"),
        h("button", { type: "button", class: "btn primary", onclick: () => finish({ action: "merge", text: draft.value }) }, "保存合并"),
      ),
    );
    const close = modal({ title: "对比与合并冲突", body, beforeClose: () => resolve(null) });
  });
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function builtinTemplates() {
  const today = todayStr();
  return [
    {
      name: "每日日记",
      filename: `${today}.md`,
      folder: "日记",
      content: `# ${today} 日记\n\n#日记\n\n## 今日重点\n- [ ] \n\n## 进展与记录\n\n## 总结与想法\n`,
    },
    {
      name: "会议纪要",
      filename: `${today}-会议纪要.md`,
      content: `# 会议纪要 · ${today}\n\n#会议\n\n- **时间**：${today}\n- **参会人**：\n- **主题**：\n\n## 讨论要点\n- \n\n## 结论与待办\n- [ ] \n`,
    },
    {
      name: "排障复盘",
      filename: `${today}-排障记录.md`,
      content: `# 排障复盘 · ${today}\n\n#排障\n\n## 现象\n\n## 根因分析\n\n## 解决方案\n\n## 后续预防\n- [ ] \n`,
    },
    {
      name: "周报",
      filename: `${today}-周报.md`,
      content: `# 周报 · ${today}\n\n#周报\n\n## 本周完成\n- \n\n## 进行中\n- \n\n## 下周计划\n- [ ] \n\n## 风险与需要协助\n- \n`,
    },
    {
      name: "项目方案",
      filename: `项目方案-${today}.md`,
      content: `# 项目方案\n\n#方案\n\n## 背景与目标\n\n## 方案设计\n\n## 里程碑\n- [ ] \n\n## 风险评估\n`,
    },
  ];
}

export function templatePickerDialog(endpoint) {
  return new Promise(resolve => {
    const controller = new AbortController();
    const list = h("div", { class: "memo-results" });
    const status = h("small", { class: "muted" }, "正在检查库内自定义模板（模板/ 或 Templates/）…");
    const items = builtinTemplates().map(t => ({ ...t, builtin: true }));

    function draw() {
      fill(list, items.map(t => h("button", {
        type: "button", class: "memo-row",
        onclick: async () => {
          if (t.vaultPath) {
            try {
              const data = await api(endpoint("file", t.vaultPath).replace("collab=1", "collab=0"));
              finish({ name: t.name, filename: t.name + ".md", content: data.text.replaceAll("{{date}}", todayStr()) });
            } catch (err) { toast(err.message); }
            return;
          }
          finish(t);
        },
      }, icon(t.builtin ? "clipboard" : "file"), h("span", { class: "memo-row-text" },
        h("span", {}, t.name), h("small", {}, t.builtin ? "内置模板" : `库内模板 · ${t.vaultPath}`)))));
    }

    const body = h("div", { class: "modal-body memo-fields" }, list, status);
    const close = modal({ title: "从模板新建笔记", body, beforeClose: () => finish(null) });
    function finish(val) { controller.abort(); close(); resolve(val); }
    draw();

    void (async () => {
      try {
        let found = 0;
        for await (const p of vaultFiles(endpoint, controller.signal)) {
          if (/^(?:模板|templates)\//i.test(p) && /\.(md|markdown)$/i.test(p)) {
            const stem = p.split("/").pop().replace(/\.(md|markdown)$/i, "");
            items.unshift({ name: stem, vaultPath: p, builtin: false });
            found++;
          }
        }
        status.textContent = found ? `已加载 ${found} 个库内模板（支持 {{date}} 占位符）` : "在库内新建「模板/」或「Templates/」目录可添加自定义模板。";
        draw();
      } catch {
        if (!controller.signal.aborted) status.textContent = "";
      }
    })();
  });
}

export function importFilesDialog(endpoint, folder, onDone) {
  const input = h("input", {
    type: "file", multiple: true,
    accept: ".md,.markdown,.txt,.json,.yaml,.yml,.toml,.csv,.png,.jpg,.jpeg,.gif,.webp",
  });
  const status = h("div", { class: "muted", role: "status" }, "支持 Markdown、纯文本与常见图片，单次最多 50 个文件。");
  const submit = h("button", { type: "submit", class: "btn primary", disabled: true }, "开始导入");
  input.onchange = () => {
    submit.disabled = !input.files?.length;
    status.textContent = input.files?.length ? `已选择 ${input.files.length} 个文件` : "未选择文件";
  };
  const form = h("form", { class: "modal-body memo-fields" },
    h("label", {}, "导入到目录", h("span", { class: "memo-path" }, "/" + (folder || ""))),
    input, status, submit);
  const close = modal({ title: "批量导入文件", body: form, beforeClose: () => !submit.disabled || !input.files?.length });
  form.onsubmit = async e => {
    e.preventDefault();
    const chosen = [...(input.files ?? [])];
    if (!chosen.length) return;
    submit.disabled = true;
    status.textContent = "正在读取并上传…";
    try {
      const files = [];
      for (const f of chosen.slice(0, 50)) {
        if (/\.(png|jpe?g|gif|webp)$/i.test(f.name)) {
          const buf = await f.arrayBuffer();
          let binary = "";
          const bytes = new Uint8Array(buf);
          for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
          files.push({ name: f.name, base64: btoa(binary) });
        } else {
          files.push({ name: f.name, text: await f.text() });
        }
      }
      const res = await api(endpoint("import", folder || ""), { method: "POST", body: { files } });
      close();
      const msg = `已导入 ${res.imported.length} 个文件` + (res.skipped.length ? `，跳过 ${res.skipped.length} 个` : "");
      toast(msg);
      await onDone?.(res);
    } catch (err) {
      status.textContent = err.message;
      submit.disabled = false;
    }
  };
}
