import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { confirmDialog } from "../lib/overlay.js";
import { relTime } from "../lib/time.js";
import { ui } from "../state.js";
import { button, form, hint, row } from "./sync-controls.js";
import { field } from "./common.js";

const path = "/api/account/memory/sync";
const post = (action, data = {}) => api(path + "/" + action, { method: "POST", body: data });

function goLinks(section = "") {
  void ui.settings?.follow(section ? `links/${section}` : "links");
}

function scopeBadge(type) {
  return h("span", { class: `msync-kind is-${type}` }, type === "bot" ? "Bot" : "群组");
}

function statsPills(itemCount, hasProfile) {
  return h(
    "span",
    { class: "msync-stats" },
    h("span", { class: "msync-stat" }, `${itemCount} 条`),
    h("span", { class: `msync-stat${hasProfile ? " is-l2" : ""}` }, hasProfile ? "L2 画像" : "无画像"),
  );
}

function conflictTitle(c) {
  if (c.kind === "about") return "「关于我」有并发修改";
  if (c.kind === "profile") return `${c.scopeName || "综合画像"} · L2 画像有并发修改`;
  if (c.kind === "scope_item") return `${c.scopeName || "记忆"} · 记忆条目有并发修改`;
  return "个人记忆有并发修改";
}

function conflictScopeTag(c) {
  if (c.scopeType === "bot") return h("span", { class: "msync-kind is-bot" }, "Bot");
  if (c.scopeType === "channel") return h("span", { class: "msync-kind is-channel" }, "群组");
  return h("span", { class: "msync-kind is-user" }, "个人");
}

export async function showMemorySync(panel, section, preferredLink) {
  const body = h("div", { class: "section" });
  panel.replaceChildren(
    body,
    h(
      "div",
      { class: "settings-related" },
      h("button", { class: "btn small", onclick: () => ui.settings.follow("memory") }, "管理个人记忆"),
    ),
  );
  const viewState = { filter: "all" };
  await renderSync(body, preferredLink, viewState);
}

function renderScopeSection(state, viewState, refresh) {
  const scopes = state.scopes || { localBots: [], localChannels: [], remoteSlots: [] };
  const slotsByKey = new Map((scopes.remoteSlots || []).map((s) => [s.syncKey, s]));

  const allLocal = [
    ...(scopes.localBots || []).map((b) => ({ ...b, scopeType: "bot", subtitle: b.description || "" })),
    ...(scopes.localChannels || []).map((c) => ({ ...c, scopeType: "channel", subtitle: c.title || "" })),
  ];
  const boundLocal = allLocal.filter((x) => x.syncKey);
  const unboundLocal = allLocal.filter((x) => !x.syncKey);
  const unboundRemote = (scopes.remoteSlots || []).filter((s) => !s.boundLocalId);

  const matchFilter = (t) => viewState.filter === "all" || viewState.filter === t;
  const fBound = boundLocal.filter((x) => matchFilter(x.scopeType));
  const fRemote = unboundRemote.filter((x) => matchFilter(x.scopeType));
  const fLocal = unboundLocal.filter((x) => matchFilter(x.scopeType));

  const botTotal =
    (scopes.localBots || []).length + unboundRemote.filter((s) => s.scopeType === "bot").length;
  const chTotal =
    (scopes.localChannels || []).length + unboundRemote.filter((s) => s.scopeType === "channel").length;

  const tabs = [
    { id: "all", label: "全部", count: botTotal + chTotal },
    { id: "bot", label: "Bot", count: botTotal },
    { id: "channel", label: "群组", count: chTotal },
  ];

  const seg = h(
    "div",
    { class: "segmented-control msync-seg", role: "tablist", "aria-label": "筛选同步类型" },
    ...tabs.map((tab) => {
      const active = viewState.filter === tab.id;
      return h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": String(active),
          class: active ? "active" : "",
          onclick: () => {
            if (viewState.filter === tab.id) return;
            viewState.filter = tab.id;
            void refresh();
          },
        },
        tab.label,
        h("span", { class: "mem-seg-num" }, String(tab.count)),
      );
    }),
  );

  const head = h("div", { class: "msync-head" }, h("h4", {}, "Bot 与群组同步"), seg);

  if (state.v2Supported === false) {
    return h(
      "div",
      { class: "sync-group" },
      head,
      h("div", { class: "msync-notice", role: "status" }, "当前中转实例版本较旧，暂仅同步个人记忆；升级中转后自动启用 Bot / 群组与 L2 画像同步。"),
    );
  }

  const blocks = [head];

  // 1. 已绑定（双向实时同步）
  if (fBound.length) {
    blocks.push(
      h(
        "div",
        { class: "msync-block" },
        h("div", { class: "msync-block-title" }, "已开启同步", h("span", { class: "msync-count" }, String(fBound.length))),
        h(
          "div",
          { class: "msync-list" },
          ...fBound.map((item) => {
            const slot = slotsByKey.get(item.syncKey);
            const remoteDiffName = slot && slot.name && slot.name !== item.name ? slot.name : null;
            return h(
              "div",
              { class: "msync-card is-bound", "data-sync-key": item.syncKey },
              h(
                "div",
                { class: "msync-card-main" },
                h(
                  "div",
                  { class: "msync-card-top" },
                  scopeBadge(item.scopeType),
                  h("span", { class: "msync-name" }, item.name),
                  statsPills(item.itemCount, item.hasProfile),
                ),
                h(
                  "div",
                  { class: "msync-card-sub" },
                  h("span", { class: "msync-link-chip" }, "⇄ 双向同步"),
                  remoteDiffName ? h("span", { class: "msync-remote-alias" }, `远端：${remoteDiffName}`) : null,
                  h("span", { class: "msync-key-tag" }, `#${item.syncKey.slice(-6)}`),
                ),
              ),
              h(
                "div",
                { class: "msync-card-actions" },
                button(
                  "解绑",
                  async () => {
                    const sure = await confirmDialog({
                      title: `解除「${item.name}」的跨设备同步？`,
                      message: "解除后本机与远端不再同步此对象的记忆，本机已有记忆与画像会完整保留。",
                      confirmText: "确认解绑",
                      danger: true,
                    });
                    if (!sure) return;
                    await post("scope/unbind", { scopeType: item.scopeType, localScopeId: item.id });
                    toast("已解除绑定");
                    await refresh();
                  },
                  "small",
                ),
              ),
            );
          }),
        ),
      ),
    );
  }

  // 2. 远端待匹配（中转已有槽位，本机尚未绑定）
  if (fRemote.length) {
    blocks.push(
      h(
        "div",
        { class: "msync-block" },
        h(
          "div",
          { class: "msync-block-title" },
          "远端待匹配",
          h("span", { class: "msync-count is-accent" }, String(fRemote.length)),
        ),
        h(
          "div",
          { class: "msync-list" },
          ...fRemote.map((slot) => {
            const sameTypeLocals = unboundLocal.filter((x) => x.scopeType === slot.scopeType);
            const matchIds = new Set((slot.nameMatches || []).map((m) => m.id));
            const sortedLocals = [...sameTypeLocals].sort((a, b) => Number(matchIds.has(b.id)) - Number(matchIds.has(a.id)));
            const typeLabel = slot.scopeType === "bot" ? "Bot" : "群组";
            const select = h(
              "select",
              {
                class: "msync-select",
                "aria-label": `选择要与远端${typeLabel}「${slot.name}」匹配的本机${typeLabel}`,
                disabled: sortedLocals.length === 0,
              },
              h(
                "option",
                { value: "", selected: true },
                sortedLocals.length ? `匹配到本机${typeLabel}…` : `本机无未绑定${typeLabel}`,
              ),
              ...sortedLocals.map((local) =>
                h(
                  "option",
                  { value: local.id },
                  `${matchIds.has(local.id) ? "★ 同名 · " : ""}${local.name}（${local.itemCount} 条）`,
                ),
              ),
            );

            const bindBtn = button(
              "绑定",
              async () => {
                if (!select.value) return;
                await post("scope/bind", {
                  scopeType: slot.scopeType,
                  localScopeId: select.value,
                  syncKey: slot.syncKey,
                });
                toast(`已匹配绑定「${slot.name}」`);
                await refresh();
              },
              "small primary",
            );
            bindBtn.disabled = true;
            select.onchange = () => {
              bindBtn.disabled = !select.value;
            };

            const createBtn = button(
              "新建并绑定",
              async () => {
                const res = await post("scope/create", { syncKey: slot.syncKey });
                toast(`已新建并绑定「${res.name || slot.name}」`);
                await refresh();
              },
              sortedLocals.length === 0 ? "small primary" : "small",
            );

            const actionBar =
              sortedLocals.length > 0
                ? h("div", { class: "msync-bind-bar" }, select, h("div", { class: "msync-bind-btns" }, bindBtn, createBtn))
                : h(
                    "div",
                    { class: "msync-bind-bar is-create-only" },
                    h("span", { class: "msync-no-local" }, `本机暂无未绑定${typeLabel}`),
                    createBtn,
                  );

            const metaSub = slot.scopeType === "bot" ? slot.meta?.description : slot.meta?.title;

            return h(
              "div",
              { class: "msync-card is-remote", "data-sync-key": slot.syncKey },
              h(
                "div",
                { class: "msync-card-main" },
                h(
                  "div",
                  { class: "msync-card-top" },
                  scopeBadge(slot.scopeType),
                  h("span", { class: "msync-name" }, slot.name),
                  statsPills(slot.itemCount, slot.hasProfile),
                  matchIds.size > 0 ? h("span", { class: "msync-match-cue" }, "本机有同名") : null,
                ),
                metaSub ? h("div", { class: "msync-desc" }, metaSub) : null,
              ),
              actionBar,
            );
          }),
        ),
      ),
    );
  }

  // 3. 本机未开启同步
  if (fLocal.length) {
    blocks.push(
      h(
        "div",
        { class: "msync-block" },
        h("div", { class: "msync-block-title" }, "本机未开启", h("span", { class: "msync-count" }, String(fLocal.length))),
        h(
          "div",
          { class: "msync-list" },
          ...fLocal.map((item) =>
            h(
              "div",
              { class: "msync-card is-local", "data-local-id": item.id },
              h(
                "div",
                { class: "msync-card-main" },
                h(
                  "div",
                  { class: "msync-card-top" },
                  scopeBadge(item.scopeType),
                  h("span", { class: "msync-name" }, item.name),
                  statsPills(item.itemCount, item.hasProfile),
                ),
                item.subtitle ? h("div", { class: "msync-desc" }, item.subtitle) : null,
              ),
              h(
                "div",
                { class: "msync-card-actions" },
                button(
                  "开启同步",
                  async () => {
                    await post("scope/publish", { scopeType: item.scopeType, localScopeId: item.id });
                    toast(`已开启「${item.name}」的跨设备同步`);
                    await refresh();
                  },
                  "small",
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  if (!fBound.length && !fRemote.length && !fLocal.length) {
    blocks.push(h("div", { class: "mem-empty-inline" }, "暂无可同步的 Bot 或群组"));
  }

  return h("div", { class: "sync-group msync-section" }, ...blocks);
}

async function renderSync(body, preferredLink, viewState) {
  const refresh = () => renderSync(body, preferredLink, viewState);
  try {
    const state = await api(path);
    const parts = [];
    const group = (...children) => parts.push(h("div", { class: "sync-group" }, ...children));

    if (state.mode !== "off") {
      const isClient = state.mode === "client";
      const scopes = state.scopes || { localBots: [], localChannels: [], remoteSlots: [] };
      const boundBots = (scopes.localBots || []).filter((b) => b.syncKey).length;
      const boundChannels = (scopes.localChannels || []).filter((c) => c.syncKey).length;
      const pendingMatch = (scopes.remoteSlots || []).filter((s) => !s.boundLocalId).length;

      group(
        h("h4", {}, isClient ? `已通过通道同步${state.linkName ? `（${state.linkName}）` : ""}` : "本实例作为中转"),
        isClient && state.url ? h("div", { class: "msync-url" }, state.url) : null,
        h(
          "div",
          { class: "link-badges" },
          h("span", { class: "link-badge active" }, "个人记忆"),
          h(
            "span",
            { class: `link-badge${state.v2Supported !== false ? " active" : ""}` },
            state.v2Supported !== false ? "L2 综合画像" : "中转待升级",
          ),
          boundBots > 0 ? h("span", { class: "link-badge active" }, `Bot ${boundBots}`) : null,
          boundChannels > 0 ? h("span", { class: "link-badge active" }, `群组 ${boundChannels}`) : null,
          pendingMatch > 0 ? h("span", { class: "link-badge msync-badge-accent" }, `待匹配 ${pendingMatch}`) : null,
        ),
        hint(
          `最近同步 ${state.lastSync ? relTime(state.lastSync) : "尚未完成"} · 待发送 ${state.pending} · 冲突 ${state.conflicts.length}` +
            (isClient ? "" : ` · 已接入实例 ${state.peers.length}`),
        ),
        state.error ? h("div", { class: "error-text", role: "alert" }, state.error) : null,
        row(
          button(
            "立即同步",
            async () => {
              try {
                await post("now");
              } finally {
                await refresh();
              }
            },
            "primary",
          ),
          button(isClient ? "管理实例通道" : "管理配对码与接入实例", () => goLinks(isClient ? "outbound" : "inbound")),
          button(
            "重置同步模式",
            async () => {
              const sure = await confirmDialog({
                title: "重置同步模式？",
                message: isClient
                  ? "将停止记忆同步并清除本地同步进度与绑定关系，本机记忆、画像和聊天记录不会删除，「实例通道」里的通道与服务令牌也会保留。"
                  : "将退出记忆中转模式并清除同步进度与绑定关系，本机记忆、画像和聊天记录不会删除，「实例通道」里已配对的实例通道会保留。",
                confirmText: "重置",
                danger: true,
              });
              if (!sure) return;
              await post("reset");
              toast("已重置同步模式");
              await refresh();
            },
            "danger",
          ),
        ),
      );

      parts.push(renderScopeSection(state, viewState, refresh));

      if (!isClient && state.peers.length) {
        group(
          h("h4", {}, "已授权记忆同步的连入实例"),
          ...state.peers.map((peer) =>
            h(
              "div",
              { class: "list-item memory-item" },
              h(
                "div",
                { class: "grow" },
                h("div", { class: "t" }, peer.name ? `${peer.name}（${peer.device.slice(0, 8)}）` : "实例 " + peer.device.slice(0, 8)),
                h("div", { class: "s" }, peer.last_sync ? relTime(peer.last_sync) : "等待首次同步"),
              ),
            ),
          ),
        );
      }
    } else {
      const links = state.availableLinks || [];
      const unauthorized = preferredLink && !links.some((l) => l.id === preferredLink);
      if (unauthorized) {
        group(
          h(
            "p",
            { role: "alert", class: "error-text" },
            "新通道尚未授权记忆同步。请在中转端授权，再回本机测试连通。",
          ),
        );
      }
      if (links.length) {
        const select = h(
          "select",
          { "aria-label": "选择实例通道", required: true },
          unauthorized ? h("option", { value: "", disabled: true, selected: true }, "请另选已授权的通道") : null,
          ...links.map((l) => h("option", { value: l.id, selected: preferredLink === l.id }, `${l.name}（${l.url}）`)),
        );
        group(
          h("h4", {}, "通过实例通道同步"),
          hint("同步个人记忆与 L2 综合画像，开启后可按需手动匹配 Bot 与群组记忆。"),
          form(
            "选择记忆同步通道",
            [field("中转通道", select)],
            "开始同步",
            async () => {
              await post("connect", { linkId: select.value });
              toast("已开始跨实例同步");
              await refresh();
            },
            button("管理实例通道", () => goLinks("outbound")),
          ),
        );
      } else {
        group(
          h("h4", {}, "通过实例通道同步"),
          hint("暂无获准同步记忆的通道。已有通道可在中转端的「实例通道」授权记忆同步，再回本机测试连通。首次连接需先配对。"),
          row(button("前往配置实例通道", () => goLinks("outbound"), "primary")),
        );
      }

      group(
        h("h4", {}, "将本实例作为中转"),
        hint("启用后可承载其他设备的个人记忆、L2 画像以及手动匹配的 Bot / 群组记忆同步。"),
        row(
          button("设为记忆中转", async () => {
            await post("relay");
            toast("已设为记忆同步中转");
            await refresh();
          }),
          button("前往生成配对码", () => goLinks("inbound")),
        ),
      );
    }

    for (const conflict of state.conflicts) {
      const title = conflictTitle(conflict);
      const isProfile = conflict.kind === "profile";
      const draft = h("textarea", { rows: isProfile ? 8 : 3 });
      draft.value = conflict.text || "";
      group(
        h("div", { class: "msync-conflict-head" }, conflictScopeTag(conflict), h("h4", {}, title)),
        form(
          title,
          [
            ...conflict.choices.map((choice) =>
              h(
                "div",
                { class: "list-item memory-item msync-conflict-choice" },
                h("div", { class: "grow memory-text" }, choice),
                button(
                  "选用",
                  () => {
                    draft.value = choice;
                    draft.dispatchEvent(new Event("input", { bubbles: true }));
                  },
                  "small",
                ),
              ),
            ),
            field("合并后的正文", draft),
          ],
          "保存合并结果",
          async () => {
            await post("resolve", {
              gid: conflict.gid,
              choices: conflict.choices,
              text: draft.value,
              version: conflict.version,
              kind: conflict.kind,
            });
            toast("已保存合并结果");
            await refresh();
          },
        ),
      );
    }

    fill(body, ...parts);
  } catch (err) {
    fill(body, h("div", { class: "error-text", role: "alert" }, err.message));
  }
}
