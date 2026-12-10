/**
 * VS Code 内置 HTML 浏览器预览编辑器（CustomReadonlyEditorProvider）
 *
 * 主要功能：
 * 1. 注册为全局 `*.html` / `*.htm` 默认打开方式：从资源管理器、`⌘P` 或聊天会话文件列表点击 `.html` 时直接以网页形式渲染。
 * 2. 顶部提供后退、前进、刷新、复制本地预览地址、切回源码编辑（Edit Code）以及在系统浏览器中打开。
 * 3. 保存 HTML 或同目录的 `.css` / `.js` / `.json` 时自动防抖热刷新。
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const { escapeHtml } = require("../core/htmlEscaping");
const {
  HTML_BROWSER_VIEW_TYPE,
  LoopbackHtmlServer,
} = require("../core/htmlPreviewServer");

class HtmlBrowserEditorProvider {
  // 初始化内置 HTML 预览编辑器：启动本地回环 HTTP 服务并监听保存事件自动热刷新页面
  constructor(bridge) {
    this._bridge = bridge;
    this._server = new LoopbackHtmlServer();
    // Set<{ panel, filePath, rootDir, saveTimer }>
    this._activePanels = new Set();
    this._saveSub = vscode.workspace.onDidSaveTextDocument((doc) => {
      const savedPath = doc?.uri?.fsPath || "";
      if (!savedPath) return;
      for (const entry of this._activePanels) {
        if (
          savedPath === entry.filePath ||
          (entry.rootDir && savedPath.startsWith(entry.rootDir + path.sep))
        ) {
          if (entry.saveTimer) clearTimeout(entry.saveTimer);
          entry.saveTimer = setTimeout(() => {
            entry.saveTimer = null;
            entry.panel.webview.postMessage({ type: "reloadIframe" }).then(undefined, () => {});
          }, 120);
        }
      }
    });
  }

  // 生成指定本地 HTML 文件对应的本地回环 HTTP 地址，供系统外部浏览器直接打开
  async getExternalBrowserUrl(filePath) {
    const wsRoots = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const { url } = await this._server.buildPreviewUrl(filePath, wsRoots);
    return url;
  }

  // 创建 VS Code 自定义只读编辑器所需的轻量文档句柄
  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  // 将本地 HTML 文件渲染进内置预览面板，并挂载地址栏操作与磁盘外部改动热刷新监听
  async resolveCustomEditor(document, webviewPanel) {
    const filePath = document.uri.fsPath;
    const wsRoots = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const { url, port, rootDir, relPath } = await this._server.buildPreviewUrl(filePath, wsRoots);

    webviewPanel.webview.options = {
      enableScripts: true,
      portMapping: [{ webviewPort: port, extensionHostPort: port }],
    };

    const nonce = crypto.randomBytes(16).toString("base64");
    webviewPanel.webview.html = this._buildBrowserHtml({
      webview: webviewPanel.webview,
      nonce,
      url,
      port,
      displayPath: relPath || path.basename(filePath),
      fullPath: filePath,
    });

    const record = { panel: webviewPanel, filePath, rootDir };
    this._activePanels.add(record);

    // 监听磁盘外部修改（例如 AI Agent 在后台重写了该 HTML 文件），自动热刷新预览画面
    // Watch for external disk writes (e.g. an AI agent regenerating the HTML file) and auto-refresh
    let diskWatcher = null;
    let watchTimer = null;
    try {
      const parentDir = path.dirname(filePath);
      const baseName = path.basename(filePath);
      if (fs.existsSync(parentDir)) {
        diskWatcher = fs.watch(parentDir, (_evt, changedName) => {
          if (!changedName || changedName === baseName || /\.(?:css|js|json|html|htm)$/i.test(String(changedName))) {
            if (watchTimer) clearTimeout(watchTimer);
            watchTimer = setTimeout(() => {
              webviewPanel.webview.postMessage({ type: "reloadIframe" }).then(undefined, () => {});
            }, 220);
          }
        });
        diskWatcher.on("error", () => {
          try {
            diskWatcher.close();
          } catch {}
        });
      }
    } catch {}

    const msgSub = webviewPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "editSource") {
        await vscode.commands.executeCommand(
          "vscode.openWith",
          document.uri,
          "default",
          vscode.ViewColumn.One
        );
      } else if (msg.type === "openExternalBrowser") {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      } else if (msg.type === "openLocalFile" && msg.filePath) {
        const targetFp = String(msg.filePath);
        const confirm = await vscode.window.showWarningMessage(
          `Allow HTML preview to open local file "${path.basename(targetFp)}"?`,
          { modal: true },
          "Open File"
        );
        if (confirm === "Open File") {
          await this._bridge.openCodeFile(targetFp);
        }
      } else if (msg.type === "openExternalUrl" && msg.url && /^https?:\/\//i.test(String(msg.url))) {
        const extUrl = String(msg.url);
        const confirm = await vscode.window.showWarningMessage(
          `Allow HTML preview to open external URL "${extUrl.slice(0, 120)}"?`,
          { modal: true },
          "Open URL"
        );
        if (confirm === "Open URL") {
          await vscode.env.openExternal(vscode.Uri.parse(extUrl));
        }
      } else if (msg.type === "copyUrl") {
        await vscode.env.clipboard.writeText(url);
        vscode.window.setStatusBarMessage(`Copied preview URL: ${url}`, 2500);
      }
    });

    // 在自定义 HTML 预览标签页关闭时移除活动面板记录并释放消息订阅
    const cleanupPanel = () => {
      this._activePanels.delete(record);
      try {
        msgSub.dispose();
      } catch {}
      if (record.saveTimer) {
        clearTimeout(record.saveTimer);
        record.saveTimer = null;
      }
      if (watchTimer) clearTimeout(watchTimer);
      if (diskWatcher) {
        try {
          diskWatcher.close();
        } catch {}
        diskWatcher = null;
      }
    };
    record.cleanup = cleanupPanel;

    webviewPanel.onDidDispose(cleanupPanel);
  }

  // 构建内置 HTML 浏览器的顶部导航工具栏（后退/前进/刷新/复制地址/源码编辑/外部浏览器）与沙箱 iframe 页面
  _buildBrowserHtml({ webview, nonce, url, port, displayPath, fullPath }) {
    const safeUrl = escapeHtml(url);
    const jsBaseUrl = JSON.stringify(url);
    const safeDisplay = escapeHtml(displayPath);
    const safeFull = escapeHtml(fullPath);

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http://127.0.0.1:${port} http://localhost:${port}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeDisplay}</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--vscode-editor-background, #151922);
      color: var(--vscode-editor-foreground, #e8eff8);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    .browser-shell {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
    }
    .browser-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 34px;
      padding: 0 10px;
      background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-sideBar-background, #131720));
      border-bottom: 1px solid var(--vscode-editorGroup-border, rgba(128, 128, 128, 0.22));
      flex-shrink: 0;
      user-select: none;
    }
    .nav-btn, .act-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 24px;
      padding: 0 8px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--vscode-foreground);
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
    }
    .nav-btn { width: 26px; padding: 0; font-size: 13px; }
    .nav-btn:hover, .act-btn:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.16));
      border-color: var(--vscode-widget-border, rgba(128, 128, 128, 0.2));
    }
    .act-btn {
      border-color: var(--vscode-widget-border, rgba(128, 128, 128, 0.22));
      background: var(--vscode-input-background, rgba(128, 128, 128, 0.08));
      white-space: nowrap;
    }
    .addr-pill {
      flex: 1;
      min-width: 0;
      height: 24px;
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 0 10px;
      border-radius: 6px;
      background: var(--vscode-input-background, rgba(128, 128, 128, 0.1));
      border: 1px solid var(--vscode-input-border, rgba(128, 128, 128, 0.2));
      font-size: 11.5px;
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      overflow: hidden;
    }
    .addr-pill:hover {
      border-color: var(--vscode-focusBorder, #3b82f6);
    }
    .addr-badge {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.3px;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(59, 130, 246, 0.16);
      color: var(--vscode-textLink-foreground, #3b82f6);
      flex-shrink: 0;
    }
    .addr-path {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--vscode-foreground);
    }
    .addr-url {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      opacity: 0.65;
      font-size: 11px;
    }
    .viewport {
      flex: 1;
      width: 100%;
      height: 100%;
      border: none;
      background: #ffffff;
    }
  </style>
</head>
<body>
  <div class="browser-shell">
    <div class="browser-bar">
      <button class="nav-btn" id="btn-back" title="Back">←</button>
      <button class="nav-btn" id="btn-fwd" title="Forward">→</button>
      <button class="nav-btn" id="btn-reload" title="Reload Page">↻</button>
      <div class="addr-pill" id="addr-pill" title="Click to copy local HTTP URL (${safeFull})">
        <span class="addr-badge">LIVE HTML</span>
        <span class="addr-path">${safeDisplay}</span>
        <span class="addr-url">${safeUrl}</span>
      </div>
      <button class="act-btn" id="btn-source" title="Open raw HTML file in VS Code Code Editor">&lt;/&gt; Edit Code</button>
      <button class="act-btn" id="btn-ext" title="Open in External System Browser">Browser ↗</button>
    </div>
    <iframe
      id="preview-frame"
      class="viewport"
      src="${safeUrl}"
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
    ></iframe>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const baseUrl = ${jsBaseUrl};
    const frame = document.getElementById("preview-frame");
    // 向内嵌预览 iframe 发送前进/后退导航指令
    const sendFrameCmd = (cmd) => {
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ __hubBrowserCmd: cmd }, "*");
      }
    };
    document.getElementById("btn-back").addEventListener("click", () => sendFrameCmd("back"));
    document.getElementById("btn-fwd").addEventListener("click", () => sendFrameCmd("forward"));
    document.getElementById("btn-reload").addEventListener("click", () => {
      frame.src = baseUrl + (baseUrl.includes("?") ? "&" : "?") + "_t=" + Date.now();
    });
    document.getElementById("addr-pill").addEventListener("click", () => {
      vscode.postMessage({ type: "copyUrl" });
    });
    document.getElementById("btn-source").addEventListener("click", () => {
      vscode.postMessage({ type: "editSource" });
    });
    document.getElementById("btn-ext").addEventListener("click", () => {
      vscode.postMessage({ type: "openExternalBrowser" });
    });
    window.addEventListener("message", (ev) => {
      const d = ev && ev.data;
      if (!d) return;
      if (d.type === "reloadIframe") {
        frame.src = baseUrl + (baseUrl.includes("?") ? "&" : "?") + "_t=" + Date.now();
        return;
      }
      if (d.__hubBrowser && (d.type === "openLocalFile" || d.type === "openExternalUrl")) {
        vscode.postMessage({ type: d.type, filePath: d.filePath, url: d.url });
      }
    });
  </script>
</body>
</html>`;
  }

  // 关闭所有已打开的 HTML 预览面板并停止本地回环 HTTP 服务
  dispose() {
    this._saveSub.dispose();
    for (const rec of Array.from(this._activePanels)) {
      if (typeof rec.cleanup === "function") rec.cleanup();
    }
    this._activePanels.clear();
    this._server.dispose();
  }
}

module.exports = {
  HTML_BROWSER_VIEW_TYPE,
  HtmlBrowserEditorProvider,
};
