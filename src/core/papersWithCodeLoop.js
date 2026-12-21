/**
 * [ZH] 全局 `Papers with Code` (`https://paperswithcode.co`) 闭环论文精读与导读引擎：
 * - 统一服务于 VS Code 与 Orca 的每日 AI 简报 `✦ Deep Read`、任意会话内的论文学习意图识别（含本地 PDF/论文附件）与 MCP `@paper:` 协议；
 * - 在中央工作区直接拉起 `https://paperswithcode.co` 对应检索/论文页，同时向当前会话激活模型自动填充并发送结构化带读提示词。
 *
 * [EN] Global `Papers with Code` (`https://paperswithcode.co`) closed-loop Paper Deep-Read engine:
 * - Powers AI Briefing `✦ Deep Read`, in-session paper-study intent detection (including uploaded PDF/paper attachments), and MCP `@paper:` handles across VS Code & Orca;
 * - Opens `https://paperswithcode.co` directly in the Center Workspace while auto-filling and auto-sending the structured guided study prompt to the active session's model.
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { atomicWriteTextSync } = require("./fileStore");

const PAPERS_WITH_CODE_ORIGIN = "https://paperswithcode.co";

// 提取文本或路径中的 arXiv 论文编号（如 `2510.03215` 或 `2510.03215v2`）
// Extract arXiv paper ID (e.g. `2510.03215` or `2510.03215v2`) from text, URL, or filename
function extractArxivId(input = "") {
  const raw = String(input || "");
  const m = raw.match(/(?:arxiv(?:\.org\/(?:abs|pdf|html)\/|:)\s*|\b)(\d{4}\.\d{4,5})(?:v\d+)?\b/i);
  return m ? m[1] : "";
}

// 从文件名中清洗出适合检索论文标题或编号的干净关键词
// Clean a local PDF/TeX/Markdown filename into a clean searchable paper query
function cleanPaperStemFromPath(filePath = "") {
  const base = path.basename(String(filePath || "")).replace(/\.(?:pdf|tex|bib|md|txt)$/i, "");
  const arxiv = extractArxivId(base);
  if (arxiv) return arxiv;
  return base
    .replace(/[_-]+/g, " ")
    .replace(/\bv\d+$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 识别用户消息与已挂载附件是否表达了「带读/精读/学习论文」意图，并提取最佳检索词
// Detect whether a user prompt + attachments express a paper-study intent and extract the best search query
function detectPaperDeepReadIntent({ text = "", attachments = [] } = {}) {
  const cleanText = String(text || "").trim();
  const attList = Array.isArray(attachments) ? attachments : [];
  const paperAttachments = attList.filter((a) => {
    const p = String(typeof a === "string" ? a : a?.path || a?.name || "").trim();
    return /\.(?:pdf|tex|bib)$/i.test(p) || Boolean(extractArxivId(p));
  });

  const hasPaperAttachment = paperAttachments.length > 0;
  const arxivId =
    extractArxivId(cleanText) ||
    (hasPaperAttachment
      ? extractArxivId(
          typeof paperAttachments[0] === "string"
            ? paperAttachments[0]
            : paperAttachments[0]?.path || paperAttachments[0]?.name || ""
        )
      : "");

  const zhStudyVerbRe = /(?:带我|帮我|陪我)?\s*(?:学习|精读|导读|带读|读一下|读读|研读|解读|拆解|讲解|看看)/i;
  const zhPaperNounRe = /(?:论文|文献|paper|arxiv|papers\s*with\s*code|顶会|预印本|pdf)/i;
  const enStudyPaperRe =
    /\b(?:deep\s*read|guided?\s*read(?:ing)?|read\s+this\s+paper|study\s+this\s+paper|explain\s+this\s+paper|walk\s+me\s+through\s+(?:this\s+)?paper|paperswithcode|papers\s+with\s+code)\b/i;

  const explicitTextIntent =
    enStudyPaperRe.test(cleanText) ||
    (zhStudyVerbRe.test(cleanText) && (zhPaperNounRe.test(cleanText) || hasPaperAttachment || Boolean(arxivId))) ||
    (Boolean(arxivId) && (zhStudyVerbRe.test(cleanText) || /\b(?:read|study|explain|analyze|summary)\b/i.test(cleanText)));

  const matched = Boolean(explicitTextIntent || hasPaperAttachment);
  if (!matched) {
    return {
      matched: false,
      strongIntent: false,
      hasPaperAttachment: false,
      arxivId: "",
      query: "",
      attachmentPaths: [],
    };
  }

  let query = arxivId;
  if (!query) {
    const quoted =
      /《([^》]{3,140})》/.exec(cleanText)?.[1] ||
      /"([^"\n]{4,140})"/.exec(cleanText)?.[1] ||
      /\u201c([^\u201d\n]{4,140})\u201d/.exec(cleanText)?.[1] ||
      "";
    if (quoted.trim()) query = quoted.trim();
  }
  if (!query && hasPaperAttachment) {
    const firstAtt = paperAttachments[0];
    const p = typeof firstAtt === "string" ? firstAtt : firstAtt?.path || firstAtt?.name || "";
    query = cleanPaperStemFromPath(p);
  }
  if (!query && cleanText) {
    query = cleanText
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/^(?:请|麻烦|帮我|带我|陪我)?\s*(?:学习|精读|导读|带读|读一下|研读|解读|拆解|讲解)(?:一下|这篇|一下这篇|这个)?(?:论文|paper)?[:：\s]*/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 110);
  }

  const attachmentPaths = paperAttachments
    .map((a) => String(typeof a === "string" ? a : a?.path || "").trim())
    .filter(Boolean);

  return {
    matched: true,
    strongIntent: Boolean(explicitTextIntent),
    hasPaperAttachment,
    arxivId,
    query: query || "",
    attachmentPaths,
  };
}

// 构造 `https://paperswithcode.co` 中央工作区目标 URL（携带查询词自动直达检索结果页，无查询词打开主页）
// Build target `https://paperswithcode.co` URL for the Center Workspace browser
function buildPapersWithCodeUrl({ query = "", title = "", sourceUrl = "" } = {}) {
  const cleanUrl = String(sourceUrl || "").trim();
  if (/^https?:\/\/(?:www\.)?paperswithcode\.co(?:m)?(\/.*)?$/i.test(cleanUrl)) {
    return cleanUrl.replace(/^https?:\/\/(?:www\.)?paperswithcode\.com/i, PAPERS_WITH_CODE_ORIGIN);
  }
  const arxiv = extractArxivId(query) || extractArxivId(title) || extractArxivId(cleanUrl);
  const effectiveQuery = String(arxiv || query || title || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!effectiveQuery) return PAPERS_WITH_CODE_ORIGIN;
  return `${PAPERS_WITH_CODE_ORIGIN}/search?q_meta=&q_type=&q=${encodeURIComponent(effectiveQuery)}`;
}

// 生成自动填入并自动发送给当前会话激活模型的结构化「论文 + 代码闭环带读」提示词
// Build structured guided study prompt auto-filled and auto-dispatched to the active session's model
function buildPaperGuidedStudyPrompt({
  title = "",
  query = "",
  userPrompt = "",
  sourceUrl = "",
  sourceName = "",
  summary = "",
  excerpt = "",
  attachmentPaths = [],
  papersWithCodeUrl = "",
  preferZh = false,
} = {}) {
  const pwcUrl = papersWithCodeUrl || buildPapersWithCodeUrl({ query, title, sourceUrl });
  const effectiveTitle = String(title || query || (attachmentPaths[0] ? path.basename(attachmentPaths[0]) : "Paper")).trim();
  const hasCjk =
    preferZh ||
    /[\u4e00-\u9fff]/.test(`${title} ${query} ${userPrompt} ${summary}`);
  const attLines = (Array.isArray(attachmentPaths) ? attachmentPaths : [])
    .filter(Boolean)
    .map((p) => `- @${p} (File)`);

  if (hasCjk) {
    return [
      ...(attLines.length > 0 ? ["## Attached Files & Folders", ...attLines, ""] : []),
      `# Papers with Code 闭环论文带读：${effectiveTitle}`,
      userPrompt ? `用户学习诉求：${userPrompt}` : "",
      `Papers with Code 工作台联动页：${pwcUrl}`,
      sourceName ? `来源：${sourceName}` : "",
      sourceUrl ? `原文链接：${sourceUrl}` : "",
      summary ? `\n摘要 / 线索：\n${summary}` : "",
      excerpt ? `\n原文摘录：\n${String(excerpt).slice(0, 8000)}` : "",
      "",
      "请作为我的「论文 + 代码闭环导读导师」，按以下 4 步结构带我精读（拒绝空洞套话，直击机制与代码落地）：",
      "1. **核心问题与第一性原理突破**：这篇论文真正解决了什么瓶颈？与前代方案的本质差异是什么？",
      "2. **关键架构、算法机制与核心公式**：用清晰的模块流向与直观解释拆解核心方法与关键超参/约束；",
      "3. **Papers with Code 代码复现与实验基准对齐**：结合 `https://paperswithcode.co` 检索它的开源实现、关键算子/模块落点、SOTA 指标得失与工程复现坑点；",
      "4. **交互式苏格拉底带读下一步**：在结尾给出 3 个最值得继续深挖的源码/公式/实验切入点，带我进入下一轮互动精读。",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    ...(attLines.length > 0 ? ["## Attached Files & Folders", ...attLines, ""] : []),
    `# Papers with Code Guided Deep Read: ${effectiveTitle}`,
    userPrompt ? `Learner Request: ${userPrompt}` : "",
    `Papers with Code Workspace URL: ${pwcUrl}`,
    sourceName ? `Source: ${sourceName}` : "",
    sourceUrl ? `Original URL: ${sourceUrl}` : "",
    summary ? `\nSummary:\n${summary}` : "",
    excerpt ? `\nPaper Excerpt:\n${String(excerpt).slice(0, 8000)}` : "",
    "",
    "Act as my interactive Paper + Code Guided Study Mentor and lead a rigorous, no-fluff deep read in 4 stages:",
    "1. **Problem Bottleneck & First-Principles Thesis**: What exact limitation does this paper solve, and how does it depart from prior work?",
    "2. **Core Architecture, Mechanism & Key Equations**: Break down the method, tensor/data flow, and critical mathematical or systems invariants;",
    "3. **Papers with Code Implementation & Benchmark Alignment**: Cross-reference `https://paperswithcode.co` for reference repositories, key code modules, SOTA trade-offs, and reproduction pitfalls;",
    "4. **Interactive Guided Study Checkpoints**: Conclude with 3 concrete deep-dive options (specific equation, ablation, or code module) to continue our study loop.",
  ]
    .filter(Boolean)
    .join("\n");
}

function resolvePaperSignalPath(baseHome = os.homedir()) {
  return path.join(baseHome || os.homedir(), ".multi-harness-hub", "paper-deep-read-signal.json");
}

// 写入跨宿主（MCP -> VS Code / Orca）的论文导读联动信号，立即唤醒中央工作区打开 `https://paperswithcode.co`
function writePaperDeepReadSignal(baseHome = os.homedir(), payload = {}) {
  const sigPath = resolvePaperSignalPath(baseHome);
  const dir = path.dirname(sigPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = {
    id: `pwc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    papersWithCodeUrl:
      payload.papersWithCodeUrl ||
      buildPapersWithCodeUrl({
        query: payload.query || "",
        title: payload.title || "",
        sourceUrl: payload.sourceUrl || "",
      }),
    title: String(payload.title || payload.query || "Paper Deep Read").trim(),
    query: String(payload.query || "").trim(),
    sourceUrl: String(payload.sourceUrl || "").trim(),
    attachmentPaths: Array.isArray(payload.attachmentPaths) ? payload.attachmentPaths.filter(Boolean) : [],
    prompt: String(payload.prompt || "").trim(),
    autoSend: payload.autoSend !== false,
    targetHarness: String(payload.targetHarness || "").trim(),
    sessionId: String(payload.sessionId || "").trim(),
  };
  atomicWriteTextSync(sigPath, JSON.stringify(record, null, 2) + "\n");
  return record;
}

function readPaperDeepReadSignal(baseHome = os.homedir()) {
  const sigPath = resolvePaperSignalPath(baseHome);
  if (!fs.existsSync(sigPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(sigPath, "utf8"));
    return parsed && typeof parsed === "object" && parsed.papersWithCodeUrl ? parsed : null;
  } catch {
    return null;
  }
}

module.exports = {
  PAPERS_WITH_CODE_ORIGIN,
  extractArxivId,
  cleanPaperStemFromPath,
  detectPaperDeepReadIntent,
  buildPapersWithCodeUrl,
  buildPaperGuidedStudyPrompt,
  resolvePaperSignalPath,
  writePaperDeepReadSignal,
  readPaperDeepReadSignal,
};
