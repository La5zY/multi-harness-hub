// 为预览、协作看板和界面模板转义 HTML 文本
"use strict";

// 通用 HTML 转义工具（供 Studio 导出、守护进程看板与 Webview 模板共用，消除多处重复定义）
// Shared HTML entity escaper across Studio exports, Live Room dashboard, and UI templates
function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

module.exports = {
  escapeHtml,
};
