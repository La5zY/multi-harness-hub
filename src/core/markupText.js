// 从标记文本中提取新闻正文和文件摘要
"use strict";

// 摘要可能只读取文件头部；没有结束的注释也应截在片段末尾，分隔两侧的文字。
function withoutMarkupComments(text) {
  return text.replace(/<!--[\s\S]*?(?:--!?>|$)/g, " ");
}

const summaryOmissions = new Set(["script", "style", "figure"]);
const articleOmissions = new Set([...summaryOmissions, "nav", "header", "footer", "aside", "noscript", "svg", "form", "button"]);

// 提取可读的纯文本。属性中的引号、原始脚本和嵌套的非正文区域均由各自的边界结束。
function markupToText(source, article = false) {
  const omit = article ? articleOmissions : summaryOmissions;
  const hidden = [];
  const parts = [];
  const tag = /<\/?([a-z][a-z0-9:.-]*)(?=[\s/>])/iy;
  const rawEnd = { script: /<\/script(?=[\s/>])/gi, style: /<\/style(?=[\s/>])/gi };
  let cursor = 0;
  while (cursor < source.length) {
    const start = source.indexOf("<", cursor);
    if (!hidden.length) parts.push(source.slice(cursor, start < 0 ? source.length : start));
    if (start < 0) break;
    if (source.startsWith("<!--", start)) {
      const end = /--!?>/g;
      end.lastIndex = start + 4;
      if (!end.exec(source)) break;
      cursor = end.lastIndex;
      parts.push(" ");
      continue;
    }
    tag.lastIndex = start;
    const match = tag.exec(source);
    const declaration = source[start + 1] === "!" || source[start + 1] === "?";
    if (!match && !declaration) {
      if (!hidden.length) parts.push("<");
      cursor = start + 1;
      continue;
    }
    let quote = "";
    let end = match ? tag.lastIndex : start + 2;
    for (; end < source.length; end++) {
      const ch = source[end];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === ">") break;
    }
    cursor = end + 1;
    if (end === source.length) break;
    const name = match?.[1].toLowerCase();
    if (omit.has(name)) {
      if (source[start + 1] === "/") {
        const index = hidden.lastIndexOf(name);
        if (index >= 0) hidden.length = index;
      } else if (name === "script" || name === "style") {
        const close = rawEnd[name];
        close.lastIndex = cursor;
        const closingTag = close.exec(source);
        cursor = closingTag ? closingTag.index : source.length;
      } else if (source[end - 1] !== "/") hidden.push(name);
    }
    if (!hidden.length) parts.push(" ");
  }
  return parts.join("");
}

// 统一剥离三家模型运行期混入正文或思维链的内部引用与系统信封标签（严格避开围栏代码块与代码泛型如 Promise<Result>）
function stripVendorInternalMarkup(raw, { convertCodexFileCitations = true, unwrapVoiceTranscript = true } = {}) {
  if (typeof raw !== "string" || !raw) return "";

  // 将围栏代码块暂存，防止误删技术文档或代码片段中讨论标签的原文
  const codeBlocks = [];
  let text = raw.replace(/```[\s\S]*?(?:```|$)/g, (block) => {
    const idx = codeBlocks.push(block) - 1;
    return `\u0000MHH_CODE_BLOCK_${idx}\u0000`;
  });

  if (unwrapVoiceTranscript && text.includes("<voice_instructions>")) {
    text = text.replace(/<voice_instructions\b[^>]*>[\s\S]*?(?:<\/voice_instructions>|$)/gi, "");
  }
  if (unwrapVoiceTranscript && text.includes("<talker_agent_context>")) {
    text = text.replace(/<talker_agent_context\b[^>]*>([\s\S]*?)(?:<\/talker_agent_context>|$)/gi, (_all, inner) => {
      const spoken = [];
      for (const line of String(inner || "").split(/\r?\n/)) {
        const um = /\buser:\s*"([^"]+)"/i.exec(line.trim());
        if (um && um[1].trim()) spoken.push(um[1].trim());
      }
      return spoken.join("\n");
    });
  }

  // 1) OpenAI / Codex 记忆溯源引用块（含流式未闭合尾块与孤立闭合标签）与私有区引用控制符
  text = text
    .replace(/<oai-mem-citation\b[^>]*>[\s\S]*?(?:<\/oai-mem-citation>|$)/gi, "")
    .replace(/<\/?oai-mem-citation\b[^>]*>/gi, "")
    .replace(/\ue200[\s\S]*?\ue201/g, "");

  // 2) Codex 内联文件引用指令 `:codex-file-citation{path="/abs/file" ...}` -> 标准可点击 Markdown 文件链接
  if (convertCodexFileCitations && text.includes(":codex-file-citation{")) {
    text = text.replace(/:codex-file-citation\{([^}]*)\}/g, (full, attrs) => {
      const pm = /\bpath="([^"]+)"/i.exec(attrs || "");
      if (!pm || !pm[1]) return "";
      const fp = pm[1].trim();
      const base = fp.split(/[\\/]/).filter(Boolean).pop() || fp;
      const uri = fp.startsWith("file://") ? fp : `file://${fp.startsWith("/") ? "" : "/"}${fp}`;
      return `[${base}](${uri})`;
    });
  }

  // 3) 各家已知内部系统信封标签（仅精确匹配已知系统标签名，绝不触碰 Promise<Result> / Vec<T> 等代码泛型）
  text = text
    .replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, "")
    .replace(/<antml:[a-z0-9_:-]+\b[^>]*>[\s\S]*?(?:<\/antml:[a-z0-9_:-]+>|$)/gi, "")
    .replace(/<local-command-(?:caveat|stdout|stderr)\b[^>]*>[\s\S]*?(?:<\/local-command-(?:caveat|stdout|stderr)>|$)/gi, "")
    .replace(
      /<(?:USER_SETTINGS_CHANGE|ADDITIONAL_METADATA|EPHEMERAL_MESSAGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE|environment_context|permissions\s+instructions|collaboration_mode|skills_instructions|app-context|multi_agent_role|multi_agent_mode|model_catalog_change|guardian_[a-z_]+|subagent_notification|turn_aborted)\b[^>]*>[\s\S]*?(?:<\/(?:USER_SETTINGS_CHANGE|ADDITIONAL_METADATA|EPHEMERAL_MESSAGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE|environment_context|permissions\s+instructions|collaboration_mode|skills_instructions|app-context|multi_agent_role|multi_agent_mode|model_catalog_change|guardian_[a-z_]+|subagent_notification|turn_aborted)>|$)/gi,
      ""
    );

  // 还原围栏代码块
  if (codeBlocks.length > 0) {
    text = text.replace(/\u0000MHH_CODE_BLOCK_(\d+)\u0000/g, (_m, idx) => codeBlocks[Number(idx)] ?? "");
  }

  return text.replace(/\n{3,}/g, "\n\n").trim();
}

module.exports = { markupToText, withoutMarkupComments, stripVendorInternalMarkup };
