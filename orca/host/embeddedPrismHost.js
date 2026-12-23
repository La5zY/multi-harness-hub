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
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { querySqliteRows } = require("../../src/core/sqlite");
const rustBridge = require("../../src/core/rustBridge");
const {
  HOME,
  normalizePath,
  isStrictSubpath,
  isTooBroadDir,
  isStandaloneScratchDir,
} = require("../../src/core/workspacePaths");
const { atomicWriteTextSync } = require("../../src/core/fileStore");
const { getProjectTaskBoard } = require("../../src/core/taskBoard");
const {
  resolveProjectMemoryPaths,
  readProjectTopology,
  resolveDeletedSessionsStorePath,
  isSessionTombstoned,
  resolveSessionMetaOverridesPath,
  getSessionMetaOverride,
} = require("../../src/core/projectMemory");
const { inspectProjectGovernance } = require("../../src/core/continuityMergerEngine");
const {
  readEcosystemConsent,
  readEcosystemIndex,
  resolveGitRepoFamily,
} = require("../../src/core/ecosystemDiskAligner");
const {
  VENDOR_MODEL_CATALOG,
  THINKING_EFFORT_TIERS,
  getDynamicVendorModelCatalog,
} = require("../../src/core/modelEffortCatalog");
const { collectVerifiedSessionFiles, isVsCodeAntigravityIdeTranscript } = require("./orcaSessionHistory");
const { buildUniversalFileDiff } = require("../../src/core/universalDocumentDiff");
const { listAllPromptQueues } = require("../../src/core/promptQueueStore");
const { readPaperDeepReadSignal } = require("../../src/core/papersWithCodeLoop");
const { listCompanionSessionOverlays } = require("../../src/core/companionTurnsStore");

const SHORT_HARNESS = { antigravity: "AGY", codex: "Codex", claude: "Claude" };

const BLOCKED_LOCAL_READ_RE =
  /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.npmrc|\.netrc|id_rsa|id_ed25519|Library\/Keychains)(?:\/|$)/i;

function isAllowedGatewayFileRead(realPath, baseHome = HOME) {
  if (!realPath || !path.isAbsolute(realPath)) return false;
  const norm = String(realPath).replace(/\\/g, "/");
  if (BLOCKED_LOCAL_READ_RE.test(norm) || /(?:^|\/)\.env(?:\.[^/]+)?$/i.test(norm)) {
    return false;
  }
  if (norm.startsWith("/etc/") || norm.startsWith("/private/etc/") || norm.startsWith("/var/root/")) {
    return false;
  }
  const normHome = String(baseHome || HOME).replace(/\\/g, "/").replace(/\/+$/, "");
  const normTmp = String(os.tmpdir()).replace(/\\/g, "/").replace(/\/+$/, "");
  return (
    (normHome && (norm === normHome || norm.startsWith(`${normHome}/`) || norm.startsWith(`/private${normHome}/`))) ||
    (normTmp && (norm === normTmp || norm.startsWith(`${normTmp}/`) || norm.startsWith(`/private${normTmp}/`))) ||
    norm.startsWith("/tmp/") ||
    norm.startsWith("/private/tmp/") ||
    norm.startsWith("/Volumes/")
  );
}

function sniffImageMimeFromMagicBytes(bytes) {
  if (!bytes || bytes.length < 12) return "";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "";
}

// 将项目微观多智能体 Workflow DAG 状态精准映射为 Orca 原生宏观「工作区板」四列生命周期（todo / in-progress / in-review / completed）
function projectWorkflowToOrcaWorkspaceStage(tb, projActivityState = "") {
  const tasks = Array.isArray(tb?.tasks) ? tb.tasks : [];
  if (tasks.length === 0) {
    return {
      stage: projActivityState === "running" ? "in-progress" : "",
      summary: "",
      revision: projActivityState === "running" ? "live:running" : "",
      total: 0,
      done: 0,
    };
  }
  const doneCount = tasks.filter((t) => t.status === "done").length;
  const loopStatus = String(tb?.reviewLoop?.status || "").toLowerCase();
  const chain = [];
  for (const t of tasks) {
    const lbl = SHORT_HARNESS[t.assignee] || t.assignee;
    if (lbl && chain.at(-1) !== lbl) chain.push(lbl);
  }
  const flowLabel = chain.slice(0, 3).join(" → ");
  const summary = `${flowLabel ? `${flowLabel} · ` : ""}${doneCount}/${tasks.length}`;

  let stage = "in-progress";
  const hasReviewGate =
    loopStatus === "awaiting_review" ||
    loopStatus === "awaiting_release_gate" ||
    tasks.some(
      (t) =>
        t.status === "review_gate" ||
        ((t.status === "in_progress" || t.status === "proposed") &&
          /\b(review|audit|qa|gate|verify)\b|复审|验收|审查/i.test(`${t.title || ""} ${t.roleId || ""}`)) &&
          doneCount > 0 &&
          t.status === "in_progress"
    );

  if (hasReviewGate) {
    stage = "in-review";
  } else if (doneCount === tasks.length && projActivityState !== "running") {
    stage = "completed";
  } else if (
    doneCount === 0 &&
    projActivityState !== "running" &&
    tasks.every((t) => t.status === "proposed")
  ) {
    stage = "todo";
  } else {
    stage = "in-progress";
  }

  return {
    stage,
    summary,
    revision: `${tb?.version || `${doneCount}/${tasks.length}:${loopStatus}`}:${projActivityState || "idle"}`,
    total: tasks.length,
    done: doneCount,
  };
}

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

// 读取本地 Antigravity `nesting_depth > 0` / `killed = 1` 及 `brain/*` `SYSTEM_MESSAGE` 子代理前缀（优先走 Rust 零堆缓冲 <0.3ms 引擎，不保留 JS 内存缓存）
function collectInternalSubagentPrefixes(baseHome = HOME) {
  const fastNative = rustBridge.collectSubagentPrefixes(baseHome);
  if (Array.isArray(fastNative)) {
    return fastNative;
  }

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

  const brainRoots = [
    path.join(baseHome, ".gemini", "antigravity", "brain"),
    path.join(baseHome, ".gemini", "antigravity-ide", "brain"),
    path.join(baseHome, ".gemini", "antigravity-cli", "brain"),
  ];
  const scratchBuf = Buffer.alloc(640);
  for (const bRoot of brainRoots) {
    if (!fs.existsSync(bRoot)) continue;
    try {
      for (const ent of fs.readdirSync(bRoot, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.length < 8 || ent.name.startsWith(".")) continue;
        const idLower = ent.name.trim().toLowerCase();
        const pref = idLower.slice(0, 8);
        if (prefixes.has(pref)) continue;
        const tLog = path.join(bRoot, ent.name, ".system_generated", "logs", "transcript.jsonl");
        if (fs.existsSync(tLog)) {
          let fd = -1;
          try {
            fd = fs.openSync(tLog, "r");
            const n = fs.readSync(fd, scratchBuf, 0, scratchBuf.length, 0);
            if (n > 0) {
              const headStr = scratchBuf.subarray(0, n).toString("utf8");
              if (
                headStr.includes('"SYSTEM_MESSAGE"') &&
                /\[Message\]\s+timestamp=.*\bsender=[0-9a-f-]{16,}/i.test(headStr)
              ) {
                prefixes.add(pref);
              }
            }
          } catch {} finally {
            if (fd >= 0) {
              try {
                fs.closeSync(fd);
              } catch {}
            }
          }
        }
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

// 探测当前正在运行但未开启 `--remote-debugging-port` 的裸 Orca 主进程（扫描全部进程，若已有任一 Orca 主进程开启 CDP 则绝不误判为裸进程）
function detectBareOrcaMainProcessAsync() {
  if (process.platform === "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8", timeout: 2500 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      let firstBare = null;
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
          if (!firstBare) {
            firstBare = { pid, appPath: macMatch[1], exePath: cmd.split(/\s+/)[0] };
          }
        }
      }
      resolve(firstBare);
    });
  });
}

// 检测宿主首选界面语言是否为中文（优先读取 Orca 实时持久化的 host-ui-state.json，避免 Electron 子进程默认 en-US 误判）
function detectPreferredUiChinese(baseHome = HOME) {
  try {
    const uiStateFile = path.join(baseHome, ".multi-harness-hub", "orca-prism", "host-ui-state.json");
    if (fs.existsSync(uiStateFile)) {
      const ctx = JSON.parse(fs.readFileSync(uiStateFile, "utf8"));
      if (typeof ctx?.lang === "string" && ctx.lang.trim()) {
        return /^zh/i.test(ctx.lang.trim());
      }
    }
  } catch {}
  const envLang = String(process.env.LC_ALL || process.env.LANG || "").trim();
  if (envLang && !/^c(\.|$)/i.test(envLang)) {
    if (/^zh/i.test(envLang)) return true;
  }
  const intlLoc = String(Intl.DateTimeFormat().resolvedOptions().locale || "").trim();
  return /^zh/i.test(intlLoc);
}

// 生成完全脱离 Orca `application.com.stablyai.orca.*` 进程组的独立后台重开器 `.app`（由 macOS launchd 直接托管，PPID=1，无 Dock 图标）
function ensureDetachedOrcaRelauncherApp(baseHome = HOME) {
  const stateDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  const appPath = path.join(stateDir, "Orca Relauncher.app");
  const contentsDir = path.join(appPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  fs.mkdirSync(macosDir, { recursive: true, mode: 0o700 });

  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>relaunch</string>
  <key>CFBundleIdentifier</key>
  <string>com.open-harness.orca-relauncher</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Orca Relauncher</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${require("../../package.json").version}</string>
  <key>CFBundleVersion</key>
  <string>${require("../../package.json").version}</string>
  <key>LSBackgroundOnly</key>
  <true/>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;
  atomicWriteTextSync(path.join(contentsDir, "Info.plist"), infoPlist, { defaultMode: 0o644 });

  const relaunchScript = `#!/bin/sh
set -eu
unset ELECTRON_RUN_AS_NODE

TARGET_PID="\${1:-0}"
TARGET_APP="\${2:-/Applications/Orca.app}"
if [ ! -d "$TARGET_APP" ] && [ -d "/Applications/Orca.app" ]; then
  TARGET_APP="/Applications/Orca.app"
fi
if [ ! -d "$TARGET_APP" ]; then
  exit 1
fi

list_family_pids() {
  /bin/ps -ax -o pid=,command= | /usr/bin/awk -v app="$TARGET_APP" '
    BEGIN {
      app_low = tolower(app)
      macos_pfx = app_low "/contents/macos/"
      fw_pfx = app_low "/contents/frameworks/"
    }
    {
      pid = $1
      cmd = $0
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "", cmd)
      low = tolower(cmd)
      if (index(low, "orca relauncher") > 0 || index(low, "orca-prism") > 0) next
      if (index(low, macos_pfx) > 0 || index(low, fw_pfx) > 0) print pid
    }
  '
}

is_singleton_lock_held() {
  for LOCK_PATH in "$HOME/Library/Application Support/orca/SingletonLock" "$HOME/Library/Application Support/Orca/SingletonLock"; do
    if [ -L "$LOCK_PATH" ]; then
      LINK_DEST="$(/usr/bin/readlink "$LOCK_PATH" 2>/dev/null || true)"
      LOCK_PID="\${LINK_DEST##*-}"
      case "$LOCK_PID" in
        ''|*[!0-9]*) return 0 ;;
        *) /bin/kill -0 "$LOCK_PID" 2>/dev/null && return 0 ;;
      esac
    elif [ -e "$LOCK_PATH" ]; then
      return 0
    fi
  done
  return 1
}

/usr/bin/osascript -e 'tell application "Orca" to quit' >/dev/null 2>&1 || true

i=0
while [ "$i" -lt 120 ]; do
  ALIVE="$(list_family_pids || true)"
  if [ -z "$ALIVE" ] && ! is_singleton_lock_held; then
    break
  fi
  if [ "$i" -eq 8 ] && [ "$TARGET_PID" -gt 0 ] 2>/dev/null; then
    /bin/kill -TERM "$TARGET_PID" 2>/dev/null || true
  fi
  if [ "$i" -eq 36 ] && [ -n "$ALIVE" ]; then
    for P in $ALIVE; do
      /bin/kill -TERM "$P" 2>/dev/null || true
    done
  fi
  /bin/sleep 0.06
  i=$((i + 1))
done

STILL_ALIVE="$(list_family_pids || true)"
if [ -n "$STILL_ALIVE" ] || is_singleton_lock_held; then
  exit 1
fi

/bin/rm -f "$HOME/Library/Application Support/orca/DevToolsActivePort" "$HOME/Library/Application Support/Orca/DevToolsActivePort" 2>/dev/null || true
/bin/sleep 0.05
exec /usr/bin/open -a "$TARGET_APP" --args --remote-debugging-port=0
`;
  const binPath = path.join(macosDir, "relaunch");
  atomicWriteTextSync(binPath, relaunchScript, { defaultMode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return appPath;
}

function readRelaunchState(stateFile) {
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {}
  return {};
}

function writeRelaunchState(stateFile, patch) {
  const prev = readRelaunchState(stateFile);
  const next = {
    ...prev,
    ...patch,
    updatedAt: Date.now(),
  };
  if (Array.isArray(next.dismissedPids)) {
    next.dismissedPids = [...new Set(next.dismissedPids.filter((n) => Number.isInteger(n) && n > 0))].slice(-20);
  }
  atomicWriteTextSync(stateFile, JSON.stringify(next, null, 2) + "\n", { defaultMode: 0o600 });
  return next;
}

// 通过 `/usr/bin/open -n` 委托 launchservicesd/launchd 启动独立重开器，避免 Orca 退出时连带杀死子进程树
function triggerDetachedOrcaRelaunch({
  baseHome = HOME,
  barePid = 0,
  appPath = "/Applications/Orca.app",
  executeOpen = true,
} = {}) {
  const stateDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(stateDir, "relaunch-prompt.json");
  const relauncherApp = ensureDetachedOrcaRelauncherApp(baseHome);
  writeRelaunchState(stateFile, {
    autoRelaunch: true,
    lastRelaunchAttemptAt: Date.now(),
    lastRelaunchedPid: Number(barePid) || 0,
  });
  if (!executeOpen || process.platform !== "darwin") {
    return Promise.resolve({ ok: true, relauncherApp, launched: false });
  }
  return new Promise((resolve) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    execFile(
      "/usr/bin/open",
      ["-n", relauncherApp, "--args", String(Number(barePid) || 0), appPath || "/Applications/Orca.app"],
      { env: cleanEnv, timeout: 8000 },
      (err) => {
        resolve({ ok: !err, relauncherApp, launched: !err, error: err ? String(err.message || err) : "" });
      }
    );
  });
}

let relaunchPromptInFlight = false;

// 探测裸 Orca 并执行无缝自动重开（已授权时，带 60s 熔断防抖）或首次中英自适应官方图标引导弹窗
async function maybePromptAndRelaunchBareOrca({
  baseHome = HOME,
  forcePrompt = false,
  immediateRelaunch = false,
} = {}) {
  if (process.platform !== "darwin" || baseHome !== HOME) {
    return { action: "skipped" };
  }
  const stateDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(stateDir, "relaunch-prompt.json");

  const bare = await detectBareOrcaMainProcessAsync();
  if (!bare || !bare.pid) {
    return { action: "already_attached_or_not_running" };
  }

  if (immediateRelaunch) {
    const res = await triggerDetachedOrcaRelaunch({
      baseHome,
      barePid: bare.pid,
      appPath: bare.appPath,
    });
    return { action: "relaunched", ...res };
  }

  const prev = readRelaunchState(stateFile);
  const dismissedPids = Array.isArray(prev.dismissedPids) ? prev.dismissedPids : [];
  const sinceLastAttemptMs = Date.now() - Number(prev.lastRelaunchAttemptAt || 0);

  // 已授权自动挂载时：从 Dock / Spotlight 或 Orca 自动升级裸启动后 1 秒内静默无损重开（15s 熔断 + PID 去重杜绝循环）
  if (!forcePrompt && prev.autoRelaunch === true) {
    if (prev.lastRelaunchedPid !== bare.pid && sinceLastAttemptMs >= 15000) {
      const res = await triggerDetachedOrcaRelaunch({
        baseHome,
        barePid: bare.pid,
        appPath: bare.appPath,
      });
      return { action: "auto_relaunched", ...res };
    }
    return { action: "cooldown_skip", barePid: bare.pid };
  }

  if (!forcePrompt && dismissedPids.includes(bare.pid)) {
    return { action: "dismissed_for_pid", barePid: bare.pid };
  }
  if (relaunchPromptInFlight) {
    return { action: "prompt_in_flight", barePid: bare.pid };
  }

  relaunchPromptInFlight = true;
  const isZh = detectPreferredUiChinese(baseHome);
  const title = "Multi-Harness Hub · Orca";
  const msg = isZh
    ? "检测到 Orca 本次从原生图标启动，左栏 3D 像素棱镜项目树、中栏实时思维链对话台与 Liquid Glass 光影层尚未挂载。\n\n点击「立即激活」将在 1 秒内无损重开并自动恢复当前工作区（保留所有运行中终端，后续启动自动生效，不再弹窗）。"
    : "Orca started without the deep-coupling bridge, so the Left 3D Pixel Prism tree, Center Chain-of-Thought stage, and Liquid Glass optics are not attached yet.\n\nClick \"Activate Now\" to losslessly relaunch in ~1s (preserving running terminals, and auto-attaching silently on future launches).";
  const btnLater = isZh ? "稍后" : "Later";
  const btnNow = isZh ? "立即激活（以后自动生效）" : "Activate Now (Auto)";

  const iconCandidate = path.join(bare.appPath, "Contents", "Resources", "icon.icns");
  const hasAppIcon = fs.existsSync(iconCandidate);
  const appleScript = hasAppIcon
    ? [
        "on run argv",
        "  set dlg to display dialog (item 1 of argv) with title (item 2 of argv) buttons {(item 3 of argv), (item 4 of argv)} default button (item 4 of argv) with icon (POSIX file (item 5 of argv))",
        "  return button returned of dlg",
        "end run",
      ].join("\n")
    : [
        "on run argv",
        "  set dlg to display dialog (item 1 of argv) with title (item 2 of argv) buttons {(item 3 of argv), (item 4 of argv)} default button (item 4 of argv)",
        "  return button returned of dlg",
        "end run",
      ].join("\n");

  const osaArgs = ["-e", appleScript, msg, title, btnLater, btnNow, ...(hasAppIcon ? [iconCandidate] : [])];
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", osaArgs, { encoding: "utf8", timeout: 600000 }, async (err, stdout) => {
      relaunchPromptInFlight = false;
      const picked = String(stdout || "").trim();
      if (!err && picked === btnNow) {
        const res = await triggerDetachedOrcaRelaunch({
          baseHome,
          barePid: bare.pid,
          appPath: bare.appPath,
        });
        resolve({ action: "relaunched", ...res });
        return;
      }
      if ((!err && picked === btnLater) || (err && /User canceled|\(-128\)/i.test(String(err.message || err)))) {
        writeRelaunchState(stateFile, {
          dismissedPids: [...dismissedPids, bare.pid],
        });
        resolve({ action: "dismissed", barePid: bare.pid });
        return;
      }
      resolve({ action: "cancelled_or_timeout", barePid: bare.pid });
    });
  });
}

// 定位客户端注入脚本 `orcaPrismClient.js`（同时支持独立打包包内 `panel/` 与源码 `orca/prism/` 目录）
function resolveClientScriptPath(pluginDir) {
  const candidates = [
    path.join(pluginDir, "panel", "orcaPrismClient.js"),
    path.resolve(pluginDir, "..", "prism", "orcaPrismClient.js"),
    path.resolve(pluginDir, "prism", "orcaPrismClient.js"),
    path.resolve(pluginDir, "..", "orca-prism", "orcaPrismClient.js"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

// 定位静态媒体资源目录（同时支持独立发行包 `media/` 与源码仓 `media/`）
function resolveMediaDir(pluginDir) {
  for (const cand of [
    path.join(pluginDir, "media"),
    path.resolve(pluginDir, "..", "media"),
    path.resolve(pluginDir, "..", "..", "media"),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return path.resolve(pluginDir, "..", "media");
}

// 自动探测本机 Orca 渲染层内置的 KaTeX 排版模块与矢量字体样式表（零硬编码 hash，跨版本自动适配）
function discoverOrcaRendererMathAssets(baseHome = HOME) {
  const dirs = [
    "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/renderer/assets",
    path.join(baseHome, "Applications", "Orca.app", "Contents", "Resources", "app.asar.unpacked", "out", "renderer", "assets"),
    "/opt/Orca/resources/app.asar.unpacked/out/renderer/assets",
    "/usr/lib/orca/resources/app.asar.unpacked/out/renderer/assets",
  ];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, "Programs", "Orca", "resources", "app.asar.unpacked", "out", "renderer", "assets"));
  }
  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      const names = fs.readdirSync(dir);
      const katexCss = names.find((n) => /^katex-[A-Za-z0-9_-]+\.css$/i.test(n)) || "";
      const katexJs =
        names.find((n) => /^katex-[A-Za-z0-9_-]+\.js$/i.test(n) && !/^katex\.min-/i.test(n)) || "";
      if (katexJs || katexCss) {
        return {
          assetsDir: dir,
          katexJs: katexJs ? `./assets/${katexJs}` : "",
          katexCss: katexCss ? `./assets/${katexCss}` : "",
        };
      }
    } catch {}
  }
  return { assetsDir: "", katexJs: "", katexCss: "" };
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
  const prismStateDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  let sharedAuth = null;
  if (writePidRecord && !token && !uiCommandToken) {
    const authFile = path.join(prismStateDir, "loopback-auth.json");
    try {
      if (fs.existsSync(authFile)) {
        const parsed = JSON.parse(fs.readFileSync(authFile, "utf8"));
        if (
          typeof parsed?.sessionToken === "string" &&
          parsed.sessionToken.length >= 32 &&
          typeof parsed?.uiCommandToken === "string" &&
          parsed.uiCommandToken.length >= 32
        ) {
          sharedAuth = parsed;
        }
      }
    } catch {}
    if (!sharedAuth) {
      sharedAuth = {
        sessionToken: crypto.randomBytes(24).toString("hex"),
        uiCommandToken: crypto.randomBytes(24).toString("hex"),
        createdAt: Date.now(),
      };
      try {
        fs.mkdirSync(prismStateDir, { recursive: true, mode: 0o700 });
        atomicWriteTextSync(authFile, JSON.stringify(sharedAuth, null, 2) + "\n", { defaultMode: 0o600 });
      } catch {}
    }
  }
  const sessionToken = token || sharedAuth?.sessionToken || crypto.randomBytes(24).toString("hex");
  const cmdToken = uiCommandToken || sharedAuth?.uiCommandToken || crypto.randomBytes(24).toString("hex");
  const sseClients = new Set();

  const draftsDiskFile = path.join(prismStateDir, "composer-drafts.json");
  let cachedComposerDrafts = null;
  function readPersistedComposerDrafts() {
    if (cachedComposerDrafts) return cachedComposerDrafts;
    try {
      if (fs.existsSync(draftsDiskFile)) {
        const raw = JSON.parse(fs.readFileSync(draftsDiskFile, "utf8"));
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          cachedComposerDrafts = raw;
          return cachedComposerDrafts;
        }
      }
    } catch {}
    cachedComposerDrafts = {};
    return cachedComposerDrafts;
  }
  function writePersistedComposerDrafts(nextMap) {
    const entries = Object.entries(nextMap || {})
      .filter(([k, v]) => {
        if (!k || !v || typeof v !== "object") return false;
        const hasText = typeof v.text === "string" && v.text.length > 0;
        const hasAtt = Array.isArray(v.attachments) && v.attachments.length > 0;
        return hasText || hasAtt;
      })
      .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
      .slice(0, 64);
    const cleanObj = Object.fromEntries(entries);
    cachedComposerDrafts = cleanObj;
    try {
      fs.mkdirSync(prismStateDir, { recursive: true, mode: 0o700 });
      atomicWriteTextSync(draftsDiskFile, JSON.stringify(cleanObj, null, 2) + "\n", { defaultMode: 0o600 });
    } catch {}
    return cleanObj;
  }

  const verifiedFilesMemo = new Map();
  function collectVerifiedSessionFilesCached(rawSess, effectiveProjPath) {
    const rawFilesLen = Array.isArray(rawSess?.files) ? rawSess.files.length : 0;
    const cacheKey = `${rawSess?.harness || ""}:${rawSess?.id || ""}:${Number(rawSess?.updatedAt) || 0}:${rawFilesLen}:${effectiveProjPath || ""}`;
    const hit = verifiedFilesMemo.get(cacheKey);
    if (hit && Date.now() - hit.at < 12000) return hit.files;
    const files = collectVerifiedSessionFiles(rawSess, effectiveProjPath);
    if (verifiedFilesMemo.size >= 420) {
      const oldest = verifiedFilesMemo.keys().next().value;
      if (oldest) verifiedFilesMemo.delete(oldest);
    }
    verifiedFilesMemo.set(cacheKey, { files, at: Date.now() });
    return files;
  }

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

  const catalogJson = JSON.stringify(controller.getSidebarCatalog()).replace(/</g, "\\u003c");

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
            if ((d.skinMode === "adaptive" || d.skinMode === "liquid-glass") && document.body) {
              document.body.dataset.hubSkin = d.skinMode;
            }
            if (d.hostTokens && typeof d.hostTokens === "object") {
              for (const [k, cssVar] of [
                ["bg", "--mhh-host-bg"],
                ["sidebar", "--mhh-host-sidebar"],
                ["card", "--mhh-host-card"],
                ["popover", "--mhh-host-popover"],
                ["fg", "--mhh-host-fg"],
                ["muted", "--mhh-host-muted"],
                ["primary", "--mhh-host-primary"],
                ["border", "--mhh-host-border"],
              ]) {
                const v = String(d.hostTokens[k] || "").trim();
                if (v) document.documentElement.style.setProperty(cssVar, v);
              }
            }
            for (const fn of themeListeners) {
              try { fn({ colorScheme: d.colorScheme, skinMode: d.skinMode, hostTokens: d.hostTokens }); } catch {}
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

  function renderSurfaceHtml(kind, initialScheme = "light", initialLang = "en") {
    const htmlFile =
      kind === "sidebar"
        ? path.join(pluginDir, "panel", "sessions.html")
        : path.join(pluginDir, "panel", "nexus.html");
    let raw = fs.readFileSync(htmlFile, "utf8");
    const schemeCls = initialScheme === "dark" ? "dark" : "light";
    const safeLang = String(initialLang || "").toLowerCase().startsWith("zh") ? "zh" : "en";
    raw = raw
      .replace('<html lang="en">', `<html lang="${safeLang}" data-mhh-lang="${safeLang}" class="${schemeCls}">`)
      .replace('<script src="./orcaCatalog.js"></script>', "")
      .replace(/\.\.\/media\//g, "/media/")
      .replace(/\.\/orcaNexusBridge\./g, "/panel/orcaNexusBridge.")
      .replace(
        "</head>",
        buildLoopbackWindowOrcaShim({ delegateModalToParent: true }) + "\n</head>"
      );
    return raw;
  }

  const mediaBaseDir = resolveMediaDir(pluginDir);
  const panelBaseDir = path.join(pluginDir, "panel");
  const attachedTargets = new Map();
  const scriptIdsByTarget = new Map();
  const pageClientsByTarget = new Map();
  let browserClient = null;
  let activeDevToolsSig = "";
  let stopped = false;

  function applySafeCorsOrigin(req, res) {
    const reqOrigin = String(req.headers.origin || "");
    if (/^http:\/\/127\.0\.0\.1:\d+$/.test(reqOrigin) || reqOrigin === "file://" || reqOrigin === "null") {
      res.setHeader("Access-Control-Allow-Origin", reqOrigin);
      return true;
    }
    return false;
  }

  async function readUtf8BodyWithLimit(req, res, maxBytes) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        res.writeHead(413).end("Payload too large");
        try {
          req.destroy();
        } catch {}
        return null;
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  const server = http.createServer(async (req, res) => {
    try {
    const hostHdr = String(req.headers.host || "");
    if (!/^127\.0\.0\.1:\d+$/.test(hostHdr)) {
      res.writeHead(403).end("Forbidden host");
      return;
    }

    const parsedUrl = new URL(req.url || "/", `http://${hostHdr}`);
    const pathname = parsedUrl.pathname;

    if (req.method === "OPTIONS") {
      if (applySafeCorsOrigin(req, res)) {
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Mhh-Token, X-Mhh-Ui-Token");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      }
      res.writeHead(204).end();
      return;
    }

    if (pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, owner: ownerKind, pid: process.pid }));
      return;
    }

    if (pathname === "/surface/sidebar" || pathname === "/surface/nexus") {
      if (parsedUrl.searchParams.get("token") !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      const scheme = parsedUrl.searchParams.get("theme") === "dark" ? "dark" : "light";
      const lang = parsedUrl.searchParams.get("lang") || "en";
      const kind = pathname === "/surface/sidebar" ? "sidebar" : "nexus";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(renderSurfaceHtml(kind, scheme, lang));
      return;
    }

    if (pathname === "/events") {
      if (parsedUrl.searchParams.get("token") !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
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
      const rawBody = await readUtf8BodyWithLimit(req, res, 8192);
      if (rawBody === null) return;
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

    if (pathname === "/local-file" && req.method === "GET") {
      if (parsedUrl.searchParams.get("token") !== sessionToken && req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const rawPath = String(parsedUrl.searchParams.get("path") || "").trim();
      const wantMeta = parsedUrl.searchParams.get("meta") === "1";
      const kind = String(parsedUrl.searchParams.get("kind") || "meta").toLowerCase();
      if (!rawPath || !path.isAbsolute(rawPath)) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, exists: false }));
        return;
      }
      let realPath = rawPath;
      let st = null;
      for (const candPath of [rawPath, rawPath.normalize("NFC"), rawPath.normalize("NFD")]) {
        try {
          realPath = fs.realpathSync.native(candPath);
          st = fs.statSync(realPath);
          if (st) break;
        } catch {}
      }
      if (!st) {
        res.writeHead(wantMeta ? 200 : 404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, exists: false, isFile: false, isDirectory: false, realPath }));
        return;
      }
      if (!isAllowedGatewayFileRead(realPath, baseHome)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Protected credential or system path blocked" }));
        return;
      }
      const isFile = Boolean(st?.isFile() && !st?.isDirectory());
      const isDirectory = Boolean(st?.isDirectory());
      const ext = path.extname(realPath).replace(/^\./, "").toLowerCase();
      if (wantMeta || kind === "meta") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(
          JSON.stringify({
            ok: true,
            exists: true,
            isFile,
            isDirectory,
            realPath,
            ext,
            size: Number(st?.size) || 0,
          })
        );
        return;
      }
      if (!isFile) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, isDirectory, error: "Not a regular file" }));
        return;
      }
      const imageMimeMap = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        webp: "image/webp",
        gif: "image/gif",
        svg: "image/svg+xml",
        ico: "image/x-icon",
        bmp: "image/bmp",
        avif: "image/avif",
        heic: "image/heic",
        heif: "image/heif",
        tif: "image/tiff",
        tiff: "image/tiff",
      };
      if (kind === "image" && (Number(st.size) || 0) <= 25 * 1024 * 1024) {
        try {
          let bytes = null;
          let resolvedMime = "";
          if (process.platform === "darwin" && /^(?:heic|heif|tif|tiff)$/i.test(ext) && fs.existsSync("/usr/bin/sips")) {
            const cacheHash = crypto
              .createHash("sha1")
              .update(`${realPath}:${st.mtimeMs}:${st.size}`)
              .digest("hex")
              .slice(0, 16);
            const tmpPng = path.join(os.tmpdir(), `mhh-img-preview-${cacheHash}.png`);
            if (!fs.existsSync(tmpPng)) {
              await new Promise((resolve) => {
                execFile(
                  "/usr/bin/sips",
                  ["-s", "format", "png", realPath, "--out", tmpPng],
                  { timeout: 6000 },
                  () => resolve()
                );
              });
            }
            if (fs.existsSync(tmpPng)) {
              bytes = fs.readFileSync(tmpPng);
              resolvedMime = "image/png";
            }
          }
          if (!bytes) {
            bytes = fs.readFileSync(realPath);
          }
          // 优先以真实文件魔数（PNG / JPEG / GIF / WEBP）判定 MIME，彻底消除扩展名与编码不一致导致的图片裂开
          resolvedMime = resolvedMime || sniffImageMimeFromMagicBytes(bytes) || imageMimeMap[ext] || "";
          if (resolvedMime) {
            res.writeHead(200, {
              "Content-Type": resolvedMime,
              "Content-Length": bytes.length,
              "Cache-Control": "no-store",
              "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
            });
            res.end(bytes);
            return;
          }
        } catch {
          res.writeHead(500).end("Read failed");
          return;
        }
      }
      if (kind === "text") {
        try {
          const fd = fs.openSync(realPath, "r");
          let readBytes = 0;
          const cap = Math.min(Number(st.size) || 0, 96 * 1024);
          const buf = Buffer.alloc(cap);
          try {
            readBytes = cap > 0 ? fs.readSync(fd, buf, 0, cap, 0) : 0;
          } finally {
            try { fs.closeSync(fd); } catch {}
          }
          const body = buf.subarray(0, readBytes).toString("utf8");
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(
            JSON.stringify({
              ok: true,
              realPath,
              ext,
              truncated: (Number(st.size) || 0) > cap,
              body,
            })
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
        }
        return;
      }
      if (kind === "base64") {
        const maxUploadBytes = 16 * 1024 * 1024;
        const fSize = Number(st.size) || 0;
        if (fSize <= 0 || fSize > maxUploadBytes) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "File exceeds 16MB upload limit", size: fSize }));
          return;
        }
        const uploadMimeMap = {
          pdf: "application/pdf",
          tex: "application/x-tex",
          bib: "application/x-bibtex",
          md: "text/markdown",
          txt: "text/plain",
          csv: "text/csv",
          tsv: "text/tab-separated-values",
          json: "application/json",
          py: "text/x-python",
          ipynb: "application/x-ipynb+json",
          yaml: "application/yaml",
          yml: "application/yaml",
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          webp: "image/webp",
        };
        try {
          const bytes = fs.readFileSync(realPath);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(
            JSON.stringify({
              ok: true,
              name: path.basename(realPath),
              ext,
              size: bytes.length,
              mimeType: uploadMimeMap[ext] || "application/octet-stream",
              base64: bytes.toString("base64"),
            })
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
        }
        return;
      }
      res.writeHead(400).end("Unsupported kind");
      return;
    }

    // [ZH] 剪贴板粘贴附件落盘端点（支持 Cmd+V 直接粘贴截图/复制的图片或大段片段至当前会话输入框）
    // [EN] Clipboard paste attachment endpoint (persists Cmd+V pasted images/snippets into `~/.multi-harness-hub/attachments/`)
    if (pathname === "/clipboard-attachment" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const rawBody = await readUtf8BodyWithLimit(req, res, 28 * 1024 * 1024);
      if (rawBody === null) return;
      try {
        const payload = JSON.parse(rawBody || "{}");
        const dataUrl = String(payload.dataUrl || "");
        const m = /^data:([a-z0-9.+/-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
        if (!m) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Invalid base64 dataUrl" }));
          return;
        }
        const mime = m[1].toLowerCase();
        const extByMime = {
          "image/png": "png",
          "image/jpeg": "jpg",
          "image/jpg": "jpg",
          "image/webp": "webp",
          "image/gif": "gif",
          "image/bmp": "bmp",
          "image/svg+xml": "svg",
          "application/pdf": "pdf",
          "text/plain": "txt",
        };
        const ext = extByMime[mime] || String(payload.ext || "png").replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
        const buf = Buffer.from(m[2], "base64");
        if (!buf.length || buf.length > 20 * 1024 * 1024) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Attachment size out of bounds" }));
          return;
        }
        const attDir = path.join(baseHome, ".multi-harness-hub", "attachments");
        fs.mkdirSync(attDir, { recursive: true, mode: 0o700 });
        const d = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
        const digest = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
        const rawBase = String(payload.fileName || "")
          .replace(/\.[^.]+$/, "")
          .replace(/[^A-Za-z0-9._\u4e00-\u9fa5-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 36);
        const fileName = `${rawBase || "pasted-image"}-${stamp}-${digest}.${ext}`;
        const outPath = path.join(attDir, fileName);
        fs.writeFileSync(outPath, buf, { mode: 0o600 });
        try {
          const entries = fs
            .readdirSync(attDir)
            .map((name) => {
              const fp = path.join(attDir, name);
              try {
                const st = fs.statSync(fp);
                return st.isFile() ? { fp, mtimeMs: st.mtimeMs } : null;
              } catch {
                return null;
              }
            })
            .filter(Boolean)
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
          for (const old of entries.slice(180)) {
            try {
              fs.unlinkSync(old.fp);
            } catch {}
          }
        } catch {}
        const realPath = fs.realpathSync.native ? fs.realpathSync.native(outPath) : outPath;
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            path: realPath,
            realPath,
            name: fileName,
            ext,
            size: buf.length,
            isFile: true,
            isDirectory: false,
          })
        );
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    // [ZH] 原生系统级附件复制端点（支持将本地图片像素直接写入系统剪贴板，或复制文本/路径，确保跨应用 Cmd+V 即粘即用）
    // [EN] Native system-clipboard attachment copy endpoint (copies image pixels or file text/path directly to OS clipboard)
    if (pathname === "/copy-attachment" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const rawBody = await readUtf8BodyWithLimit(req, res, 64 * 1024);
      if (rawBody === null) return;
      try {
        const payload = JSON.parse(rawBody || "{}");
        const targetPath = String(payload.path || "").trim();
        const mode = String(payload.mode || "auto").toLowerCase();
        if (!targetPath || !path.isAbsolute(targetPath) || !fs.existsSync(targetPath)) {
          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "File not found" }));
          return;
        }
        const realPath = fs.realpathSync.native ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
        if (!isAllowedGatewayFileRead(realPath, baseHome)) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Protected credential or system path blocked" }));
          return;
        }
        const st = fs.statSync(realPath);
        const ext = path.extname(realPath).replace(/^\./, "").toLowerCase();
        const isImg = ["png", "jpg", "jpeg", "gif", "bmp", "tiff", "tif", "webp", "heic", "heif"].includes(ext);

        if (payload.dryRun === true) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: true,
              dryRun: true,
              copiedKind: st.isFile() && isImg && (mode === "auto" || mode === "image") ? "image" : mode === "path" || st.isDirectory() ? "path" : "text",
              realPath,
            })
          );
          return;
        }

        if (process.platform === "darwin" && st.isFile() && isImg && (mode === "auto" || mode === "image")) {
          const osaClass = ext === "jpg" || ext === "jpeg" ? "JPEG picture" : ext === "gif" ? "GIF picture" : ext === "tiff" || ext === "tif" ? "TIFF picture" : "«class PNGf»";
          const copiedImg = await new Promise((resolve) => {
            execFile(
              "/usr/bin/osascript",
              [
                "-e",
                "on run argv",
                "-e",
                `set the clipboard to (read (POSIX file (item 1 of argv)) as ${osaClass})`,
                "-e",
                "end run",
                realPath,
              ],
              { timeout: 4000 },
              (err) => resolve(!err)
            );
          });
          if (copiedImg) {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: true, copiedKind: "image", realPath }));
            return;
          }
        }

        const textToCopy =
          mode === "path" || st.isDirectory()
            ? realPath
            : st.isFile() && st.size <= 512 * 1024 && !isImg
              ? fs.readFileSync(realPath, "utf8")
              : realPath;

        if (process.platform === "darwin") {
          const copiedTxt = await new Promise((resolve) => {
            const child = spawn("/usr/bin/pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
            child.on("error", () => resolve(false));
            child.on("close", (code) => resolve(code === 0));
            child.end(Buffer.from(textToCopy, "utf8"));
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: copiedTxt, copiedKind: mode === "path" || st.isDirectory() ? "path" : "text", realPath }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, fallbackText: textToCopy, realPath }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    // [ZH] 通用文档/PPT/表格/文案/图片/代码语义差异端点（支持任意格式前后字词级对比，不限于代码）
    // [EN] Universal Document / PPT / Sheet / Copywriting / Image / Code Semantic Diff endpoint
    if (pathname === "/universal-diff" && req.method === "GET") {
      if (parsedUrl.searchParams.get("token") !== sessionToken && req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const filePath = String(parsedUrl.searchParams.get("path") || "").trim();
      const repoRoot = String(parsedUrl.searchParams.get("repoRoot") || "").trim();
      const gitStatus = String(parsedUrl.searchParams.get("gitStatus") || "").trim();
      const baseRef = String(parsedUrl.searchParams.get("baseRef") || "").trim();
      const preferRawSource = parsedUrl.searchParams.get("rawSource") === "1";
      if (!filePath || !path.isAbsolute(filePath)) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Invalid file path" }));
        return;
      }
      try {
        const diffRes = buildUniversalFileDiff({
          filePath,
          repoRoot,
          gitStatus,
          baseRef,
          preferRawSource,
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(diffRes));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    if (pathname === "/composer-drafts" && (req.method === "GET" || req.method === "POST")) {
      if (parsedUrl.searchParams.get("token") !== sessionToken && req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, drafts: readPersistedComposerDrafts() }));
        return;
      }
      const rawBody = await readUtf8BodyWithLimit(req, res, 512 * 1024);
      if (rawBody === null) return;
      try {
        const body = JSON.parse(rawBody || "{}");
        const cur = { ...readPersistedComposerDrafts() };
        if (body.drafts && typeof body.drafts === "object" && !Array.isArray(body.drafts)) {
          for (const [sKey, entry] of Object.entries(body.drafts)) {
            if (!sKey) continue;
            if (!entry || (!entry.text && (!Array.isArray(entry.attachments) || entry.attachments.length === 0))) {
              delete cur[sKey];
            } else {
              const prevTs = Number(cur[sKey]?.updatedAt) || 0;
              const nextTs = Number(entry.updatedAt) || Date.now();
              if (nextTs >= prevTs || body.force === true) {
                cur[sKey] = {
                  text: typeof entry.text === "string" ? entry.text.slice(0, 120000) : "",
                  selectionStart: Number.isInteger(entry.selectionStart) ? entry.selectionStart : 0,
                  selectionEnd: Number.isInteger(entry.selectionEnd) ? entry.selectionEnd : 0,
                  attachments: Array.isArray(entry.attachments) ? entry.attachments.slice(0, 32) : [],
                  chosenHarness: typeof entry.chosenHarness === "string" ? entry.chosenHarness : "",
                  updatedAt: nextTs,
                };
              }
            }
          }
        } else if (typeof body.sessionKey === "string" && body.sessionKey) {
          const entry = body.draft;
          if (!entry || (!entry.text && (!Array.isArray(entry.attachments) || entry.attachments.length === 0))) {
            delete cur[body.sessionKey];
          } else {
            cur[body.sessionKey] = {
              text: typeof entry.text === "string" ? entry.text.slice(0, 120000) : "",
              selectionStart: Number.isInteger(entry.selectionStart) ? entry.selectionStart : 0,
              selectionEnd: Number.isInteger(entry.selectionEnd) ? entry.selectionEnd : 0,
              attachments: Array.isArray(entry.attachments) ? entry.attachments.slice(0, 32) : [],
              chosenHarness: typeof entry.chosenHarness === "string" ? entry.chosenHarness : "",
              updatedAt: Number(entry.updatedAt) || Date.now(),
            };
          }
        }
        const saved = writePersistedComposerDrafts(cur);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, count: Object.keys(saved).length }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    if (pathname === "/meta" && req.method === "GET") {
      if (parsedUrl.searchParams.get("token") !== sessionToken && req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const { hubData, board } = controller.buildFullSnapshot();
      const sb = controller.buildSidebarStateMessage({ hubData, initialLoad: false });
      const tasks = board.taskBoard?.tasks || [];
      const done = tasks.filter((t) => t.status === "done").length;

      const rawSessionByKey = new Map(
        (hubData.sessions || []).map((s) => [`${s.harness}:${s.id}`, s])
      );
      trackedLiveLogPaths.clear();
      for (const fp of pinnedInspectorLogPaths) {
        if (fp) trackedLiveLogPaths.add(fp);
      }
      for (const s of (hubData.sessions || []).slice(0, 12)) {
        if (s?.filePath && (s.activityState === "running" || s.activityState === "needs_you" || trackedLiveLogPaths.size < 6)) {
          trackedLiveLogPaths.add(s.filePath);
        }
      }
      const liveCardByKey = new Map();
      for (const c of [
        ...(board.focusedProjectCards || []),
        ...(board.liveCards || []),
        ...(board.cards || []),
      ]) {
        if (c && c.harness && c.sessionId && !liveCardByKey.has(`${c.harness}:${c.sessionId}`)) {
          liveCardByKey.set(`${c.harness}:${c.sessionId}`, c);
        }
      }
      const projectSessionKeys = new Set();

      const orcaPanes = controller.state.orcaPanes || [];
      const promptQueuesBySessionKey = listAllPromptQueues({ baseHome });
      const mapSlimSession = (s, fallbackProjName = "", fallbackProjPath = "") => {
        const key = `${s.harness}:${s.id}`;
        const rawSess = rawSessionByKey.get(key) || s;
        const liveCard = liveCardByKey.get(key) || null;
        const effectiveProjPath = s.projectPath || fallbackProjPath || "";
        const allVerifiedFiles = collectVerifiedSessionFilesCached(rawSess, effectiveProjPath);
        const verifiedFiles = allVerifiedFiles.slice(0, 48);
        const isMergedGroup = Array.isArray(s.mergedSourceKeys) && s.mergedSourceKeys.length > 0;
        const matchedPane = orcaPanes.find(
          (p) => p.nativeSessionId === s.id || (p.harness === s.harness && p.title && p.title === s.title)
        );
        const checklist = Array.isArray(liveCard?.checklist) ? liveCard.checklist : [];
        const subs =
          Array.isArray(liveCard?.subagents) && liveCard.subagents.length > 0
            ? liveCard.subagents
            : Array.isArray(rawSess?.subagents)
              ? rawSess.subagents
              : [];
        const runningSubs = subs.filter((x) => x.status === "running");
        const useChecklist = checklist.length > 0;
        const ringDone = useChecklist
          ? checklist.filter((x) => x.status === "done" || x.status === "skipped").length
          : runningSubs.length > 0
            ? subs.filter((x) => x.status !== "running").length
            : 0;
        const ringTotal = useChecklist ? checklist.length : runningSubs.length > 0 ? subs.length : 0;
        const allStepsCompleted =
          useChecklist &&
          ringDone >= ringTotal &&
          !checklist.some((x) => x.status === "in_progress") &&
          runningSubs.length === 0;
        const activeStep =
          checklist.find((x) => x.status === "in_progress")?.title ||
          runningSubs[0]?.name ||
          runningSubs[0]?.role ||
          "";
        const stepBadge = !allStepsCompleted && ringTotal > 0 ? `${ringDone}/${ringTotal}` : "";
        const liveStepLine =
          [stepBadge, activeStep].filter(Boolean).join(" · ") ||
          (matchedPane?.state === "working" ? `Orca Live · ${matchedPane.title}` : "");
        const phaseSummary =
          allStepsCompleted && matchedPane?.state !== "working"
            ? ""
            : liveStepLine ||
              rawSess.phasesLabel ||
              (matchedPane?.state ? `Orca · ${matchedPane.state}` : "") ||
              (typeof rawSess.latestFocus === "string" ? rawSess.latestFocus.slice(0, 64) : "");
        const sessQueue = Array.isArray(promptQueuesBySessionKey[key]) ? promptQueuesBySessionKey[key] : [];
        return {
          id: s.id,
          harness: s.harness,
          title: s.title || s.id,
          meta: s.meta || "",
          continuedFrom: String(rawSess.continuedFrom || s.continuedFrom || ""),
          subagents: subs.slice(0, 8),
          queuedPromptCount: sessQueue.length,
          filePath: rawSess.filePath || s.filePath || "",
          projectName: s.projectName || fallbackProjName || "",
          projectPath: effectiveProjPath,
          activityState: s.activityState || "",
          livePaneState: matchedPane?.state || "",
          hasLiveOrcaPane: Boolean(matchedPane),
          allStepsCompleted,
          phaseSummary,
          isIdeAntigravity: isVsCodeAntigravityIdeTranscript(rawSess, rawSess.filePath || "", baseHome),
          gitDirtyCount: Number(s.gitDirtyCount) || 0,
          isMergedGroup,
          memoryCount: isMergedGroup ? s.mergedSourceKeys.length + 1 : 0,
          pinned: Boolean(s.pinned),
          updatedAt: Number(s.updatedAt) || 0,
          totalFileCount: allVerifiedFiles.length,
          files: verifiedFiles,
        };
      };

      const realProjects = (sb.projects || [])
        .filter((p) => p && p.path)
        .map((p) => {
          const sessions = (p.sessions || []).slice(0, 20).map((s) => {
            projectSessionKeys.add(`${s.harness}:${s.id}`);
            return mapSlimSession(s, p.name, p.path);
          });
          let projAct = "";
          if (sessions.some((s) => s.activityState === "running")) projAct = "running";
          else if (sessions.some((s) => s.activityState === "needs_you")) projAct = "needs_you";
          else if (sessions.some((s) => s.activityState === "unread")) projAct = "unread";

          let wfProjection = { stage: "", summary: "", revision: "", total: 0, done: 0 };
          let wfGoal = "";
          let wfTasks = [];
          try {
            const tb = getProjectTaskBoard({ projectPath: p.path, projectName: p.name, baseHome });
            wfProjection = projectWorkflowToOrcaWorkspaceStage(tb, projAct);
            wfGoal = String(tb?.goal || "");
            wfTasks = (Array.isArray(tb?.tasks) ? tb.tasks : []).slice(0, 6).map((t) => ({
              id: t.id,
              title: t.title,
              assignee: t.assignee || "antigravity",
              status: t.status || "todo",
              linkedSessionId: t.linkedSessionId || "",
            }));
          } catch {}

          let hasSharedMemory = false;
          let govSummary = {
            instructionLabels: [],
            instructionAlignment: "none",
            skillCount: 0,
            skillConflictCount: 0,
            provenanceCount: 0,
            hasProtectedGate: false,
          };
          try {
            const mp = resolveProjectMemoryPaths(p.path, p.name, baseHome);
            hasSharedMemory = Boolean(mp?.memoryFile && fs.existsSync(mp.memoryFile));
            const gov = inspectProjectGovernance({ projectPath: p.path, projectName: p.name, baseHome });
            govSummary = {
              instructionLabels: gov.instructions.map((i) => i.label),
              instructionAlignment: gov.instructionAlignment,
              skillCount: gov.skills.length,
              skillConflictCount: gov.skillConflicts.length,
              provenanceCount: gov.provenanceReceipts.length,
              hasProtectedGate: gov.hasProtectedGate,
            };
          } catch {}

          const gitFamily = resolveGitRepoFamily(p.path);
          return {
            id: p.id,
            name: p.name,
            path: p.path,
            folderBase: path.basename(p.path),
            parentProjectId: "",
            isGitRepo: gitFamily.isGitRepo,
            isGitWorktree: gitFamily.isGitWorktree,
            repoFamilyRoot: gitFamily.repoFamilyRoot || "",
            repoFamilyName: gitFamily.repoFamilyName || "",
            harnesses: Array.isArray(p.harnesses) ? p.harnesses : [p.harness].filter(Boolean),
            dirtyCount: Number(p.git?.dirtyCount) || 0,
            branch: p.git?.branch || "",
            worktrees: Array.isArray(p.git?.worktrees) ? p.git.worktrees : [],
            activityState: projAct,
            hasSharedMemory,
            governance: govSummary,
            workflowStage: wfProjection.stage,
            workflowSummary: wfProjection.summary,
            workflowRevision: wfProjection.revision,
            workflowGoal: wfGoal,
            workflowTasks: wfTasks,
            sessionCount: (p.sessions || []).length,
            updatedAt: Math.max(0, ...sessions.map((s) => Number(s.updatedAt) || 0)),
            sessions,
          };
        });

      const orcaWsList = controller.state.orcaWorkspaceMap?.workspaces || [];
      const orcaWsById = new Map(
        orcaWsList.filter((w) => w?.workspaceId).map((w) => [String(w.workspaceId), w])
      );
      const orcaRepoIdByNormPath = new Map();
      for (const w of orcaWsList) {
        if (w?.path && w?.repoId) {
          orcaRepoIdByNormPath.set(normalizePath(w.path).toLowerCase(), String(w.repoId));
        }
      }
      for (const p of realProjects) {
        const normP = p.path ? normalizePath(p.path).toLowerCase() : "";
        const normFam = p.repoFamilyRoot ? normalizePath(p.repoFamilyRoot).toLowerCase() : "";
        p.orcaRepoId =
          orcaRepoIdByNormPath.get(normP) ||
          (normFam ? orcaRepoIdByNormPath.get(normFam) : "") ||
          "";
      }

      // 融入 Orca 原生 `agent-session-domain.db` 专属会话（在 Apple Team-ID 签名 Electron 宿主内自动通过共享 `mhh-core.sock` Unix Socket <0.35ms 调用 Rust 引擎）
      const [orcaDomainSessions, asyncSubPrefixes, curFsPulse] = await Promise.all([
        rustBridge.readOrcaDomainSessionsAsync(baseHome),
        rustBridge.collectSubagentPrefixesAsync(baseHome),
        rustBridge.ecosystemFsPulseAsync(baseHome),
      ]);
      const baseStandaloneRaw = (sb.standaloneSessions || []).filter(
        (s) => s && !projectSessionKeys.has(`${s.harness}:${s.id}`) && !s.belongsToRealProject
      );
      const toBareHarnessIdKey = (harness, rawId) =>
        `${String(harness || "").toLowerCase()}:${String(rawId || "").replace(/^orca-/, "").toLowerCase()}`;
      const authoritativeStandaloneKeys = new Set(
        baseStandaloneRaw.map((s) => `${s.harness}:${s.id}`)
      );
      const authoritativeStandaloneBareKeys = new Set(
        baseStandaloneRaw.map((s) => toBareHarnessIdKey(s.harness, s.id))
      );
      const orcaMetaForStandaloneByBareKey = new Map();
      const extraOrcaStandaloneSessions = [];
      const isTopologicalSuperContainer = (candDir, knownProjPaths) => {
        if (!candDir) return true;
        if (isTooBroadDir(candDir, baseHome) || isStandaloneScratchDir(candDir, baseHome)) return true;
        try {
          if (fs.existsSync(path.join(candDir, ".git"))) return false;
        } catch {}
        for (const kp of knownProjPaths) {
          if (kp && isStrictSubpath(candDir, kp)) return true;
        }
        return false;
      };

      if (orcaDomainSessions.length > 0) {
        const companionOverlays = listCompanionSessionOverlays(baseHome);
        const topo = readProjectTopology(baseHome);
        const hiddenProjSet = new Set(
          (topo?.hiddenProjects || []).map((x) => String(x || "").toLowerCase())
        );
        const sessionOverrides = topo?.sessionOverrides || {};
        const seenBareSessionKeys = new Set(
          [...projectSessionKeys].map((k) => {
            const idx = k.indexOf(":");
            return idx >= 0 ? toBareHarnessIdKey(k.slice(0, idx), k.slice(idx + 1)) : k.toLowerCase();
          })
        );
        const projByNormPath = new Map(
          realProjects
            .filter((p) => p.path)
            .map((p) => [normalizePath(p.path).toLowerCase(), p])
        );
        const canonicalProjPaths = realProjects.map((p) => p.path).filter(Boolean);
        for (const ds of orcaDomainSessions) {
          if (!ds?.id || !ds?.harness) continue;
          if (
            isSessionTombstoned({
              harness: ds.harness,
              sessionId: ds.id,
              orcaSessionId: ds.orcaSessionId || "",
              baseHome,
            })
          ) {
            continue;
          }
          const metaOv = getSessionMetaOverride({
            harness: ds.harness,
            sessionId: ds.id,
            orcaSessionId: ds.orcaSessionId || "",
            baseHome,
          });
          if (metaOv?.archived === true) continue;
          const effectiveTitle = (typeof metaOv?.title === "string" && metaOv.title.trim()) || ds.title;
          const effectivePinned = typeof metaOv?.pinned === "boolean" ? metaOv.pinned : Boolean(ds.pinned);
          if (/^Review the chat transcript at /i.test(String(effectiveTitle || "").trim())) continue;
          const exactKey = `${ds.harness}:${ds.id}`;
          const bareKey = ds.orcaSessionId ? `${ds.harness}:${ds.orcaSessionId}` : "";
          const bareNormKey = toBareHarnessIdKey(ds.harness, ds.id);
          if (projectSessionKeys.has(exactKey) || seenBareSessionKeys.has(bareNormKey)) continue;

          const compOv =
            companionOverlays.get(exactKey) ||
            (bareKey && companionOverlays.get(bareKey)) ||
            (ds.orcaSessionId && companionOverlays.get(`${ds.harness}:orca-${ds.orcaSessionId}`)) ||
            null;
          const effectiveUpdatedAt = Math.max(Number(ds.updatedAt) || 0, Number(compOv?.updatedAtMs) || 0);
          const effectiveActivityState = compOv?.isRunning ? "running" : ds.activityState || "idle";
          const effectiveSummary = (compOv?.summary && String(compOv.summary).trim()) || ds.summary || "";

          // 尊重用户手工移项覆盖（`moveSessionToProject` / 拆为独立会话 `standalone: true`）
          const manualOv =
            sessionOverrides[exactKey] ||
            (bareKey && sessionOverrides[bareKey]) ||
            (ds.orcaSessionId && sessionOverrides[`${ds.harness}:orca-${ds.orcaSessionId}`]) ||
            null;

          // 权威独立会话保护（修复截图 1）：已在三厂原生存储中判定为独立对话的会话（如无 project_id 的 Codex 对话），
          // 即使在 Orca 当前打开某项目工作区时被点击查看过，也绝不被劫持塞入该项目！
          if (
            !manualOv &&
            (authoritativeStandaloneKeys.has(exactKey) || authoritativeStandaloneBareKeys.has(bareNormKey))
          ) {
            orcaMetaForStandaloneByBareKey.set(bareNormKey, {
              orcaSessionId: ds.orcaSessionId || "",
              orcaTabId: ds.orcaTabId || "",
            });
            continue;
          }

          // 优先使用手工归属覆盖，其次通过精确 `orcaWorkspaceId` 映射真实子工作区目录与 repoId
          const exactWsHit = ds.orcaWorkspaceId ? orcaWsById.get(String(ds.orcaWorkspaceId)) || null : null;
          const rawCandidatePath = manualOv
            ? manualOv.standalone
              ? ""
              : String(manualOv.projectPath || "")
            : ds.projectPath || exactWsHit?.path || "";
          const normDsPath = rawCandidatePath ? normalizePath(rawCandidatePath).toLowerCase() : "";
          if (
            normDsPath &&
            (hiddenProjSet.has(normDsPath) || hiddenProjSet.has(`proj:path:${normDsPath}`))
          ) {
            continue;
          }
          const isExistingRegisteredProj = Boolean(normDsPath && projByNormPath.has(normDsPath));
          const isContainerOrInvalid =
            Boolean(manualOv?.standalone) ||
            !normDsPath ||
            !fs.existsSync(rawCandidatePath) ||
            (!isExistingRegisteredProj &&
              !manualOv?.projectPath &&
              isTopologicalSuperContainer(rawCandidatePath, canonicalProjPaths));

          // 宽泛容器目录保护（修复截图 2 `Documents/Orca`）：落在非项目的父级容器目录或无项目目录的纯 Orca 会话直接归入 Standalone
          if (isContainerOrInvalid) {
            seenBareSessionKeys.add(bareNormKey);
            const stSlim = mapSlimSession({
              id: ds.id,
              orcaSessionId: ds.orcaSessionId || "",
              orcaTabId: ds.orcaTabId || "",
              harness: ds.harness,
              title: effectiveTitle,
              pinned: effectivePinned,
              projectPath: "",
              projectName: "",
              summary: effectiveSummary,
              updatedAt: effectiveUpdatedAt,
              activityState: effectiveActivityState,
              meta: ds.turnCount > 0 ? `${ds.turnCount} turns` : "",
              belongsToRealProject: false,
            });
            stSlim.pinned = effectivePinned || Boolean(stSlim.pinned);
            if (compOv?.isRunning) stSlim.livePaneState = "working";
            if (ds.orcaSessionId) stSlim.orcaSessionId = ds.orcaSessionId;
            if (ds.orcaTabId) stSlim.orcaTabId = ds.orcaTabId;
            extraOrcaStandaloneSessions.push(stSlim);
            continue;
          }

          const effectiveDsPath = rawCandidatePath;
          let targetProj = projByNormPath.get(normDsPath) || null;
          if (!targetProj) {
            const wsHit =
              exactWsHit ||
              orcaWsList.find((w) => w?.path && normalizePath(w.path).toLowerCase() === normDsPath) ||
              null;
            const fam = resolveGitRepoFamily(effectiveDsPath);
            const normFam = fam.repoFamilyRoot ? normalizePath(fam.repoFamilyRoot).toLowerCase() : "";
            const folderBase = path.basename(effectiveDsPath) || effectiveDsPath;
            targetProj = {
              id: `proj:path:${normDsPath}`,
              parentProjectId: "",
              orcaRepoId:
                String(wsHit?.repoId || "") ||
                orcaRepoIdByNormPath.get(normDsPath) ||
                (normFam ? orcaRepoIdByNormPath.get(normFam) || "" : ""),
              name: manualOv?.projectName || wsHit?.displayName || wsHit?.name || folderBase,
              folderBase,
              path: effectiveDsPath,
              isGitRepo: Boolean(fam.isGitRepo || (!wsHit?.isFolder && wsHit?.repoId)),
              isGitWorktree: Boolean(fam.isGitWorktree),
              repoFamilyRoot: fam.repoFamilyRoot || "",
              repoFamilyName: fam.repoFamilyName || "",
              harnesses: [ds.harness],
              dirtyCount: 0,
              branch: wsHit?.branch || "",
              worktrees: [],
              activityState: effectiveActivityState,
              hasSharedMemory: false,
              governance: null,
              workflowStage: "",
              workflowSummary: "",
              workflowRevision: "",
              sessionCount: 0,
              updatedAt: effectiveUpdatedAt,
              sessions: [],
            };
            realProjects.push(targetProj);
            projByNormPath.set(normDsPath, targetProj);
          }

          projectSessionKeys.add(exactKey);
          seenBareSessionKeys.add(bareNormKey);
          const slim = mapSlimSession(
            {
              id: ds.id,
              orcaSessionId: ds.orcaSessionId || "",
              orcaTabId: ds.orcaTabId || "",
              harness: ds.harness,
              title: effectiveTitle,
              pinned: effectivePinned,
              projectPath: effectiveDsPath,
              projectName: targetProj.name,
              summary: effectiveSummary,
              updatedAt: effectiveUpdatedAt,
              activityState: effectiveActivityState,
              meta: ds.turnCount > 0 ? `${ds.turnCount} turns` : "",
              belongsToRealProject: true,
            },
            targetProj.name,
            targetProj.path
          );
          slim.pinned = effectivePinned || Boolean(slim.pinned);
          if (compOv?.isRunning) {
            slim.livePaneState = "working";
            targetProj.activityState = "running";
          }
          if (ds.orcaSessionId) slim.orcaSessionId = ds.orcaSessionId;
          if (ds.orcaTabId) slim.orcaTabId = ds.orcaTabId;
          targetProj.sessions.push(slim);
          targetProj.sessions.sort(
            (a, b) => (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
          );
          targetProj.sessionCount = targetProj.sessions.length;
          targetProj.updatedAt = Math.max(Number(targetProj.updatedAt) || 0, effectiveUpdatedAt);
          if (!targetProj.harnesses.includes(ds.harness)) targetProj.harnesses.push(ds.harness);
        }
      }

      // 计算父子项目嵌套关系：
      // 严禁将独立 Git 仓库/工作树（如 `feat/per-workspace-env`）或不同 Orca `repoId` 的顶层项目误塞入外层普通文件夹（如 `~/Documents/Orca`）
      for (const child of realProjects) {
        const childNorm = normalizePath(child.path);
        const childFam = child.repoFamilyRoot ? normalizePath(child.repoFamilyRoot).toLowerCase() : "";
        let bestParent = null;
        for (const cand of realProjects) {
          if (cand.id === child.id) continue;
          if (child.orcaRepoId && cand.orcaRepoId && child.orcaRepoId !== cand.orcaRepoId) continue;
          if (child.isGitRepo || child.isGitWorktree || childFam) {
            const candFam = cand.repoFamilyRoot ? normalizePath(cand.repoFamilyRoot).toLowerCase() : "";
            if (!candFam || candFam !== childFam) continue;
          }
          const candNorm = normalizePath(cand.path);
          if (candNorm && childNorm && isStrictSubpath(candNorm, childNorm)) {
            if (!bestParent || candNorm.length > normalizePath(bestParent.path).length) {
              bestParent = cand;
            }
          }
        }
        if (bestParent) child.parentProjectId = bestParent.id;
      }

      // 独立会话严格排除已归属任意项目的会话，同时合并被宽泛容器目录隔离出的纯独立 Orca 会话（如原 `Documents/Orca` 下的纯问答）
      const standaloneSessions = [
        ...baseStandaloneRaw
          .filter((s) => !projectSessionKeys.has(`${s.harness}:${s.id}`))
          .map((s) => {
            const slim = mapSlimSession(s);
            const bareNormKey = toBareHarnessIdKey(s.harness, s.id);
            const orcaExtra = orcaMetaForStandaloneByBareKey.get(bareNormKey);
            if (orcaExtra?.orcaSessionId && !slim.orcaSessionId) slim.orcaSessionId = orcaExtra.orcaSessionId;
            if (orcaExtra?.orcaTabId && !slim.orcaTabId) slim.orcaTabId = orcaExtra.orcaTabId;
            return slim;
          }),
        ...extraOrcaStandaloneSessions,
      ]
        .sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)))
        .slice(0, 32);

      const subagentPrefixes = Array.isArray(asyncSubPrefixes)
        ? asyncSubPrefixes
        : collectInternalSubagentPrefixes(baseHome);
      const nowReconcileMs = Date.now();
      const shouldReconcileDb =
        (curFsPulse && server.__mhhLastReconciledPulse !== curFsPulse) ||
        nowReconcileMs - (server.__mhhLastReconciledAt || 0) >= 4000;
      if (shouldReconcileDb) {
        if (curFsPulse) server.__mhhLastReconciledPulse = curFsPulse;
        server.__mhhLastReconciledAt = nowReconcileMs;
        void rustBridge
          .reconcileEcosystemDatabasesAsync({
            baseHome,
            healAgySummaries: baseHome === HOME && !process.env.NODE_TEST_CONTEXT,
            subagentPrefixes,
            projects: realProjects.map((p) => ({ path: p.path, name: p.name })),
            sessions: realProjects.flatMap((p) =>
              (p.sessions || []).map((s) => ({
                id: s.id,
                harness: s.harness,
                title: s.title,
                projectPath: p.path || s.projectPath || "",
              }))
            ),
            standaloneSessions: standaloneSessions.map((s) => ({
              id: s.id,
              harness: s.harness,
              title: s.title,
            })),
          })
          .then((recRes) => {
            if (
              recRes &&
              (Number(recRes.vaultDeleted) > 0 ||
                Number(recRes.vaultUpdated) > 0 ||
                Number(recRes.parseCacheUpdated) > 0)
            ) {
              broadcastSse("hub.vaultReconciled", recRes);
            }
          })
          .catch(() => {});
      }

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          ok: true,
          seq: controller.state.seq,
          focusedProjectId: board.focusedProject?.id || "",
          focusedProjectPath: board.effectiveProjectPath || "",
          focusedProjectName: board.focusedProject?.name || "Workspace",
          workflowTotal: tasks.length,
          workflowDone: done,
          focusedTaskBoard: board.taskBoard || { goal: "", version: "", tasks: [] },
          focusedDeliverables: Array.isArray(board.studioDeliverables) ? board.studioDeliverables.slice(0, 8) : [],
          focusedGitRadar: board.gitRadar || null,
          liveCount:
            (board.focusedProjectCards || []).filter((c) => c.activityState === "running").length +
            realProjects.filter((p) => p.activityState === "running").length,
          subagentPrefixes,
          orcaWorkspaces: controller.state.orcaWorkspaceMap?.workspaces || [],
          orcaPanes: controller.state.orcaPanes || [],
          homeDir: baseHome,
          ecosystemConsent: readEcosystemConsent(baseHome),
          ecosystemSummary: readEcosystemIndex(baseHome)?.summary || null,
          modelEffortCatalog: {
            vendors: getDynamicVendorModelCatalog(baseHome),
            efforts: THINKING_EFFORT_TIERS,
          },
          runtimeModelEffort:
            typeof controller.getRuntimeModelEffortState === "function"
              ? controller.getRuntimeModelEffortState()
              : null,
          promptQueues: promptQueuesBySessionKey,
          activeInspectorSessionKeys:
            typeof controller.getActiveInspectorSessionKeys === "function"
              ? controller.getActiveInspectorSessionKeys()
              : [],
          composerDrafts: readPersistedComposerDrafts(),
          paperSignal: readPaperDeepReadSignal(baseHome),
          projects: realProjects,
          standaloneSessions,
          rustEngine: {
            active: Boolean(rustBridge.isNativeRustLoaded() || curFsPulse),
            backend: rustBridge.isNativeRustLoaded()
              ? "rust-napi"
              : curFsPulse
                ? "rust-daemon-uds"
                : "js-fallback",
            napiLoaded: rustBridge.isNativeRustLoaded(),
            fsPulse: curFsPulse,
          },
        })
      );
      return;
    }

    // [ZH] 原生 Rust 本地智能全局混合检索端点（统一检索记忆/技能、代码符号与行号、跨厂深层会话内容，支持 <1.5ms 实时预览与直达编辑）
    // [EN] Native Rust Local Intelligence Hybrid Omni-Search endpoint (Memory/Skills + Code Symbols/Lines + Deep Conversation Turns)
    if (pathname === "/omni-search" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const rawBody = await readUtf8BodyWithLimit(req, res, 512 * 1024);
      if (rawBody === null) return;
      try {
        const body = JSON.parse(rawBody || "{}");
        const query = String(body.query || "").trim();
        const domain = String(body.domain || "all").toLowerCase();
        const limit = Math.max(8, Math.min(120, Number(body.limit) || 64));

        let projectsPayload = Array.isArray(body.projects) ? body.projects : null;
        let sessionsPayload = Array.isArray(body.sessions) ? body.sessions : null;
        if (!projectsPayload || !sessionsPayload) {
          const { hubData } = controller.buildFullSnapshot();
          const sb = controller.buildSidebarStateMessage({ hubData, initialLoad: false });
          projectsPayload = (sb.projects || [])
            .filter((p) => p && p.path)
            .map((p) => ({ id: p.id, name: p.name, path: p.path }));
          sessionsPayload = (hubData.sessions || []).map((s) => ({
            id: s.id,
            harness: s.harness,
            title: s.title || s.id,
            projectName: s.projectName || "",
            projectPath: s.projectPath || "",
            filePath: s.filePath || "",
            summary: s.summary || s.latestFocus || "",
            updatedAt: Number(s.updatedAt) || 0,
            files: (s.files || []).slice(0, 20).map((f) => ({ name: f.name, path: f.path })),
          }));
        }

        const result = await rustBridge.omniSearchAsync({
          query,
          domain,
          limit,
          baseHome,
          projects: projectsPayload,
          sessions: sessionsPayload,
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, ...(result || { hits: [] }) }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err), hits: [] }));
      }
      return;
    }

    // [ZH] 原生 Rust 干细胞多语言架构诊断与渐进式重构蓝图端点（Strangler-Fig + Differential Shadow Verification）
    // [EN] Native Rust Stem-Cell Polyglot Architecture Vitality & Incremental Refactoring Blueprint endpoint
    if (pathname === "/evolution-audit" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const rawBody = await readUtf8BodyWithLimit(req, res, 64 * 1024);
      if (rawBody === null) return;
      try {
        const body = JSON.parse(rawBody || "{}");
        const targetPath = String(body.projectPath || controller.buildFullSnapshot()?.board?.effectiveProjectPath || "").trim();
        const audit = await rustBridge.analyzeProjectEvolutionAsync({
          projectPath: targetPath,
          baseHome,
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, ...(audit || {}) }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    // [ZH] 全局搜索直达分屏即时编辑落盘端点（支持在分屏代码/记忆编辑器内按 Cmd+S 直接原子保存）
    // [EN] Atomic local text file save endpoint for Omni-Search jump-to-edit split editor (Cmd+S)
    if (pathname === "/save-local-file" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);
      const rawBody = await readUtf8BodyWithLimit(req, res, 4 * 1024 * 1024);
      if (rawBody === null) return;
      try {
        const payload = JSON.parse(rawBody || "{}");
        const targetPath = String(payload.path || "").trim();
        const content = typeof payload.content === "string" ? payload.content : null;
        if (!targetPath || !path.isAbsolute(targetPath) || content === null) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Invalid path or content" }));
          return;
        }
        // 安全边界：严禁修改 /Applications/Orca.app 或系统目录，仅允许用户家目录或临时目录下的常规文件
        const normTarget = normalizePath(targetPath);
        const normHome = normalizePath(baseHome);
        const normTmp = normalizePath(os.tmpdir());
        if (
          normTarget.startsWith("/Applications/") ||
          (!normTarget.startsWith(normHome) && !normTarget.startsWith(normTmp))
        ) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: "Write outside user workspace denied" }));
          return;
        }
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        const tmpPath = `${targetPath}.mhh-save-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmpPath, content, "utf8");
        fs.renameSync(tmpPath, targetPath);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, savedBytes: Buffer.byteLength(content, "utf8"), path: targetPath }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }

    // [ZH] 底部/右侧内嵌 CLI 终端执行端点（持久化各项目 cwd，绝不污染中栏原生会话舞台）
    // [EN] Docked CLI Terminal execution endpoint (persists per-project cwd, zero Center-Stage PTY pollution)
    if (pathname === "/terminal-exec" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);

      const rawBody = await readUtf8BodyWithLimit(req, res, 64 * 1024);
      if (rawBody === null) return;

      if (!server.__mhhTermCwdMap) server.__mhhTermCwdMap = new Map();
      const cwdMap = server.__mhhTermCwdMap;

      try {
        const body = JSON.parse(rawBody || "{}");
        const isSystemScope = body.scope === "system" || !body.projectPath;
        const sessionKey = isSystemScope
          ? "__system__"
          : normalizePath(String(body.projectPath || baseHome)) || baseHome;
        const fallbackDir =
          !isSystemScope && fs.existsSync(sessionKey) && fs.statSync(sessionKey).isDirectory()
            ? sessionKey
            : baseHome;
        const storedState = cwdMap.get(sessionKey);
        const storedCwd = typeof storedState === "string" ? storedState : storedState?.cwd || "";
        const storedPrev = typeof storedState === "object" && storedState ? storedState.prev || "" : "";
        const initialCwd =
          storedCwd && fs.existsSync(storedCwd) && fs.statSync(storedCwd).isDirectory()
            ? storedCwd
            : fallbackDir;
        const cmd = String(body.command || "").trim();

        if (!cmd) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: true,
              cwd: initialCwd,
              homeDir: baseHome,
              stdout: "",
              stderr: "",
              exitCode: 0,
              durationMs: 0,
            })
          );
          return;
        }

        // [ZH] 内置处理单纯的 `cd` 目录切换并跨命令持久化（含复合分隔符 `;` / `&&` / `|` 的命令交由真实 shell 执行）
        // [EN] Handle standalone `cd` directory changes persistently (compound commands with `;` / `&&` / `|` run in the shell)
        const cdMatch = !/[;&|<>`\r\n$]/.test(cmd) ? cmd.match(/^cd(?:\s+(.+))?$/) : null;
        if (cdMatch) {
          const rawTarget = String(cdMatch[1] || "~").trim().replace(/^['"]|['"]$/g, "");
          const expanded =
            rawTarget === "~"
              ? baseHome
              : rawTarget.startsWith("~/")
                ? path.join(baseHome, rawTarget.slice(2))
                : rawTarget === "-"
                  ? (storedPrev && fs.existsSync(storedPrev) ? storedPrev : initialCwd)
                  : rawTarget;
          const resolved = path.resolve(initialCwd, expanded);
          if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                ok: false,
                cwd: initialCwd,
                homeDir: baseHome,
                stdout: "",
                stderr: `cd: no such directory: ${rawTarget}\n`,
                exitCode: 1,
                durationMs: 1,
              })
            );
            return;
          }
          const realNext = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
          if (cwdMap.size >= 32 && !cwdMap.has(sessionKey)) {
            const oldestKey = cwdMap.keys().next().value;
            if (oldestKey) cwdMap.delete(oldestKey);
          }
          cwdMap.set(sessionKey, { cwd: realNext, prev: initialCwd });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              ok: true,
              cwd: realNext,
              homeDir: baseHome,
              stdout: "",
              stderr: "",
              exitCode: 0,
              durationMs: 1,
            })
          );
          return;
        }

        const t0 = Date.now();
        const userShell =
          process.platform === "win32"
            ? process.env.ComSpec || "cmd.exe"
            : (process.env.SHELL && fs.existsSync(process.env.SHELL) && process.env.SHELL) ||
              (fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh");
        const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", cmd] : ["-lc", cmd];
        const extraSystemBins =
          process.platform === "win32"
            ? []
            : [
                path.join(baseHome, ".local", "bin"),
                path.join(baseHome, ".bun", "bin"),
                path.join(baseHome, ".cargo", "bin"),
                "/opt/homebrew/bin",
                "/opt/homebrew/sbin",
                "/usr/local/bin",
                "/Applications/Orca.app/Contents/Resources/bin",
              ];
        const mergedPath = [...extraSystemBins, String(process.env.PATH || "")]
          .filter(Boolean)
          .join(path.delimiter);

        execFile(
          userShell,
          shellArgs,
          {
            cwd: initialCwd,
            timeout: 25000,
            maxBuffer: 256 * 1024,
            env: {
              ...process.env,
              HOME: baseHome,
              PATH: mergedPath,
              TERM: "dumb",
              CLICOLOR: "0",
              FORCE_COLOR: "0",
            },
          },
          (err, stdout, stderr) => {
            const exitCode = err ? (typeof err.code === "number" ? err.code : 1) : 0;
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                ok: !err,
                cwd: initialCwd,
                homeDir: baseHome,
                stdout: String(stdout || "").slice(0, 96000),
                stderr: String(stderr || (err && !stderr ? err.message : "") || "").slice(0, 48000),
                exitCode,
                durationMs: Date.now() - t0,
              })
            );
          }
        );
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    if (pathname === "/rpc" && req.method === "POST") {
      if (req.headers["x-mhh-token"] !== sessionToken) {
        res.writeHead(403).end("Forbidden");
        return;
      }
      applySafeCorsOrigin(req, res);

      const rawBody = await readUtf8BodyWithLimit(req, res, 512 * 1024);
      if (rawBody === null) return;
      try {
        const { name, input } = JSON.parse(rawBody || "{}");
        let out;
        if (name === "hub.sidebarMessage") {
          out = await controller.handleSidebarMessage(input || {});
          if (input?.type === "openSession" && out?.domAction?.filePath) {
            pinnedInspectorLogPaths.clear();
            pinnedInspectorLogPaths.add(out.domAction.filePath);
          }
        } else if (name === "hub.nexusMessage") {
          out = await controller.handleNexusMessage(input || {});
        } else if (name === "hub.sidebarCatalog") {
          out = {
            catalog: controller.getSidebarCatalog(),
            seq: controller.state.seq,
          };
        } else if (name === "hub.activateDeepCoupling") {
          const rel = await maybePromptAndRelaunchBareOrca({
            baseHome,
            immediateRelaunch: true,
          });
          out = { ok: true, ...rel };
        } else if (name === "hub.sessionsRequest") {
          out = await controller.handleSessionsRequest(input || {});
        } else if (name === "hub.fetchBriefingImage") {
          out = await controller.fetchBriefingImage(input?.url || "", input?.offset || 0);
        } else if (name === "hub.pollState") {
          const sinceSeq = Number(input?.sinceSeq) || 0;
          const surface = String(input?.surface || "nexus");
          await controller.refreshOrcaPanes();
          const hostUiContext = controller.state.hostUiContext || null;
          const deepCouplingAttached = attachedTargets.size > 0;
          if (sinceSeq === controller.state.seq && !input?.force) {
            out = { changed: false, seq: controller.state.seq, hostUiContext, deepCouplingAttached };
          } else {
            const { hubData, board } = controller.buildFullSnapshot();
            out =
              surface === "sidebar"
                ? {
                    changed: true,
                    seq: controller.state.seq,
                    sidebarState: controller.buildSidebarStateMessage({ hubData, initialLoad: false }),
                    hostUiContext,
                    deepCouplingAttached,
                  }
                : {
                    changed: true,
                    seq: controller.state.seq,
                    board,
                    hostUiContext,
                    deepCouplingAttached,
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
    } catch (err) {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        }
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      } catch {}
    }
  });

  const stateDir = path.join(baseHome, ".multi-harness-hub", "orca-prism");
  const pidFile = path.join(stateDir, "daemon.pid");
  const preferredPortFile = path.join(stateDir, "preferred-port.json");

  // 稳定回环端口复用：生产宿主重启时优先尝试复用上一次绑定的 `127.0.0.1` 端口，消除端口旋转引发的瞬态 `Failed to fetch`
  // Stable loopback port reuse across worker restarts to eliminate transient `Failed to fetch` port-churn errors
  let preferredPort = 0;
  if (writePidRecord && ownerKind === "embedded-plugin") {
    for (const srcPath of [preferredPortFile, pidFile]) {
      if (preferredPort || !fs.existsSync(srcPath)) continue;
      try {
        const prevRec = JSON.parse(fs.readFileSync(srcPath, "utf8"));
        const directPort = Number(prevRec?.port) || 0;
        const m = String(prevRec?.gatewayOrigin || "").match(/:(\d+)\/?$/);
        const candPort = directPort || (m ? Number.parseInt(m[1], 10) : 0);
        if (
          Number.isInteger(candPort) &&
          candPort > 1024 &&
          candPort < 65535 &&
          (!prevRec?.owner || prevRec.owner === "embedded-plugin")
        ) {
          preferredPort = candPort;
        }
      } catch {}
    }
  }

  await new Promise((resolve, reject) => {
    const listenEphemeral = () => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    };
    if (!preferredPort) {
      listenEphemeral();
      return;
    }
    const onListenErr = () => {
      server.removeListener("listening", onListening);
      listenEphemeral();
    };
    const onListening = () => {
      server.removeListener("error", onListenErr);
      resolve();
    };
    server.once("error", onListenErr);
    server.once("listening", onListening);
    server.listen(preferredPort, "127.0.0.1");
  });
  server.on("error", () => {});
  const gatewayPort = server.address().port;
  const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
  if (writePidRecord && ownerKind === "embedded-plugin") {
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      atomicWriteTextSync(
        preferredPortFile,
        JSON.stringify({ owner: "embedded-plugin", port: gatewayPort, updatedAt: Date.now() }, null, 2) + "\n",
        { defaultMode: 0o600 }
      );
    } catch {}
  }

  async function isLiveEmbeddedOwnerInPidFileAsync() {
    if (!fs.existsSync(pidFile)) return false;
    try {
      const cur = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (
        cur?.owner === "embedded-plugin" &&
        Number.isInteger(cur.pid) &&
        cur.pid > 1 &&
        cur.pid !== process.pid &&
        typeof cur.gatewayOrigin === "string" &&
        /^http:\/\/127\.0\.0\.1:\d+$/.test(cur.gatewayOrigin)
      ) {
        // [ZH] 只要内嵌插件宿主 OS 进程存活（`kill(pid, 0)` 成功），独立守护进程严禁因瞬时 I/O 繁忙（>260ms）抢占网关并热切 ORIGIN，彻底根治运行中会话被切流中断
        // [EN] Never hijack gateway ownership while embedded-plugin OS PID is alive; only probe ECONNREFUSED with a generous 3000ms timeout
        process.kill(cur.pid, 0);
        const stateProbe = await new Promise((resolve) => {
          const req = http.get(`${cur.gatewayOrigin}/healthz`, { timeout: 3000 }, (res) => {
            res.resume();
            resolve(res.statusCode === 200 ? "ok" : "bad_status");
          });
          req.on("timeout", () => {
            req.destroy();
            resolve("busy_alive");
          });
          req.on("error", (err) => {
            resolve(err && err.code === "ECONNREFUSED" ? "refused" : "transient");
          });
        });
        if (stateProbe === "ok" || stateProbe === "busy_alive" || stateProbe === "transient") {
          return true;
        }
      }
    } catch {}
    return false;
  }

  function writeOwnPidRecordNow() {
    if (!writePidRecord) return;
    try {
      if (fs.existsSync(pidFile)) {
        const cur = JSON.parse(fs.readFileSync(pidFile, "utf8"));
        if (cur?.pid === process.pid && cur?.owner === ownerKind && cur?.gatewayOrigin === gatewayOrigin) {
          return;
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

  async function ensurePidRecordClaimedAsync() {
    if (!writePidRecord) return;
    if (ownerKind === "standalone-daemon" && (await isLiveEmbeddedOwnerInPidFileAsync())) {
      return;
    }
    writeOwnPidRecordNow();
  }

  if (ownerKind === "embedded-plugin") {
    writeOwnPidRecordNow();
  } else {
    void ensurePidRecordClaimedAsync();
  }

  function readClientSourceAndHash() {
    const clientPath = resolveClientScriptPath(pluginDir);
    const clientSource = fs.readFileSync(clientPath, "utf8");
    const buildHash = crypto.createHash("sha256").update(clientSource).digest("hex").slice(0, 16);
    return { clientSource, buildHash, activeKey: `${sessionToken}:${buildHash}` };
  }

  const discoveredMathAssets = discoverOrcaRendererMathAssets(baseHome);

  function buildClientBootstrapExpression() {
    const { clientSource, buildHash } = readClientSourceAndHash();
    const configPayload = {
      gatewayOrigin,
      token: sessionToken,
      buildHash,
      ownerKind,
      enableSse: Boolean(enableSse),
      subagentPrefixes: collectInternalSubagentPrefixes(baseHome),
      hostAssets: {
        katexJs: discoveredMathAssets.katexJs,
        katexCss: discoveredMathAssets.katexCss,
      },
    };
    return `(() => {\nif (typeof window === "undefined" || window !== window.top) return;\nwindow.__MHH_ORCA_PRISM_CONFIG__ = ${JSON.stringify(configPayload)};\nconst __mhhRunBoot = () => {\n${clientSource}\n};\nif (document.head && document.body) __mhhRunBoot();\nelse document.addEventListener("DOMContentLoaded", __mhhRunBoot, { once: true });\n})();`;
  }

  // [ZH] 检测 Orca 渲染层中 Multi-Harness Hub 插件是否处于启用态（同时校验 DOM 光学挂载健康度，若半初始化中断则自动重注恢复）
  // [EN] Probe whether Multi-Harness Hub is enabled inside Orca's renderer plugin manager and verify healthy DOM mount
  const CHECK_PLUGIN_ENABLED_EXPR = `(async () => {
    try {
      const activeOwner = window.__MHH_ORCA_PRISM_CONFIG__?.ownerKind || "";
      const activeBuildHash = window.__MHH_ORCA_PRISM_CONFIG__?.buildHash || "";
      const hasHotswap = typeof window.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__ === "function";
      const domHealthy = Boolean(document.getElementById("mhh-orca-prism-style") && typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === "function");
      const activeVal = domHealthy ? (window.__MHH_ORCA_PRISM_ACTIVE__ || "") : "";
      if (typeof window.api?.plugins?.list !== "function") return { enabled: true, active: activeVal, activeOwner, activeBuildHash, hasHotswap };
      const list = await window.api.plugins.list();
      if (!Array.isArray(list)) return { enabled: true, active: activeVal, activeOwner, activeBuildHash, hasHotswap };
      const hit = list.find((p) => p && (String(p.pluginKey || "").endsWith(".multi-harness-hub") || p.name === "Multi-Harness Hub"));
      if (!hit) return { enabled: false, reason: "uninstalled", active: activeVal, activeOwner, activeBuildHash, hasHotswap };
      const st = String(hit.status || "").toLowerCase();
      // 仅当用户在 Orca 插件面板显式禁用（enabled === false 或 status === "disabled"）或卸载时才触发卸载还原；
      // 绝不将 worker 空闲/重启过渡态（"stopped" / "idle" / "starting" / "inactive"）误判为用户关闭插件！
      const disabled = hit.enabled === false || st === "disabled";
      return { enabled: !disabled, status: st, active: activeVal, activeOwner, activeBuildHash, hasHotswap };
    } catch {
      const domHealthy = Boolean(document.getElementById("mhh-orca-prism-style") && typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === "function");
      return {
        enabled: true,
        active: domHealthy ? (window.__MHH_ORCA_PRISM_ACTIVE__ || "") : "",
        activeOwner: window.__MHH_ORCA_PRISM_CONFIG__?.ownerKind || "",
        activeBuildHash: window.__MHH_ORCA_PRISM_CONFIG__?.buildHash || "",
        hasHotswap: typeof window.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__ === "function",
      };
    }
  })()`;

  async function detachAndTeardownTarget(cdp, sessionId, targetId, { onlyIfOwned = false } = {}) {
    const prevScriptId = scriptIdsByTarget.get(targetId);
    if (prevScriptId) {
      scriptIdsByTarget.delete(targetId);
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevScriptId }, sessionId).catch(() => {});
    }
    const teardownExpr = onlyIfOwned
      ? `if (typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === "function" && (!window.__MHH_ORCA_PRISM_CONFIG__ || window.__MHH_ORCA_PRISM_CONFIG__.gatewayOrigin === ${JSON.stringify(gatewayOrigin)})) { window.__MHH_ORCA_PRISM_TEARDOWN__(); }`
      : `if (typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === "function") { window.__MHH_ORCA_PRISM_TEARDOWN__(); }`;
    await cdp
      .send(
        "Runtime.evaluate",
        {
          expression: teardownExpr,
          awaitPromise: false,
        },
        sessionId
      )
      .catch(() => {});
    attachedTargets.delete(targetId);
  }

  async function injectIntoPageSession(cdp, sessionId, targetId) {
    if (attachedTargets.has(targetId)) return;
    try {
      await cdp.send("Page.enable", {}, sessionId);
      await cdp.send("Runtime.enable", {}, sessionId);
      const statusProbe = await cdp
        .send("Runtime.evaluate", { expression: CHECK_PLUGIN_ENABLED_EXPR, awaitPromise: true, returnByValue: true }, sessionId)
        .catch(() => null);
      if (statusProbe?.result?.value && statusProbe.result.value.enabled === false) {
        await detachAndTeardownTarget(cdp, sessionId, targetId);
        return;
      }
      if (
        ownerKind === "standalone-daemon" &&
        statusProbe?.result?.value?.active &&
        statusProbe.result.value.activeOwner === "embedded-plugin"
      ) {
        return;
      }
      attachedTargets.set(targetId, sessionId);
      const { buildHash } = readClientSourceAndHash();
      const expr = buildClientBootstrapExpression();
      const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: expr }, sessionId).catch(() => null);
      if (added?.identifier) {
        scriptIdsByTarget.set(targetId, added.identifier);
      }
      const curProbe = statusProbe?.result?.value;
      if (curProbe?.active && curProbe.activeBuildHash === buildHash && curProbe.hasHotswap) {
        const hotswapExpr = `window.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__?.(${JSON.stringify({
          gatewayOrigin,
          token: sessionToken,
          ownerKind,
          buildHash,
        })});`;
        await cdp.send("Runtime.evaluate", { expression: hotswapExpr, awaitPromise: false }, sessionId);
      } else {
        await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: false }, sessionId);
      }
    } catch {
      attachedTargets.delete(targetId);
    }
  }

  const trackedLiveLogPaths = new Set();
  const pinnedInspectorLogPaths = new Set();

  // [ZH] 跨端磁盘与终端同步脉冲指纹：同时追踪 VS Code Hub 配置、三家会话库增删改及当前活跃会话的实时 transcript/rollout 步进（<0.1ms O(1) stat）
  // [EN] Cross-harness disk & live transcript sync pulse: tracks session create/delete/rename AND live step transitions (0/5 -> 5/5 auto-hide)
  function computeCrossHarnessDiskPulse() {
    const statSig = (p) => {
      try {
        const s = fs.statSync(p);
        return `${Math.round(s.mtimeMs)}:${s.size}`;
      } catch {
        return "0";
      }
    };
    const hubRoot = path.join(baseHome, ".multi-harness-hub");
    const codexRoot = path.join(baseHome, ".codex");
    const claudeProjects = path.join(baseHome, ".claude", "projects");
    const agyRoot = path.join(baseHome, ".gemini", "antigravity");
    const agyCliRoot = path.join(baseHome, ".gemini", "antigravity-cli");
    const agyBrain = path.join(agyRoot, "brain");
    const agyDb =
      process.platform === "darwin"
        ? path.join(baseHome, "Library", "Application Support", "Antigravity", "User", "globalStorage", "state.vscdb")
        : path.join(baseHome, ".config", "Antigravity", "User", "globalStorage", "state.vscdb");
    const projMemDir = path.join(hubRoot, "project-memory");
    let projBucketSig = "0";
    try {
      if (fs.existsSync(projMemDir)) {
        const buckets = fs.readdirSync(projMemDir).slice(0, 24);
        projBucketSig = buckets.map((b) => `${b}:${statSig(path.join(projMemDir, b))}`).join(",");
      }
    } catch {}
    const mergedWatchPaths = [...new Set([...pinnedInspectorLogPaths, ...trackedLiveLogPaths])].slice(0, 10);
    const liveLogSigs = mergedWatchPaths.map((fp) => `${fp}=${statSig(fp)}`);
    return [
      typeof controller?.registry?.computeFingerprint === "function"
        ? controller.registry.computeFingerprint(controller.state?.enabledHarnesses)
        : "0",
      statSig(path.join(hubRoot, "project-topology.json")),
      statSig(path.join(hubRoot, "project-aliases.json")),
      statSig(path.join(hubRoot, "model-effort-runtime.json")),
      statSig(path.join(hubRoot, "prompt-queues.json")),
      statSig(path.join(hubRoot, "deleted-antigravity-sessions.json")),
      statSig(resolveDeletedSessionsStorePath(baseHome)),
      statSig(resolveSessionMetaOverridesPath(baseHome)),
      statSig(path.join(hubRoot, "session-groups.json")),
      statSig(path.join(hubRoot, "single-session-memory.json")),
      statSig(path.join(hubRoot, "path-remaps.json")),
      statSig(path.join(hubRoot, "session-extra-files.json")),
      statSig(path.join(hubRoot, "mergers-ledger.json")),
      statSig(path.join(hubRoot, "orca-ecosystem-consent.json")),
      statSig(path.join(hubRoot, "orca-inspector-turns")),
      projBucketSig,
      statSig(path.join(hubRoot, "memory")),
      statSig(agyBrain),
      statSig(path.join(agyRoot, "conversations")),
      statSig(path.join(agyCliRoot, "conversations")),
      statSig(path.join(agyRoot, "conversation_summaries.db")),
      statSig(path.join(agyRoot, "conversation_summaries.db-wal")),
      statSig(path.join(agyCliRoot, "conversation_summaries.db")),
      statSig(path.join(agyCliRoot, "conversation_summaries.db-wal")),
      statSig(agyDb),
      statSig(`${agyDb}-wal`),
      statSig(path.join(codexRoot, "state_5.sqlite")),
      statSig(path.join(codexRoot, "state_5.sqlite-wal")),
      statSig(path.join(codexRoot, "sessions")),
      statSig(claudeProjects),
      ...liveLogSigs,
    ].join("|");
  }

  let bareOrcaChecked = false;
  let reconcileInFlight = null;
  function reconcileCdpConnection() {
    if (reconcileInFlight) return reconcileInFlight;
    reconcileInFlight = reconcileCdpConnectionImpl().finally(() => {
      reconcileInFlight = null;
    });
    return reconcileInFlight;
  }

  async function reconcileCdpConnectionImpl() {
    if (stopped) return { attachedCount: 0 };
    // 若独立守护进程发现内嵌插件已正式接管 daemon.pid 且网关真实存活，则立即静默让出 CDP 控制权（不触发页面 teardown，也不触发 launchd 重启风暴）
    if (writePidRecord && ownerKind === "standalone-daemon" && (await isLiveEmbeddedOwnerInPidFileAsync())) {
      const prevClient = browserClient;
      browserClient = null;
      if (prevClient) {
        try {
          prevClient.close();
        } catch {}
      }
      attachedTargets.clear();
      scriptIdsByTarget.clear();
      return { attachedCount: 0, reason: "yielded_to_embedded_plugin" };
    }
    await ensurePidRecordClaimedAsync();
    const info = readOrcaDevToolsPortInfo(effectiveUserDataDir, baseHome);
    if (!info) {
      if (autoPromptBareOrca && !bareOrcaChecked) {
        bareOrcaChecked = true;
        void maybePromptAndRelaunchBareOrca({ baseHome }).then((r) => {
          if (
            r?.action === "cooldown_skip" ||
            r?.action === "already_attached_or_not_running" ||
            r?.action === "prompt_in_flight"
          ) {
            bareOrcaChecked = false;
          }
        });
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
      const liveClient = browserClient;
      try {
        const { targetInfos } = await liveClient.send("Target.getTargets", {});
        const liveMainIds = new Set(
          (targetInfos || []).filter(isOrcaMainWorkbenchTarget).map((t) => t.targetId)
        );
        for (const [tid, sid] of Array.from(attachedTargets.entries())) {
          if (!liveMainIds.has(tid)) {
            attachedTargets.delete(tid);
            scriptIdsByTarget.delete(tid);
            if (sid) {
              await liveClient.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
            }
          }
        }
        for (const t of targetInfos || []) {
          if (!isOrcaMainWorkbenchTarget(t)) continue;
          if (attachedTargets.has(t.targetId)) {
            const sid = attachedTargets.get(t.targetId);
            const probe = await liveClient
              .send(
                "Runtime.evaluate",
                {
                  expression: CHECK_PLUGIN_ENABLED_EXPR,
                  awaitPromise: true,
                  returnByValue: true,
                },
                sid
              )
              .catch(() => null);
            const val = probe?.result?.value;
            if (val && val.enabled === false) {
              await detachAndTeardownTarget(liveClient, sid, t.targetId);
              continue;
            }
            if (ownerKind === "standalone-daemon" && val?.active && val.activeOwner === "embedded-plugin") {
              attachedTargets.delete(t.targetId);
              continue;
            }
            const { activeKey: expectedActiveKey, buildHash: expectedBuildHash } = readClientSourceAndHash();
            if (val?.active && val.active !== expectedActiveKey && val.activeBuildHash === expectedBuildHash && val.hasHotswap) {
              const prevScriptId = scriptIdsByTarget.get(t.targetId);
              if (prevScriptId) {
                scriptIdsByTarget.delete(t.targetId);
                await liveClient
                  .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevScriptId }, sid)
                  .catch(() => {});
              }
              const expr = buildClientBootstrapExpression();
              const added = await liveClient
                .send("Page.addScriptToEvaluateOnNewDocument", { source: expr }, sid)
                .catch(() => null);
              if (added?.identifier) scriptIdsByTarget.set(t.targetId, added.identifier);
              const hotswapExpr = `window.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__?.(${JSON.stringify({
                gatewayOrigin,
                token: sessionToken,
                ownerKind,
                buildHash: expectedBuildHash,
              })});`;
              await liveClient.send("Runtime.evaluate", { expression: hotswapExpr, awaitPromise: false }, sid).catch(() => {});
              continue;
            }
            if (!val || val.active !== expectedActiveKey) {
              const prevScriptId = scriptIdsByTarget.get(t.targetId);
              if (prevScriptId) {
                scriptIdsByTarget.delete(t.targetId);
                await liveClient
                  .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevScriptId }, sid)
                  .catch(() => {});
              }
              attachedTargets.delete(t.targetId);
            } else {
              continue;
            }
          }
          const attached = await liveClient
            .send("Target.attachToTarget", { targetId: t.targetId, flatten: true })
            .catch(() => null);
          if (attached?.sessionId) {
            await injectIntoPageSession(liveClient, attached.sessionId, t.targetId);
          }
        }
        if (attachedTargets.size > 0) bareOrcaChecked = false;
        return { attachedCount: attachedTargets.size, port: info.port };
      } catch {
        const deadClient = browserClient === liveClient ? browserClient : liveClient;
        if (browserClient === liveClient) browserClient = null;
        if (deadClient) {
          try {
            deadClient.close();
          } catch {}
        }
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
          pageClientsByTarget.set(t.id, pageClient);
          pageClient.onClose = () => {
            attachedTargets.delete(t.id);
            pageClientsByTarget.delete(t.id);
          };
          await injectIntoPageSession(pageClient, "", t.id);
        }
      }
    } catch {}

    if (attachedTargets.size > 0) {
      bareOrcaChecked = false;
    } else if (autoPromptBareOrca && !bareOrcaChecked) {
      bareOrcaChecked = true;
      void maybePromptAndRelaunchBareOrca({ baseHome }).then((r) => {
        if (
          r?.action === "cooldown_skip" ||
          r?.action === "already_attached_or_not_running" ||
          r?.action === "prompt_in_flight"
        ) {
          bareOrcaChecked = false;
        }
      });
    }

    return { attachedCount: attachedTargets.size, port: info.port };
  }

  let watchTimer = null;
  let fsWatcherDisposable = null;
  let lastDiskPulseSig = computeCrossHarnessDiskPulse();
  let lastDiskPulsePollAt = 0;
  let lastOrcaPanesSig = "";
  let lastOrcaPanesPollAt = 0;
  let lastCdpReconcileAt = 0;
  async function checkExternalSyncPulse() {
    if (stopped || sseClients.size === 0) return;
    try {
      const now = Date.now();
      const hasActiveTurn =
        (typeof controller.getActiveInspectorSessionKeys === "function" &&
          controller.getActiveInspectorSessionKeys().length > 0) ||
        (controller.state.orcaPanes || []).some((p) => p.state === "working");
      // 当内核 FSEvents 已挂载且当前无运行中任务时，将兜底 stat 轮询与 `orca worktree ps` 节流至 3.2s / 8s，将空闲 CPU 压降至 < 0.5%
      const pulseInterval = fsWatcherDisposable && !hasActiveTurn ? 3200 : 950;
      if (now - lastDiskPulsePollAt < pulseInterval) return;
      lastDiskPulsePollAt = now;

      const nextPulse = computeCrossHarnessDiskPulse();
      const panesInterval = hasActiveTurn ? 2200 : 8000;
      if (now - lastOrcaPanesPollAt >= panesInterval) {
        lastOrcaPanesPollAt = now;
        await controller.refreshOrcaPanes();
      }
      const panesSig = (controller.state.orcaPanes || [])
        .map((p) => `${p.terminalId}:${p.harness}:${p.state}:${p.title}`)
        .join("|");
      if (nextPulse !== lastDiskPulseSig || panesSig !== lastOrcaPanesSig) {
        lastDiskPulseSig = nextPulse;
        lastOrcaPanesSig = panesSig;
        controller.invalidateAllCaches?.();
        controller.bumpState({ source: "crossHarnessSync" });
      }
    } catch {}
  }

  // [ZH] 内核级 FSEvents 亚秒级实时同步（<200ms）：外部 VS Code 或任一终端新建/步进对话时无需轮询即可立即推送 SSE 更新
  // [EN] Sub-second (<200ms) kernel FSEvents watch across all 3 harnesses + Hub config stores for real-time cross-terminal sync
  if (typeof controller?.registry?.watch === "function") {
    try {
      fsWatcherDisposable = controller.registry.watch(
        (changedId) => {
          if (stopped) return;
          lastDiskPulseSig = computeCrossHarnessDiskPulse();
          controller.invalidateAllCaches?.();
          controller.bumpState({ source: `fsWatch:${changedId || "disk"}` });
        },
        { debounceMs: 110, maxWaitMs: 260 }
      );
    } catch {}
  }

  const devToolsDirWatchers = [];
  const cdpBurstTimers = new Set();
  function scheduleRapidCdpBurst() {
    if (stopped) return;
    for (const delayMs of [0, 35, 110, 280, 620]) {
      const tm = setTimeout(() => {
        cdpBurstTimers.delete(tm);
        if (stopped) return;
        lastCdpReconcileAt = Date.now();
        void reconcileCdpConnection();
      }, delayMs);
      if (typeof tm.unref === "function") tm.unref();
      cdpBurstTimers.add(tm);
    }
  }

  if (autoAttach) {
    const candidateWatchDirs = new Set([effectiveUserDataDir]);
    if (effectiveUserDataDir) {
      const parent = path.dirname(effectiveUserDataDir);
      const base = path.basename(effectiveUserDataDir);
      if (base === "Orca") candidateWatchDirs.add(path.join(parent, "orca"));
      else if (base === "orca") candidateWatchDirs.add(path.join(parent, "Orca"));
    }
    for (const dir of candidateWatchDirs) {
      try {
        if (!dir || !fs.existsSync(dir)) continue;
        const w = fs.watch(dir, (_evt, filename) => {
          if (stopped) return;
          const nm = String(filename || "").toLowerCase();
          if (!nm || nm.includes("devtoolsactiveport") || nm.includes("singleton") || nm.includes("orca-runtime")) {
            bareOrcaChecked = false;
            scheduleRapidCdpBurst();
          }
        });
        w.on("error", () => {
          try {
            w.close();
          } catch {}
        });
        if (typeof w.unref === "function") w.unref();
        devToolsDirWatchers.push(w);
      } catch {}
    }

    await reconcileCdpConnection();
    lastCdpReconcileAt = Date.now();
    watchTimer = setInterval(() => {
      const now = Date.now();
      const targetInterval = attachedTargets.size === 0 ? 680 : 1800;
      if (now - lastCdpReconcileAt >= targetInterval) {
        lastCdpReconcileAt = now;
        void reconcileCdpConnection();
      }
      void checkExternalSyncPulse();
    }, 680);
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
    triggerBareOrcaRelaunch: (opts = {}) =>
      maybePromptAndRelaunchBareOrca({ baseHome, ...opts }),
    async close() {
      stopped = true;
      if (watchTimer) clearInterval(watchTimer);
      for (const tm of cdpBurstTimers) clearTimeout(tm);
      cdpBurstTimers.clear();
      for (const w of devToolsDirWatchers) {
        try {
          w.close();
        } catch {}
      }
      devToolsDirWatchers.length = 0;
      if (fsWatcherDisposable && typeof fsWatcherDisposable.dispose === "function") {
        try {
          fsWatcherDisposable.dispose();
        } catch {}
      }
      fsWatcherDisposable = null;
      if (typeof unsubscribeController === "function") unsubscribeController();
      // 优先立即关闭回环 HTTP 服务并释放端口，确保新启动的插件 Worker 可在同一毫秒内零冲突复用 preferredPort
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
      try {
        server.closeAllConnections?.();
      } catch {}
      await new Promise((resolve) => server.close(resolve));

      const closingBrowserClient = browserClient;
      browserClient = null;
      const preserveLiveDomForHotswap = ownerKind === "embedded-plugin" && writePidRecord;
      if (closingBrowserClient && !closingBrowserClient.closed) {
        for (const [tid, sid] of Array.from(attachedTargets.entries())) {
          if (preserveLiveDomForHotswap) {
            const prevScriptId = scriptIdsByTarget.get(tid);
            if (prevScriptId) {
              scriptIdsByTarget.delete(tid);
              await closingBrowserClient
                .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: prevScriptId }, sid)
                .catch(() => {});
            }
            attachedTargets.delete(tid);
          } else {
            await detachAndTeardownTarget(closingBrowserClient, sid, tid, { onlyIfOwned: true });
          }
        }
        try {
          closingBrowserClient.close();
        } catch {}
      }
      for (const [tid, pageClient] of Array.from(pageClientsByTarget.entries())) {
        if (!pageClient.closed) {
          if (!preserveLiveDomForHotswap) {
            await detachAndTeardownTarget(pageClient, "", tid, { onlyIfOwned: true }).catch(() => {});
          }
          pageClient.close();
        }
      }
      pageClientsByTarget.clear();
    },
  };
}

module.exports = {
  resolveOrcaUserDataDir,
  readOrcaDevToolsPortInfo,
  collectInternalSubagentPrefixes,
  isOrcaMainWorkbenchTarget,
  detectBareOrcaMainProcessAsync,
  detectPreferredUiChinese,
  ensureDetachedOrcaRelauncherApp,
  triggerDetachedOrcaRelaunch,
  maybePromptAndRelaunchBareOrca,
  startEmbeddedOrcaPrism,
};
