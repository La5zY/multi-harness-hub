/**
 * Multi-Harness Hub · 嵌入式跨平台 Orca Prism 深度耦合宿主（零外部依赖 · 自动识别 macOS / Windows / Linux）
 *
 * 设计亮点：
 * 1. 直接打包进 `orca-plugin/main.mjs` 的 `trusted-worker` 中，任何用户通过 Orca 插件市场 / Git / 本地目录安装本扩展后，
 *    无需手工跑脚本或配置路径，插件激活时即自动识别当前系统的 Orca `userData` 目录与本地三家 AI 会话库；
 * 2. 与插件内的 `controller` 共享同一内存实例，所有 `workspace.list` / `workspace.open` / `editor.open` /
 *    `terminal.*` 均直走官方 `orca.host.call`（< 1ms 响应，无需派生 CLI 子进程）；
 * 3. 若检测到当前 Orca 未带 `--remote-debugging-port=0` 启动，自动按当前 PID 去重弹出一次原生温和重开确认框，
 *    一键重启并挂载左栏 3D 像素棱镜项目树、中栏真实历史对话/编辑器联动、顶栏 Nexus 胶囊与全局快捷键。
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { querySqliteRows } = require("../../src/core/sqlite");
const { HOME } = require("../../src/core/workspacePaths");
const { atomicWriteTextSync } = require("../../src/core/fileStore");

// 自动探测当前系统上真实生效的 Orca 用户数据目录（兼容大小写 `orca` / `Orca` 与自定义 `--user-data-dir`）
function resolveOrcaUserDataDir(baseHome = HOME, env = process.env) {
  if (env.ORCA_PRISM_USER_DATA_DIR) return env.ORCA_PRISM_USER_DATA_DIR;

  const candidates = [];
  if (process.platform === "darwin") {
    const appSup = path.join(baseHome, "Library", "Application Support");
    candidates.push(path.join(appSup, "orca"), path.join(appSup, "Orca"));
  } else if (process.platform === "win32") {
    const roam = env.APPDATA || path.join(baseHome, "AppData", "Roaming");
    candidates.push(path.join(roam, "orca"), path.join(roam, "Orca"));
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(baseHome, ".config");
    candidates.push(path.join(xdg, "orca"), path.join(xdg, "Orca"));
  }

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "DevToolsActivePort"))) return dir;
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "SingletonLock")) || fs.existsSync(path.join(dir, "Preferences"))) {
      return dir;
    }
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

// 解析 `DevToolsActivePort`（同时兼容同级大小写目录候选）
function readOrcaDevToolsPortInfo(userDataDir, baseHome = HOME) {
  const dirs = userDataDir ? [userDataDir] : [resolveOrcaUserDataDir(baseHome)];
  if (userDataDir) {
    const parent = path.dirname(userDataDir);
    const base = path.basename(userDataDir);
    if (base === "Orca") dirs.unshift(path.join(parent, "orca"));
    else if (base === "orca") dirs.push(path.join(parent, "Orca"));
  }
  for (const d of dirs) {
    const portFile = path.join(d, "DevToolsActivePort");
    if (!fs.existsSync(portFile)) continue;
    try {
      const lines = fs
        .readFileSync(portFile, "utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const port = Number.parseInt(lines[0] || "", 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
      const wsPath = lines[1] && lines[1].startsWith("/") ? lines[1] : "";
      return { port, wsPath, portFile };
    } catch {}
  }
  return null;
}

// 读取本地 Antigravity `nesting_depth > 0` 或 `killed = 1` 的内部子代理前缀，供 Orca 主页无损隐藏 Unknown location 噪音
function collectInternalSubagentPrefixes(baseHome = HOME) {
  const prefixes = new Set();
  const dbCandidates = [
    path.join(baseHome, ".gemini", "antigravity", "conversation_summaries.db"),
    path.join(baseHome, ".gemini", "antigravity-ide", "conversation_summaries.db"),
    path.join(baseHome, ".gemini", "antigravity-cli", "conversation_summaries.db"),
  ];
  for (const dbPath of dbCandidates) {
    if (!fs.existsSync(dbPath)) continue;
    try {
      const rows = querySqliteRows(
        dbPath,
        "SELECT conversation_id FROM conversation_summaries WHERE nesting_depth > 0 OR killed = 1"
      );
      for (const r of rows) {
        const id = String(r?.conversation_id || "").trim().toLowerCase();
        if (id.length >= 8) prefixes.add(id.slice(0, 8));
      }
    } catch {}
  }
  return [...prefixes];
}

// 判断一个 CDP Page Target 是否属于 Orca 主工作台窗口（严格排除插件子 iframe、DevTools 与空白页）
function isOrcaMainWorkbenchTarget(target) {
  if (!target || target.type !== "page") return false;
  const url = String(target.url || "").trim().toLowerCase();
  if (!url) return false;
  if (
    url.startsWith("devtools://") ||
    url.startsWith("about:") ||
    url.startsWith("data:") ||
    url.startsWith("blob:") ||
    url.startsWith("chrome:") ||
    url.startsWith("orca-plugin")
  ) {
    return false;
  }
  return (
    url.includes("/out/renderer/index.html") ||
    url.includes("/out/renderer/space.html") ||
    (url.startsWith("file://") && url.includes("orca"))
  );
}

// 轻量零依赖 CDP WebSocket 客户端
class MinimalCdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.onClose = null;

    ws.addEventListener("message", (evt) => {
      let msg;
      try {
        msg = JSON.parse(typeof evt.data === "string" ? evt.data : String(evt.data));
      } catch {
        return;
      }
      const entry = msg.id && this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result || {});
    });

    const handleClose = () => {
      if (this.closed) return;
      this.closed = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP socket closed"));
      }
      this.pending.clear();
      if (typeof this.onClose === "function") {
        try {
          this.onClose();
        } catch {}
      }
    };
    ws.addEventListener("close", handleClose);
    ws.addEventListener("error", handleClose);
  }

  static connect(wsUrl, timeoutMs = 2500) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {}
        reject(new Error("CDP WebSocket connect timeout"));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      ws.addEventListener(
        "open",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(new MinimalCdpClient(ws));
        },
        { once: true }
      );
      ws.addEventListener(
        "error",
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error("CDP WebSocket connect failed"));
        },
        { once: true }
      );
    });
  }

  send(method, params = {}, sessionId = "", timeoutMs = 5000) {
    if (this.closed) return Promise.reject(new Error("CDP closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timeout`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// 探测当前正在运行但未开启 `--remote-debugging-port` 的裸 Orca 主进程（macOS / Linux）
function detectBareOrcaMainProcessAsync() {
  if (process.platform === "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8", timeout: 2500 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const m = /^(\d+)\s+(.+)$/.exec(line);
        if (!m) continue;
        const pid = Number.parseInt(m[1], 10);
        const cmd = m[2];
        const low = cmd.toLowerCase();
        if (
          low.includes("--type=") ||
          low.includes("orca helper") ||
          low.includes("orca agents") ||
          low.includes("orca-menu-bar") ||
          low.includes("orca-sidecar") ||
          low.includes("orca-terminal-host") ||
          low.includes("crashpad") ||
          low.includes("orcaprism")
        ) {
          continue;
        }
        const macMatch = /^(.+?\/Orca\.app)\/Contents\/MacOS\/Orca(?:\s|$)/i.exec(cmd);
        if (macMatch) {
          if (low.includes("--remote-debugging-port")) return resolve(null);
          return resolve({ pid, appPath: macMatch[1], exePath: cmd.split(/\s+/)[0] });
        }
      }
      resolve(null);
    });
  });
}

// 按裸 PID 去重弹出一次温和重开确认框，确认后由脱离父进程树的独立脚本优雅重开 Orca 并自动附着
function maybePromptAndRelaunchBareOrca({ baseHome = HOME } = {}) {
  if (process.platform !== "darwin") return;
  const stateDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(stateDir, "relaunch-prompt.json");

  void (async () => {
    const bare = await detectBareOrcaMainProcessAsync();
    if (!bare || !bare.pid) return;

    try {
      if (fs.existsSync(stateFile)) {
        const prev = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (Array.isArray(prev?.promptedPids) && prev.promptedPids.includes(bare.pid)) {
          return;
        }
      }
    } catch {}

    let prevPids = [];
    try {
      if (fs.existsSync(stateFile)) {
        const prev = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (Array.isArray(prev?.promptedPids)) prevPids = prev.promptedPids.slice(-20);
      }
    } catch {}
    atomicWriteTextSync(
      stateFile,
      JSON.stringify({ promptedPids: [...prevPids, bare.pid], updatedAt: Date.now() }, null, 2) + "\n",
      { defaultMode: 0o600 }
    );

    const isZh = /^zh/i.test(Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || "");
    const title = "Multi-Harness Hub · Orca";
    const msg = isZh
      ? "检测到当前 Orca 未开启深度耦合端口（--remote-debugging-port=0），左栏项目会话树、3D 像素棱镜高亮条、呼吸灯与中栏历史对话联动尚未挂载。\n\n是否立即温和重开 Orca 以一键激活完整工作台？"
      : "Orca is currently running without --remote-debugging-port=0, so Multi-Harness Hub cannot attach to the Left Sidebar & Center Stage.\n\nGracefully relaunch Orca now to enable full deep workbench coupling?";
    const btnLater = isZh ? "稍后" : "Later";
    const btnNow = isZh ? "立即重开并激活" : "Relaunch Now";

    const appleScript = [
      "on run argv",
      "  set dlg to display dialog (item 1 of argv) with title (item 2 of argv) buttons {(item 3 of argv), (item 4 of argv)} default button (item 4 of argv) with icon note",
      "  return button returned of dlg",
      "end run",
    ].join("\n");

    execFile(
      "/usr/bin/osascript",
      ["-e", appleScript, msg, title, btnLater, btnNow],
      { encoding: "utf8", timeout: 120000 },
      (err, stdout) => {
        if (err || String(stdout || "").trim() !== btnNow) return;
        const relaunchSh = [
          'target_pid="$1"',
          'app_path="$2"',
          "unset ELECTRON_RUN_AS_NODE",
          '/usr/bin/osascript -e \'tell application "Orca" to quit\' >/dev/null 2>&1 || /bin/kill -TERM "$target_pid" >/dev/null 2>&1 || true',
          "i=0",
          'while [ "$i" -lt 80 ]; do',
          '  if ! /bin/kill -0 "$target_pid" 2>/dev/null; then break; fi',
          '  if [ "$i" -eq 8 ]; then /bin/kill -TERM "$target_pid" 2>/dev/null || true; fi',
          "  /bin/sleep 0.15",
          "  i=$((i + 1))",
          "done",
          "/bin/sleep 0.45",
          'exec /usr/bin/open -na "$app_path" --args --remote-debugging-port=0',
        ].join("\n");
        const cleanEnv = { ...process.env };
        delete cleanEnv.ELECTRON_RUN_AS_NODE;
        const child = spawn("/usr/bin/nohup", ["/bin/sh", "-c", relaunchSh, "sh", String(bare.pid), bare.appPath], {
          detached: true,
          stdio: "ignore",
          env: cleanEnv,
        });
        child.unref();
      }
    );
  })();
}

// 定位客户端注入脚本 `orcaPrismClient.js`（同时支持打包在 `orca-plugin/panel/` 内与源码 `orca-prism/` 目录）
function resolveClientScriptPath(pluginDir) {
  const candidates = [
    path.join(pluginDir, "panel", "orcaPrismClient.js"),
    path.resolve(pluginDir, "..", "orca-prism", "orcaPrismClient.js"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

// 定位静态媒体资源目录（同时支持独立发行的 `orca-plugin/media` 与开发仓 `media/`）
function resolveMediaDir(pluginDir) {
  const inPlugin = path.join(pluginDir, "media");
  if (fs.existsSync(inPlugin)) return inPlugin;
  return path.resolve(pluginDir, "..", "media");
}

// 启动嵌入式 127.0.0.1 回环网关与 CDP 深度耦合服务
async function startEmbeddedOrcaPrism({
  controller,
  pluginDir,
  baseHome = HOME,
  userDataDir = "",
  token = "",
  uiCommandToken = "",
  enableSse = true,
  autoAttach = true,
  autoPromptBareOrca = false,
  writePidRecord = false,
  ownerKind = "embedded-plugin",
} = {}) {
  const effectiveUserDataDir = userDataDir || resolveOrcaUserDataDir(baseHome);
  const sessionToken = token || crypto.randomBytes(24).toString("hex");
  const cmdToken = uiCommandToken || crypto.randomBytes(24).toString("hex");
  const sseClients = new Set();

  const broadcastSse = (event, payload) => {
    const packet = `data: ${JSON.stringify({ event, payload })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(packet);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const unsubscribeController =
    typeof controller.subscribeBroadcast === "function"
      ? controller.subscribeBroadcast((event, payload) => broadcastSse(event, payload))
      : null;

  const catalogJson = JSON.stringify(controller.getSidebarCatalog());

  function buildLoopbackWindowOrcaShim({ delegateModalToParent = false } = {}) {
    return `<script>
      (function () {
        const TOKEN = ${JSON.stringify(sessionToken)};
        const ENABLE_SSE = ${JSON.stringify(Boolean(enableSse))};
        window.__HUB_CATALOG__ = ${catalogJson};
        window.__MHH_PARENT_TOKEN__ = TOKEN;
        ${delegateModalToParent ? `window.__MHH_TOP_MODAL_TOKEN__ = TOKEN;` : ""}
        const themeListeners = new Set();
        const pluginListeners = new Map();

        window.addEventListener("message", (ev) => {
          const d = ev.data;
          if (!d || typeof d !== "object" || d.token !== TOKEN) return;
          if (d.type === "mhh:hostTheme" && (d.colorScheme === "light" || d.colorScheme === "dark")) {
            document.documentElement.classList.toggle("light", d.colorScheme === "light");
            document.documentElement.classList.toggle("dark", d.colorScheme === "dark");
            for (const fn of themeListeners) {
              try { fn({ colorScheme: d.colorScheme }); } catch {}
            }
          } else if (d.type === "mhh:forwardedMessages" && Array.isArray(d.messages)) {
            for (const m of d.messages) {
              try { window.__MHH_DISPATCH_HOST_MESSAGE__?.(m); } catch {}
            }
          } else if (d.type === "mhh:switchNexusTab") {
            const btnId = d.tab === "briefing" ? "modeBriefingBtn" : "modeNexusBtn";
            document.getElementById(btnId)?.click();
          }
        });

        if (ENABLE_SSE) {
          try {
            const es = new EventSource("/events?token=" + encodeURIComponent(TOKEN));
            es.onmessage = (ev) => {
              try {
                const pkt = JSON.parse(ev.data);
                const fns = pluginListeners.get(pkt.event) || [];
                for (const fn of fns) fn(pkt.payload);
              } catch {}
            };
          } catch {}
        }

        window.orca = {
          api: { major: 1, minor: 10 },
          locale: navigator.language || "en",
          on(event, fn) {
            if (event === "theme" && typeof fn === "function") themeListeners.add(fn);
            return { dispose() { themeListeners.delete(fn); } };
          },
          shell: {
            async openExternal(url) {
              window.parent?.postMessage({ type: "mhh:openExternal", token: TOKEN, url }, "*");
              return { opened: true };
            }
          },
          plugin: {
            on(event, fn) {
              if (!pluginListeners.has(event)) pluginListeners.set(event, []);
              pluginListeners.get(event).push(fn);
              return { dispose() {} };
            },
            async request(name, input) {
              const resp = await fetch("/rpc", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Mhh-Token": TOKEN
                },
                body: JSON.stringify({ name, input: input || {} })
              });
              if (!resp.ok) throw new Error("RPC failed: " + resp.status);
              const out = await resp.json();
              if (out && out.domAction && window.parent && window.parent !== window) {
                window.parent.postMessage({ type: "mhh:domAction", token: TOKEN, action: out.domAction }, "*");
              }
              return out;
            }
          }
        };
      })();
    </script>`;
  }

  const mimeByExt = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
  };

  function renderSurfaceHtml(kind, initialScheme = "light") {
    const htmlFile =
      kind === "sidebar"
        ? path.join(pluginDir, "panel", "sessions.html")
        : path.join(pluginDir, "panel", "nexus.html");
    let raw = fs.readFileSync(htmlFile, "utf8");
    const schemeCls = initialScheme === "dark" ? "dark" : "light";
    raw = raw
      .replace('<html lang="en">', `<html lang="en" class="${schemeCls}">`)
      .replace('<script src="./orcaCatalog.js"></script>', "")
      .replace(/\.\.\/media\//g, "/media/")
      .replace(/\.\/orcaNexusBridge\./g, "/panel/orcaNexusBridge.")
      .replace(
        "</head>",
        buildLoopbackWindowOrcaShim({ delegateModalToParent: kind === "sidebar" }) + "\n</head>"
      );
    return raw;
  }

  const mediaBaseDir = resolveMediaDir(pluginDir);
  const panelBaseDir = path.join(pluginDir, "panel");
  const attachedTargets = new Map();
  let browserClient = null;
  let activeDevToolsSig = "";
  let stopped = false;

  const server = http.createServer(async (req, res) => {
    const hostHdr = String(req.headers.host || "");
    if (!/^127\.0\.0\.1:\d+$/.test(hostHdr)) {
      res.writeHead(403).end("Forbidden host");
      return;
    }

    const parsedUrl = new URL(req.url || "/", `http://${hostHdr}`);
    const pathname = parsedUrl.pathname;

    if (req.method === "OPTIONS") {
      const reqOrigin = String(req.headers.origin || "");
      if (/^http:\/\/127\.0\.0\.1:\d+$/.test(reqOrigin) || reqOrigin === "file://" || reqOrigin === "null") {
        res.setHeader("Access-Control-Allow-Origin", reqOrigin);
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Mhh-Token, X-Mhh-Ui-Token");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      }
      res.writeHead(204).end();
      return;
    }

    if (pathname === "/surface/sidebar" || pathname === "/surface/nexus") {
      if (parsedUrl.searchParams.get("token") !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const scheme = parsedUrl.searchParams.get("theme") === "dark" ? "dark" : "light";
      const kind = pathname === "/surface/sidebar" ? "sidebar" : "nexus";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(renderSurfaceHtml(kind, scheme));
      return;
    }

    if (pathname === "/events") {
      if (parsedUrl.searchParams.get("token") !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const reqOrigin = String(req.headers.origin || "");
      if (reqOrigin) res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ event: "connected", payload: { seq: controller.state.seq } })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (pathname === "/ui-command" && req.method === "POST") {
      if (req.headers["x-mhh-ui-token"] !== cmdToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      let rawBody = "";
      for await (const chunk of req) {
        rawBody += chunk.toString("utf8");
        if (rawBody.length > 8192) {
          res.writeHead(413).end("Payload too large");
          return;
        }
      }
      try {
        const { action } = JSON.parse(rawBody || "{}");
        broadcastSse("orca.uiCommand", { action: String(action || "") });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, attachedCount: attachedTargets.size }));
      } catch (err) {
        res.writeHead(400).end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    if (pathname === "/meta" && req.method === "GET") {
      if (parsedUrl.searchParams.get("token") !== sessionToken && req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const reqOrigin = String(req.headers.origin || "");
      if (reqOrigin) res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      const { hubData, board } = controller.buildFullSnapshot();
      const sb = controller.buildSidebarStateMessage({ hubData, initialLoad: false });
      const tasks = board.taskBoard?.tasks || [];
      const done = tasks.filter((t) => t.status === "done").length;

      const mapSlimSession = (s, fallbackProjName = "", fallbackProjPath = "") => ({
        id: s.id,
        harness: s.harness,
        title: s.title || s.id,
        meta: s.meta || "",
        projectName: s.projectName || fallbackProjName || "",
        projectPath: s.projectPath || fallbackProjPath || "",
        activityState: s.activityState || "",
        gitDirtyCount: Number(s.gitDirtyCount) || 0,
        memoryCount: Array.isArray(s.mergedSourceKeys) && s.mergedSourceKeys.length > 0 ? s.mergedSourceKeys.length + 1 : 0,
        pinned: Boolean(s.pinned),
        updatedAt: Number(s.updatedAt) || 0,
      });

      const realProjects = (sb.projects || [])
        .filter((p) => p && p.path)
        .map((p) => {
          const sessions = (p.sessions || []).slice(0, 16).map((s) => mapSlimSession(s, p.name, p.path));
          let projAct = "";
          if (sessions.some((s) => s.activityState === "running")) projAct = "running";
          else if (sessions.some((s) => s.activityState === "needs_you")) projAct = "needs_you";
          else if (sessions.some((s) => s.activityState === "unread")) projAct = "unread";
          return {
            id: p.id,
            name: p.name,
            path: p.path,
            folderBase: path.basename(p.path),
            harnesses: Array.isArray(p.harnesses) ? p.harnesses : [p.harness].filter(Boolean),
            dirtyCount: Number(p.git?.dirtyCount) || 0,
            activityState: projAct,
            sessionCount: (p.sessions || []).length,
            sessions,
          };
        });

      const standaloneSessions = (sb.standaloneSessions || []).slice(0, 20).map((s) => mapSlimSession(s));

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          ok: true,
          seq: controller.state.seq,
          focusedProjectName: board.focusedProject?.name || "Workspace",
          workflowTotal: tasks.length,
          workflowDone: done,
          liveCount:
            (board.focusedProjectCards || []).filter((c) => c.activityState === "running").length +
            realProjects.filter((p) => p.activityState === "running").length,
          subagentPrefixes: collectInternalSubagentPrefixes(baseHome),
          projects: realProjects,
          standaloneSessions,
        })
      );
      return;
    }

    if (pathname === "/rpc" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const reqOrigin = String(req.headers.origin || "");
      if (reqOrigin) res.setHeader("Access-Control-Allow-Origin", reqOrigin);

      let rawBody = "";
      for await (const chunk of req) {
        rawBody += chunk.toString("utf8");
        if (rawBody.length > 512 * 1024) {
          res.writeHead(413).end("Payload too large");
          return;
        }
      }
      try {
        const { name, input } = JSON.parse(rawBody || "{}");
        let out;
        if (name === "hub.sidebarMessage") {
          out = await controller.handleSidebarMessage(input || {});
        } else if (name === "hub.nexusMessage") {
          out = await controller.handleNexusMessage(input || {});
        } else if (name === "hub.sessionsRequest") {
          out = await controller.handleSessionsRequest(input || {});
        } else if (name === "hub.fetchBriefingImage") {
          out = await controller.fetchBriefingImage(input?.url || "", input?.offset || 0);
        } else if (name === "hub.pollState") {
          const sinceSeq = Number(input?.sinceSeq) || 0;
          const surface = String(input?.surface || "nexus");
          await controller.refreshOrcaPanes();
          if (sinceSeq === controller.state.seq && !input?.force) {
            out = { changed: false, seq: controller.state.seq };
          } else {
            const { hubData, board } = controller.buildFullSnapshot();
            out =
              surface === "sidebar"
                ? {
                    changed: true,
                    seq: controller.state.seq,
                    sidebarState: controller.buildSidebarStateMessage({ hubData, initialLoad: false }),
                  }
                : {
                    changed: true,
                    seq: controller.state.seq,
                    board,
                    briefing: controller.state.briefingEdition
                      ? {
                          type: "briefingState",
                          edition: controller.state.briefingEdition,
                          loading: controller.state.briefingLoading,
                        }
                      : null,
                  };
          }
        } else {
          res.writeHead(404).end(JSON.stringify({ error: "Unknown RPC method" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out ?? null));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      }
      return;
    }

    if (pathname.startsWith("/media/") || pathname.startsWith("/panel/")) {
      const baseDir = pathname.startsWith("/media/") ? mediaBaseDir : panelBaseDir;
      const rel = pathname.replace(/^\/(media|panel)\//, "");
      const abs = path.resolve(baseDir, rel);
      if (abs.startsWith(baseDir + path.sep) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        res.writeHead(200, {
          "Content-Type": mimeByExt[path.extname(abs)] || "application/octet-stream",
          "Cache-Control": "no-cache",
        });
        res.end(fs.readFileSync(abs));
        return;
      }
    }

    res.writeHead(404).end("Not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const gatewayPort = server.address().port;
  const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;

  const stateDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  const pidFile = path.join(stateDir, "daemon.pid");
  if (writePidRecord) {
    try {
      // 当内嵌插件接管时，温和退役旧版独立后台 orcaPrismDaemon 进程，杜绝双进程争抢同一 CDP 窗口
      if (ownerKind === "embedded-plugin" && fs.existsSync(pidFile)) {
        const prev = JSON.parse(fs.readFileSync(pidFile, "utf8"));
        const prevPid = Number(prev?.pid);
        if (
          Number.isInteger(prevPid) &&
          prevPid > 1 &&
          prevPid !== process.pid &&
          (!prev?.owner || prev.owner === "standalone-daemon")
        ) {
          if (process.platform !== "win32") {
            execFile("/bin/ps", ["-o", "args=", "-p", String(prevPid)], { timeout: 1500 }, (err, stdout) => {
              if (!err && /orcaPrismDaemon/i.test(String(stdout || ""))) {
                try {
                  process.kill(prevPid, "SIGTERM");
                } catch {}
              }
            });
          }
        }
      }
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      atomicWriteTextSync(
        pidFile,
        JSON.stringify(
          {
            pid: process.pid,
            owner: ownerKind,
            gatewayOrigin,
            uiCommandToken: cmdToken,
            startedAt: Date.now(),
          },
          null,
          2
        ) + "\n",
        { defaultMode: 0o600 }
      );
    } catch {}
  }

  function buildClientBootstrapExpression() {
    const clientPath = resolveClientScriptPath(pluginDir);
    const clientSource = fs.readFileSync(clientPath, "utf8");
    const configPayload = {
      gatewayOrigin,
      token: sessionToken,
      enableSse: Boolean(enableSse),
      subagentPrefixes: collectInternalSubagentPrefixes(baseHome),
    };
    return `(() => {\nwindow.__MHH_ORCA_PRISM_CONFIG__ = ${JSON.stringify(configPayload)};\n${clientSource}\n})();`;
  }

  async function injectIntoPageSession(cdp, sessionId, targetId) {
    if (attachedTargets.has(targetId)) return;
    attachedTargets.set(targetId, sessionId);
    try {
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);
      const expr = buildClientBootstrapExpression();
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: expr }, sessionId).catch(() => {});
      await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: false }, sessionId);
    } catch {
      attachedTargets.delete(targetId);
    }
  }

  let bareOrcaChecked = false;
  async function reconcileCdpConnection() {
    if (stopped) return { attachedCount: 0 };
    // 若独立守护进程发现内嵌插件已正式接管 daemon.pid，则自动让出 CDP 控制权，避免重复注入
    if (writePidRecord && ownerKind === "standalone-daemon" && fs.existsSync(pidFile)) {
      try {
        const cur = JSON.parse(fs.readFileSync(pidFile, "utf8"));
        if (cur?.owner === "embedded-plugin" && Number.isInteger(cur.pid) && cur.pid !== process.pid) {
          process.kill(cur.pid, 0);
          return { attachedCount: 0, reason: "yielded_to_embedded_plugin" };
        }
      } catch {}
    }
    const info = readOrcaDevToolsPortInfo(effectiveUserDataDir, baseHome);
    if (!info) {
      if (autoPromptBareOrca && !bareOrcaChecked) {
        bareOrcaChecked = true;
        maybePromptAndRelaunchBareOrca({ baseHome });
      }
      return { attachedCount: 0, reason: "no_devtools_port_file" };
    }

    const sig = `${info.port}:${info.wsPath}`;
    if (browserClient && browserClient.closed) {
      browserClient = null;
      attachedTargets.clear();
    }

    if (!browserClient && info.wsPath) {
      try {
        const wsUrl = `ws://127.0.0.1:${info.port}${info.wsPath}`;
        const client = await MinimalCdpClient.connect(wsUrl, 2000);
        client.onClose = () => {
          if (browserClient === client) {
            browserClient = null;
            attachedTargets.clear();
          }
        };
        browserClient = client;
        activeDevToolsSig = sig;
      } catch {
        browserClient = null;
      }
    }

    if (browserClient && activeDevToolsSig === sig) {
      try {
        const { targetInfos } = await browserClient.send("Target.getTargets", {});
        for (const t of targetInfos || []) {
          if (!isOrcaMainWorkbenchTarget(t)) continue;
          if (attachedTargets.has(t.targetId)) {
            const sid = attachedTargets.get(t.targetId);
            const probe = await browserClient
              .send(
                "Runtime.evaluate",
                {
                  expression: `window.__MHH_ORCA_PRISM_ACTIVE__ === ${JSON.stringify(sessionToken)}`,
                  returnByValue: true,
                },
                sid
              )
              .catch(() => null);
            if (!probe?.result?.value) {
              attachedTargets.delete(t.targetId);
            } else {
              continue;
            }
          }
          const attached = await browserClient
            .send("Target.attachToTarget", { targetId: t.targetId, flatten: true })
            .catch(() => null);
          if (attached?.sessionId) {
            await injectIntoPageSession(browserClient, attached.sessionId, t.targetId);
          }
        }
        return { attachedCount: attachedTargets.size, port: info.port };
      } catch {
        browserClient.close();
        browserClient = null;
        attachedTargets.clear();
      }
    }

    try {
      const resp = await fetch(`http://127.0.0.1:${info.port}/json/list`, {
        signal: AbortSignal.timeout(1500),
      });
      if (resp.ok) {
        const list = await resp.json();
        for (const t of Array.isArray(list) ? list : []) {
          if (!isOrcaMainWorkbenchTarget(t) || !t.webSocketDebuggerUrl) continue;
          if (attachedTargets.has(t.id)) continue;
          const pageClient = await MinimalCdpClient.connect(t.webSocketDebuggerUrl, 2000);
          pageClient.onClose = () => attachedTargets.delete(t.id);
          await injectIntoPageSession(pageClient, "", t.id);
        }
      }
    } catch {}

    if (attachedTargets.size === 0 && autoPromptBareOrca && !bareOrcaChecked) {
      bareOrcaChecked = true;
      maybePromptAndRelaunchBareOrca({ baseHome });
    }

    return { attachedCount: attachedTargets.size, port: info.port };
  }

  let watchTimer = null;
  if (autoAttach) {
    await reconcileCdpConnection();
    watchTimer = setInterval(() => {
      void reconcileCdpConnection();
    }, 1800);
    if (typeof watchTimer.unref === "function") watchTimer.unref();
  }

  return {
    gatewayPort,
    gatewayOrigin,
    token: sessionToken,
    uiCommandToken: cmdToken,
    broadcastSse,
    reconcileCdpConnection,
    buildClientBootstrapExpression,
    getAttachedCount: () => attachedTargets.size,
    async close() {
      stopped = true;
      if (watchTimer) clearInterval(watchTimer);
      if (typeof unsubscribeController === "function") unsubscribeController();
      if (browserClient) browserClient.close();
      for (const c of sseClients) {
        try {
          c.end();
        } catch {}
      }
      sseClients.clear();
      if (writePidRecord) {
        try {
          if (fs.existsSync(pidFile)) {
            const cur = JSON.parse(fs.readFileSync(pidFile, "utf8"));
            if (cur?.pid === process.pid && cur?.gatewayOrigin === gatewayOrigin) {
              fs.unlinkSync(pidFile);
            }
          }
        } catch {}
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

module.exports = {
  resolveOrcaUserDataDir,
  readOrcaDevToolsPortInfo,
  collectInternalSubagentPrefixes,
  isOrcaMainWorkbenchTarget,
  detectBareOrcaMainProcessAsync,
  startEmbeddedOrcaPrism,
};
