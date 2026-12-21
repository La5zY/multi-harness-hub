// 统一三家原生历史的路径、公开消息和内容过滤。分页、图片预览和记忆提取均从这里读取。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, isSafeSessionId } = require("./workspacePaths");
const { stripVendorInternalMarkup } = require("./markupText");

// 列表刷新只检查文件名，真正读取时再核验原生目录、文件身份和会话 ID。
function isHistoryFile(file) {
  return typeof file === "string" && path.isAbsolute(file) && path.extname(file) === ".jsonl";
}

function supportsSessionHistory(session) {
  const file = session?.filePath;
  if (!isHistoryFile(file)) return false;
  if (session.harness === "claude") return path.basename(file) === session.id + ".jsonl";
  if (session.harness === "antigravity") return path.basename(file) === "transcript.jsonl";
  return session.harness === "codex";
}

// 只认原生目录下的普通 JSONL，拒绝外部路径或链接替换。
function verifiedTranscript(root, candidate) {
  try {
    const relative = path.relative(root, candidate);
    if (!relative || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return "";
    const absolute = fs.realpathSync(candidate);
    if (absolute !== path.join(fs.realpathSync(root), relative)) return "";
    const stat = fs.statSync(absolute);
    return stat.isFile() && stat.size ? absolute : "";
  } catch {
    return "";
  }
}

// 解析 Claude 项目桶或 Antigravity brain 中的原始历史；仅摘要时返回空。
function resolvePublicHistoryPath(session, baseHome = HOME) {
  const id = session?.id;
  if (!isSafeSessionId(id) || id !== id.trim()) return "";
  if (session.harness === "antigravity") {
    for (const product of ["antigravity", "antigravity-cli"]) {
      const root = path.join(baseHome, ".gemini", product, "brain");
      const file = verifiedTranscript(root, path.join(root, id, ".system_generated", "logs", "transcript.jsonl"));
      if (file) return file;
    }
  } else if (session.harness === "claude") {
    const root = path.join(baseHome, ".claude", "projects");
    const hint = session.filePath;
    if (typeof hint === "string" && path.basename(hint) === id + ".jsonl" &&
        path.dirname(path.dirname(hint)) === root) {
      const file = verifiedTranscript(root, hint);
      if (file) return file;
    }
    try {
      const hits = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory())
        .map(d => verifiedTranscript(root, path.join(root, d.name, id + ".jsonl"))).filter(Boolean);
      if (hits.length === 1) return hits[0];
    } catch {}
  } else if (session.harness === "codex") {
    const root = path.join(baseHome, ".codex", "sessions");
    const hint = session.filePath;
    if (typeof hint === "string" && hint.endsWith(".jsonl") && fs.existsSync(hint)) {
      const file = verifiedTranscript(root, hint);
      if (file) return file;
    }
    try {
      if (fs.existsSync(root)) {
        const years = fs.readdirSync(root).filter(x => /^\d{4}$/.test(x)).sort().reverse();
        const suffix = `-${id}.jsonl`;
        for (const y of years) {
          const yDir = path.join(root, y);
          const months = fs.readdirSync(yDir).filter(x => /^\d{2}$/.test(x)).sort().reverse();
          for (const m of months) {
            const mDir = path.join(yDir, m);
            const days = fs.readdirSync(mDir).filter(x => /^\d{2}$/.test(x)).sort().reverse();
            for (const d of days) {
              const dDir = path.join(mDir, d);
              const match = fs.readdirSync(dDir).find(f => f === `${id}.jsonl` || f.endsWith(suffix));
              if (match) {
                const file = verifiedTranscript(root, path.join(dDir, match));
                if (file) return file;
              }
            }
          }
        }
      }
    } catch {}
  }
  return "";
}

// 从多模态/分段消息数组（text / input_text / output_text）中提取纯文本内容
function extractTextFromContentBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const blk of content) {
    if (!blk || !isPublicHistoryPart(blk)) continue;
    if (typeof blk === "string") {
      parts.push(blk);
    } else if (
      (blk.type === "text" || blk.type === "input_text" || blk.type === "output_text") &&
      typeof blk.text === "string"
    ) {
      parts.push(blk.text);
    }
  }
  return parts.join("\n");
}

// Codex 的日志和 SQLite 记录分别使用 channel 和 phase 标记内部内容。
function isPrivateCodexItem(item) {
  return ["analysis", "summary"].includes(item?.channel) || ["analysis", "summary"].includes(item?.phase);
}

// 原生附件仅显示名字或媒体类型，避免将二进制内容交给 Webview。
function publicAttachment(item) {
  const kind = item?.mime_type || item?.source?.media_type || item?.type || "file";
  const ref = item?.filename || item?.name || item?.uri;
  const reference = typeof ref === "string" && !/^data:/i.test(ref) ? ref : kind;
  return "[Native attachment] " + reference;
}

const CODEX_ATTACHMENT_KEYS = ["images", "local_images", "attachments"];
const ATTACHMENT_TYPES = new Set(["input_image", "output_image", "input_audio", "input_file", "image", "file", "image_url", "localImage", "document"]);
const SECRET_KEY = /authorization|cookie|password|passwd|secret|private[_-]?key|api[_-]?key|access[_-]?(?:key|token)|(?:^|[_-])token$/i;
const INTERNAL_KEY = /^(?:encrypted(?:_.*)?|reasoning(?:_.*)?|internal_chat_message_metadata_passthrough|system|developer|system_prompt|developer_instructions|thinking|redacted_thinking|signature|wireToolInputs)$/i;

// 遮盖公开文本中的常见凭证和内嵌二进制数据，并剥离模型内部引用/系统信封噪音。
function redactHistoryText(text) {
  return stripVendorInternalMarkup(String(text ?? ""))
    .replace(/(^|\n)([ \t]*(?:set-cookie|cookie)\s*:\s*)[^\r\n]*/gi, "$1$2[redacted]")
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.~-]+/gi, "[redacted]")
    .replace(/\b(?:sk-[A-Za-z\d_-]{10,}|gh[pousr]_[A-Za-z\d_]{10,}|github_pat_[A-Za-z\d_]+|AKIA[A-Z0-9]{16}|eyJ[A-Za-z\d_-]+\.eyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+)\b/g, "[redacted]")
    .replace(/((?:\b[A-Za-z\d]{1,64}[_-])?(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&}]+)/gi, "$1[redacted]")
    .replace(/(https?:\/\/)[^/:?\s@#]+:[^/@?\s#]+@/gi, "$1[redacted]@")
    .replace(/data:[\w.+/-]+(?:;[\w=.+/-]+)*;base64,[A-Za-z\d+/=\r\n]+/gi, "[embedded native attachment]");
}

// 从原生附件描述中选取可显示的名称、路径或 ID。
function historyAttachmentLabel(value) {
  if (typeof value === "string") return /^data:/i.test(value) ? "[embedded native attachment]" : redactHistoryText(value);
  return redactHistoryText(value?.filename || value?.name || value?.path || value?.file_id || value?.url || "embedded native attachment");
}

// 记录、消息和内容块都可能单独携带内部标记，不能只检查最外层。
function isPublicHistoryPart(item) {
  return item?.source !== "SYSTEM" && !isPrivateCodexItem(item) && !["system", "developer"].includes(item?.role) &&
    !["reasoning", "analysis", "thinking", "redacted_thinking"].includes(item?.type);
}

// 纯附件提问也占一个轮次。实时事件、SQLite 和分块消息使用同一占位符以匹配镜像记录。
function publicPromptText(content, record) {
  const text = extractTextFromContentBlocks(content);
  if (text.trim()) return text;
  const hasAttachment = CODEX_ATTACHMENT_KEYS.some(key => Array.isArray(record?.[key]) &&
    record[key].some(item => item && isPublicHistoryPart(item))) ||
    (Array.isArray(content) && content.some(b => ATTACHMENT_TYPES.has(b?.type) && isPublicHistoryPart(b)));
  return hasAttachment ? "[Attachment]" : "";
}

// 格式化工具参数和结果，同时过滤嵌套对象中的私密内容。
function formatToolValue(value) {
  if (typeof value === "string") {
    if (/^\s*[{[]/.test(value)) {
      try { return formatToolValue(JSON.parse(value)); } catch { /* ordinary command output */ }
    }
    return redactHistoryText(value);
  }
  if (value == null) return "";
  const result = JSON.stringify(value, (key, val) => {
    if (SECRET_KEY.test(key)) return "[redacted]";
    if (INTERNAL_KEY.test(key)) return undefined;
    if (val && typeof val === "object" && !isPublicHistoryPart(val)) return "[private content omitted]";
    if (val && typeof val === "object" && ["image","input_image","output_image"].includes(val.type)) return "[Native attachment] " + historyAttachmentLabel(val.path || val.file_id || val.image_url || val);
    return typeof val === "string" ? redactHistoryText(val) : val;
  }, 2);
  return result || "";
}

// 一次遍历生成展示正文、去重文本和附件引用，避免重复脱敏或从展示字符串反推附件。
function codexContent(parts) {
  if (!Array.isArray(parts)) {
    const body = formatToolValue(parts);
    return { body, mirror: body, refs: [] };
  }
  const display = [], text = [], refs = [];
  for (const p of parts) {
    if (typeof p === "string" || ["input_text", "output_text", "text"].includes(p?.type)) {
      const value = redactHistoryText(typeof p === "string" ? p : p.text);
      if (value) { display.push(value); text.push(value); }
    } else if (ATTACHMENT_TYPES.has(p?.type)) {
      const ref = historyAttachmentLabel(p.filename || p.path || p.file_id || p.image_url || p.audio_url || p.file_url || p);
      refs.push(ref);
      display.push("[Native attachment] " + ref);
    }
  }
  return { body: display.join("\n"), mirror: text.join("\n"), refs };
}

// 从 Codex 原始事件中提取允许展示的字段，并标记可能重复的镜像消息。
function normalizeCodexPublicRecord(record) {
  const p = record?.payload;
  let label, body, mirror, refs = [];
  if (record.type === "event_msg") {
    label = p.type === "user_message" ? "User" : "Assistant";
    body = redactHistoryText(p.message);
    refs = CODEX_ATTACHMENT_KEYS.flatMap(key => Array.isArray(p[key]) ? p[key] : []).map(historyAttachmentLabel);
    mirror = body;
    if (refs.length) body += "\n" + refs.map((r) => "[Native attachment] " + r).join("\n");
  } else if (record.type === "response_item") {
    if (p.type === "message" && ["user", "assistant"].includes(p.role)) {
      label = p.role === "user" ? "User" : "Assistant";
      ({ body, mirror, refs } = codexContent(p.content));
    } else if (["function_call", "custom_tool_call", "local_shell_call", "web_search_call", "tool_search_call", "image_generation_call"].includes(p.type)) {
      label = "Tool call · " + redactHistoryText(p.name || p.type);
      body = formatToolValue(p.arguments ?? p.input ?? p.action ?? p.revised_prompt);
      if (p.type === "image_generation_call" && p.result) body += "\n[Native attachment] generated image";
    } else if (["function_call_output", "custom_tool_call_output", "tool_search_output"].includes(p.type)) {
      label = "Tool result";
      body = formatToolValue(p.output ?? p.tools);
    } else return null;
  } else return null;
  if (mirror !== undefined && (!body.trim() || /^\s*(?:<environment_context>|<permissions instructions>|<subagent_notification>|# AGENTS\.md instructions\s*\n\s*<INSTRUCTIONS>)/i.test(mirror))) return null;
  if (p.call_id) label += " · " + redactHistoryText(p.call_id);
  return { label, body, timestamp: typeof record.timestamp === "string" ? record.timestamp : "", mirror, refs };
}

const CLAUDE_NOTIFICATION = /^\s*<(?:task-notification|local-command-caveat|local-command-stdout|local-command-stderr|teammate-message|tool-use-error)\b/i;
const COMMAND_ENVELOPE = /^\s*<(?:system-reminder|command-message|command-name)\b/i;

// 通知可能直接存成字符串，也可能是消息中的一个文本块。
function isClaudeNotification(block) {
  return CLAUDE_NOTIFICATION.test(typeof block === "string" ? block : block?.text);
}

// 有的 Claude 版本将通知与问题写进同一消息，只移除通知块，保留图片和手动斜杠命令。
function claudePromptText(content) {
  if (typeof content === "string") return CLAUDE_NOTIFICATION.test(content) ? "" : content;
  if (!Array.isArray(content)) return "";
  return publicPromptText(content.filter(block => !isClaudeNotification(block)));
}

// 辅助任务可能只有一条普通格式的 user 消息。列表和轮次栏使用同一个判断。
function isClaudeHelperPrompt(text) {
  return text.startsWith("Name this chat from the user's first request.") ||
    text.startsWith("Clean up text someone dictated by voice.");
}

// Claude 在 user 包装内也会保存工具结果；只取公开文本及附件引用。
function blockText(block) {
  if (block?.type === "text" && typeof block.text === "string") {
    return stripVendorInternalMarkup(block.text);
  }
  if (["image", "document"].includes(block?.type)) return publicAttachment(block);
  return "";
}

// 自动任务通知和上下文压缩记录也可能使用 user 角色。
function isClaudeServiceRecord(record) {
  const role = record?.message?.role;
  const content = record?.message?.content;
  if (record?.type === "user" && (Array.isArray(content)
    ? content.length && content.every(isClaudeNotification)
    : isClaudeNotification(content))) return true;
  return Boolean(!record || record.isSidechain || (role && record.type && role !== record.type) ||
    !isPublicHistoryPart(record) || !isPublicHistoryPart(record.message) || record.isMeta || record.isCompactSummary || record.isApiErrorMessage ||
    record.isVisibleInTranscriptOnly || record.promptSource === "system" ||
    (record.turnOrigin && record.turnOrigin !== "human") ||
    (record.origin?.kind && record.origin.kind !== "human"));
}

// 仅采纳人机消息及工具块，不序列化完整 message 或内部事件。
function normalizeClaudePublicRecord(record) {
  if (!["assistant", "user"].includes(record?.type) || record.message?.role !== record.type) return null;
  const content = record.message.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) return null;
  const pieces = [];
  for (const block of blocks) {
    if (block?.type === "tool_use" && record.type === "assistant") {
      pieces.push({ label: "Tool call · " + (block.name || "tool"), body: formatToolValue(block.input) || "" });
    } else if (block?.type === "tool_result" && record.type === "user") {
      const result = typeof block.content === "string" ? blockText({ type: "text", text: block.content }) :
        Array.isArray(block.content) ? block.content.map(blockText).filter(Boolean).join("\n") : "";
      pieces.push({ label: "Tool result", body: result });
    } else {
      const body = blockText(block);
      if (body && !(record.type === "user" && (CLAUDE_NOTIFICATION.test(body) || COMMAND_ENVELOPE.test(body)))) {
        pieces.push({ label: record.type === "user" ? "User" : "Assistant", body });
      }
    }
  }
  if (!pieces.length) return null;
  const label = pieces.length === 1 ? pieces[0].label : record.type === "user" ? "User" : "Assistant";
  const body = pieces.map(p => p.label === label ? p.body : p.label + "\n" + p.body).join("\n\n");
  return { label, body, timestamp: typeof record.timestamp === "string" ? record.timestamp : "" };
}

// 兼容不同版本导出的模型答复字段。
function antigravityReplyText(record) {
  if (!isPublicHistoryPart(record) || record?.type !== "PLANNER_RESPONSE" || (record.source && record.source !== "MODEL")) return "";
  return [record.response, record.content, record.text].find(value => typeof value === "string" && value.length) || "";
}

// Antigravity 可能在导出记录时截断字段。保留这个事实，不用摘要补写原文。
function normalizeAntigravityPublicRecord(record) {
  if (!record || !isPublicHistoryPart(record)) return null;
  const pieces = [];
  let label;
  if (record.type === "USER_INPUT" && (!record.source || ["USER","USER_EXPLICIT"].includes(record.source))) {
    const content = record.content || record.text || "";
    if (typeof content !== "string") return null;
    const request = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
    if (!request && /<(?:CONTEXT_SUMMARY|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_REQUEST)>/i.test(content)) return null;
    label = "User";
    const cleanedReq = stripVendorInternalMarkup(request ? request[1] : content);
    if (cleanedReq) pieces.push(cleanedReq);
    if (Array.isArray(record.media)) pieces.push(...record.media.filter(isPublicHistoryPart).map(publicAttachment));
  } else if (record.type === "PLANNER_RESPONSE" && (!record.source || record.source === "MODEL")) {
    label = "Assistant";
    const text = stripVendorInternalMarkup(antigravityReplyText(record));
    if (text) pieces.push(text);
    for (const call of Array.isArray(record.tool_calls) ? record.tool_calls : []) {
      if (typeof call?.name !== "string") continue;
      const callLabel = "Tool call · " + call.name;
      const args = formatToolValue(call.args) || "";
      if (!pieces.length && record.tool_calls.length === 1) {
        label = callLabel;
        pieces.push(args);
      } else pieces.push(callLabel + "\n" + args);
    }
  } else if (record.type === "GENERIC" && typeof record.tool_name === "string" && record.tool_name) {
    label = "Tool · " + record.tool_name;
    if (record.args) pieces.push(formatToolValue(record.args));
    if (typeof record.content === "string") pieces.push(record.content);
  } else return null;
  if (!pieces.length) return null;
  if (Array.isArray(record.truncated_fields) && record.truncated_fields.some(key => ["content","tool_calls","response","text"].includes(key))) {
    pieces.push("[Truncated in native transcript]");
  }
  return { label, body: pieces.join("\n\n"), timestamp: typeof record.created_at === "string" ? record.created_at : "" };
}

// 旧导出可以不带会话 ID。若携带多个字段，所有明确的归属都要一致。
function belongsToHistory(record, id) {
  return (!record.sessionId || record.sessionId === id) &&
    (!record.conversation_id || record.conversation_id === id) &&
    (!record.conversationId || record.conversationId === id);
}

// 历史正文、图片索引和合并记忆共用归属校验和可见范围。记忆只取人机消息的文本。
function publicRecord(source, record, messagesOnly) {
  if (!record || typeof record !== "object" || !isPublicHistoryPart(record)) return null;
  if (!belongsToHistory(record, source.nativeId || source.id)) return null;
  if (source.harness === "claude") {
    const message = record.message;
    if (!message || isClaudeServiceRecord(record)) return null;
    if (!Array.isArray(message.content)) return record;
    const content = message.content.filter(part => isPublicHistoryPart(part) && (!messagesOnly || part?.type === "text"))
      .map(part => part?.type === "tool_result" && Array.isArray(part.content)
        ? { ...part, content: part.content.filter(isPublicHistoryPart) } : part);
    return { ...record, message: { ...message, content } };
  }
  if (source.harness === "antigravity") {
    if (messagesOnly && !["USER_INPUT", "PLANNER_RESPONSE"].includes(record.type)) return null;
    return { ...record,
      media: !messagesOnly && Array.isArray(record.media) ? record.media.filter(isPublicHistoryPart) : [],
      tool_calls: !messagesOnly && Array.isArray(record.tool_calls) ? record.tool_calls.filter(isPublicHistoryPart) : [],
    };
  }
  const p = record.payload;
  if (!p || !isPublicHistoryPart(p)) return null;
  const payload = { ...p };
  if (record.type === "event_msg") {
    if (!["user_message", "agent_message"].includes(p.type)) return null;
    if (typeof p.message !== "string") payload.message = "";
    for (const key of CODEX_ATTACHMENT_KEYS) {
      if (Array.isArray(p[key])) payload[key] = messagesOnly ? [] : p[key].filter(isPublicHistoryPart);
    }
  } else if (record.type === "response_item" && p.type === "message") {
    if (Array.isArray(p.content)) payload.content = p.content.filter(isPublicHistoryPart);
    if (messagesOnly) payload.content = [{ type: "text", text: extractTextFromContentBlocks(payload.content) }];
  } else {
    if (messagesOnly) return null;
    if (Array.isArray(p.output)) payload.output = p.output.filter(isPublicHistoryPart);
  }
  return { ...record, payload };
}

// 同时从过滤后的记录生成文本和图片，保证翻页和按序号预览时所见一致。
function normalizeHistoryEntry(source, raw, { messagesOnly = false, collectImages } = {}) {
  const record = publicRecord(source, raw, messagesOnly);
  if (!record) return null;
  let entry;
  if (source.harness === "claude") {
    entry = normalizeClaudePublicRecord(record);
  } else if (source.harness === "antigravity") {
    entry = normalizeAntigravityPublicRecord(record);
  } else {
    entry = normalizeCodexPublicRecord(record);
  }
  if (!entry || (messagesOnly && !["User", "Assistant"].includes(entry.label))) return null;
  if (source.harness === "claude" || source.harness === "antigravity") {
    entry.body = redactHistoryText(entry.body);
    entry.label = redactHistoryText(entry.label);
  }
  if (!messagesOnly && collectImages) entry.images = collectImages(record, source.harness);
  return entry;
}

module.exports = {
  isHistoryFile, supportsSessionHistory, resolvePublicHistoryPath,
  isPublicHistoryPart, extractTextFromContentBlocks, publicPromptText,
  claudePromptText, isClaudeHelperPrompt, isClaudeServiceRecord, belongsToHistory,
  antigravityReplyText, normalizeAntigravityPublicRecord,
  normalizeHistoryEntry, redactHistoryText, historyAttachmentLabel,
};
