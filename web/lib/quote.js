// 明确标记首行，手写的普通 Markdown 引用仍按原文展示。
export function formatQuote(text, quote) {
  if (!quote?.text?.trim()) return text;
  const author = quote.authorName?.replace(/[\r\n]+/g, " ").trim();
  const lines = quote.text.replace(/\r\n?/g, "\n").split("\n").map(line => "> " + line);
  return ["> 【引用】" + (author ? " " + author : ""), ...lines, "", text].join("\n");
}

export function parseQuote(text) {
  const plain = { text };
  if (!text.startsWith("> 【引用】")) return plain;
  const normalized = text.replace(/\r\n/g, "\n");
  const end = normalized.indexOf("\n\n");
  // 附件消息的正文可以为空，部分引擎会去掉末尾空行。
  const [head, ...lines] = (end < 0 ? normalized : normalized.slice(0, end)).split("\n");
  if (!/^> 【引用】(?: .+)?$/.test(head) || !lines.every(line => line.startsWith("> "))) return plain;
  const excerpt = lines.map(line => line.slice(2)).join("\n");
  if (!excerpt.trim()) return plain;
  const authorName = head.slice("> 【引用】".length).trim();
  return { text: end < 0 ? "" : normalized.slice(end + 2), quote: { text: excerpt, ...(authorName ? { authorName } : {}) } };
}
