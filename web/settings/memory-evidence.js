// 记忆证据溯源抽屉：展示某条记忆的元数据、多源原始对话上下文摘录（支持一键跳转）与修改演化历史。
import { fill, h, icon, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { ui } from "../state.js";
import { showConversation } from "../views/layout.js";

const KIND_LABELS = { fact: "事实", preference: "偏好", constraint: "禁区" };
const TIER_LABELS = { core: "核心", active: "活跃", archive: "归档" };
const ACTORS = { user: "你", agent: "AI 助手", auto: "自动整理", system: "系统" };

function fmtDay(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function describeLog(e) {
  const note = e.note ? `（${e.note}）` : "";
  if (e.action === "add") return `新增：${e.newText ?? ""}${note}`;
  if (e.action === "update") return `更新为：${e.newText ?? ""}${e.oldText ? `\n原内容：${e.oldText}` : ""}${note}`;
  if (e.action === "delete") return `移入回收站${note}`;
  if (e.action === "restore") return `从回收站恢复${note}`;
  if (e.action === "tier") {
    return `层级调整：${TIER_LABELS[e.oldTier] ?? e.oldTier} → ${TIER_LABELS[e.newTier] ?? e.newTier}${note}`;
  }
  return `${e.action}${note}`;
}

function evidenceEndpoint(scope, itemId) {
  const id = encodeURIComponent(itemId);
  if (scope.type === "channel") return `/api/channels/${encodeURIComponent(scope.id)}/memories/${id}/evidence`;
  if (scope.type === "bot") return `/api/bots/${encodeURIComponent(scope.id)}/memories/${id}/evidence`;
  return `/api/account/memory/items/${id}/evidence`;
}

/** 打开右侧证据溯源抽屉。scope: { type: 'user'|'bot'|'channel', id?: string, label?: string } */
export function openEvidenceDrawer(scope, itemId) {
  document.querySelector(".mem-drawer-backdrop")?.remove();

  const body = h("div", { class: "mem-drawer-body" }, h("div", { class: "row" }, h("span", { class: "spinner" }), h("span", { class: "muted" }, "正在加载记忆来源与证据…")));
  const closeBtn = h("button", { class: "icon-btn", "aria-label": "关闭", onclick: close }, icon("x"));
  const drawer = h(
    "aside",
    { class: "mem-drawer", role: "dialog", "aria-modal": "true", "aria-label": "记忆来源追溯" },
    h("header", { class: "mem-drawer-head" }, h("h4", {}, "记忆来源追溯"), closeBtn),
    body,
  );
  const backdrop = h(
    "div",
    {
      class: "mem-drawer-backdrop",
      onclick: (e) => {
        if (e.target === backdrop) close();
      },
    },
    drawer,
  );

  function onKey(e) {
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
    }
  }
  function close() {
    document.removeEventListener("keydown", onKey, true);
    backdrop.remove();
  }
  document.addEventListener("keydown", onKey, true);
  document.body.append(backdrop);
  closeBtn.focus();

  void api(evidenceEndpoint(scope, itemId))
    .then((detail) => {
      const it = detail.item;
      const tags = [
        h("span", { class: "mem-badge" }, TIER_LABELS[it.tier] ?? it.tier),
        h("span", { class: `mem-badge kind-${it.kind ?? "fact"}` }, KIND_LABELS[it.kind ?? "fact"] ?? "事实"),
        it.locked || it.source === "user" || it.source === "asked" ? h("span", { class: "mem-badge ok" }, "受保护") : null,
      ].filter(Boolean);

      const itemCard = h(
        "div",
        { class: "mem-drawer-card" },
        h("div", { class: "row", style: { gap: "6px" } }, ...tags, h("span", { class: "grow" }), h("span", { class: "muted" }, it.id)),
        h("div", { class: "mem-drawer-text" }, it.text),
        h(
          "div",
          { class: "muted" },
          [
            `更新于 ${relTime(it.updatedAt)}`,
            it.observedAt ? `发生于 ${fmtDay(it.observedAt).slice(0, 10)}` : "",
            it.validUntil ? `有效期至 ${fmtDay(it.validUntil).slice(0, 10)}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );

      const sources = detail.sources ?? [];
      const sourceNodes =
        sources.length === 0
          ? [h("div", { class: "muted" }, "该条目为手动添加或早期历史记录，暂无关联对话片段。")]
          : sources.map((src) => {
              const jumpTarget = src.kind === "channel" && src.channelId ? `channel/${src.channelId}` : src.convKey;
              const jumpBtn = src.deleted
                ? null
                : h(
                    "button",
                    {
                      class: "btn small",
                      onclick: async () => {
                        close();
                        if (ui.settings && !(await ui.settings.close())) return;
                        showConversation(jumpTarget);
                      },
                    },
                    src.kind === "channel" ? "前往群组" : "前往原对话",
                  );
              const snippetNodes = src.deleted
                ? [h("div", { class: "muted" }, "原对话或群组已删除/归档，出于隐私保护不再展示原话内容。")]
                : src.snippets?.length
                  ? src.snippets.map((sn) =>
                      h(
                        "div",
                        { class: `mem-ev-snippet ${sn.highlight ? "hit" : ""} role-${sn.role}` },
                        h(
                          "div",
                          { class: "mem-ev-snippet-meta" },
                          h("strong", {}, sn.author || (sn.role === "user" ? "用户" : "助手")),
                          h("span", { class: "muted" }, fmtDay(sn.at)),
                        ),
                        h("div", { class: "mem-ev-snippet-text" }, sn.text),
                      ),
                    )
                  : [h("div", { class: "muted" }, src.excerpt || "已关联该对话，但未定位到具体聊天索引片段。")];

              return h(
                "div",
                { class: "mem-drawer-card" },
                h(
                  "div",
                  { class: "row" },
                  h("strong", { class: "grow" }, src.title || src.convKey),
                  h("span", { class: "muted" }, fmtDay(src.at)),
                  jumpBtn,
                ),
                ...snippetNodes,
              );
            });

      const logs = detail.logs ?? [];
      const logNodes =
        logs.length === 0
          ? [h("div", { class: "muted" }, "暂无改动记录。")]
          : logs.map((e) =>
              h(
                "div",
                { class: "mem-ev-log" },
                h("div", { class: "mem-ev-log-text" }, describeLog(e)),
                h("div", { class: "muted" }, `${ACTORS[e.actor] ?? e.actor} · ${fmtDay(e.at)}${e.undoneAt ? " · 已撤销" : ""}`),
              ),
            );

      fill(
        body,
        itemCard,
        h("h5", { class: "mem-drawer-sub" }, `原始对话证据（${sources.length}）`),
        ...sourceNodes,
        h("h5", { class: "mem-drawer-sub" }, `演化历史（${logs.length}）`),
        h("div", { class: "mem-drawer-card" }, ...logNodes),
      );
    })
    .catch((err) => {
      toast(err.message);
      fill(body, h("div", { class: "error-text" }, `加载溯源失败：${err.message}`));
    });
}
