#!/usr/bin/env node
/**
 * 零外部依赖的 Orca 插件构建、校验与本机安装脚本
 * - 将纯 Node 核心引擎与 Orca Worker 打包为单文件 ESM `orca-plugin/main.mjs`（无 node_modules 依赖）
 * - 将 42 工具 MCP 服务打包为独立单文件 `orca-plugin/mcp/hubMcpServer.cjs`
 * - 同步 Nexus 可视化工作流看板资源、深浅色 Liquid Glass UI/终端主题，以及双清单（本地 dev load + Git URL 安装）
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { findBinary } = require("../src/core/cliProcesses");
const { HOME } = require("../src/core/workspacePaths");
const { atomicWriteTextSync } = require("../src/core/fileStore");
const { ProviderRegistry } = require("../src/providers/harnessProviderRegistry");
const { syncCuratedProjectsToOrca } = require("../orca-plugin/src/workerCore");
const {
  registerBuiltinHubMcpServer,
  registerOrcaBotToolsMcpServer,
  ensureMcpToolGuidanceInHarnesses,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
} = require("../src/core/mcpSync");

const ROOT = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(ROOT, "orca-plugin");

const SHARED_MEDIA_FILES = [
  "nexusDashboard.css",
  "nexusDashboard.js",
  "agentSessionsSidebar.css",
  "agentSessionsSidebar.js",
  "fileDragAndDrop.js",
  "hub-icon.png",
  "hub-icon.svg",
];

// 将仓库相对路径统一转为 POSIX 斜杠标识，确保跨平台构建产物字节一致
function toPosixRel(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join("/");
}

// 解析 CommonJS 文件中的静态相对 require(...) 路径（自动剥离注释避免误匹配）
function extractRelativeRequires(sourceText) {
  const stripped = sourceText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const specs = [];
  const re = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of stripped.matchAll(re)) {
    const spec = m[1];
    if (spec === "vscode") {
      throw new Error("Orca bundle cannot include a module that requires('vscode')");
    }
    if (spec.startsWith("./") || spec.startsWith("../")) {
      specs.push(spec);
    }
  }
  return specs;
}

// 将相对模块说明符解析为真实存在的本地 .js 文件路径
function resolveLocalJsFile(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, path.join(base, "index.js")];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  throw new Error(`Unresolved local require "${spec}" from ${toPosixRel(fromFile)}`);
}

// 自入口递归收集全部本地模块并按确定性顺序返回模块表（自动将 .json 包装为 module.exports 对象）
function collectModuleGraph(entryAbsPath) {
  const visited = new Map();
  function walk(absFile) {
    const id = toPosixRel(absFile);
    if (visited.has(id)) return;
    const raw = fs.readFileSync(absFile, "utf8").replace(/^#![^\r\n]*\r?\n/, "");
    if (absFile.endsWith(".json")) {
      const jsonParsed = JSON.parse(raw);
      visited.set(id, { id, code: `module.exports = ${JSON.stringify(jsonParsed)};\n`, deps: {} });
      return;
    }
    const deps = {};
    visited.set(id, { id, code: raw + "\n", deps });
    for (const spec of extractRelativeRequires(raw)) {
      const targetAbs = resolveLocalJsFile(absFile, spec);
      const targetId = toPosixRel(targetAbs);
      deps[spec] = targetId;
      walk(targetAbs);
    }
  }
  walk(entryAbsPath);
  return [...visited.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// 渲染内联 CommonJS 模块注册表运行时（仅保留 Node 原生内置模块引用）
function renderModuleRegistryRuntime(modules) {
  const entriesCode = modules
    .map(
      (mod) =>
        `  ${JSON.stringify(mod.id)}: {\n` +
        `    deps: ${JSON.stringify(mod.deps)},\n` +
        `    factory: function (exports, require, module, __filename, __dirname) {\n${mod.code}\n    }\n` +
        `  }`
    )
    .join(",\n");

  return [
    "const __MODULES = {",
    entriesCode,
    "};",
    "const __CACHE = Object.create(null);",
    "let __MAIN_MODULE = null;",
    "function __loadModule(id, isMain = false) {",
    "  if (__CACHE[id]) return __CACHE[id].exports;",
    "  const rec = __MODULES[id];",
    "  if (!rec) throw new Error('Bundled module not found: ' + id);",
    "  const mod = { id, exports: {}, loaded: false };",
    "  if (isMain) __MAIN_MODULE = mod;",
    "  __CACHE[id] = mod;",
    "  const localRequire = function (spec) {",
    "    if (Object.prototype.hasOwnProperty.call(rec.deps, spec)) {",
    "      return __loadModule(rec.deps[spec], false);",
    "    }",
    "    return __nativeRequire(spec);",
    "  };",
    "  localRequire.resolve = function (spec) {",
    "    if (Object.prototype.hasOwnProperty.call(rec.deps, spec)) return rec.deps[spec];",
    "    return __nativeRequire.resolve(spec);",
    "  };",
    "  localRequire.main = __MAIN_MODULE;",
    "  rec.factory.call(mod.exports, mod.exports, localRequire, mod, __bundleFilename, __bundleDirname);",
    "  mod.loaded = true;",
    "  return mod.exports;",
    "}",
  ].join("\n");
}

// 构建 Orca trusted-worker 单文件 ESM 产物 `orca-plugin/main.mjs`
function buildOrcaWorkerEsmBundle() {
  const entryAbs = path.join(PLUGIN_DIR, "src", "workerCore.js");
  const entryId = toPosixRel(entryAbs);
  const modules = collectModuleGraph(entryAbs);
  return [
    "// Generated by `node scripts/build-orca-plugin.js` — do not edit by hand.",
    'import { createRequire as __createNodeRequire } from "node:module";',
    'import { fileURLToPath as __fileURLToPath } from "node:url";',
    'import __path from "node:path";',
    "const __nativeRequire = __createNodeRequire(import.meta.url);",
    "const __bundleFilename = __fileURLToPath(import.meta.url);",
    "const __bundleDirname = __path.dirname(__bundleFilename);",
    renderModuleRegistryRuntime(modules),
    `const __worker = __loadModule(${JSON.stringify(entryId)}, false);`,
    "export default function activate(orca) {",
    "  return __worker.activate(orca, { pluginRoot: __bundleDirname });",
    "}",
    "export function deactivate() {",
    "  return __worker.deactivate();",
    "}",
    "export { __worker as workerCore };",
    "",
  ].join("\n");
}

// 构建独立单文件 42 工具 MCP 服务与 Live Room 守护进程 `orca-plugin/mcp/hubMcpServer.cjs`
function buildStandaloneMcpCjsBundle() {
  const mcpEntryAbs = path.join(ROOT, "src", "mcp", "hubMcpServer.js");
  const daemonEntryAbs = path.join(ROOT, "src", "daemon", "liveRoomDaemon.js");
  const mcpId = toPosixRel(mcpEntryAbs);
  const daemonId = toPosixRel(daemonEntryAbs);
  const byId = new Map();
  for (const mod of [...collectModuleGraph(mcpEntryAbs), ...collectModuleGraph(daemonEntryAbs)]) {
    byId.set(mod.id, mod);
  }
  const modules = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return [
    "#!/usr/bin/env node",
    "// Generated by `node scripts/build-orca-plugin.js` — standalone 42-tool Multi-Harness Hub MCP server.",
    '"use strict";',
    "const __nativeRequire = require;",
    "const __bundleFilename = __filename;",
    "const __bundleDirname = __dirname;",
    renderModuleRegistryRuntime(modules),
    'if (process.argv.includes("--daemon")) {',
    `  module.exports = __loadModule(${JSON.stringify(daemonId)}, true);`,
    "} else {",
    `  module.exports = __loadModule(${JSON.stringify(mcpId)}, true);`,
    "}",
    "",
  ].join("\n");
}

// 从 VS Code Liquid Glass 主题生成 Orca 原生 UI 主题与终端配色文件
function buildOrcaThemes() {
  const darkVs = JSON.parse(fs.readFileSync(path.join(ROOT, "themes", "liquid-glass-dark.json"), "utf8"));
  const lightVs = JSON.parse(fs.readFileSync(path.join(ROOT, "themes", "liquid-glass-light.json"), "utf8"));

  const uiDark = {
    base: "dark",
    tokens: {
      "--background": "#15181e",
      "--editor-surface": "#181b21",
      "--foreground": "#e6ebf3",
      "--card": "#1b1f27",
      "--card-foreground": "#e6ebf3",
      "--popover": "#20242d",
      "--popover-foreground": "#eceff5",
      "--primary": "#88a6f0",
      "--primary-foreground": "#11141a",
      "--secondary": "#1f2430",
      "--secondary-foreground": "#dbe4f3",
      "--muted": "#1a1e26",
      "--muted-foreground": "#9faec4",
      "--accent": "#252c3b",
      "--accent-foreground": "#f1f5fb",
      "--border": "#283040",
      "--input": "#232936",
      "--ring": "#88a6f0",
      "--sidebar": "#15181e",
      "--sidebar-foreground": "#e4e9f2",
      "--sidebar-primary": "#88a6f0",
      "--sidebar-primary-foreground": "#11141a",
      "--sidebar-accent": "#212734",
      "--sidebar-accent-foreground": "#eef2f8",
      "--sidebar-border": "#252c3a",
      "--sidebar-ring": "#88a6f0",
      "--worktree-sidebar": "#14171d",
      "--worktree-sidebar-foreground": "#e4e9f2",
      "--worktree-sidebar-accent": "#212734",
      "--worktree-sidebar-accent-foreground": "#eef2f8",
      "--worktree-sidebar-border": "#252c3a",
      "--worktree-sidebar-ring": "#88a6f0",
    },
    tokenColors: darkVs.tokenColors || [],
  };

  const uiLight = {
    base: "light",
    tokens: {
      "--background": "#f6f8fd",
      "--editor-surface": "#f9fbff",
      "--foreground": "#1b263b",
      "--card": "#ffffff",
      "--card-foreground": "#1b263b",
      "--popover": "#ffffff",
      "--popover-foreground": "#1b2538",
      "--primary": "#4568e6",
      "--primary-foreground": "#ffffff",
      "--secondary": "#eef2fb",
      "--secondary-foreground": "#1e2d4a",
      "--muted": "#eff3fb",
      "--muted-foreground": "#55647e",
      "--accent": "#e6ecfa",
      "--accent-foreground": "#1b263b",
      "--border": "#d8e0f0",
      "--input": "#dce4f4",
      "--ring": "#4568e6",
      "--sidebar": "#eff3fb",
      "--sidebar-foreground": "#1b263b",
      "--sidebar-primary": "#4568e6",
      "--sidebar-primary-foreground": "#ffffff",
      "--sidebar-accent": "#e4ebf9",
      "--sidebar-accent-foreground": "#1b263b",
      "--sidebar-border": "#d8e0f0",
      "--sidebar-ring": "#4568e6",
      "--worktree-sidebar": "#edf2fb",
      "--worktree-sidebar-foreground": "#1b263b",
      "--worktree-sidebar-accent": "#e4ebf9",
      "--worktree-sidebar-accent-foreground": "#1b263b",
      "--worktree-sidebar-border": "#d8e0f0",
      "--worktree-sidebar-ring": "#4568e6",
    },
    tokenColors: lightVs.tokenColors || [],
  };

  const termDark = {
    schemaVersion: 1,
    mode: "dark",
    terminal: {
      background: "#15181e",
      foreground: "#e6ebf3",
      cursor: "#94b0f6",
      cursorAccent: "#15181e",
      selectionBackground: "#334469",
      black: "#1b1f27",
      red: "#f08c99",
      green: "#34d399",
      yellow: "#f0b95f",
      blue: "#6cb6ff",
      magenta: "#c4b5fd",
      cyan: "#67e8f9",
      white: "#dbe7f5",
      brightBlack: "#7f93ab",
      brightRed: "#fda4af",
      brightGreen: "#6ee7b7",
      brightYellow: "#fcd34d",
      brightBlue: "#93c5fd",
      brightMagenta: "#ddd6fe",
      brightCyan: "#a5f3fc",
      brightWhite: "#ffffff",
    },
  };

  const termLight = {
    schemaVersion: 1,
    mode: "light",
    terminal: {
      background: "#f6f8fd",
      foreground: "#1b263b",
      cursor: "#4568e6",
      cursorAccent: "#ffffff",
      selectionBackground: "#d5e0fb",
      black: "#1b263b",
      red: "#be3a4d",
      green: "#0d9472",
      yellow: "#9a5b08",
      blue: "#2f56c8",
      magenta: "#6d28d9",
      cyan: "#0e7490",
      white: "#e2e8f0",
      brightBlack: "#64748b",
      brightRed: "#e11d48",
      brightGreen: "#10a37f",
      brightYellow: "#d97706",
      brightBlue: "#4568e6",
      brightMagenta: "#7c3aed",
      brightCyan: "#0891b2",
      brightWhite: "#ffffff",
    },
  };

  return { uiDark, uiLight, termDark, termLight };
}

// 生成子目录 `orca-plugin/orca-plugin.json` 与仓库根目录 `orca-plugin.json` 双份一致清单
function buildOrcaManifests(pkg) {
  const mkManifest = (prefix = "") => {
    const p = (rel) => (prefix ? `${prefix}/${rel}` : rel);
    return {
      manifestVersion: 2,
      pluginApi: 1,
      execution: "trusted-worker",
      id: "multi-harness-hub",
      name: "Multi-Harness Hub",
      version: pkg.version,
      description:
        "Visual multi-agent Workflow board with in-place step reassignment, cross-harness Agent Sessions, SHARED_MEMORY.md sync, 42-tool MCP server, AI Briefing, and Liquid Glass themes.",
      license: pkg.license || "MIT",
      repository: pkg.repository?.url?.replace(/\.git$/, "") || "https://github.com/La5zY/multi-harness-hub",
      icon: p("media/hub-icon.png"),
      engines: {
        orca: ">=1.4.248",
      },
      main: p("main.mjs"),
      capabilities: [
        { kind: "workspace:read" },
        { kind: "workspace:write" },
        { kind: "agent:read" },
        { kind: "terminal:send" },
        { kind: "notifications:show" },
      ],
      contributes: {
        commands: [
          {
            id: "hub.toggleNexusDeck",
            title: "Multi-Harness Hub: Toggle Center Stage Nexus & Briefing",
            when: "global",
          },
          {
            id: "hub.omniSearch",
            title: "Multi-Harness Hub: Quick Switch Projects & Conversations",
            when: "global",
          },
          {
            id: "hub.toggleSidebarPeek",
            title: "Multi-Harness Hub: Toggle Left Sidebar Hub / Orca Bots",
            when: "global",
          },
          {
            id: "hub.refresh",
            title: "Multi-Harness Hub: Refresh Projects & Workflow",
            when: "global",
          },
          {
            id: "hub.syncMcp",
            title: "Multi-Harness Hub: Sync 42-Tool MCP Server & Global Rules",
            when: "global",
          },
          {
            id: "hub.status",
            title: "Multi-Harness Hub: Show Ecosystem & Orca Pane Status",
            when: "global",
          },
          {
            id: "hub.openMemory",
            title: "Multi-Harness Hub: Sync Active Project SHARED_MEMORY.md",
            when: "global",
          },
        ],
        panels: [
          {
            id: "nexus",
            title: "Nexus & Workflow",
            icon: "activity",
            entry: p("panel/nexus.html"),
          },
        ],
        statusBarItems: [
          {
            id: "hub-status",
            icon: "agent",
            text: "Harness Hub",
            tooltip: "Multi-Harness Hub: Visual workflow board, cross-model sessions & shared memory",
            command: "hub.status",
          },
        ],
        keybindings: [
          {
            command: "hub.toggleNexusDeck",
            key: "Mod+Alt+H",
            when: "global",
          },
          {
            command: "hub.omniSearch",
            key: "Mod+Alt+P",
            when: "global",
          },
          {
            command: "hub.toggleSidebarPeek",
            key: "Mod+Alt+B",
            when: "global",
          },
        ],
        events: [{ on: "agent.status.changed" }],
        themes: [
          {
            id: "liquid-glass-dark",
            title: "Liquid Glass Dark",
            path: p("themes/liquid-glass-dark.json"),
          },
          {
            id: "liquid-glass-light",
            title: "Liquid Glass Light",
            path: p("themes/liquid-glass-light.json"),
          },
        ],
        terminalThemes: [
          {
            id: "liquid-glass-dark",
            title: "Liquid Glass Dark",
            path: p("terminal/liquid-glass-dark.json"),
          },
          {
            id: "liquid-glass-light",
            title: "Liquid Glass Light",
            path: p("terminal/liquid-glass-light.json"),
          },
        ],
      },
    };
  };

  return {
    localManifest: mkManifest(""),
    rootManifest: mkManifest("orca-plugin"),
  };
}

// 生成整套 Orca 插件产物映射（可用于写盘或 --check 无损一致性比对）
function generateOrcaArtifacts() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const workerBundle = buildOrcaWorkerEsmBundle();
  const mcpBundle = buildStandaloneMcpCjsBundle();
  const { uiDark, uiLight, termDark, termLight } = buildOrcaThemes();
  const { localManifest, rootManifest } = buildOrcaManifests(pkg);
  const catalogJson = JSON.stringify(new ProviderRegistry().getCatalog(), null, 2);
  const catalogJs =
    "// Generated by `node scripts/build-orca-plugin.js` — do not edit by hand.\n" +
    `window.__HUB_CATALOG__ = ${catalogJson};\n`;

  const textFiles = new Map([
    [path.join(PLUGIN_DIR, "main.mjs"), workerBundle],
    [path.join(PLUGIN_DIR, "mcp", "hubMcpServer.cjs"), mcpBundle],
    [path.join(PLUGIN_DIR, "panel", "orcaCatalog.js"), catalogJs],
    [path.join(PLUGIN_DIR, "orca-plugin.json"), JSON.stringify(localManifest, null, 2) + "\n"],
    [path.join(ROOT, "orca-plugin.json"), JSON.stringify(rootManifest, null, 2) + "\n"],
    [path.join(PLUGIN_DIR, "themes", "liquid-glass-dark.json"), JSON.stringify(uiDark, null, 2) + "\n"],
    [path.join(PLUGIN_DIR, "themes", "liquid-glass-light.json"), JSON.stringify(uiLight, null, 2) + "\n"],
    [path.join(PLUGIN_DIR, "terminal", "liquid-glass-dark.json"), JSON.stringify(termDark, null, 2) + "\n"],
    [path.join(PLUGIN_DIR, "terminal", "liquid-glass-light.json"), JSON.stringify(termLight, null, 2) + "\n"],
  ]);

  const binaryCopies = [
    ...SHARED_MEDIA_FILES.map((fileName) => ({
      src: path.join(ROOT, "media", fileName),
      dst: path.join(PLUGIN_DIR, "media", fileName),
    })),
    {
      src: path.join(ROOT, "orca-prism", "orcaPrismClient.js"),
      dst: path.join(PLUGIN_DIR, "panel", "orcaPrismClient.js"),
    },
  ];

  return { textFiles, binaryCopies };
}

// 将生成的全部 Orca 插件产物写入磁盘
function writeOrcaPluginToDisk() {
  const { textFiles, binaryCopies } = generateOrcaArtifacts();
  for (const [dst, content] of textFiles.entries()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const mode = dst.endsWith(".cjs") ? 0o755 : 0o644;
    atomicWriteTextSync(dst, content, { defaultMode: mode });
  }
  for (const { src, dst } of binaryCopies) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o644);
  }
  return {
    pluginDir: PLUGIN_DIR,
    workerPath: path.join(PLUGIN_DIR, "main.mjs"),
    mcpBundlePath: path.join(PLUGIN_DIR, "mcp", "hubMcpServer.cjs"),
  };
}

// 校验当前磁盘上的 Orca 插件产物是否与源码构建完全一致
function verifyOrcaPluginFreshness() {
  const { textFiles, binaryCopies } = generateOrcaArtifacts();
  const stale = [];
  for (const [dst, expected] of textFiles.entries()) {
    if (!fs.existsSync(dst) || fs.readFileSync(dst, "utf8") !== expected) {
      stale.push(toPosixRel(dst));
    }
  }
  for (const { src, dst } of binaryCopies) {
    if (!fs.existsSync(dst) || !fs.readFileSync(src).equals(fs.readFileSync(dst))) {
      stale.push(toPosixRel(dst));
    }
  }
  return { ok: stale.length === 0, stale };
}

// 安全解析本机 Orca CLI 可执行文件（Linux 下严格跳过 /usr/bin/orca 屏幕阅读器）
function resolveOrcaCliExecutable(env = process.env, platform = process.platform, baseHome = HOME) {
  if (env?.ORCA_CLI_COMMAND && fs.existsSync(env.ORCA_CLI_COMMAND)) {
    return env.ORCA_CLI_COMMAND;
  }
  if (platform === "darwin") {
    for (const cand of [
      "/Applications/Orca.app/Contents/Resources/bin/orca",
      path.join(baseHome, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca"),
    ]) {
      if (fs.existsSync(cand)) return cand;
    }
    const found = findBinary("orca");
    if (found && fs.existsSync(found)) return found;
    return "";
  }
  if (platform === "linux") {
    const foundIde = findBinary("orca-ide");
    if (foundIde && fs.existsSync(foundIde)) return foundIde;
    return "";
  }
  const foundWin = findBinary("orca");
  return foundWin && fs.existsSync(foundWin) ? foundWin : "";
}

// 构建并将独立 MCP 服务、自动分工全局规则以及开发态插件部署到本机 Orca 环境
function installOrcaPluginLocally({ baseHome = HOME } = {}) {
  const built = writeOrcaPluginToDisk();
  const permanentMcpDir = path.join(baseHome, ".multi-harness-hub", "bin");
  const permanentMcpPath = path.join(permanentMcpDir, "hubMcpServer.cjs");
  fs.mkdirSync(permanentMcpDir, { recursive: true, mode: 0o700 });
  atomicWriteTextSync(permanentMcpPath, fs.readFileSync(built.mcpBundlePath, "utf8"), { defaultMode: 0o755 });

  const orcaMcpRes = registerOrcaBotToolsMcpServer({
    serverScriptPath: permanentMcpPath,
    baseHome,
    forceCreateDir: false,
  });
  const harnessMcpRes = registerBuiltinHubMcpServer({
    serverScriptPath: permanentMcpPath,
    baseHome,
  });
  ensureMcpToolGuidanceInHarnesses(baseHome);
  const rulesFile = ensureSharedGlobalRulesFile(baseHome);
  syncGlobalRulesToHarnesses({ sourceFile: rulesFile, baseHome });

  const orcaCli = resolveOrcaCliExecutable(process.env, process.platform, baseHome);
  let syncedProjects = [];
  if (orcaCli) {
    try {
      const reg = new ProviderRegistry(null, { baseHome });
      const snap = reg.loadAll({
        enabledHarnesses: ["antigravity", "codex", "claude"],
        maxSessionsPerHarness: 50,
        hideAutomatedReviews: true,
      });
      const realProjects = (snap.projects || []).filter((p) => !p.isVirtual);
      const mapRes = syncCuratedProjectsToOrca({ projects: realProjects, baseHome, allowCli: true });
      syncedProjects = mapRes.workspaces || [];
    } catch {}
  }

  let devLoaded = false;
  let installedInExtensions = false;
  let devLoadNote = "";
  if (orcaCli) {
    // 先清理旧的临时 dev 挂载，避免与正式安装的 Orca Extension 重复并存
    for (const unloadTarget of ["local.multi-harness-hub", PLUGIN_DIR]) {
      try {
        execFileSync(orcaCli, ["plugin", "dev", "unload", unloadTarget], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 6000,
        });
      } catch {}
    }

    // 正式安装到 Orca 的 Extensions 列表（isDev: false，持久化写入 ~/Library/Application Support/orca/plugins）
    const runOrcaJson = (args) => {
      try {
        const out = execFileSync(orcaCli, args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15000,
        });
        return JSON.parse(out);
      } catch (err) {
        const raw = String(err?.stdout || "").trim();
        if (raw.startsWith("{")) {
          try {
            return JSON.parse(raw);
          } catch {}
        }
        devLoadNote = String(err?.stderr || err?.message || err).trim();
        return null;
      }
    };

    const extractApprovalFp = (resJson) =>
      resJson?.error?.data?.approvalFingerprint ||
      resJson?.error?.details?.approvalFingerprint ||
      resJson?.error?.approvalFingerprint ||
      (String(resJson?.error?.data?.approveFlag || resJson?.error?.details?.approveFlag || resJson?.error?.message || "").match(
        /ap1-[0-9a-f]+/i
      )?.[0] ??
        "");

    let installJson = runOrcaJson(["plugin", "install", PLUGIN_DIR, "--json"]);
    const fp = extractApprovalFp(installJson);
    if (!installJson?.ok && fp) {
      installJson = runOrcaJson(["plugin", "install", PLUGIN_DIR, "--json", "--approve", fp]);
    }
    if (installJson?.ok) {
      installedInExtensions = true;
      devLoaded = true;
      const pluginKey = installJson?.result?.plugin?.pluginKey || "local.multi-harness-hub";
      // 确保安装后已启用并立即启动 worker（statusBarItems 常驻插件）
      let enableJson = runOrcaJson(["plugin", "enable", pluginKey, "--json"]);
      const enableFp = extractApprovalFp(enableJson);
      if (!enableJson?.ok && enableFp) {
        runOrcaJson(["plugin", "enable", pluginKey, "--json", "--approve", enableFp]);
      }
    } else {
      // 若宿主不支持本地 install，回退 dev load
      try {
        execFileSync(orcaCli, ["plugin", "dev", "load", PLUGIN_DIR], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10000,
        });
        devLoaded = true;
      } catch (err) {
        devLoadNote = (err?.stderr || err?.message || String(err)).toString().trim();
      }
    }
  }

  return {
    ...built,
    permanentMcpPath,
    orcaMcpRes,
    harnessMcpRes,
    orcaCli,
    syncedProjects,
    installedInExtensions,
    devLoaded,
    devLoadNote,
  };
}

if (require.main === module) {
  const mode = process.argv[2] || "";
  if (mode === "--check") {
    const res = verifyOrcaPluginFreshness();
    if (!res.ok) {
      console.error(`[Err] Stale Orca plugin artifacts: ${res.stale.join(", ")}. Run: npm run build:orca`);
      process.exit(1);
    }
    console.log("[OK] Orca plugin bundle, manifests, themes, and panel assets are fresh.");
  } else if (mode === "--install") {
    const res = installOrcaPluginLocally();
    console.log(`[OK] Built Orca plugin in ${res.pluginDir}`);
    console.log(`[OK] Installed standalone 42-tool MCP server at ${res.permanentMcpPath}`);
    if (res.orcaMcpRes.botToolsPath) {
      console.log(
        `[OK] ${res.orcaMcpRes.updated ? "Updated" : "Verified"} Orca MCP registry: ${res.orcaMcpRes.botToolsPath}`
      );
    }
    if (res.devLoaded) {
      console.log(`[OK] Loaded plugin directly into running Orca via: ${res.orcaCli} plugin dev load ${res.pluginDir}`);
    } else if (res.orcaCli) {
      console.log(
        `[Notice] Orca CLI found (${res.orcaCli}), but live runtime did not accept dev load (${res.devLoadNote || "Orca not running"}).`
      );
      console.log(`         Open Orca and run: "${res.orcaCli}" plugin dev load "${res.pluginDir}"`);
    } else {
      console.log(`[Ready] To load into Orca once Orca.app is open:`);
      console.log(`        Option A (Local folder):  orca plugin dev load "${res.pluginDir}"`);
      console.log(`        Option B (From Git URL):  Orca -> Settings -> Plugins -> Install from Git`);
    }
  } else {
    const res = writeOrcaPluginToDisk();
    console.log(`[OK] Built Orca plugin bundle: ${toPosixRel(res.workerPath)} + ${toPosixRel(res.mcpBundlePath)}`);
  }
}

module.exports = {
  PLUGIN_DIR,
  SHARED_MEDIA_FILES,
  buildOrcaWorkerEsmBundle,
  buildStandaloneMcpCjsBundle,
  buildOrcaThemes,
  buildOrcaManifests,
  generateOrcaArtifacts,
  writeOrcaPluginToDisk,
  verifyOrcaPluginFreshness,
  resolveOrcaCliExecutable,
  installOrcaPluginLocally,
};
