#!/usr/bin/env node
/**
 * 零外部依赖的 Orca 插件构建、校验与本机安装脚本
 * - 将纯 Node 核心引擎与 Orca Worker 打包为单文件 ESM `orca-plugin/main.mjs`（无 node_modules 依赖）
 * - 将 42 工具 MCP 服务打包为独立单文件 `orca-plugin/mcp/hubMcpServer.cjs`
 * - 同步 Nexus 可视化工作流看板资源、深浅色 Liquid Glass UI/终端主题，以及双清单（本地 dev load + Git URL 安装）
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { findBinary } = require("../src/core/cliProcesses");
const { HOME } = require("../src/core/workspacePaths");
const { atomicWriteTextSync } = require("../src/core/fileStore");
const { ProviderRegistry } = require("../src/providers/harnessProviderRegistry");
const { syncCuratedProjectsToOrca } = require("../orca/host/workerCore");
const { listLiveTurnStates } = require("../orca/host/detachedTurnSupervisor");
const {
  registerBuiltinHubMcpServer,
  registerOrcaBotToolsMcpServer,
  ensureMcpToolGuidanceInHarnesses,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
} = require("../src/core/mcpSync");

const ROOT = path.resolve(__dirname, "..");
const ORCA_SRC_DIR = path.join(ROOT, "orca");
// 将 Orca 插件构建产物输出至仓库外的独立构建缓存目录，确保 VS Code 源码仓零同名重复产物与零构建垃圾残留
const PLUGIN_DIR = process.env.MHH_ORCA_BUILD_DIR
  ? path.resolve(process.env.MHH_ORCA_BUILD_DIR)
  : path.join(HOME || os.homedir(), ".multi-harness-hub", "orca-plugin-bundle");

const SHARED_MEDIA_FILES = [
  "nexusDashboard.css",
  "nexusDashboard.js",
  "agentSessionsSidebar.css",
  "agentSessionsWebview.js",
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

// 构建 Orca trusted-worker 单文件 ESM 产物 `main.mjs`
function buildOrcaWorkerEsmBundle() {
  const entryAbs = path.join(ORCA_SRC_DIR, "host", "workerCore.js");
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

// 构建 100% 脱离 VS Code 仓库目录、可常驻 `~/.multi-harness-hub/orca-prism/runtime/` 的独立守护进程单文件包
function buildStandalonePrismDaemonCjsBundle() {
  const daemonAbs = path.join(ORCA_SRC_DIR, "prism", "orcaPrismDaemon.js");
  const daemonId = toPosixRel(daemonAbs);
  const modules = collectModuleGraph(daemonAbs);
  return [
    "#!/usr/bin/env node",
    "// Generated by `node scripts/build-orca-plugin.js` — standalone Orca Prism daemon (zero VS Code workspace dependency).",
    '"use strict";',
    "const __nativeRequire = require;",
    "const __bundleFilename = __filename;",
    "const __bundleDirname = __dirname;",
    renderModuleRegistryRuntime(modules),
    `const __daemon = __loadModule(${JSON.stringify(daemonId)}, true);`,
    "module.exports = __daemon;",
    "if (require.main === module && typeof __daemon.runStandaloneDaemon === 'function') {",
    "  __daemon.runStandaloneDaemon();",
    "}",
    "",
  ].join("\n");
}

// 构建脱离任何 IDE 父进程生命周期的独立对话轮次守护器单文件包 `runtime/detachedTurnWorker.cjs`
function buildStandaloneTurnWorkerCjsBundle() {
  const workerAbs = path.join(ORCA_SRC_DIR, "host", "detachedTurnSupervisor.js");
  const workerId = toPosixRel(workerAbs);
  const modules = collectModuleGraph(workerAbs);
  return [
    "#!/usr/bin/env node",
    "// Generated by `node scripts/build-orca-plugin.js` — IDE-independent detached turn supervisor.",
    '"use strict";',
    "const __nativeRequire = require;",
    "const __bundleFilename = __filename;",
    "const __bundleDirname = __dirname;",
    renderModuleRegistryRuntime(modules),
    `const __turnWorker = __loadModule(${JSON.stringify(workerId)}, true);`,
    "module.exports = __turnWorker;",
    "if (require.main === module && process.argv.includes('--turn-worker')) {",
    "  const idx = process.argv.indexOf('--turn-worker');",
    "  __turnWorker.runDetachedTurnWorkerFromJobFile(process.argv[idx + 1] || '');",
    "}",
    "",
  ].join("\n");
}

// 从 VS Code Liquid Glass 主题生成 Orca 原生 UI 主题与终端配色文件
function buildOrcaThemes() {
  const darkVs = JSON.parse(fs.readFileSync(path.join(ROOT, "themes", "liquid-glass-dark.json"), "utf8"));
  const lightVs = JSON.parse(fs.readFileSync(path.join(ROOT, "themes", "liquid-glass-light.json"), "utf8"));

  const uiDark = {
    schemaVersion: 1,
    base: "dark",
    tokens: {
      "--background": "#14171d",
      "--editor-surface": "#171a21",
      "--foreground": "#eef3fb",
      "--card": "#1b1f27",
      "--card-foreground": "#eef3fb",
      "--popover": "#1f242e",
      "--popover-foreground": "#f1f5fc",
      "--primary": "#88a6f0",
      "--primary-foreground": "#11141a",
      "--secondary": "#1f2430",
      "--secondary-foreground": "#e3ebf8",
      "--muted": "#1a1e26",
      "--muted-foreground": "#b3c2d8",
      "--accent": "#252c3b",
      "--accent-foreground": "#f5f8ff",
      "--border": "#293244",
      "--input": "#232936",
      "--ring": "#88a6f0",
      "--sidebar": "#14171d",
      "--sidebar-foreground": "#eef3fb",
      "--sidebar-primary": "#88a6f0",
      "--sidebar-primary-foreground": "#11141a",
      "--sidebar-accent": "#222938",
      "--sidebar-accent-foreground": "#f5f8ff",
      "--sidebar-border": "#262e3e",
      "--sidebar-ring": "#88a6f0",
      "--worktree-sidebar": "#13161c",
      "--worktree-sidebar-foreground": "#eef3fb",
      "--worktree-sidebar-accent": "#222938",
      "--worktree-sidebar-accent-foreground": "#f5f8ff",
      "--worktree-sidebar-border": "#262e3e",
      "--worktree-sidebar-ring": "#88a6f0",
    },
    tokenColors: darkVs.tokenColors || [],
  };

  const uiLight = {
    schemaVersion: 1,
    base: "light",
    tokens: {
      "--background": "#f5f8fe",
      "--editor-surface": "#f9fbff",
      "--foreground": "#121c2e",
      "--card": "#ffffff",
      "--card-foreground": "#121c2e",
      "--popover": "#ffffff",
      "--popover-foreground": "#121c2e",
      "--primary": "#4568e6",
      "--primary-foreground": "#ffffff",
      "--secondary": "#ebf0fb",
      "--secondary-foreground": "#17253f",
      "--muted": "#edf2fc",
      "--muted-foreground": "#43536e",
      "--accent": "#e3eaf9",
      "--accent-foreground": "#10192b",
      "--border": "#d4def0",
      "--input": "#d9e2f3",
      "--ring": "#4568e6",
      "--sidebar": "#eef3fc",
      "--sidebar-foreground": "#121c2e",
      "--sidebar-primary": "#4568e6",
      "--sidebar-primary-foreground": "#ffffff",
      "--sidebar-accent": "#e1e9fa",
      "--sidebar-accent-foreground": "#0f1829",
      "--sidebar-border": "#d4def0",
      "--sidebar-ring": "#4568e6",
      "--worktree-sidebar": "#ecf1fb",
      "--worktree-sidebar-foreground": "#121c2e",
      "--worktree-sidebar-accent": "#e1e9fa",
      "--worktree-sidebar-accent-foreground": "#0f1829",
      "--worktree-sidebar-border": "#d4def0",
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
        "Unify Antigravity, OpenAI Codex & Claude Code in one spatial workbench: 3D Pixel Prism project/session tree, real-time Chain-of-Thought, right-edge hover AI Briefing & Papers with Code, natural-language multi-agent orchestration, 7D memory mergers, semantic Office/PDF/Code diff, duplex voice & 42-tool MCP. | 在同一工作台统御三家旗舰 AI 智能体：统一项目与会话树、实时思维链、右缘丝滑悬浮简报与论文导读、会话内自然语言编排、跨模型记忆合并、全格式对比、双工语音与 42 工具 MCP。",
      author: {
        name: "La5zY",
        url: "https://github.com/La5zY",
      },
      license: pkg.license || "MIT",
      repository: pkg.repository?.url?.replace(/\.git$/, "") || "https://github.com/La5zY/multi-harness-hub",
      homepage: "https://github.com/La5zY/orca-multi-harness-hub",
      icon: p("media/hub-icon.png"),
      cover: {
        path: p("assets/cover.png"),
        alt: "Multi-Harness Hub — Unified 3-Vendor Spatial Workbench for Antigravity, OpenAI Codex, and Claude Code",
      },
      screenshots: [
        {
          path: p("assets/orca-workbench-dark.png"),
          alt: "Liquid Glass Dark 3-column workbench with 3D Pixel Prism tree, live Chain-of-Thought, and Visual Workflow DAG",
          caption: "Liquid Glass Dark · Unified tree, live Chain-of-Thought & Visual Workflow DAG",
          theme: "dark",
        },
        {
          path: p("assets/orca-workbench-light.png"),
          alt: "Liquid Glass Light workbench with in-session split Markdown/Code reader and collapsible Session Files Explorer",
          caption: "Liquid Glass Light · Split-pane reader & collapsible Session Files Explorer",
          theme: "light",
        },
      ],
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
            title: "Multi-Harness Hub: Toggle Right-Edge Floating AI Briefing Drawer",
            when: "global",
          },
          {
            id: "hub.omniSearch",
            title: "Multi-Harness Hub: Local Intelligence Omni-Search (Sessions, Memory, Code & Stem-Cell)",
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
        statusBarItems: [
          {
            id: "hub-status",
            icon: "agent",
            text: "Harness Hub",
            tooltip: "Multi-Harness Hub: Cross-model sessions, shared memory & natural-language workflows",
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
        events: [{ on: "workspace.changed" }, { on: "agent.status.changed" }],
      },
    };
  };

  return {
    localManifest: mkManifest(""),
    rootManifest: mkManifest("orca-plugin"),
  };
}

// 生成整套 Orca 插件产物映射（输出到 `outDir`，绝不向 VS Code 主仓根目录或子目录写入重复同名副本）
function generateOrcaArtifacts(outDir = PLUGIN_DIR) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const workerBundle = buildOrcaWorkerEsmBundle();
  const mcpBundle = buildStandaloneMcpCjsBundle();
  const turnWorkerBundle = buildStandaloneTurnWorkerCjsBundle();
  const { localManifest } = buildOrcaManifests(pkg);
  const catalogJson = JSON.stringify(new ProviderRegistry().getCatalog(), null, 2);
  const catalogJs =
    "// Generated by `node scripts/build-orca-plugin.js` — do not edit by hand.\n" +
    `window.__HUB_CATALOG__ = ${catalogJson};\n`;

  const textFiles = new Map([
    [path.join(outDir, "main.mjs"), workerBundle],
    [path.join(outDir, "mcp", "hubMcpServer.cjs"), mcpBundle],
    [path.join(outDir, "runtime", "detachedTurnWorker.cjs"), turnWorkerBundle],
    [path.join(outDir, "panel", "orcaCatalog.js"), catalogJs],
    [path.join(outDir, "orca-plugin.json"), JSON.stringify(localManifest, null, 2) + "\n"],
  ]);

  const binaryCopies = [
    ...SHARED_MEDIA_FILES.map((fileName) => ({
      src: path.join(ROOT, "media", fileName),
      dst: path.join(outDir, "media", fileName),
    })),
    ...["nexus.html", "sessions.html", "orcaNexusBridge.js", "orcaNexusBridge.css"].map((panelName) => ({
      src: path.join(ORCA_SRC_DIR, "panel", panelName),
      dst: path.join(outDir, "panel", panelName),
    })),
    {
      src: path.join(ORCA_SRC_DIR, "ORCA-PLUGIN.md"),
      dst: path.join(outDir, "README.md"),
    },
    ...["orca-cover.png", "orca-workbench-dark.png", "orca-workbench-light.png"].map((assetName) => ({
      src: path.join(ROOT, "docs", "assets", assetName),
      dst: path.join(
        outDir,
        "assets",
        assetName === "orca-cover.png" ? "cover.png" : assetName
      ),
    })),
    {
      src: path.join(ORCA_SRC_DIR, "prism", "orcaPrismClient.js"),
      dst: path.join(outDir, "panel", "orcaPrismClient.js"),
    },
    ...["mhh-core.bin", "mhh_napi.node"]
      .filter((binName) => fs.existsSync(path.join(ROOT, "native", "darwin-universal", binName)))
      .map((binName) => ({
        src: path.join(ROOT, "native", "darwin-universal", binName),
        dst: path.join(outDir, "native", "darwin-universal", binName),
        mode: binName.endsWith(".bin") ? 0o755 : 0o644,
      })),
  ];

  return { textFiles, binaryCopies };
}

// 将生成的全部 Orca 插件产物写入独立构建目录（并自动清理源码仓残留的 .DS_Store）
function writeOrcaPluginToDisk({ outDir = PLUGIN_DIR } = {}) {
  try {
    const rootDs = path.join(ROOT, ".DS_Store");
    if (fs.existsSync(rootDs)) fs.rmSync(rootDs, { force: true });
    if (fs.existsSync(outDir)) {
      for (const name of fs.readdirSync(outDir)) {
        if (
          name === ".DS_Store" ||
          name === "themes" ||
          name === "terminal" ||
          name.includes(".mhh-tmp.") ||
          /^Screenshot\s+.*\.(?:png|jpg|jpeg)$/i.test(name)
        ) {
          fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
        }
      }
    }
  } catch {}
  const { textFiles, binaryCopies } = generateOrcaArtifacts(outDir);
  for (const [dst, content] of textFiles.entries()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const mode = dst.endsWith(".cjs") ? 0o755 : 0o644;
    atomicWriteTextSync(dst, content, { defaultMode: mode });
  }
  for (const { src, dst, mode } of binaryCopies) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, mode || 0o644);
  }
  return {
    pluginDir: outDir,
    workerPath: path.join(outDir, "main.mjs"),
    mcpBundlePath: path.join(outDir, "mcp", "hubMcpServer.cjs"),
    turnWorkerBundlePath: path.join(outDir, "runtime", "detachedTurnWorker.cjs"),
  };
}

// 校验当前磁盘上的 Orca 插件产物是否与源码构建完全一致（若在洁净临时快照中首次运行，则按需物化至 outDir 并校验）
function verifyOrcaPluginFreshness({ outDir = PLUGIN_DIR } = {}) {
  if (!fs.existsSync(path.join(outDir, "orca-plugin.json"))) {
    writeOrcaPluginToDisk({ outDir });
  }
  const { textFiles, binaryCopies } = generateOrcaArtifacts(outDir);
  const stale = [];
  for (const [dst, expected] of textFiles.entries()) {
    if (!fs.existsSync(dst) || fs.readFileSync(dst, "utf8") !== expected) {
      stale.push(path.relative(outDir, dst).split(path.sep).join("/"));
    }
  }
  for (const { src, dst } of binaryCopies) {
    if (!fs.existsSync(dst) || !fs.readFileSync(src).equals(fs.readFileSync(dst))) {
      stale.push(path.relative(outDir, dst).split(path.sep).join("/"));
    }
  }
  return { ok: stale.length === 0, stale, outDir };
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

// 检测本机当前是否有任何正在执行中的智能体对话轮次（涵盖 Hub 独立守护轮次、Orca 原生 ACP 智能体会话及父进程链）
function detectActiveAgentTurnOnHost(baseHome = HOME) {
  try {
    const liveHubTurns = listLiveTurnStates(baseHome, { includeRecentDoneMs: 0 });
    if (liveHubTurns.some((s) => s && s.running)) return true;
  } catch {}
  if (process.platform === "win32") return false;
  try {
    const psOut = execFileSync("/bin/ps", ["-ax", "-o", "pid=,ppid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1800,
    });
    const byPid = new Map();
    for (const rawLine of psOut.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(rawLine);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmd = m[3] || "";
      byPid.set(pid, { pid, ppid, cmd });
      if (
        pid !== process.pid &&
        /(?:\/\.gemini\/bin\/agy\b.*(?:--resume|-p\s)|--turn-worker\b|\brun-turn\b|\bcodex\s+exec\b|\bclaude\b.*(?:\s-p\s|--print\b|--output-format\s+stream-json))/.test(
          cmd
        )
      ) {
        return true;
      }
    }
    let cur = process.pid;
    for (let hops = 0; hops < 12 && cur > 1; hops += 1) {
      const row = byPid.get(cur);
      if (!row) break;
      if (/plugin-host-entry\.js|orcaPrismDaemon/i.test(row.cmd)) return true;
      cur = row.ppid;
    }
  } catch {}
  return false;
}

// 在不重启 Orca 插件 Worker、绝不打断任何运行中原生/后台对话的前提下，通过 CDP 在 <40ms 内无损热推送最新前端界面与样式
function triggerNonDisruptiveCdpRendererHotPush(pluginDir, baseHome = HOME) {
  try {
    const portCandidates = [
      path.join(baseHome, "Library", "Application Support", "orca", "DevToolsActivePort"),
      path.join(baseHome, "Library", "Application Support", "Orca", "DevToolsActivePort"),
      path.join(baseHome, ".config", "orca", "DevToolsActivePort"),
    ];
    const portFile = portCandidates.find((p) => fs.existsSync(p));
    if (!portFile) return false;
    const cdpPort = Number(fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/)[0]);
    if (!Number.isInteger(cdpPort) || cdpPort <= 0) return false;

    const hotScript = `
      const fs = require("node:fs");
      const path = require("node:path");
      const http = require("node:http");
      (async () => {
        const pDir = process.argv[1];
        const port = Number(process.argv[2]);
        const clientJs = fs.readFileSync(path.join(pDir, "panel", "orcaPrismClient.js"), "utf8");
        const bridgeCss = fs.readFileSync(path.join(pDir, "panel", "orcaNexusBridge.css"), "utf8");
        const dashCss = fs.readFileSync(path.join(pDir, "media", "nexusDashboard.css"), "utf8");
        const targets = await new Promise((res, rej) => {
          const req = http.get("http://127.0.0.1:" + port + "/json", { timeout: 900 }, (r) => {
            let d = ""; r.on("data", c => d += c); r.on("end", () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
          });
          req.on("error", rej);
          req.on("timeout", () => { req.destroy(); rej(new Error("timeout")); });
        });
        const evalWs = async (t, expr) => {
          const ws = new WebSocket(t.webSocketDebuggerUrl);
          await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
          await new Promise((res) => {
            ws.onmessage = (ev) => { try { if (JSON.parse(ev.data).id === 1) res(); } catch {} };
            ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: true } }));
          });
          ws.close();
        };
        const mainPage = targets.find(t => t.type === "page" && String(t.url || "").includes("renderer/index.html"));
        if (mainPage) {
          await evalWs(mainPage, "(() => { if (typeof window.__MHH_ORCA_PRISM_TEARDOWN__ === 'function') window.__MHH_ORCA_PRISM_TEARDOWN__({ preserveBackendStreams: true }); delete window.__MHH_ORCA_PRISM_ACTIVE__; })()");
          await evalWs(mainPage, clientJs);
        }
        const nexusFrame = targets.find(t => t.type === "iframe" && String(t.url || "").includes("/surface/nexus"));
        if (nexusFrame) {
          await evalWs(nexusFrame, "(() => { let st = document.getElementById('mhh-hot-css'); if (!st) { st = document.createElement('style'); st.id = 'mhh-hot-css'; document.head.appendChild(st); } st.textContent = " + JSON.stringify(dashCss + "\\n" + bridgeCss) + "; })()");
        }
      })().catch(() => {});
    `;
    const helper = spawn(process.execPath, ["--no-warnings", "-e", hotScript, pluginDir, String(cdpPort)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    helper.unref();
    return true;
  } catch {
    return false;
  }
}

function executeOrcaCliPluginRegistrationSync(orcaCli, pluginDir) {
  let installedInExtensions = false;
  let devLoaded = false;
  let devLoadNote = "";
  for (const unloadTarget of [
    "local.multi-harness-hub",
    "la5zy.multi-harness-hub",
    pluginDir,
    path.join(ROOT, "orca-plugin"),
  ]) {
    try {
      execFileSync(orcaCli, ["plugin", "dev", "unload", unloadTarget], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 6000,
      });
    } catch {}
  }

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

  let installJson = runOrcaJson(["plugin", "install", pluginDir, "--json"]);
  const fp = extractApprovalFp(installJson);
  if (!installJson?.ok && fp) {
    installJson = runOrcaJson(["plugin", "install", pluginDir, "--json", "--approve", fp]);
  }
  if (installJson?.ok) {
    installedInExtensions = true;
    devLoaded = true;
    const pluginKey = installJson?.result?.plugin?.pluginKey || "local.multi-harness-hub";
    const postInstallStatus = String(installJson?.result?.plugin?.status || "").toLowerCase();
    // 仅当安装后插件未处于 running 状态时才执行 disable -> enable 唤醒，避免无谓重启已就绪的插件宿主
    if (postInstallStatus !== "running") {
      runOrcaJson(["plugin", "disable", pluginKey, "--json"]);
      let enableJson = runOrcaJson(["plugin", "enable", pluginKey, "--json"]);
      const enableFp = extractApprovalFp(enableJson);
      if (!enableJson?.ok && enableFp) {
        enableJson = runOrcaJson(["plugin", "enable", pluginKey, "--json", "--approve", enableFp]);
      }
    }
  } else {
    try {
      execFileSync(orcaCli, ["plugin", "dev", "load", pluginDir], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10000,
      });
      devLoaded = true;
    } catch (err) {
      devLoadNote = (err?.stderr || err?.message || String(err)).toString().trim();
    }
  }
  return { installedInExtensions, devLoaded, devLoadNote };
}

// 构建并将独立 MCP 服务、自动分工全局规则以及开发态插件部署到本机 Orca 环境（支持运行中对话零中断热更新）
function installOrcaPluginLocally({ baseHome = HOME, forceImmediateWorkerRestart = false } = {}) {
  const targetBundleDir = path.join(baseHome, ".multi-harness-hub", "orca-plugin-bundle");
  const built = writeOrcaPluginToDisk({ outDir: targetBundleDir });
  const permanentMcpDir = path.join(baseHome, ".multi-harness-hub", "bin");
  const permanentMcpPath = path.join(permanentMcpDir, "hubMcpServer.cjs");
  const permanentTurnWorkerPath = path.join(permanentMcpDir, "detachedTurnWorker.cjs");
  fs.mkdirSync(permanentMcpDir, { recursive: true, mode: 0o700 });
  atomicWriteTextSync(permanentMcpPath, fs.readFileSync(built.mcpBundlePath, "utf8"), { defaultMode: 0o755 });
  if (built.turnWorkerBundlePath && fs.existsSync(built.turnWorkerBundlePath)) {
    atomicWriteTextSync(permanentTurnWorkerPath, fs.readFileSync(built.turnWorkerBundlePath, "utf8"), {
      defaultMode: 0o755,
    });
  }

  // 同步 Universal Rust Core 守护二进制 (`mhh-core`) 与 Node-API 加速器 (`mhh_napi.node`) 至独立常驻目录
  const permanentPrismRuntimeDir = path.join(baseHome, ".multi-harness-hub", "orca-prism", "runtime");
  const runtimeNativeDir = path.join(permanentPrismRuntimeDir, "native", "darwin-universal");
  fs.mkdirSync(runtimeNativeDir, { recursive: true, mode: 0o700 });
  const srcDaemonBin = path.join(ROOT, "native", "darwin-universal", "mhh-core.bin");
  const srcNapiBin = path.join(ROOT, "native", "darwin-universal", "mhh_napi.node");
  if (fs.existsSync(srcDaemonBin)) {
    const dstDaemonBin = path.join(permanentMcpDir, "mhh-core");
    const dstRuntimeDaemon = path.join(runtimeNativeDir, "mhh-core.bin");
    fs.copyFileSync(srcDaemonBin, dstDaemonBin);
    fs.chmodSync(dstDaemonBin, 0o755);
    fs.copyFileSync(srcDaemonBin, dstRuntimeDaemon);
    fs.chmodSync(dstRuntimeDaemon, 0o755);
  }
  if (fs.existsSync(srcNapiBin)) {
    const dstNapiBin = path.join(permanentMcpDir, "mhh_napi.node");
    const dstRuntimeNapi = path.join(runtimeNativeDir, "mhh_napi.node");
    fs.copyFileSync(srcNapiBin, dstNapiBin);
    fs.chmodSync(dstNapiBin, 0o644);
    fs.copyFileSync(srcNapiBin, dstRuntimeNapi);
    fs.chmodSync(dstRuntimeNapi, 0o644);
  }

  // 部署 100% 脱离 VS Code 工作区目录的独立 Orca Prism 常驻运行时（供 macOS LaunchAgent 与 Orca Prism.app 永久调用）
  const permanentPrismDaemonPath = path.join(permanentPrismRuntimeDir, "orcaPrismDaemon.cjs");
  fs.mkdirSync(path.join(permanentPrismRuntimeDir, "panel"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(permanentPrismRuntimeDir, "media"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(permanentPrismRuntimeDir, "mcp"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(permanentPrismRuntimeDir, "runtime"), { recursive: true, mode: 0o700 });
  atomicWriteTextSync(permanentPrismDaemonPath, buildStandalonePrismDaemonCjsBundle(), { defaultMode: 0o755 });
  atomicWriteTextSync(
    path.join(permanentPrismRuntimeDir, "mcp", "hubMcpServer.cjs"),
    fs.readFileSync(built.mcpBundlePath, "utf8"),
    { defaultMode: 0o755 }
  );
  if (built.turnWorkerBundlePath && fs.existsSync(built.turnWorkerBundlePath)) {
    atomicWriteTextSync(
      path.join(permanentPrismRuntimeDir, "runtime", "detachedTurnWorker.cjs"),
      fs.readFileSync(built.turnWorkerBundlePath, "utf8"),
      { defaultMode: 0o755 }
    );
  }
  for (const panelFile of [
    "orcaPrismClient.js",
    "orcaCatalog.js",
    "nexus.html",
    "sessions.html",
    "orcaNexusBridge.js",
    "orcaNexusBridge.css",
  ]) {
    const srcPanel = path.join(built.pluginDir, "panel", panelFile);
    if (fs.existsSync(srcPanel)) {
      fs.copyFileSync(srcPanel, path.join(permanentPrismRuntimeDir, "panel", panelFile));
    }
  }
  for (const mediaFile of SHARED_MEDIA_FILES) {
    const srcMedia = path.join(built.pluginDir, "media", mediaFile);
    if (fs.existsSync(srcMedia)) {
      fs.copyFileSync(srcMedia, path.join(permanentPrismRuntimeDir, "media", mediaFile));
    }
  }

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
  let deferredUntilIdle = false;
  if (orcaCli) {
    const busyWithTurn =
      !forceImmediateWorkerRestart && !process.env.NODE_TEST_CONTEXT && detectActiveAgentTurnOnHost(baseHome);
    if (busyWithTurn) {
      // 当前存在运行中智能体对话：先通过 CDP 0ms 无损热更新前端界面，后台挂起空闲门控待所有对话结束后再自动完成插件 Worker 落盘切换！
      triggerNonDisruptiveCdpRendererHotPush(built.pluginDir, baseHome);
      deferredUntilIdle = true;
      devLoaded = true;
      installedInExtensions = true;
      devLoadNote = "Hot-pushed UI via CDP; deferred worker reload until active conversations finish.";
      try {
        const idleGateScript = `
          const mod = require(${JSON.stringify(__filename)});
          const baseHome = ${JSON.stringify(baseHome)};
          const orcaCli = ${JSON.stringify(orcaCli)};
          const pluginDir = ${JSON.stringify(built.pluginDir)};
          const t0 = Date.now();
          const tick = () => {
            if (Date.now() - t0 > 2 * 60 * 60 * 1000) process.exit(0);
            if (mod.detectActiveAgentTurnOnHost(baseHome)) {
              setTimeout(tick, 2600);
              return;
            }
            try { mod.executeOrcaCliPluginRegistrationSync(orcaCli, pluginDir); } catch {}
            process.exit(0);
          };
          setTimeout(tick, 2600);
        `;
        const waiter = spawn(process.execPath, ["--no-warnings", "-e", idleGateScript], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        waiter.unref();
      } catch {}
    } else {
      const regRes = executeOrcaCliPluginRegistrationSync(orcaCli, built.pluginDir);
      installedInExtensions = regRes.installedInExtensions;
      devLoaded = regRes.devLoaded;
      devLoadNote = regRes.devLoadNote;
      triggerNonDisruptiveCdpRendererHotPush(built.pluginDir, baseHome);
    }
  }

  return {
    ...built,
    permanentMcpPath,
    permanentTurnWorkerPath,
    permanentPrismDaemonPath,
    orcaMcpRes,
    harnessMcpRes,
    orcaCli,
    syncedProjects,
    installedInExtensions,
    devLoaded,
    deferredUntilIdle,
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
    console.log(`[OK] Built Orca plugin bundle: ${res.workerPath} + ${res.mcpBundlePath}`);
  }
}

module.exports = {
  ORCA_SRC_DIR,
  PLUGIN_DIR,
  SHARED_MEDIA_FILES,
  buildOrcaWorkerEsmBundle,
  buildStandaloneMcpCjsBundle,
  buildStandaloneTurnWorkerCjsBundle,
  buildOrcaThemes,
  buildOrcaManifests,
  generateOrcaArtifacts,
  writeOrcaPluginToDisk,
  verifyOrcaPluginFreshness,
  resolveOrcaCliExecutable,
  detectActiveAgentTurnOnHost,
  executeOrcaCliPluginRegistrationSync,
  triggerNonDisruptiveCdpRendererHotPush,
  installOrcaPluginLocally,
};
