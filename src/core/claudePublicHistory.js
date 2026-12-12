// 解析 Claude 对话中的公开消息和工具记录
"use strict";

const { publicAttachment, publicToolInput } = require("./nativePublicHistory");

const SERVICE_ENVELOPE = /^\s*<(?:system-reminder|task-notification|local-command-caveat|command-message|command-name|local-command-stdout|local-command-stderr|teammate-message|tool-use-error)\b/i;

// Claude 在 user 包装内也会保存工具结果；只取公开文本及附件引用。
function blockText(block) {
  if (block?.type === "text" && typeof block.text === "string") {
    return block.text.replace(/<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/gi, "");
  }
  if (["image", "document"].includes(block?.type)) return publicAttachment(block);
  return "";
}

// Native task notifications and compaction records can also carry role=user.
function isClaudeServiceRecord(record) {
  return Boolean(record.isMeta || record.isCompactSummary || record.isApiErrorMessage ||
    record.isVisibleInTranscriptOnly || record.promptSource === "system" ||
    (record.turnOrigin && record.turnOrigin !== "human") ||
    (record.origin?.kind && record.origin.kind !== "human"));
}

// 仅采纳人机消息及工具块，不序列化完整 message 或内部事件。
function normalizeClaudePublicRecord(record, printable = publicToolInput) {
  if (!["assistant", "user"].includes(record?.type) || record.message?.role !== record.type ||
      record.isSidechain || isClaudeServiceRecord(record)) return null;
  const content = record.message.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (!Array.isArray(blocks)) return null;
  const pieces = [];
  for (const block of blocks) {
    if (block?.type === "tool_use" && record.type === "assistant") {
      pieces.push({ label: "Tool call · " + (block.name || "tool"), body: printable(block.input) || "" });
    } else if (block?.type === "tool_result" && record.type === "user") {
      const result = typeof block.content === "string" ? blockText({ type: "text", text: block.content }) :
        Array.isArray(block.content) ? block.content.map(blockText).filter(Boolean).join("\n") : "";
      pieces.push({ label: "Tool result", body: result });
    } else {
      const body = blockText(block);
      if (body && !(record.type === "user" && SERVICE_ENVELOPE.test(body))) {
        pieces.push({ label: record.type === "user" ? "User" : "Assistant", body });
      }
    }
  }
  if (!pieces.length) return null;
  const label = pieces.length === 1 ? pieces[0].label : record.type === "user" ? "User" : "Assistant";
  const body = pieces.map(p => p.label === label ? p.body : p.label + "\n" + p.body).join("\n\n");
  return { label, body, timestamp: typeof record.timestamp === "string" ? record.timestamp : "" };
}

module.exports = { isClaudeServiceRecord, normalizeClaudePublicRecord };
