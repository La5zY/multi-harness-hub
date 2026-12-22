#!/usr/bin/env node
/**
 * Multi-Harness Hub · Orca Prism 独立守护进程入口（复用 `orca-plugin/src/embeddedPrismHost.js` 单一权威引擎）
 *
 * 说明：
 * - 当用户直接安装并启用 Orca 插件（`open-harness.multi-harness-hub`）时，`orca-plugin/main.mjs` 的 `trusted-worker`
 *   已在 Orca 进程内自动运行同一套 `startEmbeddedOrcaPrism` 引擎（零外部脚本依赖，任何用户开箱即用）；
 * - 本文件提供独立 CLI / LaunchAgent / 自动化测试守护入口，保持 `startOrcaPrismServer` API 100% 兼容。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { createOrcaHubController } = require("../host/workerCore");
const {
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
} = require("../host/embeddedPrismHost");
const { HOME } = require("../../src/core/workspacePaths");

function resolveStandalonePluginDir() {
  if (fs.existsSync(path.join(__dirname, "panel", "orcaPrismClient.js"))) {
    return __dirname;
  }
  return path.resolve(__dirname, "..");
}
const PLUGIN_DIR = resolveStandalonePluginDir();

// 独立进程模式下的 Orca 宿主适配器（优先经由已安装的 Orca 插件桥接，回退官方 `orca` CLI）
function createCliBackedOrcaHostAdapter({ baseHome = HOME, allowOrcaCli = true, onBroadcast = null } = {}) {
  const orcaBin =
    process.env.ORCA_CLI_COMMAND ||
    (process.platform === "darwin" && fs.existsSync("/Applications/Orca.app/Contents/Resources/bin/orca")
      ? "/Applications/Orca.app/Contents/Resources/bin/orca"
      : "");

  const runOrcaCliAsync = (args, timeout = 6000) =>
    new Promise((resolve) => {
      if (!allowOrcaCli || !orcaBin) return resolve(null);
      execFile(orcaBin, [...args, "--json"], { encoding: "utf8", timeout }, (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(null);
        }
      });
    });

  return {
    api: { major: 1, minor: 10 },
    log: () => {},
    panels: {
      handle: () => ({ dispose() {} }),
      post: (event, payload) => {
        if (typeof onBroadcast === "function") onBroadcast(event, payload);
      },
    },
    commands: {
      register: () => ({ dispose() {} }),
    },
    events: {
      on: () => ({ dispose() {} }),
    },
    host: {
      has: () => true,
      async call(method, params = {}) {
        if (!allowOrcaCli || !orcaBin) return null;
        if (method === "workspace.list") {
          const wt = await runOrcaCliAsync(["worktree", "list", "--limit", "500"]);
          const rows = Array.isArray(wt?.result?.worktrees) ? wt.result.worktrees : [];
          return {
            workspaces: rows.map((w) => ({
              id: w.id,
              projectId: w.repoId || w.projectId || "",
              kind: w.branch || w.head ? "worktree" : "folder",
              name: w.displayName || path.basename(w.path || ""),
              path: w.path || "",
              branch: w.branch || null,
              hostId: w.hostId || "local",
            })),
            truncated: false,
          };
        }
        if (method === "agents.list") {
          const ps = await runOrcaCliAsync(["worktree", "ps"]);
          const rows = Array.isArray(ps?.result?.panes)
            ? ps.result.panes
            : Array.isArray(ps?.result?.agents)
              ? ps.result.agents
              : [];
          return {
            agents: rows.map((r) => ({
              terminalId: r.terminalHandle || r.terminalId || r.id || "",
              title: r.title || r.displayName || r.agent || "",
              agent: r.agent || r.agentType || "",
              state: r.state || "waiting",
              stateStartedAt: Number(r.stateStartedAt || r.updatedAt) || Date.now(),
              sessionId: r.sessionId || null,
            })),
          };
        }
        if (method === "workspace.open" && params.workspaceId) {
          if (typeof onBroadcast === "function") {
            onBroadcast("orca.domAction", { kind: "activateWorkspace", workspaceId: params.workspaceId });
          }
          return { opened: true };
        }
        if (method === "workspace.rename" && params.workspaceId && params.name) {
          const selector = String(params.workspaceId).includes("::")
            ? `id:${params.workspaceId}`
            : String(params.workspaceId);
          await runOrcaCliAsync(["worktree", "set", "--worktree", selector, "--display-name", params.name]);
          return { name: params.name };
        }
        if (method === "terminal.create" && params.workspaceId) {
          const wsSel = String(params.workspaceId).includes("::")
            ? `id:${params.workspaceId}`
            : String(params.workspaceId);
          const created = await runOrcaCliAsync([
            "terminal",
            "open",
            "--worktree",
            wsSel,
            ...(params.command ? ["--command", params.command] : []),
          ]);
          const tid = created?.result?.terminalHandle || created?.result?.terminalId || "";
          return tid ? { terminalId: tid } : null;
        }
        if (method === "terminal.focus" && params.terminalId) {
          if (typeof onBroadcast === "function") {
            onBroadcast("orca.domAction", { kind: "focusTerminal", terminalId: params.terminalId });
          }
          return { focused: true };
        }
        if (method === "terminal.sendText" && params.terminalId && params.text) {
          const sent = await runOrcaCliAsync([
            "terminal",
            "send",
            "--terminal",
            params.terminalId,
            "--text",
            params.text,
            ...(params.enter !== false ? ["--enter"] : []),
          ]);
          return { accepted: Boolean(sent?.ok) };
        }
        return null;
      },
    },
  };
}

async function startOrcaPrismServer(options = {}) {
  const baseHome = options.baseHome || HOME;
  const allowOrcaCli = options.allowOrcaCli !== false && baseHome === HOME;
  let broadcastRef = null;

  const hostAdapter =
    options.hostAdapter ||
    createCliBackedOrcaHostAdapter({
      baseHome,
      allowOrcaCli,
      onBroadcast: (event, payload) => {
        if (typeof broadcastRef === "function") broadcastRef(event, payload);
      },
    });

  const controller =
    options.controller ||
    createOrcaHubController(hostAdapter, {
      baseHome,
      allowOrcaCli,
      pluginRoot: PLUGIN_DIR,
      ...(options.registry ? { registry: options.registry } : {}),
      ...(options.news ? { news: options.news } : {}),
      ...(options.spawnInspectorProcess ? { spawnInspectorProcess: options.spawnInspectorProcess } : {}),
    });

  const embedded = await startEmbeddedOrcaPrism({
    controller,
    pluginDir: PLUGIN_DIR,
    baseHome,
    userDataDir: options.userDataDir || "",
    token: options.token || "",
    enableSse: options.enableSse !== false,
    autoAttach: options.autoAttach !== false,
    autoPromptBareOrca: Boolean(options.autoPromptBareOrca),
    writePidRecord: Boolean(options.writePidRecord),
    ownerKind: options.ownerKind || "standalone-daemon",
  });
  controller.state.embeddedPrismActive = true;
  broadcastRef = embedded.broadcastSse;

  return {
    gatewayPort: embedded.gatewayPort,
    gatewayOrigin: embedded.gatewayOrigin,
    token: embedded.token,
    uiCommandToken: embedded.uiCommandToken,
    controller,
    reconcileCdpConnection: embedded.reconcileCdpConnection,
    buildClientBootstrapExpression: embedded.buildClientBootstrapExpression,
    async close() {
      await embedded.close();
      if (!options.controller) controller.dispose();
    },
  };
}

function isOwnedStandaloneDaemonPid(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === "win32") return true;
  try {
    const { execFileSync } = require("node:child_process");
    const out = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 1500,
    }).trim();
    return /orcaPrismDaemon|orca-prism/i.test(out);
  } catch {
    return false;
  }
}

async function runStandaloneDaemon() {
  const pidFile = path.join(HOME, ".multi-harness-hub", "orca-prism", "daemon.pid");
  if (fs.existsSync(pidFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (
        prev?.pid &&
        prev.pid !== process.pid &&
        prev.owner !== "embedded-plugin" &&
        isOwnedStandaloneDaemonPid(Number(prev.pid))
      ) {
        try {
          process.kill(prev.pid, "SIGTERM");
        } catch {}
      }
    } catch {}
  }

  const srv = await startOrcaPrismServer({
    baseHome: HOME,
    autoAttach: true,
    autoPromptBareOrca: true,
    writePidRecord: true,
  });

  const cleanup = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void cleanup());
  process.on("SIGINT", () => void cleanup());
}

if (require.main === module) {
  runStandaloneDaemon().catch((err) => {
    console.error("[orca-prism] Fatal daemon error:", err);
    process.exit(1);
  });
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
  startOrcaPrismServer,
};
