/**
 * 跨模型共享交付物（PPT 幻灯片 / 架构画布与 UI 原型 / 结构化文档）、多模型任务看板（Task DAG）与 `@` 引用句柄解析器
 *
 * 核心作用：
 * 1. 所有幻灯片（Deck）、画布/UI 原型（Canvas）、规格文档（Doc）统一以 JSON + 独立 HTML/Markdown 双格式保存在
 *    Hub 私有记忆目录，项目目录只放可直接打开的交付文件。
 * 2. Antigravity、Codex、Claude 都可以通过 MCP 工具增删改每一页幻灯片、画布节点或文档章节，并通过 `mention://hub-ref/...`
 *    轻量句柄跨模型共享上下文。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { HOME, normalizePath, isTooBroadDir, isStandaloneScratchDir } = require("./workspacePaths");
const { cleanTitle } = require("./sessionRecords");
const { escapeHtml } = require("./htmlEscaping");
const { atomicWriteTextSync, withFileLockSync, matchesRegularFile, readJsonStore } = require("./fileStore");
const { readFileHeadTailUtf8, withRegularFile } = require("./fileChangeCache");
const {
  resolveCanonicalProjectRoot,
  resolveProjectBucketDir,
  collectGitDiff,
} = require("./gitWorkspace");
const { allocateUniqueDestPath, applyPathRemaps, extractEntrySummary } = require("./fileTreeSync");
const { matchesProjectDirectory, readProjectTopology } = require("./projectFolderStore");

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

  let kind;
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
    const { tasks } = getProjectTaskBoard({ projectPath: resolvedProject, projectName, baseHome });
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
        ? s.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")
        : "";
      const codeBlock = s.code
        ? `<pre class="slide-code"><code>${escapeHtml(s.code)}</code></pre>`
        : "";
      const metricsHtml =
        Array.isArray(s.metrics) && s.metrics.length > 0
          ? `<div class="slide-metrics">${s.metrics
              .map(
                (m) =>
                  `<div class="metric-card"><div class="metric-val">${escapeHtml(
                    m.value
                  )}</div><div class="metric-lbl">${escapeHtml(m.label)}</div></div>`
              )
              .join("")}</div>`
          : "";
      const notesHtml = s.notes
        ? `<aside class="slide-notes"><strong>Speaker Notes:</strong> ${escapeHtml(s.notes)}</aside>`
        : "";
      return `<section class="slide${idx === 0 ? " active" : ""}" data-index="${idx}">
  <div class="slide-kicker">${escapeHtml(s.kicker || `${deck.title} · ${idx + 1}/${slides.length}`)}</div>
  <h1>${escapeHtml(s.title || `Slide ${idx + 1}`)}</h1>
  ${s.subtitle ? `<p class="slide-sub">${escapeHtml(s.subtitle)}</p>` : ""}
  ${metricsHtml}
  <div class="slide-grid${s.code ? " two-col" : ""}">
    ${bullets ? `<ul class="slide-bullets">${bullets}</ul>` : ""}
    ${codeBlock}
  </div>
  ${s.body ? `<div class="slide-body">${escapeHtml(s.body)}</div>` : ""}
  ${notesHtml}
  <footer class="slide-foot"><span>${escapeHtml(deck.title)}</span><span>${idx + 1} / ${slides.length}</span></footer>
</section>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(deck.title || "Presentation Deck")}</title>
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
    <div><strong>${escapeHtml(deck.title)}</strong> <span style="color:var(--muted);font-size:12px;">(${slides.length} slides · ←/→ keys)</span></div>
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
    // 切换到下一页幻灯片
    const next = () => show(cur + 1);
    // 切换到上一页幻灯片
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
          ? `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 6}" fill="#94a3b8" font-size="11" text-anchor="middle">${escapeHtml(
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
      }px;border-color:${escapeHtml(n.color || "#38bdf8")};">
  <div class="node-kind">${escapeHtml(n.type || "component")}</div>
  <div class="node-title">${escapeHtml(n.title || n.id)}</div>
  ${n.body ? `<div class="node-body">${escapeHtml(n.body)}</div>` : ""}
</div>`
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(canvas.title || "Visual Canvas & Prototype")}</title>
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
  <header><strong>${escapeHtml(canvas.title)}</strong><span style="color:#94a3b8;font-size:12px;">${nodes.length} nodes · ${edges.length} connections</span></header>
  <div class="split">
    <div class="board"><svg>${svgLines}</svg>${cardsHtml}</div>
    ${
      canvas.prototypeHtml
        ? `<div class="proto-pane"><div class="proto-head">Live UI/UX Prototype (${escapeHtml(
            canvas.viewport || "desktop"
          )})</div><iframe class="proto-frame" sandbox="allow-scripts" srcdoc="${escapeHtml(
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

// 旧项目可能登记在模型私有目录中。这些目录继续保留内部制品，不能自动向其中另写交付文件。
const protectedOutput = /\/(?:\.ssh|\.gnupg|\.aws|\.claude|\.codex|\.gemini\/config)(?:\/|$)/i;

// 仅为明确选中的已登记目录命名新交付文件。相同标题另取文件名，最终创建仍以原子占位为准。
function projectOutputPath(root, title, ext, baseHome = HOME) {
  if (!root || !path.isAbsolute(root) || isTooBroadDir(root, baseHome) ||
      isStandaloneScratchDir(root, baseHome, { explicitProject: true })) return "";
  const key = process.platform === "darwin" || process.platform === "win32" ? root.toLowerCase() : root;
  const { customProjects, hiddenProjects } = readProjectTopology(baseHome, { forUpdate: true });
  const owner = customProjects[key];
  if (!owner?.diskIdentity || hiddenProjects.includes(key) || hiddenProjects.includes("proj:path:" + key)) return "";
  if (!matchesProjectDirectory(owner, root)) throw new Error("Studio project directory changed or is offline");
  const actual = fs.realpathSync(root).replace(/\\/g, "/");
  if (protectedOutput.test(actual) || protectedOutput.test(root.replace(/\\/g, "/")) ||
      /\/(?:\.git|\.multi-harness-hub|\.vscode|node_modules)(?:\/|$)/i.test(actual)) return "";
  // 一律只生成一个普通文件名，避免标题变成相对路径、设备名或代理的规则文件。
  const clean = String(title || "").replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
  const name = [...clean].slice(0, 48).join("").replace(/^\.+|\.(?:html?|md|markdown)$/gi, "").trim();
  const reserved = /^(?:con|prn|aux|nul|com\d|lpt\d|agents|claude|gemini)(?:\.|$)/i;
  const stem = !name ? "Untitled" : reserved.test(name) ? "Project " + name : name;
  return allocateUniqueDestPath(root, stem + "." + ext);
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
  if (protectedOutput.test(posix)) {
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

// 工作区文件及另存目标的摘要均不进入交付文件正文。
function studioDigest(content) {
  return createHash("sha256").update(content).digest("hex");
}

// 旧制品尚无摘要，只用上一次内部导出作对照，不能把工作区的现状当成上次写入的内容。
function studioBaseline(previous, destination) {
  if (!previous) return null;
  if (destination === previous.exportPath) {
    if (previous.internalExport) return previous.internalExport;
  } else {
    if (destination !== previous.workspaceOutputPath) return null;
    if (previous.workspaceExport) return previous.workspaceExport;
  }
  const original = fs.readFileSync(previous.exportPath);
  return { sha256: studioDigest(original), bytes: original.length };
}

// Windows 恢复同名硬链接时，创建时间可能跟随文件名。使用卷号和文件编号，内容另用摘要核对。
function outputIdentity(stat) {
  if (process.platform === "win32" && stat.ino !== 0n) return `win:${stat.dev}:${stat.ino}`;
  return `${stat.ino}:${stat.birthtimeNs}`;
}

// 写前和撤销前用同一套身份、大小、内容检查。路径被换掉时放弃操作，不接管替换者的文件。
function readOwnedOutput(destination, version) {
  return withRegularFile(destination, (fd, stat) => {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (stat.size !== version.bytes) return null;
    // 旧候选版的编号和创建时间必须同时匹配，保存成功后才采用新标识。
    if (version.identity && version.identity !== outputIdentity(opened) &&
        version.identity !== `${opened.ino}:${opened.birthtimeNs}`) return null;
    const current = fs.readFileSync(fd);
    if (!matchesRegularFile(destination, opened) || studioDigest(current) !== version.sha256) return null;
    return { text: current.toString("utf8"), stat: opened };
  }, fs.constants.O_NOFOLLOW || 0);
}

// 按制品、工作区输出、内部导出的顺序上锁。提交元数据前保留旧文件的硬链接，失败时恢复原身份。
function withStudioOutput(destination, text, previous, commit) {
  const conflict = () => Object.assign(new Error(
    `Studio output already exists or changed outside this artifact: ${destination}. Compare the file or choose a new outputPath.`
  ), { code: "STUDIO_OUTPUT_CONFLICT" });
  return withFileLockSync(destination, () => {
    const original = previous ? readOwnedOutput(destination, previous) : null;
    if (previous && !original) throw conflict();
    const expectedText = original?.text ?? null;
    const changed = expectedText !== text;
    const backup = previous && changed ? path.join(path.dirname(destination), ".mhh-previous-" + randomUUID()) : "";
    if (backup) fs.linkSync(destination, backup);
    let retainBackup = false;
    try {
      try {
        // 新文件原子占位，旧文件等临时副本写完再复核原文。
        if (backup && !matchesRegularFile(backup, original.stat)) throw conflict();
        if (changed) atomicWriteTextSync(destination, text, { expectedText, expectedFile: original?.stat });
      } catch (error) {
        if (error.code === "EEXIST" || error.code === "ENOENT" || error.message.startsWith("File changed while")) throw conflict();
        throw error;
      }
      const version = { sha256: studioDigest(text), bytes: Buffer.byteLength(text),
        identity: outputIdentity(fs.lstatSync(destination, { bigint: true })) };
      try {
        return commit(version);
      } catch (error) {
        if (changed && readOwnedOutput(destination, version)) {
          try {
            if (backup && !matchesRegularFile(backup, original.stat)) throw conflict();
            if (backup) fs.renameSync(backup, destination);
            else fs.unlinkSync(destination);
          } catch (rollback) {
            retainBackup = Boolean(backup);
            throw new AggregateError([error, rollback], `Studio rollback failed for ${destination}: ${rollback.message}`);
          }
        }
        throw error;
      }
    } finally {
      if (backup && !retainBackup) fs.rmSync(backup, { force: true });
    }
  });
}

// 保存 Studio 制品元数据 JSON，并同步生成对应的 `.html` 或 `.md` 交付文件（含可选工作区输出副本）
function _saveStudioArtifact(projectPath, projectName, artifact, baseHome = HOME, previous) {
  const { studioDir, canonicalRoot } = previous
    ? { studioDir: path.dirname(previous.exportPath), canonicalRoot: projectPath }
    : resolveProjectBucketDir(projectPath, projectName, baseHome);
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
  withFileLockSync(jsonPath, () => {
    if (!previous && fs.existsSync(jsonPath)) {
      throw new Error(`Studio artifact already exists: ${id}. Edit it by artifactId or choose a new ID.`);
    }
    const saveInternal = () => withStudioOutput(exportPath, renderedText, studioBaseline(previous, exportPath), version => {
      record.internalExport = version;
      atomicWriteTextSync(jsonPath, JSON.stringify(record, null, 2) + "\n");
    });
    if (!workspaceOutputPath || workspaceOutputPath === exportPath) return saveInternal();
    return withStudioOutput(workspaceOutputPath, renderedText, studioBaseline(previous, workspaceOutputPath), version => {
      record.workspaceExport = version;
      saveInternal();
    });
  });
  return record;
}

// 文件夹迁移会把整个 Studio 目录一起移动。读取时按当前归属恢复路径，旧记录等正常编辑时再保存。
function readStudioRecord({ file, root }, baseHome = HOME) {
  const item = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!item?.id || path.basename(file, ".json") !== item.id) return null;
  const previous = normalizePath(item.projectPath);
  if (root === undefined && previous) {
    // 只凭 ID 打开的旧记录可能指向已被别的项目复用的目录。候选根必须反查到当前制品所在目录。
    for (const candidate of new Set([applyPathRemaps(previous, baseHome), previous])) {
      const bucket = resolveProjectBucketDir(candidate, "", baseHome);
      if (bucket.studioDir === path.dirname(file)) {
        root = bucket.canonicalRoot;
        break;
      }
    }
    if (!root) return null;
  }
  const projectPath = root || "";
  if (item.workspaceOutputPath && previous && projectPath && previous !== projectPath) {
    // 仅跟随项目内部的相对位置，用户指向项目外部的交付副本保持原址。
    const relative = path.relative(previous, item.workspaceOutputPath);
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
      item.workspaceOutputPath = path.join(projectPath, relative);
    }
  }
  item.projectPath = projectPath;
  item.exportPath = file.slice(0, -".json".length) + (item.kind === "doc" ? ".md" : ".html");
  if (previous !== projectPath) {
    item.mentionUri = buildHubMentionUri({ kind: item.kind, id: item.id, projectPath, label: item.title || item.id });
  }
  return item;
}

// 列出指定项目桶下的所有 Studio 交付物（支持按 `deck`/`canvas`/`doc` 类型过滤，按更新时间倒序）
function listStudioArtifacts({ projectPath = "", projectName = "", kind = "", baseHome = HOME } = {}) {
  const { studioDir, canonicalRoot } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  if (!fs.existsSync(studioDir)) return [];
  const items = [];
  try {
    for (const f of fs.readdirSync(studioDir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const obj = readStudioRecord({ file: path.join(studioDir, f), root: canonicalRoot }, baseHome);
        if (!obj || !obj.id) continue;
        if (kind && obj.kind !== kind) continue;
        items.push(obj);
      } catch {}
    }
  } catch {}
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return items;
}

// 仅定位元数据文件；修改操作须在锁内读取其内容，避免使用先前的快照。
function findStudioArtifactFile({ projectPath = "", projectName = "", artifactId = "", baseHome = HOME }) {
  const cleanId = String(artifactId || "").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!cleanId) return null;
  const filename = cleanId + ".json";
  if (projectPath || projectName) {
    const { studioDir, canonicalRoot } = resolveProjectBucketDir(projectPath, projectName, baseHome);
    const file = path.join(studioDir, filename);
    return fs.existsSync(file) ? { file, root: canonicalRoot } : null;
  }
  const root = path.join(baseHome || HOME, ".multi-harness-hub", "project-memory");
  let found = "";
  if (fs.existsSync(root)) {
    for (const bucket of fs.readdirSync(root)) {
      const candidate = path.join(root, bucket, "studio", filename);
      if (!fs.existsSync(candidate)) continue;
      if (found) return null; // 仅凭重复 ID 无法确认所属项目。
      found = candidate;
    }
  }
  return found ? { file: found } : null;
}

// 读取公开制品；没有指定项目的旧式 ID 引用仍可跨桶查找。
function getStudioArtifact(options = {}) {
  try {
    const location = findStudioArtifactFile(options);
    return location ? readStudioRecord(location, options.baseHome) : null;
  } catch {
    return null;
  }
}

// 同一元数据文件串行执行读取、编辑、导出与删除。按 ID 定位到的虚拟项目也写回原桶。
function withStudioArtifact(options, kind, edit) {
  const label = { deck: "Deck", canvas: "Canvas", doc: "Document" }[kind] || "Artifact";
  const missing = { ok: false, error: `${label} not found: ${options.artifactId}` };
  const location = findStudioArtifactFile(options);
  if (!location) return missing;
  const { file } = location;
  return withFileLockSync(file, () => {
    let record;
    try {
      record = readStudioRecord(location, options.baseHome);
    } catch {
      return missing;
    }
    if (!record || (kind && record.kind !== kind)) return missing;
    // 目录离线或原址已被另一目录占用时，不能把旧记录的工作区副本写给新项目。
    if (record.projectPath && record.workspaceOutputPath) {
      const key = process.platform === "darwin" || process.platform === "win32"
        ? record.projectPath.toLowerCase() : record.projectPath;
      const owner = readProjectTopology(options.baseHome, { forUpdate: true }).customProjects[key];
      if (owner?.diskIdentity && !matchesProjectDirectory(owner, record.projectPath)) {
        return { ok: false, error: "Studio project directory changed or is offline" };
      }
    }
    const save = (updated) => _saveStudioArtifact(record.projectPath,
      options.projectName, updated, options.baseHome, record);
    try {
      return edit(record, save, file);
    } catch (error) {
      return { ok: false, code: error.code, error: error.message };
    }
  });
}

// 删除同一项目桶内的制品和原生导出；用户指定的工作区输出副本保留。
function deleteStudioArtifact(options = {}) {
  return withStudioArtifact(options, null, (record, _save, file) => {
    const base = file.slice(0, -".json".length);
    for (const ext of [".html", ".md", ".json"]) {
      try {
        fs.unlinkSync(base + ext);
      } catch (error) {
        if (error.code !== "ENOENT") return { ok: false, error: error.message };
      }
    }
    return { ok: true, deletedId: record.id };
  });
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
  outputPath = "",
  baseHome = HOME,
} = {}) {
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "deck", (deck, save) => {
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

    const next = save({
      ...deck,
      outputPath: outputPath || deck.workspaceOutputPath,
      title: title || deck.title,
      theme: theme && DECK_THEMES[theme] ? theme : deck.theme,
      slides,
    });
    return { ok: true, deck: next, updatedIndex: idx };
  });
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
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "deck", (deck, save) => {
    const slides = Array.isArray(deck.slides) ? [...deck.slides] : [];
    const norm = _normalizeSlide(slide, slides.length);
    const pos = _optIndex(position);
    if (pos >= 0 && pos <= slides.length) {
      slides.splice(pos, 0, norm);
    } else {
      slides.push(norm);
    }
    const next = save({ ...deck, slides });
    return { ok: true, deck: next, slide: norm };
  });
}

// 按给定的幻灯片 ID 顺序重新排列演示文稿页序
function reorderDeckSlides({
  projectPath = "",
  projectName = "",
  artifactId,
  orderedSlideIds = [],
  baseHome = HOME,
} = {}) {
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "deck", (deck, save) => {
    const byId = new Map((deck.slides || []).map((s) => [s.id, s]));
    const reordered = [];
    for (const id of orderedSlideIds) {
      if (byId.has(id)) {
        reordered.push(byId.get(id));
        byId.delete(id);
      }
    }
    for (const rem of byId.values()) reordered.push(rem);
    const next = save({ ...deck, slides: reordered });
    return { ok: true, deck: next };
  });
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
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "deck", (deck, save) => {
    const slides = Array.isArray(deck.slides) ? [...deck.slides] : [];
    const idx = slideId ? slides.findIndex((s) => s.id === slideId) : _optIndex(slideIndex);
    if (idx < 0 || idx >= slides.length) return { ok: false, error: "Slide not found" };
    slides.splice(idx, 1);
    const next = save({ ...deck, slides });
    return { ok: true, deck: next };
  });
}

// 将演示文稿导出为独立的单文件 `.html` 到指定工作区路径
function exportDeckStandaloneHtml({
  projectPath = "",
  projectName = "",
  artifactId,
  outputPath = "",
  baseHome = HOME,
} = {}) {
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "deck", (deck, _save, file) => {
    const html = renderDeckStandaloneHtml(deck);
    let dest = deck.exportPath;
    if (outputPath) {
      try {
        dest = _sanitizeStudioOutputPath(outputPath, deck.projectPath || projectPath || process.cwd(), "html");
      } catch (err) {
        return { ok: false, error: err?.message || String(err) };
      }
    }
    // 独立导出不改变自动同步的工作区路径，按目标分别核验上一次由该演示文稿导出的内容。
    const key = studioDigest(dest);
    const baseline = studioBaseline(deck, dest) || deck.standaloneExports?.[key];
    withStudioOutput(dest, html, baseline, version => {
      if (dest === deck.exportPath) deck.internalExport = version;
      else if (dest === deck.workspaceOutputPath) deck.workspaceExport = version;
      else deck.standaloneExports = { ...deck.standaloneExports, [key]: version };
      atomicWriteTextSync(file, JSON.stringify(deck, null, 2) + "\n");
    });
    return { ok: true, outputPath: dest, slideCount: (deck.slides || []).length };
  });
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
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "canvas", (canvas, save) => {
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

    const next = save({ ...canvas, nodes, edges });
    return { ok: true, canvas: next, node: savedNode };
  });
}

// 删除架构画布中的指定节点及其关联的所有连线
function deleteCanvasNode({
  projectPath = "",
  projectName = "",
  artifactId,
  nodeId,
  baseHome = HOME,
} = {}) {
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "canvas", (canvas, save) => {
    const nodes = (canvas.nodes || []).filter((n) => n.id !== nodeId);
    const edges = (canvas.edges || []).filter((e) => e.from !== nodeId && e.to !== nodeId);
    const next = save({ ...canvas, nodes, edges });
    return { ok: true, canvas: next };
  });
}

// 更新画布右侧内嵌的实时 UI/UX 交互原型 HTML 与 CSS 代码并重新渲染落盘
function renderCanvasPrototype({
  projectPath = "",
  projectName = "",
  artifactId,
  title = "",
  prototypeHtml,
  prototypeCss,
  viewport = "",
  outputPath = "",
  baseHome = HOME,
} = {}) {
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "canvas", (canvas, save) => {
    const next = save({
      ...canvas,
      title: title || canvas.title,
      prototypeHtml: prototypeHtml !== undefined ? String(prototypeHtml) : canvas.prototypeHtml,
      prototypeCss: prototypeCss !== undefined ? String(prototypeCss) : canvas.prototypeCss,
      viewport: viewport || canvas.viewport || "desktop",
      outputPath: outputPath || canvas.workspaceOutputPath || "",
    });
    return { ok: true, canvas: next };
  });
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
  return withStudioArtifact({ projectPath, projectName, artifactId, baseHome }, "doc", (doc, save) => {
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

    const next = save({
      ...doc,
      title: title || doc.title,
      summary: summary !== undefined ? String(summary) : doc.summary,
      sections,
      outputPath: outputPath || doc.workspaceOutputPath || "",
    });
    return { ok: true, doc: next, sectionIndex: idx };
  });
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
function _readTaskState(projectPath = "", projectName = "", baseHome = HOME, forUpdate = false,
  { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome)) {
  return readJsonStore(tasksFile, { goal: "", updatedAt: 0, tasks: [] }, {
    forUpdate,
    validate: state => state && Array.isArray(state.tasks) && state.tasks.every(task =>
      task && typeof task.id === "string" && (!("dependsOn" in task) || Array.isArray(task.dependsOn))),
  });
}

// 用拓扑排序检验整批节点。先加入所有 ID，因此同一批中允许先引用后声明。
function validateTaskGraph(tasks) {
  const remaining = new Map();
  const followers = new Map();
  for (const task of tasks) {
    if (remaining.has(task.id)) throw new Error(`Duplicate task ID: ${task.id}`);
    remaining.set(task.id, (task.dependsOn || []).length);
    followers.set(task.id, []);
  }
  const ready = [];
  for (const task of tasks) {
    if (!remaining.get(task.id)) ready.push(task.id);
    for (const dependency of task.dependsOn || []) {
      if (!followers.has(dependency)) throw new Error(`Unknown dependency ${dependency} for task ${task.id}`);
      followers.get(dependency).push(task.id);
    }
  }
  for (let i = 0; i < ready.length; i++) {
    for (const id of followers.get(ready[i])) {
      const count = remaining.get(id) - 1;
      remaining.set(id, count);
      if (count === 0) ready.push(id);
    }
  }
  if (ready.length !== tasks.length) throw new Error("Task dependencies contain a cycle");
}

// 将项目的总目标与子任务 DAG 列表跨进程原子持久化写回 `tasks.json`
function _writeTaskState(projectPath, projectName, state, baseHome = HOME) {
  const { dir, tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  fs.mkdirSync(dir, { recursive: true });
  validateTaskGraph(state.tasks);
  const next = {
    goal: String(state.goal || ""),
    updatedAt: Date.now(),
    tasks: Array.isArray(state.tasks) ? state.tasks : [],
  };
  atomicWriteTextSync(tasksFile, JSON.stringify(next, null, 2) + "\n");
  return next;
}

// 目标、任务、指派和投递预留共同确定卡片版本。只在界面快照附加，避免写回磁盘或传入模型。
function taskCardVersion(goal, task) {
  return createHash("sha256").update(JSON.stringify([goal, task])).digest("hex");
}

// 获取项目完整的目标与多模型任务看板对象（含 goal、updatedAt 与 tasks）
function getProjectTaskBoard({ projectPath = "", projectName = "", baseHome = HOME, includeCardVersion = false } = {}) {
  const bucket = resolveProjectBucketDir(projectPath, projectName, baseHome);
  const state = _readTaskState(projectPath, projectName, baseHome, false, bucket);
  if (includeCardVersion) {
    state.tasks = state.tasks.map(task => ({ ...task, cardVersion: taskCardVersion(state.goal, task) }));
  }
  return bucket.recoveryDir ? { ...state, recoveryDir: bucket.recoveryDir } : state;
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

// 批量写入或替换项目的总目标与拆解出的多模型分工子任务 DAG（全程持有文件互斥锁，防止并发覆盖）
function proposeGoalTaskDag({
  projectPath = "",
  projectName = "",
  goal = "",
  tasks = [],
  replaceExisting = false,
  baseHome = HOME,
} = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    const incoming = (Array.isArray(tasks) ? tasks : []).map((t, i) => _normalizeTask(t, i));
    if (replaceExisting && prev.tasks.some(t => t.dispatch)) throw new Error("Resolve pending task dispatch before replacing the board");
    const incomingIds = new Set(incoming.map(t => t.id));
    if (incomingIds.size !== incoming.length) throw new Error("Duplicate task IDs in proposal");
    const existingIds = new Set(prev.tasks.map(t => t.id));
    // 相同显式 ID 的提案可安全重试，已完成的任务不能退回到起始状态。
    const merged = replaceExisting ? incoming : [...prev.tasks, ...incoming.filter(t => !existingIds.has(t.id))];
    return _writeTaskState(
      projectPath,
      projectName,
      {
        goal: goal || prev.goal,
        tasks: merged,
      },
      baseHome
    );
  });
}

// 新增单条项目子任务或按 task.id 更新已有子任务详情（全程持有文件互斥锁，防止并发覆盖）
function upsertProjectTask({
  projectPath = "",
  projectName = "",
  task = {},
  goal = "",
  baseHome = HOME,
} = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    const list = [...prev.tasks];
    const idx = task.id ? list.findIndex((x) => x.id === task.id) : -1;
    let saved;
    if (idx >= 0) {
      if (list[idx].dispatch) return { ok: false, error: "Resolve pending task dispatch before editing this task" };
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
  });
}

// 在磁盘锁中预留一次外部派单，跨窗口共享；不把锁持有到模型响应结束。
function claimProjectTaskDispatch({ projectPath, projectName = "", taskId, expectedTaskVersion, baseHome = HOME }) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const board = _readTaskState(projectPath, projectName, baseHome, true);
    validateTaskGraph(board.tasks);
    const task = board.tasks.find(t => t.id === taskId);
    if (!task) return { ok: false, error: `Task not found: ${taskId}` };
    // 旧窗口的「核对」按钮不能在另一窗口已解除预留后变成「发送」，也不能确认新一轮投递。
    if (expectedTaskVersion !== taskCardVersion(board.goal, task)) {
      return { ok: false, error: "This task or goal changed in another window. Check the refreshed task board." };
    }
    if (task.dispatch && !hasLiveDispatch(task)) return { ok: false, unresolved: task.dispatch };
    if (task.dispatch || !["proposed", "approved"].includes(task.status)) {
      return { ok: false, error: `Task "${task.title}" is already active, completed, or awaiting dispatch confirmation.` };
    }
    const finished = new Set(board.tasks.filter(t => t.status === "done").map(t => t.id));
    const blocked = (task.dependsOn || []).filter(id => !finished.has(id));
    if (blocked.length) return { ok: false, error: `Complete the prerequisites first: ${blocked.join(", ")}` };
    const token = randomUUID();
    task.dispatch = { token, phase: "pending", pid: process.pid, at: Date.now(), previousStatus: task.status };
    _writeTaskState(projectPath, projectName, board, baseHome);
    return { ok: true, goal: board.goal, task, token };
  });
}

// 原生回执只更新自己的预留，迟到回执不能覆盖另一个窗口或模型已经推进的状态。
function finishProjectTaskDispatch({ projectPath, projectName = "", taskId, token, outcome, baseHome = HOME }) {
  const awaitingConfirmation = ["unknown", "prefill", "clipboard-fallback", "terminal"].includes(outcome);
  if (!token || (!awaitingConfirmation && outcome !== "sent" && outcome !== "not_sent")) return false;
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const board = _readTaskState(projectPath, projectName, baseHome, true);
    const task = board.tasks.find(t => t.id === taskId);
    if (!task || task.dispatch?.token !== token) return false;
    if (awaitingConfirmation && task.status === task.dispatch.previousStatus) {
      task.dispatch.phase = outcome;
    } else {
      if (outcome === "sent" && task.status === task.dispatch.previousStatus) task.status = "in_progress";
      delete task.dispatch;
    }
    _writeTaskState(projectPath, projectName, board, baseHome);
    return true;
  });
}

// 涉及已派发任务的重写需要等回执；仅在不确定或持有进程已退出时允许显式解除。
function hasLiveDispatch(task) {
  if (task.dispatch?.phase !== "pending") return false;
  try { process.kill(task.dispatch.pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

// 更新指定子任务的执行状态（如 `in_progress` / `done`）、指派模型或阶段结论摘要
function updateProjectTaskStatus({
  projectPath = "",
  projectName = "",
  taskId,
  status = "",
  assignee = "",
  expectedStatus,
  expectedTaskVersion,
  resultSummary,
  artifactId,
  baseHome = HOME,
} = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    const list = [...prev.tasks];
    const idx = list.findIndex((t) => t.id === taskId);
    if (idx < 0) return { ok: false, error: `Task not found: ${taskId}` };
    if ((expectedStatus && list[idx].status !== expectedStatus) ||
        (expectedTaskVersion !== undefined && expectedTaskVersion !== taskCardVersion(prev.goal, list[idx]))) {
      return { ok: false, error: "This task or goal changed in another window. Check the refreshed task board." };
    }
    const dispatch = list[idx].dispatch;
    // 旧窗口只能看到业务状态，无法证明上一次投递未送达。只允许模型补充结果或推进执行。
    if (dispatch && (expectedStatus !== undefined || (assignee && assignee !== list[idx].assignee) ||
        (status && !["in_progress", "review_gate", "done"].includes(status)))) {
      return { ok: false, error: "Check delivery on the task board before changing or retrying this task." };
    }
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
    if (dispatch) list[idx].dispatch = dispatch;
    const board = _writeTaskState(projectPath, projectName, { goal: prev.goal, tasks: list }, baseHome);
    return { ok: true, task: list[idx], board };
  });
}

// 从项目任务看板中跨进程加锁原子删除指定 taskId 的子任务
function deleteProjectTask({ projectPath = "", projectName = "", taskId, baseHome = HOME } = {}) {
  const { tasksFile } = resolveProjectBucketDir(projectPath, projectName, baseHome);
  return withFileLockSync(tasksFile, () => {
    const prev = _readTaskState(projectPath, projectName, baseHome, true);
    if (prev.tasks.find(t => t.id === taskId)?.dispatch) return { ok: false, error: "Resolve pending dispatch before removing this task" };
    const nextTasks = prev.tasks.filter(t => t.id !== taskId).map(t =>
      t.dependsOn?.includes(taskId) ? { ...t, dependsOn: t.dependsOn.filter(id => id !== taskId) } : t);
    const board = _writeTaskState(projectPath, projectName, { goal: prev.goal, tasks: nextTasks }, baseHome);
    return { ok: true, board };
  });
}

module.exports = {
  projectOutputPath,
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
  claimProjectTaskDispatch,
  finishProjectTaskDispatch,
  deleteProjectTask,
};
