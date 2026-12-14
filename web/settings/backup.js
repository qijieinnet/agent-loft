import { fill, h, toast } from "../lib/dom.js";
import { api } from "../lib/api.js";
import { relTime } from "../lib/time.js";
import { confirmDialog, modal } from "../lib/overlay.js";
import { field } from "./common.js";

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(2)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

function defaultConfig(cfg) {
  return {
    enabled: cfg?.enabled !== false,
    includeMemos: cfg?.includeMemos !== false,
    includeMemoTrash: cfg?.includeMemoTrash !== false,
    includeConfig: cfg?.includeConfig !== false,
    includeUploads: cfg?.includeUploads === true,
    allowUnencryptedRemote: cfg?.allowUnencryptedRemote === true,
    hasEncryptionPassword: Boolean(cfg?.hasEncryptionPassword),
    targets: Array.isArray(cfg?.targets) ? cfg.targets : [],
  };
}

function openTargetModal(existing, onSave) {
  const isEdit = Boolean(existing);
  const kind = h(
    "select",
    { class: "input" },
    h("option", { value: "webdav", selected: !existing || existing.kind === "webdav" }, "WebDAV"),
    h("option", { value: "s3", selected: existing?.kind === "s3" }, "S3 / 兼容对象存储"),
  );
  if (isEdit) kind.disabled = true;

  const input = (value = "", placeholder = "", type = "text") =>
    h("input", { class: "input", type, value, placeholder, autocomplete: "off" });

  const nameIn = input(existing?.name || "", "如：群晖 WebDAV / Cloudflare R2");
  const endpointIn = input(existing?.endpoint || "", "https://dav.example.com/dav/backups/", "url");
  const prefixIn = input(existing?.prefix || "", "可选，如 agent-loft-backups");
  const bucketIn = input(existing?.bucket || "", "my-backup-bucket");
  const regionIn = input(existing?.region || "us-east-1", "us-east-1");
  const pathStyleSel = h(
    "select",
    { class: "input" },
    h("option", { value: "auto", selected: !existing?.pathStyle || existing.pathStyle === "auto" }, "自动识别（推荐）"),
    h("option", { value: "path", selected: existing?.pathStyle === "path" }, "Path-Style（MinIO / R2 常用）"),
    h("option", { value: "virtual", selected: existing?.pathStyle === "virtual" }, "Virtual-Host（OSS / COS / AWS）"),
  );
  const userIn = input(existing?.username || "", "");
  const secretIn = input("", existing?.hasSecret ? "留空保持原密钥不变（改地址/账号需重填）" : "", "password");
  const enabledCb = h("input", { type: "checkbox", checked: existing ? existing.enabled !== false : true });
  const pruneCb = h("input", { type: "checkbox", checked: existing ? existing.syncPrune !== false : true });

  const userLabel = h("span", {}, "用户名");
  const secretLabel = h("span", {}, "密码 / 应用专用密码");
  const s3Box = h(
    "div",
    { class: "memo-fields" },
    field("存储桶（Bucket）", bucketIn),
    field("区域（Region）", regionIn),
    field("寻址方式", pathStyleSel),
  );
  const errorEl = h("div", { class: "error-text", role: "alert" });
  const testResultEl = h("div", { class: "muted" });

  const updateKind = () => {
    const isS3 = kind.value === "s3";
    s3Box.hidden = !isS3;
    endpointIn.placeholder = isS3
      ? "兼容存储填端点（如 https://xxx.r2.cloudflarestorage.com），AWS 可留空"
      : "https://nas.example.com/dav/agent-loft/";
    endpointIn.required = !isS3;
    bucketIn.required = isS3;
    userIn.required = isS3;
    secretIn.required = isS3 && !existing?.hasSecret;
    userLabel.textContent = isS3 ? "Access Key ID" : "用户名";
    secretLabel.textContent = isS3 ? "Secret Access Key" : "密码 / 应用专用密码";
  };
  kind.onchange = updateKind;
  updateKind();

  const buildPayload = () => ({
    ...(existing?.id ? { id: existing.id } : {}),
    name: nameIn.value.trim() || (kind.value === "s3" ? "S3 同步" : "WebDAV 同步"),
    kind: kind.value,
    enabled: enabledCb.checked,
    endpoint: endpointIn.value.trim(),
    prefix: prefixIn.value.trim(),
    bucket: bucketIn.value.trim(),
    region: regionIn.value.trim() || "us-east-1",
    pathStyle: pathStyleSel.value,
    username: userIn.value.trim(),
    ...(secretIn.value ? { secret: secretIn.value } : {}),
    syncPrune: pruneCb.checked,
  });

  let busy = false;
  const testBtn = h("button", { class: "btn", type: "button" }, "测试连接");
  const saveBtn = h("button", { class: "btn primary", type: "submit" }, isEdit ? "保存目标" : "添加目标");

  testBtn.onclick = async () => {
    if (busy) return;
    busy = testBtn.disabled = saveBtn.disabled = true;
    errorEl.textContent = "";
    testResultEl.textContent = "正在验证连通性与读写删权限…";
    try {
      const r = await api("/api/system/backup/test", { method: "POST", body: buildPayload() });
      testResultEl.textContent = `连接成功（读写删正常，延迟 ${r.latencyMs} ms，远端已有 ${r.remoteCount} 份备份）`;
    } catch (err) {
      testResultEl.textContent = "";
      errorEl.textContent = err.message;
    } finally {
      busy = testBtn.disabled = saveBtn.disabled = false;
    }
  };

  const form = h(
    "form",
    { class: "modal-body memo-fields" },
    field("显示名称", nameIn),
    field("存储类型", kind),
    field("服务地址", endpointIn),
    field("目录前缀", prefixIn, "可选，备份会写入该子目录下；留空则直接写入根路径。"),
    s3Box,
    h("label", { class: "field" }, userLabel, userIn),
    h("label", { class: "field" }, secretLabel, secretIn),
    h("label", { class: "check-item" }, enabledCb, h("span", {}, "启用自动同步（全量备份完成后自动上传）")),
    h("label", { class: "check-item" }, pruneCb, h("span", {}, "同步清理远端过期备份（仅清理 agent-loft 归档，按 7 天/4 周/12 月保留）")),
    testResultEl,
    errorEl,
    h("div", { class: "row" }, testBtn, saveBtn),
  );

  const close = modal({
    title: isEdit ? `编辑同步目标 · ${existing.name}` : "添加远端同步目标",
    body: form,
    beforeClose: () => !busy,
  });

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = testBtn.disabled = saveBtn.disabled = true;
    errorEl.textContent = "";
    try {
      await onSave(buildPayload());
      close();
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      busy = testBtn.disabled = saveBtn.disabled = false;
    }
  };
}

export function backupSection(initialStatus) {
  const box = h("div", { class: "section", "data-section": "backup" });
  const summaryBox = h("div");
  const optionsBox = h("div", { style: { marginTop: "14px", paddingTop: "12px", borderTop: "1px solid var(--border)" } });
  const targetsBox = h("div", { style: { marginTop: "14px", paddingTop: "12px", borderTop: "1px solid var(--border)" } });
  const filesBox = h("div");
  box.append(summaryBox, optionsBox, targetsBox, filesBox);

  let state = initialStatus || { dir: "", count: 0 };
  let pollTimer = null;

  function schedulePollIfActive() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (!state.running && !state.syncing) return;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (!box.isConnected) return;
      try {
        state = await api("/api/system/backup");
        renderLiveSections();
      } catch {
        // 下次手动操作再刷新
      }
    }, 2500);
  }

  async function saveBackupConfig(patch, successMsg = "备份配置已保存", rerenderOptions = false) {
    state = await api("/api/system/backup/config", { method: "PUT", body: patch });
    renderLiveSections();
    if (rerenderOptions) renderOptionsSection();
    toast(successMsg);
  }

  function renderSummarySection() {
    const b = state;
    const cfg = defaultConfig(b.config);
    const hasEnabledTargets = cfg.targets.some((t) => t.enabled);

    const backupBtn = h(
      "button",
      {
        class: "btn primary",
        disabled: Boolean(b.running),
        onclick: async () => {
          backupBtn.disabled = true;
          try {
            state = await api("/api/system/backup", { method: "POST" });
            renderLiveSections();
            toast(hasEnabledTargets ? "全量备份已完成，正在同步到远端" : "整个实例全量备份已完成");
          } catch (err) {
            toast(err.message);
          } finally {
            backupBtn.disabled = false;
          }
        },
      },
      b.running ? "备份中…" : "现在备份",
    );

    const syncAllBtn = h(
      "button",
      {
        class: "btn",
        disabled: !hasEnabledTargets || !b.last || Boolean(b.syncing),
        onclick: async () => {
          syncAllBtn.disabled = true;
          try {
            const r = await api("/api/system/backup/sync", { method: "POST", body: { force: true } });
            state = r.status;
            renderLiveSections();
            const failed = (r.results || []).filter((x) => !x.ok);
            if (failed.length) toast(`同步失败：${failed[0].error}`, 5000);
            else toast("已同步最新备份到全部启用目标");
          } catch (err) {
            toast(err.message);
          } finally {
            syncAllBtn.disabled = false;
          }
        },
      },
      b.syncing ? "同步中…" : "立即同步",
    );

    const lastSummary = b.last
      ? `上次备份：${relTime(b.last.at)}，共 ${b.count} 份${b.last.size ? `（最新 ${formatSize(b.last.size)}${b.last.encrypted ? " · 已加密" : ""}）` : ""}`
      : `还没有备份（共 ${b.count ?? 0} 份）`;

    const needsEncryptedWarning =
      hasEnabledTargets && !cfg.hasEncryptionPassword && !cfg.allowUnencryptedRemote
        ? h(
            "p",
            { class: "muted", style: { marginTop: "6px", color: "var(--warning, #b45309)" } },
            "提示：远端同步默认要求设置归档加密口令（以保护备份中的配置与密钥）。请先在下方设置加密口令，或勾选允许未加密同步。",
          )
        : null;

    fill(
      summaryBox,
      h("h4", {}, "实例全量备份与云同步"),
      h(
        "p",
        { class: "muted" },
        `每天自动打包 SQLite 数据库、本地备忘录与核心配置到 ${b.dir}，保留最近 7 天、4 周、12 个月。可用 AGENT_LOFT_BACKUP_DIR 指定其他磁盘，使用 agent-loft restore <归档> 一键恢复。`,
      ),
      h("div", { class: "row", style: { flexWrap: "wrap", gap: "8px" } }, backupBtn, syncAllBtn, h("span", { class: "muted" }, lastSummary)),
      b.skippedCount ? h("p", { class: "muted", style: { fontSize: "12px" } }, `最近一次备份跳过了 ${b.skippedCount} 个符号链接或临时文件。`) : null,
      needsEncryptedWarning,
      b.error ? h("p", { class: "error-text" }, b.error.message) : null,
    );
  }

  function renderOptionsSection() {
    const cfg = defaultConfig(state.config);
    const enabledCb = h("input", { type: "checkbox", checked: cfg.enabled });
    const memosCb = h("input", { type: "checkbox", checked: cfg.includeMemos });
    const trashCb = h("input", { type: "checkbox", checked: cfg.includeMemoTrash, disabled: !cfg.includeMemos });
    const configCb = h("input", { type: "checkbox", checked: cfg.includeConfig });
    const uploadsCb = h("input", { type: "checkbox", checked: cfg.includeUploads });
    const allowPlainCb = h("input", { type: "checkbox", checked: cfg.allowUnencryptedRemote });
    memosCb.onchange = () => { trashCb.disabled = !memosCb.checked; };

    const pwdIn = h("input", {
      class: "input",
      type: "password",
      autocomplete: "new-password",
      placeholder: cfg.hasEncryptionPassword ? "已开启 AES-256-GCM 加密，输入新口令可更换" : "推荐设置，至少 6 位（留空则输出明文 .tar.gz）",
    });

    const saveOptsBtn = h(
      "button",
      {
        class: "btn small",
        onclick: async () => {
          saveOptsBtn.disabled = true;
          try {
            const newlyEncrypted = Boolean(pwdIn.value);
            await saveBackupConfig(
              {
                enabled: enabledCb.checked,
                includeMemos: memosCb.checked,
                includeMemoTrash: trashCb.checked,
                includeConfig: configCb.checked,
                includeUploads: uploadsCb.checked,
                allowUnencryptedRemote: allowPlainCb.checked,
                ...(pwdIn.value ? { encryptionPassword: pwdIn.value } : {}),
              },
              newlyEncrypted ? "备份配置已保存（请点击「现在备份」生成加密归档）" : "备份配置已保存",
              true,
            );
          } catch (err) {
            toast(err.message);
          } finally {
            saveOptsBtn.disabled = false;
          }
        },
      },
      "保存备份选项",
    );

    const clearPwdBtn = cfg.hasEncryptionPassword
      ? h(
          "button",
          {
            class: "btn small",
            onclick: async () => {
              const ok = await confirmDialog({
                title: "关闭备份加密",
                message: "清除口令后，后续新生成的备份将不再加密（已生成的加密归档不受影响）。确定清除？",
                confirmText: "清除口令",
              });
              if (!ok) return;
              try {
                await saveBackupConfig({ clearEncryptionPassword: true }, "已关闭备份加密", true);
              } catch (err) {
                toast(err.message);
              }
            },
          },
          "关闭加密",
        )
      : null;

    fill(
      optionsBox,
      h("strong", { style: { fontSize: "13px" } }, "备份内容与加密"),
      h(
        "div",
        { class: "check-list", style: { marginTop: "8px" } },
        h("label", { class: "check-item" }, enabledCb, h("span", {}, "开启每日自动全量备份")),
        h("label", { class: "check-item" }, memosCb, h("span", {}, "包含本地备忘录（笔记正文、图片与笔记库配置）")),
        h("label", { class: "check-item", style: { marginLeft: "20px" } }, trashCb, h("span", {}, "同时备份本地备忘录回收站")),
        h("label", { class: "check-item" }, configCb, h("span", {}, "包含实例核心配置（用户、专家、技能、MCP、定时任务等）")),
        h("label", { class: "check-item" }, uploadsCb, h("span", {}, "包含资料库与上传附件（体积可能较大）")),
        h("label", { class: "check-item" }, allowPlainCb, h("span", {}, "允许未加密归档同步到远端（含配置与密钥，仅建议用于可信私有 NAS）")),
      ),
      h(
        "div",
        { style: { marginTop: "10px", maxWidth: "460px" } },
        field(
          cfg.hasEncryptionPassword ? "归档加密口令（已启用 AES-256-GCM）" : "归档加密口令（推荐）",
          pwdIn,
          "设置后本地与远端归档将自动流式加密为 .tar.gz.enc；请妥善保管口令，忘记后无法恢复。",
        ),
      ),
      h("div", { class: "row", style: { gap: "8px", marginTop: "8px" } }, saveOptsBtn, clearPwdBtn),
    );
  }

  function renderTargetsSection() {
    const b = state;
    const cfg = defaultConfig(b.config);
    const syncMap = b.sync && typeof b.sync === "object" ? b.sync : {};

    const addTargetBtn = h(
      "button",
      {
        class: "btn small",
        onclick: () =>
          openTargetModal(null, async (payload) => {
            const nextTargets = [...cfg.targets.map((t) => ({ ...t })), payload];
            await saveBackupConfig({ targets: nextTargets }, "远端同步目标已添加");
          }),
      },
      "添加 WebDAV / S3",
    );

    const targetCards = cfg.targets.map((t) => {
      const st = syncMap[t.id] || {};
      const statusText = st.lastError
        ? `同步失败：${st.lastError}`
        : st.lastSyncAt
          ? `上次同步：${relTime(st.lastSyncAt)}${st.lastFile ? `（${st.lastFile}）` : ""}${st.remoteCount !== undefined ? ` · 远端 ${st.remoteCount} 份` : ""}`
          : t.enabled
            ? "尚未同步"
            : "已暂停自动同步";

      const testOneBtn = h(
        "button",
        {
          class: "btn small",
          onclick: async () => {
            testOneBtn.disabled = true;
            try {
              const r = await api("/api/system/backup/test", { method: "POST", body: { id: t.id } });
              toast(`${t.name} 连接正常（${r.latencyMs} ms，远端 ${r.remoteCount} 份）`);
            } catch (err) {
              toast(`${t.name} 测试失败：${err.message}`, 5000);
            } finally {
              testOneBtn.disabled = false;
            }
          },
        },
        "测试",
      );

      const syncOneBtn = h(
        "button",
        {
          class: "btn small",
          disabled: !b.last,
          onclick: async () => {
            syncOneBtn.disabled = true;
            try {
              const r = await api("/api/system/backup/sync", { method: "POST", body: { targetId: t.id, force: true } });
              state = r.status;
              renderLiveSections();
              const item = r.results?.[0];
              if (item && !item.ok) toast(`${t.name} 同步失败：${item.error}`, 5000);
              else toast(`已同步到 ${t.name}`);
            } catch (err) {
              toast(err.message);
            } finally {
              syncOneBtn.disabled = false;
            }
          },
        },
        "同步",
      );

      const editBtn = h(
        "button",
        {
          class: "btn small",
          onclick: () =>
            openTargetModal(t, async (payload) => {
              const nextTargets = cfg.targets.map((item) => (item.id === t.id ? payload : { ...item }));
              await saveBackupConfig({ targets: nextTargets }, "远端目标已更新");
            }),
        },
        "编辑",
      );

      const delBtn = h(
        "button",
        {
          class: "btn small danger",
          onclick: async () => {
            const ok = await confirmDialog({
              title: "删除远端同步目标",
              message: `确定移除「${t.name}」吗？不会删除远端网盘中已上传的文件。`,
              confirmText: "移除",
              danger: true,
            });
            if (!ok) return;
            try {
              const nextTargets = cfg.targets.filter((item) => item.id !== t.id).map((item) => ({ ...item }));
              await saveBackupConfig({ targets: nextTargets }, "已移除远端目标");
            } catch (err) {
              toast(err.message);
            }
          },
        },
        "删除",
      );

      const metaLine = [
        t.kind === "s3" ? `S3 · ${t.bucket}` : "WebDAV",
        t.prefix ? `/${t.prefix}` : "",
        t.enabled ? "已启用" : "已停用",
        t.syncPrune ? "自动轮转" : "仅上传",
      ]
        .filter(Boolean)
        .join(" · ");

      return h(
        "div",
        { class: "card", style: { padding: "10px 12px", marginTop: "8px", display: "flex", flexDirection: "column", gap: "6px" } },
        h(
          "div",
          { class: "row", style: { justifyContent: "space-between", flexWrap: "wrap", gap: "6px" } },
          h("div", {}, h("strong", {}, t.name), h("span", { class: "muted", style: { marginLeft: "8px", fontSize: "12px" } }, metaLine)),
          h("div", { class: "row", style: { gap: "6px" } }, testOneBtn, syncOneBtn, editBtn, delBtn),
        ),
        h("div", { class: "muted", style: { fontSize: "12px", wordBreak: "break-all" } }, t.endpoint),
        h("div", { class: st.lastError ? "error-text" : "muted", style: { fontSize: "12px" } }, statusText),
      );
    });

    fill(
      targetsBox,
      h(
        "div",
        { class: "row", style: { justifyContent: "space-between", alignItems: "center" } },
        h("strong", { style: { fontSize: "13px" } }, "WebDAV / S3 远端同步"),
        addTargetBtn,
      ),
      cfg.targets.length
        ? h("div", {}, ...targetCards)
        : h("p", { class: "muted", style: { marginTop: "6px" } }, "尚未配置远端同步。支持同时添加多个 WebDAV（群晖、坚果云、Nextcloud 等）或 S3 兼容存储（AWS S3、Cloudflare R2、MinIO、阿里云 OSS 等）。"),
    );
  }

  function renderFilesSection() {
    const backups = Array.isArray(state.backups) ? state.backups : [];
    if (!backups.length) {
      fill(filesBox);
      return;
    }
    fill(
      filesBox,
      h(
        "details",
        { style: { marginTop: "10px" } },
        h("summary", { class: "muted", style: { cursor: "pointer" } }, `查看本地备份文件（${backups.length} 份）`),
        h(
          "div",
          { style: { marginTop: "8px", display: "flex", flexDirection: "column", gap: "6px" } },
          ...backups.map((item) =>
            h(
              "div",
              { class: "row", style: { justifyContent: "space-between", fontSize: "13px", gap: "8px" } },
              h(
                "span",
                { style: { wordBreak: "break-all" } },
                item.name,
                h(
                  "span",
                  { class: "muted", style: { marginLeft: "8px" } },
                  [
                    item.format === "full" ? "全量" : "仅数据库",
                    item.encrypted ? "已加密" : null,
                    formatSize(item.size),
                    item.at ? relTime(item.at) : null,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                ),
              ),
              h(
                "a",
                {
                  class: "btn small",
                  href: `/api/system/backup/download?name=${encodeURIComponent(item.name)}`,
                  download: item.name,
                },
                "下载",
              ),
            ),
          ),
        ),
      ),
    );
  }

  function renderLiveSections() {
    renderSummarySection();
    renderTargetsSection();
    renderFilesSection();
    schedulePollIfActive();
  }

  renderOptionsSection();
  renderLiveSections();
  return box;
}
