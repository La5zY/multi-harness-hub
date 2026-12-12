// 同步 Liquid Glass 样式并判断是否需要重新加载
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { normalizePath } = require("./workspacePaths");
const { atomicWriteTextSync } = require("./fileStore");

// 仅识别专属路径或带原始 Hub 文件头的同名样式，避免覆盖其他 Vibrancy 导入项。
function isHubManagedGlass(rawPath, glassDest, srcGlass) {
  const fp = normalizePath(rawPath);
  if (!fp || path.basename(fp) !== "glass.css") return false;
  if (path.resolve(fp) === glassDest || path.resolve(fp) === srcGlass) return true;
  return fs.existsSync(fp) && /^\/\*\s*\* Apple Liquid Glass × DeepSeek/.test(fs.readFileSync(fp, "utf8"));
}

// 将旧版外部导入更新为仓库内容，保留用户导入顺序和非托管文件。
function syncGlassImports(imports, glassDest, srcGlass) {
  const paths = Array.isArray(imports) ? imports.map(normalizePath) : [];
  const css = fs.readFileSync(srcGlass, "utf8");
  let found = false;
  for (const fp of paths) {
    if (!isHubManagedGlass(fp, glassDest, srcGlass)) continue;
    found = true;
    if (!fs.existsSync(fp) || fs.readFileSync(fp, "utf8") !== css) atomicWriteTextSync(fp, css);
  }
  if (!found) paths.push(glassDest);
  return paths;
}

// 按 Vibrancy 的转义方式封装样式正文，供部署和启动时校验共用。
function wrapGlassStyle(css) {
  return `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>`;
}

// 同一个标记可以跨多个版本。用 Vibrancy 写入的完整序列化样式判断是否已装入本版规则。
function containsGlassStyle(mainTxt, css) {
  return Boolean(mainTxt && css && mainTxt.includes("VSCODE-VIBRANCY-START") &&
    mainTxt.includes(JSON.stringify(wrapGlassStyle(css)).slice(1, -1)));
}

// 更新命令在用户取消或已有任务执行时也可能正常返回，只有重新读到预期内容才记录变更。
async function ensureGlassBundle({ css, theme, readMain, update, recordChange, force = false }) {
  const matches = text => containsGlassStyle(text, css) &&
    (!theme || text.includes(`"theme":${JSON.stringify(theme)}`));
  const current = matches(readMain());
  if (current && !force) return true;
  if (await update() === false || !matches(readMain())) return false;
  if (!current) recordChange();
  return true;
}

// 保留导入顺序，提示失效路径，确保其他有效样式仍可进入 Electron 配置。
function buildGlassBundle(paths, onMissing) {
  let bundle = "";
  for (const fp of paths.map(normalizePath)) {
    if (!fp.endsWith(".css")) continue;
    try {
      bundle += wrapGlassStyle(fs.readFileSync(fp, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      onMissing(fp);
    }
  }
  return bundle;
}

module.exports = { isHubManagedGlass, syncGlassImports, wrapGlassStyle, buildGlassBundle, containsGlassStyle, ensureGlassBundle };
