/**
 * 全局搜索面板（Omni-Search `⌥⌘P`）与右下角实时用量状态栏（Telemetry HUD）
 */
"use strict";

const { readGroupsForNavigation } = require("../core/sessionGroups");
const { projectSessionGroups } = require("../core/sessionGroupProjection");

const path = require("node:path");
const os = require("node:os");
const vscode = require("vscode");
const { enrichHubDataWithGit, gitReviewForSession } = require("../core/gitWorkspace");
const rustBridge = require("../core/rustBridge");
const { summarizeTokenTelemetry } = require("../core/tokenTelemetry");
const {
  readHubConfig,
  resolveActiveProjectWorkspaceFolder,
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
        typeof this._getOpenSessionKey === "function" ? this._getOpenSessionKey() : this._lastOpenSessionKey || "";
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
      `[$(search) Omni-Search (⌥⌘P)](command:harnessHub.omniSearch) &nbsp;·&nbsp; ` +
        `[$(arrow-swap) Switch Model](command:harnessHub.quickSwitch) &nbsp;·&nbsp; ` +
        `[$(sync) MCP Sync](command:harnessHub.syncMcpAndRules)`
    );
    this._item.tooltip = md;
    this._item.show();
  }

  // 停止状态栏轮询定时器并销毁状态栏组件
  dispose() {
    clearInterval(this._pollTimer);
    this._item.dispose();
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
  qp.sortByLabel = false;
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
  const conversations = projectSessionGroups(data, readGroupsForNavigation(registry._baseHome)).data.sessions;
  if (conversations.length > 0) {
    staticItems.push({ label: "Conversations", kind: vscode.QuickPickItemKind.Separator });
    for (const s of conversations) {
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

  // 4. Quick Workbench Actions & Stem-Cell Architecture Audit
  const activeWsFolder = resolveActiveProjectWorkspaceFolder(vscode);
  const activeProjPath = activeWsFolder?.uri?.fsPath || realProjects[0]?.path || "";
  staticItems.push(
    { label: "Workbench & Stem-Cell Intelligence", kind: vscode.QuickPickItemKind.Separator },
    {
      label: "$(beaker) Inspect Stem-Cell Polyglot Architecture Vitality",
      description: "Rust workload-to-language router · Strangler-Fig refactoring blueprint",
      detail: activeProjPath || undefined,
      entryType: "evolutionAudit",
      projectPath: activeProjPath,
    },
    {
      label: "$(add) New Flagship AI Chat",
      description: "Antigravity · Codex · Claude Code",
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
      label: "$(globe) Open AI Briefing & Papers with Code",
      description: "Still waters run deep · Papers, Substack & Frontier Labs (⌥⌘H)",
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

  // 5. Native Rust Local Intelligence Hybrid Omni-Search (Memory/Skills + Deep Conversation Turns + Code Symbols/Lines)
  const baseHome = registry?._baseHome || os.homedir();
  const omniProjectsPayload = realProjects
    .filter((p) => p && p.path)
    .map((p) => ({ id: p.id, name: p.name, path: p.path }));
  if (
    activeProjPath &&
    !omniProjectsPayload.some((p) => p.path === activeProjPath)
  ) {
    omniProjectsPayload.unshift({
      id: `ws:${activeProjPath}`,
      name: path.basename(activeProjPath),
      path: activeProjPath,
    });
  }
  const sessionLookupByKey = new Map(
    data.sessions.map((s) => [`${s.harness}:${s.id}`, s])
  );
  const omniSessionsPayload = conversations.map((s) => ({
    id: s.id,
    harness: s.harness,
    title: s.title || s.id,
    projectName: s.projectName || "",
    projectPath: s.projectPath || "",
    filePath: s.filePath || "",
    summary: s.summary || s.latestFocus || "",
    updatedAt: Number(s.updatedAt) || 0,
    files: (s.files || []).slice(0, 24).map((f) => ({ name: f.name, path: f.path })),
  }));

  let searchTimer = null;
  let searchSeq = 0;

  // 打开代码或记忆文件并精准定位高亮到目标行，直接进入即时编辑态
  const openFileAtExactLine = async (targetFsPath, lineNumber = 0) => {
    if (!targetFsPath) return;
    const ln = Math.max(0, (Number(lineNumber) || 1) - 1);
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetFsPath));
      const safeLine = Math.min(ln, Math.max(0, doc.lineCount - 1));
      const lineRange = doc.lineAt(safeLine).range;
      await vscode.window.showTextDocument(doc, {
        preview: false,
        preserveFocus: false,
        selection: new vscode.Range(lineRange.start, lineRange.start),
      });
    } catch {
      await bridge.openCodeFile(targetFsPath);
    }
  };

  // 运行 Rust 干细胞多语言架构诊断并在 Markdown 预览/编辑器中打开完整重构蓝图
  const openStemCellEvolutionReport = async (targetProjPath) => {
    const pPath = targetProjPath || activeProjPath;
    if (!pPath) return;
    const audit = await rustBridge.analyzeProjectEvolutionAsync({
      projectPath: pPath,
      baseHome,
    });
    const mdLines = [
      `# Stem-Cell Polyglot Architecture Vitality · \`${audit?.projectName || path.basename(pPath)}\``,
      ``,
      `- **Vitality Score**: **${audit?.vitalityScore ?? "--"}/100**  ·  **Engine**: \`${audit?.engine || "rust"}\` (\`${audit?.elapsedUs ?? 0} µs\`)`,
      `- **Detected Runtimes**: ${(audit?.detectedLanguages || []).map((l) => `\`${l.language}\` (${l.files} files, ${l.lines} LOC)`).join(" · ") || "n/a"}`,
      `- **Host ABI Constraints**: ${(audit?.hostAbiConstraints || []).map((c) => `\`${c}\``).join(", ") || "None ( standalone freedom )"}`,
      ``,
      `## Top Workload Hotspots & Optimal Target Language Routing`,
      ``,
      ...(audit?.moduleHotspots || []).slice(0, 10).map(
        (h, idx) =>
          `${idx + 1}. **\`${h.relPath}\`** (${h.lines} LOC, \`${h.currentLanguage}\` → **\`${h.recommendedTarget}\`**)\n` +
          `   - *Dominant Axis*: \`${h.dominantAxis}\` · *Migration Strategy*: \`${h.strategy}\`\n` +
          `   - *Rationale*: ${h.rationale}`
      ),
      ``,
      `## 4-Phase Strangler-Fig & Differential Shadow Refactoring Plan`,
      ``,
      ...(audit?.stranglerPlan || []).map((st) => {
        const pNum = String(st.phase || "").replace(/^Phase\s+/i, "").trim();
        const heading = st.title && st.title !== st.phase ? `Phase ${pNum} — ${st.title}` : `Phase ${pNum}`;
        return `- **${heading}**: ${st.detail}`;
      }),
      ``,
      `## 7-Tier Stem-Cell Cascade (Skill → Organization)`,
      ``,
      ...(audit?.sevenTierCascade || []).map((t) => {
        const tierHead =
          t.tier && t.name && String(t.name).includes(String(t.tier))
            ? t.name
            : [t.tier, t.name].filter(Boolean).join(" · ");
        return `- **${tierHead}**: ${t.role}`;
      }),
    ];
    const doc = await vscode.workspace.openTextDocument({
      language: "markdown",
      content: mdLines.join("\n"),
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  };

  // 根据用户输入的关键词防抖调用原生 Rust 混合检索引擎（BM25F + Smith-Waterman + 符号权重 + file:line 跳转）
  const updateWorkspaceMatches = (rawVal) => {
    if (searchTimer) clearTimeout(searchTimer);
    const q = String(rawVal || "").trim();
    if (!q) {
      qp.busy = false;
      qp.items = staticItems;
      return;
    }

    const mySeq = ++searchSeq;
    searchTimer = setTimeout(async () => {
      qp.busy = true;
      try {
        const res = await rustBridge.omniSearchAsync({
          query: q,
          domain: "all",
          limit: 48,
          baseHome,
          projects: omniProjectsPayload,
          sessions: omniSessionsPayload,
        });
        if (mySeq !== searchSeq) return;

        const hits = Array.isArray(res?.hits) ? res.hits : [];
        if (!hits.length) {
          qp.items = staticItems;
          return;
        }

        // 在匹配摘要中标注命中的关键词片段，使任何类型的结果（对话 / 记忆 / 代码 / 干细胞）在 VS Code 聚焦面板中一目了然
        const cleanQuery = q.replace(/:(\d+)(?::\d+)?$/, "").trim();
        const qTokens = cleanQuery.split(/\s+/).filter(Boolean);
        const emphasizeSnippet = (rawSnip) => {
          const s = String(rawSnip || "").trim();
          if (!s || !qTokens.length) return s || undefined;
          let out = s;
          for (const tk of qTokens) {
            if (tk.length < 2) continue;
            const esc = tk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            out = out.replace(new RegExp(`(${esc})`, "gi"), "«$1»");
          }
          return out;
        };

        // 严格保持 Rust BM25F + Smith-Waterman + 模糊拼写引擎产出的自上而下相关性降序（score DESC），绝不按固定分桶打乱 Top Hit 排序
        const rankedItems = [];
        hits.forEach((h, idx) => {
          const lnTag =
            h.lineNumber > 0 && !String(h.title || "").endsWith(`:${h.lineNumber}`)
              ? `:${h.lineNumber}`
              : "";
          const topCue = idx === 0 ? "★ Top Match · " : "";
          const hiDetail = emphasizeSnippet(h.snippet || h.filePath || h.projectPath || "");

          if (h.domain === "stem-cell" || h.domain === "stemcell") {
            rankedItems.push({
              label: `$(beaker) ${h.title}`,
              description: `${topCue}[${h.badge || "STEM-CELL"}] ${h.subtitle || h.projectName || "Polyglot Router"}`,
              detail: hiDetail,
              alwaysShow: true,
              entryType: "evolutionAudit",
              projectPath: h.projectPath || activeProjPath,
            });
          } else if (h.domain === "memory") {
            if (h.sessionId && (!h.filePath || String(h.filePath).endsWith("session-groups.json"))) {
              const memSess =
                sessionLookupByKey.get(`${h.harness}:${h.sessionId}`) || {
                  id: h.sessionId,
                  harness: h.harness || "antigravity",
                  title: h.title,
                  projectPath: h.projectPath || "",
                  projectName: h.projectName || "",
                };
              rankedItems.push({
                label: `$(sparkle) ${h.title}`,
                description: `${topCue}[${h.badge || "MEMORY"}] ${h.subtitle || ""}`,
                detail: hiDetail,
                alwaysShow: true,
                buttons: [btnCollaborate, btnTerminal],
                entryType: "session",
                session: memSess,
              });
            } else {
              rankedItems.push({
                label: `$(sparkle) ${h.title}${lnTag}`,
                description: `${topCue}[${h.badge || "MEMORY"}] ${h.subtitle || ""}`,
                detail: hiDetail,
                alwaysShow: true,
                buttons: [btnCollaborate],
                entryType: "omniFileLine",
                fsPath: h.filePath,
                lineNumber: h.lineNumber || 1,
              });
            }
          } else if (h.domain === "session") {
            const fullSess =
              sessionLookupByKey.get(`${h.harness}:${h.sessionId}`) || {
                id: h.sessionId,
                harness: h.harness || "antigravity",
                title: h.title,
                projectPath: h.projectPath || "",
                projectName: h.projectName || "",
              };
            rankedItems.push({
              label: `${harnessIcon(fullSess.harness)} ${h.title}`,
              description: `${topCue}[CHAT · ${registry.getLabel(fullSess.harness)}]${h.projectName ? " " + h.projectName : ""}`,
              detail: hiDetail,
              alwaysShow: true,
              buttons: [btnCollaborate, btnTerminal],
              entryType: "session",
              session: fullSess,
            });
          } else {
            const symTag = h.symbolKind ? `[${h.symbolKind}] ` : "";
            rankedItems.push({
              label: `$(file-code) ${symTag}${h.title}${lnTag}`,
              description: `${topCue}[${h.badge || "CODE"}] ${h.subtitle || h.projectName || "Workspace"}`,
              detail: hiDetail,
              alwaysShow: true,
              buttons: [btnCollaborate],
              entryType: "omniFileLine",
              fsPath: h.filePath,
              lineNumber: h.lineNumber || 1,
            });
          }
        });

        const engineHeader = `Rust Local Intelligence · Ranked by Relevance (${res?.elapsedUs ? (res.elapsedUs / 1000).toFixed(2) + "ms" : "<1ms"} · ${hits.length} matches)`;
        qp.items = [
          { label: engineHeader, kind: vscode.QuickPickItemKind.Separator },
          ...rankedItems,
          ...staticItems,
        ];
      } catch {
        if (mySeq === searchSeq) qp.items = staticItems;
      } finally {
        if (mySeq === searchSeq) qp.busy = false;
      }
    }, 16);
  };

  if (initialQuery) updateWorkspaceMatches(initialQuery);

  return new Promise((resolve) => {
    let settled = false;
    // 单次收口取消在途文件检索、销毁 QuickPick 面板并返回用户选中的条目
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (searchTimer) clearTimeout(searchTimer);
      searchSeq++;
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
                projectId: item.session.projectId || "",
                projectPath: item.session.projectPath || "",
                projectName: item.session.projectName || "",
              }
            : item.entryType === "file"
              ? {
                  targetKind: "file",
                  filePath: item.file.path,
                }
              : item.entryType === "wsFile" || item.entryType === "omniFileLine"
                ? { targetKind: "file", filePath: item.fsPath }
                : {
                    targetKind: "project",
                    projectId: item.project?.id || "",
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
          await viewProvider.reviewGitDiffWithActiveAi(gitReviewForSession(s));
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
        if (viewProvider) await viewProvider.openNativeSession(s.harness, s.id, s.projectPath);
        else await registry.launch(s.harness, vscode, bridge, {
          mode: readHubConfig().launchMode, sessionId: s.id, projectPath: s.projectPath || "",
        });
      } else if (picked.entryType === "omniFileLine") {
        await openFileAtExactLine(picked.fsPath, picked.lineNumber);
      } else if (picked.entryType === "evolutionAudit") {
        await openStemCellEvolutionReport(picked.projectPath);
      } else if (picked.entryType === "file") {
        await bridge.openCodeFile(picked.file.path);
      } else if (picked.entryType === "wsFile") {
        await bridge.openCodeFile(picked.fsPath);
      } else if (picked.entryType === "project") {
        const p = picked.project;
        viewProvider?.selectHubRow?.("", p.id, p.path || "");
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

module.exports = {
  SideChatTelemetryHud,
  showOmniSearchPalette,
};
