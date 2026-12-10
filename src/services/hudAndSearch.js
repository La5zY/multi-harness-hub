/**
 * 全局搜索面板（Omni-Search `⌥⌘P`）与右下角实时用量状态栏（Telemetry HUD）
 */
"use strict";

const path = require("node:path");
const vscode = require("vscode");
const { enrichHubDataWithGit } = require("../core/git");
const { summarizeTokenTelemetry } = require("../core/types");
const { extractSessionTurnOutline } = require("../core/turnOutline");
const {
  readHubConfig,
  resolveActiveProjectWorkspaceFolder,
  resolveEffectiveWorkspaceStateDb,
} = require("./workspaceBridge");

// 根据上下文窗口占用百分比返回对应的环形进度字符图标
function contextRingGlyph(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(pct) || pct <= 0) return "○";
  if (pct < 20) return "◔";
  if (pct < 45) return "◑";
  if (pct < 75) return "◕";
  return "●";
}

// 将周配额、吞吐速率、缓存命中率与上下文占用拼接成紧凑的单行状态栏文本
function formatTelemetryInline(tel, fallbackTokensLabel = "") {
  if (!tel && !fallbackTokensLabel) return "";
  const parts = [];
  if (tel?.weeklyRemainingPct !== null && tel?.weeklyRemainingPct !== undefined) {
    parts.push(`Wk ${tel.weeklyRemainingPct}%`);
  }
  if (tel?.tokensPerSec) {
    parts.push(`${tel.tokensPerSec} tok/s`);
  }
  if (tel?.cacheHitPct !== null && tel?.cacheHitPct !== undefined) {
    parts.push(`Cache ${tel.cacheHitPct}%`);
  }
  if (tel?.contextUsedPct !== null && tel?.contextUsedPct !== undefined) {
    parts.push(`${contextRingGlyph(tel.contextUsedPct)} ${tel.contextUsedPct}%`);
  } else if (fallbackTokensLabel) {
    parts.push(`${fallbackTokensLabel} tok`);
  }
  return parts.join(" · ");
}

// 解析指定 Harness 当前最相关的活跃对话遥测快照（优先当前打开对话，其次最新活跃对话）
// Resolve the active or most recent session telemetry for a given harness
function resolveActiveTelemetryPayload({
  sessions = [],
  catalog = [],
  activeHarness = "antigravity",
  openSessionKey = "",
} = {}) {
  const catEntry = catalog.find((c) => c.id === activeHarness);
  const defaultModel = catEntry?.flagshipModel || activeHarness;

  let chosen = null;
  if (openSessionKey && openSessionKey.startsWith(`${activeHarness}:`)) {
    const sid = openSessionKey.slice(activeHarness.length + 1);
    chosen = sessions.find((s) => s.harness === activeHarness && s.id === sid) || null;
  }
  if (!chosen) {
    chosen =
      sessions.find((s) => s.harness === activeHarness && s.activityState === "running") ||
      sessions.find((s) => s.harness === activeHarness && s.activityState === "needs_you") ||
      sessions.find((s) => s.harness === activeHarness) ||
      sessions[0] ||
      null;
  }

  // Carry over harness-level weekly remaining quota if another recent session of the same harness recorded it
  let weeklyPct = chosen?.telemetry?.weeklyRemainingPct ?? null;
  if (weeklyPct === null) {
    const withWk = sessions.find(
      (s) => s.harness === activeHarness && typeof s.telemetry?.weeklyRemainingPct === "number"
    );
    if (withWk) weeklyPct = withWk.telemetry.weeklyRemainingPct;
  }

  const tel = chosen?.telemetry || null;
  const modelLabel = tel?.modelLabel || (chosen?.meta && !chosen.meta.endsWith("steps") ? chosen.meta : "") || defaultModel;

  return {
    harness: chosen?.harness || activeHarness,
    harnessName: catEntry?.name || activeHarness,
    sessionId: chosen?.id || "",
    sessionTitle: chosen?.title || "",
    activityState: chosen?.activityState || "",
    modelLabel,
    weeklyRemainingPct: weeklyPct,
    tokensPerSec: tel?.tokensPerSec ?? null,
    cacheHitPct: tel?.cacheHitPct ?? null,
    contextUsedPct: tel?.contextUsedPct ?? null,
    tokensLabel: chosen?.tokensLabel || "",
  };
}

/* ---- 右下角实时模型与 Token 用量状态栏 ---- */

class SideChatTelemetryHud {
  // 初始化右下角实时模型遥测与轮次计数状态栏，并启动 1.2 秒轻量缓存轮询
  constructor(registry, resolveActiveHarness, getOpenSessionKey = null) {
    this._registry = registry;
    this._resolveActiveHarness = resolveActiveHarness;
    this._getOpenSessionKey = getOpenSessionKey;
    this._lastOpenSessionKey = "";
    this._lastCacheSig = "";
    this._hasLiveActivity = false;
    this._item = vscode.window.createStatusBarItem(
      "harnessHub.sideChatHud",
      vscode.StatusBarAlignment.Right,
      -500
    );
    this._item.name = "Multi-Harness Hub · Live AI Telemetry";
    this._item.command = "harnessHub.omniSearch";

    this._turnItem = vscode.window.createStatusBarItem(
      "harnessHub.sideChatTurnNav",
      vscode.StatusBarAlignment.Right,
      -499
    );
    this._turnItem.name = "Multi-Harness Hub · Side Chat Turn Directory";
    this._turnItem.command = "harnessHub.openTurnDirectory";

    this._pollTimer = setInterval(() => this.refreshFromCache(), 1200);
  }

  // 按指纹比对底层会话缓存与当前焦点会话，仅在变化时刷新右下角状态栏文本与悬浮卡片
  refreshFromCache() {
    try {
      const cfg = readHubConfig();
      const activeHarness = this._resolveActiveHarness
        ? this._resolveActiveHarness()
        : this._registry.resolveDefaultHarness(vscode, cfg.enabledHarnesses);
      // 底层会话文件与当前焦点均未变化时直接跳过，避免空闲时每 1.2 秒重复重算状态栏
      const liveOpenKey =
        (typeof this._getOpenSessionKey === "function" && this._getOpenSessionKey()) ||
        this._lastOpenSessionKey ||
        "";
      const liveTick = this._hasLiveActivity ? Math.floor(Date.now() / 5000) : 0;
      const sig = `${this._registry.computeFingerprint(cfg.enabledHarnesses)}|${activeHarness}|${liveOpenKey}|${liveTick}`;
      if (sig === this._lastCacheSig) return;
      this._lastCacheSig = sig;

      const snap = this._registry.loadAll(cfg);
      this.update({
        sessions: snap.sessions,
        catalog: this._registry.getCatalog(vscode, cfg.enabledHarnesses),
        activeHarness,
        openSessionKey: liveOpenKey,
      });
    } catch {}
  }

  // 用最新会话列表、活跃模型与焦点会话更新右下角模型用量与对话总轮次状态项
  update({ sessions = [], catalog = [], activeHarness = "antigravity", openSessionKey = "" } = {}) {
    this._lastOpenSessionKey = openSessionKey;
    const hud = resolveActiveTelemetryPayload({ sessions, catalog, activeHarness, openSessionKey });
    this._hasLiveActivity = hud.activityState === "running" || hud.activityState === "needs_you";
    const tokSummary = summarizeTokenTelemetry(sessions);

    const icon =
      hud.activityState === "running"
        ? "$(sync~spin)"
        : hud.activityState === "needs_you"
          ? "$(bell-dot)"
          : "$(sparkle)";

    const inline = formatTelemetryInline(hud, hud.tokensLabel);
    const metricStr = inline
      ? `   ${inline}`
      : tokSummary.todayLabel !== "0"
        ? `   Today ${tokSummary.todayLabel}`
        : "";
    this._item.text = `${icon} ${hud.modelLabel}${metricStr}`;

    const md = new vscode.MarkdownString("", true);
    md.isTrusted = {
      enabledCommands: [
        "harnessHub.omniSearch",
        "harnessHub.quickSwitch",
        "harnessHub.syncMcpAndRules",
      ],
    };
    md.appendMarkdown(`**${hud.harnessName} · ${hud.modelLabel}**\n\n`);
    if (hud.sessionTitle) {
      const cleanSessionTitle = String(hud.sessionTitle)
        .replace(/[`\r\n]+/g, " ")
        .trim()
        .slice(0, 48);
      if (cleanSessionTitle) {
        md.appendMarkdown(`Active Thread: \`${cleanSessionTitle}\`\n\n`);
      }
    }
    const detailRows = [
      hud.weeklyRemainingPct !== null ? `- **Weekly Quota**: \`${hud.weeklyRemainingPct}%\` remaining` : "",
      hud.tokensPerSec ? `- **Throughput**: \`${hud.tokensPerSec} tok/s\`` : "",
      hud.cacheHitPct !== null ? `- **KV Cache Hit**: \`${hud.cacheHitPct}%\`` : "",
      hud.contextUsedPct !== null ? `- **Context Window**: \`${hud.contextUsedPct}%\` utilized` : "",
      `- **Local Tokens**: Today \`${tokSummary.todayLabel}\` · 7d \`${tokSummary.weekLabel}\` · Loaded \`${tokSummary.totalLabel}\``,
    ].filter(Boolean);
    md.appendMarkdown(detailRows.join("\n") + "\n\n---\n\n");
    md.appendMarkdown(
      `[$(list-ordered) Turn Directory (⌥⌘T)](command:harnessHub.openTurnDirectory) &nbsp;·&nbsp; ` +
        `[$(search) Omni-Search (⌥⌘P)](command:harnessHub.omniSearch) &nbsp;·&nbsp; ` +
        `[$(arrow-swap) Switch Model](command:harnessHub.quickSwitch) &nbsp;·&nbsp; ` +
        `[$(sync) MCP Sync](command:harnessHub.syncMcpAndRules)`
    );
    md.isTrusted.enabledCommands.push("harnessHub.openTurnDirectory");
    this._item.tooltip = md;
    this._item.show();

    let openSess = null;
    if (openSessionKey && openSessionKey.includes(":")) {
      const idx = openSessionKey.indexOf(":");
      const oh = openSessionKey.slice(0, idx);
      const oid = openSessionKey.slice(idx + 1);
      if (oh === activeHarness && oid) {
        openSess = sessions.find((s) => s.harness === oh && s.id === oid) || null;
      }
    }
    const outline = openSess ? extractSessionTurnOutline(openSess) : null;
    if (outline && outline.totalTurns > 0) {
      this._turnItem.text = `$(list-ordered) ${outline.totalTurns}`;
      const tmd = new vscode.MarkdownString("", true);
      tmd.isTrusted = { enabledCommands: ["harnessHub.openTurnDirectory"] };
      tmd.appendMarkdown(
        `**Side Chat Turn Directory · ${hud.harnessName}** (\`${outline.totalTurns}\` turns)\n\n`
      );
      for (const t of outline.turns.slice(-5)) {
        const cleanP = String(t.prompt || "").replace(/[`\r\n|]+/g, " ").trim().slice(0, 56);
        tmd.appendMarkdown(`- **#${t.turnNumber}** ${cleanP}\n`);
      }
      tmd.appendMarkdown(
        `\n---\n[$(list-ordered) Jump to Any Turn (⌥⌘T)](command:harnessHub.openTurnDirectory)`
      );
      this._turnItem.tooltip = tmd;
      this._turnItem.show();
    } else {
      this._turnItem.hide();
    }
  }

  // 停止状态栏轮询定时器并销毁状态栏组件
  dispose() {
    clearInterval(this._pollTimer);
    this._item.dispose();
    this._turnItem.dispose();
  }
}

/* ---- 中央悬浮全局跨维搜索框 / Center-Floating Omni-Search Spotlight (`⌥⌘P`) ---- */

// 打开全局跨维速搜面板（`⌥⌘P`），一站式检索对话、会话代码文件、工作区文件、独立项目与常用命令
async function showOmniSearchPalette({
  registry,
  bridge,
  viewProvider,
  initialQuery = "",
} = {}) {
  const hubCfg = readHubConfig();
  const rawData = registry.loadAll({
    maxSessionsPerHarness: Math.max(80, hubCfg.maxSessionsPerHarness),
    hideAutomatedReviews: hubCfg.hideAutomatedReviews,
    enabledHarnesses: hubCfg.enabledHarnesses,
  });
  const data = enrichHubDataWithGit(rawData, { force: false });

  const qp = vscode.window.createQuickPick();
  qp.title = "Multi-Harness Omni-Search · Chats, Code Files, Projects & Commands";
  qp.placeholder = "Type anything to jump to a conversation, edited code file, workspace file, project, or action…";
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;
  if (initialQuery) qp.value = initialQuery;

  const btnTerminal = { iconPath: new vscode.ThemeIcon("terminal"), tooltip: "Resume in Terminal CLI" };
  const btnDiff = { iconPath: new vscode.ThemeIcon("diff"), tooltip: "Open Git Diff" };
  const btnReview = { iconPath: new vscode.ThemeIcon("sparkle"), tooltip: "Review Git Diff with Active AI" };
  const btnWorktree = { iconPath: new vscode.ThemeIcon("git-branch"), tooltip: "Spawn Isolated Worktree" };
  const btnCollaborate = {
    iconPath: new vscode.ThemeIcon("arrow-swap"),
    tooltip: "Continue / Handoff / Branch / Analyze with Any Agent & Shared Memory…",
  };

  // 返回指定 AI 模型在 VS Code QuickPick 列表中对应的 Codicon 图标标记
  const harnessIcon = (h) =>
    h === "antigravity" ? "$(sparkle)" : h === "codex" ? "$(hubot)" : "$(comment-discussion)";

  const staticItems = [];

  // 1. Conversations
  if (data.sessions.length > 0) {
    staticItems.push({ label: "Conversations", kind: vscode.QuickPickItemKind.Separator });
    for (const s of data.sessions) {
      const hName = registry.getLabel(s.harness);
      const telStr = formatTelemetryInline(s.telemetry, s.tokensLabel);
      const descParts = [hName];
      if (s.projectName && s.belongsToRealProject) descParts.push(s.projectName);
      if (telStr) descParts.push(telStr);

      const fileNames = (s.files || []).slice(0, 6).map((f) => f.name).join(", ");
      const detailParts = [];
      if (s.gitBranch) detailParts.push(`⎇ ${s.gitBranch}`);
      if (fileNames) detailParts.push(`Files: ${fileNames}`);
      else if (s.projectPath) detailParts.push(s.projectPath);

      const buttons = [btnCollaborate, btnTerminal];
      if (s.gitRepoRoot) buttons.splice(1, 0, btnReview);

      staticItems.push({
        label: `${harnessIcon(s.harness)} ${s.title}`,
        description: descParts.join(" · "),
        detail: detailParts.join("  ·  ") || undefined,
        buttons,
        entryType: "session",
        session: s,
      });
    }
  }

  // 2. AI-Touched Code Files across all conversations (deduplicated by path)
  const seenFiles = new Map();
  for (const s of data.sessions) {
    for (const f of s.files || []) {
      if (!f.path || seenFiles.has(f.path)) continue;
      seenFiles.set(f.path, { file: f, session: s });
    }
  }
  if (seenFiles.size > 0) {
    staticItems.push({ label: "Session Code Files", kind: vscode.QuickPickItemKind.Separator });
    for (const { file, session } of Array.from(seenFiles.values()).slice(0, 120)) {
      const gitTag = file.gitStatus ? `[${file.gitStatus}] ` : "";
      staticItems.push({
        label: `$(file-code) ${gitTag}${file.name}`,
        description: `${file.group ? file.group + " · " : ""}${session.title}`,
        detail: file.path,
        buttons: file.gitRepoRoot ? [btnCollaborate, btnDiff] : [btnCollaborate],
        entryType: "file",
        file,
      });
    }
  }

  // 3. Real Projects & Linked Worktrees
  const realProjects = data.projects.filter((p) => !p.isVirtual);
  if (realProjects.length > 0) {
    staticItems.push({ label: "Projects & Worktrees", kind: vscode.QuickPickItemKind.Separator });
    for (const p of realProjects) {
      const branchInfo = p.git?.branch ? `⎇ ${p.git.branch}${p.git.isWorktree ? " (Worktree)" : ""}` : "";
      const harnessList = (Array.isArray(p.harnesses) && p.harnesses.length > 0 ? p.harnesses : [p.harness])
        .map((h) => registry.getLabel(h))
        .join(" + ");
      staticItems.push({
        label: `${p.git?.isWorktree ? "$(git-branch)" : "$(folder)"} ${p.name}`,
        description: [harnessList, branchInfo, `${p.sessions.length} chats`]
          .filter(Boolean)
          .join(" · "),
        detail: p.path || undefined,
        buttons: p.git ? [btnCollaborate, btnWorktree] : [btnCollaborate],
        entryType: "project",
        project: p,
      });
    }
  }

  // 4. Quick Workbench Actions
  staticItems.push(
    { label: "Workbench Commands", kind: vscode.QuickPickItemKind.Separator },
    {
      label: "$(add) New Flagship AI Chat",
      description: "Gemini 4 Neon · GPT-6.2 Astra · Claude Fable 5.2",
      entryType: "command",
      commandId: "harnessHub.quickSwitch",
    },
    {
      label: "$(git-branch) New Isolated Agent Worktree",
      description: "Dedicated Git branch + symlinked node_modules/.venv/.env",
      entryType: "command",
      commandId: "harnessHub.newIsolatedWorktree",
    },
    {
      label: "$(sync) Sync MCP Servers & Global Rules",
      description: "Antigravity · Codex · Claude Code",
      entryType: "command",
      commandId: "harnessHub.syncMcpAndRules",
    },
    {
      label: "$(globe) Open Global AI Intelligence Briefing",
      description: "Economist × Substack daily stream (⌥⌘H)",
      entryType: "command",
      commandId: "harnessHub.openWelcome",
    },
    {
      label: "$(trash) Clean Orphaned Projects & Sessions",
      description: "Remove stale entries pointing to deleted local folders",
      entryType: "command",
      commandId: "harnessHub.cleanOrphanedRecords",
    },
    {
      label: "$(question) Ask Ephemeral Side Question (/side)",
      description: "Zero-pollution transient Q&A without cluttering chat history",
      entryType: "command",
      commandId: "harnessHub.askSideQuestion",
    }
  );

  qp.items = staticItems;

  // 5. Live Workspace File Search (`vscode.workspace.findFiles`) as user types
  let searchTimer = null;
  let cancelSource = null;

  // 根据用户输入的关键词防抖异步检索工作区文件并动态拼接到速搜结果列表
  const updateWorkspaceMatches = (rawVal) => {
    if (searchTimer) clearTimeout(searchTimer);
    if (cancelSource) {
      cancelSource.cancel();
      cancelSource.dispose();
      cancelSource = null;
    }
    const q = String(rawVal || "").trim();
    if (q.length < 2 || !resolveActiveProjectWorkspaceFolder(vscode)) {
      qp.busy = false;
      qp.items = staticItems;
      return;
    }

    searchTimer = setTimeout(async () => {
      const cts = new vscode.CancellationTokenSource();
      cancelSource = cts;
      qp.busy = true;
      try {
        const safeGlob = q.replace(/[*?[\]{}\\]/g, "");
        if (!safeGlob) {
          qp.busy = false;
          return;
        }
        const uris = await vscode.workspace.findFiles(
          `**/*${safeGlob}*`,
          "**/{node_modules,.git,dist,build,.next,.venv,venv,__pycache__}/**",
          30,
          cts.token
        );
        if (cts.token.isCancellationRequested) return;

        const extraFiles = [];
        for (const u of uris) {
          if (seenFiles.has(u.fsPath)) continue;
          const rel = vscode.workspace.asRelativePath(u, false);
          extraFiles.push({
            label: `$(file) ${path.basename(u.fsPath)}`,
            description: path.dirname(rel) === "." ? "Workspace" : path.dirname(rel),
            detail: u.fsPath,
            buttons: [btnCollaborate],
            entryType: "wsFile",
            fsPath: u.fsPath,
          });
        }

        if (extraFiles.length > 0) {
          qp.items = [
            ...staticItems,
            { label: "Workspace Files", kind: vscode.QuickPickItemKind.Separator },
            ...extraFiles,
          ];
        } else {
          qp.items = staticItems;
        }
      } catch {} finally {
        if (cancelSource === cts) qp.busy = false;
      }
    }, 120);
  };

  if (initialQuery) updateWorkspaceMatches(initialQuery);

  return new Promise((resolve) => {
    let settled = false;
    // 单次收口取消在途文件检索、销毁 QuickPick 面板并返回用户选中的条目
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (searchTimer) clearTimeout(searchTimer);
      if (cancelSource) {
        cancelSource.cancel();
        cancelSource.dispose();
      }
      qp.dispose();
      resolve(val);
    };

    qp.onDidChangeValue((val) => updateWorkspaceMatches(val));

    qp.onDidTriggerItemButton(async (ev) => {
      const item = ev.item;
      const btn = ev.button;
      finish(item);
      if (btn === btnCollaborate) {
        const collabOpts =
          item.entryType === "session"
            ? {
                targetKind: "session",
                sessionId: item.session.id,
                sourceHarness: item.session.harness,
                projectPath: item.session.projectPath || "",
                projectName: item.session.projectName || "",
              }
            : item.entryType === "file"
              ? {
                  targetKind: "file",
                  filePath: item.file.path,
                  projectPath: item.file.gitRepoRoot || "",
                }
              : item.entryType === "wsFile"
                ? { targetKind: "file", filePath: item.fsPath }
                : {
                    targetKind: "project",
                    projectPath: item.project?.path || "",
                    projectName: item.project?.name || "",
                  };
        await bridge.runCollaborativeAction(registry, {
          ...collabOpts,
          setActiveHarness: viewProvider ? (h) => viewProvider.setActiveHarness(h) : null,
          onCompleted: viewProvider ? () => viewProvider.pushState(false, true) : null,
        });
        return;
      }
      if (item.entryType === "session") {
        const s = item.session;
        if (btn === btnTerminal) {
          await registry.launch(s.harness, vscode, bridge, {
            mode: "terminal",
            sessionId: s.id,
            projectPath: s.projectPath || "",
          });
        } else if (btn === btnReview && viewProvider) {
          const scopeFiles = (s.files || []).filter((f) => f.gitStatus).map((f) => f.path);
          await viewProvider.reviewGitDiffWithActiveAi({
            repoRoot: s.gitRepoRoot,
            filePaths: scopeFiles,
            label: s.title,
            sourceHarness: s.harness,
          });
        }
      } else if (item.entryType === "file" && btn === btnDiff) {
        await bridge.openFileDiff(item.file.path, {
          gitStatus: item.file.gitStatus || "",
          repoRoot: item.file.gitRepoRoot || "",
        });
      } else if (item.entryType === "project" && btn === btnWorktree) {
        await bridge.promptAndCreateWorktree(registry, {
          repoRoot: item.project.git?.repoRoot || item.project.path,
          defaultHarness: item.project.harness,
        });
      }
    });

    qp.onDidAccept(async () => {
      const picked = qp.selectedItems[0];
      if (!picked) return;
      finish(picked);

      if (picked.entryType === "session") {
        const s = picked.session;
        if (viewProvider) {
          viewProvider.notifySessionSelectedFromSearch(s.harness, s.id);
        }
        // 执行从全局速搜面板唤醒并定位到指定历史会话的动作
        const doOpen = () =>
          registry.launch(s.harness, vscode, bridge, {
            mode: readHubConfig().launchMode,
            sessionId: s.id,
            projectPath: s.projectPath || "",
          });
        if (viewProvider && typeof viewProvider.runWithSessionLaunchLock === "function") {
          await viewProvider.runWithSessionLaunchLock(s.harness, s.id, doOpen);
        } else {
          await doOpen();
        }
      } else if (picked.entryType === "file") {
        await bridge.openCodeFile(picked.file.path);
      } else if (picked.entryType === "wsFile") {
        await bridge.openCodeFile(picked.fsPath);
      } else if (picked.entryType === "project") {
        const p = picked.project;
        if (p.canOpenFolder && p.path) {
          await bridge.openProjectFolder(p.path);
        }
      } else if (picked.entryType === "command" && picked.commandId) {
        await vscode.commands.executeCommand(picked.commandId);
      }
    });

    qp.onDidHide(() => finish(null));
    qp.show();
  });
}

/* ---- 右侧活跃 Side Chat 对话轮次目录速跳面板 (`⌥⌘T`) ---- */

// 打开当前活跃右侧 Side Chat 的对话轮次速跳面板（`⌥⌘T`），选中任一轮次后在聊天窗内原地滚动定位
async function showTurnDirectoryPalette({
  registry,
  bridge,
  viewProvider,
  resolveActiveHarness = null,
  storageDbPath = "",
  globalStorageDbPath = "",
} = {}) {
  const cfg = readHubConfig();
  const data = registry.loadAll(cfg);
  const openState = viewProvider ? viewProvider.getOpenSessionState() : { openSessionKey: "" };
  const activeHarness =
    (typeof resolveActiveHarness === "function" && resolveActiveHarness()) ||
    (viewProvider ? viewProvider.getActiveHarnessState().harness : "") ||
    registry.resolveDefaultHarness(vscode, cfg.enabledHarnesses);

  let targetSession = null;
  let detectedFocusedId = "";
  let detectedIsHome = false;
  if (typeof registry.detectFocusedSession === "function") {
    const validIds = (data.sessions || [])
      .filter((s) => s.harness === activeHarness)
      .map((s) => s.id);
    const effStorageDb = resolveEffectiveWorkspaceStateDb({
      storageDbPath,
      globalStorageDbPath,
    });
    const detected = registry.detectFocusedSession(activeHarness, {
      storageDbPath: effStorageDb || storageDbPath,
      globalStorageDbPath,
      validSessionIds: validIds,
    });
    if (detected?.isHomeScreen) {
      detectedIsHome = true;
    } else if (detected?.sessionId) {
      detectedFocusedId = detected.sessionId;
    }
  }
  const recentLeftClick =
    Boolean(openState.selectedAt) && Date.now() - Number(openState.selectedAt || 0) < 2500;
  if (detectedIsHome && !recentLeftClick) {
    vscode.window.showInformationMessage("Open a conversation in Side Chat first to jump between turns.");
    return null;
  }
  if (!openState.launchLocked && detectedFocusedId) {
    targetSession =
      (data.sessions || []).find((s) => s.harness === activeHarness && s.id === detectedFocusedId) || null;
  }
  if (!targetSession && openState.openSessionKey && openState.openSessionKey.startsWith(`${activeHarness}:`)) {
    const sid = openState.openSessionKey.slice(activeHarness.length + 1);
    targetSession = (data.sessions || []).find((s) => s.harness === activeHarness && s.id === sid) || null;
  }
  if (!targetSession && detectedFocusedId) {
    targetSession =
      (data.sessions || []).find((s) => s.harness === activeHarness && s.id === detectedFocusedId) || null;
  }
  if (!targetSession && openState.openSessionKey) {
    const [h, ...rest] = openState.openSessionKey.split(":");
    const sid = rest.join(":");
    targetSession = (data.sessions || []).find((s) => s.harness === h && s.id === sid) || null;
  }
  if (!targetSession) {
    vscode.window.showInformationMessage("Open a conversation in Side Chat first to jump between turns.");
    return null;
  }

  const outline = extractSessionTurnOutline(targetSession, { maxTurns: 240 });
  if (!outline.turns.length) {
    vscode.window.showInformationMessage("Active conversation has no recorded turns yet.");
    return null;
  }

  const qp = vscode.window.createQuickPick();
  qp.title = `Side Chat Turn Directory · ${registry.getLabel(targetSession.harness)} · ${targetSession.title} (${outline.totalTurns} turns)`;
  qp.placeholder = "Select a turn to jump directly inside Side Chat…";
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;

  const items = outline.turns
    .slice()
    .reverse()
    .map((t, revIdx) => ({
      label: `${revIdx === 0 ? "⦿" : "•"}  #${t.turnNumber}  ${t.prompt}`,
      description:
        t.files && t.files.length > 0
          ? `${t.files.map((fp) => path.basename(fp)).join(", ")}`
          : revIdx === 0
            ? "Latest turn"
            : "",
      detail: t.response || undefined,
      turn: t,
    }));
  qp.items = items;

  return new Promise((resolve) => {
    let done = false;
    // 单次收口关闭 QuickPick 并兑现选中结果，防止重复触发
    const finish = (val) => {
      if (done) return;
      done = true;
      qp.dispose();
      resolve(val);
    };

    qp.onDidAccept(async () => {
      const t = qp.selectedItems[0]?.turn;
      if (!t) return;
      finish(t);
      // 等待 QuickPick 异步还原旧编辑器焦点的微任务排空，避免抢走随后 Codex Side Chat 的按键焦点
      await new Promise((r) => setTimeout(r, 60));
      const currentActiveHarness =
        (typeof resolveActiveHarness === "function" && resolveActiveHarness()) ||
        (viewProvider ? viewProvider.getActiveHarnessState().harness : "") ||
        activeHarness;
      let liveFocusedId = "";
      let liveIsHome = false;
      if (typeof registry.detectFocusedSession === "function") {
        const effStorageDb = resolveEffectiveWorkspaceStateDb({
          storageDbPath,
          globalStorageDbPath,
        });
        const liveDet = registry.detectFocusedSession(targetSession.harness, {
          storageDbPath: effStorageDb || storageDbPath,
          globalStorageDbPath,
          validSessionIds: null,
        });
        liveFocusedId = liveDet?.sessionId || "";
        liveIsHome = Boolean(liveDet?.isHomeScreen);
      }
      await bridge.jumpToSideChatTurn(registry, {
        harness: targetSession.harness,
        sessionId: targetSession.id,
        sessionTitle: targetSession.title,
        projectPath: targetSession.projectPath || "",
        turnIndex: t.index,
        turnNumber: t.turnNumber,
        totalTurns: outline.totalTurns,
        prompt: t.prompt,
        alreadyOpenInSideChat: Boolean(
          targetSession.harness === currentActiveHarness &&
            !liveIsHome &&
            liveFocusedId &&
            liveFocusedId === targetSession.id
        ),
      });
    });

    qp.onDidHide(() => finish(null));
    qp.show();
  });
}

module.exports = {
  SideChatTelemetryHud,
  showOmniSearchPalette,
  showTurnDirectoryPalette,
};
