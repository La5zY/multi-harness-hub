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

module.exports = { markupToText, withoutMarkupComments };
