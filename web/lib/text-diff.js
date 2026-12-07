// Pure-JS line-level unified diff generator compatible with web/lib/diff-parse.js & web/views/diff-view.js.

function splitLines(text) {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

function lcsOps(a, b) {
  // Trim common prefix and suffix to keep LCS table small on large notes.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1, endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }

  const ops = [];
  for (let i = 0; i < start; i++) ops.push({ type: "ctx", text: a[i] });

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  if (midA.length * midB.length > 400_000) {
    // Fallback for huge divergent files: show full removal then insertion
    for (const line of midA) ops.push({ type: "del", text: line });
    for (const line of midB) ops.push({ type: "add", text: line });
  } else {
    const m = midA.length, n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) { ops.push({ type: "ctx", text: midA[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: "del", text: midA[i] }); i++; }
      else { ops.push({ type: "add", text: midB[j] }); j++; }
    }
    while (i < m) { ops.push({ type: "del", text: midA[i] }); i++; }
    while (j < n) { ops.push({ type: "add", text: midB[j] }); j++; }
  }

  for (let i = endA + 1; i < a.length; i++) ops.push({ type: "ctx", text: a[i] });
  return ops;
}

/** Build a standard unified diff string between oldText and newText. */
export function createUnifiedDiff(oldText, newText, { context = 3, oldLabel = "旧版本", newLabel = "当前版本" } = {}) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const ops = lcsOps(a, b);
  if (!ops.some(o => o.type !== "ctx")) return "";

  // Annotate 1-based line numbers
  let oldNo = 1, newNo = 1;
  for (const op of ops) {
    op.oldNo = op.type === "add" ? null : oldNo++;
    op.newNo = op.type === "del" ? null : newNo++;
  }

  // Group changes into hunks with surrounding context lines
  const hunks = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].type === "ctx") { idx++; continue; }
    const start = Math.max(0, idx - context);
    let end = idx;
    let ctxRun = 0;
    while (end < ops.length) {
      if (ops[end].type !== "ctx") { ctxRun = 0; end++; }
      else {
        ctxRun++;
        if (ctxRun > context * 2) { end -= context; break; }
        end++;
      }
    }
    const slice = ops.slice(start, Math.min(ops.length, end));
    // Trim trailing context beyond `context`
    let trailing = 0;
    for (let k = slice.length - 1; k >= 0 && slice[k].type === "ctx"; k--) trailing++;
    if (trailing > context) slice.splice(slice.length - (trailing - context));

    const oldStart = slice.find(o => o.oldNo !== null)?.oldNo ?? 1;
    const newStart = slice.find(o => o.newNo !== null)?.newNo ?? 1;
    const oldCount = slice.filter(o => o.type !== "add").length;
    const newCount = slice.filter(o => o.type !== "del").length;
    hunks.push({ oldStart, oldCount, newStart, newCount, lines: slice });
    idx = start + slice.length;
  }

  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`);
    for (const op of h.lines) {
      const prefix = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
      out.push(prefix + op.text);
    }
  }
  return out.join("\n");
}
