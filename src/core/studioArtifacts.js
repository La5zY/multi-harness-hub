/**
 * 跨模型共享交付物（PPT 幻灯片 / 架构画布与 UI 原型 / 结构化文档）、多模型任务看板（Task DAG）与 `@` 引用句柄解析器
 *
 * 核心作用：
 * 1. 所有幻灯片（Deck）、画布/UI 原型（Canvas）、规格文档（Doc）统一以 JSON + 独立 HTML/Markdown 双格式保存在
 *    `~/.multi-harness-hub/project-memory/<slug>/studio/`（传 `outputPath` 时也可直接输出到项目目录），不污染业务 Git 仓库。
 * 2. Antigravity、Codex、Claude 都可以通过 MCP 工具增删改每一页幻灯片、画布节点或文档章节，并通过 `mention://hub-ref/...`
 *    轻量句柄跨模型共享上下文。
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { HOME, normalizePath, cleanTitle, projectNameFromPath, escapeHtml } = require("./types");
const { readFileHeadTailUtf8 } = require("./cache");
const { resolveMainGitRepoRoot, collectGitDiff } = require("./git");
const { extractEntrySummary } = require("./fileTreeSync");

// 解析项目根路径：若用户在 `project-topology.json` 中把某个子目录设为了独立项目，优先使用该子目录，避免被外层父级 `.git` 合并
function resolveCanonicalProjectRoot(projectPath = "", baseHome = HOME) {
  const norm = normalizePath(projectPath);
  if (!norm) return "";
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const cmpNorm = (isCI ? norm.toLowerCase() : norm).replace(/[\\/]+$/, "");
  const topoPath = path.join(baseHome || HOME, ".multi-harness-hub", "project-topology.json");
  if (fs.existsSync(topoPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(topoPath, "utf8"));
      const customs = parsed?.customProjects && typeof parsed.customProjects === "object"
        ? Object.values(parsed.customProjects)
        : [];
      let bestMatch = "";
      for (const entry of customs) {
        const cp = normalizePath(entry?.path || "");
        if (!cp) continue;
        const cmpCustom = (isCI ? cp.toLowerCase() : cp).replace(/[\\/]+$/, "");
        if (cmpNorm === cmpCustom || cmpNorm.startsWith(cmpCustom + path.sep)) {
          if (cp.length > bestMatch.length) bestMatch = cp;
        }
      }
      if (bestMatch) return bestMatch;
    } catch {}
  }
  return resolveMainGitRepoRoot(norm, baseHome) || norm;
}

// 为指定项目计算确定性的共享记忆、协同台账、Studio 制品与任务看板目录路径
function resolveProjectBucketDir(projectPath = "", projectName = "", baseHome = HOME) {
  const canonicalRoot = resolveCanonicalProjectRoot(projectPath, baseHome);
  const rawKey = canonicalRoot || `virtual:${String(projectName || "workspace").trim().toLowerCase()}`;
  const isCI = process.platform === "darwin" || process.platform === "win32";
  const hashInput = isCI ? rawKey.toLowerCase() : rawKey;
  const hash = crypto.createHash("sha1").update(hashInput).digest("hex").slice(0, 8);
  const readableSlug =
    (projectNameFromPath(canonicalRoot) || projectName || "project")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36) || "project";
  const dir = path.join(baseHome || HOME, ".multi-harness-hub", "project-memory", `${readableSlug}-${hash}`);
  return {
    canonicalRoot,
    dir,
    memoryFile: path.join(dir, "SHARED_MEMORY.md"),
    ledgerFile: path.join(dir, "ledger.json"),
    studioDir: path.join(dir, "studio"),
    tasksFile: path.join(dir, "tasks.json"),
  };
}

// 生成带业务前缀与时间戳短串的唯一制品或节点 ID
function _makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

// 安全数值解析：保留合法的 `0` 坐标，同时把 `null` / `undefined` / `""` 视为未传值（避免 `Number(null) === 0`）
function _numOr(val, fallback) {
  if (val === null || val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

// 解析可选整数下标（为空或非整数时返回 fallback）
function _optIndex(val, fallback = -1) {
  if (val === null || val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isInteger(n) ? n : fallback;
}

const _escapeHtml = escapeHtml;

/* ==========================================================================
 * 一、`@` 引用句柄（`mention://hub-ref/<kind>/<id>`）构建与按需解析
 * ========================================================================== */

// 构造可供任意模型按需延迟展开的 `mention://hub-ref/<kind>/<id>` 引用句柄
function buildHubMentionUri({ kind, id, projectPath = "", label = "" } = {}) {
  const cleanKind = String(kind || "artifact").trim();
  const cleanId = encodeURIComponent(String(id || "").trim());
  const params = new URLSearchParams();
  if (projectPath) params.set("project", normalizePath(projectPath));
  if (label) params.set("label", String(label).slice(0, 80));
  const qs = params.toString();
  return `mention://hub-ref/${cleanKind}/${cleanId}${qs ? `?${qs}` : ""}`;
}

// 解析 `mention://hub-ref/...` 或简写句柄（`@deck:id` / `@canvas:id` / `@doc:id` / `@task:id` / `@file:/path` / `@session:codex:id`）
// Dynamically resolve lazy `@` reference handles into live structured payloads on demand
async function resolveHubMentionUri(
  rawHandle,
  { projectPath = "", projectName = "", registry = null, baseHome = HOME } = {}
) {
  const raw = String(rawHandle || "").trim();
  if (!raw) return { ok: false, error: "Empty @ mention handle" };

  let kind = "";
  let targetId = "";
  let resolvedProject = projectPath;

  if (raw.startsWith("mention://hub-ref/")) {
    try {
      const u = new URL(raw);
      const parts = u.pathname.replace(/^\/+/, "").split("/");
      kind = parts[0] || "";
      targetId = decodeURIComponent(parts.slice(1).join("/"));
      if (u.searchParams.get("project")) {
        resolvedProject = u.searchParams.get("project") || resolvedProject;
      }
    } catch {
      return { ok: false, error: `Malformed mention URI: ${raw}` };
    }
  } else {
    const clean = raw.replace(/^@+/, "");
    const idx = clean.indexOf(":");
    if (idx > 0) {
      kind = clean.slice(0, idx).toLowerCase();
      targetId = clean.slice(idx + 1).trim();
    } else if (clean.toLowerCase() === "diff" || clean.toLowerCase() === "git") {
      kind = "diff";
      targetId = "";
    } else if (fs.existsSync(clean)) {
      kind = "file";
      targetId = clean;
    } else {
      kind = "artifact";
      targetId = clean;
    }
  }

  // 1. Studio 交付物（Deck / Canvas / Doc）
  if (["deck", "canvas", "doc", "artifact", "studio"].includes(kind)) {
    const art = getStudioArtifact({
      projectPath: resolvedProject,
      projectName,
      artifactId: targetId,
      baseHome,
    });
    if (!art) {
      return { ok: false, error: `Studio artifact not found: ${targetId}` };
    }
    return {
      ok: true,
      kind: art.kind,
      mentionUri: art.mentionUri,
      artifact: art,
      exportPath: art.exportPath || "",
    };
  }

  // 2. Task DAG 节点
  if (kind === "task") {
    const tasks = listProjectTasks({ projectPath: resolvedProject, projectName, baseHome });
    const hit = tasks.find((t) => t.id === targetId);
    if (!hit) return { ok: false, error: `Task not found: ${targetId}` };
    return { ok: true, kind: "task", task: hit };
  }

  // 3. 本地文件或目录
  if (kind === "file" || kind === "folder") {
    const full = path.isAbsolute(targetId)
      ? normalizePath(targetId)
      : normalizePath(path.resolve(resolvedProject || process.cwd(), targetId));
    if (!fs.existsSync(full)) return { ok: false, error: `File not found: ${full}` };
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      const names = fs.readdirSync(full).slice(0, 60);
      return {
        ok: true,
        kind: "folder",
        path: full,
        summary: extractEntrySummary(full, true),
        entries: names,
      };
    }
    const sample = readFileHeadTailUtf8(full, 48 * 1024, 0)?.head || "";
    const content = sample.includes("\0")
      ? `[Binary file omitted: ${path.basename(full)} (${st.size} bytes)]`
      : sample.slice(0, 16000);
    return {
      ok: true,
      kind: "file",
      path: full,
      summary: extractEntrySummary(full, false),
      sizeBytes: st.size,
      content,
    };
  }

  // 4. Git 工作区变更（`@diff`）
  if (kind === "diff" || kind === "git") {
    const diff = await collectGitDiff({
      repoRoot: resolvedProject,
      filePaths: targetId && targetId !== "HEAD" ? [targetId] : [],
      maxChars: 14000,
    });
    return { ok: diff.ok, kind: "diff", ...diff };
  }

  // 5. 跨模型会话句柄（`@session:codex:<id>` 或 `@session:<id>`）
  if (kind === "session" && registry) {
    let h = "";
    let sid = targetId;
    if (targetId.includes(":")) {
      const segs = targetId.split(":");
      h = segs[0];
      sid = segs.slice(1).join(":");
    }
    const all = registry.loadAll({ maxSessionsPerHarness: 100 });
    const hit = (all.sessions || []).find(
      (s) => s.id === sid && (!h || s.harness === h)
    );
    if (!hit) return { ok: false, error: `Peer session not found: ${targetId}` };
    const { buildLiveSessionOrchestration } = require("./sessionMonitor");
    const live = buildLiveSessionOrchestration({
      session: hit,
      workspacePath: hit.projectPath || resolvedProject,
      baseHome,
    });
    return {
      ok: true,
      kind: "session",
      session: {
        id: hit.id,
        harness: hit.harness,
        title: hit.title,
        projectPath: hit.projectPath,
        activityState: hit.activityState,
        updatedAt: hit.updatedAt,
        files: hit.files,
      },
      liveSummary: {
        focusGoal: live?.focusGoal || "",
        checklist: live?.checklist || [],
        recentActions: (live?.timeline || []).slice(-10),
        touchedFiles: live?.touchedFiles || [],
      },
    };
  }

  return { ok: false, error: `Unsupported mention kind: ${kind}` };
}

/* ==========================================================================
 * 二、Studio 交付物存储与三大应用（Slides PPT / Visual Canvas / Rich Docs）
 * ========================================================================== */

const DECK_THEMES = {
  "midnight-glass": {
    bg: "#0b101d",
    card: "#131b2e",
    fg: "#f1f5f9",
    muted: "#94a3b8",
    accent: "#38bdf8",
    border: "#23314d",
  },
  "academic-paper": {
    bg: "#f8fafc",
    card: "#ffffff",
    fg: "#0f172a",
    muted: "#475569",
    accent: "#1d4ed8",
    border: "#cbd5e1",
  },
  "executive-slate": {
    bg: "#111827",
    card: "#1f2937",
    fg: "#f9fafb",
    muted: "#9ca3af",
    accent: "#10b981",
    border: "#374151",
  },
  "cyber-ember": {
    bg: "#120d1d",
    card: "#1d1530",
    fg: "#faf5ff",
    muted: "#c4b5fd",
    accent: "#f97316",
    border: "#3b275e",
  },
};

// 将幻灯片 Deck 数据结构渲染为单文件零依赖的可交互独立 HTML 演示文稿（支持键盘翻页、演讲者备注与打印导出 PDF）
function renderDeckStandaloneHtml(deck) {
  const theme = DECK_THEMES[deck.theme] || DECK_THEMES["midnight-glass"];
  const slides = Array.isArray(deck.slides) ? deck.slides : [];
  const slideSections = slides
    .map((s, idx) => {
      const bullets = Array.isArray(s.bullets)
        ? s.bullets.map((b) => `<li>${_escapeHtml(b)}</li>`).join("")
        : "";
      const codeBlock = s.code
        ? `<pre class="slide-code"><code>${_escapeHtml(s.code)}</code></pre>`
        : "";
      const metricsHtml =
        Array.isArray(s.metrics) && s.metrics.length > 0
          ? `<div class="slide-metrics">${s.metrics
              .map(
                (m) =>
                  `<div class="metric-card"><div class="metric-val">${_escapeHtml(
                    m.value
                  )}</div><div class="metric-lbl">${_escapeHtml(m.label)}</div></div>`
              )
              .join("")}</div>`
          : "";
      const notesHtml = s.notes
        ? `<aside class="slide-notes"><strong>Speaker Notes:</strong> ${_escapeHtml(s.notes)}</aside>`
        : "";
      return `<section class="slide${idx === 0 ? " active" : ""}" data-index="${idx}">
  <div class="slide-kicker">${_escapeHtml(s.kicker || `${deck.title} · ${idx + 1}/${slides.length}`)}</div>
  <h1>${_escapeHtml(s.title || `Slide ${idx + 1}`)}</h1>
  ${s.subtitle ? `<p class="slide-sub">${_escapeHtml(s.subtitle)}</p>` : ""}
  ${metricsHtml}
  <div class="slide-grid${s.code ? " two-col" : ""}">
    ${bullets ? `<ul class="slide-bullets">${bullets}</ul>` : ""}
    ${codeBlock}
  </div>
  ${s.body ? `<div class="slide-body">${_escapeHtml(s.body)}</div>` : ""}
  ${notesHtml}
  <footer class="slide-foot"><span>${_escapeHtml(deck.title)}</span><span>${idx + 1} / ${slides.length}</span></footer>
</section>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${_escapeHtml(deck.title || "Presentation Deck")}</title>
<style>
  :root {
    --bg: ${theme.bg}; --card: ${theme.card}; --fg: ${theme.fg};
    --muted: ${theme.muted}; --accent: ${theme.accent}; --border: ${theme.border};
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif;
    background: var(--bg); color: var(--fg); min-height: 100vh; display: flex; flex-direction: column;
  }
  .deck-bar {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 20px; border-bottom: 1px solid var(--border); background: var(--card);
  }
  .deck-btns button {
    background: transparent; color: var(--fg); border: 1px solid var(--border);
    border-radius: 6px; padding: 5px 12px; cursor: pointer; margin-left: 6px; font-size: 13px;
  }
  .deck-btns button:hover { border-color: var(--accent); color: var(--accent); }
  .stage { flex: 1; display: flex; align-items: center; justify-content: center; padding: 28px; }
  .slide {
    display: none; width: min(1100px, 94vw); min-height: min(620px, 78vh);
    background: var(--card); border: 1px solid var(--border); border-radius: 16px;
    padding: 48px 56px; flex-direction: column; justify-content: space-between;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.32);
  }
  .slide.active { display: flex; }
  .slide-kicker { font-size: 12px; text-transform: uppercase; letter-spacing: 0.12em; color: var(--accent); font-weight: 600; }
  .slide h1 { font-size: 36px; margin: 10px 0 8px; line-height: 1.22; }
  .slide-sub { font-size: 18px; color: var(--muted); margin: 0 0 18px; }
  .slide-grid { display: grid; gap: 24px; flex: 1; align-content: center; }
  .slide-grid.two-col { grid-template-columns: 1.1fr 1fr; }
  .slide-bullets { margin: 0; padding-left: 22px; font-size: 20px; line-height: 1.65; }
  .slide-bullets li { margin-bottom: 10px; }
  .slide-code {
    margin: 0; padding: 18px; border-radius: 10px; background: rgba(0,0,0,0.35);
    border: 1px solid var(--border); font-size: 14px; overflow-x: auto; line-height: 1.5;
  }
  .slide-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 14px; margin: 12px 0; }
  .metric-card { padding: 16px; border-radius: 10px; border: 1px solid var(--border); background: rgba(128,128,128,0.06); }
  .metric-val { font-size: 28px; font-weight: 700; color: var(--accent); }
  .metric-lbl { font-size: 13px; color: var(--muted); margin-top: 4px; }
  .slide-notes {
    display: none; margin-top: 16px; padding: 10px 14px; border-left: 3px solid var(--accent);
    font-size: 13px; color: var(--muted); background: rgba(128,128,128,0.08); border-radius: 6px;
  }
  body.show-notes .slide-notes { display: block; }
  .slide-foot {
    display: flex; justify-content: space-between; padding-top: 16px; margin-top: 18px;
    border-top: 1px solid var(--border); font-size: 12px; color: var(--muted);
  }
  @media print {
    .deck-bar { display: none !important; }
    .stage { display: block; padding: 0; }
    .slide { display: flex !important; width: 100%; min-height: 92vh; page-break-after: always; box-shadow: none; margin-bottom: 16px; }
  }
</style>
</head>
<body>
  <header class="deck-bar">
    <div><strong>${_escapeHtml(deck.title)}</strong> <span style="color:var(--muted);font-size:12px;">(${slides.length} slides · ←/→ keys)</span></div>
    <div class="deck-btns">
      <button id="btnPrev">← Prev</button>
      <button id="btnNext">Next →</button>
      <button id="btnNotes">Speaker Notes</button>
      <button id="btnPrint">Print / Save PDF</button>
    </div>
  </header>
  <main class="stage">${slideSections}</main>
  <script>
    let cur = 0;
    const all = Array.from(document.querySelectorAll('.slide'));
    // 在浏览器演示页内切换到指定序号的幻灯片（支持首尾循环翻页）
    function show(i) {
      if (!all.length) return;
      cur = (i + all.length) % all.length;
      all.forEach((el, idx) => el.classList.toggle('active', idx === cur));
    }
    const next = () => show(cur + 1);
    const prev = () => show(cur - 1);
    document.getElementById('btnPrev').addEventListener('click', prev);
    document.getElementById('btnNext').addEventListener('click', next);
    document.getElementById('btnNotes').addEventListener('click', () => document.body.classList.toggle('show-notes'));
    document.getElementById('btnPrint').addEventListener('click', () => window.print());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') next();
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') prev();
    });
  </script>
</body>
</html>\n`;
}

// 将架构画布节点、连线与内嵌 UI 原型渲染为单文件独立 HTML 看板页面
function renderCanvasStandaloneHtml(canvas) {
  const nodes = Array.isArray(canvas.nodes) ? canvas.nodes : [];
  const edges = Array.isArray(canvas.edges) ? canvas.edges : [];
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const svgLines = edges
    .map((e) => {
      const a = nodeMap.get(e.from);
      const b = nodeMap.get(e.to);
      if (!a || !b) return "";
      const x1 = _numOr(a.x, 40) + _numOr(a.w, 220) / 2;
      const y1 = _numOr(a.y, 40) + _numOr(a.h, 110) / 2;
      const x2 = _numOr(b.x, 280) + _numOr(b.w, 220) / 2;
      const y2 = _numOr(b.y, 160) + _numOr(b.h, 110) / 2;
      return `<g><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#38bdf8" stroke-width="2" stroke-dasharray="5,4" />${
        e.label
          ? `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 6}" fill="#94a3b8" font-size="11" text-anchor="middle">${_escapeHtml(
              e.label
            )}</text>`
          : ""
      }</g>`;
    })
    .join("");

  const cardsHtml = nodes
    .map(
      (n) => `<div class="canvas-node" style="left:${_numOr(n.x, 40)}px;top:${_numOr(n.y, 40)}px;width:${
        _numOr(n.w, 230)
      }px;border-color:${_escapeHtml(n.color || "#38bdf8")};">
  <div class="node-kind">${_escapeHtml(n.type || "component")}</div>
  <div class="node-title">${_escapeHtml(n.title || n.id)}</div>
  ${n.body ? `<div class="node-body">${_escapeHtml(n.body)}</div>` : ""}
</div>`
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${_escapeHtml(canvas.title || "Visual Canvas & Prototype")}</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; background: #0b101d; color: #f1f5f9; }
  header { padding: 12px 20px; background: #131b2e; border-bottom: 1px solid #23314d; display: flex; justify-content: space-between; }
  .split { display: grid; grid-template-columns: ${canvas.prototypeHtml ? "1fr 1fr" : "1fr"}; min-height: calc(100vh - 50px); }
  .board { position: relative; min-height: 560px; overflow: auto; background-image: radial-gradient(#23314d 1px, transparent 1px); background-size: 20px 20px; }
  .board svg { position: absolute; inset: 0; width: 2000px; height: 1400px; pointer-events: none; }
  .canvas-node {
    position: absolute; background: #131b2e; border: 1.5px solid #38bdf8; border-radius: 10px;
    padding: 12px 14px; box-shadow: 0 10px 26px rgba(0,0,0,0.35);
  }
  .node-kind { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: #38bdf8; }
  .node-title { font-size: 14px; font-weight: 600; margin: 4px 0; }
  .node-body { font-size: 12px; color: #94a3b8; line-height: 1.45; white-space: pre-wrap; }
  .proto-pane { border-left: 1px solid #23314d; background: #ffffff; color: #0f172a; display: flex; flex-direction: column; }
  .proto-head { padding: 8px 14px; background: #131b2e; color: #94a3b8; font-size: 12px; border-bottom: 1px solid #23314d; }
  .proto-frame { flex: 1; border: none; width: 100%; min-height: 520px; background: #fff; }
</style>
</head>
<body>
  <header><strong>${_escapeHtml(canvas.title)}</strong><span style="color:#94a3b8;font-size:12px;">${nodes.length} nodes · ${edges.length} connections</span></header>
  <div class="split">
    <div class="board"><svg>${svgLines}</svg>${cardsHtml}</div>
    ${
      canvas.prototypeHtml
        ? `<div class="proto-pane"><div class="proto-head">Live UI/UX Prototype (${_escapeHtml(
            canvas.viewport || "desktop"
          )})</div><iframe class="proto-frame" sandbox="allow-scripts" srcdoc="${_escapeHtml(
            `<style>${canvas.prototypeCss || ""}</style>${canvas.prototypeHtml}`
          )}"></iframe></div>`
        : ""
    }
  </div>
</body>
</html>\n`;
}

// 将结构化规格文档（章节、状态标签与负责人）编译为标准 Markdown 文本
function compileRichDocMarkdown(doc) {
  const lines = [`# ${doc.title || "Specification Document"}`, ""];
  if (doc.summary) {
    lines.push(`> ${doc.summary}`, "");
  }
  const sections = Array.isArray(doc.sections) ? doc.sections : [];
  if (sections.length > 0) {
    for (const sec of sections) {
      const badge = sec.status ? ` [${String(sec.status).toUpperCase()}]` : "";
      const owner = sec.owner ? ` *(Owner: ${sec.owner})*` : "";
      lines.push(`## ${sec.heading || sec.id}${badge}${owner}`, "", String(sec.content || "").trim(), "");
    }
  } else if (doc.markdown) {
    lines.push(String(doc.markdown).trim(), "");
  }
  return lines.join("\n");
}

// 校验并规范化 Studio 导出文件的目标路径（拦截隐藏配置文件、凭证目录与非法扩展名）
function _sanitizeStudioOutputPath(rawOut, baseRoot, expectedKind = "html") {
  const clean = String(rawOut || "").trim();
  if (!clean) return "";
  const resolved = normalizePath(path.isAbsolute(clean) ? clean : path.join(baseRoot || process.cwd(), clean));
  if (!resolved) return "";
  const baseName = path.basename(resolved);
  if (!baseName || baseName.startsWith(".")) {
    throw new Error("Studio outputPath cannot target hidden dotfiles");
  }
  const posix = resolved.replace(/\\/g, "/");
  if (/\/(?:\.ssh|\.gnupg|\.aws|\.claude|\.codex|\.gemini\/config)(?:\/|$)/i.test(posix)) {
    throw new Error("Studio outputPath cannot target protected credential or harness config directories");
  }
  const ext = path.extname(baseName).toLowerCase();
  if (expectedKind === "md" && ext !== ".md" && ext !== ".markdown") {
    throw new Error("Rich Doc outputPath must end with .md or .markdown");
  }
  if (expectedKind === "html" && ext !== ".html" && ext !== ".htm") {
    throw new Error("Studio HTML deliverable outputPath must end with .html or .htm");
  }
  return resolved;
}

// 保存 Studio 制品元数据 JSON，并同步生成对应的 `.html` 或 `.md` 交付文件（含可选工作区输出副本）
function _saveStudioArtifact(projectPath, projectName, artifact, baseHome = HOME) {
  const { canonicalRoot, studioDir } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  fs.mkdirSync(studioDir, { recursive: true });

  const now = Date.now();
  const id = String(artifact.id || _makeId(artifact.kind || "art")).replace(/[^a-zA-Z0-9._-]/g, "-");
  const kind = artifact.kind || "doc";
  const exportExt = kind === "doc" ? "md" : "html";
  const exportPath = path.join(studioDir, `${id}.${exportExt}`);
  const jsonPath = path.join(studioDir, `${id}.json`);
  const baseRoot = canonicalRoot || normalizePath(projectPath);
  const rawOut = String(artifact.outputPath || artifact.workspaceOutputPath || "").trim();
  const workspaceOutputPath = rawOut ? _sanitizeStudioOutputPath(rawOut, baseRoot, exportExt) : "";

  const record = {
    ...artifact,
    id,
    kind,
    title: cleanTitle(artifact.title, `Untitled ${kind.toUpperCase()}`, 120),
    projectPath: baseRoot,
    updatedAt: now,
    createdAt: Number(artifact.createdAt) || now,
    exportPath,
    workspaceOutputPath: workspaceOutputPath || undefined,
    mentionUri: buildHubMentionUri({
      kind,
      id,
      projectPath: baseRoot,
      label: artifact.title || id,
    }),
  };
  delete record.outputPath;

  let renderedText = "";
  if (kind === "deck") {
    renderedText = renderDeckStandaloneHtml(record);
  } else if (kind === "canvas") {
    renderedText = renderCanvasStandaloneHtml(record);
  } else {
    renderedText = compileRichDocMarkdown(record);
    record.markdown = renderedText;
  }
  fs.writeFileSync(exportPath, renderedText, "utf8");
  if (workspaceOutputPath && workspaceOutputPath !== exportPath) {
    fs.mkdirSync(path.dirname(workspaceOutputPath), { recursive: true });
    fs.writeFileSync(workspaceOutputPath, renderedText, "utf8");
  }

  fs.writeFileSync(jsonPath, JSON.stringify(record, null, 2) + "\n", "utf8");
  return record;
}

// 列出指定项目桶下的所有 Studio 交付物（支持按 `deck`/`canvas`/`doc` 类型过滤，按更新时间倒序）
function listStudioArtifacts({ projectPath = "", projectName = "", kind = "", baseHome = HOME } = {}) {
  const { studioDir } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  if (!fs.existsSync(studioDir)) return [];
  const items = [];
  try {
    for (const f of fs.readdirSync(studioDir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const obj = JSON.parse(fs.readFileSync(path.join(studioDir, f), "utf8"));
        if (!obj || !obj.id) continue;
        if (kind && obj.kind !== kind) continue;
        items.push(obj);
      } catch {}
    }
  } catch {}
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return items;
}

// 按 ID 读取单个 Studio 交付物详情（未传项目路径时支持跨全部项目桶自动检索）
function getStudioArtifact({ projectPath = "", projectName = "", artifactId = "", baseHome = HOME } = {}) {
  const cleanId = String(artifactId || "").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!cleanId) return null;
  const { studioDir } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const direct = path.join(studioDir, `${cleanId}.json`);
  if (fs.existsSync(direct)) {
    try {
      return JSON.parse(fs.readFileSync(direct, "utf8"));
    } catch {}
  }
  // 支持不传 projectPath 时跨所有项目桶按 artifactId 检索
  // Fallback lookup across all project memory buckets when `projectPath` was omitted
  const rootMem = path.join(baseHome || HOME, ".multi-harness-hub", "project-memory");
  if (fs.existsSync(rootMem)) {
    try {
      for (const bucket of fs.readdirSync(rootMem)) {
        const cand = path.join(rootMem, bucket, "studio", `${cleanId}.json`);
        if (fs.existsSync(cand)) {
          return JSON.parse(fs.readFileSync(cand, "utf8"));
        }
      }
    } catch {}
  }
  return null;
}

// 删除指定 Studio 交付物的 JSON 元数据及导出的 HTML/Markdown 文件
function deleteStudioArtifact({ projectPath = "", projectName = "", artifactId = "", baseHome = HOME } = {}) {
  const existing = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!existing) return { ok: false, error: `Artifact not found: ${artifactId}` };
  const { studioDir } = resolveProjectBucketDir(existing.projectPath || projectPath, projectName, baseHome);
  for (const ext of ["json", "html", "md"]) {
    const fp = path.join(studioDir, `${existing.id}.${ext}`);
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {}
  }
  return { ok: true, deletedId: existing.id };
}

/* ---- 2A-1: Slides / PPT Deck Studio 操作集 ---- */

// 将单页幻灯片输入规范化为统一的布局、标题、要点、指标卡、代码块与备注结构
function _normalizeSlide(s, index = 0) {
  return {
    id: String(s?.id || `slide-${index + 1}-${Math.random().toString(36).slice(2, 5)}`),
    layout: String(s?.layout || (s?.code ? "split-code" : "bullets")),
    kicker: String(s?.kicker || ""),
    title: String(s?.title || `Slide ${index + 1}`),
    subtitle: String(s?.subtitle || ""),
    bullets: Array.isArray(s?.bullets) ? s.bullets.map((b) => String(b)) : [],
    metrics: Array.isArray(s?.metrics)
      ? s.metrics.map((m) => ({ label: String(m?.label || ""), value: String(m?.value || "") }))
      : [],
    body: String(s?.body || ""),
    code: String(s?.code || ""),
    notes: String(s?.notes || ""),
  };
}

// 创建一套新的 HTML 演示文稿（Slides Deck）并立即导出可直接在浏览器预览的 `.html`
function createDeck({
  projectPath = "",
  projectName = "",
  artifactId = "",
  title = "Architecture & Research Deck",
  subtitle = "",
  theme = "midnight-glass",
  slides = [],
  outputPath = "",
  authorHarness = "human",
  baseHome = HOME,
} = {}) {
  const normalizedSlides =
    Array.isArray(slides) && slides.length > 0
      ? slides.map((s, idx) => _normalizeSlide(s, idx))
      : [
          _normalizeSlide(
            {
              kicker: "OVERVIEW",
              title,
              subtitle: subtitle || "Human + Multi-Agent Collaborative Presentation",
              bullets: [
                "Problem statement & core technical thesis",
                "Architecture design & multi-agent implementation",
                "Empirical results & next milestones",
              ],
            },
            0
          ),
        ];

  return _saveStudioArtifact(
    projectPath,
    projectName,
    {
      id: artifactId || _makeId("deck"),
      kind: "deck",
      title,
      subtitle,
      theme: DECK_THEMES[theme] ? theme : "midnight-glass",
      authorHarness,
      slides: normalizedSlides,
      outputPath,
    },
    baseHome
  );
}

// 按 slideId 或序号局部更新演示文稿中的某一页幻灯片（也可顺带修改标题或主题配色）
function updateDeckSlide({
  projectPath = "",
  projectName = "",
  artifactId,
  slideId = "",
  slideIndex = -1,
  patch = {},
  theme = "",
  title = "",
  baseHome = HOME,
} = {}) {
  const deck = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!deck || deck.kind !== "deck") return { ok: false, error: `Deck not found: ${artifactId}` };

  const slides = Array.isArray(deck.slides) ? [...deck.slides] : [];
  const reqIdx = _optIndex(slideIndex);
  let idx = slideId ? slides.findIndex((s) => s.id === slideId) : reqIdx;
  if (idx < 0 || idx >= slides.length) {
    if (reqIdx === slides.length) {
      slides.push(_normalizeSlide(patch, slides.length));
      idx = slides.length - 1;
    } else if (Object.keys(patch || {}).length > 0) {
      return { ok: false, error: `Slide target not found (slideId=${slideId}, slideIndex=${slideIndex})` };
    }
  } else {
    slides[idx] = _normalizeSlide({ ...slides[idx], ...patch, id: slides[idx].id }, idx);
  }

  const next = _saveStudioArtifact(
    deck.projectPath || projectPath,
    projectName,
    {
      ...deck,
      title: title || deck.title,
      theme: theme && DECK_THEMES[theme] ? theme : deck.theme,
      slides,
    },
    baseHome
  );
  return { ok: true, deck: next, updatedIndex: idx };
}

// 向现有演示文稿指定位置（或末尾）插入一页新幻灯片
function addDeckSlide({
  projectPath = "",
  projectName = "",
  artifactId,
  slide = {},
  position = -1,
  baseHome = HOME,
} = {}) {
  const deck = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!deck || deck.kind !== "deck") return { ok: false, error: `Deck not found: ${artifactId}` };
  const slides = Array.isArray(deck.slides) ? [...deck.slides] : [];
  const norm = _normalizeSlide(slide, slides.length);
  const pos = _optIndex(position);
  if (pos >= 0 && pos <= slides.length) {
    slides.splice(pos, 0, norm);
  } else {
    slides.push(norm);
  }
  const next = _saveStudioArtifact(deck.projectPath || projectPath, projectName, { ...deck, slides }, baseHome);
  return { ok: true, deck: next, slide: norm };
}

// 按给定的幻灯片 ID 顺序重新排列演示文稿页序
function reorderDeckSlides({
  projectPath = "",
  projectName = "",
  artifactId,
  orderedSlideIds = [],
  baseHome = HOME,
} = {}) {
  const deck = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!deck || deck.kind !== "deck") return { ok: false, error: `Deck not found: ${artifactId}` };
  const byId = new Map((deck.slides || []).map((s) => [s.id, s]));
  const reordered = [];
  for (const id of orderedSlideIds) {
    if (byId.has(id)) {
      reordered.push(byId.get(id));
      byId.delete(id);
    }
  }
  for (const rem of byId.values()) reordered.push(rem);
  const next = _saveStudioArtifact(
    deck.projectPath || projectPath,
    projectName,
    { ...deck, slides: reordered },
    baseHome
  );
  return { ok: true, deck: next };
}

// 从演示文稿中删除指定 ID 或下标的一页幻灯片
function deleteDeckSlide({
  projectPath = "",
  projectName = "",
  artifactId,
  slideId = "",
  slideIndex = -1,
  baseHome = HOME,
} = {}) {
  const deck = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!deck || deck.kind !== "deck") return { ok: false, error: `Deck not found: ${artifactId}` };
  const slides = Array.isArray(deck.slides) ? [...deck.slides] : [];
  const idx = slideId ? slides.findIndex((s) => s.id === slideId) : _optIndex(slideIndex);
  if (idx < 0 || idx >= slides.length) return { ok: false, error: "Slide not found" };
  slides.splice(idx, 1);
  const next = _saveStudioArtifact(deck.projectPath || projectPath, projectName, { ...deck, slides }, baseHome);
  return { ok: true, deck: next };
}

// 将演示文稿导出为独立的单文件 `.html` 到指定工作区路径
function exportDeckStandaloneHtml({
  projectPath = "",
  projectName = "",
  artifactId,
  outputPath = "",
  baseHome = HOME,
} = {}) {
  const deck = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!deck || deck.kind !== "deck") return { ok: false, error: `Deck not found: ${artifactId}` };
  const html = renderDeckStandaloneHtml(deck);
  let dest = deck.exportPath;
  if (outputPath) {
    try {
      dest = _sanitizeStudioOutputPath(outputPath, deck.projectPath || projectPath || process.cwd(), "html");
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, html, "utf8");
  return { ok: true, outputPath: dest, slideCount: (deck.slides || []).length };
}

/* ---- 2A-2: Visual Canvas & UI/UX Prototype Studio 操作集 ---- */

// 规范化架构画布上的单个组件节点坐标、尺寸与配色字段
function _normalizeCanvasNode(n, idx = 0) {
  return {
    id: String(n?.id || `node-${idx + 1}-${Math.random().toString(36).slice(2, 5)}`),
    type: String(n?.type || "component"),
    title: String(n?.title || `Node ${idx + 1}`),
    body: String(n?.body || ""),
    x: _numOr(n?.x, 48 + (idx % 3) * 260),
    y: _numOr(n?.y, 48 + Math.floor(idx / 3) * 160),
    w: _numOr(n?.w, 230),
    h: _numOr(n?.h, 116),
    color: String(n?.color || "#38bdf8"),
  };
}

// 创建可视化架构画布与可选 UI 交互原型，并导出为单文件 `.html`
function createCanvas({
  projectPath = "",
  projectName = "",
  artifactId = "",
  title = "System Canvas & UI Prototype",
  nodes = [],
  edges = [],
  prototypeHtml = "",
  prototypeCss = "",
  viewport = "desktop",
  outputPath = "",
  authorHarness = "human",
  baseHome = HOME,
} = {}) {
  const normNodes = (Array.isArray(nodes) ? nodes : []).map((n, i) => _normalizeCanvasNode(n, i));
  const normEdges = (Array.isArray(edges) ? edges : [])
    .filter((e) => e?.from && e?.to)
    .map((e) => ({
      id: String(e.id || `${e.from}->${e.to}`),
      from: String(e.from),
      to: String(e.to),
      label: String(e.label || ""),
    }));

  return _saveStudioArtifact(
    projectPath,
    projectName,
    {
      id: artifactId || _makeId("canvas"),
      kind: "canvas",
      title,
      authorHarness,
      nodes: normNodes,
      edges: normEdges,
      prototypeHtml: String(prototypeHtml || ""),
      prototypeCss: String(prototypeCss || ""),
      viewport: String(viewport || "desktop"),
      outputPath,
    },
    baseHome
  );
}

// 新增或原地更新架构画布中的组件节点与连接边
function upsertCanvasNode({
  projectPath = "",
  projectName = "",
  artifactId,
  node = {},
  edge = null,
  baseHome = HOME,
} = {}) {
  const canvas = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!canvas || canvas.kind !== "canvas") return { ok: false, error: `Canvas not found: ${artifactId}` };
  const nodes = Array.isArray(canvas.nodes) ? [...canvas.nodes] : [];
  const edges = Array.isArray(canvas.edges) ? [...canvas.edges] : [];

  let savedNode = null;
  if (node && (node.id || node.title)) {
    const idx = node.id ? nodes.findIndex((n) => n.id === node.id) : -1;
    if (idx >= 0) {
      savedNode = _normalizeCanvasNode({ ...nodes[idx], ...node, id: nodes[idx].id }, idx);
      nodes[idx] = savedNode;
    } else {
      savedNode = _normalizeCanvasNode(node, nodes.length);
      nodes.push(savedNode);
    }
  }

  if (edge && edge.from && edge.to) {
    const eid = String(edge.id || `${edge.from}->${edge.to}`);
    const eIdx = edges.findIndex((e) => e.id === eid);
    const normEdge = { id: eid, from: String(edge.from), to: String(edge.to), label: String(edge.label || "") };
    if (eIdx >= 0) edges[eIdx] = normEdge;
    else edges.push(normEdge);
  }

  const next = _saveStudioArtifact(
    canvas.projectPath || projectPath,
    projectName,
    { ...canvas, nodes, edges },
    baseHome
  );
  return { ok: true, canvas: next, node: savedNode };
}

// 删除架构画布中的指定节点及其关联的所有连线
function deleteCanvasNode({
  projectPath = "",
  projectName = "",
  artifactId,
  nodeId,
  baseHome = HOME,
} = {}) {
  const canvas = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!canvas || canvas.kind !== "canvas") return { ok: false, error: `Canvas not found: ${artifactId}` };
  const nodes = (canvas.nodes || []).filter((n) => n.id !== nodeId);
  const edges = (canvas.edges || []).filter((e) => e.from !== nodeId && e.to !== nodeId);
  const next = _saveStudioArtifact(
    canvas.projectPath || projectPath,
    projectName,
    { ...canvas, nodes, edges },
    baseHome
  );
  return { ok: true, canvas: next };
}

// 更新画布右侧内嵌的实时 UI/UX 交互原型 HTML 与 CSS 代码并重新渲染落盘
function renderCanvasPrototype({
  projectPath = "",
  projectName = "",
  artifactId,
  title = "",
  prototypeHtml = "",
  prototypeCss = "",
  viewport = "",
  outputPath = "",
  baseHome = HOME,
} = {}) {
  const canvas = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!canvas || canvas.kind !== "canvas") return { ok: false, error: `Canvas not found: ${artifactId}` };
  const next = _saveStudioArtifact(
    canvas.projectPath || projectPath,
    projectName,
    {
      ...canvas,
      title: title || canvas.title,
      prototypeHtml: prototypeHtml !== undefined ? String(prototypeHtml) : canvas.prototypeHtml,
      prototypeCss: prototypeCss !== undefined ? String(prototypeCss) : canvas.prototypeCss,
      viewport: viewport || canvas.viewport || "desktop",
      outputPath: outputPath || canvas.workspaceOutputPath || "",
    },
    baseHome
  );
  return { ok: true, canvas: next };
}

/* ---- 2A-3: Rich Document / PRD Spec Studio 操作集 ---- */

// 规范化富文档/PRD 中的单个章节（ID、标题、状态、负责人与正文）
function _normalizeDocSection(sec, idx = 0) {
  return {
    id: String(sec?.id || `sec-${idx + 1}-${Math.random().toString(36).slice(2, 5)}`),
    heading: String(sec?.heading || `Section ${idx + 1}`),
    status: String(sec?.status || "draft"),
    owner: String(sec?.owner || ""),
    content: String(sec?.content || ""),
  };
}

// 创建结构化技术方案或 PRD 规格文档，并编译导出为 `.md` 文件
function createRichDoc({
  projectPath = "",
  projectName = "",
  artifactId = "",
  title = "Product & Technical Specification",
  summary = "",
  sections = [],
  markdown = "",
  outputPath = "",
  authorHarness = "human",
  baseHome = HOME,
} = {}) {
  const normSections =
    Array.isArray(sections) && sections.length > 0
      ? sections.map((s, i) => _normalizeDocSection(s, i))
      : markdown
        ? [_normalizeDocSection({ id: "sec-main", heading: "Overview", content: markdown }, 0)]
        : [
            _normalizeDocSection(
              {
                id: "sec-goals",
                heading: "1. Goals & Problem Statement",
                status: "draft",
                content: "Define core user problem, constraints, and measurable outcomes.",
              },
              0
            ),
            _normalizeDocSection(
              {
                id: "sec-arch",
                heading: "2. Architecture & Agent Execution Plan",
                status: "draft",
                content: "Detail component boundaries, data contracts, and verification tests.",
              },
              1
            ),
          ];

  return _saveStudioArtifact(
    projectPath,
    projectName,
    {
      id: artifactId || _makeId("doc"),
      kind: "doc",
      title,
      summary: String(summary || ""),
      authorHarness,
      sections: normSections,
      outputPath,
    },
    baseHome
  );
}

// 按章节 ID 或章节标题局部更新规格文档内容（未命中时自动追加为新章节）
function patchDocSection({
  projectPath = "",
  projectName = "",
  artifactId,
  sectionId = "",
  heading = "",
  content,
  status = "",
  owner = "",
  title = "",
  summary,
  outputPath = "",
  baseHome = HOME,
} = {}) {
  const doc = getStudioArtifact({ projectPath, projectName, artifactId, baseHome });
  if (!doc || doc.kind !== "doc") return { ok: false, error: `Document not found: ${artifactId}` };
  const sections = Array.isArray(doc.sections) ? [...doc.sections] : [];
  let idx = sectionId
    ? sections.findIndex((s) => s.id === sectionId)
    : heading
      ? sections.findIndex((s) => s.heading.toLowerCase() === heading.toLowerCase())
      : -1;

  if (idx >= 0) {
    sections[idx] = _normalizeDocSection(
      {
        ...sections[idx],
        heading: heading || sections[idx].heading,
        content: content !== undefined ? content : sections[idx].content,
        status: status || sections[idx].status,
        owner: owner || sections[idx].owner,
        id: sections[idx].id,
      },
      idx
    );
  } else if (heading || content) {
    sections.push(
      _normalizeDocSection({ id: sectionId || undefined, heading, content, status, owner }, sections.length)
    );
    idx = sections.length - 1;
  }

  const next = _saveStudioArtifact(
    doc.projectPath || projectPath,
    projectName,
    {
      ...doc,
      title: title || doc.title,
      summary: summary !== undefined ? String(summary) : doc.summary,
      sections,
      outputPath: outputPath || doc.workspaceOutputPath || "",
    },
    baseHome
  );
  return { ok: true, doc: next, sectionIndex: idx };
}

// 向规格文档末尾追加一个新章节并重新编译 Markdown
function appendDocSection({
  projectPath = "",
  projectName = "",
  artifactId,
  heading,
  content = "",
  status = "draft",
  owner = "",
  outputPath = "",
  baseHome = HOME,
} = {}) {
  return patchDocSection({
    projectPath,
    projectName,
    artifactId,
    sectionId: _makeId("sec"),
    heading: heading || "New Section",
    content,
    status,
    owner,
    outputPath,
    baseHome,
  });
}

/* ==========================================================================
 * 三、项目目标 -> 子任务（Task DAG）多模型分工看板
 * ========================================================================== */

// 从磁盘读取指定项目的多模型目标与子任务（Task DAG）状态文件
function _readTaskState(projectPath = "", projectName = "", baseHome = HOME) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  if (!fs.existsSync(tasksFile)) return { goal: "", updatedAt: 0, tasks: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(tasksFile, "utf8"));
    return {
      goal: String(parsed?.goal || ""),
      updatedAt: Number(parsed?.updatedAt) || 0,
      tasks: Array.isArray(parsed?.tasks) ? parsed.tasks : [],
    };
  } catch {
    return { goal: "", updatedAt: 0, tasks: [] };
  }
}

// 将项目的总目标与子任务 DAG 列表持久化写回 `tasks.json`
function _writeTaskState(projectPath, projectName, state, baseHome = HOME) {
  const { dir, tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  fs.mkdirSync(dir, { recursive: true });
  const next = {
    goal: String(state.goal || ""),
    updatedAt: Date.now(),
    tasks: Array.isArray(state.tasks) ? state.tasks : [],
  };
  fs.writeFileSync(tasksFile, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

// 获取项目完整的目标与多模型任务看板对象（含 goal、updatedAt 与 tasks）
function getProjectTaskBoard({ projectPath = "", projectName = "", baseHome = HOME } = {}) {
  return _readTaskState(projectPath, projectName, baseHome);
}

// 获取项目当前的子任务列表数组
function listProjectTasks({ projectPath = "", projectName = "", baseHome = HOME } = {}) {
  return _readTaskState(projectPath, projectName, baseHome).tasks;
}

// 规范化单个 DAG 子任务的标题、指派模型、状态枚举、前置依赖与产出摘要
function _normalizeTask(t, idx = 0) {
  const validStatuses = new Set(["proposed", "approved", "in_progress", "review_gate", "done"]);
  const st = String(t?.status || "proposed").toLowerCase();
  return {
    id: String(t?.id || `task-${idx + 1}-${Math.random().toString(36).slice(2, 5)}`),
    title: cleanTitle(t?.title || `Subtask ${idx + 1}`, `Subtask ${idx + 1}`, 120),
    description: String(t?.description || ""),
    assignee: String(t?.assignee || "codex"),
    status: validStatuses.has(st) ? st : "proposed",
    dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map((d) => String(d)) : [],
    checkpointRequired: Boolean(t?.checkpointRequired),
    artifactId: String(t?.artifactId || ""),
    resultSummary: String(t?.resultSummary || ""),
    updatedAt: Date.now(),
  };
}

// 批量写入或替换项目的总目标与拆解出的多模型分工子任务 DAG
function proposeGoalTaskDag({
  projectPath = "",
  projectName = "",
  goal = "",
  tasks = [],
  replaceExisting = false,
  baseHome = HOME,
} = {}) {
  const prev = _readTaskState(projectPath, projectName, baseHome);
  const incoming = (Array.isArray(tasks) ? tasks : []).map((t, i) => _normalizeTask(t, i));
  const merged = replaceExisting ? incoming : [...prev.tasks, ...incoming];
  return _writeTaskState(
    projectPath,
    projectName,
    {
      goal: goal || prev.goal,
      tasks: merged,
    },
    baseHome
  );
}

// 新增单条项目子任务或按 task.id 更新已有子任务详情
function upsertProjectTask({
  projectPath = "",
  projectName = "",
  task = {},
  goal = "",
  baseHome = HOME,
} = {}) {
  const prev = _readTaskState(projectPath, projectName, baseHome);
  const list = [...prev.tasks];
  const idx = task.id ? list.findIndex((x) => x.id === task.id) : -1;
  let saved;
  if (idx >= 0) {
    saved = _normalizeTask({ ...list[idx], ...task, id: list[idx].id }, idx);
    list[idx] = saved;
  } else {
    saved = _normalizeTask(task, list.length);
    list.push(saved);
  }
  const board = _writeTaskState(
    projectPath,
    projectName,
    { goal: goal || prev.goal, tasks: list },
    baseHome
  );
  return { ok: true, task: saved, board };
}

// 更新指定子任务的执行状态（如 `in_progress` / `done`）、指派模型或阶段结论摘要
function updateProjectTaskStatus({
  projectPath = "",
  projectName = "",
  taskId,
  status = "",
  assignee = "",
  resultSummary,
  artifactId,
  baseHome = HOME,
} = {}) {
  const prev = _readTaskState(projectPath, projectName, baseHome);
  const list = [...prev.tasks];
  const idx = list.findIndex((t) => t.id === taskId);
  if (idx < 0) return { ok: false, error: `Task not found: ${taskId}` };
  list[idx] = _normalizeTask(
    {
      ...list[idx],
      status: status || list[idx].status,
      assignee: assignee || list[idx].assignee,
      resultSummary: resultSummary !== undefined ? resultSummary : list[idx].resultSummary,
      artifactId: artifactId !== undefined ? artifactId : list[idx].artifactId,
    },
    idx
  );
  const board = _writeTaskState(projectPath, projectName, { goal: prev.goal, tasks: list }, baseHome);
  return { ok: true, task: list[idx], board };
}

// 从项目任务看板中删除指定 taskId 的子任务
function deleteProjectTask({ projectPath = "", projectName = "", taskId, baseHome = HOME } = {}) {
  const prev = _readTaskState(projectPath, projectName, baseHome);
  const nextTasks = prev.tasks.filter((t) => t.id !== taskId);
  const board = _writeTaskState(projectPath, projectName, { goal: prev.goal, tasks: nextTasks }, baseHome);
  return { ok: true, board };
}

module.exports = {
  resolveCanonicalProjectRoot,
  resolveProjectBucketDir,
  resolveHubMentionUri,
  listStudioArtifacts,
  getStudioArtifact,
  deleteStudioArtifact,
  renderCanvasStandaloneHtml,
  createDeck,
  updateDeckSlide,
  addDeckSlide,
  reorderDeckSlides,
  deleteDeckSlide,
  exportDeckStandaloneHtml,
  createCanvas,
  upsertCanvasNode,
  deleteCanvasNode,
  renderCanvasPrototype,
  createRichDoc,
  patchDocSection,
  appendDocSection,
  getProjectTaskBoard,
  proposeGoalTaskDag,
  upsertProjectTask,
  updateProjectTaskStatus,
  deleteProjectTask,
};
