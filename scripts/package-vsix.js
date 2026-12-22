/**
 * 零外部依赖 VSIX 打包与产物体积维护脚本（无需安装 vsce / npm 包）
 * Zero-dependency cross-platform VSIX packager with full ZIP/CRC verification and identity-verified retention.
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const { execFileSync } = require("node:child_process");

const DEFAULT_ROOT = path.resolve(__dirname, "..");
const PROTECTED_EVIDENCE_TOKEN_RE = /(?:^|[-_.])(?:audit|evidence|review|frozen|keep)(?:$|[-_.])/i;

let _crc32Table = null;

// 计算标准 IEEE 802.3 CRC-32（优先使用 Node 内置 zlib.crc32，低版本自动降级查表实现）
function computeCrc32(buf) {
  if (typeof zlib.crc32 === "function") {
    return zlib.crc32(buf) >>> 0;
  }
  if (!_crc32Table) {
    _crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      _crc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = _crc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// 转义 XML 属性与文本节点中的特殊字符，用于生成合法的 `extension.vsixmanifest`
function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// 递归复制源码/资源目录到打包临时目录（自动跳过以 `.` 开头的隐藏文件）
function copyTree(srcDir, dstDir, filterFn = null) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyTree(src, dst, filterFn);
    } else if (ent.isFile() && (!filterFn || filterFn(ent.name))) {
      fs.copyFileSync(src, dst);
    }
  }
}

// 解析命令行 `--keep` 与环境变量 `MHH_KEEP_VSIX` 指定的显式保留包集合（支持文件名或完整路径）
function parseCliKeepList(argv = [], env = process.env) {
  const list = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || "");
    if (arg === "--keep" && argv[i + 1]) {
      list.push(String(argv[++i]).trim());
    } else if (arg.startsWith("--keep=")) {
      list.push(arg.slice("--keep=".length).trim());
    }
  }
  const envRaw = String(env?.MHH_KEEP_VSIX || "").trim();
  if (envRaw) {
    for (const part of envRaw.split(",")) {
      if (part.trim()) list.push(part.trim());
    }
  }
  return list.filter(Boolean);
}

// 从 ZIP/VSIX 缓冲完整解析中央目录与本地头，逐条解压并校验 CRC-32 与字节长度
function readAndVerifyZipArchive(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error("Invalid VSIX archive: buffer too short");
  }
  if (buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("Invalid VSIX archive: missing PK ZIP header");
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid VSIX archive: ZIP End-of-Central-Directory record not found");
  }
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid VSIX archive: Central Directory extends past EOCD");
  }
  const entries = new Map();
  for (let idx = 0; idx < totalEntries; idx++) {
    if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error("Invalid VSIX archive: corrupted Central Directory header");
    }
    const method = buf.readUInt16LE(cdOffset + 10);
    const expectedCrc = buf.readUInt32LE(cdOffset + 16);
    const compressedSize = buf.readUInt32LE(cdOffset + 20);
    const uncompressedSize = buf.readUInt32LE(cdOffset + 24);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const rawName = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");
    const normName = rawName.replace(/\\/g, "/").replace(/^\.\//, "");
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (entries.has(normName)) {
      throw new Error(`Invalid VSIX archive: duplicate entry "${normName}"`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid VSIX archive: corrupted Local File Header for "${normName}"`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Invalid VSIX archive: truncated entry data for "${normName}"`);
    }
    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let content;
    if (normName.endsWith("/")) {
      content = Buffer.alloc(0);
    } else if (method === 0) {
      content = compressedSlice;
    } else if (method === 8) {
      try {
        content = zlib.inflateRawSync(compressedSlice);
      } catch (err) {
        throw new Error(`Invalid VSIX archive: decompression failed for "${normName}" (${err.message})`);
      }
    } else {
      throw new Error(`Invalid VSIX archive: unsupported compression method ${method} for "${normName}"`);
    }
    if (content.length !== uncompressedSize) {
      throw new Error(
        `Invalid VSIX archive: uncompressed size mismatch for "${normName}" (${content.length} != ${uncompressedSize})`
      );
    }
    const actualCrc = computeCrc32(content);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `Invalid VSIX archive: CRC-32 mismatch for "${normName}" (${actualCrc.toString(16)} != ${expectedCrc.toString(16)})`
      );
    }
    entries.set(normName, content);
  }
  return entries;
}

// 兼容旧测试导出：从 ZIP/VSIX 中央目录缓冲提取条目名称列表（全量校验完整性）
function readZipEntryNamesFromBuffer(buf) {
  return [...readAndVerifyZipArchive(buf).keys()];
}

// 从 extension.vsixmanifest XML 提取 <Identity> 的 Id、Version、Publisher 字段
function parseVsixManifestIdentity(xmlText) {
  const identityTag = String(xmlText || "").match(/<Identity\b([^>]*?)\/?>/i);
  if (!identityTag) return null;
  const attrs = {};
  for (const m of identityTag[1].matchAll(/([A-Za-z0-9:_-]+)\s*=\s*"([^"]*)"/g)) {
    attrs[m[1]] = m[2];
  }
  return {
    id: String(attrs.Id || "").trim(),
    version: String(attrs.Version || "").trim(),
    publisher: String(attrs.Publisher || "").trim(),
  };
}

// 规范化包内相对入口路径（统一斜杠并剥离前导 ./）
function normalizeVsixEntryRel(raw) {
  return String(raw || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

// 只读静态校验包内主入口及递归相对 require 本地依赖图：非空白、可被 V8 编译、且主入口包含扩展激活入口（绝不执行包内代码）
function _verifyVsixLocalJsGraph(entries, mainEntry) {
  const visited = new Set();
  const queue = [mainEntry];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    const buf = entries.get(cur);
    if (!buf || buf.length === 0) {
      return { ok: false, error: `missing or empty module (${cur})` };
    }
    const rawSrc = buf.toString("utf8");
    const body = rawSrc.replace(/^#![^\r\n]*/, "");
    if (!body.trim()) {
      return { ok: false, error: `whitespace-only module (${cur})` };
    }
    try {
      new vm.Script(`(function (exports, require, module, __filename, __dirname) { ${body}\n})`, {
        filename: cur,
      });
    } catch (syntaxErr) {
      return { ok: false, error: `syntax error in ${cur}: ${syntaxErr.message}` };
    }
    if (cur === mainEntry && !/\bactivate\b/.test(body)) {
      return { ok: false, error: `main entrypoint does not declare activate (${cur})` };
    }
    for (const m of body.matchAll(/\brequire\s*\(\s*(["'])(\.\.?\/[^"'\r\n]+)\1\s*\)/g)) {
      const spec = m[2];
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(cur), spec));
      if (!base.startsWith("extension/")) {
        return { ok: false, error: `local dependency escapes extension root (${spec} from ${cur})` };
      }
      const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}.json`, `${base}/index.js`];
      const hit = candidates.find((cand) => entries.has(cand));
      if (!hit) {
        return { ok: false, error: `missing local dependency (${spec} from ${cur})` };
      }
      if (hit.endsWith(".json")) {
        const jsonBuf = entries.get(hit);
        const jsonText = jsonBuf ? jsonBuf.toString("utf8").trim() : "";
        if (!jsonText) {
          return { ok: false, error: `empty local JSON dependency (${hit})` };
        }
        try {
          JSON.parse(jsonText);
        } catch (jsonErr) {
          return { ok: false, error: `invalid local JSON dependency (${hit}: ${jsonErr.message})` };
        }
      } else if (!visited.has(hit)) {
        queue.push(hit);
      }
    }
  }
  return { ok: true, moduleCount: visited.size };
}

// 深度检查一个 VSIX 文件的归档完整性（全条目解压 + CRC-32）、包内真实身份、非空可编译主入口及本地依赖完整性
function inspectVsixPackage(vsixPath, options = {}) {
  const resolved = path.resolve(String(vsixPath || ""));
  try {
    // 始终验证已打开的归档。Windows 不提供 O_NOFOLLOW，另核对路径的文件身份。
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    let buf;
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      const entry = fs.lstatSync(resolved, { bigint: true });
      if (!st.isFile() || !entry.isFile() || st.dev !== entry.dev || st.ino !== entry.ino) {
        return { valid: false, error: `target must be a regular file (${resolved})` };
      }
      if (st.size < 512n) {
        return { valid: false, error: `archive size too small (${st.size} bytes)` };
      }
      buf = fs.readFileSync(fd);
      if (BigInt(buf.length) !== st.size) return { valid: false, error: "archive size changed during verification" };
    } finally {
      fs.closeSync(fd);
    }
    const entries = readAndVerifyZipArchive(buf);
    for (const req of ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json"]) {
      if (!entries.has(req)) {
        return { valid: false, error: `missing required entry (${req})` };
      }
    }
    let pkgJson;
    try {
      pkgJson = JSON.parse(entries.get("extension/package.json").toString("utf8"));
    } catch (err) {
      return { valid: false, error: `invalid extension/package.json (${err.message})` };
    }
    const name = String(pkgJson?.name || "").trim();
    const publisher = String(pkgJson?.publisher || "").trim();
    const version = String(pkgJson?.version || "").trim();
    const mainRel = normalizeVsixEntryRel(pkgJson?.main);
    const browserRel = normalizeVsixEntryRel(pkgJson?.browser);
    if (!name || !publisher || !version) {
      return { valid: false, error: "extension/package.json missing name, publisher, or version" };
    }
    const manifestId = parseVsixManifestIdentity(entries.get("extension.vsixmanifest").toString("utf8"));
    if (!manifestId || manifestId.id !== name || manifestId.publisher !== publisher || manifestId.version !== version) {
      return { valid: false, error: "extension.vsixmanifest Identity does not match extension/package.json" };
    }
    const rawMainField = pkgJson?.main;
    if (typeof rawMainField !== "string" || !rawMainField || rawMainField !== rawMainField.trim()) {
      return { valid: false, error: "extension/package.json missing or untrimmed main entrypoint" };
    }
    if (!mainRel) {
      return { valid: false, error: "extension/package.json missing main entrypoint" };
    }
    if (mainRel.split("/").includes("..") || !/\.(?:c|m)?js$/i.test(mainRel)) {
      return { valid: false, error: `invalid main entrypoint (${mainRel})` };
    }
    if (publisher === "open-harness" && name === "multi-harness-hub" && mainRel !== "src/extension.js") {
      return { valid: false, error: `unexpected Hub main entrypoint (${mainRel})` };
    }
    const mainEntry = `extension/${mainRel}`;
    const mainBuf = entries.get(mainEntry);
    if (!mainBuf || mainBuf.length === 0) {
      return { valid: false, error: `missing or empty main entrypoint (${mainEntry})` };
    }
    const graphCheck = _verifyVsixLocalJsGraph(entries, mainEntry);
    if (!graphCheck.ok) {
      return { valid: false, error: graphCheck.error };
    }
    if (browserRel) {
      const browserEntry = `extension/${browserRel}`;
      const browserBuf = entries.get(browserEntry);
      if (browserRel.split("/").includes("..") || !browserBuf || browserBuf.length === 0) {
        return { valid: false, error: `missing or empty browser entrypoint (${browserEntry})` };
      }
    }
    const expectedMainRel = normalizeVsixEntryRel(options?.expectedMain);
    if (expectedMainRel && mainRel !== expectedMainRel) {
      return { valid: false, error: `main entrypoint mismatch (${mainRel} != ${expectedMainRel})` };
    }
    return {
      valid: true,
      size: buf.length,
      entryCount: entries.size,
      entries: [...entries.keys()],
      name,
      publisher,
      version,
      main: mainRel,
    };
  } catch (err) {
    return { valid: false, error: String(err?.message || err) };
  }
}

// 校验新产出的 VSIX 归档完整性、全条目解压/CRC 及项目身份；任何一项缺失或损坏立即抛错并阻断晋升与清理
function verifyPackagedVsix(vsixPath, pkg = {}) {
  const expectedMainRel = normalizeVsixEntryRel(pkg.main || "./src/extension.js");
  const info = inspectVsixPackage(vsixPath, { expectedMain: expectedMainRel });
  if (!info.valid) {
    throw new Error(`VSIX verification failed: ${info.error}`);
  }
  const entrySet = new Set(info.entries);
  const expectedMain = `extension/${expectedMainRel || info.main}`;
  const required = ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json", "extension/build-meta.json", expectedMain];
  const missing = required.filter((req) => !entrySet.has(req));
  if (missing.length > 0) {
    throw new Error(`VSIX verification failed: missing required entries (${missing.join(", ")})`);
  }
  if (pkg.name && info.name !== String(pkg.name).trim()) {
    throw new Error(`VSIX verification failed: package name mismatch (${info.name} != ${pkg.name})`);
  }
  if (pkg.publisher && info.publisher !== String(pkg.publisher).trim()) {
    throw new Error(`VSIX verification failed: publisher mismatch (${info.publisher} != ${pkg.publisher})`);
  }
  if (pkg.version && info.version !== String(pkg.version).trim()) {
    throw new Error(`VSIX verification failed: version mismatch (${info.version} != ${pkg.version})`);
  }
  return {
    ok: true,
    size: info.size,
    entryCount: info.entryCount,
    name: info.name,
    publisher: info.publisher,
    version: info.version,
  };
}

// 仅在 VSIX 验包通过后清理 dist 目录下的本项目历史冗余构建包：
// 逐包校验真实 ZIP 完整性及 (publisher, name) 身份，跳过异扩展、异发布者与损坏/归属不明文件，绝不用损坏包挤占有效回退名额
function pruneProjectDistPackages({
  distDir,
  packageName,
  publisher = "",
  expectedMain = "",
  activeFile,
  keepFiles = [],
  keepRollbackCount = 1,
} = {}) {
  const cleanPkgName = String(packageName || "").trim();
  const cleanPublisher = String(publisher || "").trim();
  const cleanExpectedMain = normalizeVsixEntryRel(expectedMain);
  if (!distDir || !cleanPkgName || !fs.existsSync(distDir)) {
    return { kept: [], removed: [], ignored: [] };
  }
  const resolvedDist = path.resolve(distDir);
  const resolvedActive = activeFile ? path.resolve(activeFile) : "";
  const explicitKeepPaths = new Set();
  const explicitKeepBasenames = new Set();
  for (const item of keepFiles || []) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    explicitKeepBasenames.add(path.basename(trimmed));
    explicitKeepPaths.add(path.resolve(resolvedDist, trimmed));
  }

  const candidates = [];
  const ignored = [];
  for (const ent of fs.readdirSync(resolvedDist, { withFileTypes: true })) {
    const fullPath = path.join(resolvedDist, ent.name);
    const lstat = fs.lstatSync(fullPath);
    if (!lstat.isFile() || lstat.isSymbolicLink() || !ent.name.endsWith(".vsix")) {
      ignored.push(ent.name);
      continue;
    }
    if (resolvedActive && fullPath === resolvedActive) {
      candidates.push({ name: ent.name, fullPath, mtimeMs: lstat.mtimeMs, isActive: true });
      continue;
    }
    const info = inspectVsixPackage(fullPath);
    if (!info.valid) {
      ignored.push(ent.name);
      continue;
    }
    if (
      info.name !== cleanPkgName ||
      (cleanPublisher && info.publisher !== cleanPublisher) ||
      (cleanExpectedMain && info.main !== cleanExpectedMain)
    ) {
      ignored.push(ent.name);
      continue;
    }
    candidates.push({
      name: ent.name,
      fullPath,
      mtimeMs: lstat.mtimeMs,
      isActive: false,
      version: info.version,
    });
  }

  candidates.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name);
  });

  const kept = [];
  const removed = [];
  let retainedRollbacks = 0;
  const maxRollbacks = Math.max(0, Number.isInteger(keepRollbackCount) ? keepRollbackCount : 1);

  for (const cand of candidates) {
    const hasKeepSidecar = fs.existsSync(`${cand.fullPath}.keep`);
    const isExplicitKeep =
      hasKeepSidecar ||
      explicitKeepPaths.has(cand.fullPath) ||
      explicitKeepBasenames.has(cand.name) ||
      PROTECTED_EVIDENCE_TOKEN_RE.test(cand.name);
    if (cand.isActive || isExplicitKeep) {
      kept.push(cand.name);
      continue;
    }
    if (retainedRollbacks < maxRollbacks) {
      retainedRollbacks++;
      kept.push(cand.name);
      continue;
    }
    fs.unlinkSync(cand.fullPath);
    removed.push(cand.name);
  }

  return { kept, removed, ignored };
}

// 构建、校验并按留存策略收敛本项目 VSIX 构建产物（支持隔离测试注入 rootDir/distDir/skipTests）
function packageVsix(options = {}) {
  const ROOT = path.resolve(options.rootDir || DEFAULT_ROOT);
  const skipTests = Boolean(options.skipTests);
  if (!skipTests) {
    // 打包前置强制防回归门禁：任何历史回归测试未通过时直接中止打包，从根源阻断旧 Bug 随新包溜入本机或市场
    execFileSync(process.execPath, [path.join(ROOT, "test", "hub.test.js")], {
      cwd: ROOT,
      stdio: "inherit",
    });
  }

  const pkg = options.pkg || JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const distDir = path.resolve(options.distDir || path.join(ROOT, "dist"));
  fs.mkdirSync(distDir, { recursive: true });
  const outFile = path.resolve(options.outFile || path.join(distDir, `${pkg.name}-${pkg.version}.vsix`));

  const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="css" ContentType="text/css"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="txt" ContentType="text/plain"/>
  <Default Extension="node" ContentType="application/octet-stream"/>
  <Default Extension="bin" ContentType="application/octet-stream"/>
  <Default Extension="vsixmanifest" ContentType="text/xml"/>
</Types>
`;

  const vsixManifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher)}"/>
    <DisplayName>${escapeXml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(pkg.description)}</Description>
    <Categories>${escapeXml((pkg.categories || ["Other"]).join(","))}</Categories>
    <Icon>extension/media/hub-icon.png</Icon>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(pkg.engines.vscode)}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace,ui"/>
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/hub-icon.png" Addressable="true"/>
  </Assets>
</PackageManifest>
`;

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "vsix-stage-"));
  const zipTmp = `${outFile}.tmp.${process.pid}.zip`;
  try {
    const extDir = path.join(stageDir, "extension");
    fs.mkdirSync(extDir, { recursive: true });

    fs.writeFileSync(path.join(stageDir, "[Content_Types].xml"), contentTypesXml, "utf8");
    fs.writeFileSync(path.join(stageDir, "extension.vsixmanifest"), vsixManifestXml, "utf8");

    for (const topFile of ["package.json", "README.md", "CHANGELOG.md", "LICENSE"]) {
      if (topFile === "package.json" && options.pkg) {
        fs.writeFileSync(path.join(extDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n", "utf8");
        continue;
      }
      const src = path.join(ROOT, topFile);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(extDir, topFile));
    }

    copyTree(path.join(ROOT, "src"), path.join(extDir, "src"), (n) => n.endsWith(".js"));
    copyTree(path.join(ROOT, "media"), path.join(extDir, "media"));
    copyTree(path.join(ROOT, "themes"), path.join(extDir, "themes"), (n) => n === "glass.css");
    if (fs.existsSync(path.join(ROOT, "native"))) {
      copyTree(path.join(ROOT, "native"), path.join(extDir, "native"));
    }

    // 在打包临时目录里生成唯一构建号 build-meta.json（不改动源码目录）：
    // 就算插件版本号没变，重新打包覆盖安装后，正在运行的 VS Code 也能识别到新包并提醒重载窗口。
    const builtAt = Date.now();
    const buildId = `${pkg.version}-${builtAt.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    fs.writeFileSync(
      path.join(extDir, "build-meta.json"),
      JSON.stringify({ name: pkg.name, version: pkg.version, builtAt, buildId }, null, 2) + "\n",
      "utf8"
    );

    if (fs.existsSync(zipTmp)) fs.unlinkSync(zipTmp);

    if (process.platform === "win32") {
      const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
      if (fs.existsSync(sysTar)) {
        execFileSync(sysTar, ["-a", "-c", "-f", zipTmp, "[Content_Types].xml", "extension.vsixmanifest", "extension"], {
          cwd: stageDir,
          stdio: "inherit",
        });
      } else {
        const escPs = (p) => String(p).replace(/'/g, "''");
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Compress-Archive -Path '${escPs(stageDir)}\\*' -DestinationPath '${escPs(zipTmp)}' -Force`,
          ],
          { stdio: "inherit" }
        );
      }
    } else {
      const zipBin = fs.existsSync("/usr/bin/zip") ? "/usr/bin/zip" : "zip";
      execFileSync(zipBin, ["-rq", zipTmp, "."], { cwd: stageDir });
    }

    if (typeof options.corruptArchiveForTest === "function") {
      options.corruptArchiveForTest(zipTmp);
    }

    // 先在临时包上完成全条目解压、CRC-32 与身份核验，验包通过后才检查目标保护并晋升为正式产物
    const verified = verifyPackagedVsix(zipTmp, pkg);
    const keepFiles = options.keepFiles || [];
    const keepRollbackCount = options.keepRollbackCount !== undefined ? options.keepRollbackCount : 1;

    if (fs.existsSync(outFile)) {
      const outBase = path.basename(outFile);
      const explicitKeepMatch = keepFiles.some((k) => {
        const t = String(k || "").trim();
        return t && (path.basename(t) === outBase || path.resolve(distDir, t) === outFile);
      });
      const existingInfo = inspectVsixPackage(outFile);
      const expectedMainRel = normalizeVsixEntryRel(pkg.main);
      const unverifiedExisting =
        !existingInfo.valid ||
        (existingInfo.name === pkg.name &&
          (!pkg.publisher || existingInfo.publisher === pkg.publisher) &&
          Boolean(expectedMainRel && existingInfo.main !== expectedMainRel));
      const foreignOwned =
        existingInfo.valid &&
        (existingInfo.name !== pkg.name || (pkg.publisher && existingInfo.publisher !== pkg.publisher));
      if (
        fs.existsSync(`${outFile}.keep`) ||
        explicitKeepMatch ||
        PROTECTED_EVIDENCE_TOKEN_RE.test(outBase) ||
        foreignOwned ||
        unverifiedExisting
      ) {
        throw new Error(
          `Refusing to overwrite protected or unverified VSIX target "${outBase}" (.keep, explicit keep, evidence marker, foreign publisher/name, or corrupt/unverified archive)`
        );
      }
      // 若同版本重打时目标原件是当前 dist 中唯一有效的本项目可回退构建，则自动保留为上一构建副本再晋升新包
      if (
        keepRollbackCount > 0 &&
        existingInfo.valid &&
        existingInfo.name === pkg.name &&
        (!pkg.publisher || existingInfo.publisher === pkg.publisher)
      ) {
        let hasOtherValidRollback = false;
        for (const ent of fs.readdirSync(distDir, { withFileTypes: true })) {
          if (!ent.name.endsWith(".vsix")) continue;
          const peerPath = path.join(distDir, ent.name);
          if (peerPath === outFile) continue;
          const stPeer = fs.lstatSync(peerPath);
          if (!stPeer.isFile() || stPeer.isSymbolicLink()) continue;
          const peerInfo = inspectVsixPackage(peerPath, { expectedMain: pkg.main });
          if (peerInfo.valid && peerInfo.name === pkg.name && (!pkg.publisher || peerInfo.publisher === pkg.publisher)) {
            hasOtherValidRollback = true;
            break;
          }
        }
        if (!hasOtherValidRollback) {
          const prevFullSha = crypto.createHash("sha256").update(fs.readFileSync(outFile)).digest("hex");
          const prevHash = prevFullSha.slice(0, 8);
          let backupPath = path.join(distDir, `${pkg.name}-${existingInfo.version}-prev-${prevHash}.vsix`);
          let identicalBackupExists = false;
          if (fs.existsSync(backupPath)) {
            const existingBackupInfo = inspectVsixPackage(backupPath, { expectedMain: pkg.main });
            if (
              existingBackupInfo.valid &&
              crypto.createHash("sha256").update(fs.readFileSync(backupPath)).digest("hex") === prevFullSha
            ) {
              identicalBackupExists = true;
            } else {
              // 预定回退路径已被损坏或异内容文件占据时，绝不覆盖该文件也绝不跳过回退保全：改选空闲回退路径，无空闲则中止
              let freePath = "";
              for (let n = 2; n <= 99; n++) {
                const candidate = path.join(distDir, `${pkg.name}-${existingInfo.version}-prev-${prevHash}-${n}.vsix`);
                if (!fs.existsSync(candidate)) {
                  freePath = candidate;
                  break;
                }
              }
              if (!freePath) {
                throw new Error(
                  `Refusing to overwrite sole valid rollback "${outBase}": rollback backup path "${path.basename(backupPath)}" is occupied by another file`
                );
              }
              backupPath = freePath;
            }
          }
          if (!identicalBackupExists) {
            const oldStat = fs.statSync(outFile);
            fs.renameSync(outFile, backupPath);
            try {
              fs.utimesSync(backupPath, oldStat.atime, oldStat.mtime);
            } catch {}
          }
        }
      }
    }

    fs.renameSync(zipTmp, outFile);

    const retention =
      options.prune === false
        ? { kept: [path.basename(outFile)], removed: [], ignored: [] }
        : pruneProjectDistPackages({
            distDir,
            packageName: pkg.name,
            publisher: pkg.publisher,
            expectedMain: pkg.main,
            activeFile: outFile,
            keepFiles,
            keepRollbackCount,
          });

    if (!options.quiet) {
      console.log("Packaged VSIX:", outFile);
      if (retention.removed.length > 0) {
        console.log("Pruned old project VSIX package(s):", retention.removed.join(", "));
      }
    }
    return { outFile, verified, retention };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(zipTmp, { force: true });
  }
}

if (require.main === module) {
  const keepFiles = parseCliKeepList(process.argv.slice(2), process.env);
  packageVsix({ keepFiles });
}

module.exports = {
  escapeXml,
  computeCrc32,
  parseCliKeepList,
  readAndVerifyZipArchive,
  readZipEntryNamesFromBuffer,
  parseVsixManifestIdentity,
  inspectVsixPackage,
  verifyPackagedVsix,
  pruneProjectDistPackages,
  packageVsix,
};
