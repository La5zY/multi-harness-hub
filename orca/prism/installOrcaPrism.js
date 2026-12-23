#!/usr/bin/env node
/**
 * Multi-Harness Hub · Orca Prism 无损部署与守护管理器（100% 不改 `/Applications/Orca.app`）
 *
 * 执行职责：
 * 1. 构建并安装 `orca-plugin`（单文件 trusted-worker、42 工具独立 MCP 服务、Liquid Glass 深浅色主题、精选项目同步）
 * 2. 将 `orcaPrismDaemon.js` 作为后台守护进程拉起（记录 PID 与日志至 `~/.multi-harness-hub/orca-prism/`）
 * 3. 在 macOS 上生成与 `Antigravity Prism.app` 同构的无损包装启动器 `Orca Prism.app`（位于 `~/Documents/Orca/Orca Prism.app`）：
 *    - 若 Orca 未运行：直接以 `--remote-debugging-port=0` 启动 `/Applications/Orca.app`；
 *    - 若 Orca 已运行但未开 CDP 端口：弹出温和重启确认框，优雅退出后开启深度耦合工作台；
 *    - 若已开启：直接切到前台。
 * 4. 支持 `--status` 状态诊断与 `--remove` 一键卸载。
 */
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const {
  installOrcaPluginLocally,
  detectActiveAgentTurnOnHost,
} = require("../../scripts/build-orca-plugin");
const {
  resolveOrcaUserDataDir,
  readOrcaDevToolsPortInfo,
  detectBareOrcaMainProcessAsync,
  ensureDetachedOrcaRelauncherApp,
  triggerDetachedOrcaRelaunch,
} = require("./orcaPrismDaemon");
const { HOME } = require("../../src/core/workspacePaths");
const { findBinary } = require("../../src/core/cliProcesses");
const { atomicWriteTextSync } = require("../../src/core/fileStore");
const { ensureRustCoreDaemon } = require("../../src/core/rustBridge");

const REPO_DAEMON_SCRIPT = path.join(__dirname, "orcaPrismDaemon.js");
const LAUNCH_AGENT_LABEL = "com.open-harness.orca-prism";

function resolvePrismStateDir(baseHome = HOME) {
  return path.join(baseHome, ".multi-harness-hub", "orca-prism");
}

function resolvePermanentDaemonScript(baseHome = HOME) {
  const permanentPath = path.join(resolvePrismStateDir(baseHome), "runtime", "orcaPrismDaemon.cjs");
  return fs.existsSync(permanentPath) ? permanentPath : REPO_DAEMON_SCRIPT;
}

function resolveStableSystemNodeBin(preferredNode = "") {
  if (preferredNode && fs.existsSync(preferredNode) && !preferredNode.includes(".app/Contents/")) {
    return preferredNode;
  }
  for (const cand of [
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
    findBinary("node"),
    process.execPath,
  ]) {
    if (cand && fs.existsSync(cand) && !cand.includes("Visual Studio Code")) {
      return cand;
    }
  }
  return process.execPath;
}

function resolveLauncherBundlePath(baseHome = HOME, customDir = "") {
  if (customDir) return path.join(path.resolve(customDir), "Orca Prism.app");
  const orcaDocsDir = path.join(baseHome, "Documents", "Orca");
  if (fs.existsSync(orcaDocsDir) && fs.statSync(orcaDocsDir).isDirectory()) {
    return path.join(orcaDocsDir, "Orca Prism.app");
  }
  return path.join(baseHome, "Applications", "Orca Prism.app");
}

function readDaemonPidRecord(baseHome = HOME) {
  const pidFile = path.join(resolvePrismStateDir(baseHome), "daemon.pid");
  if (!fs.existsSync(pidFile)) return null;
  try {
    const rec = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    if (!rec?.pid) return null;
    process.kill(rec.pid, 0);
    return rec;
  } catch {
    return null;
  }
}

function isOwnedPrismDaemonProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === "win32") return true;
  try {
    const out = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 1500,
    }).trim();
    return /orcaPrismDaemon|orca-prism/i.test(out);
  } catch {
    return false;
  }
}

function isPidInCurrentAncestorChain(targetPid) {
  const want = Number(targetPid);
  if (!Number.isInteger(want) || want <= 1 || process.platform === "win32") return false;
  let cur = process.pid;
  for (let hops = 0; hops < 12 && cur > 1; hops += 1) {
    if (cur === want) return true;
    try {
      const out = execFileSync("/bin/ps", ["-p", String(cur), "-o", "ppid="], {
        encoding: "utf8",
        timeout: 1200,
      }).trim();
      cur = Number(out) || 0;
    } catch {
      break;
    }
  }
  return false;
}

function stopRunningDaemon(baseHome = HOME, { forceKillEvenIfBusy = false } = {}) {
  const stateDir = resolvePrismStateDir(baseHome);
  const pidFile = path.join(stateDir, "daemon.pid");
  if (!fs.existsSync(pidFile)) return false;
  try {
    const rec = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    if (rec?.owner === "embedded-plugin") {
      // 由 Orca 扩展宿主自身托管的嵌入式 Prism，不在此强杀插件宿主进程
      return false;
    }
    const targetPid = Number(rec?.pid) || 0;
    if (!forceKillEvenIfBusy && targetPid > 1 && isPidInCurrentAncestorChain(targetPid)) {
      // 当前部署命令本身由守护进程子链发起：严禁自杀中断运行中对话
      return false;
    }
    if (targetPid > 1 && isOwnedPrismDaemonProcess(targetPid)) {
      try {
        process.kill(targetPid, "SIGTERM");
      } catch {}
    }
  } catch {}
  try {
    fs.unlinkSync(pidFile);
  } catch {}
  return true;
}

async function startBackgroundDaemon({ baseHome = HOME } = {}) {
  stopRunningDaemon(baseHome);
  const stateDir = resolvePrismStateDir(baseHome);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const logFile = path.join(stateDir, "daemon.log");
  const outFd = fs.openSync(logFile, "a");

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const daemonEntry = resolvePermanentDaemonScript(baseHome);
  const nodeExec = resolveStableSystemNodeBin();

  const child = spawn(nodeExec, ["--no-warnings", daemonEntry], {
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env,
  });
  child.unref();
  try {
    fs.closeSync(outFd);
  } catch {}

  const deadline = Date.now() + 3200;
  while (Date.now() < deadline) {
    const rec = readDaemonPidRecord(baseHome);
    if (rec && rec.pid === child.pid) {
      return { ok: true, ...rec, logFile };
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  return { ok: false, pid: child.pid, logFile };
}

// 生成无损 macOS 包装启动器 `Orca Prism.app`（绝不修改 `/Applications/Orca.app` 签名或二进制）
function buildMacLauncherAppBundle({ baseHome = HOME, customDir = "", nodeBin = process.execPath } = {}) {
  if (process.platform !== "darwin") return "";
  const appPath = resolveLauncherBundlePath(baseHome, customDir);
  const contentsDir = path.join(appPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const resourcesDir = path.join(contentsDir, "Resources");
  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const orcaIconCandidates = [
    "/Applications/Orca.app/Contents/Resources/icon.icns",
    path.join(baseHome, "Applications", "Orca.app", "Contents", "Resources", "icon.icns"),
  ];
  const srcIcon = orcaIconCandidates.find((p) => fs.existsSync(p));
  if (srcIcon) {
    fs.copyFileSync(srcIcon, path.join(resourcesDir, "AppIcon.icns"));
  }

  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Orca Prism</string>
  <key>CFBundleExecutable</key>
  <string>launch</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.open-harness.orca-prism.launcher</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Orca Prism</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${require("../../package.json").version}</string>
  <key>CFBundleVersion</key>
  <string>${require("../../package.json").version}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
  atomicWriteTextSync(path.join(contentsDir, "Info.plist"), infoPlist, { defaultMode: 0o644 });

  const effectiveNodeBin = resolveStableSystemNodeBin(nodeBin);
  const effectiveDaemonScript = resolvePermanentDaemonScript(baseHome);
  const launchScript = `#!/bin/sh
set -eu

# Multi-Harness Hub · Orca Prism lossless wrapper launcher (never modifies Orca.app)
NODE_BIN=${JSON.stringify(effectiveNodeBin)}
DAEMON_JS=${JSON.stringify(effectiveDaemonScript)}
STATE_DIR="$HOME/.multi-harness-hub/orca-prism"
PID_FILE="$STATE_DIR/daemon.pid"
LOG_FILE="$STATE_DIR/daemon.log"

mkdir -p "$STATE_DIR"
unset ELECTRON_RUN_AS_NODE

ensure_daemon_running() {
  if [ -f "$PID_FILE" ] && [ -x "$NODE_BIN" ]; then
    CUR_PID="$("$NODE_BIN" -e 'try{const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid;process.kill(p,0);process.stdout.write(String(p))}catch{}' "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$CUR_PID" ]; then
      return 0
    fi
  fi
  if [ -x "$NODE_BIN" ] && [ -f "$DAEMON_JS" ]; then
    nohup "$NODE_BIN" --no-warnings "$DAEMON_JS" >>"$LOG_FILE" 2>&1 &
  fi
}

ensure_daemon_running

resolve_target_app() {
  if [ -d "/Applications/Orca.app" ]; then
    printf '%s\\n' "/Applications/Orca.app"
    return 0
  fi
  if [ -d "$HOME/Applications/Orca.app" ]; then
    printf '%s\\n' "$HOME/Applications/Orca.app"
    return 0
  fi
  return 1
}

TARGET_APP="$(resolve_target_app || true)"
if [ -z "$TARGET_APP" ]; then
  /usr/bin/osascript - "Orca.app was not found in /Applications or ~/Applications." <<'APPLESCRIPT' >/dev/null 2>&1 || true
on run argv
  display dialog (item 1 of argv) with title "Orca Prism" buttons {"OK"} default button "OK"
end run
APPLESCRIPT
  exit 1
fi

detect_host_state() {
  /bin/ps -ax -o pid=,command= | /usr/bin/awk -v app="$TARGET_APP" '
    BEGIN {
      app_low = tolower(app)
      main_pfx = app_low "/contents/macos/orca"
      cdp_pid = 0
      bare_pid = 0
    }
    {
      pid = $1
      cmd = $0
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "", cmd)
      low = tolower(cmd)
      if (index(low, "--type=") > 0 || index(low, "orca-prism") > 0) next
      pos = index(low, main_pfx)
      if (pos == 0) next
      after = substr(low, pos + length(main_pfx), 1)
      if (after != "" && after != " " && after != "\\t" && after != "\\"") next
      if (index(low, "--remote-debugging-port") > 0) {
        if (cdp_pid == 0) cdp_pid = pid
      } else {
        if (bare_pid == 0) bare_pid = pid
      }
    }
    END {
      if (cdp_pid > 0) printf "cdp %s\\n", cdp_pid
      else if (bare_pid > 0) printf "bare %s\\n", bare_pid
      else printf "none 0\\n"
    }
  '
}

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
      if (index(low, "orca-prism") > 0) next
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

STATE_LINE="$(detect_host_state || printf 'none 0')"
HOST_STATE="\${STATE_LINE%% *}"
HOST_PID="\${STATE_LINE#* }"

if [ "$HOST_STATE" = "cdp" ]; then
  exec /usr/bin/open -a "$TARGET_APP"
fi

if [ "$HOST_STATE" = "bare" ]; then
  LOCALE_HINT="\${LC_ALL:-\${LANG:-}}"
  if [ -z "$LOCALE_HINT" ]; then
    LOCALE_HINT="$(/usr/bin/defaults read -g AppleLanguages 2>/dev/null | /usr/bin/head -n 3 | /usr/bin/tr '\\n' ' ' || true)"
  fi
  case "$LOCALE_HINT" in
    *zh*|*ZH*|*cn*|*CN*)
      PROMPT_BTN="立即重启并开启"
      KEEP_BTN="保持现状"
      PROMPT_TITLE="Orca Prism"
      PROMPT_MSG="$(printf '检测到 Orca 当前正在运行，但未开启深度耦合光学端口（--remote-debugging-port=0）。\\n\\n是否温和重启 Orca 以激活左栏项目树、中栏 Nexus 看板与 Liquid Glass 深度耦合工作台？')"
      ;;
    *)
      PROMPT_BTN="Relaunch with Prism"
      KEEP_BTN="Keep Running"
      PROMPT_TITLE="Orca Prism"
      PROMPT_MSG="$(printf 'Orca is currently running without --remote-debugging-port=0.\\n\\nGracefully relaunch Orca now to enable Multi-Harness Hub deep workbench coupling?')"
      ;;
  esac

  USER_CHOICE="$(/usr/bin/osascript - "$PROMPT_MSG" "$PROMPT_TITLE" "$KEEP_BTN" "$PROMPT_BTN" <<'APPLESCRIPT' 2>/dev/null || true
on run argv
  set msgText to item 1 of argv
  set titleText to item 2 of argv
  set keepBtn to item 3 of argv
  set relaunchBtn to item 4 of argv
  set res to display dialog msgText with title titleText buttons {keepBtn, relaunchBtn} default button relaunchBtn
  return button returned of res
end run
APPLESCRIPT
)"
  if [ "$USER_CHOICE" != "$PROMPT_BTN" ]; then
    exec /usr/bin/open -a "$TARGET_APP"
  fi

  /usr/bin/osascript -e 'tell application "Orca" to quit' >/dev/null 2>&1 || /bin/kill -TERM "$HOST_PID" 2>/dev/null || true

  WAIT_COUNT=0
  while [ "$WAIT_COUNT" -lt 80 ]; do
    ALIVE_PIDS="$(list_family_pids || true)"
    if [ -z "$ALIVE_PIDS" ] && ! is_singleton_lock_held; then
      break
    fi
    /bin/sleep 0.12
    WAIT_COUNT=$((WAIT_COUNT + 1))
  done

  ALIVE_PIDS="$(list_family_pids || true)"
  if [ -n "$ALIVE_PIDS" ]; then
    for P in $ALIVE_PIDS; do
      /bin/kill -TERM "$P" 2>/dev/null || true
    done
    /bin/sleep 0.4
  fi
  /bin/rm -f "$HOME/Library/Application Support/orca/DevToolsActivePort" "$HOME/Library/Application Support/Orca/DevToolsActivePort" 2>/dev/null || true
fi

exec /usr/bin/open -a "$TARGET_APP" --args --remote-debugging-port=0
`;

  const launchBin = path.join(macosDir, "launch");
  atomicWriteTextSync(launchBin, launchScript, { defaultMode: 0o755 });
  fs.chmodSync(launchBin, 0o755);
  atomicWriteTextSync(
    path.join(appPath, ".orca-prism-launcher"),
    JSON.stringify({ version: require("../../package.json").version, targetApp: "/Applications/Orca.app", createdAt: Date.now() }, null, 2) + "\n",
    { defaultMode: 0o644 }
  );
  return appPath;
}

// 注册 macOS 用户级 LaunchAgent（当 Orca 内置插件已活跃托管时仅落盘 plist，不立即启动竞争守护进程）
function installLaunchAgent({ baseHome = HOME, nodeBin = "", bootstrapNow = true } = {}) {
  if (process.platform !== "darwin") return "";
  const effectiveNodeBin = resolveStableSystemNodeBin(nodeBin);
  const effectiveDaemonScript = resolvePermanentDaemonScript(baseHome);
  const agentsDir = path.join(baseHome, "Library", "LaunchAgents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const plistPath = path.join(agentsDir, `${LAUNCH_AGENT_LABEL}.plist`);
  const logFile = path.join(resolvePrismStateDir(baseHome), "daemon.log");
  const escapeXml = (str) =>
    String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(effectiveNodeBin)}</string>
    <string>--no-warnings</string>
    <string>${escapeXml(effectiveDaemonScript)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logFile)}</string>
</dict>
</plist>
`;
  atomicWriteTextSync(plistPath, xml, { defaultMode: 0o644 });
  if (bootstrapNow && baseHome === HOME && typeof process.getuid === "function") {
    const domain = `gui/${process.getuid()}`;
    try {
      execFileSync("/bin/launchctl", ["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`], { stdio: "ignore" });
    } catch {}
    try {
      execFileSync("/bin/launchctl", ["bootstrap", domain, plistPath], { stdio: "ignore" });
    } catch {
      try {
        execFileSync("/bin/launchctl", ["load", "-w", plistPath], { stdio: "ignore" });
      } catch {}
    }
    try {
      execFileSync("/bin/launchctl", ["kickstart", "-k", `${domain}/${LAUNCH_AGENT_LABEL}`], { stdio: "ignore" });
    } catch {}
  }
  return plistPath;
}

async function isCdpPortAlive(port) {
  if (!Number.isInteger(port) || port <= 0) return false;
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(900),
    });
    return Boolean(resp.ok);
  } catch {
    return false;
  }
}

async function deployOrcaPrism({
  baseHome = HOME,
  customLauncherDir = "",
  installAgent = true,
  relaunchBareOrca = true,
} = {}) {
  const preDeployRec = readDaemonPidRecord(baseHome);
  const preEmbeddedPid = preDeployRec?.owner === "embedded-plugin" ? Number(preDeployRec.pid) || 0 : 0;
  const preDeployStartedAt = Number(preDeployRec?.startedAt) || 0;
  const hasLiveTurn = !process.env.NODE_TEST_CONTEXT && detectActiveAgentTurnOnHost(baseHome);
  if (!hasLiveTurn) {
    stopRunningDaemon(baseHome);
  }
  const pluginRes = installOrcaPluginLocally({ baseHome });
  const requestedPluginRestart = Boolean(pluginRes.installedInExtensions && !pluginRes.deferredUntilIdle);
  const rustCoreRes =
    baseHome === HOME ? await ensureRustCoreDaemon({ baseHome }).catch(() => ({ ok: false })) : { ok: false };
  const launcherPath = buildMacLauncherAppBundle({ baseHome, customDir: customLauncherDir });
  const relauncherAppPath = process.platform === "darwin" ? ensureDetachedOrcaRelauncherApp(baseHome) : "";

  // 预写入自动挂载授权，使得用户从 Dock / Spotlight 或 Orca 自动升级裸启动后均可自动无损挂载三栏工作台
  const promptStateFile = path.join(resolvePrismStateDir(baseHome), "relaunch-prompt.json");
  let prevState = {};
  try {
    if (fs.existsSync(promptStateFile)) prevState = JSON.parse(fs.readFileSync(promptStateFile, "utf8")) || {};
  } catch {}
  atomicWriteTextSync(
    promptStateFile,
    JSON.stringify({ ...prevState, autoRelaunch: true, updatedAt: Date.now() }, null, 2) + "\n",
    { defaultMode: 0o600 }
  );

  // 若检测到当前正在运行未开启 CDP 的裸 Orca，仅在无活跃运行中对话时通过独立 launchd 重开器无损重开（严禁在对话运行中重开 Orca！）
  let relaunchedBare = false;
  if (process.platform === "darwin" && baseHome === HOME && relaunchBareOrca && !hasLiveTurn) {
    const bare = await detectBareOrcaMainProcessAsync();
    if (bare?.pid) {
      const rel = await triggerDetachedOrcaRelaunch({
        baseHome,
        barePid: bare.pid,
        appPath: bare.appPath,
      });
      relaunchedBare = Boolean(rel?.launched);
      if (relaunchedBare) {
        const waitCdpDeadline = Date.now() + 9000;
        while (Date.now() < waitCdpDeadline) {
          const cand = readOrcaDevToolsPortInfo(resolveOrcaUserDataDir(baseHome), baseHome);
          if (cand?.port && (await isCdpPortAlive(cand.port))) break;
          await new Promise((r) => setTimeout(r, 220));
        }
      }
    }
  }

  // 若 Orca 正在运行且已启用扩展，仅当嵌入式 Prism 的 HTTP `/healthz` 端点真实在线时才让出给嵌入式宿主；若插件因无右栏常驻面板处于 idle，则立即清掉失效 pid 并拉起独立常驻守护进程
  const isGatewayHealthy = (rec) =>
    new Promise((resolve) => {
      const origin = String(rec?.gatewayOrigin || "").trim();
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
        resolve(false);
        return;
      }
      const req = http.get(`${origin}/healthz`, { timeout: 320 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.on("error", () => resolve(false));
    });

  let daemonRes = null;
  let existingRec = null;
  const shouldWaitForEmbedded = requestedPluginRestart || preEmbeddedPid > 0 || relaunchedBare;
  const embedDeadline = Date.now() + (shouldWaitForEmbedded ? 1800 : 650);
  while (Date.now() < embedDeadline) {
    const candRec = readDaemonPidRecord(baseHome);
    if (candRec && candRec.owner === "embedded-plugin" && (await isGatewayHealthy(candRec))) {
      if (
        !requestedPluginRestart ||
        !preEmbeddedPid ||
        Number(candRec.pid) !== preEmbeddedPid ||
        Number(candRec.startedAt) > preDeployStartedAt
      ) {
        existingRec = candRec;
        break;
      }
      existingRec = candRec;
    }
    await new Promise((r) => setTimeout(r, 110));
  }
  if (!existingRec) {
    const stalePidFile = path.join(resolvePrismStateDir(baseHome), "daemon.pid");
    try {
      if (fs.existsSync(stalePidFile)) {
        const raw = JSON.parse(fs.readFileSync(stalePidFile, "utf8"));
        if (!(await isGatewayHealthy(raw))) {
          fs.unlinkSync(stalePidFile);
        }
      }
    } catch {}
  }
  const hasActiveEmbedded = Boolean(existingRec && existingRec.owner === "embedded-plugin");
  const bootstrappedLaunchAgent = Boolean(installAgent && baseHome === HOME && process.platform === "darwin" && !hasActiveEmbedded);
  const plistPath =
    installAgent && baseHome === HOME
      ? installLaunchAgent({ baseHome, bootstrapNow: !hasActiveEmbedded })
      : "";
  if (hasActiveEmbedded) {
    daemonRes = { ok: true, ...existingRec, logFile: path.join(resolvePrismStateDir(baseHome), "daemon.log") };
  } else {
    if (bootstrappedLaunchAgent) {
      const agentWaitDeadline = Date.now() + 2400;
      while (Date.now() < agentWaitDeadline) {
        const agentRec = readDaemonPidRecord(baseHome);
        if (agentRec?.pid) {
          daemonRes = { ok: true, ...agentRec, logFile: path.join(resolvePrismStateDir(baseHome), "daemon.log") };
          break;
        }
        await new Promise((r) => setTimeout(r, 90));
      }
    }
    if (!daemonRes) {
      daemonRes = await startBackgroundDaemon({ baseHome });
    }
  }
  const portInfo = readOrcaDevToolsPortInfo(resolveOrcaUserDataDir(baseHome), baseHome);
  const cdpAlive = portInfo?.port ? await isCdpPortAlive(portInfo.port) : false;

  return {
    pluginRes,
    rustCoreRes,
    launcherPath,
    relauncherAppPath,
    plistPath,
    daemonRes,
    relaunchedBare,
    orcaCdpActive: cdpAlive,
    orcaCdpPort: cdpAlive ? portInfo.port : 0,
  };
}

function removeOrcaPrism({ baseHome = HOME, customLauncherDir = "" } = {}) {
  const plistPath = path.join(baseHome, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
  if (process.platform === "darwin" && fs.existsSync(plistPath)) {
    if (baseHome === HOME && typeof process.getuid === "function") {
      try {
        execFileSync("/bin/launchctl", ["bootout", `gui/${process.getuid()}/${LAUNCH_AGENT_LABEL}`], { stdio: "ignore" });
      } catch {}
    }
    try {
      execFileSync("/bin/launchctl", ["unload", plistPath], { stdio: "ignore" });
    } catch {}
    try {
      fs.unlinkSync(plistPath);
    } catch {}
  }
  stopRunningDaemon(baseHome);
  const stateDir = resolvePrismStateDir(baseHome);
  const relauncherApp = path.join(stateDir, "Orca Relauncher.app");
  if (fs.existsSync(relauncherApp)) {
    try {
      fs.rmSync(relauncherApp, { recursive: true, force: true });
    } catch {}
  }
  const promptStateFile = path.join(stateDir, "relaunch-prompt.json");
  if (fs.existsSync(promptStateFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(promptStateFile, "utf8")) || {};
      atomicWriteTextSync(
        promptStateFile,
        JSON.stringify({ ...prev, autoRelaunch: false, updatedAt: Date.now() }, null, 2) + "\n",
        { defaultMode: 0o600 }
      );
    } catch {}
  }
  const launcherPath = resolveLauncherBundlePath(baseHome, customLauncherDir);
  const marker = path.join(launcherPath, ".orca-prism-launcher");
  if (fs.existsSync(marker)) {
    fs.rmSync(launcherPath, { recursive: true, force: true });
  }
  return { removedLauncher: launcherPath, removedPlist: plistPath };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes("--status")) {
    const rec = readDaemonPidRecord(HOME);
    const portInfo = readOrcaDevToolsPortInfo(resolveOrcaUserDataDir(HOME));
    const launcher = resolveLauncherBundlePath(HOME);
    console.log(
      JSON.stringify(
        {
          daemonRunning: Boolean(rec),
          daemonPid: rec?.pid || null,
          gatewayOrigin: rec?.gatewayOrigin || null,
          orcaDevToolsPort: portInfo?.port || null,
          launcherInstalled: fs.existsSync(launcher),
          launcherPath: launcher,
        },
        null,
        2
      )
    );
    process.exit(0);
  }
  if (args.includes("--remove")) {
    const res = removeOrcaPrism({ baseHome: HOME });
    console.log(`[OK] Removed Orca Prism daemon & launcher (${res.removedLauncher})`);
    process.exit(0);
  }

  deployOrcaPrism({
    baseHome: HOME,
    installAgent: !args.includes("--no-launchagent"),
  })
    .then((res) => {
      console.log(`[OK] Built & synced Orca plugin: ${res.pluginRes.pluginDir}`);
      console.log(`[OK] Standalone 42-tool MCP server: ${res.pluginRes.permanentMcpPath}`);
      if (res.launcherPath) {
        console.log(`[OK] Installed lossless launcher: ${res.launcherPath}`);
      }
      if (res.daemonRes.ok) {
        console.log(`[OK] Orca Prism daemon active (PID ${res.daemonRes.pid} · ${res.daemonRes.gatewayOrigin})`);
      } else {
        console.log(`[Warn] Orca Prism daemon spawned (PID ${res.daemonRes.pid}), check ${res.daemonRes.logFile}`);
      }
      if (res.orcaCdpActive) {
        console.log(`[OK] Detected active Orca CDP port (${res.orcaCdpPort}) — deep coupling attached immediately.`);
      } else {
        console.log(
          `[Action] Open "${res.launcherPath || "Orca Prism.app"}" to relaunch Orca with --remote-debugging-port=0 and activate Left Sidebar & Center Stage coupling.`
        );
      }
    })
    .catch((err) => {
      console.error("[Err] Orca Prism deployment failed:", err);
      process.exit(1);
    });
}

module.exports = {
  resolvePrismStateDir,
  resolveLauncherBundlePath,
  buildMacLauncherAppBundle,
  startBackgroundDaemon,
  stopRunningDaemon,
  deployOrcaPrism,
  removeOrcaPrism,
};
