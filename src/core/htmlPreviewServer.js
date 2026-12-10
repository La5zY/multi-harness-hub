/**
 * 全局文件打开模式分类器与零依赖本地回环 HTML 浏览器静态服务（127.0.0.1）
 * Global file open-mode classifier and zero-dependency loopback HTTP static server for rendered HTML Browser Mode.
 *
 * 为什么需要内置回环 HTTP 服务而不是直接把 HTML 塞进 Webview 字符串：
 * 真实项目里的 HTML（例如带 `fetch('./progress.json')`、ES Module 相对导入、图片字体与锚点路由的看板或报告）
 * 在 `file://` 或裸 `vscode-webview://` 字符串里会因跨域/路径丢失而加载失败；
 * 通过仅绑定本机 `127.0.0.1` 的随机端口按需挂载项目根目录，任何会话（哪怕不在当前 VS Code 打开的工作区内）的 HTML
 * 都能像在真实浏览器里一样完整运行，且严格限制目录越界读取。
 *
 * Why a loopback HTTP server instead of raw `webview.html` string injection:
 * Real HTML dashboards/reports rely on relative `fetch('./data.json')`, ES module imports, stylesheets, and localStorage.
 * Serving their natural project root on `127.0.0.1:<ephemeral-port>` makes any `.html` file from ANY session or folder work
 * identically to Chrome/Safari while enforcing strict directory-containment security.
 */
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { HOME } = require("./workspacePaths");
const { findGitRoot } = require("./gitWorkspace");
const { isBroadUserDirectory } = require("./fileTreeSync");

const HTML_BROWSER_VIEW_TYPE = "harnessHub.htmlBrowserPreview";
const MARKDOWN_PREVIEW_VIEW_TYPE = "vscode.markdown.preview.editor";
const PDF_PREVIEW_VIEW_TYPE = "pdf.preview";

// 全局编辑器关联默认表：保证全 VS Code 任意入口打开 .md 进阅读器、.html 进浏览器模式、.pdf 进 PDF 预览，其余代码文件走标准编辑器
// Canonical global `workbench.editorAssociations` map: Markdown -> Reader, HTML -> Browser Mode, PDF -> PDF Viewer, Code -> Default Editor
const GLOBAL_READER_ASSOCIATIONS = Object.freeze({
  "*.md": MARKDOWN_PREVIEW_VIEW_TYPE,
  "*.markdown": MARKDOWN_PREVIEW_VIEW_TYPE,
  "*.mdx": MARKDOWN_PREVIEW_VIEW_TYPE,
  "*.html": HTML_BROWSER_VIEW_TYPE,
  "*.htm": HTML_BROWSER_VIEW_TYPE,
  "*.pdf": PDF_PREVIEW_VIEW_TYPE,
});

const GLOBAL_MARKDOWN_READER_SETTINGS = Object.freeze({
  "markdown.preview.openMarkdownLinks": "inPreview",
  "markdown.preview.doubleClickToSwitchToEditor": false,
  "markdown.math.enabled": true,
  "markdown.preview.fontSize": 15,
  "markdown.preview.lineHeight": 1.7,
  "livePreview.openPreviewTarget": "Embedded Preview",
  "livePreview.useIntegratedBrowser": true,
});

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
});

// 统一判定任意文件路径在全局规则下应以哪种模式打开：markdown（阅读模式）| html（浏览器模式）| pdf（PDF 阅读器）| code（代码编辑器）
// Classify any file path into its target global viewer mode: "markdown" | "html" | "pdf" | "code"
function classifyFileOpenMode(filePath) {
  const clean = String(filePath || "").trim().toLowerCase();
  if (!clean) return "code";
  if (/\.(?:md|markdown|mdx)$/.test(clean)) return "markdown";
  if (/\.(?:html|htm)$/.test(clean)) return "html";
  if (/\.pdf$/.test(clean)) return "pdf";
  return "code";
}

// 为本地 HTML 文件选定最合适的静态挂载根目录：
// 优先挂载所属 Git 仓库或工作区根目录（让页面里的 `./` 与 `../` 相对资源请求都能正常加载），同时禁止挂载整个主目录或桌面等宽泛目录。
function resolveHtmlServeRoot(filePath, workspaceRoots = [], baseHome = HOME) {
  const absFile = path.resolve(String(filePath || ""));
  const fileDir = path.dirname(absFile);

  const gitRoot = findGitRoot(absFile);
  if (gitRoot && !isBroadUserDirectory(gitRoot, baseHome)) {
    return path.resolve(gitRoot);
  }

  for (const ws of workspaceRoots || []) {
    if (!ws) continue;
    const absWs = path.resolve(ws);
    if (
      (absFile === absWs || absFile.startsWith(absWs + path.sep)) &&
      !isBroadUserDirectory(absWs, baseHome)
    ) {
      return absWs;
    }
  }

  const parentDir = path.dirname(fileDir);
  if (parentDir && parentDir !== fileDir && !isBroadUserDirectory(parentDir, baseHome)) {
    // 如果上一层目录有明显的项目特征文件，就把上一层作为站点根
    const markers = ["pyproject.toml", "package.json", "AGENTS.md", "CLAUDE.md", "README.md", ".vscode"];
    if (markers.some((m) => fs.existsSync(path.join(parentDir, m)))) {
      return parentDir;
    }
  }

  if (isBroadUserDirectory(fileDir, baseHome)) {
    // 当散落 HTML 直接放在用户主目录或桌面等宽泛目录时，仅允许单文件级挂载（通过虚拟单文件锚点或禁止兄弟扫描）
    return absFile;
  }
  return fileDir;
}

// 注入到 HTML 响应末尾的轻量桥接脚本：
// 1. 拦截页面内的 `vscode://file/...` 链接，直接通过 postMessage 交给扩展宿主调用 `openCodeFile`（秒开阅读器/代码编辑器，免除系统协议确认弹窗）；
// 2. 拦截 `target="_blank"` 外链交给系统浏览器打开；
// 3. 响应外层浏览器地址栏的前进 / 后退 / 刷新指令。
// Lightweight bridge script injected before `</body>` so `vscode://file/...` links and toolbar navigation work natively inside VS Code.
const HTML_BRIDGE_SNIPPET = `<script data-hub-html-bridge="1">
(function(){
  if (window.__hubHtmlBridgeInstalled) return;
  window.__hubHtmlBridgeInstalled = true;
  document.addEventListener("click", function(e) {
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    var rawHref = a.getAttribute("href") || "";
    if (/^vscode:\\/\\/file\\//i.test(rawHref)) {
      e.preventDefault();
      e.stopPropagation();
      var p = rawHref.replace(/^vscode:\\/\\/file/i, "");
      try { p = decodeURIComponent(p); } catch (_) {}
      if (!/^\\//.test(p) && !/^[A-Za-z]:/.test(p)) p = "/" + p;
      window.parent.postMessage({ __hubBrowser: true, type: "openLocalFile", filePath: p }, "*");
      return;
    }
    if ((a.target === "_blank" || /^https?:\\/\\//i.test(rawHref)) && /^https?:\\/\\//i.test(a.href) && a.hostname !== "127.0.0.1" && a.hostname !== "localhost") {
      e.preventDefault();
      e.stopPropagation();
      window.parent.postMessage({ __hubBrowser: true, type: "openExternalUrl", url: a.href }, "*");
    }
  }, true);
  window.addEventListener("message", function(ev) {
    var d = ev && ev.data;
    if (!d || !d.__hubBrowserCmd) return;
    if (d.__hubBrowserCmd === "back") history.back();
    else if (d.__hubBrowserCmd === "forward") history.forward();
    else if (d.__hubBrowserCmd === "reload") location.reload();
  });
})();
</script>`;

// 向预览 HTML 尾部注入父子窗口通信桥接脚本（支持前进/后退控制、外链浏览器打开与本地文件联动）
function injectHtmlBridgeSnippet(htmlText) {
  const src = String(htmlText || "");
  if (src.includes('data-hub-html-bridge="1"')) return src;
  const closeBodyIdx = src.toLowerCase().lastIndexOf("</body>");
  if (closeBodyIdx !== -1) {
    return src.slice(0, closeBodyIdx) + HTML_BRIDGE_SNIPPET + src.slice(closeBodyIdx);
  }
  return src + HTML_BRIDGE_SNIPPET;
}

class LoopbackHtmlServer {
  // 初始化仅监听 `127.0.0.1` 随机空闲端口的本地安全 HTML 静态预览服务器
  constructor() {
    this._server = null;
    this._port = 0;
    this._startPromise = null;
    this._disposed = false;
    this._salt = crypto.randomBytes(32);
    // 每个挂载保存授权时的真实路径和文件/目录范围。
    this._mounts = new Map();
  }

  // 获取本地回环预览服务当前监听的端口号（未启动时为 0）
  get port() {
    return this._port;
  }

  // 按需懒启动本地回环 HTTP 服务并返回实际绑定的端口号
  async ensureStarted() {
    if (this._disposed) throw new Error("HTML preview server disposed");
    if (this._port > 0 && this._server) return this._port;
    if (this._startPromise) return this._startPromise;

    this._startPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this._handleRequest(req, res));
      srv.on("error", (err) => {
        this._startPromise = null;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        if (this._disposed) {
          srv.close();
          this._startPromise = null;
          reject(new Error("HTML preview server disposed"));
          return;
        }
        const addr = srv.address();
        this._server = srv;
        this._port = typeof addr === "object" && addr ? addr.port : 0;
        this._startPromise = null;
        resolve(this._port);
      });
    });
    return this._startPromise;
  }

  // 注册目录挂载点并返回对应的本地浏览器 URL（`http://127.0.0.1:<port>/m/<mountId>/<relPath>`）
  // Mount an allowed root folder and return the loopback HTTP URL for the target HTML file
  async buildPreviewUrl(filePath, workspaceRoots = []) {
    const absFile = path.resolve(String(filePath || ""));
    const rootDir = resolveHtmlServeRoot(absFile, workspaceRoots);
    const singleFileMode = rootDir === absFile;
    const realRoot = fs.realpathSync(rootDir);
    const mountId = crypto.createHmac("sha256", this._salt).update(JSON.stringify([rootDir, realRoot, singleFileMode])).digest("hex").slice(0, 32);
    const port = await this.ensureStarted();
    if (this._disposed) throw new Error("HTML preview server disposed");
    this._mounts.set(mountId, { rootDir, realRoot, singleFileMode });
    const rel = singleFileMode
      ? encodeURIComponent(path.basename(absFile))
      : path.relative(rootDir, absFile).split(path.sep).map(encodeURIComponent).join("/");
    const url = `http://127.0.0.1:${port}/m/${mountId}/${rel}`;
    return {
      url,
      port,
      rootDir: singleFileMode ? path.dirname(absFile) : rootDir,
      relPath: singleFileMode ? path.basename(absFile) : path.relative(rootDir, absFile).replace(/\\/g, "/"),
    };
  }

  // 处理预览请求：校验挂载点路径沙箱边界、拦截 `.git`/`.env` 敏感文件并返回静态资源流
  _handleRequest(req, res) {
    let file;
    try {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed");
        return;
      }
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const segs = parsed.pathname.split("/").filter(Boolean);
      if (segs.length < 2 || segs[0] !== "m") {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }

      const mountId = segs[1];
      const mount = this._mounts.get(mountId);
      if (!mount) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Unknown preview mount");
        return;
      }

      const relDecoded = segs
        .slice(2)
        .map((s) => {
          try {
            return decodeURIComponent(s);
          } catch {
            return s;
          }
        })
        .join(path.sep);

      const { rootDir, realRoot, singleFileMode: singleFileMount } = mount;
      let targetPath = singleFileMount
        ? relDecoded === path.basename(rootDir) || !relDecoded
          ? rootDir
          : ""
        : path.resolve(rootDir, relDecoded || "index.html");
      if (!targetPath) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      // 严格校验路径边界与敏感隐藏文件，防止 `..` 或软链逃逸出挂载根目录
      // Enforce strict directory containment, symlink realpath checks, and `.git`/`.env` blocking
      if (!singleFileMount && targetPath !== rootDir && !targetPath.startsWith(rootDir + path.sep)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }

      const relCheck = singleFileMount ? [path.basename(targetPath)] : path.relative(rootDir, targetPath).split(path.sep);
      if (relCheck.some((seg) => seg === ".git" || /^\.env(?:\..+)?$/i.test(seg))) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }

      if (!singleFileMount && fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
        targetPath = path.join(targetPath, "index.html");
      }
      if (!fs.existsSync(targetPath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("File Not Found");
        return;
      }
      const realTarget = fs.realpathSync(targetPath);
      if (singleFileMount ? realTarget !== realRoot : realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      const realRelSegs = singleFileMount ? [path.basename(realTarget)] : path.relative(realRoot, realTarget).split(path.sep);
      if (realRelSegs.some((seg) => seg === ".git" || /^\.env(?:\..+)?$/i.test(seg))) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      // 后续读取共用同一描述符。打开后复核真实路径和文件身份，避免替换时返回另一份内容。
      file = fs.openSync(realTarget, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const opened = fs.fstatSync(file, { bigint: true });
      const current = fs.statSync(realTarget, { bigint: true });
      if (fs.realpathSync(targetPath) !== realTarget || fs.realpathSync(rootDir) !== realRoot ||
          current.dev !== opened.dev || current.ino !== opened.ino) {
        res.writeHead(403);
        res.end("Preview target changed");
        return;
      }
      if (!opened.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("File Not Found");
        return;
      }

      const ext = path.extname(realTarget).toLowerCase();
      const mime = MIME_TYPES[ext] || "application/octet-stream";
      const headers = {
        "Content-Type": mime,
        "Cache-Control": "no-store, no-cache, must-revalidate",
      };

      if (method === "HEAD") {
        res.writeHead(200, headers);
        res.end();
        return;
      }

      if (ext === ".html" || ext === ".htm") {
        const htmlRaw = fs.readFileSync(file, "utf8");
        const bridged = injectHtmlBridgeSnippet(htmlRaw);
        res.writeHead(200, headers);
        res.end(bridged, "utf8");
        return;
      }

      res.writeHead(200, headers);
      const stream = fs.createReadStream(realTarget, { fd: file, autoClose: true });
      file = undefined;
      stream.on("error", () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      res.once("close", () => stream.destroy());
      stream.pipe(res);
    } catch (err) {
      const status = ["ENOENT", "ENOTDIR"].includes(err.code) ? 404 : ["EACCES", "EPERM", "ELOOP"].includes(err.code) ? 403 : 500;
      if (!res.headersSent) res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(http.STATUS_CODES[status]);
    } finally {
      if (file !== undefined) fs.closeSync(file);
    }
  }

  // 清空所有目录挂载点并关闭本地 HTTP 服务器
  dispose() {
    this._disposed = true;
    this._mounts.clear();
    if (this._server) {
      try {
        this._server.close();
        this._server.closeAllConnections?.();
      } catch {}
      this._server = null;
      this._port = 0;
    }
  }
}

module.exports = {
  HTML_BROWSER_VIEW_TYPE,
  MARKDOWN_PREVIEW_VIEW_TYPE,
  PDF_PREVIEW_VIEW_TYPE,
  GLOBAL_READER_ASSOCIATIONS,
  GLOBAL_MARKDOWN_READER_SETTINGS,
  classifyFileOpenMode,
  LoopbackHtmlServer,
};
