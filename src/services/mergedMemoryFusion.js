// 从多份公开历史中提取、去重并标注记忆来源
"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { setImmediate: yieldToHost } = require("node:timers/promises");
const { isSafeSessionId } = require("../core/workspacePaths");
const { markConflicts } = require("../core/mergedMemory");
const { normalizeHistoryEntry, isHistoryFile } = require("../core/nativePublicHistory");

// 仅在打开合并记忆时按组读取。限制输入总量并公平分给各来源，避免早期长会话挤掉其他人的记录。
const MAX_SOURCES = 64;
const MAX_ITEMS = 192;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_QUOTE = 420;
const KINDS = new Map([
  ["requirement", /^(?:要求|需求|约束|requirements?|constraints?)[：:]\s*/i],
  ["decision", /^(?:决定|决策|已确定|decisions?|decided)[：:]\s*/i],
  ["task", /^(?:待办|任务|下一步|tasks?|todo|next steps?)[：:]\s*/i],
  ["fact", /^(?:事实|现状|facts?)[：:]\s*/i],
  ["proposal", /^(?:建议|提议|方案|proposals?|suggestions?)[：:]\s*/i],
]);

function digest(text) {
  return createHash("sha256").update(text).digest("hex");
}

// 只截取原文，不补写结论。助手的话不能单独成为用户的要求、决策或已验证的事实。
function classify(quote, role) {
  let text = quote.replace(/^(?:[-*•]\s+|\d{1,3}[.)、]\s*|#{1,6}\s+)/u, "").trim();
  text = text.replace(/^\*\*([^*\n]+)\*\*/, "$1");
  let kind;
  for (const [label, pattern] of KINDS) {
    if (pattern.test(text)) {
      kind = label;
      text = text.replace(pattern, "");
      break;
    }
  }
  if (!text) return;
  if (!kind && /^(?:我?建议|可以考虑|推荐|(?:i |we )?(?:suggest|recommend|propose)\b)/i.test(text)) kind = "proposal";
  if (!kind && /^(?:\[ \]|待完成|下一步|todo\b|next step\b)/i.test(text)) kind = "task";
  if (!kind && /^(?:我(?:们)?决定|已决定|确定采用|决定使用|(?:we|i) decided\b)/i.test(text)) kind = "decision";
  if (!kind && /^(?:请|必须|禁止|不要|不得|我要求|需要|please\b|must\b|do not\b|never\b)/i.test(text)) kind = "requirement";
  if (role === "assistant" && kind) kind = "proposal";
  // 只去掉排版、空白和句尾标点，保留大小写、数字、路径、否定词的差异。
  const normalized = text.normalize("NFC").replace(/\s+/g, " ").replace(/[。.]$/u, "");
  if (!normalized) return;
  return { id: digest(normalized), kind: kind || "note", text: shorten(text) };
}

// 先按完整内容计算身份，再截短展示。长段落后半部分变化时不能继承旧选项。
function shorten(text) {
  if (text.length <= MAX_QUOTE) return text;
  return text.slice(0, MAX_QUOTE - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

const ENVELOPE = /<(?:\/)?(?:instructions|environment_context|permissions|system|developer|subagent_|turn_aborted|user_message|send_user_message|collaboration_mode|context_summary|additional_metadata|local-command-|command-|antml:|oai-mem-citation|tool_)/i;
const SENSITIVE = /\[redacted\]|\[embedded native attachment\]|\[native attachment\]|(?:密码|口令|密钥|令牌|access[-_ ]?key|api[-_ ]?key|token|secret|password|authorization|cookie)\s*(?:[:=：]|是|\bis\b)|(?:^|\s)[a-z0-9+/=_-]{100}/i;

// 不将代码围栏、引用块、系统包装、附件清单或凭据当作可继承的内容。
function excerpts(entry) {
  let body = entry.body.split("<oai-mem-citation>", 1)[0];
  if (body.includes("# Files mentioned by the user:")) {
    const heading = /^##\s*My request(?: for Codex)?\s*:\s*/im.exec(body);
    if (!heading) return [];
    body = body.slice(heading.index + heading[0].length);
  }
  if (ENVELOPE.test(body) || /^[ \t]*# AGENTS\.md instructions/im.test(body)) return [];
  const selected = [];
  let fence;
  for (const line of body.split("\n", 120)) {
    const clean = line.trim();
    if (/^(?:~{3}|```)/.test(clean)) {
      if (!fence) fence = clean[0];
      else if (fence === clean[0]) fence = undefined;
      continue;
    }
    if (!clean || fence || clean.startsWith(">") || SENSITIVE.test(clean) || !/[\p{L}\p{N}]/u.test(clean)) continue;
    // 保留原文句子，让同一段里的决定与待办可以独立处理。英文仅在句点后有空格时切分。
    for (const fragment of clean.split(/(?<=[。！？])|(?<=[.!?])\s+/u, 16)) {
      if (/[\p{L}\p{N}]/u.test(fragment)) selected.push(fragment.trim());
      if (selected.length >= 16) return selected;
    }
  }
  return selected;
}

// 同一消息的 Codex 双份记录和同源重复仅保留最近的引用。多来源共享一条内容。
function addItem(items, item) {
  const existing = items.get(item.id);
  if (!existing) return items.set(item.id, item);
  const hasUser = existing.refs.some(ref => ref.role === "user");
  const fromUser = item.refs.some(ref => ref.role === "user");
  for (const ref of item.refs) {
    if (!existing.refs.some(r => r.key === ref.key && r.role === ref.role)) existing.refs.push(ref);
  }
  if ((!hasUser && fromUser) || (hasUser === fromUser && existing.kind === "note")) existing.kind = item.kind;
}

// 用同一个文件描述符读取并核验头尾，避免在日志替换时把新旧会话拼到一起。
async function readRange(handle, start, length) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
    if (!bytesRead) throw Error("Transcript truncated");
    offset += bytesRead;
  }
  return buffer;
}

async function collectSource(source, { byteLimit, itemLimit, signal, warnings }) {
  const { key, filePath } = source;
  if (!isHistoryFile(filePath)) throw Error("No native transcript");
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  const candidates = new Map();
  let report;
  let partial = false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error("Not a transcript");
    const size = stat.size;
    const sample = size > byteLimit;
    const headSize = sample ? Math.floor(byteLimit / 4) : size;
    const head = await readRange(handle, 0, headSize);
    const ranges = [sample ? head.subarray(0, Math.max(0, head.lastIndexOf(10))) : head];
    if (source.harness === "codex") {
      const headerLine = ranges[0].subarray(0, MAX_RECORD_BYTES).toString("utf8").trimStart().split("\n", 1)[0];
      const header = JSON.parse(headerLine);
      if (header?.type !== "session_meta" || header.payload?.id !== source.id) throw Error("Different Codex session");
    }
    if (sample) {
      const tailSize = byteLimit - headSize;
      const tail = await readRange(handle, size - tailSize - 1, tailSize + 1);
      const newline = tail.indexOf(10);
      if (newline >= 0) ranges.unshift(tail.subarray(newline + 1));
      partial = true;
    }

    const native = { ...source, nativeId: source.id };
    let scanned = 0;
    for (const range of ranges) {
      // 按字节倒序逐行读，不为大量空行分配数组，优先保留最近的记录。
      let end = range.length;
      while (end > 0) {
        if (++scanned % 128 === 0) await yieldToHost(undefined, { signal });
        signal?.throwIfAborted();
        if (scanned > 20_000 || candidates.size >= itemLimit * 4) { partial = true; break; }
        const start = range.lastIndexOf(10, end - 1) + 1;
        const row = range.subarray(start, end);
        end = start - 1;
        if (!row.length) continue;
        if (row.length > MAX_RECORD_BYTES) { partial = true; continue; }
        let record;
        try { record = JSON.parse(row.toString("utf8")); }
        catch { partial = true; continue; }
        const entry = normalizeHistoryEntry(native, record, { messagesOnly: true });
        if (!entry) continue;
        const role = entry.label.toLowerCase();
        const timestamp = /^\d{4}-\d\d-\d\dT/.test(entry.timestamp) && entry.timestamp.length <= 40 &&
          Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : "";
        // 只取尾部最近一条公开答复。长日志尾部缺失时不把头部几个月前的答复当作近况。
        const recent = !report && range === ranges[0] && (!sample || ranges.length === 2) &&
          role === "assistant" && ![record, record.payload].some(r => r?.phase === "commentary" || r?.channel === "commentary");
        if (recent) report = { key, timestamp, ids: [] };
        for (const quote of excerpts(entry)) {
          const item = classify(quote, role);
          if (!item) continue;
          if (recent && report.ids.length < Math.min(12, Math.ceil(itemLimit / 2)) &&
              !report.ids.includes(item.id)) report.ids.push(item.id);
          addItem(candidates, { ...item, refs: [{ key, role, timestamp, quote: shorten(quote) }] });
        }
      }
    }
  } finally {
    await handle.close();
  }
  if (partial || candidates.size > itemLimit) warnings.push(key + " · Showing selected excerpts. Some history was skipped or unreadable.");
  if (!candidates.size) warnings.push(key + " · No eligible public messages.");
  // 回执只记录条目 ID，和记忆共用同一份去重、隐藏、编辑、冲突处理结果。
  const priority = item => report?.ids.includes(item.id) ? -1 : Number(item.kind === "note");
  const items = [...candidates.values()].sort((a, b) => priority(a) - priority(b)).slice(0, itemLimit);
  return { items, report };
}

// 只接收宿主解析出的分组成员，不写入项目记忆或原生会话，不向模型发送消息。
async function buildMergedMemory(sources, { signal } = {}) {
  signal?.throwIfAborted();
  if (!Array.isArray(sources) || sources.length < 2) throw TypeError("Merged memory requires at least two conversations.");
  const seen = new Set();
  for (const source of sources) {
    if (!["codex", "claude", "antigravity"].includes(source?.harness) || !isSafeSessionId(source.id) ||
        source.key !== source.harness + ":" + source.id || seen.has(source.key)) throw TypeError("Invalid merged memory member.");
    seen.add(source.key);
  }
  const warnings = [];
  const selected = [sources[0], ...sources.slice(1).slice(1 - MAX_SOURCES)];
  if (selected.length < sources.length) warnings.push("Showing the target and the last " + (MAX_SOURCES - 1) + " added conversations.");
  const limits = {
    byteLimit: Math.min(4 * 1024 * 1024, Math.floor(MAX_BYTES / selected.length)),
    itemLimit: Math.floor(MAX_ITEMS / selected.length),
    signal, warnings,
  };
  const merged = new Map();
  const reports = [];
  for (const source of selected) {
    signal?.throwIfAborted();
    try {
      const { items, report } = await collectSource(source, limits);
      for (const item of items) addItem(merged, item);
      if (report?.ids.length) reports.push(report);
    } catch {
      signal?.throwIfAborted();
      warnings.push(source.key + " · Public history unavailable or ownership could not be verified.");
    }
  }
  signal?.throwIfAborted();
  const items = [...merged.values()];
  markConflicts(items);
  return { items, warnings, reports };
}

module.exports = { buildMergedMemory };
