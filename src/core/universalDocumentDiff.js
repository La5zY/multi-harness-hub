/**
 * 通用文档、演示文稿（PPT）、表格、文案与代码语义级差异引擎（零外部依赖，纯 Node 实现）
 * - 支持纯 Node 内存级 ZIP/OOXML/ODF 解析（.pptx / .docx / .xlsx / .odp / .odt / .ods / .epub）
 * - 支持 PDF（pdftotext / macOS Quartz PDFKit / 原生流回退）、RTF/DOC（macOS textutil + 纯 Node 回退）、Jupyter Notebook、Markdown、HTML 文案与源码、CSV/TSV、纯文本及各类代码
 * - 支持图片前后可视化双栏对比（PNG / JPG / WEBP / GIF / SVG）
 * - 内置中英文混合（CJK + 英文词粒度）行内高亮差异算法，让文档与文案修改精确到字词而非整段标红
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { findBinary } = require("./cliProcesses");
const rustBridge = require("./rustBridge");

const MAX_ARCHIVE_BYTES = 24 * 1024 * 1024;
const MAX_XML_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_DIFF_LINES_PER_SECTION = 1600;
const RICH_SUMMARY_CACHE = new Map();
const RICH_SUMMARY_CACHE_MAX = 32;

const DOC_PROSE_EXTS = new Set([
  "md", "markdown", "mdx", "txt", "text", "rst", "adoc", "org", "tex", "rtf", "html", "htm",
]);
const RICH_DOC_BINARY_EXTS = new Set([
  "docx", "doc", "odt", "pages", "pdf", "epub", "rtf",
]);
const DECK_EXTS = new Set(["pptx", "ppt", "odp", "key"]);
const SHEET_EXTS = new Set(["xlsx", "xls", "ods", "numbers", "csv", "tsv"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "svg"]);
const ARCHIVE_EXTS = new Set(["zip", "vsix", "jar", "war", "whl", "apk", "ipa", "sketch", "fig", "tar", "gz", "tgz"]);
const DB_EXTS = new Set(["sqlite", "sqlite3", "db", "vscdb"]);
const MEDIA_AV_EXTS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "mp4", "mov", "webm", "mkv", "avi"]);

const FORMAT_BADGE_MAP = {
  pptx: "PPTX",
  ppt: "PPT",
  odp: "ODP",
  key: "KEY",
  docx: "DOCX",
  doc: "DOC",
  odt: "ODT",
  pages: "PAGES",
  rtf: "RTF",
  pdf: "PDF",
  epub: "EPUB",
  xlsx: "XLSX",
  xls: "XLS",
  ods: "ODS",
  numbers: "NUM",
  csv: "CSV",
  tsv: "TSV",
  md: "MD",
  markdown: "MD",
  mdx: "MDX",
  txt: "TXT",
  html: "HTML",
  htm: "HTML",
  ipynb: "IPYNB",
  png: "PNG",
  jpg: "JPG",
  jpeg: "JPG",
  webp: "WEBP",
  gif: "GIF",
  svg: "SVG",
  bmp: "BMP",
  zip: "ZIP",
  vsix: "VSIX",
  jar: "JAR",
  whl: "WHL",
  sqlite: "SQLITE",
  sqlite3: "SQLITE",
  db: "DB",
  vscdb: "DB",
  json: "JSON",
  mp3: "AUDIO",
  wav: "WAV",
  m4a: "AUDIO",
  flac: "FLAC",
  mp4: "VIDEO",
  mov: "VIDEO",
  webm: "VIDEO",
  wasm: "WASM",
  woff2: "FONT",
  ttf: "FONT",
};

const IMAGE_MIME_MAP = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

// 按扩展名统一归类工作区文件：文档·文案（doc）、PPT·表格（deck）、图像（media）、代码（code）
function classifyChangeFile(filePath) {
  const ext = path.extname(String(filePath || "")).replace(/^\./, "").toLowerCase();
  const formatBadge = FORMAT_BADGE_MAP[ext] || "";
  if (DECK_EXTS.has(ext)) {
    return {
      ext,
      category: "deck",
      subKind: "presentation",
      formatBadge,
      isRichBinary: ext === "pptx" || ext === "odp" || ext === "ppt" || ext === "key",
      isProseText: false,
      isImage: false,
      unit: "slides",
    };
  }
  if (SHEET_EXTS.has(ext)) {
    return {
      ext,
      category: "deck",
      subKind: "spreadsheet",
      formatBadge,
      isRichBinary: ext === "xlsx" || ext === "xls" || ext === "ods" || ext === "numbers",
      isProseText: ext === "csv" || ext === "tsv",
      isImage: false,
      unit: "rows",
    };
  }
  if (RICH_DOC_BINARY_EXTS.has(ext)) {
    return {
      ext,
      category: "doc",
      subKind: ext === "pdf" ? "pdf" : "word",
      formatBadge,
      isRichBinary: true,
      isProseText: false,
      isImage: false,
      unit: ext === "pdf" ? "pages" : "blocks",
    };
  }
  if (DOC_PROSE_EXTS.has(ext)) {
    return {
      ext,
      category: "doc",
      subKind: ext === "html" || ext === "htm" ? "html" : ext === "md" || ext === "markdown" || ext === "mdx" ? "markdown" : "prose",
      formatBadge,
      isRichBinary: false,
      isProseText: true,
      isImage: false,
      unit: "lines",
    };
  }
  if (IMAGE_EXTS.has(ext)) {
    return {
      ext,
      category: "media",
      subKind: ext === "svg" ? "svg" : "image",
      formatBadge,
      isRichBinary: ext !== "svg",
      isProseText: ext === "svg",
      isImage: true,
      unit: "binary",
    };
  }
  if (DB_EXTS.has(ext)) {
    return {
      ext,
      category: "deck",
      subKind: "database",
      formatBadge: formatBadge || "DB",
      isRichBinary: true,
      isProseText: false,
      isImage: false,
      unit: "rows",
    };
  }
  if (ARCHIVE_EXTS.has(ext)) {
    return {
      ext,
      category: "doc",
      subKind: "archive",
      formatBadge: formatBadge || ext.toUpperCase(),
      isRichBinary: true,
      isProseText: false,
      isImage: false,
      unit: "entries",
    };
  }
  if (MEDIA_AV_EXTS.has(ext)) {
    return {
      ext,
      category: "media",
      subKind: "av",
      formatBadge: formatBadge || ext.toUpperCase(),
      isRichBinary: true,
      isProseText: false,
      isImage: false,
      unit: "meta",
    };
  }
  return {
    ext,
    category: "code",
    subKind: ext === "ipynb" ? "notebook" : "code",
    formatBadge: ext === "ipynb" ? "IPYNB" : "",
    isRichBinary: false,
    isProseText: false,
    isImage: false,
    unit: ext === "ipynb" ? "blocks" : "lines",
  };
}

// ---------------------------------------------------------------------------
// 1. 纯 Node 内存级 ZIP 解析器（无需 unzip / 外部包，带防 Zip Bomb 限额）
// ---------------------------------------------------------------------------
// 优先走 Rust `libz` 零拷贝 Buffer 解压通道（适用于 PPTX / DOCX / XLSX / ODF / EPUB 全部 XML/XHTML 条目）
function readZipTextEntriesFromBuffer(buf, filterFn = null) {
  const nativeMap = rustBridge.extractZipXmlEntriesFromBuffer(buf);
  if (nativeMap && typeof nativeMap === "object") {
    const out = new Map();
    for (const [name, xmlStr] of Object.entries(nativeMap)) {
      if (filterFn && !filterFn(name)) continue;
      out.set(name, Buffer.from(String(xmlStr || ""), "utf8"));
    }
    return out;
  }
  return readZipEntriesFromBuffer(buf, filterFn);
}

function readZipEntriesFromBuffer(buf, filterFn = null) {
  const out = new Map();
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.length > MAX_ARCHIVE_BYTES) return out;

  // 从尾部向前寻找 End of Central Directory (0x06054b50)
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return out;

  const entryCount = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (cdOffset >= buf.length) return out;

  let pos = cdOffset;
  let totalInflated = 0;
  const maxEntries = Math.min(entryCount, 600);

  for (let i = 0; i < maxEntries && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) break;

    const name = buf.subarray(nameStart, nameEnd).toString("utf8");
    pos = nameEnd + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (filterFn && !filterFn(name)) continue;
    const remainingBudget = MAX_ARCHIVE_BYTES - totalInflated;
    if (remainingBudget <= 0) break;
    const entryCap = Math.min(MAX_XML_ENTRY_BYTES, remainingBudget);
    if (uncompSize > entryCap || compSize > MAX_ARCHIVE_BYTES) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    try {
      let inflated = null;
      if (method === 0) {
        if (rawSlice.length > entryCap) continue;
        inflated = rawSlice;
      } else if (method === 8) {
        inflated = zlib.inflateRawSync(rawSlice, { maxOutputLength: entryCap });
      }
      if (inflated) {
        totalInflated += inflated.length;
        out.set(name, inflated);
      }
    } catch {
      // 跳过损坏、超出剩余解压配额或加密条目
    }
  }
  return out;
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    });
}

function normalizeExtractedLine(str) {
  return String(str || "")
    .replace(/\u00a0/g, " ")
    .replace(/[\t ]+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// 2. 各文档格式结构化段落提取器（PPTX / DOCX / XLSX / ODF / PDF / RTF / HTML / MD / IPYNB）
// ---------------------------------------------------------------------------
function extractPptxParagraphsFromXml(xmlText) {
  const lines = [];
  const pMatches = String(xmlText || "").match(/<a:p\b[\s\S]*?<\/a:p>/g) || [];
  for (const pXml of pMatches) {
    const withBreaks = pXml.replace(/<a:br\b[^>]*\/>/g, "\n");
    const runs = [];
    const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let m;
    while ((m = tRe.exec(withBreaks)) !== null) {
      runs.push(decodeXmlEntities(m[1]));
    }
    const joined = normalizeExtractedLine(runs.join(""));
    if (joined) lines.push(joined);
  }
  return lines;
}

function extractPptxSections(buf) {
  const entries = readZipTextEntriesFromBuffer(
    buf,
    (name) => /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/i.test(name)
  );
  const slideKeys = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = parseInt(a.match(/(\d+)\.xml$/i)?.[1] || "0", 10);
      const nb = parseInt(b.match(/(\d+)\.xml$/i)?.[1] || "0", 10);
      return na - nb;
    });

  const sections = [];
  for (const key of slideKeys) {
    const num = parseInt(key.match(/(\d+)\.xml$/i)?.[1] || "0", 10);
    const xml = entries.get(key)?.toString("utf8") || "";
    const lines = extractPptxParagraphsFromXml(xml);

    const noteKey = `ppt/notesSlides/notesSlide${num}.xml`;
    if (entries.has(noteKey)) {
      const noteLines = extractPptxParagraphsFromXml(entries.get(noteKey).toString("utf8")).filter(
        (l) => !/^\d+$/.test(l)
      );
      for (const nl of noteLines) {
        lines.push(`[备注] ${nl}`);
      }
    }

    const firstHeading = lines[0] ? lines[0].slice(0, 42) : "";
    const title = firstHeading ? `Slide ${num} · ${firstHeading}` : `Slide ${num}`;
    sections.push({
      id: `slide-${num}`,
      title,
      lines: lines.length ? lines : ["(空幻灯片)"],
    });
  }
  return sections;
}

function extractDocxParagraphText(pXml) {
  const replaced = String(pXml || "")
    .replace(/<w:tab\b[^>]*\/>/g, "  ")
    .replace(/<w:br\b[^>]*\/>/g, "\n");
  const runs = [];
  const tRe = /<w:(?:t|delText)\b[^>]*>([\s\S]*?)<\/w:(?:t|delText)>/g;
  let m;
  while ((m = tRe.exec(replaced)) !== null) {
    runs.push(decodeXmlEntities(m[1]));
  }
  return normalizeExtractedLine(runs.join(""));
}

function extractDocxSections(buf) {
  const entries = readZipTextEntriesFromBuffer(
    buf,
    (name) => name === "word/document.xml" || name === "word/comments.xml" || name === "word/footnotes.xml"
  );
  const docXml = entries.get("word/document.xml")?.toString("utf8") || "";
  if (!docXml) return [];

  const bodyMatch = docXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  // 将表格替换为紧凑占位行，同时保留段落与标题层级
  const tokens = [];
  const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let m;
  while ((m = blockRe.exec(bodyXml)) !== null) {
    const chunk = m[0];
    if (chunk.startsWith("<w:tbl")) {
      const rows = chunk.match(/<w:tr\b[\s\S]*?<\/w:tr>/g) || [];
      for (const tr of rows) {
        const cells = tr.match(/<w:tc\b[\s\S]*?<\/w:tc>/g) || [];
        const cellTexts = cells.map((tc) => {
          const ps = tc.match(/<w:p\b[\s\S]*?<\/w:p>/g) || [];
          return ps.map(extractDocxParagraphText).filter(Boolean).join(" / ");
        });
        if (cellTexts.some(Boolean)) {
          tokens.push({ kind: "table", text: `| ${cellTexts.join(" | ")} |` });
        }
      }
    } else {
      const styleM = chunk.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
      const style = String(styleM?.[1] || "");
      const text = extractDocxParagraphText(chunk);
      if (!text) continue;
      const isHeading = /^(?:Heading|Title|Subtitle|\u6807\u9898)/i.test(style);
      tokens.push({ kind: isHeading ? "heading" : "para", style, text });
    }
  }

  const sections = [];
  let cur = { id: "doc-0", title: "正文", lines: [] };
  for (const tk of tokens) {
    if (tk.kind === "heading") {
      if (cur.lines.length > 0) sections.push(cur);
      cur = {
        id: `sec-${sections.length + 1}`,
        title: tk.text.slice(0, 64),
        lines: [tk.text],
      };
    } else {
      cur.lines.push(tk.text);
    }
  }
  if (cur.lines.length > 0) sections.push(cur);

  // 如果存在批注，追加到末尾独立分区
  const commentsXml = entries.get("word/comments.xml")?.toString("utf8") || "";
  if (commentsXml) {
    const commentLines = [];
    const cRe = /<w:comment\b[^>]*>([\s\S]*?)<\/w:comment>/g;
    let cm;
    while ((cm = cRe.exec(commentsXml)) !== null) {
      const author = cm[0].match(/w:author="([^"]+)"/)?.[1] || "";
      const txt = (cm[1].match(/<w:p\b[\s\S]*?<\/w:p>/g) || [])
        .map(extractDocxParagraphText)
        .filter(Boolean)
        .join(" ");
      if (txt) commentLines.push(author ? `[批注 · ${decodeXmlEntities(author)}] ${txt}` : `[批注] ${txt}`);
    }
    if (commentLines.length > 0) {
      sections.push({ id: "comments", title: "批注", lines: commentLines });
    }
  }

  return sections;
}

function extractXlsxSections(buf) {
  const entries = readZipTextEntriesFromBuffer(
    buf,
    (name) =>
      name === "xl/workbook.xml" ||
      name === "xl/sharedStrings.xml" ||
      /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)
  );

  // 解析共享字符串表
  const sharedStrings = [];
  const ssXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") || "";
  if (ssXml) {
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let sm;
    while ((sm = siRe.exec(ssXml)) !== null) {
      const ts = [];
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tm;
      while ((tm = tRe.exec(sm[1])) !== null) ts.push(decodeXmlEntities(tm[1]));
      sharedStrings.push(normalizeExtractedLine(ts.join("")));
    }
  }

  // 解析工作表名称
  const sheetNames = [];
  const wbXml = entries.get("xl/workbook.xml")?.toString("utf8") || "";
  if (wbXml) {
    const shRe = /<sheet\b[^>]*name="([^"]+)"/g;
    let shm;
    while ((shm = shRe.exec(wbXml)) !== null) {
      sheetNames.push(decodeXmlEntities(shm[1]));
    }
  }

  const sheetKeys = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = parseInt(a.match(/(\d+)\.xml$/i)?.[1] || "0", 10);
      const nb = parseInt(b.match(/(\d+)\.xml$/i)?.[1] || "0", 10);
      return na - nb;
    });

  const sections = [];
  sheetKeys.forEach((key, idx) => {
    const xml = entries.get(key)?.toString("utf8") || "";
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml)) !== null) {
      if (rows.length >= 600) break;
      const rAttr = rm[0].match(/\br="(\d+)"/)?.[1] || String(rows.length + 1);
      const cells = [];
      const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm;
      while ((cm = cRe.exec(rm[1])) !== null) {
        const attrs = cm[1] || "";
        const inner = cm[2] || "";
        const type = attrs.match(/\bt="([^"]+)"/)?.[1] || "";
        let val = "";
        if (type === "s") {
          const idxStr = inner.match(/<v>([^<]*)<\/v>/)?.[1];
          const si = parseInt(idxStr || "", 10);
          val = Number.isFinite(si) && sharedStrings[si] !== undefined ? sharedStrings[si] : "";
        } else if (type === "inlineStr") {
          const ts = [];
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm;
          while ((tm = tRe.exec(inner)) !== null) ts.push(decodeXmlEntities(tm[1]));
          val = normalizeExtractedLine(ts.join(""));
        } else {
          val = normalizeExtractedLine(decodeXmlEntities(inner.match(/<v>([^<]*)<\/v>/)?.[1] || ""));
        }
        if (val) {
          const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1] || "";
          cells.push(ref ? `${ref}: ${val}` : val);
        }
      }
      if (cells.length > 0) {
        rows.push(`Row ${rAttr} | ${cells.join(" | ")}`);
      }
    }
    const sName = sheetNames[idx] || `Sheet ${idx + 1}`;
    sections.push({
      id: `sheet-${idx + 1}`,
      title: `Sheet · ${sName}`,
      lines: rows.length ? rows : ["(空工作表)"],
    });
  });

  return sections;
}

function extractOdfSections(buf, ext) {
  const entries = readZipTextEntriesFromBuffer(buf, (name) => name === "content.xml");
  const xml = entries.get("content.xml")?.toString("utf8") || "";
  if (!xml) return [];

  const stripXml = (chunk) =>
    normalizeExtractedLine(decodeXmlEntities(String(chunk || "").replace(/<[^>]+>/g, " ")));

  if (ext === "odp") {
    const pages = xml.match(/<draw:page\b[\s\S]*?<\/draw:page>/g) || [];
    return pages.map((pg, idx) => {
      const ps = pg.match(/<text:p\b[\s\S]*?<\/text:p>/g) || [];
      const lines = ps.map(stripXml).filter(Boolean);
      return {
        id: `slide-${idx + 1}`,
        title: lines[0] ? `Slide ${idx + 1} · ${lines[0].slice(0, 42)}` : `Slide ${idx + 1}`,
        lines: lines.length ? lines : ["(空幻灯片)"],
      };
    });
  }

  if (ext === "ods") {
    const tables = xml.match(/<table:table\b[\s\S]*?<\/table:table>/g) || [];
    return tables.map((tbl, idx) => {
      const name = decodeXmlEntities(tbl.match(/table:name="([^"]+)"/)?.[1] || `Sheet ${idx + 1}`);
      const trs = tbl.match(/<table:table-row\b[\s\S]*?<\/table:table-row>/g) || [];
      const lines = [];
      for (const tr of trs.slice(0, 500)) {
        const tcs = tr.match(/<table:table-cell\b[\s\S]*?<\/table:table-cell>/g) || [];
        const vals = tcs.map(stripXml).filter(Boolean);
        if (vals.length) lines.push(vals.join(" | "));
      }
      return { id: `sheet-${idx + 1}`, title: `Sheet · ${name}`, lines: lines.length ? lines : ["(空工作表)"] };
    });
  }

  // .odt
  const blocks = xml.match(/<text:(?:h|p)\b[\s\S]*?<\/text:(?:h|p)>/g) || [];
  const sections = [];
  let cur = { id: "doc-0", title: "正文", lines: [] };
  for (const b of blocks) {
    const txt = stripXml(b);
    if (!txt) continue;
    if (b.startsWith("<text:h")) {
      if (cur.lines.length) sections.push(cur);
      cur = { id: `sec-${sections.length + 1}`, title: txt.slice(0, 64), lines: [txt] };
    } else {
      cur.lines.push(txt);
    }
  }
  if (cur.lines.length) sections.push(cur);
  return sections;
}

function extractIpynbSections(text) {
  try {
    const nb = JSON.parse(String(text || "{}"));
    const cells = Array.isArray(nb.cells) ? nb.cells : [];
    return cells.map((cell, idx) => {
      const kind = cell.cell_type === "markdown" ? "Markdown" : cell.cell_type === "code" ? "Code" : "Raw";
      const src = Array.isArray(cell.source) ? cell.source.join("") : String(cell.source || "");
      const lines = src.replace(/\r\n/g, "\n").split("\n");
      const firstNonEmpty = lines.find((l) => l.trim()) || "";
      const head = firstNonEmpty.replace(/^#+\s*/, "").slice(0, 42);
      return {
        id: `cell-${idx + 1}`,
        title: head ? `Cell ${idx + 1} [${kind}] · ${head}` : `Cell ${idx + 1} [${kind}]`,
        lines,
      };
    });
  } catch {
    return [{ id: "file", title: "Notebook", lines: String(text || "").split(/\r?\n/) }];
  }
}

function extractMarkdownSections(text) {
  const rawLines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const sections = [];
  let cur = { id: "md-0", title: "正文 / 导语", lines: [], startLine: 1 };
  let inFence = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (/^\s*```/.test(line)) inFence = !inFence;
    const hMatch = !inFence ? line.match(/^(#{1,4})\s+(.+?)\s*#*$/) : null;
    if (hMatch) {
      if (cur.lines.length > 0) sections.push(cur);
      cur = {
        id: `md-${sections.length + 1}`,
        title: hMatch[2].trim().slice(0, 64),
        lines: [line],
        startLine: i + 1,
      };
    } else {
      cur.lines.push(line);
    }
  }
  if (cur.lines.length > 0) sections.push(cur);
  if (sections.length === 1 && sections[0].title === "正文 / 导语") {
    sections[0].title = "文档正文";
  }
  return sections;
}

function extractHtmlProseSections(htmlText) {
  const cleaned = String(htmlText || "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  // 识别 HTML 幻灯片（<section class="slide">）或常规标题块
  const slideBlocks = cleaned.match(/<section\b[^>]*>[\s\S]*?<\/section>/gi);
  const extractBlocks = (fragment) => {
    const out = [];
    const blockRe = /<(h[1-6]|p|li|th|td|blockquote|figcaption|dt|dd|title)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = blockRe.exec(fragment)) !== null) {
      const tag = m[1].toLowerCase();
      const txt = normalizeExtractedLine(decodeXmlEntities(m[2].replace(/<[^>]+>/g, " ")));
      if (!txt) continue;
      out.push({ isHeading: /^h[1-6]$|^title$/.test(tag), text: txt });
    }
    if (out.length === 0) {
      const fallback = decodeXmlEntities(fragment.replace(/<[^>]+>/g, "\n"))
        .split(/\r?\n/)
        .map(normalizeExtractedLine)
        .filter(Boolean);
      for (const l of fallback) out.push({ isHeading: false, text: l });
    }
    return out;
  };

  if (slideBlocks && slideBlocks.length >= 2) {
    return slideBlocks
      .map((blk, idx) => {
        const items = extractBlocks(blk);
        const lines = items.map((x) => x.text);
        if (!lines.length) return null;
        return {
          id: `html-sec-${idx + 1}`,
          title: `Section ${idx + 1} · ${lines[0].slice(0, 44)}`,
          lines,
        };
      })
      .filter(Boolean);
  }

  const items = extractBlocks(cleaned);
  const sections = [];
  let cur = { id: "html-0", title: "页面文案", lines: [] };
  for (const it of items) {
    if (it.isHeading) {
      if (cur.lines.length) sections.push(cur);
      cur = { id: `html-${sections.length + 1}`, title: it.text.slice(0, 64), lines: [it.text] };
    } else {
      cur.lines.push(it.text);
    }
  }
  if (cur.lines.length) sections.push(cur);
  return sections;
}

function stripRtfBasic(rtfText) {
  const s = String(rtfText || "")
    .replace(/\{\\\*[^{}]*\}/g, "")
    .replace(/\\par[d]?/g, "\n")
    .replace(/\\line\b/g, "\n")
    .replace(/\\tab\b/g, "  ")
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, d) => {
      let code = parseInt(d, 10);
      if (code < 0) code += 65536;
      return String.fromCharCode(code);
    })
    .replace(/\\[a-zA-Z]+-?\d*\s?/g, "")
    .replace(/[{}]/g, "");
  return s
    .split(/\r?\n/)
    .map(normalizeExtractedLine)
    .filter(Boolean);
}

function extractViaTempFileHelper(buf, ext, runner) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-docdiff-"));
  const tmpFile = path.join(tmpDir, `sample.${ext}`);
  try {
    fs.writeFileSync(tmpFile, buf);
    return runner(tmpFile);
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

function extractPdfSectionsFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_ARCHIVE_BYTES) return [];

  // 1) 优先使用 pdftotext（极速且自动分页 \f）
  const pdftotext = findBinary("pdftotext");
  if (pdftotext) {
    const text = extractViaTempFileHelper(buf, "pdf", (tmpFile) =>
      execFileSync(pdftotext, ["-layout", tmpFile, "-"], {
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
    );
    if (typeof text === "string" && text.trim()) {
      const pages = text.split("\f").filter((p) => p.trim());
      return pages.map((pg, idx) => ({
        id: `page-${idx + 1}`,
        title: `Page ${idx + 1}`,
        lines: pg
          .replace(/\r\n/g, "\n")
          .split("\n")
          .map((l) => l.replace(/\s+$/g, ""))
          .filter((l) => l.trim().length > 0),
      }));
    }
  }

  // 2) macOS 原生 Quartz PDFKit（零额外安装，中文 PDF 准确提取）
  if (process.platform === "darwin") {
    const py = findBinary("python3");
    if (py) {
      const rawJson = extractViaTempFileHelper(buf, "pdf", (tmpFile) =>
        execFileSync(
          py,
          [
            "-c",
            "import sys, json, Quartz; url = Quartz.NSURL.fileURLWithPath_(sys.argv[1]); doc = Quartz.PDFDocument.alloc().initWithURL_(url); out = [str(doc.pageAtIndex_(i).string() or '') for i in range(min(doc.pageCount(), 120))] if doc else []; print(json.dumps(out))",
            tmpFile,
          ],
          {
            encoding: "utf8",
            timeout: 5000,
            maxBuffer: 4 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
          }
        )
      );
      if (rawJson) {
        try {
          const pages = JSON.parse(rawJson);
          if (Array.isArray(pages) && pages.some((p) => String(p || "").trim())) {
            return pages.map((pg, idx) => ({
              id: `page-${idx + 1}`,
              title: `Page ${idx + 1}`,
              lines: String(pg || "")
                .replace(/\r\n/g, "\n")
                .split("\n")
                .map(normalizeExtractedLine)
                .filter(Boolean),
            }));
          }
        } catch {}
      }
    }
  }

  // 3) 纯 Node 回退：扫描简单 PDF 文本流
  const latin = buf.toString("latin1");
  const lines = [];
  const tjRe = /\(([^()\\]{2,200})\)\s*Tj/g;
  let m;
  while ((m = tjRe.exec(latin)) !== null && lines.length < 400) {
    const clean = normalizeExtractedLine(m[1]);
    if (clean) lines.push(clean);
  }
  return lines.length ? [{ id: "page-1", title: "PDF 内容", lines }] : [];
}

function extractTextutilSectionsFromBuffer(buf, ext) {
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/textutil")) {
    const txt = extractViaTempFileHelper(buf, ext, (tmpFile) =>
      execFileSync("/usr/bin/textutil", ["-convert", "txt", "-stdout", tmpFile], {
        encoding: "utf8",
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
    );
    if (typeof txt === "string" && txt.trim()) {
      const lines = txt
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map(normalizeExtractedLine)
        .filter(Boolean);
      return [{ id: "doc-0", title: "文档正文", lines }];
    }
  }
  if (ext === "rtf") {
    return [{ id: "doc-0", title: "文档正文", lines: stripRtfBasic(buf.toString("utf8")) }];
  }
  return [];
}

function extractEpubSections(buf) {
  const entries = readZipTextEntriesFromBuffer(
    buf,
    (name) => /\.(?:xhtml|html|htm|opf)$/i.test(name)
  );
  const sections = [];
  for (const [name, contentBuf] of entries.entries()) {
    if (/\.opf$/i.test(name)) {
      const xml = contentBuf.toString("utf8");
      const metaLines = [];
      for (const tag of ["title", "creator", "language", "publisher", "date"]) {
        const m = new RegExp(`<dc:${tag}[^>]*>([\\s\\S]*?)<\\/dc:${tag}>`, "i").exec(xml);
        if (m && m[1]) metaLines.push(`${tag}: ${normalizeExtractedLine(decodeXmlEntities(m[1]))}`);
      }
      if (metaLines.length) {
        sections.unshift({ id: "epub-meta", title: "EPUB 元数据", lines: metaLines });
      }
      continue;
    }
    const html = contentBuf.toString("utf8");
    const stripped = decodeXmlEntities(
      html
        .replace(/<script\b[\s\S]*?<\/script>/gi, "")
        .replace(/<style\b[\s\S]*?<\/style>/gi, "")
        .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article)>/gi, "\n")
        .replace(/<br\b[^>]*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
    );
    const lines = stripped
      .split(/\r?\n/)
      .map(normalizeExtractedLine)
      .filter(Boolean);
    if (lines.length) {
      sections.push({
        id: `epub-${sections.length + 1}`,
        title: `${path.basename(name)} · ${lines[0].slice(0, 36)}`,
        lines,
      });
    }
  }
  return sections;
}

function isZipMagicBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05) &&
    (buf[3] === 0x04 || buf[3] === 0x06)
  );
}

function extractZipManifestSections(buf, filePath) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return [];
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return [];
  const entryCount = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (cdOffset >= buf.length) return [];

  let pos = cdOffset;
  const manifestLines = [];
  const maxEntries = Math.min(entryCount, 800);
  for (let i = 0; i < maxEntries && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const crc32 = buf.readUInt32LE(pos + 16).toString(16).padStart(8, "0");
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) break;
    const name = buf.subarray(nameStart, nameEnd).toString("utf8");
    pos = nameEnd + extraLen + commentLen;
    if (!name.endsWith("/")) {
      manifestLines.push(`${name}  (${uncompSize} B · crc:${crc32})`);
    }
  }
  manifestLines.sort((a, b) => a.localeCompare(b));

  const sections = [
    {
      id: "zip-manifest",
      title: `${path.basename(filePath || "Archive")} · 内部文件清单 (${manifestLines.length})`,
      lines: manifestLines.length ? manifestLines : ["(空归档包)"],
    },
  ];

  // 提取包内核心元数据文件（如 package.json / orca-plugin.json / extension.vsixmanifest）
  const metaEntries = readZipEntriesFromBuffer(buf, (name) =>
    /(?:^|\/)(?:package\.json|orca-plugin\.json|manifest\.json|extension\.vsixmanifest|Document\.iwa|Metadata\/Properties\.plist)$/i.test(
      name
    )
  );
  for (const [mName, mBuf] of metaEntries.entries()) {
    if (!mBuf.subarray(0, 512).includes(0)) {
      const lines = mBuf
        .toString("utf8")
        .replace(/\r\n/g, "\n")
        .split("\n")
        .slice(0, 160);
      sections.push({
        id: `zip-meta-${mName}`,
        title: `清单配置 · ${mName}`,
        lines,
      });
    }
  }
  return sections;
}

function isSqliteMagicBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 16 && buf.subarray(0, 15).toString("ascii") === "SQLite format 3";
}

function extractSqliteSectionsFromBuffer(buf, ext = "sqlite") {
  const sections = extractViaTempFileHelper(buf, ext, (tmpFile) => {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(tmpFile, { readOnly: true });
    try {
      const tables = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      const out = [];
      for (const tbl of tables.slice(0, 40)) {
        const safeName = String(tbl.name || "").replace(/"/g, '""');
        let count = 0;
        try {
          const row = db.prepare(`SELECT COUNT(*) AS c FROM "${safeName}"`).get();
          count = Number(row?.c) || 0;
        } catch {}
        const lines = [
          `记录总数: ${count}`,
          ...(tbl.sql ? [`表结构: ${String(tbl.sql).replace(/\s+/g, " ").trim()}`] : []),
        ];
        try {
          const sampleRows = db.prepare(`SELECT * FROM "${safeName}" LIMIT 8`).all();
          sampleRows.forEach((r, idx) => {
            lines.push(`Row ${idx + 1}: ${JSON.stringify(r).slice(0, 260)}`);
          });
        } catch {}
        out.push({
          id: `table-${tbl.name}`,
          title: `数据表 · ${tbl.name} (${count} rows)`,
          lines,
        });
      }
      return out;
    } finally {
      db.close();
    }
  });
  return Array.isArray(sections) && sections.length ? sections : [];
}

function detectBinaryMagicLabel(buf, ext = "") {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return ext ? ext.toUpperCase() : "Binary";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.length >= 12 && buf.subarray(8, 12).toString("ascii") === "WAVE") {
    return "WAV PCM Audio";
  }
  if (buf.subarray(0, 3).toString("ascii") === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return "MP3 Audio";
  }
  if (buf.subarray(0, 4).toString("ascii") === "fLaC") return "FLAC Lossless Audio";
  if (buf.subarray(0, 4).toString("ascii") === "OggS") return "OGG Media Container";
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    return `ISO Media / MP4 (${buf.subarray(8, 12).toString("ascii").trim()})`;
  }
  if (buf[0] === 0x00 && buf.subarray(1, 4).toString("ascii") === "asm") return "WebAssembly Binary (.wasm)";
  if (buf[0] === 0x1f && buf[1] === 0x8b) return "GZIP Compressed Stream";
  if (buf.subarray(0, 4).toString("ascii") === "wOF2") return "WOFF2 Web Font";
  if (buf.subarray(0, 4).toString("ascii") === "OTTO" || (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00)) {
    return "OpenType / TrueType Font";
  }
  if (buf.subarray(0, 4).toString("ascii") === "PAR1") return "Apache Parquet Columnar Data";
  return ext ? `${ext.toUpperCase()} Binary` : "Binary Artifact";
}

function extractBinaryFingerprintSections(buf, filePath) {
  const ext = path.extname(String(filePath || "")).replace(/^\./, "").toLowerCase();
  const sig = detectBinaryMagicLabel(buf, ext);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const lines = [
    `文件类型签名: ${sig}`,
    `字节大小: ${buf.length.toLocaleString("en-US")} B (${(buf.length / 1024).toFixed(2)} KB)`,
    `SHA-256 指纹: ${sha256}`,
  ];
  // WAV 音频头采样率/声道/时长精确解析
  if (sig === "WAV PCM Audio" && buf.length >= 44) {
    try {
      const channels = buf.readUInt16LE(22);
      const sampleRate = buf.readUInt32LE(24);
      const byteRate = buf.readUInt32LE(28);
      const bitsPerSample = buf.readUInt16LE(34);
      const durationSec = byteRate > 0 ? ((buf.length - 44) / byteRate).toFixed(2) : "0";
      lines.push(`音频规格: ${sampleRate} Hz · ${channels} ch · ${bitsPerSample}-bit · 约 ${durationSec}s`);
    } catch {}
  }
  // 提取可打印元数据字符串片段（过滤短噪点）
  const sampleSlice = buf.subarray(0, Math.min(buf.length, 65536)).toString("latin1");
  const strings = [];
  const strRe = /[A-Za-z0-9_./:@-]{6,96}/g;
  let m;
  while ((m = strRe.exec(sampleSlice)) !== null && strings.length < 28) {
    const val = m[0].trim();
    if (val && !strings.includes(val)) strings.push(val);
  }
  if (strings.length) {
    lines.push("--- 内嵌可读标识 / 元数据片段 ---");
    for (const st of strings) lines.push(st);
  }
  return [{ id: "binary-fingerprint", title: `${path.basename(filePath || "Binary")} · ${sig}`, lines }];
}

function extractCsvSections(text, ext, filePath) {
  const sep = ext === "tsv" ? "\t" : ",";
  const rawLines = String(text || "").replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
  if (!rawLines.length) return [{ id: "csv-0", title: path.basename(filePath || "Sheet"), lines: ["(空表格)"] }];
  const splitRow = (rowStr) => {
    const cells = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < rowStr.length; i++) {
      const ch = rowStr[i];
      if (ch === '"') {
        if (inQuotes && rowStr[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sep && !inQuotes) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };
  const headers = splitRow(rawLines[0]);
  const formatted = [`表头 (${headers.length} 列): ${headers.join(" | ")}`];
  for (let r = 1; r < Math.min(rawLines.length, MAX_DIFF_LINES_PER_SECTION); r++) {
    const vals = splitRow(rawLines[r]);
    const pairs = vals.map((v, idx) => `${headers[idx] || `Col${idx + 1}`}: ${v}`);
    formatted.push(`Row ${r} · ${pairs.join(" | ")}`);
  }
  return [{ id: "csv-sheet", title: `${path.basename(filePath || "Table")} (${Math.max(0, rawLines.length - 1)} rows)`, lines: formatted }];
}

function extractDocumentSectionsFromBuffer(buf, filePath, { preferRawSource = false } = {}) {
  const cls = classifyChangeFile(filePath);
  if (!Buffer.isBuffer(buf) || buf.length === 0) return [];

  if (cls.ext === "pptx") return extractPptxSections(buf);
  if (cls.ext === "docx") return extractDocxSections(buf);
  if (cls.ext === "xlsx") return extractXlsxSections(buf);
  if (cls.ext === "odp" || cls.ext === "odt" || cls.ext === "ods") return extractOdfSections(buf, cls.ext);
  if (cls.ext === "epub") return extractEpubSections(buf);
  if (cls.ext === "pdf") {
    const pdfSecs = extractPdfSectionsFromBuffer(buf);
    return pdfSecs.length ? pdfSecs : extractBinaryFingerprintSections(buf, filePath);
  }
  if (cls.ext === "doc" || cls.ext === "rtf" || cls.ext === "pages") {
    const docSecs = extractTextutilSectionsFromBuffer(buf, cls.ext);
    if (docSecs.length) return docSecs;
  }
  if (isSqliteMagicBuffer(buf) || DB_EXTS.has(cls.ext)) {
    const dbSecs = extractSqliteSectionsFromBuffer(buf, cls.ext || "sqlite");
    if (dbSecs.length) return dbSecs;
  }
  if (isZipMagicBuffer(buf)) {
    return extractZipManifestSections(buf, filePath);
  }
  // 任意含 NUL 字节的未知二进制 / 音视频 / 字体 / 编译产物统一提取指纹与元数据对比，绝不输出乱码
  if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
    return extractBinaryFingerprintSections(buf, filePath);
  }

  const sliced = buf.length > MAX_TEXT_BYTES ? buf.subarray(0, MAX_TEXT_BYTES) : buf;
  const text = sliced.toString("utf8");

  if (cls.ext === "ipynb" && !preferRawSource) return extractIpynbSections(text);
  if ((cls.ext === "csv" || cls.ext === "tsv") && !preferRawSource) {
    return extractCsvSections(text, cls.ext, filePath);
  }
  if (cls.ext === "json" && !preferRawSource) {
    try {
      const parsed = JSON.parse(text);
      const pretty = JSON.stringify(parsed, null, 2).split("\n");
      return [{ id: "json-doc", title: path.basename(filePath || "JSON"), lines: pretty, startLine: 1 }];
    } catch {}
  }
  if ((cls.ext === "md" || cls.ext === "markdown" || cls.ext === "mdx") && !preferRawSource) {
    return extractMarkdownSections(text);
  }
  if ((cls.ext === "html" || cls.ext === "htm") && !preferRawSource) {
    return extractHtmlProseSections(text);
  }

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return [{ id: "file", title: path.basename(filePath || "File"), lines, startLine: 1 }];
}

// ---------------------------------------------------------------------------
// 3. 中英文混合字词级行内 Diff + 分区 LCS 差异引擎
// ---------------------------------------------------------------------------
function tokenizeForInlineDiff(text) {
  const s = String(text || "");
  if (!s) return [];
  // 英文单词/数字为整词，中文/日韩表意字符逐字切分，空白与标点保留，实现最自然的文案级高亮
  const re = /[A-Za-z0-9_]+|[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]|\s+|[^\sA-Za-z0-9_\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g;
  return s.match(re) || [s];
}

function mergeDiffTokens(rawTokens) {
  const merged = [];
  for (const tk of rawTokens) {
    if (!tk.v) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.t === tk.t) prev.v += tk.v;
    else merged.push({ t: tk.t, v: tk.v });
  }
  return merged;
}

function computeInlineTokenDiff(oldStr, newStr) {
  const a = tokenizeForInlineDiff(oldStr);
  const b = tokenizeForInlineDiff(newStr);
  if (a.length * b.length > 60000) {
    return {
      oldTokens: oldStr ? [{ t: "del", v: oldStr }] : [],
      newTokens: newStr ? [{ t: "ins", v: newStr }] : [],
    };
  }

  // 先剥离公共前后缀以加速 LCS
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const m = midA.length;
  const n = midB.length;
  if (m === 0 && n === 0) {
    const eqText = a.join("");
    return {
      oldTokens: eqText ? [{ t: "eq", v: eqText }] : [],
      newTokens: eqText ? [{ t: "eq", v: eqText }] : [],
    };
  }

  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }

  const oldRaw = [];
  const newRaw = [];
  const prefixText = a.slice(0, pre).join("");
  if (prefixText) {
    oldRaw.push({ t: "eq", v: prefixText });
    newRaw.push({ t: "eq", v: prefixText });
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      oldRaw.push({ t: "eq", v: midA[i] });
      newRaw.push({ t: "eq", v: midB[j] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      oldRaw.push({ t: "del", v: midA[i] });
      i++;
    } else {
      newRaw.push({ t: "ins", v: midB[j] });
      j++;
    }
  }
  while (i < m) oldRaw.push({ t: "del", v: midA[i++] });
  while (j < n) newRaw.push({ t: "ins", v: midB[j++] });

  const suffixText = suf > 0 ? a.slice(a.length - suf).join("") : "";
  if (suffixText) {
    oldRaw.push({ t: "eq", v: suffixText });
    newRaw.push({ t: "eq", v: suffixText });
  }

  return {
    oldTokens: mergeDiffTokens(oldRaw),
    newTokens: mergeDiffTokens(newRaw),
  };
}

function diffLineArrays(oldLines, newLines, startLineOld = 1, startLineNew = 1) {
  const fastNative = rustBridge.diffLineArrays(oldLines, newLines, startLineOld, startLineNew);
  if (fastNative && Array.isArray(fastNative.items)) {
    return fastNative;
  }
  const a = Array.isArray(oldLines) ? oldLines.slice(0, MAX_DIFF_LINES_PER_SECTION) : [];
  const b = Array.isArray(newLines) ? newLines.slice(0, MAX_DIFF_LINES_PER_SECTION) : [];

  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }

  const rawOps = [];
  for (let k = 0; k < pre; k++) {
    rawOps.push({ type: "eq", oldLine: startLineOld + k, newLine: startLineNew + k, text: a[k] });
  }

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const m = midA.length;
  const n = midB.length;

  if (m > 0 && n > 0 && m * n <= 180000) {
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        rawOps.push({
          type: "eq",
          oldLine: startLineOld + pre + i,
          newLine: startLineNew + pre + j,
          text: midA[i],
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rawOps.push({ type: "del", oldLine: startLineOld + pre + i, text: midA[i] });
        i++;
      } else {
        rawOps.push({ type: "add", newLine: startLineNew + pre + j, text: midB[j] });
        j++;
      }
    }
    while (i < m) {
      rawOps.push({ type: "del", oldLine: startLineOld + pre + i, text: midA[i] });
      i++;
    }
    while (j < n) {
      rawOps.push({ type: "add", newLine: startLineNew + pre + j, text: midB[j] });
      j++;
    }
  } else {
    // 超大段落快速回退：按精确行集合做顺序对齐
    for (let i = 0; i < m; i++) {
      rawOps.push({ type: "del", oldLine: startLineOld + pre + i, text: midA[i] });
    }
    for (let j = 0; j < n; j++) {
      rawOps.push({ type: "add", newLine: startLineNew + pre + j, text: midB[j] });
    }
  }

  for (let k = 0; k < suf; k++) {
    rawOps.push({
      type: "eq",
      oldLine: startLineOld + a.length - suf + k,
      newLine: startLineNew + b.length - suf + k,
      text: a[a.length - suf + k],
    });
  }

  // 将相邻的 del + add 块配对为 `mod`（修改行），计算字词级行内高亮
  const items = [];
  let added = 0;
  let deleted = 0;
  for (let idx = 0; idx < rawOps.length; ) {
    if (rawOps[idx].type === "eq") {
      items.push({
        type: "eq",
        oldLine: rawOps[idx].oldLine,
        newLine: rawOps[idx].newLine,
        text: rawOps[idx].text,
      });
      idx++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (idx < rawOps.length && rawOps[idx].type === "del") dels.push(rawOps[idx++]);
    while (idx < rawOps.length && rawOps[idx].type === "add") adds.push(rawOps[idx++]);

    const pairCount = Math.min(dels.length, adds.length);
    for (let p = 0; p < pairCount; p++) {
      const inline = computeInlineTokenDiff(dels[p].text, adds[p].text);
      items.push({
        type: "mod",
        oldLine: dels[p].oldLine,
        newLine: adds[p].newLine,
        oldText: dels[p].text,
        newText: adds[p].text,
        inlineOld: inline.oldTokens,
        inlineNew: inline.newTokens,
      });
      added++;
      deleted++;
    }
    for (let p = pairCount; p < dels.length; p++) {
      items.push({ type: "del", oldLine: dels[p].oldLine, oldText: dels[p].text });
      deleted++;
    }
    for (let p = pairCount; p < adds.length; p++) {
      items.push({ type: "add", newLine: adds[p].newLine, newText: adds[p].text });
      added++;
    }
  }

  return { items, added, deleted };
}

function diffSectionLists(beforeSections, afterSections) {
  const bList = Array.isArray(beforeSections) ? beforeSections : [];
  const aList = Array.isArray(afterSections) ? afterSections : [];

  // 幻灯片/页码按序号直接对齐；标题文档按标题或顺序匹配
  const isPositional =
    (bList[0]?.id?.startsWith("slide-") || aList[0]?.id?.startsWith("slide-")) ||
    (bList[0]?.id?.startsWith("page-") || aList[0]?.id?.startsWith("page-")) ||
    (bList[0]?.id?.startsWith("cell-") || aList[0]?.id?.startsWith("cell-"));

  const resultSections = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  let changedSections = 0;

  if (isPositional) {
    const maxLen = Math.max(bList.length, aList.length);
    for (let i = 0; i < maxLen; i++) {
      const oldSec = bList[i] || null;
      const newSec = aList[i] || null;
      const d = diffLineArrays(
        oldSec ? oldSec.lines : [],
        newSec ? newSec.lines : [],
        oldSec?.startLine || 1,
        newSec?.startLine || 1
      );
      const status = !oldSec
        ? "added"
        : !newSec
          ? "deleted"
          : d.added > 0 || d.deleted > 0
            ? "modified"
            : "unchanged";
      if (status !== "unchanged") changedSections++;
      totalAdded += d.added;
      totalDeleted += d.deleted;
      resultSections.push({
        id: newSec?.id || oldSec?.id || `sec-${i + 1}`,
        title: newSec?.title || oldSec?.title || `Section ${i + 1}`,
        oldTitle: oldSec?.title || "",
        status,
        added: d.added,
        deleted: d.deleted,
        items: d.items,
      });
    }
    return { sections: resultSections, totalAdded, totalDeleted, changedSections };
  }

  // 按标题匹配（允许标题重命名时回退同位置对齐）
  const usedOld = new Set();
  const oldByTitle = new Map();
  bList.forEach((sec, idx) => {
    const k = String(sec.title || "").trim().toLowerCase();
    if (!oldByTitle.has(k)) oldByTitle.set(k, []);
    oldByTitle.get(k).push(idx);
  });

  const matchedOldForNew = new Array(aList.length).fill(-1);
  aList.forEach((sec, nIdx) => {
    const k = String(sec.title || "").trim().toLowerCase();
    const bucket = oldByTitle.get(k);
    if (bucket && bucket.length > 0) {
      const oIdx = bucket.shift();
      matchedOldForNew[nIdx] = oIdx;
      usedOld.add(oIdx);
    }
  });

  // 对未命中标题的单个/同序号分区，尝试按位置配对（适配标题改文案的情况）
  for (let nIdx = 0; nIdx < aList.length; nIdx++) {
    if (matchedOldForNew[nIdx] >= 0) continue;
    if (nIdx < bList.length && !usedOld.has(nIdx)) {
      matchedOldForNew[nIdx] = nIdx;
      usedOld.add(nIdx);
    }
  }

  // 先输出被完全删除的旧分区（按原序），或穿插输出
  const emittedOld = new Set();
  for (let nIdx = 0; nIdx < aList.length; nIdx++) {
    const oIdx = matchedOldForNew[nIdx];
    const oldSec = oIdx >= 0 ? bList[oIdx] : null;
    if (oIdx >= 0) emittedOld.add(oIdx);
    const newSec = aList[nIdx];
    const d = diffLineArrays(
      oldSec ? oldSec.lines : [],
      newSec.lines,
      oldSec?.startLine || 1,
      newSec?.startLine || 1
    );
    const status = !oldSec ? "added" : d.added > 0 || d.deleted > 0 ? "modified" : "unchanged";
    if (status !== "unchanged") changedSections++;
    totalAdded += d.added;
    totalDeleted += d.deleted;
    resultSections.push({
      id: newSec.id || `sec-${nIdx + 1}`,
      title: newSec.title,
      oldTitle: oldSec && oldSec.title !== newSec.title ? oldSec.title : "",
      status,
      added: d.added,
      deleted: d.deleted,
      items: d.items,
    });
  }

  bList.forEach((oldSec, oIdx) => {
    if (emittedOld.has(oIdx)) return;
    const d = diffLineArrays(oldSec.lines, [], oldSec?.startLine || 1, 1);
    changedSections++;
    totalDeleted += d.deleted;
    resultSections.push({
      id: oldSec.id || `del-${oIdx + 1}`,
      title: oldSec.title,
      oldTitle: oldSec.title,
      status: "deleted",
      added: 0,
      deleted: d.deleted,
      items: d.items,
    });
  });

  return { sections: resultSections, totalAdded, totalDeleted, changedSections };
}

function renderUnifiedTextFromSections(sections, fileLabel = "") {
  const out = [];
  if (fileLabel) {
    out.push(`--- a/${fileLabel}`);
    out.push(`+++ b/${fileLabel}`);
  }
  for (const sec of sections || []) {
    if (sec.status === "unchanged") continue;
    out.push(`@@ ${sec.title} (${sec.status}) @@`);
    for (const it of sec.items || []) {
      if (it.type === "eq") out.push(`  ${it.text}`);
      else if (it.type === "del") out.push(`- ${it.oldText}`);
      else if (it.type === "add") out.push(`+ ${it.newText}`);
      else if (it.type === "mod") {
        out.push(`- ${it.oldText}`);
        out.push(`+ ${it.newText}`);
      }
    }
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// 4. Git 基线二进制读取 & 统一入口 buildUniversalFileDiff
// ---------------------------------------------------------------------------
function resolveGitBinaryPath() {
  return findBinary("git") || (fs.existsSync("/usr/bin/git") ? "/usr/bin/git" : "");
}

function readGitBlobBuffer(repoRoot, relPath, ref = "HEAD") {
  if (!repoRoot || !relPath || !ref || ref === "EMPTY") return null;
  const cleanRef = String(ref).trim();
  if (!cleanRef || cleanRef.startsWith("-") || cleanRef.includes("..") || !/^[A-Za-z0-9._/~^@{}]+$/.test(cleanRef)) {
    return null;
  }
  const gitBin = resolveGitBinaryPath();
  if (!gitBin) return null;
  try {
    return execFileSync(gitBin, ["-C", repoRoot, "show", `${cleanRef}:${relPath}`], {
      timeout: 2500,
      maxBuffer: MAX_ARCHIVE_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function resolveGitRootForFile(filePath, fallbackRoot = "") {
  if (fallbackRoot && fs.existsSync(path.join(fallbackRoot, ".git"))) return fallbackRoot;
  let dir = filePath;
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) dir = path.dirname(filePath);
  } catch {
    dir = path.dirname(filePath);
  }
  let cur = path.resolve(dir || ".");
  for (let i = 0; i < 16; i++) {
    if (fs.existsSync(path.join(cur, ".git"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return "";
}

function buildUniversalFileDiff({
  filePath = "",
  repoRoot = "",
  gitStatus = "",
  baseRef = "",
  preferRawSource = false,
} = {}) {
  const absPath = String(filePath || "").trim();
  const cls = classifyChangeFile(absPath);
  const baseName = path.basename(absPath || "File");
  const rawRepoRoot = resolveGitRootForFile(absPath, repoRoot);
  const canonicalizeExistingOrParent = (p) => {
    if (!p) return "";
    try {
      if (fs.existsSync(p)) return fs.realpathSync.native(p);
      const parent = path.dirname(p);
      if (fs.existsSync(parent)) return path.join(fs.realpathSync.native(parent), path.basename(p));
    } catch {}
    return path.resolve(p);
  };
  const effectiveRepoRoot = canonicalizeExistingOrParent(rawRepoRoot);
  const canonicalAbsPath = canonicalizeExistingOrParent(absPath);
  const relPath =
    effectiveRepoRoot && canonicalAbsPath
      ? path.relative(effectiveRepoRoot, canonicalAbsPath).replace(/\\/g, "/")
      : baseName;
  const inGitRepo = Boolean(effectiveRepoRoot && relPath && !relPath.startsWith(".."));

  const existsOnDisk = (() => {
    try {
      return Boolean(absPath && fs.existsSync(absPath) && fs.statSync(absPath).isFile());
    } catch {
      return false;
    }
  })();

  const statusCode = String(gitStatus || (existsOnDisk ? (inGitRepo ? "M" : "E") : "D")).toUpperCase();
  const effectiveRef =
    baseRef ||
    (!inGitRepo
      ? ""
      : statusCode === "U" || statusCode === "A"
        ? "EMPTY"
        : "HEAD");

  let beforeBuf = null;
  if (inGitRepo && effectiveRef && effectiveRef !== "EMPTY") {
    beforeBuf = readGitBlobBuffer(effectiveRepoRoot, relPath, effectiveRef);
    if (!beforeBuf && existsOnDisk && statusCode === "M" && effectiveRef === "HEAD") {
      // 无 HEAD 时（新仓库未首次提交或尚未入库的新文件）以空字节作为新增基线
      beforeBuf = Buffer.alloc(0);
    }
  }

  let afterBuf = null;
  if (existsOnDisk) {
    try {
      const st = fs.statSync(absPath);
      if (st.size <= MAX_ARCHIVE_BYTES) {
        afterBuf = fs.readFileSync(absPath);
      }
    } catch {}
  }

  const hasBaseline = Boolean(beforeBuf !== null || (inGitRepo && (statusCode === "U" || statusCode === "A")));

  // 图像对比分支：前后图片直接以 Data URL 返回双栏对比
  if (cls.isImage && cls.ext !== "svg") {
    const mime = IMAGE_MIME_MAP[cls.ext] || "image/png";
    const beforeDataUrl =
      beforeBuf && beforeBuf.length <= MAX_IMAGE_BYTES
        ? `data:${mime};base64,${beforeBuf.toString("base64")}`
        : "";
    const afterDataUrl =
      afterBuf && afterBuf.length <= MAX_IMAGE_BYTES
        ? `data:${mime};base64,${afterBuf.toString("base64")}`
        : "";
    return {
      ok: true,
      kind: "image",
      filePath: absPath,
      fileName: baseName,
      relPath,
      repoRoot: effectiveRepoRoot,
      inGitRepo,
      hasBaseline,
      baseRef: effectiveRef,
      status: statusCode,
      ...cls,
      beforeBytes: beforeBuf ? beforeBuf.length : 0,
      afterBytes: afterBuf ? afterBuf.length : 0,
      beforeDataUrl,
      afterDataUrl,
      stats: {
        added: afterBuf ? 1 : 0,
        deleted: beforeBuf ? 1 : 0,
        changedSections: 1,
        totalSections: 1,
      },
      sections: [],
      rawDiffText: `[Image ${statusCode}] ${relPath} (${beforeBuf ? beforeBuf.length : 0}B -> ${afterBuf ? afterBuf.length : 0}B)`,
    };
  }

  // 文档 / PPT / Word / Excel / PDF / Markdown / HTML / 代码 统一结构化提取
  const beforeSections = beforeBuf
    ? extractDocumentSectionsFromBuffer(beforeBuf, absPath, { preferRawSource })
    : [];
  const afterSections = afterBuf
    ? extractDocumentSectionsFromBuffer(afterBuf, absPath, { preferRawSource })
    : [];

  // 若非 Git 目录（无基线），直接以“当前文档阅读 + 分区结构”展示（标明无 Git 基线）
  if (!hasBaseline) {
    const viewSections = afterSections.map((sec, idx) => ({
      id: sec.id || `sec-${idx + 1}`,
      title: sec.title,
      oldTitle: "",
      status: "unchanged",
      added: 0,
      deleted: 0,
      items: (sec.lines || []).slice(0, MAX_DIFF_LINES_PER_SECTION).map((line, lIdx) => ({
        type: "eq",
        oldLine: (sec.startLine || 1) + lIdx,
        newLine: (sec.startLine || 1) + lIdx,
        text: line,
      })),
    }));
    const lineCount = viewSections.reduce((acc, s) => acc + s.items.length, 0);
    return {
      ok: true,
      kind: cls.isRichBinary ? "rich-doc" : cls.isProseText ? "prose" : "code",
      filePath: absPath,
      fileName: baseName,
      relPath,
      repoRoot: effectiveRepoRoot,
      inGitRepo: false,
      hasBaseline: false,
      baseRef: "",
      status: statusCode,
      ...cls,
      supportsSourceToggle:
        cls.ext === "html" ||
        cls.ext === "htm" ||
        cls.ext === "md" ||
        cls.ext === "markdown" ||
        cls.ext === "mdx" ||
        cls.ext === "ipynb" ||
        cls.ext === "csv" ||
        cls.ext === "tsv" ||
        cls.ext === "json",
      preferRawSource: Boolean(preferRawSource),
      beforeBytes: 0,
      afterBytes: afterBuf ? afterBuf.length : 0,
      stats: {
        added: 0,
        deleted: 0,
        changedSections: 0,
        totalSections: viewSections.length,
        totalLines: lineCount,
      },
      sections: viewSections,
      rawDiffText: viewSections.map((s) => `## ${s.title}\n${s.items.map((x) => x.text).join("\n")}`).join("\n\n"),
    };
  }

  const diffRes = diffSectionLists(beforeSections, afterSections);
  const rawDiffText = renderUnifiedTextFromSections(diffRes.sections, relPath);

  return {
    ok: true,
    kind: cls.isRichBinary ? "rich-doc" : cls.isProseText ? "prose" : "code",
    filePath: absPath,
    fileName: baseName,
    relPath,
    repoRoot: effectiveRepoRoot,
    inGitRepo,
    hasBaseline: true,
    baseRef: effectiveRef,
    status: statusCode,
    ...cls,
    supportsSourceToggle:
      cls.ext === "html" ||
      cls.ext === "htm" ||
      cls.ext === "md" ||
      cls.ext === "markdown" ||
      cls.ext === "mdx" ||
      cls.ext === "ipynb" ||
      cls.ext === "csv" ||
      cls.ext === "tsv" ||
      cls.ext === "json",
    preferRawSource: Boolean(preferRawSource),
    beforeBytes: beforeBuf ? beforeBuf.length : 0,
    afterBytes: afterBuf ? afterBuf.length : 0,
    stats: {
      added: diffRes.totalAdded,
      deleted: diffRes.totalDeleted,
      changedSections: diffRes.changedSections,
      totalSections: diffRes.sections.length,
    },
    sections: diffRes.sections,
    rawDiffText,
  };
}

// 为 Git 变更列表快速计算富文本文档（PPTX / DOCX / XLSX / ODF / IPYNB）的真实增删计数（带 mtime+size 缓存，热路径 <0.2ms）
function summarizeRichFileDelta(filePath, repoRoot, gitStatus = "M") {
  const cls = classifyChangeFile(filePath);
  if (!cls.isRichBinary && cls.ext !== "ipynb") return null;
  if (
    cls.ext === "pdf" ||
    cls.ext === "doc" ||
    cls.ext === "pages" ||
    cls.ext === "key" ||
    cls.ext === "numbers" ||
    cls.ext === "sqlite" ||
    cls.ext === "db" ||
    cls.ext === "vscdb" ||
    cls.ext === "zip" ||
    cls.ext === "vsix" ||
    cls.ext === "jar"
  ) {
    // 外部进程提取与大型通用压缩包/数据库在后台轮询期不阻塞主线程，仅用户点击查看时按需提取
    return null;
  }
  let statSig = "deleted";
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 12 * 1024 * 1024) return null;
    statSig = `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    if (gitStatus !== "D") return null;
  }

  const key = `${filePath}|${repoRoot}|${gitStatus}|${statSig}`;
  if (RICH_SUMMARY_CACHE.has(key)) return RICH_SUMMARY_CACHE.get(key);

  let out = null;
  try {
    const res = buildUniversalFileDiff({ filePath, repoRoot, gitStatus });
    if (res?.ok) {
      out = {
        added: Number(res.stats?.added) || 0,
        deleted: Number(res.stats?.deleted) || 0,
        changedSections: Number(res.stats?.changedSections) || 0,
        totalSections: Number(res.stats?.totalSections) || 0,
        unit: cls.unit,
      };
    }
  } catch {
    out = null;
  }

  if (RICH_SUMMARY_CACHE.size >= RICH_SUMMARY_CACHE_MAX) {
    const firstKey = RICH_SUMMARY_CACHE.keys().next().value;
    if (firstKey) RICH_SUMMARY_CACHE.delete(firstKey);
  }
  RICH_SUMMARY_CACHE.set(key, out);
  return out;
}

// 将文档提取为纯文本（供 VS Code 原生 `vscode.diff` 对比二进制 PPTX/DOCX/XLSX/PDF 时使用）
function extractReadableTextForDiff(buf, filePath) {
  const sections = extractDocumentSectionsFromBuffer(buf, filePath);
  if (!sections.length) return "";
  return sections
    .map((sec) => `=== ${sec.title} ===\n${(sec.lines || []).join("\n")}`)
    .join("\n\n");
}

module.exports = {
  classifyChangeFile,
  readZipEntriesFromBuffer,
  extractDocumentSectionsFromBuffer,
  extractReadableTextForDiff,
  computeInlineTokenDiff,
  diffLineArrays,
  diffSectionLists,
  buildUniversalFileDiff,
  summarizeRichFileDelta,
  readGitBlobBuffer,
};
