"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, isSafeSessionId } = require("./types");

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
  }
  return "";
}

// 原生附件仅显示名字或媒体类型，避免将二进制内容交给 Webview。
function publicAttachment(item) {
  const kind = item?.mime_type || item?.source?.media_type || item?.type || "file";
  const ref = item?.filename || item?.name || item?.uri;
  const reference = typeof ref === "string" && !/^data:/i.test(ref) ? ref : kind;
  return "[Native attachment] " + reference;
}

// 工具的公开参数可能嵌套消息结构；过滤隐藏角色、推理块与凭证字段。
function publicToolInput(value) {
  return JSON.stringify(value, (key, val) => {
    if (/^(?:thinking|redacted_thinking|reasoning|analysis|signature|encrypted_content|system_prompt|developer_instructions|wireToolInputs)$/i.test(key)) return undefined;
    if (/password|secret|api[_-]?key|access[_-]?token|authorization|cookie|private[_-]?key/i.test(key)) return "[redacted]";
    if (val && typeof val === "object" &&
        (["system","developer"].includes(val.role) || ["thinking","redacted_thinking","reasoning"].includes(val.type) ||
         ["analysis","summary"].includes(val.channel))) return undefined;
    return val;
  }, 2) || "";
}

module.exports = { resolvePublicHistoryPath, publicAttachment, publicToolInput };
