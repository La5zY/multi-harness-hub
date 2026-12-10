/**
 * 跨三家 AI Harness 的 MCP Server 与全局规则（AGENTS.md / CLAUDE.md）无损同步引擎
 * Lossless cross-harness MCP server & global instructions sync engine (Antigravity, Codex, Claude Code).
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { HOME } = require("./workspacePaths");
const { atomicWriteTextSync } = require("./fileStore");

const VIBRANCY_TURN_RAIL_MARKER = "hub-side-turn-rail-v2";
const VIBRANCY_EXPLORER_SCRATCH_MARKER = "hub-standalone-explorer-hide-v3";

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

// 原子写入并保留原文件权限（默认 0600 保护含 token 的配置文件，若目标是软链则穿透写真实文件保持软链不断），同时轮转保留最近 3 份备份
// Atomic write preserving file mode (default 0600) and dotfiles symlinks with bounded 3-copy backup rotation
function writeFileSafeWithBackup(filePath, content, defaultMode = 0o600) {
  let realTarget = path.resolve(String(filePath));
  try {
    if (fs.existsSync(realTarget) && fs.lstatSync(realTarget).isSymbolicLink()) {
      realTarget = fs.realpathSync(realTarget);
    }
  } catch {}
  const dir = path.dirname(realTarget);
  fs.mkdirSync(dir, { recursive: true });

  let fileMode = defaultMode;
  if (fs.existsSync(realTarget)) {
    try {
      const st = fs.statSync(realTarget);
      if (st.mode) fileMode = st.mode & 0o777;
      if (st.size > 0) {
        const bakName = `${path.basename(realTarget)}.hub-bak.${Date.now()}`;
        fs.copyFileSync(realTarget, path.join(dir, bakName));
        const prefix = `${path.basename(realTarget)}.hub-bak.`;
        const baks = fs
          .readdirSync(dir)
          .filter((n) => n.startsWith(prefix))
          .sort();
        while (baks.length > 3) {
          const oldest = baks.shift();
          try {
            fs.unlinkSync(path.join(dir, oldest));
          } catch {}
        }
      }
    } catch {}
  }

  const tmpPath = `${realTarget}.hub-tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: fileMode });
  try {
    if (process.platform !== "win32") fs.chmodSync(tmpPath, fileMode);
  } catch {}
  fs.renameSync(tmpPath, realTarget);
}

// 安全读取 JSON 对象配置文件：文件不存在或空白返回 `{}`，语法损坏返回 `null` 以防误覆盖用户文件
function readJsonObjectSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // 标记文件存在但语法损坏，拒绝盲目覆盖用户已有配置
    return null;
  }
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
    /^mcp_servers\.(?:"((?:\\.|[^"\\])+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.(?:"((?:\\.|[^"\\])+)"|'([^']+)'|([A-Za-z0-9_-]+)))?$/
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
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = _stripTomlInlineComment(line);
    if (!trimmed) continue;

    if (trimmed.startsWith("[") && !trimmed.startsWith("[[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim();
      current = _parseMcpTableHeader(inner);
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

// 仅替换或追加目标 [mcp_servers.<name>] 段落，100% 保留 config.toml 其余所有配置、注释与内置服务
// Surgically replace/append `[mcp_servers.<name>]` sections without touching any unrelated TOML lines
function upsertCodexMcpToml(existingRaw, serversMap) {
  const targetNames = new Set(Object.keys(serversMap || {}));
  if (targetNames.size === 0) return existingRaw || "";

  const lines = (existingRaw || "").split(/\r?\n/);
  const keptLines = [];
  const preservedByServer = new Map();
  let skippingTargetSection = false;
  let activePreserved = null;
  let activeSectionInfo = null;
  let activeExtraSubBlock = null;
  const contState = { depth: 0, multiQuote: "", singleQuote: "", mode: "" };

  const managedKeys = new Set(["url", "command", "args", "enabled"]);

  for (const line of lines) {
    if (skippingTargetSection && contState.mode) {
      if (contState.mode === "extra" && activePreserved) {
        activePreserved.extraMainLines.push(line);
      }
      if (!_advanceTomlMultilineState(line, contState)) {
        contState.mode = "";
      }
      continue;
    }

    const headerCandidate = _stripTomlInlineComment(line);
    if (headerCandidate.startsWith("[[") && headerCandidate.endsWith("]]")) {
      skippingTargetSection = false;
      activePreserved = null;
      activeSectionInfo = null;
      activeExtraSubBlock = null;
      contState.depth = 0;
      contState.multiQuote = "";
      contState.mode = "";
    } else if (
      headerCandidate.startsWith("[") &&
      !headerCandidate.startsWith("[[") &&
      headerCandidate.endsWith("]")
    ) {
      const inner = headerCandidate.slice(1, -1).trim();
      const parsed = _parseMcpTableHeader(inner);
      skippingTargetSection = Boolean(parsed && targetNames.has(parsed.name));
      activeSectionInfo = skippingTargetSection ? parsed : null;
      activeExtraSubBlock = null;
      contState.depth = 0;
      contState.multiQuote = "";
      contState.mode = "";
      if (skippingTargetSection) {
        if (!preservedByServer.has(parsed.name)) {
          preservedByServer.set(parsed.name, {
            enabled: undefined,
            extraMainLines: [],
            extraSubBlocks: [],
          });
        }
        activePreserved = preservedByServer.get(parsed.name);
        if (parsed.isSubtable && !parsed.isEnv) {
          activeExtraSubBlock = [line];
          activePreserved.extraSubBlocks.push(activeExtraSubBlock);
        }
      } else {
        activePreserved = null;
      }
      if (skippingTargetSection) continue;
    }
    if (skippingTargetSection) {
      if (activeExtraSubBlock) {
        if (line.trim() !== "") activeExtraSubBlock.push(line);
      } else if (activePreserved && activeSectionInfo && !activeSectionInfo.isSubtable) {
        const clean = _stripTomlInlineComment(line);
        const eq = clean.indexOf("=");
        if (eq !== -1) {
          const k = _unquoteTomlString(clean.slice(0, eq).trim());
          const rhsRaw = line.slice(line.indexOf("=") + 1);
          const v = clean.slice(eq + 1).trim();
          if (k === "enabled") {
            activePreserved.enabled = v !== "false";
          } else if (k && !managedKeys.has(k)) {
            activePreserved.extraMainLines.push(line);
            if (_advanceTomlMultilineState(rhsRaw, contState)) {
              contState.mode = "extra";
            }
          } else if (k && managedKeys.has(k)) {
            if (_advanceTomlMultilineState(rhsRaw, contState)) {
              contState.mode = "managed";
            }
          }
        }
      }
      continue;
    }
    keptLines.push(line);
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

// 将选定（或新增）的 MCP Servers 一键同步写入指定的目标 Harness 配置文件
// Sync selected or newly added MCP servers into target harnesses with safe backups
function syncMcpServers({
  servers = [],
  targetHarnesses = ["antigravity", "codex", "claude"],
  baseHome = HOME,
} = {}) {
  const paths = resolveConfigPaths(baseHome);
  const validServers = [];
  for (const s of Array.isArray(servers) ? servers : []) {
    const norm = normalizeServerRecord(s?.name, s);
    if (norm && norm.name) validServers.push(norm);
  }
  if (validServers.length === 0) {
    return { ok: false, error: "No valid MCP servers provided to sync" };
  }

  const targets = new Set(targetHarnesses);
  const syncedHarnesses = [];
  const errors = [];

  // 1. Antigravity (~/.gemini/config/mcp_config.json)
  if (targets.has("antigravity")) {
    const doc = readJsonObjectSafe(paths.antigravityMcp);
    if (doc === null) {
      errors.push("Antigravity mcp_config.json has invalid JSON syntax");
    } else {
      const next = { ...doc, mcpServers: { ...(doc.mcpServers || {}) } };
      for (const srv of validServers) {
        if (srv.transport === "http") {
          next.mcpServers[srv.name] = { url: srv.url };
        } else {
          const entry = { command: srv.command, args: srv.args };
          if (Object.keys(srv.env).length > 0) entry.env = srv.env;
          next.mcpServers[srv.name] = entry;
        }
      }
      writeFileSafeWithBackup(paths.antigravityMcp, JSON.stringify(next, null, 2) + "\n", 0o600);
      syncedHarnesses.push("antigravity");
    }
  }

  // 2. Codex (~/.codex/config.toml)
  if (targets.has("codex")) {
    try {
      const existingToml = fs.existsSync(paths.codexToml) ? fs.readFileSync(paths.codexToml, "utf8") : "";
      const mapObj = {};
      for (const srv of validServers) mapObj[srv.name] = srv;
      const updatedToml = upsertCodexMcpToml(existingToml, mapObj);
      writeFileSafeWithBackup(paths.codexToml, updatedToml, 0o600);
      syncedHarnesses.push("codex");
    } catch (err) {
      errors.push(`Codex config.toml: ${err?.message || String(err)}`);
    }
  }

  // 3. Claude Code (~/.claude.json)
  if (targets.has("claude")) {
    const doc = readJsonObjectSafe(paths.claudeJson);
    if (doc === null) {
      errors.push("~/.claude.json has invalid JSON syntax");
    } else {
      const next = { ...doc, mcpServers: { ...(doc.mcpServers || {}) } };
      for (const srv of validServers) {
        if (srv.transport === "http") {
          next.mcpServers[srv.name] = { type: "http", url: srv.url };
        } else {
          const entry = { type: "stdio", command: srv.command, args: srv.args };
          if (Object.keys(srv.env).length > 0) entry.env = srv.env;
          next.mcpServers[srv.name] = entry;
        }
      }
      writeFileSafeWithBackup(paths.claudeJson, JSON.stringify(next, null, 2) + "\n", 0o600);
      syncedHarnesses.push("claude");
    }
  }

  return {
    ok: syncedHarnesses.length > 0,
    syncedHarnesses,
    serverCount: validServers.length,
    errors,
  };
}

const MCP_GUIDANCE_START = "<!-- HUB:MCP-TOOL-GUIDANCE:START -->";
const MCP_GUIDANCE_END = "<!-- HUB:MCP-TOOL-GUIDANCE:END -->";

// 注入到三家全局规则的精炼 MCP 自动调用指引：使用闭合注释标记包裹，100% 保留用户原有个性化规则（如模型偏好），不产生多余备份
// Fenced MCP auto-invocation guidance block losslessly upserted into each harness's global rules without clobbering user rules
const HUB_MCP_TOOL_GUIDANCE_BLOCK = [
  MCP_GUIDANCE_START,
  "## Multi-Harness Hub (`harness-hub` MCP) — Automatic Tool Invocation",
  "",
  "When working in projects connected to the `harness-hub` MCP server, proactively invoke these tools based on task intent (no separate UI panel required):",
  "- **Persistent Codex handoff**: When asked to send, hand back, or continue work in Codex Side Chat, call `hub_handoff_to_codex` with the exact open workspace path. Use mode=continue for follow-ups, and reuse the taskId returned from the first send or pass the actual source session ID and harness. For an explicitly named older thread, pass targetTitle (full name or leading version tag), or its exact targetSessionId. If multiple threads fit, ask which one. Use mode=new only for a new task. Acknowledgement means dispatched; do not resend on an uncertain receipt.",
  "- **Cross-Model Second Opinion & Ephemeral `/side` Review**: Call `hub_ask_peer_agent` (`targetHarness: \"codex\" | \"claude\"`, optional `contextHandle: \"@diff\" | \"@file:/abs/path\"`) to get a zero-persistence read-only review, bug check, or architectural second opinion without polluting session history.",
  "- **Peer Agent Sync & Shared Memory**: Call `hub_read_project_memory` / `hub_write_project_memory` to align on `SHARED_MEMORY.md` & `CONTEXT.md`, and `hub_list_sessions` / `hub_read_peer_session` / `hub_read_git_diff` to inspect peer agent progress.",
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
      const prev = fs.existsSync(t.rulePath) ? fs.readFileSync(t.rulePath, "utf8") : "";
      const next = upsertMcpGuidanceText(prev);
      if (next !== prev) {
        writeFileSafeWithBackup(t.rulePath, next, 0o644);
        updated.push(t.id);
      }
    } catch {}
  }

  if (fs.existsSync(paths.sharedRules)) {
    try {
      const prevShared = fs.readFileSync(paths.sharedRules, "utf8");
      const nextShared = upsertMcpGuidanceText(prevShared);
      if (nextShared !== prevShared) {
        writeFileSafeWithBackup(paths.sharedRules, nextShared, 0o644);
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
    const prev = fs.existsSync(dst) ? fs.readFileSync(dst, "utf8") : null;
    if (prev !== content) {
      writeFileSafeWithBackup(dst, content, 0o644);
    }
    synced.push(h);
  }
  return { ok: synced.length > 0, syncedHarnesses: synced };
}

// 无损开启三家 Side Chat 的原生实时思维链（Claude thinking summaries + Codex STEPS_EXECUTION + Antigravity verbose steps）
// Losslessly unlock native visible Chain-of-Thought & step details across Antigravity, Codex, and Claude Code
function ensureNativeThinkingEnabled(baseHome = HOME) {
  const updated = [];
  const agyConfigPath = path.join(baseHome, ".gemini", "config", "config.json");
  const claudeSettingsPath = path.join(baseHome, ".claude", "settings.json");
  const codexTomlPath = path.join(baseHome, ".codex", "config.toml");

  // 1. Antigravity (~/.gemini/config/config.json): 开启详细步骤与上下文用量指示器
  // Enable verboseConversationSteps, verboseAgentChat, and contextUsageIndicatorEnabled
  try {
    if (fs.existsSync(agyConfigPath)) {
      const doc = readJsonObjectSafe(agyConfigPath);
      if (doc && typeof doc === "object") {
        const us = doc.userSettings && typeof doc.userSettings === "object" ? doc.userSettings : {};
        if (
          us.verboseConversationSteps !== true ||
          us.verboseAgentChat !== true ||
          us.contextUsageIndicatorEnabled !== true
        ) {
          const next = {
            ...doc,
            userSettings: {
              ...us,
              verboseConversationSteps: true,
              verboseAgentChat: true,
              contextUsageIndicatorEnabled: true,
            },
          };
          writeFileSafeWithBackup(agyConfigPath, JSON.stringify(next, null, 2) + "\n", 0o600);
          updated.push("antigravity");
        }
      }
    }
  } catch {}

  // 2. Claude Code (~/.claude/settings.json): 必须同时开启 alwaysThinkingEnabled 与 showThinkingSummaries 才会在对话框展示思维链
  // Set both alwaysThinkingEnabled AND showThinkingSummaries so Claude 4/5 streams visible thinking into Side Chat
  try {
    if (fs.existsSync(path.dirname(claudeSettingsPath))) {
      const doc = readJsonObjectSafe(claudeSettingsPath);
      if (
        doc !== null &&
        (doc.alwaysThinkingEnabled !== true || doc.showThinkingSummaries !== true)
      ) {
        const next = {
          ...doc,
          alwaysThinkingEnabled: true,
          showThinkingSummaries: true,
        };
        writeFileSafeWithBackup(claudeSettingsPath, JSON.stringify(next, null, 2) + "\n", 0o600);
        updated.push("claude");
      }
    }
  } catch {}

  // 3. Codex (~/.codex/config.toml): model_reasoning_summary="detailed" + STEPS_EXECUTION + concurrent_reasoning_summaries
  try {
    if (fs.existsSync(codexTomlPath)) {
      let raw = fs.readFileSync(codexTomlPath, "utf8");
      let changed = false;

      if (!/^\s*model_reasoning_summary\s*=/m.test(raw)) {
        const lines = raw.split(/\r?\n/);
        const insertIdx = lines.findIndex((l) => /^\s*model_reasoning_effort\s*=/.test(l));
        if (insertIdx !== -1) {
          lines.splice(insertIdx + 1, 0, 'model_reasoning_summary = "detailed"');
        } else {
          const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
          if (firstTable === -1) lines.push('model_reasoning_summary = "detailed"');
          else lines.splice(firstTable, 0, 'model_reasoning_summary = "detailed"', "");
        }
        raw = lines.join("\n");
        changed = true;
      }

      if (/^\s*conversationDetailMode\s*=\s*"STEPS_PROSE"/m.test(raw)) {
        raw = raw.replace(
          /^\s*conversationDetailMode\s*=\s*"STEPS_PROSE"/m,
          'conversationDetailMode = "STEPS_EXECUTION"'
        );
        changed = true;
      }

      if (/^\s*\[features\]\s*$/m.test(raw) && !/^\s*concurrent_reasoning_summaries\s*=/m.test(raw)) {
        raw = raw.replace(
          /^(\s*\[features\]\s*)$/m,
          "$1\nconcurrent_reasoning_summaries = true"
        );
        changed = true;
      }

      if (changed) {
        writeFileSafeWithBackup(codexTomlPath, raw, 0o600);
        updated.push("codex");
      }
    }
  } catch {}

  return { updated };
}

// 自动将内置 `harness-hub` 全能力 MCP Server 无损注册到 Antigravity、Codex 与 Claude Code（若路径已一致则跳过写入避免多余备份）
// Auto-register the built-in `harness-hub` 40-tool stdio MCP server across Antigravity, Codex, and Claude Code
function registerBuiltinHubMcpServer({
  serverScriptPath,
  nodeBin = "",
  baseHome = HOME,
} = {}) {
  if (!serverScriptPath || !fs.existsSync(serverScriptPath)) {
    return { ok: false, registered: [], error: "hubMcpServer.js script path not found" };
  }
  const { findBinary } = require("./cliProcesses");
  const paths = resolveConfigPaths(baseHome);
  const resolvedNode = nodeBin || findBinary("node") || process.execPath || "node";
  const cmd = resolvedNode;
  const needsElectronNodeFlag =
    // 自定义品牌的 Electron 宿主也必须以 Node 模式运行脚本。
    !/^node(?:\.exe)?$/i.test(path.basename(cmd));
  const envObj = needsElectronNodeFlag ? { ELECTRON_RUN_AS_NODE: "1" } : null;
  const args = [serverScriptPath];
  const registered = [];

  // 1. Antigravity (`~/.gemini/config/mcp_config.json`)
  try {
    const doc = readJsonObjectSafe(paths.antigravityMcp);
    if (doc !== null) {
      const prev = doc.mcpServers?.["harness-hub"];
      const same =
        prev &&
        prev.command === cmd &&
        Array.isArray(prev.args) &&
        prev.args[0] === serverScriptPath &&
        (!envObj || prev.env?.ELECTRON_RUN_AS_NODE === "1");
      if (!same) {
        const entry = envObj ? { command: cmd, args, env: envObj } : { command: cmd, args };
        const next = {
          ...doc,
          mcpServers: {
            ...(doc.mcpServers && typeof doc.mcpServers === "object" ? doc.mcpServers : {}),
            "harness-hub": entry,
          },
        };
        writeFileSafeWithBackup(paths.antigravityMcp, JSON.stringify(next, null, 2) + "\n", 0o600);
      }
      registered.push("antigravity");
    }
  } catch {}

  // 2. Codex (`~/.codex/config.toml`)
  try {
    const existingRaw = fs.existsSync(paths.codexToml)
      ? fs.readFileSync(paths.codexToml, "utf8")
      : "";
    const parsed = parseCodexMcpToml(existingRaw);
    const prev = parsed.get("harness-hub");
    const same =
      prev &&
      prev.command === cmd &&
      Array.isArray(prev.args) &&
      prev.args[0] === serverScriptPath &&
      (!envObj || prev.env?.ELECTRON_RUN_AS_NODE === "1");
    if (!same) {
      const updatedToml = upsertCodexMcpToml(existingRaw, {
        "harness-hub": { command: cmd, args, env: envObj || {} },
      });
      writeFileSafeWithBackup(paths.codexToml, updatedToml, 0o600);
    }
    registered.push("codex");
  } catch {}

  // 3. Claude Code (`~/.claude.json`)
  try {
    const doc = readJsonObjectSafe(paths.claudeJson);
    if (doc !== null) {
      const prev = doc.mcpServers?.["harness-hub"];
      const same =
        prev &&
        prev.command === cmd &&
        Array.isArray(prev.args) &&
        prev.args[0] === serverScriptPath &&
        (!envObj || prev.env?.ELECTRON_RUN_AS_NODE === "1");
      if (!same) {
        const entry = envObj
          ? { type: "stdio", command: cmd, args, env: envObj }
          : { type: "stdio", command: cmd, args };
        const next = {
          ...doc,
          mcpServers: {
            ...(doc.mcpServers && typeof doc.mcpServers === "object" ? doc.mcpServers : {}),
            "harness-hub": entry,
          },
        };
        writeFileSafeWithBackup(paths.claudeJson, JSON.stringify(next, null, 2) + "\n", 0o600);
      }
      registered.push("claude");
    }
  } catch {}

  return { ok: true, registered };
}

// 卸载插件时无损注销三家配置中的内置 `harness-hub` MCP Server 与自动注入的规则引导块，不留失效进程残留
function unregisterBuiltinHubMcpServer({
  baseHome = HOME,
  serverScriptPath = path.resolve(__dirname, "../mcp/hubMcpServer.js"),
} = {}) {
  // 按脚本绝对路径识别本次卸载拥有的注册项。
  const ownsEntry = (entry) => Array.isArray(entry?.args) && entry.args.length === 1 &&
    typeof entry.args[0] === "string" && path.isAbsolute(entry.args[0]) &&
    path.resolve(entry.args[0]) === path.resolve(serverScriptPath);
  const paths = resolveConfigPaths(baseHome);
  const removed = [];

  try {
    if (fs.existsSync(paths.antigravityMcp)) {
      const doc = readJsonObjectSafe(paths.antigravityMcp);
      if (ownsEntry(doc?.mcpServers?.["harness-hub"])) {
        const nextServers = { ...doc.mcpServers };
        delete nextServers["harness-hub"];
        writeFileSafeWithBackup(
          paths.antigravityMcp,
          JSON.stringify({ ...doc, mcpServers: nextServers }, null, 2) + "\n",
          0o600
        );
        removed.push("antigravity");
      }
    }
  } catch {}

  try {
    if (fs.existsSync(paths.codexToml)) {
      const raw = fs.readFileSync(paths.codexToml, "utf8");
      if (ownsEntry(parseCodexMcpToml(raw).get("harness-hub"))) {
        const cleaned = upsertCodexMcpToml(raw, { "harness-hub": null });
        writeFileSafeWithBackup(paths.codexToml, cleaned, 0o600);
        removed.push("codex");
      }
    }
  } catch {}

  try {
    if (fs.existsSync(paths.claudeJson)) {
      const doc = readJsonObjectSafe(paths.claudeJson);
      if (ownsEntry(doc?.mcpServers?.["harness-hub"])) {
        const nextServers = { ...doc.mcpServers };
        delete nextServers["harness-hub"];
        writeFileSafeWithBackup(
          paths.claudeJson,
          JSON.stringify({ ...doc, mcpServers: nextServers }, null, 2) + "\n",
          0o600
        );
        removed.push("claude");
      }
    }
  } catch {}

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
          writeFileSafeWithBackup(rulePath, next ? next + "\n" : "", 0o644);
        }
      }
    } catch {}
  }

  return { ok: true, removed };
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

  try {
    const extJson =
      extensionsJsonPath || path.join(path.dirname(extensionPath), "extensions.json");
    if (fs.existsSync(extJson)) {
      const list = JSON.parse(fs.readFileSync(extJson, "utf8"));
      if (Array.isArray(list)) {
        const hit = list.find(
          (e) =>
            String(e?.identifier?.id || "").toLowerCase() === "open-harness.multi-harness-hub"
        );
        if (hit?.metadata?.installedTimestamp) {
          parts.push(`inst:${hit.metadata.installedTimestamp}`);
        }
        if (hit?.version) parts.push(`ver:${hit.version}`);
      }
    }
  } catch {}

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

// 记录指定毛玻璃 CSS 标记（如悬浮轮次轨 `hub-side-turn-rail-v2` 或独立草稿夹隐藏规则 `hub-standalone-explorer-hide-v1`）写入 `out/main.js` 的时间戳与当前进程 PID
function recordVibrancyMarkerStamp({
  marker = VIBRANCY_TURN_RAIL_MARKER,
  hadMarkerBefore = false,
  patchedDuringPid = 0,
  nowMs = Date.now(),
  baseHome = HOME,
} = {}) {
  try {
    const cleanMarker = String(marker || VIBRANCY_TURN_RAIL_MARKER).trim();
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
    const turnRailTop = prevMarkers[VIBRANCY_TURN_RAIL_MARKER] || entry;
    const doc = {
      marker: turnRailTop.marker,
      patchedAtMs: turnRailTop.patchedAtMs,
      patchedDuringPid: turnRailTop.patchedDuringPid,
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

// 兼容封装：记录悬浮轮次轨 CSS 补丁时间戳快照
function recordVibrancyTurnRailStamp(opts = {}) {
  return recordVibrancyMarkerStamp({ ...opts, marker: VIBRANCY_TURN_RAIL_MARKER });
}

// 读取磁盘上记录的指定毛玻璃 CSS 标记补丁时间戳快照
function readVibrancyMarkerStamp(marker = VIBRANCY_TURN_RAIL_MARKER, baseHome = HOME) {
  const cleanMarker = String(marker || VIBRANCY_TURN_RAIL_MARKER).trim();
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

// 读取磁盘上记录的毛玻璃悬浮轮次轨 CSS 补丁时间戳快照
function readVibrancyTurnRailStamp(baseHome = HOME) {
  return readVibrancyMarkerStamp(VIBRANCY_TURN_RAIL_MARKER, baseHome);
}

// 读取当前 VS Code Electron 主进程（`process.env.VSCODE_PID`）的真实启动时间戳（毫秒）：
// 为什么必须校验主进程启动时间：`Developer: Reload Window` 只重载渲染窗口，不会重新执行 `out/main.js` 里的 `global.vscode_vibrancy_plugin`；
// 只有当 Electron 主进程在 `out/main.js` 写入 `hub-side-turn-rail-v2` 之后启动，内存里的 CSS 才真正包含悬浮轨覆盖规则。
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
  marker = VIBRANCY_TURN_RAIL_MARKER,
  mainJsText = "",
  mainJsMtimeMs = 0,
  electronPid = 0,
  electronBootMs = 0,
  stamp = null,
} = {}) {
  const cleanMarker = String(marker || VIBRANCY_TURN_RAIL_MARKER).trim();
  const hasOnDisk = Boolean(
    mainJsText.includes("VSCODE-VIBRANCY-START") &&
      mainJsText.includes(cleanMarker)
  );
  if (!hasOnDisk) {
    return { hasOnDisk: false, liveInMemory: false, needsElectronRestart: false };
  }

  if (stamp && stamp.marker === cleanMarker) {
    if (electronBootMs > 0 && stamp.patchedAtMs > 0) {
      const live = electronBootMs >= stamp.patchedAtMs - 2000;
      if (live) {
        return { hasOnDisk: true, liveInMemory: true, needsElectronRestart: false };
      }
    }
    if (
      electronPid > 0 &&
      stamp.patchedDuringPid > 0 &&
      electronPid === stamp.patchedDuringPid
    ) {
      return { hasOnDisk: true, liveInMemory: false, needsElectronRestart: true };
    }
    if (electronBootMs > 0 && stamp.patchedAtMs > 0) {
      const live = electronBootMs >= stamp.patchedAtMs - 2000;
      return { hasOnDisk: true, liveInMemory: live, needsElectronRestart: !live };
    }
    return { hasOnDisk: true, liveInMemory: true, needsElectronRestart: false };
  }

  if (electronBootMs > 0 && mainJsMtimeMs > 0 && electronBootMs < mainJsMtimeMs - 2000) {
    return { hasOnDisk: true, liveInMemory: false, needsElectronRestart: true };
  }
  return { hasOnDisk: true, liveInMemory: true, needsElectronRestart: false };
}

// 判断当前运行的 VS Code Electron 主进程内存中是否已经加载了最新版悬浮轮次轨 CSS 规则
function evaluateVibrancyTurnRailLiveState(opts = {}) {
  return evaluateVibrancyMarkerLiveState({ ...opts, marker: VIBRANCY_TURN_RAIL_MARKER });
}

module.exports = {
  VIBRANCY_TURN_RAIL_MARKER,
  VIBRANCY_EXPLORER_SCRATCH_MARKER,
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
  registerBuiltinHubMcpServer,
  unregisterBuiltinHubMcpServer,
  writeReloadSignal,
  readReloadSignal,
  readInstalledExtensionStamp,
  recordVibrancyMarkerStamp,
  readVibrancyMarkerStamp,
  recordVibrancyTurnRailStamp,
  readVibrancyTurnRailStamp,
  getProcessStartTimeMs,
  evaluateVibrancyMarkerLiveState,
  evaluateVibrancyTurnRailLiveState,
};
