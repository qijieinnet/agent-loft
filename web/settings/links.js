import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { confirmDialog } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { ui } from "../state.js";
import { button, form, hint, row } from "./sync-controls.js";
import { field, markClean, markDirty } from "./common.js";

// ---------- 设置 → 连接与同步 → 跨实例同步 → 实例通道 ----------
// 管理本账号与其他 agent-loft 实例之间的通用 M2M 通信通道（配对、CF Access、能力授权、连通性测试）。

const BASE = "/api/account/links";

function accessFields(required) {
  const attrs = { required, autocomplete: "off", spellcheck: "false", maxlength: 1024 };
  const id = h("input", { ...attrs, type: "text", autocapitalize: "none" });
  const secret = h("input", { ...attrs, type: "password" });
  if (!required) {
    const checkPair = () => { id.required = secret.required = !!(id.value || secret.value); };
    id.oninput = secret.oninput = checkPair;
  }
  return {
    fields: [
      hint("对端域名开启 Cloudflare Access 时，给统一服务路径 /api/services/* 配置 Service Auth 策略，并选择对应的服务令牌。"),
      field("Client ID", id),
      field("Client Secret", secret),
    ],
    value: () => (id.value || secret.value ? { clientId: id.value.trim(), clientSecret: secret.value.trim() } : undefined),
  };
}

function scopeLabel(scopesMeta, id) {
  return scopesMeta.find((s) => s.id === id)?.label ?? id;
}

function scopePicker(scopesMeta, initial) {
  const selected = new Set(initial);
  const boxes = scopesMeta.map((s) => {
    const input = h("input", {
      type: "checkbox",
      checked: selected.has(s.id),
      onchange: () => {
        if (input.checked) selected.add(s.id);
        else selected.delete(s.id);
      },
    });
    return h("label", { class: "link-scope-option" }, input, h("span", {}, s.label), s.description ? h("small", { class: "muted" }, s.description) : null);
  });
  return {
    el: h("div", { class: "link-scopes" }, ...boxes),
    value: () => [...selected],
  };
}

function outboundCard(link, scopesMeta, refresh) {
  const badges = [
    ...link.scopes.map((s) => h("span", { class: "link-badge" }, scopeLabel(scopesMeta, s))),
    link.accessConfigured ? h("span", { class: "link-badge" }, "CF Access") : null,
    ...link.usedBy.map((u) => h("span", { class: "link-badge active" }, "使用中：" + scopeLabel(scopesMeta, u))),
  ];

  const nameInput = h("input", { type: "text", required: true, maxlength: 60, value: link.name });
  const renameForm = form("修改通道名称", [field("通道名称", nameInput)], "保存名称", async () => {
    await api(`${BASE}/${link.id}`, { method: "PATCH", body: { name: nameInput.value.trim() } });
    toast("已保存通道名称");
    await refresh();
  });

  const access = accessFields(true);
  const accessTitle = "Cloudflare Access 服务令牌";
  const saveAccess = async (value) => {
    await api(`${BASE}/${link.id}`, { method: "PATCH", body: { access: value } });
    toast(value ? "服务令牌已保存" : "服务令牌已移除");
    await refresh();
  };
  const accessBox = h(
    "details",
    { class: "sync-access" },
    h("summary", {}, accessTitle + (link.accessConfigured ? "（已配置）" : "（未配置）")),
    form(
      accessTitle,
      access.fields,
      "保存服务令牌",
      () => saveAccess(access.value()),
      link.accessConfigured ? button("移除服务令牌", () => saveAccess(null)) : null,
    ),
  );

  const repairCode = h("input", { required: true, autocomplete: "off", spellcheck: "false", autocapitalize: "none" });
  const repairBox = h(
    "details",
    { class: "sync-access" },
    h("summary", {}, "重新配对（更新凭据）"),
    form("重新配对", [
      hint("在对端凭据被撤销或能力权限变更后，可在对端重新生成配对码并在此更新，无需删除通道或重填服务令牌。"),
      field("新配对码", repairCode),
    ], "更新凭据", async () => {
      await api(`${BASE}/${link.id}/repair`, { method: "POST", body: { code: repairCode.value.trim() } });
      toast("通道凭据已更新");
      await refresh();
    }),
  );

  const removeBtn = button("移除通道", async () => {
    const usedText = link.usedBy.length
      ? `此通道正被「${link.usedBy.map((u) => scopeLabel(scopesMeta, u)).join("、")}」使用，移除后将停止相关同步（本机数据不会删除）。`
      : "移除后将清除本机保存的通道凭据与服务令牌。";
    const sure = await confirmDialog({
      title: `移除通道「${link.name}」？`,
      message: usedText,
      confirmText: "移除",
      danger: true,
    });
    if (!sure) return;
    await api(`${BASE}/${link.id}`, { method: "DELETE" });
    toast("通道已移除");
    await refresh();
  }, "small danger");

  const pingBtn = button("测试连通", async () => {
    const res = await api(`${BASE}/${link.id}/ping`, { method: "POST", body: {} });
    toast(`连通正常（${res.latencyMs} ms）`);
    await refresh();
  }, "small");

  return h(
    "div",
    { class: "sync-group link-card", "data-channel": link.id },
    h(
      "div",
      { class: "list-item memory-item" },
      h(
        "div",
        { class: "grow" },
        h("div", { class: "t" }, link.name),
        h("div", { class: "s" }, `${link.url} · 最近通信 ${link.lastUsed ? relTime(link.lastUsed) : "尚未通信"}`),
        h("div", { class: "link-badges" }, ...badges),
      ),
      row(pingBtn, removeBtn),
    ),
    link.lastError ? h("div", { class: "error-text", role: "alert" }, link.lastError) : null,
    h(
      "details",
      { class: "sync-access" },
      h("summary", {}, "管理通道"),
      renameForm,
      accessBox,
      repairBox,
    ),
  );
}

function addOutboundForm(state, refresh) {
  const urlInput = h("input", { type: "url", required: true, placeholder: "https://loft.example.com", autocomplete: "off", spellcheck: "false", autocapitalize: "none" });
  const nameInput = h("input", { type: "text", maxlength: 60, placeholder: "留空自动使用对方实例名称" });
  const codeInput = h("input", { required: true, autocomplete: "off", spellcheck: "false", autocapitalize: "none" });
  const access = accessFields(false);

  const existingUrls = new Set(state.outbound.map((l) => l.url));
  const suggestions = (state.suggestedServers || []).filter((s) => !existingUrls.has(s.url));
  const quickFill = suggestions.length
    ? h(
        "div",
        { class: "link-suggestions" },
        hint("快捷填入已有服务器地址："),
        h(
          "div",
          { class: "row" },
          ...suggestions.map((s) =>
            h(
              "button",
              {
                type: "button",
                class: "btn small",
                onclick: () => {
                  urlInput.value = s.url;
                  if (!nameInput.value.trim()) nameInput.value = s.name;
                  markDirty(content);
                  codeInput.focus();
                },
              },
              s.name || s.url,
            ),
          ),
        ),
      )
    : null;

  const content = form("连接新实例", [
    quickFill,
    field("实例地址", urlInput),
    field("通道名称（可选）", nameInput),
    field("对方实例配对码", codeInput),
    h("details", { class: "sync-access" }, h("summary", {}, "Cloudflare Access 服务令牌（可选）"), ...access.fields),
  ], "连接实例", async () => {
    const { link } = await api(BASE, {
      method: "POST",
      body: {
        url: urlInput.value.trim(),
        name: nameInput.value.trim() || undefined,
        code: codeInput.value.trim(),
        access: access.value(),
      },
    });
    toast("实例通道已建立");
    if (!content.isConnected) return;
    markClean(content);
    delete content.dataset.saving;
    if (["memory-sync", "memo-sync"].includes(ui.settings?.source())) {
      await ui.settings.goBack(link?.id);
      return;
    }
    await refresh();
  });

  if (state.outbound.length === 0) {
    return h("div", { class: "sync-group" }, h("h4", {}, "连接新实例"), content);
  }
  return h("details", { class: "sync-group sync-access" }, h("summary", {}, "连接新实例"), content);
}

function inboundPeerItem(peer, scopesMeta, refresh) {
  const title = peer.name ? `${peer.name}（${peer.device.slice(0, 8)}）` : `实例 ${peer.device.slice(0, 8)}`;
  const scopeText = peer.scopes.length ? peer.scopes.map((s) => scopeLabel(scopesMeta, s)).join("、") : "无";
  const revokeBtn = button("撤销凭据", async () => {
    const sure = await confirmDialog({
      title: `撤销「${title}」的凭据？`,
      message: `撤销后该实例将立即失去整个通道的访问权限。当前授权：${scopeText}。本机数据保留。`,
      confirmText: "撤销",
      danger: true,
    });
    if (!sure) return;
    await api(`${BASE}/inbound/${peer.device}`, { method: "DELETE" });
    toast("已撤销凭据");
    await refresh();
  }, "small danger");

  const picker = scopePicker(scopesMeta, peer.scopes);
  const scopeForm = scopesMeta.length > 1
    ? h(
        "details",
        { class: "sync-access" },
        h("summary", {}, "能力权限"),
        form("调整能力权限", [picker.el], "保存权限", async () => {
          await api(`${BASE}/inbound/${peer.device}`, { method: "PATCH", body: { scopes: picker.value() } });
          toast("已更新通道权限");
          await refresh();
        }),
      )
    : null;

  return h(
    "div",
    { class: "sync-group", "data-channel": peer.device },
    h(
      "div",
      { class: "list-item memory-item" },
      h(
        "div",
        { class: "grow" },
        h("div", { class: "t" }, title),
        h("div", { class: "s" }, `最近通信 ${peer.lastSeen ? relTime(peer.lastSeen) : "等待首次通信"} · 已授权：${scopeText}`),
      ),
      revokeBtn,
    ),
    scopeForm,
  );
}

export async function linksTab(panel, _section, inviteState = null) {
  const refresh = (nextInvite = null) => linksTab(panel, _section, nextInvite);
  try {
    const state = await api(BASE);
    const scopesMeta = state.availableScopes || [];

    // Section 1: Outbound channels
    const outboundSection = h(
      "div",
      { class: "section", "data-section": "outbound" },
      h("h4", {}, "已连接的实例"),
      hint(`本机（${state.selfName}）主动连接其他 agent-loft 实例的通信通道。配对后，记忆与备忘录可复用通道和 Cloudflare Access 服务令牌。两类同步需分别授权和开启。`),
      ...(state.outbound.length
        ? state.outbound.map((link) => outboundCard(link, scopesMeta, () => refresh()))
        : [hint("还没有连接到其他实例。")]),
      addOutboundForm(state, () => refresh()),
    );

    // Section 2: Inbound invites & peers
    const invitePicker = scopePicker(scopesMeta, inviteState?.scopes ?? scopesMeta.map((s) => s.id));
    const codeInput = inviteState?.code ? h("input", { readonly: true, value: inviteState.code }) : null;
    const inboundSection = h(
      "div",
      { class: "section", "data-section": "inbound" },
      h("h4", {}, "允许其他实例连入"),
      hint(`在另一台自己的实例上进入「设置 → 连接与同步 → 跨实例同步 → 实例通道」，输入本机（${state.selfName}）的 HTTPS 地址和下方一次性配对码。`),
      scopesMeta.length ? field("授权该通道使用的能力", invitePicker.el) : null,
      codeInput ? field("一次性配对码", codeInput) : null,
      row(
        button("生成配对码", async () => {
          const invite = await api(`${BASE}/invite`, { method: "POST", body: { scopes: invitePicker.value() } });
          await refresh(invite);
        }, "primary"),
        hint("配对码 10 分钟内有效，仅可使用一次"),
      ),
      state.inbound.length
        ? h(
            "div",
            { class: "sync-group" },
            h("h4", {}, `已配对的连入实例（${state.inbound.length}）`),
            ...state.inbound.map((peer) => inboundPeerItem(peer, scopesMeta, () => refresh())),
          )
        : hint("还没有其他实例连入本机。"),
    );

    // 测试连通性、生成配对码或保存别的通道时，保留仍在编辑的表单和展开状态。
    const key = el => [el.closest("[data-section]").dataset.section,
      el.closest("[data-channel]")?.dataset.channel, el.getAttribute("aria-label")].join("/");
    const drafts = new Map([...panel.querySelectorAll("form[data-dirty]:not([data-saving])")].map(el => [key(el), el]));
    for (const section of [outboundSection, inboundSection]) {
      for (const fresh of section.querySelectorAll("form")) {
        const draft = drafts.get(key(fresh));
        if (!draft) continue;
        fresh.replaceWith(draft);
        for (let node = draft.parentElement; node && node !== section; node = node.parentElement) {
          if (node.tagName === "DETAILS") node.open = true;
        }
      }
    }
    fill(panel, outboundSection, inboundSection);
    if (codeInput) codeInput.select();
  } catch (err) {
    if (panel.querySelector("[data-form]")) toast("刷新实例通道失败，" + err.message);
    else fill(panel, h("div", { class: "error-text", role: "alert" }, err.message),
      h("button", { class: "btn small", onclick: () => refresh(inviteState) }, "重试"));
  }
}
