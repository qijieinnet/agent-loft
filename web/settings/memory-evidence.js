// 记忆证据溯源抽屉：展示某条记忆的元数据、多源原始对话上下文摘录（支持一键跳转）与修改演化时间线。
import { fill, h, icon, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { ui } from "../state.js";
import { showConversation } from "../views/layout.js";

const KIND_LABELS = { fact: "事实", preference: "偏好", constraint: "禁区" };
const TIER_LABELS = { core: "核心", active: "活跃", archive: "归档" };
const ACTORS = { user: "你", agent: "AI", auto: "自动", system: "系统" };

function fmtDay(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function describeLog(e) {
  const note = e.note ? ` · ${e.note}` : "";
  if (e.action === "add") return `新增${note}`;
  if (e.action === "update") return `更新${note}`;
  if (e.action === "delete") return `移入回收站${note}`;
  if (e.action === "restore") return `恢复${note}`;
  if (e.action === "tier") {
    return `${TIER_LABELS[e.oldTier] ?? e.oldTier} → ${TIER_LABELS[e.newTier] ?? e.newTier}${note}`;
  }
  return `${e.action}${note}`;
}

function evidenceEndpoint(scope, itemId) {
  const id = encodeURIComponent(itemId);
  if (scope.type === "channel") return `/api/channels/${encodeURIComponent(scope.id)}/memories/${id}/evidence`;
  if (scope.type === "bot") return `/api/bots/${encodeURIComponent(scope.id)}/memories/${id}/evidence`;
  return `/api/account/memory/items/${id}/evidence`;
}

/** 打开右侧证据溯源抽屉 */
export function openEvidenceDrawer(scope, itemId) {
  document.querySelector(".mem-drawer-backdrop")?.remove();

  const body = h(
    "div",
    { class: "mem-drawer-body" },
    h("div", { class: "mem-empty-inline" }, h("span", { class: "spinner" })),
  );
  const closeBtn = h("button", { type: "button", class: "icon-btn", "aria-label": "关闭", onclick: close }, icon("x"));
  const drawer = h(
    "aside",
    { class: "mem-drawer", role: "dialog", "aria-modal": "true", "aria-label": "来源追溯" },
    h("header", { class: "mem-drawer-head" }, h("h4", {}, "来源追溯"), closeBtn),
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
        h("span", { class: "mem-pill" }, TIER_LABELS[it.tier] ?? it.tier),
        it.kind && it.kind !== "fact" ? h("span", { class: `mem-kind-tag kind-${it.kind}` }, KIND_LABELS[it.kind]) : null,
        it.locked || it.source === "user" || it.source === "asked" ? h("span", { class: "status-tag ok" }, "受保护") : null,
      ].filter(Boolean);

      const itemCard = h(
        "div",
        { class: "mem-drawer-card" },
        h("div", { class: "mem-drawer-tags" }, ...tags, h("span", { class: "grow" }), h("span", { class: "mem-id-tag" }, it.id)),
        h("div", { class: "mem-drawer-text" }, it.text),
        h(
          "div",
          { class: "mem-row-meta" },
          [
            relTime(it.updatedAt),
            it.observedAt ? `发生 ${fmtDay(it.observedAt).slice(0, 10)}` : "",
            it.validUntil ? `有效期至 ${fmtDay(it.validUntil).slice(0, 10)}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );

      const sources = detail.sources ?? [];
      const sourceNodes =
        sources.length === 0
          ? [h("div", { class: "mem-empty-inline" }, "暂无关联对话")]
          : sources.map((src) => {
              const jumpTarget = src.kind === "channel" && src.channelId ? `channel/${src.channelId}` : src.convKey;
              const jumpBtn = src.deleted
                ? h("span", { class: "mem-pill" }, "已删除")
                : h(
                    "button",
                    {
                      type: "button",
                      class: "btn small",
                      onclick: async () => {
                        close();
                        if (ui.settings && !(await ui.settings.close())) return;
                        showConversation(jumpTarget);
                      },
                    },
                    src.kind === "channel" ? "打开群组" : "打开对话",
                  );
              const snippetNodes = src.deleted
                ? [h("div", { class: "mem-empty-inline" }, "原对话已删除，内容已隐去")]
                : src.snippets?.length
                  ? src.snippets.map((sn) =>
                      h(
                        "div",
                        { class: `mem-ev-snippet ${sn.highlight ? "hit" : ""}` },
                        h(
                          "div",
                          { class: "mem-ev-snippet-meta" },
                          h("strong", {}, sn.author || (sn.role === "user" ? "你" : "助手")),
                          h("span", { class: "mem-row-meta" }, fmtDay(sn.at)),
                        ),
                        h("div", { class: "mem-ev-snippet-text" }, sn.text),
                      ),
                    )
                  : [h("div", { class: "mem-empty-inline" }, src.excerpt || "已关联此对话")];

              return h(
                "div",
                { class: "mem-drawer-card" },
                h(
                  "div",
                  { class: "mem-drawer-src-head" },
                  h("strong", { class: "grow" }, src.title || src.convKey),
                  jumpBtn,
                ),
                ...snippetNodes,
              );
            });

      const logs = detail.logs ?? [];
      const logNodes =
        logs.length === 0
          ? [h("div", { class: "mem-empty-inline" }, "暂无演化记录")]
          : logs.map((e) =>
              h(
                "div",
                { class: "mem-ev-log" },
                h("div", { class: "mem-ev-log-head" }, h("span", { class: "mem-ev-log-act" }, describeLog(e)), h("span", { class: "mem-row-meta" }, `${ACTORS[e.actor] ?? e.actor} · ${fmtDay(e.at)}${e.undoneAt ? " · 已撤销" : ""}`)),
                e.newText ? h("div", { class: "mem-ev-log-text" }, e.newText) : null,
                e.action === "update" && e.oldText ? h("div", { class: "mem-ev-log-old" }, e.oldText) : null,
              ),
            );

      fill(
        body,
        itemCard,
        h("div", { class: "mem-drawer-section-title" }, h("span", {}, "原始对话"), h("span", { class: "mem-pill" }, String(sources.length))),
        ...sourceNodes,
        h("div", { class: "mem-drawer-section-title" }, h("span", {}, "演化历史"), h("span", { class: "mem-pill" }, String(logs.length))),
        h("div", { class: "mem-drawer-card mem-ev-timeline" }, ...logNodes),
      );
    })
    .catch((err) => {
      toast(err.message);
      fill(body, h("div", { class: "error-text" }, err.message));
    });
}
