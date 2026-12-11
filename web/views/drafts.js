import { createDraftStore } from "../lib/drafts.js";
import { h, ICON, toast } from "../lib/dom.js";
import { scheduleSidebar } from "./sidebar.js";

export let drafts = createDraftStore();

export function initDrafts(userId) {
  drafts.flush();
  drafts.releaseUploads();
  let storage;
  try { storage = window.localStorage; } catch { /* Storage can be disabled. */ }
  drafts = createDraftStore({ userId, storage, onPresenceChange: () => scheduleSidebar() });
}

export function inputDraftState(input) {
  return { text: input.value, selectionStart: input.selectionStart, selectionEnd: input.selectionEnd };
}

export function restoreDraftInput(input, draft) {
  input.value = draft.text ?? "";
  input.setSelectionRange(draft.selectionStart ?? 0, draft.selectionEnd ?? 0);
}

export function draftIndicator(key, active, title) {
  if (!key || active || !drafts.hasDraft(key)) return { title, pill: null };
  const preview = drafts.draftPreview(key);
  const label = preview ? `草稿：${preview}` : "草稿";
  return {
    title: title ? `${title}\n${label}` : label,
    pill: h("span", { class: "draft-pill", role: "img", "aria-label": label, title: label, html: ICON.edit }),
  };
}

export function replaceDraftUpload(key, upload, replacements = []) {
  const list = drafts.getUploads(key);
  const index = list.indexOf(upload);
  if (index < 0) return;
  drafts.setUploads(key, [...list.slice(0, index), ...replacements, ...list.slice(index + 1)]);
}

export async function uploadDraftFiles(key, files, uploadFile, onChange) {
  const entries = files.map((file) => {
    const upload = { name: file.name || "粘贴的图片.png", kind: file.type.startsWith("image/") ? "image" : "file", uploading: true };
    if (upload.kind === "image") upload.url = URL.createObjectURL(file);
    return { file, upload };
  });
  drafts.setUploads(key, [...drafts.getUploads(key), ...entries.map(({ upload }) => upload)]);
  onChange(key);
  for (const { file, upload } of entries) {
    if (!drafts.getUploads(key).includes(upload)) continue;
    try {
      const result = await uploadFile(file, upload.name);
      const ready = { ...result, ...(result.kind === "image" && upload.url ? { url: upload.url } : {}) };
      replaceDraftUpload(key, upload, [ready]);
    } catch (err) {
      replaceDraftUpload(key, upload);
      toast(`${upload.name} 上传失败：${err.message}`);
    }
    onChange(key);
  }
}

