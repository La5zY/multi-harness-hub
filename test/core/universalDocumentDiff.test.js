"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");

const {
  classifyChangeFile,
  computeInlineTokenDiff,
  buildUniversalFileDiff,
  extractReadableTextForDiff,
} = require("../../src/core/universalDocumentDiff");
const { getProjectGitRadar, invalidateGitCache } = require("../../src/core/gitWorkspace");

// 构造合法的最小标准 ZIP 缓冲区（用于真实 .pptx / .docx / .xlsx 回归测试，零外部依赖）
function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    const compBuf = zlib.deflateRawSync(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(0, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0, 8);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt16LE(0, 12);
    cdHdr.writeUInt16LE(0, 14);
    cdHdr.writeUInt32LE(0, 16);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt16LE(0, 30);
    cdHdr.writeUInt16LE(0, 32);
    cdHdr.writeUInt16LE(0, 34);
    cdHdr.writeUInt16LE(0, 36);
    cdHdr.writeUInt32LE(0, 38);
    cdHdr.writeUInt32LE(offset, 42);

    centralParts.push(cdHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makePptx(slides, notes = {}) {
  const entries = {};
  slides.forEach((lines, idx) => {
    const n = idx + 1;
    const paras = lines
      .map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`)
      .join("");
    entries[`ppt/slides/slide${n}.xml`] = `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><p:spTree>${paras}</p:spTree></p:cSld></p:sld>`;
    if (notes[n]) {
      entries[`ppt/notesSlides/notesSlide${n}.xml`] = `<p:notes xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>${notes[n]}</a:t></a:r></a:p></p:notes>`;
    }
  });
  return createZipBuffer(entries);
}

function makeDocx(blocks) {
  const body = blocks
    .map((b) => {
      if (b.type === "heading") {
        return `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${b.text}</w:t></w:r></w:p>`;
      }
      if (b.type === "table") {
        const rows = b.rows
          .map((r) => `<w:tr>${r.map((c) => `<w:tc><w:p><w:r><w:t>${c}</w:t></w:r></w:p></w:tc>`).join("")}</w:tr>`)
          .join("");
        return `<w:tbl>${rows}</w:tbl>`;
      }
      return `<w:p><w:r><w:t>${b.text}</w:t></w:r></w:p>`;
    })
    .join("");
  return createZipBuffer({
    "word/document.xml": `<w:document xmlns:w="urn:w"><w:body>${body}</w:body></w:document>`,
  });
}

function makeXlsx(sheetName, sharedStrings, rows) {
  const ssXml = `<sst>${sharedStrings.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`;
  const wbXml = `<workbook><sheets><sheet name="${sheetName}" sheetId="1"/></sheets></workbook>`;
  const sheetRows = rows
    .map((r, rIdx) => {
      const cells = r
        .map((cell) =>
          cell.shared !== undefined
            ? `<c r="${cell.ref}" t="s"><v>${cell.shared}</v></c>`
            : `<c r="${cell.ref}"><v>${cell.val}</v></c>`
        )
        .join("");
      return `<row r="${rIdx + 1}">${cells}</row>`;
    })
    .join("");
  return createZipBuffer({
    "xl/workbook.xml": wbXml,
    "xl/sharedStrings.xml": ssXml,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
  });
}

test("classifyChangeFile distinguishes docs, decks, media, and code cleanly", () => {
  assert.equal(classifyChangeFile("pitch.pptx").category, "deck");
  assert.equal(classifyChangeFile("pitch.pptx").formatBadge, "PPTX");
  assert.equal(classifyChangeFile("proposal.docx").category, "doc");
  assert.equal(classifyChangeFile("proposal.docx").formatBadge, "DOCX");
  assert.equal(classifyChangeFile("budget.xlsx").category, "deck");
  assert.equal(classifyChangeFile("budget.xlsx").formatBadge, "XLSX");
  assert.equal(classifyChangeFile("copy.md").category, "doc");
  assert.equal(classifyChangeFile("copy.md").formatBadge, "MD");
  assert.equal(classifyChangeFile("banner.png").category, "media");
  assert.equal(classifyChangeFile("index.js").category, "code");
  assert.equal(classifyChangeFile("index.js").formatBadge, "");
});

test("computeInlineTokenDiff pinpoints CJK and English phrase edits", () => {
  const res = computeInlineTokenDiff("我们将于下周一发布 v2.5 产品", "我们将于下周三正式发布 v2.6 产品");
  assert.ok(res.oldTokens.some((t) => t.t === "del" && t.v.includes("一")));
  assert.ok(res.newTokens.some((t) => t.t === "ins" && t.v.includes("三正式")));
  assert.ok(res.oldTokens.some((t) => t.t === "del" && t.v === "5"));
  assert.ok(res.newTokens.some((t) => t.t === "ins" && t.v === "6"));
});

test("PPTX, DOCX, XLSX, Markdown, HTML, and IPYNB diffs work end-to-end against Git HEAD + getProjectGitRadar", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-udiff-git-"));
  try {
    const git = (...args) =>
      execFileSync("git", ["-C", tmp, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    git("init", "-b", "main");

    // 1. 初始提交：PPTX + DOCX + XLSX + MD + HTML + IPYNB
    const pptxPath = path.join(tmp, "roadmap.pptx");
    const docxPath = path.join(tmp, "launch-copy.docx");
    const xlsxPath = path.join(tmp, "q4-budget.xlsx");
    const mdPath = path.join(tmp, "article.md");
    const htmlPath = path.join(tmp, "landing.html");
    const nbPath = path.join(tmp, "analysis.ipynb");

    fs.writeFileSync(
      pptxPath,
      makePptx(
        [
          ["产品发布会封面", "2026 年度战略"],
          ["核心指标", "月活增长 30%", "留存保持稳定"],
        ],
        { 2: "演讲时重点强调增长质量" }
      )
    );
    fs.writeFileSync(
      docxPath,
      makeDocx([
        { type: "heading", text: "一、发布文案" },
        { type: "para", text: "本次版本将于下周一正式上线，敬请期待。" },
        { type: "table", rows: [["渠道", "预算"], ["微信", "10万"]] },
      ])
    );
    fs.writeFileSync(
      xlsxPath,
      makeXlsx("预算汇总", ["渠道", "金额", "微信"], [
        [{ ref: "A1", shared: 0 }, { ref: "B1", shared: 1 }],
        [{ ref: "A2", shared: 2 }, { ref: "B2", val: "100000" }],
      ])
    );
    fs.writeFileSync(mdPath, "# 标题\n\n第一段老文案。\n\n## 第二节\n\n保留内容。\n");
    fs.writeFileSync(htmlPath, "<html><body><h1>新品发布</h1><p>旧版宣传语</p></body></html>");
    fs.writeFileSync(
      nbPath,
      JSON.stringify({
        cells: [
          { cell_type: "markdown", source: ["# 实验结论\n", "准确率 88%"] },
          { cell_type: "code", execution_count: 1, source: ["print('v1')"] },
        ],
      })
    );

    git("add", ".");
    git("commit", "-m", "init docs");

    // 2. 工作区修改各类文档
    fs.writeFileSync(
      pptxPath,
      makePptx(
        [
          ["产品发布会封面", "2026 年度战略"],
          ["核心指标", "月活增长 52%", "留存保持稳定"],
          ["商业化路线", "新增企业版订阅"],
        ],
        { 2: "演讲时重点强调利润率与留存" }
      )
    );
    fs.writeFileSync(
      docxPath,
      makeDocx([
        { type: "heading", text: "一、发布文案" },
        { type: "para", text: "本次版本将于下周三全量上线，欢迎体验。" },
        { type: "table", rows: [["渠道", "预算"], ["微信", "18万"]] },
      ])
    );
    fs.writeFileSync(
      xlsxPath,
      makeXlsx("预算汇总", ["渠道", "金额", "微信"], [
        [{ ref: "A1", shared: 0 }, { ref: "B1", shared: 1 }],
        [{ ref: "A2", shared: 2 }, { ref: "B2", val: "180000" }],
      ])
    );
    fs.writeFileSync(mdPath, "# 标题\n\n第一段全新精修文案。\n\n## 第二节\n\n保留内容。\n");
    fs.writeFileSync(htmlPath, "<html><body><h1>新品发布</h1><p>全新升级宣传语</p></body></html>");
    fs.writeFileSync(
      nbPath,
      JSON.stringify({
        cells: [
          { cell_type: "markdown", source: ["# 实验结论\n", "准确率 94%"] },
          { cell_type: "code", execution_count: 99, source: ["print('v1')"] },
        ],
      })
    );

    // 验证 PPTX 逐页差异 + 演讲备注差异 + 行内字词高亮
    const pptDiff = buildUniversalFileDiff({ filePath: pptxPath, repoRoot: tmp, gitStatus: "M" });
    assert.equal(pptDiff.ok, true);
    assert.equal(pptDiff.formatBadge, "PPTX");
    assert.equal(pptDiff.sections.length, 3);
    assert.equal(pptDiff.sections[0].status, "unchanged");
    assert.equal(pptDiff.sections[1].status, "modified");
    assert.equal(pptDiff.sections[2].status, "added");
    const modBullet = pptDiff.sections[1].items.find((i) => i.type === "mod" && i.oldText.includes("30%"));
    assert.ok(modBullet, "PPTX Slide 2 bullet modification should be paired as mod");
    assert.ok(modBullet.inlineNew.some((t) => t.t === "ins" && t.v.includes("52")));
    assert.ok(pptDiff.sections[1].items.some((i) => i.type === "mod" && i.newText.includes("[备注]")));

    // 验证 DOCX 标题分区 + 文案字词高亮 + 表格行差异
    const docDiff = buildUniversalFileDiff({ filePath: docxPath, repoRoot: tmp, gitStatus: "M" });
    assert.equal(docDiff.ok, true);
    assert.equal(docDiff.formatBadge, "DOCX");
    assert.equal(docDiff.sections[0].status, "modified");
    assert.ok(docDiff.sections[0].items.some((i) => i.type === "mod" && i.newText.includes("下周三")));
    assert.ok(docDiff.sections[0].items.some((i) => i.type === "mod" && i.newText.includes("18万")));

    // 验证 XLSX 工作表名 + 单元格修改
    const xlsDiff = buildUniversalFileDiff({ filePath: xlsxPath, repoRoot: tmp, gitStatus: "M" });
    assert.equal(xlsDiff.ok, true);
    assert.equal(xlsDiff.sections[0].title, "Sheet · 预算汇总");
    assert.ok(xlsDiff.sections[0].items.some((i) => i.type === "mod" && i.newText.includes("180000")));

    // 验证 Markdown 标题分区差异
    const mdDiff = buildUniversalFileDiff({ filePath: mdPath, repoRoot: tmp, gitStatus: "M" });
    assert.equal(mdDiff.ok, true);
    assert.equal(mdDiff.sections[0].status, "modified");
    assert.equal(mdDiff.sections[1].status, "unchanged");

    // 验证 HTML 文案视图 vs 源码视图切换
    const htmlCopyDiff = buildUniversalFileDiff({ filePath: htmlPath, repoRoot: tmp, gitStatus: "M", preferRawSource: false });
    assert.equal(htmlCopyDiff.supportsSourceToggle, true);
    assert.ok(!htmlCopyDiff.rawDiffText.includes("<html>"), "Copy view should strip HTML tags");
    assert.ok(htmlCopyDiff.rawDiffText.includes("全新升级宣传语"));
    const htmlSrcDiff = buildUniversalFileDiff({ filePath: htmlPath, repoRoot: tmp, gitStatus: "M", preferRawSource: true });
    assert.ok(htmlSrcDiff.rawDiffText.includes("<html>"));

    // 验证 IPYNB 忽略 execution_count 噪声，只报告真实内容修改
    const nbDiff = buildUniversalFileDiff({ filePath: nbPath, repoRoot: tmp, gitStatus: "M" });
    assert.equal(nbDiff.sections[0].status, "modified");
    assert.equal(nbDiff.sections[1].status, "unchanged");

    // 验证 VS Code 虚拟文本提取器也能提取可读 PPTX 幻灯片文本
    const readablePpt = extractReadableTextForDiff(fs.readFileSync(pptxPath), pptxPath);
    assert.ok(readablePpt.includes("Slide 3") && readablePpt.includes("商业化路线"));

    // 验证 getProjectGitRadar 为二进制 PPTX / DOCX / XLSX 计算真实增删数与格式徽章
    invalidateGitCache(tmp);
    const radar = getProjectGitRadar(tmp, { force: true });
    assert.equal(radar.hasGit, true);
    assert.equal(radar.dirtyCount, 6);
    const pptEntry = radar.files.find((f) => f.name === "roadmap.pptx");
    const docEntry = radar.files.find((f) => f.name === "launch-copy.docx");
    const xlsEntry = radar.files.find((f) => f.name === "q4-budget.xlsx");
    assert.ok(pptEntry && pptEntry.formatBadge === "PPTX" && pptEntry.category === "deck");
    assert.ok(pptEntry.added > 0 && pptEntry.deleted > 0, "PPTX should have non-zero semantic diff counts");
    assert.ok(docEntry && docEntry.formatBadge === "DOCX" && docEntry.added > 0 && docEntry.deleted > 0);
    assert.ok(xlsEntry && xlsEntry.formatBadge === "XLSX" && xlsEntry.added > 0 && xlsEntry.deleted > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Non-Git folder documents still extract clean structured slides & paragraphs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mhh-udiff-nogit-"));
  try {
    const pptxPath = path.join(tmp, "deck.pptx");
    fs.writeFileSync(pptxPath, makePptx([["无 Git 演示文稿", "第一条重点"]]));
    const res = buildUniversalFileDiff({ filePath: pptxPath, repoRoot: tmp });
    assert.equal(res.ok, true);
    assert.equal(res.hasBaseline, false);
    assert.equal(res.sections.length, 1);
    assert.ok(res.sections[0].items.some((i) => i.text === "第一条重点"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
