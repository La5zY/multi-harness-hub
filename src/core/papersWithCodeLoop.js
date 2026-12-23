/**
 * [ZH] 智能「学术论文 Papers with Code 原生侧栏演示 + 会话闭环精讲」与「技术文章/Substack 会话内精读总结」双路路由引擎：
 * - 自动精准区分「真实学术论文（arXiv / HF Papers / OpenReview / PDF 附件 / 具体论文名导读）」与「工程讨论 / 普通技术博客 / Substack 专栏」；
 * - 若为论文：直连真实 `https://paperswithcode.co/api/v1`（论文检索、详情与关联代码仓、Markdown 原文全文）与原生 `https://paperswithcode.co/chat` / `/pdf/:id` / `/papers/:id`：
 *   1) 在右侧边栏直接拉起 `paperswithcode.co` 原生交互界面，自动填入结构化导读提示词（含本地 PDF 附件自动上传）并自动发送；
 *   2) 同步将 Papers with Code 实时档案增强的结构化讲义送入当前活跃会话双擎协同带读，严格遵循「中文问中文答、英文问英文答」；
 * - 若为文章/Substack：抓取全文正文，直接发入当前活跃会话提炼核心论点与关键细节。
 *
 * [EN] Intelligent Dual-Route Paper (`paperswithcode.co` Native Sidebar Workbench + Live API v1 Dossier) & Article Deep-Read Engine
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { atomicWriteTextSync } = require("./fileStore");

const PAPERS_WITH_CODE_ORIGIN = "https://paperswithcode.co";
const PAPERS_WITH_CODE_API_V1 = "https://paperswithcode.co/api/v1";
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

const ACADEMIC_URL_RE =
  /https?:\/\/(?:(?:[\w-]+\.)?(?:arxiv\.org\/(?:abs|pdf|html)\/[^\s)>\]"']+|openreview\.net\/(?:forum|pdf)\?id=[^\s)>\]"']+|aclanthology\.org\/[^\s)>\]"']+|paperswithcode\.co(?:m)?\/(?:papers?|pdf)\/[^\s)>\]"']+|semanticscholar\.org\/paper\/[^\s)>\]"']+|proceedings\.neurips\.cc\/[^\s)>\]"']+|proceedings\.mlr\.press\/[^\s)>\]"']+)|huggingface\.co\/papers\/[^\s)>\]"']+|[^\s)>\]"']+\.pdf(?:[?#][^\s)>\]"']*)?)/i;

// 拦截关于插件/UI/功能修复的工程反馈或条件假设句，彻底杜绝将「paper with code 的集成完全不到位」误判为读论文请求
const META_ENGINEERING_NOISE_RE =
  /(?:集成|不到位|不能用|不可用|报错|修复|重构|优化一下|插件|扩展|侧边栏|右侧|左侧|主屏幕|弹出|折叠|按钮|界面|菜单|主题|卡顿|并发|全局搜索|代码检查|深度检查|立刻检查|如果是在看论文|不论用户|几个点[:：]|\b(?:bug|broken|integration|sidebar|drawer|webview|iframe|refactor|plugin|extension|ui\/ux)\b)/i;

function extractArxivId(input = "") {
  const raw = String(input || "");
  const m = raw.match(/(?:arxiv(?:\.org\/(?:abs|pdf|html)\/|:)\s*|\/papers?\/|\/pdf\/|\b)(\d{4}\.\d{4,5})(?:v\d+)?\b/i);
  return m ? m[1] : "";
}

function extractAcademicPaperUrl(input = "") {
  const m = String(input || "").match(ACADEMIC_URL_RE);
  return m ? m[0].replace(/[.,;!?]+$/, "") : "";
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

  if (
    category === "substack" ||
    /substack\.com|interconnects\.ai|semianalysis\.com|sebastianraschka\.com|oneusefulthing\.org|latent\.space|dwarkesh\.com/i.test(url)
  ) {
    return Boolean(extractArxivId(url) || extractArxivId(arxivUrl));
  }
  if (category === "research") return true;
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

/**
 * 零误报论文导读意图识别：
 * 1) 附件含 `.pdf` / `.tex` / `.bib` 论文文件；
 * 2) 消息含显式学术论文链接或 arXiv 编号（如 `2501.12948` / `arxiv.org/abs/...` / `huggingface.co/papers/...`）；
 * 3) 消息明确请求精读/带读某篇具体论文（如 `带我精读《Attention Is All You Need》`、`帮我读一下 DeepSeek-R1 这篇论文`），且绝非讨论插件/UI 功能的工程反馈。
 */
function detectPaperDeepReadIntent({ text = "", attachments = [] } = {}) {
  const cleanText = String(text || "").trim();
  const attList = Array.isArray(attachments) ? attachments : [];
  const paperAttachments = attList.filter((a) => {
    const p = String(typeof a === "string" ? a : a?.path || a?.name || "").trim();
    return /\.(?:pdf|tex|bib)$/i.test(p) || Boolean(extractArxivId(p));
  });

  const hasPaperAttachment = paperAttachments.length > 0;
  const academicUrl = extractAcademicPaperUrl(cleanText);
  const arxivId =
    extractArxivId(cleanText) ||
    extractArxivId(academicUrl) ||
    (hasPaperAttachment
      ? extractArxivId(
          typeof paperAttachments[0] === "string"
            ? paperAttachments[0]
            : paperAttachments[0]?.path || paperAttachments[0]?.name || ""
        )
      : "");

  const attachmentPaths = paperAttachments
    .map((a) => String(typeof a === "string" ? a : a?.path || "").trim())
    .filter(Boolean);

  // 若无具体论文附件、无 arXiv 编号、无学术 URL，但命中工程/UI/功能排障语境，立即拒绝误触发
  if (!hasPaperAttachment && !arxivId && !academicUrl) {
    if (!cleanText || cleanText.length > 220 || META_ENGINEERING_NOISE_RE.test(cleanText)) {
      return {
        matched: false,
        strongIntent: false,
        hasPaperAttachment: false,
        arxivId: "",
        academicUrl: "",
        query: "",
        attachmentPaths: [],
      };
    }
  }

  const quotedTitle =
    /《([^》]{3,140})》/.exec(cleanText)?.[1] ||
    /"([^"\n]{4,140})"/.exec(cleanText)?.[1] ||
    /\u201c([^\u201d\n]{4,140})\u201d/.exec(cleanText)?.[1] ||
    "";

  const zhStudyVerbRe = /(?:带我|帮我|陪我|请)?\s*(?:学习|精读|导读|带读|读一下|读读|研读|解读|拆解|讲解)/i;
  const zhPaperNounRe = /(?:论文|文献|paper|arxiv|顶会|预印本|pdf)/i;
  const enStudyPaperRe =
    /\b(?:deep\s*read|guided?\s*read(?:ing)?|read\s+(?:this|the)\s+paper|study\s+(?:this|the)\s+paper|explain\s+(?:this|the)\s+paper|walk\s+me\s+through\s+(?:this|the)\s+paper)\b/i;

  let extractedTitle = "";
  if (!arxivId && !quotedTitle && !hasPaperAttachment && !academicUrl) {
    // 提取紧随导读动词后的纯净论文标题（如「带我精读论文 FlashAttention-3」或「explain paper DeepSeek-R1」）
    const zhTail =
      /(?:学习|精读|导读|带读|读一下|研读|解读|拆解|讲解)(?:一下)?(?:这篇|一下这篇|这个)?(?:论文|文献|paper)?[:：\s]+([A-Za-z0-9\u4e00-\u9fff][^\n;；。！？!?]{2,92})/i.exec(
        cleanText
      )?.[1] ||
      /(?:带我|帮我|陪我)?\s*(?:学习|精读|导读|带读|读一下|研读|解读|拆解|讲解)\s*([A-Za-z][A-Za-z0-9\s:._-]{2,84}?)\s*(?:这篇|的)?(?:论文|paper)/i.exec(
        cleanText
      )?.[1] ||
      "";
    const enTail =
      /\b(?:deep\s*read|guided?\s*read(?:ing)?|read|study|explain|walk\s+me\s+through)\s+(?:the\s+|this\s+)?(?:paper\s+)?([A-Z0-9][A-Za-z0-9\s:._-]{3,92}?)(?:\s+paper)?$/i.exec(
        cleanText
      )?.[1] || "";
    const candidate = (zhTail || enTail).replace(/\s+(?:这篇论文|论文|paper)$/i, "").trim();
    if (
      candidate.length >= 3 &&
      !META_ENGINEERING_NOISE_RE.test(candidate) &&
      !/^(?:它|这个|一下|怎么|为什么|如何)/.test(candidate)
    ) {
      extractedTitle = candidate;
    }
  }

  const explicitTextIntent = Boolean(
    academicUrl ||
      (arxivId && (zhStudyVerbRe.test(cleanText) || zhPaperNounRe.test(cleanText) || /\b(?:read|study|explain|paper|arxiv)\b/i.test(cleanText) || cleanText.length <= 36)) ||
      (quotedTitle && (zhStudyVerbRe.test(cleanText) || zhPaperNounRe.test(cleanText) || enStudyPaperRe.test(cleanText))) ||
      (extractedTitle && (zhStudyVerbRe.test(cleanText) || enStudyPaperRe.test(cleanText))) ||
      (hasPaperAttachment && (zhStudyVerbRe.test(cleanText) || enStudyPaperRe.test(cleanText)))
  );

  const matched = Boolean(hasPaperAttachment || explicitTextIntent);
  if (!matched) {
    return {
      matched: false,
      strongIntent: false,
      hasPaperAttachment: false,
      arxivId: "",
      academicUrl: "",
      query: "",
      attachmentPaths: [],
    };
  }

  let query = arxivId || quotedTitle.trim() || extractedTitle;
  if (!query && hasPaperAttachment) {
    const firstAtt = paperAttachments[0];
    const p = typeof firstAtt === "string" ? firstAtt : firstAtt?.path || firstAtt?.name || "";
    query = cleanPaperStemFromPath(p);
  }
  if (!query && academicUrl) {
    const slug = academicUrl.split("/").filter(Boolean).pop() || "";
    query = slug.replace(/\.(?:pdf|html)$/i, "").replace(/[_-]+/g, " ").trim();
  }

  return {
    matched: true,
    strongIntent: Boolean(explicitTextIntent || hasPaperAttachment),
    hasPaperAttachment,
    arxivId,
    academicUrl,
    query: query || "",
    attachmentPaths,
  };
}

/**
 * 校验检索返回的论文标题与用户查询词是否真实相关，防止模糊检索命中毫不相干的随机论文
 */
function verifyDossierMatchesQuery(dossier, queryOrIntent = "", opts = {}) {
  if (!dossier || typeof dossier !== "object") return false;
  const intentObj = queryOrIntent && typeof queryOrIntent === "object" ? queryOrIntent : null;
  const effectiveOpts = intentObj ? { ...intentObj, ...(opts || {}) } : opts || {};
  const rawQuery = intentObj ? intentObj.query || intentObj.title || "" : queryOrIntent;
  const { arxivId = "", academicUrl = "", hasPaperAttachment = false } = effectiveOpts;
  if (hasPaperAttachment || arxivId || academicUrl) {
    return Boolean(dossier.arxivId || dossier.catalogId || dossier.officialTitle || dossier.abstract);
  }
  const qLow = String(rawQuery || "").toLowerCase().trim();
  const tLow = String(dossier.officialTitle || "").toLowerCase().trim();
  if (!qLow || !tLow) return false;
  if (tLow.includes(qLow) || qLow.includes(tLow)) return true;
  const qTokens = qLow.split(/[^a-z0-9\u4e00-\u9fff]+/).filter((w) => w.length >= 3 || /[\u4e00-\u9fff]{2,}/.test(w));
  if (qTokens.length === 0) return false;
  const hitCount = qTokens.filter((w) => tLow.includes(w)).length;
  return hitCount / qTokens.length >= 0.5;
}

/**
 * 生成专供 `https://paperswithcode.co/chat` 原生研究助手自动填入并发送的紧凑高信噪比导读提示词
 */
function buildPwcNativeChatPrompt({
  title = "",
  query = "",
  arxivId = "",
  sourceUrl = "",
  githubRepo = "",
  userPrompt = "",
  preferZh = false,
  hasAttachments = false,
} = {}) {
  const cleanTitle = String(title || query || arxivId || "").trim();
  const cleanUser = String(userPrompt || "").trim();
  const userAskedEn = Boolean(cleanUser && !/[\u4e00-\u9fff]/.test(cleanUser) && /[a-zA-Z]{3,}/.test(cleanUser));
  const useZh = userAskedEn ? false : Boolean(preferZh || /[\u4e00-\u9fff]/.test(`${cleanUser} ${cleanTitle}`));
  const paperRef = arxivId
    ? `@${arxivId}${cleanTitle && cleanTitle !== arxivId ? ` (${cleanTitle})` : ""}`
    : cleanTitle
      ? `"${cleanTitle}"`
      : hasAttachments
        ? useZh
          ? "我上传的这篇论文附件"
          : "the attached paper"
        : "this paper";

  if (useZh) {
    return [
      `请结合论文原文与官方开源代码带我深入精读 ${paperRef}${sourceUrl && !arxivId ? ` (${sourceUrl})` : ""}${githubRepo ? ` [代码仓: ${githubRepo}]` : ""}：`,
      cleanUser && cleanUser !== cleanTitle ? `我的关注重点：${cleanUser}` : "",
      "1. 核心痛点与相比既有方法的本质突破；",
      "2. 关键架构、核心公式直觉与张量/信号流拆解；",
      "3. 关键代码模块实现映射、主要 Benchmark/SOTA 实验结论与局限性；",
      "4. 给出 3 个值得继续深挖的具体公式、消融实验或代码复现问题。",
      "（请用中文讲解；后续若我用英文追问请切换英文回答）",
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    `Walk me through ${paperRef}${sourceUrl && !arxivId ? ` (${sourceUrl})` : ""}${githubRepo ? ` [Repo: ${githubRepo}]` : ""} in depth, grounding the explanation in both the paper and its code:`,
    cleanUser && cleanUser !== cleanTitle ? `My focus: ${cleanUser}` : "",
    "1. Core bottleneck solved & first-principles breakthrough over prior work;",
    "2. Architecture, key equations, and tensor/algorithmic flow;",
    "3. Code implementation mapping, main SOTA/benchmark results, and limitations;",
    "4. 3 sharp follow-up questions (equations, ablations, or code reproduction).",
    "(Mirror my language in follow-up turns: Chinese for Chinese questions, English for English.)",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 构建真实的 `https://paperswithcode.co` 原生 SPA 路由 URL（彻底废除已失效的 404 `/search?q_meta=...` 路径）：
 * - `mode = "chat"`  -> `https://paperswithcode.co/chat?q=<encodedPrompt>`（触发原生 `hn()` 自动填入并发送）
 * - `mode = "pdf"`   -> `https://paperswithcode.co/pdf/<arxivId_or_catalogId>`（原生 PDF 阅读器 + 划词 AI 对话）
 * - `mode = "paper"` -> `https://paperswithcode.co/papers/<arxivId_or_catalogId>` 或 `/papers?q=<query>`（代码仓与 SOTA 榜单页）
 */
function buildPapersWithCodeUrl({
  query = "",
  title = "",
  sourceUrl = "",
  arxivId = "",
  catalogId = "",
  mode = "paper",
  pwcChatPrompt = "",
  prompt = "",
} = {}) {
  const cleanUrl = String(sourceUrl || "").trim();
  const resolvedArxiv =
    String(arxivId || "").trim() ||
    extractArxivId(query) ||
    extractArxivId(title) ||
    extractArxivId(cleanUrl);
  const routeId = resolvedArxiv || String(catalogId || "").trim();

  if (mode === "chat") {
    const effectivePrompt = String(pwcChatPrompt || prompt || "").trim();
    return effectivePrompt
      ? `${PAPERS_WITH_CODE_ORIGIN}/chat?q=${encodeURIComponent(effectivePrompt)}`
      : `${PAPERS_WITH_CODE_ORIGIN}/chat`;
  }
  if (mode === "pdf") {
    if (routeId) return `${PAPERS_WITH_CODE_ORIGIN}/pdf/${encodeURIComponent(routeId)}`;
  }
  if (/^https?:\/\/(?:www\.)?paperswithcode\.co(?:m)?\/(?:papers?|pdf|chat|methods?|tasks?|datasets?|benchmark)(\/.*)?$/i.test(cleanUrl)) {
    return cleanUrl
      .replace(/^https?:\/\/(?:www\.)?paperswithcode\.com/i, PAPERS_WITH_CODE_ORIGIN)
      .replace(/\/paper\//i, "/papers/");
  }
  if (routeId) {
    return `${PAPERS_WITH_CODE_ORIGIN}/papers/${encodeURIComponent(routeId)}`;
  }
  const effectiveQuery = String(query || title || "").replace(/\s+/g, " ").trim();
  if (!effectiveQuery) return `${PAPERS_WITH_CODE_ORIGIN}/papers`;
  return `${PAPERS_WITH_CODE_ORIGIN}/papers?q=${encodeURIComponent(effectiveQuery)}`;
}

async function defaultFetchText(url, timeoutMs = 2800, maxBytes = 200 * 1024) {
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
 * 后台直连真实 `https://paperswithcode.co/api/v1` + Hugging Face Papers + arXiv + GitHub README，汇总权威论文、代码仓库与全文档案
 */
async function queryPapersWithCodeDossier({
  title = "",
  query = "",
  sourceUrl = "",
  arxivUrl = "",
  githubRepo = "",
  fetchTextFn = defaultFetchText,
} = {}) {
  const initialArxivId =
    extractArxivId(arxivUrl) ||
    extractArxivId(sourceUrl) ||
    extractArxivId(query) ||
    extractArxivId(title);
  const searchTerm = String(query || title || initialArxivId || "").replace(/\s+/g, " ").trim();

  const dossier = {
    catalogId: "",
    arxivId: initialArxivId,
    routeId: initialArxivId,
    officialTitle: String(title || query || "").trim(),
    authors: [],
    conference: "",
    abstract: "",
    fullTextExcerpt: "",
    paperMarkdownExcerpt: "",
    pwcUrl: "",
    pwcPdfUrl: "",
    pwcChatUrl: `${PAPERS_WITH_CODE_ORIGIN}/chat`,
    githubRepo: String(githubRepo || "").trim(),
    githubStars: 0,
    codeRepositoryCount: 0,
    tasks: [],
    relatedPapers: [],
    repoReadmeExcerpt: "",
  };

  if (!searchTerm && !initialArxivId) {
    dossier.pwcUrl = buildPapersWithCodeUrl({ mode: "paper" });
    return dossier;
  }

  // 1) 直连真实 `https://paperswithcode.co/api/v1`（有 arXiv ID 直接查详情 `?include_resources=true`，否则走 `/papers/search`）
  const pwcPrimaryUrl = initialArxivId
    ? `${PAPERS_WITH_CODE_API_V1}/papers/${encodeURIComponent(initialArxivId)}?include_resources=true`
    : `${PAPERS_WITH_CODE_API_V1}/papers/search?q=${encodeURIComponent(searchTerm)}&page_size=4`;
  const hfApiUrl = initialArxivId
    ? `https://huggingface.co/api/papers/${encodeURIComponent(initialArxivId)}`
    : `https://huggingface.co/api/papers/search?q=${encodeURIComponent(searchTerm)}`;
  const arxivApiUrl = initialArxivId
    ? `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(initialArxivId)}`
    : `https://export.arxiv.org/api/query?search_query=ti:${encodeURIComponent(searchTerm)}&max_results=3`;

  const [pwcRaw, hfRaw, arxivRaw] = await Promise.all([
    fetchTextFn(pwcPrimaryUrl, 2600).catch(() => ""),
    fetchTextFn(hfApiUrl, 2400).catch(() => ""),
    fetchTextFn(arxivApiUrl, 2600).catch(() => ""),
  ]);

  const applyPwcPaperDetail = (detailObj) => {
    if (!detailObj || typeof detailObj !== "object") return;
    if (detailObj.id) dossier.catalogId = String(detailObj.id);
    if (detailObj.arxiv_id && !dossier.arxivId) dossier.arxivId = String(detailObj.arxiv_id);
    if (detailObj.title) dossier.officialTitle = String(detailObj.title).trim();
    if (detailObj.abstract && detailObj.abstract.length > dossier.abstract.length) {
      dossier.abstract = String(detailObj.abstract).trim();
    }
    if (detailObj.conference) dossier.conference = String(detailObj.conference).trim();
    if (Array.isArray(detailObj.authors) && detailObj.authors.length > 0) {
      dossier.authors = detailObj.authors
        .map((a) => (typeof a === "string" ? a : a?.name || ""))
        .filter(Boolean)
        .slice(0, 8);
    }
    if (Number(detailObj.code_repository_count) > 0) {
      dossier.codeRepositoryCount = Number(detailObj.code_repository_count);
    }
    if (Array.isArray(detailObj.repositories) && detailObj.repositories.length > 0) {
      const bestRepo =
        detailObj.repositories.find((r) => r?.is_official && r?.url) ||
        detailObj.repositories.find((r) => r?.url);
      if (bestRepo?.url && !dossier.githubRepo) {
        dossier.githubRepo = String(bestRepo.url);
      }
      if (Number(bestRepo?.stars) > 0 && !dossier.githubStars) {
        dossier.githubStars = Number(bestRepo.stars);
      }
    }
    if (Array.isArray(detailObj.tasks)) {
      for (const t of detailObj.tasks.slice(0, 6)) {
        const nm = typeof t === "string" ? t : t?.name || "";
        if (nm && !dossier.tasks.includes(nm)) dossier.tasks.push(nm);
      }
    }
  };

  if (pwcRaw && pwcRaw.trim().startsWith("{")) {
    try {
      const pwcJson = JSON.parse(pwcRaw);
      const searchRows = Array.isArray(pwcJson?.results)
        ? pwcJson.results
        : Array.isArray(pwcJson?.items)
          ? pwcJson.items
          : [];
      if (initialArxivId && (pwcJson.id || pwcJson.arxiv_id || pwcJson.title)) {
        applyPwcPaperDetail(pwcJson);
      } else if (searchRows.length > 0) {
        const top = searchRows[0];
        applyPwcPaperDetail(top);
        for (const rel of searchRows.slice(1, 4)) {
          if (rel?.title) {
            const relRoute = rel.arxiv_id || rel.id || "";
            dossier.relatedPapers.push({
              title: rel.title,
              arxivId: rel.arxiv_id || extractArxivId(rel.url_abs || ""),
              url: relRoute ? `${PAPERS_WITH_CODE_ORIGIN}/papers/${relRoute}` : rel.url_abs || "",
            });
          }
        }
        // 二次补齐 `include_resources=true` 获取官方代码仓链接与完整摘要
        const followId = top.arxiv_id || top.id;
        if (followId) {
          const detailRaw = await fetchTextFn(
            `${PAPERS_WITH_CODE_API_V1}/papers/${encodeURIComponent(String(followId))}?include_resources=true`,
            2000
          ).catch(() => "");
          if (detailRaw && detailRaw.trim().startsWith("{")) {
            applyPwcPaperDetail(JSON.parse(detailRaw));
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
        if (primary.id && !dossier.arxivId) dossier.arxivId = extractArxivId(primary.id) || "";
        if (primary.title && (!dossier.officialTitle || dossier.officialTitle === query)) {
          dossier.officialTitle = primary.title;
        }
        if (primary.summary && primary.summary.length > dossier.abstract.length) dossier.abstract = primary.summary;
        if (!dossier.githubRepo && primary.githubRepo) dossier.githubRepo = String(primary.githubRepo);
        if (!dossier.githubStars && Number(primary.githubStars) > 0) dossier.githubStars = Number(primary.githubStars);
        if (Array.isArray(primary.ai_keywords) && primary.ai_keywords.length > 0) {
          for (const kw of primary.ai_keywords.slice(0, 6)) {
            if (kw && !dossier.tasks.includes(kw)) dossier.tasks.push(kw);
          }
        }
        if (Array.isArray(primary.authors) && dossier.authors.length === 0) {
          dossier.authors = primary.authors
            .map((a) => (typeof a === "string" ? a : a?.name || ""))
            .filter(Boolean)
            .slice(0, 6);
        }
      }
    } catch {}
  }

  if (arxivRaw && arxivRaw.includes("<entry>")) {
    const entries = parseArxivAtomEntries(arxivRaw);
    if (entries[0]) {
      const e0 = entries[0];
      if (!dossier.arxivId && e0.arxivId) dossier.arxivId = e0.arxivId;
      if ((!dossier.officialTitle || dossier.officialTitle === query) && e0.title) dossier.officialTitle = e0.title;
      if (e0.summary && e0.summary.length > dossier.abstract.length) dossier.abstract = e0.summary;
      if (dossier.authors.length === 0 && e0.authors.length > 0) dossier.authors = e0.authors;
    }
    for (const rel of entries.slice(1, 3)) {
      if (rel.title && !dossier.relatedPapers.some((r) => r.title === rel.title)) {
        dossier.relatedPapers.push({
          title: rel.title,
          arxivId: rel.arxivId,
          url: rel.arxivId ? `${PAPERS_WITH_CODE_ORIGIN}/papers/${rel.arxivId}` : rel.url,
        });
      }
    }
  }

  dossier.routeId = dossier.arxivId || dossier.catalogId || "";
  dossier.pwcUrl = buildPapersWithCodeUrl({
    query: searchTerm,
    title: dossier.officialTitle,
    sourceUrl,
    arxivId: dossier.arxivId,
    catalogId: dossier.catalogId,
    mode: "paper",
  });
  dossier.pwcPdfUrl = dossier.routeId
    ? buildPapersWithCodeUrl({
        arxivId: dossier.arxivId,
        catalogId: dossier.catalogId,
        mode: "pdf",
      })
    : "";

  // 并行拉取 `paperswithcode.co` 原生 Markdown 论文正文、关联相关论文（当按 arXiv ID 直查时补齐）与 GitHub 官方代码仓 README 摘录
  const ghMatch = dossier.githubRepo.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)/i);
  const relatedSearchTerm =
    initialArxivId && dossier.relatedPapers.length === 0
      ? String(dossier.officialTitle || searchTerm || "").trim()
      : "";
  const [fullTextMd, rawReadme, relatedRaw] = await Promise.all([
    dossier.routeId
      ? fetchTextFn(
          `${PAPERS_WITH_CODE_API_V1}/research/papers/${encodeURIComponent(dossier.routeId)}/read`,
          2200,
          18000
        ).catch(() => "")
      : Promise.resolve(""),
    ghMatch
      ? fetchTextFn(
          `https://raw.githubusercontent.com/${ghMatch[1]}/${ghMatch[2].replace(/\.git$/i, "")}/HEAD/README.md`,
          1800,
          14000
        ).catch(() => "")
      : Promise.resolve(""),
    relatedSearchTerm
      ? fetchTextFn(
          `${PAPERS_WITH_CODE_API_V1}/papers/search?q=${encodeURIComponent(relatedSearchTerm)}&page_size=4`,
          1800
        ).catch(() => "")
      : Promise.resolve(""),
  ]);

  if (relatedRaw && relatedRaw.trim().startsWith("{")) {
    try {
      const relJson = JSON.parse(relatedRaw);
      const rows = Array.isArray(relJson?.results)
        ? relJson.results
        : Array.isArray(relJson?.items)
          ? relJson.items
          : [];
      for (const rel of rows) {
        if (!rel?.title) continue;
        const relArxiv = rel.arxiv_id || extractArxivId(rel.url_abs || "");
        if (
          (relArxiv && dossier.arxivId && relArxiv === dossier.arxivId) ||
          (rel.id && dossier.catalogId && String(rel.id) === dossier.catalogId) ||
          rel.title === dossier.officialTitle
        ) {
          continue;
        }
        if (!dossier.relatedPapers.some((r) => r.title === rel.title)) {
          const relRoute = relArxiv || rel.id || "";
          dossier.relatedPapers.push({
            title: rel.title,
            arxivId: relArxiv,
            url: relRoute ? `${PAPERS_WITH_CODE_ORIGIN}/papers/${relRoute}` : rel.url_abs || "",
          });
        }
        if (dossier.relatedPapers.length >= 3) break;
      }
    } catch {}
  }

  if (fullTextMd && !fullTextMd.trim().startsWith("{")) {
    const cleanMd = fullTextMd.replace(/\r\n/g, "\n").trim().slice(0, 5500);
    dossier.fullTextExcerpt = cleanMd;
    dossier.paperMarkdownExcerpt = cleanMd;
  }
  if (rawReadme) {
    dossier.repoReadmeExcerpt = rawReadme.replace(/\r\n/g, "\n").trim().slice(0, 2800);
  }

  return dossier;
}

/**
 * 构建学术论文结构化精讲提示词（融合 Papers with Code 实时检索档案、Markdown 全文摘录与官方源码，严格遵循中英提问语言自适应）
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
  const d = dossier && typeof dossier !== "boolean" ? dossier : null;
  const pwcUrl =
    d?.pwcUrl ||
    papersWithCodeUrl ||
    buildPapersWithCodeUrl({
      query,
      title,
      sourceUrl,
      arxivId: d?.arxivId || "",
      catalogId: d?.catalogId || "",
      mode: "paper",
    });
  const effectiveRepo =
    String(d?.githubRepo || githubRepo || "").trim() ||
    (/^https?:\/\/github\.com\//i.test(String(sourceUrl || "").trim()) ? String(sourceUrl).trim() : "");
  const effectiveTitle = String(
    d?.officialTitle || title || query || (attachmentPaths[0] ? path.basename(attachmentPaths[0]) : "Paper")
  ).trim();
  const effectiveAbstract = String(d?.abstract || summary || "").trim();
  const effectiveBodyExcerpt = String(excerpt || d?.fullTextExcerpt || "").trim();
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
      d?.conference ? `发表会议 / 期刊：${d.conference}` : "",
      authorsLine ? `作者：${authorsLine}` : "",
      `Papers with Code 论文页：${pwcUrl}`,
      effectiveRepo
        ? `关联代码仓库：${effectiveRepo}${d?.githubStars ? ` (★ ${d.githubStars})` : ""}`
        : "关联代码仓库：暂未检索到官方开源仓库（请结合算法伪代码与标准模块推演实现）",
      tasksLine ? `核心任务 / 关键词：${tasksLine}` : "",
      sourceName ? `来源：${sourceName}` : "",
      sourceUrl && sourceUrl !== effectiveRepo ? `原文链接：${sourceUrl}` : "",
      effectiveAbstract ? `\n## 论文摘要（Papers with Code / arXiv）\n${effectiveAbstract}` : "",
      relatedLines ? `\n## 相关联论文线索\n${relatedLines}` : "",
      d?.repoReadmeExcerpt ? `\n## 关联代码仓库 README 摘录\n${d.repoReadmeExcerpt}` : "",
      effectiveBodyExcerpt ? `\n## 论文正文摘录\n${effectiveBodyExcerpt.slice(0, 7500)}` : "",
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
    d?.conference ? `Venue: ${d.conference}` : "",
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
    effectiveBodyExcerpt ? `\n## Paper Content Excerpt\n${effectiveBodyExcerpt.slice(0, 7500)}` : "",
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
    arxivId: String(payload.arxivId || "").trim(),
    routeId: String(payload.routeId || payload.arxivId || "").trim(),
    papersWithCodeUrl:
      payload.papersWithCodeUrl ||
      buildPapersWithCodeUrl({
        query: payload.query || "",
        title: payload.title || "",
        sourceUrl: payload.sourceUrl || "",
        arxivId: payload.arxivId || "",
        mode: "paper",
      }),
    pwcChatUrl: String(payload.pwcChatUrl || "").trim(),
    pwcPdfUrl: String(payload.pwcPdfUrl || "").trim(),
    pwcChatPrompt: String(payload.pwcChatPrompt || "").trim(),
    title: String(payload.title || payload.query || "Deep Read").trim(),
    query: String(payload.query || "").trim(),
    sourceUrl: String(payload.sourceUrl || "").trim(),
    githubRepo: String(payload.githubRepo || "").trim(),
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
  PAPERS_WITH_CODE_API_V1,
  PAPERS_WITH_CODE_GITHUB_ORG_URL,
  PWC_OFFICIAL_REPOSITORIES,
  extractArxivId,
  extractAcademicPaperUrl,
  cleanPaperStemFromPath,
  isAcademicPaperItem,
  detectPaperDeepReadIntent,
  verifyDossierMatchesQuery,
  buildPwcNativeChatPrompt,
  buildPapersWithCodeUrl,
  queryPapersWithCodeDossier,
  buildPaperGuidedStudyPrompt,
  buildArticleGuidedSummaryPrompt,
  resolvePaperSignalPath,
  writePaperDeepReadSignal,
  readPaperDeepReadSignal,
};
