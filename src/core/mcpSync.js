/**
 * 跨三家 AI Harness 的 MCP Server 与全局规则（AGENTS.md / CLAUDE.md）无损同步引擎
 * Lossless cross-harness MCP server & global instructions sync engine (Antigravity, Codex, Claude Code).
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { HOME } = require("./workspacePaths");
const { atomicWriteTextSync, isJsonObject, withFileLockSync } = require("./fileStore");

// 解析本机 Orca 应用的数据根目录（macOS / Windows / Linux），仅在已安装 Orca 时用于同步 MCP 服务
function resolveOrcaDataDir(baseHome = HOME, platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    const appSup = path.join(baseHome, "Library", "Application Support");
    const lower = path.join(appSup, "orca");
    const upper = path.join(appSup, "Orca");
    if (fs.existsSync(lower)) return lower;
    return upper;
  }
  if (platform === "win32") {
    const appData = env?.APPDATA || path.join(baseHome, "AppData", "Roaming");
    const lower = path.join(appData, "orca");
    const upper = path.join(appData, "Orca");
    return fs.existsSync(lower) ? lower : upper;
  }
  const xdg = env?.XDG_CONFIG_HOME || path.join(baseHome, ".config");
  const lower = path.join(xdg, "orca");
  const upper = path.join(xdg, "Orca");
  return fs.existsSync(lower) ? lower : upper;
}

// 优先解析独立于任何 IDE App Bundle 的系统级 Node 可执行文件，确保关闭/卸载 VS Code 后 MCP 服务依然 100% 可用
function resolveStandaloneNodeCommand(nodeBin = "") {
  if (nodeBin) return nodeBin;
  const isIdeHelperBin = (p) =>
    /Visual Studio Code|Code Helper|Cursor\.app|Windsurf\.app/i.test(String(p || ""));
  const { findBinary } = require("./cliProcesses");
  const found = findBinary("node");
  if (found && fs.existsSync(found) && !isIdeHelperBin(found)) return found;
  if (process.platform !== "win32") {
    for (const sysCand of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
      if (fs.existsSync(sysCand)) return sysCand;
    }
  }
  return found || process.execPath || "node";
}

// 无损将内置 harness-hub MCP 服务登记/更新至 Orca 的 mcp-servers/.orca/bot-tools.json（保留既有 UUID、agentsOff 与其他服务）
function registerOrcaBotToolsMcpServer({
  serverScriptPath,
  nodeBin = "",
  baseHome = HOME,
  orcaDataDir = "",
  forceCreateDir = false,
} = {}) {
  if (!serverScriptPath || !fs.existsSync(serverScriptPath)) {
    return { ok: false, updated: false, error: "hubMcpServer script path not found" };
  }
  const dataDir = orcaDataDir || resolveOrcaDataDir(baseHome);
  if (!forceCreateDir && !fs.existsSync(dataDir)) {
    return { ok: true, updated: false, skipped: true, botToolsPath: "" };
  }
  const command = resolveStandaloneNodeCommand(nodeBin);
  const electron = !/^node(?:\.exe)?$/i.test(path.basename(command));
  const botToolsPath = path.join(dataDir, "mcp-servers", ".orca", "bot-tools.json");
  try {
    return withFileLockSync(botToolsPath, () => {
      const rawPrev = readConfigText(botToolsPath);
      const parsed = parseConfigObject(rawPrev);
      const prevServers = Array.isArray(parsed.servers) ? parsed.servers : [];
      const idx = prevServers.findIndex((s) => isJsonObject(s) && s.name === "harness-hub");
      const existing = idx >= 0 ? prevServers[idx] : null;
      const desiredEnv = electron
        ? { ...(isJsonObject(existing?.env) ? existing.env : {}), ELECTRON_RUN_AS_NODE: "1" }
        : isJsonObject(existing?.env)
          ? existing.env
          : undefined;
      const nextEntry = {
        ...(existing || {}),
        id: typeof existing?.id === "string" && existing.id.trim() ? existing.id : randomUUID(),
        agentsOff: Array.isArray(existing?.agentsOff) ? existing.agentsOff : [],
        name: "harness-hub",
        command,
        args: [serverScriptPath],
        ...(desiredEnv ? { env: desiredEnv } : {}),
      };
      const nextServers = [...prevServers];
      if (idx >= 0) nextServers[idx] = nextEntry;
      else nextServers.push(nextEntry);
      const nextDoc = { ...parsed, servers: nextServers };
      const nextText = JSON.stringify(nextDoc, null, 2) + "\n";
      if (rawPrev === nextText) {
        return { ok: true, updated: false, botToolsPath };
      }
      writeFileSafeWithBackup(botToolsPath, nextText, rawPrev, 0o600);
      return { ok: true, updated: true, botToolsPath };
    });
  } catch (err) {
    return { ok: false, updated: false, botToolsPath, error: err?.message || String(err) };
  }
}

const VIBRANCY_SIDE_DROPZONE_MARKER = "hub-side-dropzone-v1";
const VIBRANCY_EXPLORER_SCRATCH_MARKER = "hub-standalone-explorer-hide-v4";

// 返回三家模型在用户主目录下的 MCP 配置文件、全局规则文件及 Hub 状态目录标准路径
function resolveConfigPaths(baseHome = HOME) {
  return {
    antigravityMcp: path.join(baseHome, ".gemini", "config", "mcp_config.json"),
    codexToml: path.join(baseHome, ".codex", "config.toml"),
    claudeJson: path.join(baseHome, ".claude.json"),
    antigravityRules: path.join(baseHome, ".gemini", "config", "AGENTS.md"),
    codexRules: path.join(baseHome, ".codex", "AGENTS.md"),
    claudeRules: path.join(baseHome, ".claude", "CLAUDE.md"),
    sharedRules: path.join(baseHome, ".multi-harness-hub", "AGENTS.md"),
    hubStateDir: path.join(baseHome, ".multi-harness-hub"),
    reloadSignal: path.join(baseHome, ".multi-harness-hub", "reload-signal.json"),
    vibrancyCssStamp: path.join(baseHome, ".multi-harness-hub", "vibrancy-css-stamp.json"),
  };
}

// 过滤厂商桌面端私有的内置辅助进程（如 ChatGPT.app 自带 node_repl / computer-use），避免误同步给其他工具
// Exclude vendor-bundled private helper binaries so only user/portable MCP servers sync across harnesses
function isVendorInternalMcpServer(name, cfg = {}) {
  const lowName = String(name || "").toLowerCase();
  const cmd = String(cfg.command || "");
  if (
    cmd.includes("/Applications/ChatGPT.app/") ||
    cmd.includes("Codex Computer Use.app") ||
    cmd.includes("SkyComputerUseClient")
  ) {
    return true;
  }
  if (lowName === "computer-use" && cmd.startsWith("./")) return true;
  return false;
}

// 所有配置写入复用同一个原子替换实现。每个目标保留最近三份非空原文。
function writeFileSafeWithBackup(filePath, content, previous, defaultMode = 0o600) {
  if (previous === content) return;
  withFileLockSync(filePath, () => {
    if (readConfigText(filePath) !== previous) throw new Error("Configuration changed, please retry");
    let obsolete = [];
    if (previous) {
      const target = fs.realpathSync(filePath);
      const dir = path.dirname(target);
      const prefix = path.basename(target) + ".hub-bak.";
      const suffix = Date.now() + "." + process.pid + "." + process.hrtime.bigint();
      fs.writeFileSync(path.join(dir, prefix + suffix), previous, { flag: "wx", mode: 0o600 });
      const backups = fs.readdirSync(dir).filter(name => name.startsWith(prefix) &&
        /^\d+(?:\.\d+\.\d+)?$/.test(name.slice(prefix.length))).sort();
      obsolete = backups.slice(0, -3).map(name => path.join(dir, name));
    }
    atomicWriteTextSync(filePath, content, { defaultMode, expectedText: previous });
    for (const old of obsolete) {
      try { fs.unlinkSync(old); } catch { /* 备份轮转失败不改变本次写入结果。 */ }
    }
  });
}

// 不存在与读取失败必须区分，权限错误不能退化为新建空配置。
function readConfigText(filePath) {
  try { return fs.readFileSync(filePath, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// 语法无效、数组或标量都不能作为配置对象重写。
function parseConfigObject(raw) {
  if (!raw?.trim()) return {};
  const parsed = JSON.parse(raw.trim());
  if (!isJsonObject(parsed)) throw new Error("Expected a JSON object");
  return parsed;
}

function readJsonObjectSafe(filePath) {
  try { return parseConfigObject(readConfigText(filePath)); }
  catch { return null; }
}

/* ---- 零依赖 TOML [mcp_servers.*] 解析与无损局部更新器 / Surgical Codex TOML MCP codec ---- */

// 剥离 TOML 单引号或双引号字符串外壳并还原转义字符
function _unquoteTomlString(raw) {
  const s = String(raw || "").trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1);
  }
  return s;
}

// 解析 TOML 方括号字符串数组（如 `args = ["-y", "@upstash/context7-mcp"]`）
function _parseTomlStringArray(raw) {
  const s = String(raw || "").trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];

  const items = [];
  let cur = "";
  let quote = "";
  let esc = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (esc) esc = false;
      else if (ch === "\\" && quote === '"') esc = true;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      const val = _unquoteTomlString(cur);
      if (val !== "") items.push(val);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(_unquoteTomlString(cur));
  return items;
}

// 匹配并解析 Codex `config.toml` 中的 `[mcp_servers.<name>]`（兼容裸键、双引号键与单引号键）及其 `.env` 子表头
function _parseMcpTableHeader(headerInner) {
  const m = headerInner.match(
    /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:"((?:\\.|[^"\\])+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\s*\.\s*(?:"((?:\\.|[^"\\])+)"|'([^']+)'|([A-Za-z0-9_-]+)))?$/
  );
  if (!m) return null;
  const name = m[1] !== undefined ? _unquoteTomlString(`"${m[1]}"`) : m[2] !== undefined ? m[2] : m[3];
  const subKey = m[4] !== undefined ? _unquoteTomlString(`"${m[4]}"`) : m[5] !== undefined ? m[5] : m[6] || "";
  return { name, isEnv: subKey === "env", isSubtable: Boolean(subKey), subKey };
}

// 零依赖解析 Codex `config.toml` 中配置的所有 `[mcp_servers.*]` 服务条目
function parseCodexMcpToml(raw) {
  const servers = new Map();
  if (!raw || typeof raw !== "string") return servers;

  let current = null;
  for (const { clean: trimmed, table } of tomlStatements(raw)) {
    if (table !== null) {
      current = _parseMcpTableHeader(table);
      if (current && !servers.has(current.name)) {
        servers.set(current.name, { command: "", args: [], url: "", env: {}, enabled: true });
      }
      continue;
    }

    if (!current || (current.isSubtable && !current.isEnv)) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const rawKey = trimmed.slice(0, eqIdx).trim();
    const rawVal = trimmed.slice(eqIdx + 1).trim();

    const key = _unquoteTomlString(rawKey);
    const entry = servers.get(current.name);
    if (current.isEnv) {
      entry.env[key] = _unquoteTomlString(rawVal);
    } else if (key === "command") {
      entry.command = _unquoteTomlString(rawVal);
    } else if (key === "args") {
      entry.args = _parseTomlStringArray(rawVal);
    } else if (key === "url") {
      entry.url = _unquoteTomlString(rawVal);
    } else if (key === "enabled") {
      entry.enabled = rawVal !== "false";
    }
  }

  return servers;
}

// 将包含特殊字符（如点号或空格）的 TOML 键名安全加引号格式化
function _formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(String(key));
}

// 将单个标准化 MCP Server 描述对象序列化为 Codex `config.toml` 段落文本（无损保留原段落中的 `enabled` 与 `bearer_token_env_var` 等扩展配置行）
function _serializeCodexMcpBlock(name, srv, preservedExtras = null) {
  const safeName = _formatTomlKey(name);
  const lines = [`[mcp_servers.${safeName}]`];
  if (srv.url) {
    lines.push(`url = ${JSON.stringify(srv.url)}`);
  } else if (srv.command) {
    lines.push(`command = ${JSON.stringify(srv.command)}`);
    const argsList = Array.isArray(srv.args) ? srv.args.map((a) => JSON.stringify(String(a))).join(", ") : "";
    lines.push(`args = [${argsList}]`);
  }
  const enabledVal =
    typeof srv.enabled === "boolean"
      ? srv.enabled
      : typeof preservedExtras?.enabled === "boolean"
        ? preservedExtras.enabled
        : true;
  lines.push(`enabled = ${enabledVal ? "true" : "false"}`);
  if (Array.isArray(preservedExtras?.extraMainLines)) {
    for (const extraLine of preservedExtras.extraMainLines) {
      lines.push(extraLine);
    }
  }

  const envEntries = Object.entries(srv.env || {}).filter(([k, v]) => k && v !== undefined && v !== null);
  if (envEntries.length > 0) {
    if (preservedExtras?.inlineEnv) throw new Error("Cannot combine inline env with an env table");
    lines.push("", `[mcp_servers.${safeName}.env]`);
    for (const [k, v] of envEntries) {
      lines.push(`${_formatTomlKey(k)} = ${JSON.stringify(String(v))}`);
    }
  }
  if (Array.isArray(preservedExtras?.extraSubBlocks) && preservedExtras.extraSubBlocks.length > 0) {
    for (const subBlock of preservedExtras.extraSubBlocks) {
      lines.push("", ...subBlock);
    }
  }
  return lines.join("\n");
}

// 剥离 TOML 单行末尾不在引号内的 `#` 注释
function _stripTomlInlineComment(line) {
  let inQ = "";
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (esc) esc = false;
      else if (ch === "\\" && inQ === '"') esc = true;
      else if (ch === inQ) inQ = "";
    } else if (ch === '"' || ch === "'") {
      inQ = ch;
    } else if (ch === "#") {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

// 扫描单行 TOML 中的括号嵌套与三引号多行字符串开闭状态，确保跨行数组（如 `enabled_tools = [...]`）整体完整保留
function _advanceTomlMultilineState(line, state) {
  let i = 0;
  while (i < line.length) {
    if (state.multiQuote) {
      if (state.multiQuote === '"""' && line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith(state.multiQuote, i)) {
        state.multiQuote = "";
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (state.singleQuote) {
      if (state.singleQuote === '"' && line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === state.singleQuote) state.singleQuote = "";
      i++;
      continue;
    }
    if (line[i] === "#") break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.multiQuote = line.slice(i, i + 3);
      i += 3;
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      state.singleQuote = line[i];
      i++;
      continue;
    }
    if (line[i] === "[" || line[i] === "{") state.depth++;
    else if ((line[i] === "]" || line[i] === "}") && state.depth > 0) state.depth--;
    i++;
  }
  state.singleQuote = "";
  return state.depth > 0 || Boolean(state.multiQuote);
}

// 表头只能出现在完整语句之间。保留原行用于回写，按同一边界读取数组、长文本和数组表。
function* tomlStatements(raw) {
  const state = { depth: 0, multiQuote: "", singleQuote: "" };
  let lines = [];
  for (const line of raw.split(/\r?\n/)) {
    lines.push(line);
    if (_advanceTomlMultilineState(line, state)) continue;
    const clean = lines.map(_stripTomlInlineComment).join("\n").trim();
    const table = lines.length === 1 && clean.startsWith("[") && clean.endsWith("]")
      ? clean.slice(1, -1).trim() : null;
    yield { lines, clean, table };
    lines = [];
  }
  if (lines.length) throw new Error("Unterminated TOML value");
}

// 只替换目标服务。子表和未知字段按完整语句保留，防止说明文字或其他表被误删。
function upsertCodexMcpToml(existingRaw, serversMap) {
  const targetNames = new Set(Object.keys(serversMap || {}));
  if (targetNames.size === 0) return existingRaw || "";

  const keptLines = [];
  const preservedByServer = new Map();
  const managedKeys = new Set(["url", "command", "args", "enabled"]);
  let active = null;
  let section = null;
  let extraBlock = null;
  for (const { lines, clean, table } of tomlStatements(existingRaw || "")) {
    if (table !== null) {
      section = _parseMcpTableHeader(table);
      active = null;
      extraBlock = null;
      if (section && targetNames.has(section.name)) {
        if (!preservedByServer.has(section.name)) {
          preservedByServer.set(section.name, { extraMainLines: [], extraSubBlocks: [] });
        }
        active = preservedByServer.get(section.name);
        if (section.isSubtable && !section.isEnv) {
          extraBlock = lines;
          active.extraSubBlocks.push(extraBlock);
        }
        continue;
      }
    }
    if (!active) {
      for (const line of lines) keptLines.push(line);
    } else if (extraBlock) {
      if (lines[0].trim()) {
        for (const line of lines) extraBlock.push(line);
      }
    } else if (section.isEnv) {
      if (lines.length > 1) throw new Error("Cannot rewrite a multiline environment value");
    } else {
      const eq = clean.indexOf("=");
      if (eq < 0) continue;
      const rawKey = clean.slice(0, eq).trim();
      const key = _unquoteTomlString(rawKey);
      if (key === "enabled") active.enabled = clean.slice(eq + 1).trim() !== "false";
      if (!managedKeys.has(key)) {
        if (/^(?:env|"env"|'env')(?:\s*\.|$)/.test(rawKey)) active.inlineEnv = true;
        for (const line of lines) active.extraMainLines.push(line);
      }
    }
  }

  while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === "") {
    keptLines.pop();
  }

  const blocks = [];
  for (const [name, srv] of Object.entries(serversMap)) {
    if (!srv) continue;
    blocks.push(_serializeCodexMcpBlock(name, srv, preservedByServer.get(name) || null));
  }
  if (blocks.length === 0) {
    return keptLines.length > 0 ? keptLines.join("\n") + "\n" : "";
  }

  const prefix = keptLines.length > 0 ? keptLines.join("\n") + "\n\n" : "";
  return prefix + blocks.join("\n\n") + "\n";
}

// 将不同厂商格式（Stdio 命令或 HTTP URL）的 MCP Server 配置统一成标准结构
function normalizeServerRecord(name, raw = {}) {
  const url = String(raw.url || raw.serverUrl || "").trim();
  const command = String(raw.command || "").trim();
  if (!url && !command) return null;
  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [];
  const env = {};
  if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
    for (const [k, v] of Object.entries(raw.env)) {
      if (k && v !== undefined && v !== null) env[k] = String(v);
    }
  }
  return {
    name: String(name).trim(),
    transport: url ? "http" : "stdio",
    command: url ? "" : command,
    args: url ? [] : args,
    url,
    env,
    envCount: Object.keys(env).length,
  };
}

// 扫描并合并三家工具当前已配置的全部可移植 MCP Servers
// Discover and merge all portable MCP servers across Antigravity, Codex, and Claude Code
function discoverMcpCatalog(baseHome = HOME) {
  const paths = resolveConfigPaths(baseHome);
  const byName = new Map();

  // 过滤掉厂商私有内置服务后，将可移植的 MCP 服务归并到跨模型目录表
  const recordHit = (harnessId, name, rawCfg) => {
    if (!name || isVendorInternalMcpServer(name, rawCfg)) return;
    const norm = normalizeServerRecord(name, rawCfg);
    if (!norm) return;
    if (!byName.has(norm.name)) {
      byName.set(norm.name, { ...norm, presentIn: [harnessId] });
    } else {
      const cur = byName.get(norm.name);
      if (!cur.presentIn.includes(harnessId)) cur.presentIn.push(harnessId);
      // 合并另一家配置中补充的环境变量键，已有的同名键保持优先不覆盖
      if (norm.envCount > 0) {
        cur.env = { ...norm.env, ...cur.env };
        cur.envCount = Object.keys(cur.env).length;
      }
    }
  };

  // 1. Antigravity
  const agyJson = readJsonObjectSafe(paths.antigravityMcp);
  if (agyJson && agyJson.mcpServers && typeof agyJson.mcpServers === "object") {
    for (const [name, cfg] of Object.entries(agyJson.mcpServers)) {
      recordHit("antigravity", name, cfg);
    }
  }

  // 2. Codex
  if (fs.existsSync(paths.codexToml)) {
    try {
      const tomlMap = parseCodexMcpToml(fs.readFileSync(paths.codexToml, "utf8"));
      for (const [name, cfg] of tomlMap.entries()) {
        if (cfg.enabled === false) continue;
        recordHit("codex", name, cfg);
      }
    } catch {}
  }

  // 3. Claude Code
  const claudeJson = readJsonObjectSafe(paths.claudeJson);
  if (claudeJson && claudeJson.mcpServers && typeof claudeJson.mcpServers === "object") {
    for (const [name, cfg] of Object.entries(claudeJson.mcpServers)) {
      recordHit("claude", name, cfg);
    }
  }

  const servers = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  return { servers, paths };
}

// 三家共用按文件隔离的读改写流程，Codex 保留 TOML 扩展字段，另两家只替换指定的服务。
function updateMcpConfigs(paths, targets, plan) {
  const completed = [];
  const errors = [];
  const files = { antigravity: paths.antigravityMcp, codex: paths.codexToml, claude: paths.claudeJson };
  for (const [id, file] of Object.entries(files)) {
    if (targets && !targets.has(id)) continue;
    try {
      const raw = readConfigText(file);
      const doc = id === "codex" ? null : parseConfigObject(raw);
      if (doc && Object.hasOwn(doc, "mcpServers") && !isJsonObject(doc.mcpServers)) {
        throw new Error("Expected mcpServers to be a JSON object");
      }
      const entries = doc ? new Map(Object.entries(doc.mcpServers || {})) : parseCodexMcpToml(raw);
      const changes = plan(id, entries);
      if (!changes) continue;
      if (Object.keys(changes).length) {
        let next;
        if (doc) {
          for (const [name, value] of Object.entries(changes)) {
            if (value === null) entries.delete(name);
            else entries.set(name, value);
          }
          next = JSON.stringify({ ...doc, mcpServers: Object.fromEntries(entries) }, null, 2) + "\n";
        } else {
          next = upsertCodexMcpToml(raw || "", changes);
        }
        writeFileSafeWithBackup(file, next, raw);
      }
      completed.push(id);
    } catch (error) {
      const reason = error instanceof SyntaxError ? "Invalid JSON syntax" : error.message;
      errors.push(id + " " + path.basename(file) + " · " + reason);
    }
  }
  return { completed, errors };
}

// 在各家原生格式之间只传递可移植的连接参数。
function syncMcpServers({
  servers = [],
  targetHarnesses = ["antigravity", "codex", "claude"],
  baseHome = HOME,
} = {}) {
  const valid = (Array.isArray(servers) ? servers : []).filter(s => s?.name)
    .map(s => normalizeServerRecord(s.name, s)).filter(s => s?.name);
  if (!valid.length) return { ok: false, error: "No valid MCP servers provided to sync" };
  const { completed, errors } = updateMcpConfigs(resolveConfigPaths(baseHome), new Set(targetHarnesses), id =>
    Object.fromEntries(valid.map(s => {
      if (id === "codex") return [s.name, s];
      const entry = id === "claude" ? { type: s.transport } : {};
      if (s.url) entry.url = s.url;
      else {
        entry.command = s.command;
        entry.args = s.args;
        if (Object.keys(s.env).length) entry.env = s.env;
      }
      return [s.name, entry];
    })));
  return { ok: completed.length > 0, syncedHarnesses: completed, serverCount: valid.length, errors };
}

const MCP_GUIDANCE_START = "<!-- HUB:MCP-TOOL-GUIDANCE:START -->";
const MCP_GUIDANCE_END = "<!-- HUB:MCP-TOOL-GUIDANCE:END -->";

// 注入到三家全局规则的精炼 MCP 自动调用指引：使用闭合注释标记包裹，100% 保留用户原有个性化规则（如模型偏好），不产生多余备份
// Fenced MCP auto-invocation guidance block losslessly upserted into each harness's global rules without clobbering user rules
const HUB_MCP_TOOL_GUIDANCE_BLOCK = [
  MCP_GUIDANCE_START,
  "## Multi-Harness Hub (`harness-hub` MCP) — Automatic Tool Invocation",
  "",
  "When working in projects connected to the `harness-hub` MCP server, proactively invoke these tools in the background based on user intent — never ask the user to manually configure roles or open settings panels:",
  "- **Zero-Config Natural-Language Multi-Agent Assignment**: Whenever the user assigns work across agents in chat (e.g. \"you implement X and have Claude/Codex review or build Y\"), automatically materialize the ordered workflow steps in the background via `hub_task_propose_dag` (or `hub_squad_orchestrate`), update your own step via `hub_task_update_status`, and hand off peer steps directly via `hub_handoff_to_session` so the Nexus Workflow Board reflects who does what and in what order automatically.",
  "- **Universal Bi-Directional Side Chat Handoff**: Call `hub_handoff_to_session` (`targetHarness: \"antigravity\" | \"codex\" | \"claude\"` or `targetRoleId: \"builder\" | \"reviewer\"`) to send work, audit findings, or follow-ups directly to any peer Side Chat session (`hub_handoff_to_codex` remains available as a Codex shortcut). Use `mode=continue` for follow-ups, reuse `taskId`, and never resend on an uncertain receipt.",
  "- **Cross-Model Second Opinion & Ephemeral `/side` Review**: Call `hub_ask_peer_agent` (`targetHarness: \"codex\" | \"claude\"`, optional `contextHandle: \"@diff\" | \"@file:/abs/path\"`) to get a zero-persistence read-only review, bug check, or architectural second opinion without polluting session history.",
  "- **Peer Agent Sync & Shared Memory**: Call `hub_read_project_memory` / `hub_write_project_memory` to align on `SHARED_MEMORY.md` & `CONTEXT.md`, and `hub_list_sessions` / `hub_read_peer_session` / `hub_read_git_diff` to inspect peer agent progress.",
  "- **Closed-Loop Review-Fix & Background Role Sync**: Call `hub_squad_orchestrate` (`operation: \"recommend\" | \"configure\" | \"summon\" | \"notify_roles\" | \"advance_loop\" | \"save_preset\"`) in the background to sync `SHARED_MEMORY.md` role duties and drive automated `Builder ⇄ Reviewer` closed-loop rework (`verdict: \"request_changes\" | \"approved\"`, circuit-breaker protected with a final human release gate).",
  "- **Multi-Agent Task DAG**: Call `hub_task_propose_dag`, `hub_task_list`, and `hub_task_update_status` to coordinate subtasks across Antigravity, Codex, and Claude Code.",
  "- **Slides / Prototypes / Structured Specs**: Call `hub_deck_*` (Slides/PPT -> `.html`), `hub_canvas_*` (Architecture/UI Prototype -> `.html`), or `hub_doc_*` (PRD/Spec -> `.md`); pass `outputPath` when saving deliverables directly into the workspace (VS Code opens `.html` in Browser Mode and `.md` in Reading Mode automatically).",
  "- **LAN Live Room & Localhost Port Preview**: Call `hub_room_create_or_join`, `hub_room_expose_port`, or `hub_room_share_artifact` when sharing live state or exposing a local dev server port on LAN.",
  MCP_GUIDANCE_END,
].join("\n");

// 在保留用户原有全部自定义规则的前提下，幂等插入或原地更新 `harness-hub` MCP 工具调用指引块
function upsertMcpGuidanceText(existingText = "") {
  const raw = String(existingText || "");
  const startIdx = raw.indexOf(MCP_GUIDANCE_START);
  const endIdx = raw.indexOf(MCP_GUIDANCE_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = raw.slice(0, startIdx).trimEnd();
    const after = raw.slice(endIdx + MCP_GUIDANCE_END.length).trim();
    const parts = [before, HUB_MCP_TOOL_GUIDANCE_BLOCK, after].filter(Boolean);
    return `${parts.join("\n\n")}\n`;
  }
  const trimmed = raw.trimEnd();
  return trimmed
    ? `${trimmed}\n\n${HUB_MCP_TOOL_GUIDANCE_BLOCK}\n`
    : `${HUB_MCP_TOOL_GUIDANCE_BLOCK}\n`;
}

// 无损将 `harness-hub` MCP 自动触发指引同步至已安装的各家全局规则文件（仅在内容实际变化时写入，绝不覆盖用户手写规则）
// Idempotently upsert the fenced `harness-hub` MCP tool-invocation block into installed harness global rules
function ensureMcpToolGuidanceInHarnesses(baseHome = HOME) {
  const paths = resolveConfigPaths(baseHome);
  const updated = [];
  const targets = [
    { id: "antigravity", vendorDir: path.join(baseHome, ".gemini"), rulePath: paths.antigravityRules },
    { id: "codex", vendorDir: path.join(baseHome, ".codex"), rulePath: paths.codexRules },
    { id: "claude", vendorDir: path.join(baseHome, ".claude"), rulePath: paths.claudeRules },
  ];

  for (const t of targets) {
    try {
      if (!fs.existsSync(t.vendorDir) && !fs.existsSync(t.rulePath)) continue;
      const prev = readConfigText(t.rulePath);
      const next = upsertMcpGuidanceText(prev);
      if (next !== prev) {
        writeFileSafeWithBackup(t.rulePath, next, prev, 0o644);
        updated.push(t.id);
      }
    } catch {}
  }

  if (fs.existsSync(paths.sharedRules)) {
    try {
      const prevShared = fs.readFileSync(paths.sharedRules, "utf8");
      const nextShared = upsertMcpGuidanceText(prevShared);
      if (nextShared !== prevShared) {
        writeFileSafeWithBackup(paths.sharedRules, nextShared, prevShared, 0o644);
      }
    } catch {}
  }

  return { ok: true, updated };
}

// 初始化或读取统一全局规则源文件 ~/.multi-harness-hub/AGENTS.md（若不存在则自动从已有规则继承）
// Ensure the shared master global instructions file exists, seeding from existing harness rules if present
function ensureSharedGlobalRulesFile(baseHome = HOME) {
  const paths = resolveConfigPaths(baseHome);
  if (fs.existsSync(paths.sharedRules)) {
    return paths.sharedRules;
  }

  let seedContent = "";
  for (const candidate of [paths.codexRules, paths.claudeRules, paths.antigravityRules]) {
    if (fs.existsSync(candidate)) {
      try {
        const txt = fs.readFileSync(candidate, "utf8").trim();
        if (txt) {
          seedContent = txt + "\n";
          break;
        }
      } catch {}
    }
  }

  if (!seedContent) {
    seedContent = [
      "# Global Agent Instructions",
      "",
      "<!-- Edit this file and save (⌘S / Ctrl+S) to sync automatically across Antigravity, Codex, and Claude Code. -->",
      "",
      "- Keep changes minimal, modular, and backward-compatible.",
      "- Verify edge cases and run relevant tests before finishing.",
      "",
    ].join("\n");
  }

  seedContent = upsertMcpGuidanceText(seedContent);
  fs.mkdirSync(path.dirname(paths.sharedRules), { recursive: true });
  try {
    atomicWriteTextSync(paths.sharedRules, seedContent, { expectedText: null });
  } catch (error) {
    if (error.code !== "EEXIST" || !fs.statSync(paths.sharedRules).isFile()) throw error;
  }
  return paths.sharedRules;
}

// 将共享全局规则一键同步到 Antigravity (~/.gemini/config/AGENTS.md)、Codex (~/.codex/AGENTS.md) 与 Claude (~/.claude/CLAUDE.md)
// Propagate shared global rules file across all 3 harnesses with safe backups
function syncGlobalRulesToHarnesses({
  sourceFile = "",
  targetHarnesses = ["antigravity", "codex", "claude"],
  baseHome = HOME,
} = {}) {
  const paths = resolveConfigPaths(baseHome);
  const src = sourceFile || paths.sharedRules;
  if (!fs.existsSync(src)) {
    return { ok: false, error: "Shared rules file does not exist" };
  }

  const content = fs.readFileSync(src, "utf8");
  if (!content.trim()) {
    return { ok: false, error: "Rules file is empty; skipped overwriting harness rules" };
  }

  const destMap = {
    antigravity: paths.antigravityRules,
    codex: paths.codexRules,
    claude: paths.claudeRules,
  };

  const synced = [];
  for (const h of targetHarnesses) {
    const dst = destMap[h];
    if (!dst) continue;
    writeFileSafeWithBackup(dst, content, readConfigText(dst), 0o644);
    synced.push(h);
  }
  return { ok: synced.length > 0, syncedHarnesses: synced };
}

// 只补齐缺失的原生步骤展示选项，保留用户已设置的值，单个配置损坏不影响其他客户端。
function ensureNativeThinkingEnabled(baseHome = HOME) {
  const updated = [];

  // Antigravity 使用已有的 userSettings，Claude 可在已安装的配置目录中新建 settings.json。
  function addJsonDefaults(id, file, defaults, section) {
    try {
      const raw = readConfigText(file);
      if (raw === null && (section || !fs.existsSync(path.dirname(file)))) return;
      const doc = parseConfigObject(raw);
      const current = section ? (Object.hasOwn(doc, section) ? doc[section] : {}) : doc;
      if (!isJsonObject(current) || Object.keys(defaults).every(key => Object.hasOwn(current, key))) return;
      const settings = { ...defaults, ...current };
      const next = section ? { ...doc, [section]: settings } : settings;
      writeFileSafeWithBackup(file, JSON.stringify(next, null, 2) + "\n", raw);
      updated.push(id);
    } catch { /* 保留无法安全更新的配置。 */ }
  }

  addJsonDefaults("antigravity", path.join(baseHome, ".gemini", "config", "config.json"), {
    verboseConversationSteps: true, verboseAgentChat: true, contextUsageIndicatorEnabled: true,
  }, "userSettings");
  addJsonDefaults("claude", path.join(baseHome, ".claude", "settings.json"), {
    alwaysThinkingEnabled: true, showThinkingSummaries: true,
  });

  // 不给旧版 Codex 创建未知表，也不把多行示例里的文字当成真实配置。
  try {
    const file = path.join(baseHome, ".codex", "config.toml");
    const original = readConfigText(file);
    if (original !== null) {
      const statements = [...tomlStatements(original)];
      let table = "";
      let features = null;
      let desktop = null;
      let hasSummary = false;
      for (const statement of statements) {
        if (statement.table !== null) {
          table = _unquoteTomlString(statement.table);
          if (table === "features") features = statement;
          if (table === "desktop") desktop = statement;
          continue;
        }
        const key = _unquoteTomlString(statement.clean.split("=", 1)[0]);
        if (!table && key === "model_reasoning_summary") hasSummary = true;
        if (table === "features" && key === "concurrent_reasoning_summaries") features = null;
        if (table === "desktop" && key === "conversationDetailMode") desktop = null;
      }
      if (features) features.lines.push("concurrent_reasoning_summaries = true");
      if (desktop) desktop.lines.push('conversationDetailMode = "STEPS_EXECUTION"');
      if (!hasSummary || features || desktop) {
        const lines = statements.flatMap(statement => statement.lines);
        if (!hasSummary) lines.unshift('model_reasoning_summary = "detailed"');
        writeFileSafeWithBackup(file, lines.join(original.includes("\r\n") ? "\r\n" : "\n"), original);
        updated.push("codex");
      }
    }
  } catch { /* 保留无法安全更新的配置。 */ }

  return { updated };
}

// 注册服务与检测更新共用 VS Code 本地安装记录，保留从源码启动和无索引安装的兼容性。
function installedHubEntry(extensionPath, indexPath = "") {
  try {
    const file = indexPath || path.join(path.dirname(extensionPath), "extensions.json");
    const records = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(records)) {
      return records.find(row => String(row?.identifier?.id || "").toLowerCase() === "open-harness.multi-harness-hub");
    }
  } catch { /* 便携安装可能没有登记文件。 */ }
  return null;
}

// 注册当前安装的 MCP 服务，旧窗口的延迟启动不能覆盖已升级或回退的路径。
function registerBuiltinHubMcpServer({
  serverScriptPath,
  nodeBin = "",
  baseHome = HOME,
} = {}) {
  if (!serverScriptPath || !fs.existsSync(serverScriptPath)) {
    return { ok: false, registered: [], error: "hubMcpServer.js script path not found" };
  }
  const root = path.resolve(path.dirname(serverScriptPath), "../..");
  const installed = /^open-harness\.multi-harness-hub-(\d+\.\d+\.\d+)(?:-[\w.-]+)?$/i.exec(path.basename(root));
  const active = installed && installedHubEntry(root);
  if (active?.version && active.version !== installed[1]) {
    return { ok: false, registered: [], errors: [], error: "A different Hub version is active. Reload this window." };
  }
  const paths = resolveConfigPaths(baseHome);
  const canonicalStandaloneMcp = path.join(baseHome, ".multi-harness-hub", "bin", "hubMcpServer.cjs");
  const isDefaultExtensionMcp =
    path.basename(serverScriptPath) === "hubMcpServer.js" &&
    path.basename(path.dirname(serverScriptPath)) === "mcp";
  const effectiveScriptPath =
    isDefaultExtensionMcp && fs.existsSync(canonicalStandaloneMcp)
      ? canonicalStandaloneMcp
      : serverScriptPath;
  const command = resolveStandaloneNodeCommand(nodeBin);
  const electron = !/^node(?:\.exe)?$/i.test(path.basename(command));
  const { completed: registered, errors } = updateMcpConfigs(paths, null, (id, entries) => {
    const prev = entries.get("harness-hub");
    if (prev?.command === command && Array.isArray(prev.args) && prev.args[0] === effectiveScriptPath &&
        (!electron || prev.env?.ELECTRON_RUN_AS_NODE === "1")) return {};

    // 升级脚本路径时沿用本机的禁用状态、超时及自定义环境变量。
    const entry = isJsonObject(prev) && !prev.url && !prev.serverUrl ? { ...prev } : {};
    if (id === "claude") entry.type = "stdio";
    entry.command = command;
    entry.args = [effectiveScriptPath];
    if (electron) entry.env = { ...entry.env, ELECTRON_RUN_AS_NODE: "1" };
    return { "harness-hub": entry };
  });
  const orcaSync = registerOrcaBotToolsMcpServer({ serverScriptPath: effectiveScriptPath, nodeBin: command, baseHome });
  if (orcaSync.ok && orcaSync.updated) registered.push("orca");
  return { ok: registered.length > 0, registered, errors, orcaBotToolsPath: orcaSync.botToolsPath || "" };
}

// 只移除当前安装拥有的条目，保留其他安装的服务和指引。
function unregisterBuiltinHubMcpServer({
  baseHome = HOME,
  serverScriptPath = path.resolve(__dirname, "../mcp/hubMcpServer.js"),
} = {}) {
  const paths = resolveConfigPaths(baseHome);
  const { completed: removed, errors } = updateMcpConfigs(paths, null, (_, entries) => {
    const args = entries.get("harness-hub")?.args;
    const ownsEntry = Array.isArray(args) && args.length === 1 && typeof args[0] === "string" &&
      path.isAbsolute(args[0]) && path.resolve(args[0]) === path.resolve(serverScriptPath);
    return ownsEntry ? { "harness-hub": null } : null;
  });

  const blockRe =
    /\n?<!-- HUB:MCP-TOOL-GUIDANCE:START -->[\s\S]*?<!-- HUB:MCP-TOOL-GUIDANCE:END -->\n?/g;
  const rulePaths = { antigravity: paths.antigravityRules, codex: paths.codexRules, claude: paths.claudeRules };
  for (const harness of removed) {
    const rulePath = rulePaths[harness];
    try {
      if (rulePath && fs.existsSync(rulePath)) {
        const prev = fs.readFileSync(rulePath, "utf8");
        if (prev.includes("<!-- HUB:MCP-TOOL-GUIDANCE:START -->")) {
          const next = prev.replace(blockRe, "\n").replace(/\n{3,}/g, "\n\n").trim();
          writeFileSafeWithBackup(rulePath, next ? next + "\n" : "", prev, 0o644);
        }
      }
    } catch {}
  }

  return { ok: !errors.length, removed, errors };
}

// 写入跨进程重载信号文件（~/.multi-harness-hub/reload-signal.json）：
// 为什么需要它：当用户在终端执行 deploy.js 或外部脚本更新了配置/主题/VSIX 时，正在运行的 VS Code 扩展宿主无法收到 CLI 回调；
// 通过原子落盘带唯一 signalId 的信号文件，扩展宿主监听到变化即可立即弹出「Reload Window」确认弹窗。
// Atomically write a cross-process reload signal so running VS Code windows immediately pop up a Reload prompt after CLI deploys/updates.
function writeReloadSignal({
  reason = "Multi-Harness Hub configuration or extension package was updated.",
  source = "cli",
  buildId = "",
  baseHome = HOME,
} = {}) {
  try {
    const { hubStateDir, reloadSignal } = resolveConfigPaths(baseHome);
    fs.mkdirSync(hubStateDir, { recursive: true });
    const now = Date.now();
    const rand = Math.random().toString(36).slice(2, 8);
    const signal = {
      signalId: `${now}-${process.pid}-${rand}`,
      timestamp: now,
      reason: String(reason || "").trim() || "Configuration updated.",
      source: String(source || "cli").trim(),
      buildId: String(buildId || "").trim(),
    };
    const tmpPath = `${reloadSignal}.tmp.${process.pid}.${now}`;
    fs.writeFileSync(tmpPath, JSON.stringify(signal, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, reloadSignal);
    return { ok: true, signalPath: reloadSignal, signal };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// 安全读取当前磁盘上的重载信号；若文件不存在或损坏则返回 null，绝不阻塞启动
// Safely read the latest cross-process reload signal from disk (returns null when absent or malformed).
function readReloadSignal(baseHome = HOME) {
  const { reloadSignal } = resolveConfigPaths(baseHome);
  const doc = readJsonObjectSafe(reloadSignal);
  if (!doc || typeof doc.signalId !== "string" || !doc.signalId.trim()) return null;
  return {
    signalId: doc.signalId.trim(),
    timestamp: Number(doc.timestamp) || 0,
    reason: String(doc.reason || ""),
    source: String(doc.source || ""),
    buildId: String(doc.buildId || ""),
  };
}

// 读取已安装扩展目录的磁盘构建指纹（组合 VSIX 内嵌 build-meta.json、extensions.json 安装时间戳与 package.json mtime）：
// 为什么不能只看版本号：日常迭代经常在不改 2.0.0 版本号的情况下重新打包并 `code --install-extension --force` 覆盖安装，
// VS Code 原生因为版本号未变不会弹重载框；对比此组合指纹即可 100% 捕获同版本覆盖重装。
// Compute a composite on-disk build stamp for the installed extension so same-version `--force` VSIX reinstalls are always detected.
function readInstalledExtensionStamp(extensionPath, extensionsJsonPath = "") {
  if (!extensionPath) return "";
  const parts = [];
  try {
    const metaPath = path.join(extensionPath, "build-meta.json");
    if (fs.existsSync(metaPath)) {
      const meta = readJsonObjectSafe(metaPath);
      if (meta?.buildId) parts.push(`build:${meta.buildId}`);
    }
  } catch {}

  const hit = installedHubEntry(extensionPath, extensionsJsonPath);
  if (hit?.metadata?.installedTimestamp) parts.push(`inst:${hit.metadata.installedTimestamp}`);
  if (hit?.version) parts.push(`ver:${hit.version}`);

  if (parts.length === 0) {
    try {
      const pkgPath = path.join(extensionPath, "package.json");
      if (fs.existsSync(pkgPath)) {
        const st = fs.statSync(pkgPath);
        parts.push(`pkg:${Math.round(st.mtimeMs)}`);
      }
    } catch {}
  }
  return parts.join("|");
}

// 记录毛玻璃样式写入 out/main.js 时的标记、时间戳与进程 PID
function recordVibrancyMarkerStamp({
  marker = VIBRANCY_SIDE_DROPZONE_MARKER,
  hadMarkerBefore = false,
  patchedDuringPid = 0,
  nowMs = Date.now(),
  baseHome = HOME,
} = {}) {
  try {
    const cleanMarker = String(marker || VIBRANCY_SIDE_DROPZONE_MARKER).trim();
    const { hubStateDir, vibrancyCssStamp } = resolveConfigPaths(baseHome);
    fs.mkdirSync(hubStateDir, { recursive: true });
    const rawPrev = readJsonObjectSafe(vibrancyCssStamp) || {};
    const prevMarkers =
      rawPrev.markers && typeof rawPrev.markers === "object" && !Array.isArray(rawPrev.markers)
        ? { ...rawPrev.markers }
        : {};
    if (
      typeof rawPrev.marker === "string" &&
      rawPrev.marker.trim() &&
      Number(rawPrev.patchedAtMs) > 0 &&
      !prevMarkers[rawPrev.marker.trim()]
    ) {
      prevMarkers[rawPrev.marker.trim()] = {
        marker: rawPrev.marker.trim(),
        patchedAtMs: Number(rawPrev.patchedAtMs) || 0,
        patchedDuringPid: Number(rawPrev.patchedDuringPid) || 0,
      };
    }
    const existing = prevMarkers[cleanMarker];
    if (hadMarkerBefore && existing && existing.patchedAtMs > 0) {
      return { ok: true, stamp: existing, newlyPatched: false };
    }
    const entry = {
      marker: cleanMarker,
      patchedAtMs: Number(nowMs) || Date.now(),
      patchedDuringPid: Number(patchedDuringPid) || 0,
    };
    prevMarkers[cleanMarker] = entry;
    const primaryTop = prevMarkers[VIBRANCY_SIDE_DROPZONE_MARKER] || entry;
    const doc = {
      marker: primaryTop.marker,
      patchedAtMs: primaryTop.patchedAtMs,
      patchedDuringPid: primaryTop.patchedDuringPid,
      markers: prevMarkers,
    };
    const tmpPath = `${vibrancyCssStamp}.tmp.${process.pid}.${entry.patchedAtMs}`;
    fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, vibrancyCssStamp);
    return { ok: true, stamp: entry, newlyPatched: true };
  } catch (err) {
    return { ok: false, stamp: null, newlyPatched: false, error: err?.message || String(err) };
  }
}

// 记录右侧透明拖拽投递层 CSS 补丁时间戳快照
function recordVibrancySideDropzoneStamp(opts = {}) {
  return recordVibrancyMarkerStamp({ ...opts, marker: VIBRANCY_SIDE_DROPZONE_MARKER });
}

// 读取磁盘上记录的指定毛玻璃 CSS 标记补丁时间戳快照
function readVibrancyMarkerStamp(marker = VIBRANCY_SIDE_DROPZONE_MARKER, baseHome = HOME) {
  const cleanMarker = String(marker || VIBRANCY_SIDE_DROPZONE_MARKER).trim();
  const { vibrancyCssStamp } = resolveConfigPaths(baseHome);
  const doc = readJsonObjectSafe(vibrancyCssStamp);
  if (!doc || typeof doc !== "object") return null;
  const sub = doc.markers && typeof doc.markers === "object" ? doc.markers[cleanMarker] : null;
  if (sub && typeof sub === "object" && Number(sub.patchedAtMs) > 0) {
    return {
      marker: cleanMarker,
      patchedAtMs: Number(sub.patchedAtMs) || 0,
      patchedDuringPid: Number(sub.patchedDuringPid) || 0,
    };
  }
  if (typeof doc.marker === "string" && doc.marker.trim() === cleanMarker) {
    return {
      marker: cleanMarker,
      patchedAtMs: Number(doc.patchedAtMs) || 0,
      patchedDuringPid: Number(doc.patchedDuringPid) || 0,
    };
  }
  return null;
}

// 读取磁盘上记录的右侧透明拖拽投递层 CSS 补丁时间戳快照
function readVibrancySideDropzoneStamp(baseHome = HOME) {
  return readVibrancyMarkerStamp(VIBRANCY_SIDE_DROPZONE_MARKER, baseHome);
}

// 读取当前 VS Code Electron 主进程（`process.env.VSCODE_PID`）的真实启动时间戳（毫秒）
function getProcessStartTimeMs(pid) {
  const numPid = Number(pid) || 0;
  if (numPid <= 0) return 0;
  if (process.platform !== "win32") {
    try {
      const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(numPid)], {
        encoding: "utf8",
        timeout: 800,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      }).trim();
      const parsed = Date.parse(out);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } catch {}
    try {
      const out = execFileSync("/bin/ps", ["-o", "etimes=", "-p", String(numPid)], {
        encoding: "utf8",
        timeout: 800,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const sec = Number(out);
      if (Number.isFinite(sec) && sec >= 0) return Date.now() - sec * 1000;
    } catch {}
    return 0;
  }
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[DateTimeOffset](Get-Process -Id ${numPid}).StartTime.ToUniversalTime() | ForEach-Object { $_.ToUnixTimeMilliseconds() }`,
      ],
      { encoding: "utf8", timeout: 1200, stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
    const parsed = Number(out);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  } catch {}
  return 0;
}

// 判断当前运行的 VS Code Electron 主进程内存中是否已经加载了指定的毛玻璃 CSS 标记规则
function evaluateVibrancyMarkerLiveState({
  marker = VIBRANCY_SIDE_DROPZONE_MARKER,
  mainJsText = "",
  mainJsMtimeMs = 0,
  electronPid = 0,
  electronBootMs = 0,
  stamp = null,
} = {}) {
  const cleanMarker = String(marker || VIBRANCY_SIDE_DROPZONE_MARKER).trim();
  const hasOnDisk = Boolean(
    mainJsText.includes("VSCODE-VIBRANCY-START") &&
      mainJsText.includes(cleanMarker)
  );
  if (!hasOnDisk) {
    return { hasOnDisk: false, liveInMemory: false, needsElectronRestart: false };
  }

  // 进程启动时间只有秒级精度。同一进程内刚写入的样式不能因 2 秒容差被误认成已加载。
  const matchingStamp = stamp?.marker === cleanMarker ? stamp : null;
  const patchedAtMs = matchingStamp?.patchedAtMs || mainJsMtimeMs;
  const sameProcess = electronPid > 0 && matchingStamp?.patchedDuringPid === electronPid &&
    (!electronBootMs || electronBootMs <= patchedAtMs);
  const needsElectronRestart = sameProcess || (electronBootMs > 0 && electronBootMs < patchedAtMs - 2000);
  return { hasOnDisk: true, liveInMemory: !needsElectronRestart, needsElectronRestart };
}

// 判断当前运行的 VS Code Electron 主进程内存中是否已经加载了最新版侧聊拖拽投递层 CSS 规则
function evaluateVibrancySideDropzoneLiveState(opts = {}) {
  return evaluateVibrancyMarkerLiveState({ ...opts, marker: VIBRANCY_SIDE_DROPZONE_MARKER });
}

module.exports = {
  VIBRANCY_SIDE_DROPZONE_MARKER,
  VIBRANCY_EXPLORER_SCRATCH_MARKER,
  tomlStatements,
  _unquoteTomlString,
  resolveConfigPaths,
  isVendorInternalMcpServer,
  parseCodexMcpToml,
  upsertCodexMcpToml,
  discoverMcpCatalog,
  syncMcpServers,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
  ensureMcpToolGuidanceInHarnesses,
  ensureNativeThinkingEnabled,
  resolveOrcaDataDir,
  registerOrcaBotToolsMcpServer,
  registerBuiltinHubMcpServer,
  unregisterBuiltinHubMcpServer,
  writeReloadSignal,
  readReloadSignal,
  readInstalledExtensionStamp,
  recordVibrancyMarkerStamp,
  readVibrancyMarkerStamp,
  recordVibrancySideDropzoneStamp,
  readVibrancySideDropzoneStamp,
  getProcessStartTimeMs,
  evaluateVibrancyMarkerLiveState,
  evaluateVibrancySideDropzoneLiveState,
};
