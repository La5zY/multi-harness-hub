/**
 * [ZH] 智能「学术论文 Papers with Code 闭环精讲」与「技术文章/Substack 会话内精读总结」双路路由引擎：
 * - 自动区分「学术论文（arXiv / HF Papers / OpenReview / PDF）」与「普通技术博客 / 实验室动态 / Substack 专栏」；
 * - 若为论文：后台实时并发查询 Papers with Code、Hugging Face Papers、arXiv API 与关联官方代码仓 README，生成带真实论文检索档案与代码映射的结构化带读讲义，直接发入当前主界面活跃会话，并严格遵循「中文问中文答、英文问英文答」；
 * - 若为文章/Substack：抓取全文正文，直接发入当前主界面活跃会话由 AI 提炼核心论点与关键细节，绝不误跳 Papers with Code 或复制剪贴板。
 *
 * [EN] Intelligent Dual-Route Deep-Read Engine (Academic Paper `Papers with Code` Dossier vs General Article/Substack In-Session Summary)
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { atomicWriteTextSync } = require("./fileStore");

const PAPERS_WITH_CODE_ORIGIN = "https://paperswithcode.co";
const PAPERS_WITH_CODE_GITHUB_ORG_URL = "https://github.com/orgs/paperswithcode/repositories?type=all";

const PWC_OFFICIAL_REPOSITORIES = Object.freeze([
  {
    name: "paperswithcode-data",
    fullName: "paperswithcode/paperswithcode-data",
    url: "https://github.com/paperswithcode/paperswithcode-data",
    language: "Dataset · JSON",
    stars: 3900,
    summary: "Machine-readable paper-to-code links, SOTA leaderboards, methods, and datasets.",
  },
  {
    name: "paperswithcode-client",
    fullName: "paperswithcode/paperswithcode-client",
    url: "https://github.com/paperswithcode/paperswithcode-client",
    language: "Python · SDK",
    stars: 530,
    summary: "Programmatic API client for Papers with Code papers, repositories, tasks, and evaluations.",
  },
]);

function extractArxivId(input = "") {
  const raw = String(input || "");
  const m = raw.match(/(?:arxiv(?:\.org\/(?:abs|pdf|html)\/|:)\s*|\b)(\d{4}\.\d{4,5})(?:v\d+)?\b/i);
  return m ? m[1] : "";
}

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

/**
 * 精准判断简报条目或链接是否为学术论文（而非实验室新闻、Substack 专栏或普通技术博客）
 * Accurately classify whether an item/URL is an academic research paper vs a general article/blog/Substack post
 */
function isAcademicPaperItem(item = {}) {
  if (!item || typeof item !== "object") return false;
  if (item.forcePaper === true) return true;
  if (item.forceArticle === true) return false;

  const url = String(item.url || item.sourceUrl || "").trim();
  const arxivUrl = String(item.arxivUrl || "").trim();
  const title = String(item.title || item.query || "").trim();
  const sourceId = String(item.sourceId || "").trim().toLowerCase();
  const category = String(item.category || "").trim().toLowerCase();
  const sourceName = String(item.sourceName || "").trim().toLowerCase();

  if (category === "substack" || /substack\.com|interconnects\.ai|semianalysis\.com|sebastianraschka\.com|oneusefulthing\.org|latent\.space|dwarkesh\.com/i.test(url)) {
    return Boolean(extractArxivId(url) || extractArxivId(arxivUrl));
  }
  if (extractArxivId(url) || extractArxivId(arxivUrl) || extractArxivId(title)) return true;
  if (sourceId === "hf-papers" || Boolean(item.pwcUrl)) return true;
  if (
    /^https?:\/\/(?:[\w-]+\.)?(?:arxiv\.org|openreview\.net|aclanthology\.org|paperswithcode\.co(?:m)?|semanticscholar\.org|proceedings\.neurips\.cc|proceedings\.mlr\.press|iclr\.cc|jmlr\.org)\//i.test(
      url
    ) ||
    /^https?:\/\/huggingface\.co\/papers\//i.test(url) ||
    /\.pdf(?:[?#].*)?$/i.test(url)
  ) {
    return true;
  }
  if (/huggingface\s+papers|arxiv|openreview|acl\s+anthology|neurips|icml|iclr/i.test(sourceName)) {
    return true;
  }
  return false;
}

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

async function defaultFetchText(url, timeoutMs = 2600, maxBytes = 180 * 1024) {
  if (!url || !/^https?:\/\//i.test(url) || typeof globalThis.fetch !== "function") return "";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await globalThis.fetch(url, {
      signal: ac.signal,
      headers: {
        "User-Agent": "Multi-Harness-Hub/2.8 (Research Assistant)",
        Accept: "application/json, application/atom+xml, text/plain, text/html, */*",
      },
    });
    if (!resp.ok) return "";
    const txt = await resp.text();
    return txt.length > maxBytes ? txt.slice(0, maxBytes) : txt;
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

function parseArxivAtomEntries(xml = "") {
  if (!xml) return [];
  const entries = [];
  const re = /<entry>([\s\S]*?)<\/entry>/gi;
  for (const m of xml.matchAll(re)) {
    const block = m[1] || "";
    const idUrl = (block.match(/<id>([\s\S]*?)<\/id>/i)?.[1] || "").trim();
    const title = (block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/\s+/g, " ").trim();
    const summary = (block.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1] || "").replace(/\s+/g, " ").trim();
    const published = (block.match(/<published>([\s\S]*?)<\/published>/i)?.[1] || "").slice(0, 10);
    const authors = [...block.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/gi)]
      .map((a) => a[1].trim())
      .filter(Boolean)
      .slice(0, 6);
    if (title) {
      entries.push({
        arxivId: extractArxivId(idUrl),
        url: idUrl,
        title,
        summary,
        published,
        authors,
      });
    }
  }
  return entries;
}

/**
 * 后台并发查询 Papers with Code API、Hugging Face Papers API、arXiv API 与关联代码仓库 README，汇总真实论文与代码档案
 * Query Papers with Code, Hugging Face Papers, arXiv, and linked GitHub README in parallel to build a rich paper+code dossier
 */
async function queryPapersWithCodeDossier({
  title = "",
  query = "",
  sourceUrl = "",
  arxivUrl = "",
  githubRepo = "",
  fetchTextFn = defaultFetchText,
} = {}) {
  const arxivId =
    extractArxivId(arxivUrl) ||
    extractArxivId(sourceUrl) ||
    extractArxivId(query) ||
    extractArxivId(title);
  const searchTerm = String(query || title || arxivId || "").replace(/\s+/g, " ").trim();

  const dossier = {
    arxivId,
    officialTitle: String(title || query || "").trim(),
    authors: [],
    abstract: "",
    pwcUrl: buildPapersWithCodeUrl({ query: searchTerm, title, sourceUrl }),
    githubRepo: String(githubRepo || "").trim(),
    githubStars: 0,
    tasks: [],
    relatedPapers: [],
    repoReadmeExcerpt: "",
  };

  if (!searchTerm && !arxivId) return dossier;

  const pwcApiUrl = arxivId
    ? `https://paperswithcode.com/api/v1/papers/?arxiv_id=${encodeURIComponent(arxivId)}`
    : `https://paperswithcode.com/api/v1/papers/?q=${encodeURIComponent(searchTerm)}&items_per_page=3`;
  const hfApiUrl = arxivId
    ? `https://huggingface.co/api/papers/${encodeURIComponent(arxivId)}`
    : `https://huggingface.co/api/papers/search?q=${encodeURIComponent(searchTerm)}`;
  const arxivApiUrl = arxivId
    ? `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`
    : `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(searchTerm)}&max_results=3`;

  const [pwcRaw, hfRaw, arxivRaw] = await Promise.all([
    fetchTextFn(pwcApiUrl, 2400).catch(() => ""),
    fetchTextFn(hfApiUrl, 2400).catch(() => ""),
    fetchTextFn(arxivApiUrl, 2600).catch(() => ""),
  ]);

  let pwcPaperId = "";
  if (pwcRaw && pwcRaw.trim().startsWith("{")) {
    try {
      const pwcJson = JSON.parse(pwcRaw);
      const results = Array.isArray(pwcJson?.results) ? pwcJson.results : [];
      if (results[0]) {
        const top = results[0];
        pwcPaperId = String(top.id || "");
        if (top.title && !dossier.officialTitle) dossier.officialTitle = top.title;
        if (top.abstract && top.abstract.length > dossier.abstract.length) dossier.abstract = top.abstract;
        if (top.url_abs && !dossier.arxivId) dossier.arxivId = extractArxivId(top.url_abs);
        if (Array.isArray(top.authors) && top.authors.length > 0) dossier.authors = top.authors.slice(0, 6);
        if (top.id) dossier.pwcUrl = `${PAPERS_WITH_CODE_ORIGIN}/paper/${top.id}`;
        for (const rel of results.slice(1, 3)) {
          if (rel?.title) {
            dossier.relatedPapers.push({
              title: rel.title,
              arxivId: extractArxivId(rel.url_abs || ""),
              url: rel.url_abs || (rel.id ? `${PAPERS_WITH_CODE_ORIGIN}/paper/${rel.id}` : ""),
            });
          }
        }
      }
    } catch {}
  }

  if (hfRaw && (hfRaw.trim().startsWith("{") || hfRaw.trim().startsWith("["))) {
    try {
      const parsed = JSON.parse(hfRaw);
      const candidates = Array.isArray(parsed) ? parsed.map((x) => x?.paper || x) : [parsed?.paper || parsed];
      const primary = candidates.find((c) => c && (c.title || c.summary)) || null;
      if (primary) {
        if (primary.id && !dossier.arxivId) dossier.arxivId = extractArxivId(primary.id) || String(primary.id);
        if (primary.title && !dossier.officialTitle) dossier.officialTitle = primary.title;
        if (primary.summary && primary.summary.length > dossier.abstract.length) dossier.abstract = primary.summary;
        if (!dossier.githubRepo && primary.githubRepo) dossier.githubRepo = String(primary.githubRepo);
        if (!dossier.githubStars && Number(primary.githubStars) > 0) dossier.githubStars = Number(primary.githubStars);
        if (Array.isArray(primary.ai_keywords) && primary.ai_keywords.length > 0) {
          dossier.tasks.push(...primary.ai_keywords.slice(0, 6));
        }
        if (Array.isArray(primary.authors) && dossier.authors.length === 0) {
          dossier.authors = primary.authors
            .map((a) => (typeof a === "string" ? a : a?.name || ""))
            .filter(Boolean)
            .slice(0, 6);
        }
      }
      for (const extra of candidates.slice(1, 3)) {
        if (extra?.title && !dossier.relatedPapers.some((r) => r.title === extra.title)) {
          dossier.relatedPapers.push({
            title: extra.title,
            arxivId: extractArxivId(extra.id || ""),
            url: extra.id ? `https://arxiv.org/abs/${extra.id}` : "",
          });
        }
      }
    } catch {}
  }

  if (arxivRaw && arxivRaw.includes("<entry>")) {
    const entries = parseArxivAtomEntries(arxivRaw);
    if (entries[0]) {
      const e0 = entries[0];
      if (!dossier.arxivId && e0.arxivId) dossier.arxivId = e0.arxivId;
      if (!dossier.officialTitle && e0.title) dossier.officialTitle = e0.title;
      if (e0.summary && e0.summary.length > dossier.abstract.length) dossier.abstract = e0.summary;
      if (dossier.authors.length === 0 && e0.authors.length > 0) dossier.authors = e0.authors;
    }
    for (const rel of entries.slice(1, 3)) {
      if (rel.title && !dossier.relatedPapers.some((r) => r.title === rel.title)) {
        dossier.relatedPapers.push({
          title: rel.title,
          arxivId: rel.arxivId,
          url: rel.url,
        });
      }
    }
  }

  // Query PwC repositories endpoint if we matched a PwC paper ID and still lack a GitHub repo
  if (pwcPaperId && !dossier.githubRepo) {
    const reposRaw = await fetchTextFn(
      `https://paperswithcode.com/api/v1/papers/${encodeURIComponent(pwcPaperId)}/repositories/`,
      1800
    ).catch(() => "");
    if (reposRaw && reposRaw.trim().startsWith("{")) {
      try {
        const rJson = JSON.parse(reposRaw);
        const repos = Array.isArray(rJson?.results) ? rJson.results : [];
        const bestRepo = repos.find((r) => r?.is_official && r?.url) || repos.find((r) => r?.url);
        if (bestRepo?.url) {
          dossier.githubRepo = String(bestRepo.url);
          if (Number(bestRepo.stars) > 0) dossier.githubStars = Number(bestRepo.stars);
        }
      } catch {}
    }
  }

  // Fetch official GitHub repository README excerpt if available so code mapping is concrete
  const ghMatch = dossier.githubRepo.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)/i);
  if (ghMatch) {
    const owner = ghMatch[1];
    const repo = ghMatch[2].replace(/\.git$/i, "");
    const rawMain = await fetchTextFn(
      `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/README.md`,
      1800,
      14000
    ).catch(() => "");
    if (rawMain) {
      dossier.repoReadmeExcerpt = rawMain.replace(/\r\n/g, "\n").trim().slice(0, 2800);
    }
  }

  return dossier;
}

/**
 * 构建学术论文结构化精讲提示词（融合 Papers with Code 实时检索档案、关联论文与官方源码，严格遵循中英提问语言自适应）
 */
function buildPaperGuidedStudyPrompt({
  title = "",
  query = "",
  userPrompt = "",
  sourceUrl = "",
  githubRepo = "",
  sourceName = "",
  summary = "",
  excerpt = "",
  attachmentPaths = [],
  papersWithCodeUrl = "",
  dossier = null,
  preferZh = false,
} = {}) {
  const d = dossier && typeof dossier === "object" ? dossier : null;
  const pwcUrl = d?.pwcUrl || papersWithCodeUrl || buildPapersWithCodeUrl({ query, title, sourceUrl });
  const effectiveRepo =
    String(d?.githubRepo || githubRepo || "").trim() ||
    (/^https?:\/\/github\.com\//i.test(String(sourceUrl || "").trim()) ? String(sourceUrl).trim() : "");
  const effectiveTitle = String(
    d?.officialTitle || title || query || (attachmentPaths[0] ? path.basename(attachmentPaths[0]) : "Paper")
  ).trim();
  const effectiveAbstract = String(d?.abstract || summary || "").trim();
  const authorsLine = Array.isArray(d?.authors) && d.authors.length > 0 ? d.authors.join(", ") : "";
  const tasksLine = Array.isArray(d?.tasks) && d.tasks.length > 0 ? d.tasks.join(" · ") : "";
  const relatedLines =
    Array.isArray(d?.relatedPapers) && d.relatedPapers.length > 0
      ? d.relatedPapers
          .slice(0, 3)
          .map((r) => `- ${r.title}${r.arxivId ? ` (arXiv:${r.arxivId})` : ""}${r.url ? ` — ${r.url}` : ""}`)
          .join("\n")
      : "";

  const userAskedEn = Boolean(userPrompt && !/[\u4e00-\u9fff]/.test(userPrompt) && /[a-zA-Z]{3,}/.test(userPrompt));
  const useZh = userAskedEn
    ? false
    : Boolean(preferZh || /[\u4e00-\u9fff]/.test(`${userPrompt} ${query}`));

  const attLines = (Array.isArray(attachmentPaths) ? attachmentPaths : [])
    .filter(Boolean)
    .map((p) => `- @${p} (File)`);

  if (useZh) {
    return [
      ...(attLines.length > 0 ? ["## Attached Files & Folders", ...attLines, ""] : []),
      `# 论文与代码结构化带读（Papers with Code 实时检索增强）：${effectiveTitle}`,
      userPrompt ? `学习诉求：${userPrompt}` : "",
      d?.arxivId ? `arXiv 编号：${d.arxivId} (https://arxiv.org/abs/${d.arxivId})` : "",
      authorsLine ? `作者：${authorsLine}` : "",
      `Papers with Code 检索页：${pwcUrl}`,
      effectiveRepo
        ? `关联代码仓库：${effectiveRepo}${d?.githubStars ? ` (★ ${d.githubStars})` : ""}`
        : "关联代码仓库：暂未检索到官方开源仓库（请结合算法伪代码与标准模块推演实现）",
      tasksLine ? `核心任务 / 关键词：${tasksLine}` : "",
      sourceName ? `来源：${sourceName}` : "",
      sourceUrl && sourceUrl !== effectiveRepo ? `原文链接：${sourceUrl}` : "",
      effectiveAbstract ? `\n## 论文摘要（Papers with Code / arXiv）\n${effectiveAbstract}` : "",
      relatedLines ? `\n## 相关联论文线索\n${relatedLines}` : "",
      d?.repoReadmeExcerpt ? `\n## 关联代码仓库 README 摘录\n${d.repoReadmeExcerpt}` : "",
      excerpt ? `\n## 论文正文摘录\n${String(excerpt).slice(0, 7500)}` : "",
      "",
      "请直接按以下结构化层次带我深入讲解这篇论文（直击本质，拒绝空泛套话）：",
      "1. **研究痛点与核心突破**：它解决了什么具体瓶颈？相比既有路线（及上述相关论文）最本质的创新点是什么？",
      "2. **核心机制、架构与关键公式**：用清晰的信号流/张量流与直观物理/数学直觉拆解方法原理与关键约束；",
      "3. **代码实现映射与实验表现**：结合关联代码仓库（或核心算子结构）说明关键模块如何落地、主要实验/SOTA 对比结论与局限性；",
      "4. **互动深挖切入点**：给出 3 个我们可以继续深入讨论的具体问题（公式细节、消融实验或代码复现）。",
      "",
      "【语言规则】：本次请使用中文清晰讲解；在后续对话中，若我用中文提问请用中文回答，若我用英文提问请切换为英文回答。",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    ...(attLines.length > 0 ? ["## Attached Files & Folders", ...attLines, ""] : []),
    `# Structured Paper & Code Guided Lecture (Papers with Code Enriched): ${effectiveTitle}`,
    userPrompt ? `Learner Request: ${userPrompt}` : "",
    d?.arxivId ? `arXiv ID: ${d.arxivId} (https://arxiv.org/abs/${d.arxivId})` : "",
    authorsLine ? `Authors: ${authorsLine}` : "",
    `Papers with Code Entry: ${pwcUrl}`,
    effectiveRepo
      ? `Linked Code Repository: ${effectiveRepo}${d?.githubStars ? ` (★ ${d.githubStars})` : ""}`
      : "Linked Code Repository: No official repository indexed yet (derive clean reference architecture from the method)",
    tasksLine ? `Tasks & Keywords: ${tasksLine}` : "",
    sourceName ? `Source: ${sourceName}` : "",
    sourceUrl && sourceUrl !== effectiveRepo ? `Original URL: ${sourceUrl}` : "",
    effectiveAbstract ? `\n## Abstract (Papers with Code / arXiv)\n${effectiveAbstract}` : "",
    relatedLines ? `\n## Related Papers\n${relatedLines}` : "",
    d?.repoReadmeExcerpt ? `\n## Official Repository README Excerpt\n${d.repoReadmeExcerpt}` : "",
    excerpt ? `\n## Paper Content Excerpt\n${String(excerpt).slice(0, 7500)}` : "",
    "",
    "Walk me through this paper in a clear, rigorous, structured lecture (no fluff):",
    "1. **Core Problem & First-Principles Breakthrough**: What exact bottleneck does it solve, and how does it differ from prior approaches?",
    "2. **Architecture, Mechanism & Key Equations**: Explain the method step by step with clean intuition and mathematical/system invariants;",
    "3. **Code Implementation & Empirical Findings**: Map the method onto the linked repository modules (or reference pseudocode), key benchmarks, and trade-offs;",
    "4. **Interactive Follow-Up Threads**: Propose 3 sharp questions (specific equation, ablation, or code path) we can explore next.",
    "",
    "[Language Rule]: Deliver this initial walkthrough in English unless my prompt above is in Chinese; in all follow-up turns, respond in Chinese whenever I ask in Chinese and in English whenever I ask in English.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 构建非论文类（前沿实验室博客、行业新闻、Substack 深度专栏、技术随笔）的会话内精读总结提示词
 * Build an in-session guided summary & discussion prompt for non-paper articles, lab posts, and Substack essays
 */
function buildArticleGuidedSummaryPrompt({
  title = "",
  sourceUrl = "",
  sourceName = "",
  summary = "",
  excerpt = "",
  userPrompt = "",
  preferZh = false,
} = {}) {
  const effectiveTitle = String(title || "Tech Dispatch").trim();
  const userAskedEn = Boolean(userPrompt && !/[\u4e00-\u9fff]/.test(userPrompt) && /[a-zA-Z]{3,}/.test(userPrompt));
  const useZh = userAskedEn ? false : Boolean(preferZh || /[\u4e00-\u9fff]/.test(`${userPrompt} ${title}`));

  if (useZh) {
    return [
      `# 文章精读与核心脉络解读：${effectiveTitle}`,
      sourceName ? `来源：${sourceName}` : "",
      sourceUrl ? `原文链接：${sourceUrl}` : "",
      userPrompt ? `关注重点：${userPrompt}` : "",
      summary ? `\n## 导语摘要\n${summary}` : "",
      excerpt ? `\n## 原文正文摘录\n${String(excerpt).slice(0, 8000)}` : "",
      "",
      "请直接带我精读并总结这篇文章到底在讲什么（条理清晰、直击干货，无需套用学术论文模板）：",
      "1. **一句话核心主旨**：这篇文章发布了什么或提出了什么核心判断？",
      "2. **关键论据、技术/产品细节与亮点**：提炼原文中最有价值的 3–5 个具体信息点、机制或数据；",
      "3. **实际启发与值得留意的边界**：它对工程实践、Agent/模型演进或行业判断意味着什么？",
      "",
      "【语言规则】：若我后续用中文追问请用中文回答，若用英文追问请用英文回答。",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    `# Article Deep Summary & Walkthrough: ${effectiveTitle}`,
    sourceName ? `Source: ${sourceName}` : "",
    sourceUrl ? `URL: ${sourceUrl}` : "",
    userPrompt ? `Focus: ${userPrompt}` : "",
    summary ? `\n## Lead Summary\n${summary}` : "",
    excerpt ? `\n## Full-Text Excerpt\n${String(excerpt).slice(0, 8000)}` : "",
    "",
    "Walk me through what this article is actually saying — concise, high-signal, and grounded in the text:",
    "1. **Core Thesis**: What is the central announcement, argument, or takeaway in plain terms?",
    "2. **Key Technical, Product, or Empirical Points**: Distill the 3–5 most substantive details or mechanisms;",
    "3. **Why It Matters & Caveats**: Practical implications for builders and open questions worth noting.",
    "",
    "[Language Rule]: Mirror my language in every follow-up turn (respond in Chinese if I ask in Chinese, and in English if I ask in English).",
  ]
    .filter(Boolean)
    .join("\n");
}

function resolvePaperSignalPath(baseHome = os.homedir()) {
  return path.join(baseHome || os.homedir(), ".multi-harness-hub", "paper-deep-read-signal.json");
}

function writePaperDeepReadSignal(baseHome = os.homedir(), payload = {}) {
  const sigPath = resolvePaperSignalPath(baseHome);
  const dir = path.dirname(sigPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = {
    id: `pwc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    isPaper: payload.isPaper !== false,
    papersWithCodeUrl:
      payload.papersWithCodeUrl ||
      buildPapersWithCodeUrl({
        query: payload.query || "",
        title: payload.title || "",
        sourceUrl: payload.sourceUrl || "",
      }),
    title: String(payload.title || payload.query || "Deep Read").trim(),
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
    return parsed && typeof parsed === "object" && (parsed.prompt || parsed.papersWithCodeUrl) ? parsed : null;
  } catch {
    return null;
  }
}

module.exports = {
  PAPERS_WITH_CODE_ORIGIN,
  PAPERS_WITH_CODE_GITHUB_ORG_URL,
  PWC_OFFICIAL_REPOSITORIES,
  extractArxivId,
  cleanPaperStemFromPath,
  isAcademicPaperItem,
  detectPaperDeepReadIntent,
  buildPapersWithCodeUrl,
  queryPapersWithCodeDossier,
  buildPaperGuidedStudyPrompt,
  buildArticleGuidedSummaryPrompt,
  resolvePaperSignalPath,
  writePaperDeepReadSignal,
  readPaperDeepReadSignal,
};
