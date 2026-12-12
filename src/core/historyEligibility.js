// 判断原生对话能否加入合并历史
"use strict";

const path = require("node:path");

// Cheap enough for list refreshes. Recheck the native record and transcript when merging.
function supportsSessionHistory(session) {
  const file = session?.filePath;
  if (typeof file !== "string" || !path.isAbsolute(file) || path.extname(file) !== ".jsonl") return false;
  if (session.harness === "claude") return path.basename(file) === session.id + ".jsonl";
  if (session.harness === "antigravity") return path.basename(file) === "transcript.jsonl";
  return session.harness === "codex";
}

module.exports = { supportsSessionHistory };
