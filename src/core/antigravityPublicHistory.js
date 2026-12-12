// 解析 Antigravity 公开历史中的对话与附件
"use strict";

const { publicAttachment, publicToolInput } = require("./nativePublicHistory");

// Native transcripts use content; older exports use response or text.
function antigravityReplyText(record) {
  if (record?.type !== "PLANNER_RESPONSE" || (record.source && record.source !== "MODEL")) return "";
  return [record.response, record.content, record.text].find(value => typeof value === "string" && value.length) || "";
}

// Antigravity 可能在导出记录时截断字段。保留这个事实，不用摘要补写原文。
function normalizeAntigravityPublicRecord(record, printable = publicToolInput) {
  if (!record || record.source === "SYSTEM") return null;
  const pieces = [];
  let label;
  if (record.type === "USER_INPUT" && (!record.source || ["USER","USER_EXPLICIT"].includes(record.source))) {
    const content = record.content || record.text || "";
    if (typeof content !== "string") return null;
    const request = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
    if (!request && /<(?:CONTEXT_SUMMARY|SYSTEM_MESSAGE|ADDITIONAL_METADATA|USER_REQUEST)>/i.test(content)) return null;
    label = "User";
    if (request || content) pieces.push(request ? request[1] : content);
    if (Array.isArray(record.media)) pieces.push(...record.media.map(publicAttachment));
  } else if (record.type === "PLANNER_RESPONSE" && (!record.source || record.source === "MODEL")) {
    label = "Assistant";
    const text = antigravityReplyText(record);
    if (text) pieces.push(text);
    for (const call of Array.isArray(record.tool_calls) ? record.tool_calls : []) {
      if (typeof call?.name !== "string") continue;
      const callLabel = "Tool call · " + call.name;
      const args = printable(call.args) || "";
      if (!pieces.length && record.tool_calls.length === 1) {
        label = callLabel;
        pieces.push(args);
      } else pieces.push(callLabel + "\n" + args);
    }
  } else if (record.type === "GENERIC" && typeof record.tool_name === "string" && record.tool_name) {
    label = "Tool · " + record.tool_name;
    if (record.args) pieces.push(printable(record.args));
    if (typeof record.content === "string") pieces.push(record.content);
  } else return null;
  if (!pieces.length) return null;
  if (Array.isArray(record.truncated_fields) && record.truncated_fields.some(key => ["content","tool_calls","response","text"].includes(key))) {
    pieces.push("[Truncated in native transcript]");
  }
  return { label, body: pieces.join("\n\n"), timestamp: typeof record.created_at === "string" ? record.created_at : "" };
}

module.exports = { antigravityReplyText, normalizeAntigravityPublicRecord };
