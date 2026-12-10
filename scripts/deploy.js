#!/usr/bin/env node
/**
 * 跨平台一键打包与安装脚本（零第三方依赖，支持 macOS / Linux / Windows，兼容 VS Code / Insiders / Cursor）
 *
 * 常用命令：
 *   node scripts/deploy.js --yes          # 一键静默安装插件并写入基础配置
 *   node scripts/deploy.js --cli          # 终端 CLI 优先模式安装
 *   node scripts/deploy.js --with-glass   # 同时配置随系统日出日落切换的深浅毛玻璃主题
 *   node scripts/deploy.js --sync-mcp     # 合并同步三家 AI 的 MCP 服务与全局规则
 *   node scripts/deploy.js --doctor       # 只做环境检查，不改任何文件
 *   node scripts/deploy.js --uninstall    # 卸载插件并清理关联配置
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { windowsBatchLaunch } = require("../src/core/windowsCliLaunch");
const { findBinary } = require("../src/core/cliProcesses");
const { ProviderRegistry } = require("../src/providers/harnessProviderRegistry");
const {
  VIBRANCY_TURN_RAIL_MARKER,
  VIBRANCY_EXPLORER_SCRATCH_MARKER,
  discoverMcpCatalog,
  syncMcpServers,
  ensureSharedGlobalRulesFile,
  syncGlobalRulesToHarnesses,
  ensureMcpToolGuidanceInHarnesses,
  ensureNativeThinkingEnabled,
  unregisterBuiltinHubMcpServer,
  writeReloadSignal,
  recordVibrancyMarkerStamp,
  recordVibrancyTurnRailStamp,
} = require("../src/core/mcpSync");
const {
  HTML_BROWSER_VIEW_TYPE,
  GLOBAL_READER_ASSOCIATIONS,
  GLOBAL_MARKDOWN_READER_SETTINGS,
} = require("../src/core/htmlPreviewServer");
const { checkMacAccessibilityTrustedSync } = require("../src/core/codexTurnStepper");

const { normalizePath } = require("../src/core/workspacePaths");
const { atomicWriteTextSync, withFileLockSync } = require("../src/core/fileStore");

const { isHubManagedGlass, syncGlassImports, buildGlassBundle } = require("../src/core/glassImports");

const ROOT = path.resolve(__dirname, "..");
const HOME = os.homedir();

// 报告过期的导入路径，保留用户设置以便其恢复样式文件。
function warnMissingCss(fp) {
  console.warn(`[Warn] Skipping missing CSS import: ${fp}`);
}

// 解析一键部署脚本支持的全部命令行参数开关（如 `--yes`、`--with-glass`、`--doctor`、`--uninstall`）
function parseCliArgs(argv) {
  const opts = {
    yes: false,
    // 默认开启全套自动明暗毛玻璃主题，确保所有用户开箱视觉效果 100% 一致（可用 --no-glass 关闭）
    withGlass: true,
    syncMcp: false,
    doctor: false,
    dryRun: false,
    uninstall: false,
    help: false,
    mode: "auto",
    ide: "auto", // auto | code | code-insiders | cursor
  };

  for (const arg of argv) {
    if (arg === "-y" || arg === "--yes") opts.yes = true;
    else if (arg === "--cli") {
      opts.yes = true;
      opts.mode = "terminal";
    } else if (arg === "--glass" || arg === "--with-glass") opts.withGlass = true;
    else if (arg === "--no-glass" || arg === "--without-glass") opts.withGlass = false;
    else if (arg === "--sync-mcp") opts.syncMcp = true;
    else if (arg === "--no-sync-mcp") opts.syncMcp = false;
    else if (arg === "--doctor" || arg === "--check") opts.doctor = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg.startsWith("--mode=")) opts.mode = arg.slice(7).trim() || "auto";
    else if (arg.startsWith("--ide=")) opts.ide = arg.slice(6).trim() || "auto";
  }
  return opts;
}

// 兼容带 // 注释、/* */ 注释及尾逗号的 VS Code settings.json (JSONC)
// Parse VS Code's JSONC settings.json safely without corrupting URLs inside strings
function parseJsonc(raw) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // 仅剥离位于字符串引号外部的尾随逗号，绝不篡改字符串值内部的 `,]` 文本
  let cleaned = "";
  let inQ = false;
  let escQ = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inQ) {
      cleaned += ch;
      if (escQ) escQ = false;
      else if (ch === "\\") escQ = true;
      else if (ch === '"') inQ = false;
      continue;
    }
    if (ch === '"') {
      inQ = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }
  const trimmed = cleaned.trim();
  return trimmed ? JSON.parse(trimmed) : {};
}

// 安装和卸载共用一把短锁；若编辑器已保存新内容，保留新版本并让下一次安装重新合并。
function saveIdeSettings(settingsPath, settings, original) {
  withFileLockSync(settingsPath, () => {
    atomicWriteTextSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", { expectedText: original });
  });
}

// 自动探测开发者的 VS Code / VS Code Insiders / Cursor 命令行与配置文件路径
// Auto-discover IDE CLI binary and User settings.json across macOS, Linux, and Windows
function resolveIdeEnvironment(preferredIde = "auto") {
  const plat = process.platform;
  const targets = [
    {
      id: "code",
      name: "VS Code",
      bins:
        plat === "darwin"
          ? [
              "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
              path.join(HOME, "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
            ]
          : plat === "win32"
            ? [
                process.env.LOCALAPPDATA
                  ? path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "bin", "code.cmd")
                  : "",
                "C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd",
              ]
            : ["/usr/bin/code", "/snap/bin/code", "/usr/local/bin/code"],
      settings:
        plat === "darwin"
          ? path.join(HOME, "Library", "Application Support", "Code", "User", "settings.json")
          : plat === "win32"
            ? path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "Code", "User", "settings.json")
            : path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "Code", "User", "settings.json"),
    },
    {
      id: "code-insiders",
      name: "VS Code Insiders",
      bins:
        plat === "darwin"
          ? [
              "/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code-insiders",
              path.join(HOME, "Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code-insiders"),
            ]
          : plat === "win32"
            ? [
                process.env.LOCALAPPDATA
                  ? path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code Insiders", "bin", "code-insiders.cmd")
                  : "",
                "C:\\Program Files\\Microsoft VS Code Insiders\\bin\\code-insiders.cmd",
              ]
            : ["/usr/bin/code-insiders", "/snap/bin/code-insiders", "/usr/local/bin/code-insiders"],
      settings:
        plat === "darwin"
          ? path.join(HOME, "Library", "Application Support", "Code - Insiders", "User", "settings.json")
          : plat === "win32"
            ? path.join(
                process.env.APPDATA || path.join(HOME, "AppData", "Roaming"),
                "Code - Insiders",
                "User",
                "settings.json"
              )
            : path.join(
                process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"),
                "Code - Insiders",
                "User",
                "settings.json"
              ),
    },
    {
      id: "cursor",
      name: "Cursor",
      bins:
        plat === "darwin"
          ? [
              "/Applications/Cursor.app/Contents/Resources/app/bin/cursor",
              path.join(HOME, "Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
            ]
          : plat === "win32"
            ? [
                process.env.LOCALAPPDATA
                  ? path.join(process.env.LOCALAPPDATA, "Programs", "cursor", "resources", "app", "bin", "cursor.cmd")
                  : "",
              ]
            : ["/usr/bin/cursor", "/usr/local/bin/cursor"],
      settings:
        plat === "darwin"
          ? path.join(HOME, "Library", "Application Support", "Cursor", "User", "settings.json")
          : plat === "win32"
            ? path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "Cursor", "User", "settings.json")
            : path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "Cursor", "User", "settings.json"),
    },
  ];

  const ordered =
    preferredIde !== "auto"
      ? targets.filter((t) => t.id === preferredIde)
      : targets;

  for (const t of ordered) {
    const bin = findBinary(t.id, t.bins.filter(Boolean));
    if (bin) {
      return { id: t.id, name: t.name, cliBin: bin, settingsPath: t.settings };
    }
  }
  return null;
}

// 同步调用目标 IDE 命令行工具（兼容 Windows `.cmd` 包装脚本）
function runIdeCli(cliBin, args, platform = process.platform, execute = execFileSync) {
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(cliBin)) return execute(cliBin, args, options);

  const binDir = path.dirname(fs.realpathSync(cliBin));
  const exeName = { code: "Code.exe", "code-insiders": "Code - Insiders.exe", cursor: "Cursor.exe" }[
    path.basename(cliBin).replace(/\.(cmd|bat)$/i, "").toLowerCase()
  ];
  const root = path.dirname(binDir);
  // VS Code 的 bin 位于安装根目录；Cursor 也会装在 resources/app/bin。
  const nested = path.basename(root).toLowerCase() === "app" && path.basename(path.dirname(root)).toLowerCase() === "resources";
  const install = nested ? path.resolve(root, "../..") : root;
  const entry = path.join(install, "resources", "app", "out", "cli.js");
  if (exeName && fs.existsSync(path.join(install, exeName)) && fs.existsSync(entry)) {
    return execute(path.join(install, exeName), [entry, ...args], {
      ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" },
    });
  }
  const batch = windowsBatchLaunch(cliBin, args);
  return execute(batch.file, batch.args, { ...options, windowsVerbatimArguments: true, env: { ...process.env, ...batch.env } });
}

// 直接复用运行时的 ProviderRegistry 检测三家 AI 的扩展与命令行工具，避免维护两套检测代码
function inspectEcosystem(ide) {
  let extOut = "";
  if (ide?.cliBin) {
    try {
      extOut = runIdeCli(ide.cliBin, ["--list-extensions"]).toLowerCase();
    } catch {}
  }
  const extSet = new Set(extOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  const registry = new ProviderRegistry();
  const harnesses = registry.list().map((p) => ({
    id: p.id,
    name: p.name,
    hasExt: Boolean(p.extensionId && extSet.has(p.extensionId.toLowerCase())),
    cliPath: p.resolveCliBinary(null) || "",
  }));
  harnesses.hasPdfPreview = extSet.has("tomoki1207.pdf");
  harnesses.hasVibrancy = extSet.has("illixion.vscode-vibrancy-continued");
  return harnesses;
}

// 根据 IDE CLI 路径反推其内置 `out/main.js` 位置（用于预检毛玻璃插件所需的应用程序目录写权限）
function resolveIdeMainJsPath(cliBin) {
  if (!cliBin) return "";
  let realBin = cliBin;
  try {
    realBin = fs.realpathSync(cliBin);
  } catch {}
  const candidates = [
    path.resolve(path.dirname(realBin), "..", "out", "main.js"),
    path.resolve(path.dirname(realBin), "..", "resources", "app", "out", "main.js"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || "";
}

// 部署前全量权限与运行前提预检：
// 1) macOS 只读 DMG / AppTranslocation 检测（未拖入 /Applications 会导致插件与毛玻璃无法持久化）；
// 2) macOS 13+「隐私与安全性 -> App 管理」权限（或 Linux /usr/share/code 目录归属）零写入探测；
// 3) 用户配置目录（~/.multi-harness-hub 与 VS Code User/settings.json）可写性检测；
// 4) macOS 辅助功能（Accessibility）权限状态检测（用于 Codex Side Chat 轮次节点点击原地跳转）。
function inspectPermissionsAndPrerequisites(ide, { withGlass = true, probeAppWrite = false, checkAccessibility = false, baseHome = HOME } = {}) {
  const axStatus = checkAccessibility
    ? checkMacAccessibilityTrustedSync()
    : { applicable: process.platform === "darwin", trusted: true };
  const report = {
    isTranslocatedOrReadOnlyDmg: false,
    hubDirWritable: true,
    settingsDirWritable: true,
    mainJsPath: resolveIdeMainJsPath(ide?.cliBin || ""),
    appBundleWritable: true,
    appWriteHint: "",
    accessibilityApplicable: axStatus.applicable,
    accessibilityTrusted: axStatus.trusted,
    accessibilityHint:
      axStatus.applicable && !axStatus.trusted
        ? `Allow "${ide?.name || "Visual Studio Code"}" in System Settings -> Privacy & Security -> Accessibility for 1-click Codex Turn Rail jumping.`
        : "",
  };

  const rawBin = String(ide?.cliBin || "");
  let realBin = rawBin;
  try {
    if (rawBin && fs.existsSync(rawBin)) realBin = fs.realpathSync(rawBin);
  } catch {}

  if (
    process.platform === "darwin" &&
    (realBin.startsWith("/Volumes/") || realBin.includes("/AppTranslocation/"))
  ) {
    report.isTranslocatedOrReadOnlyDmg = true;
    report.appBundleWritable = false;
    report.appWriteHint =
      "VS Code is running from a read-only DMG / AppTranslocation mount. Drag 'Visual Studio Code.app' into /Applications first.";
  }

  const hubDir = path.join(baseHome, ".multi-harness-hub");
  try {
    if (probeAppWrite) {
      fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    } else if (fs.existsSync(hubDir)) {
      fs.accessSync(hubDir, fs.constants.W_OK);
    } else {
      fs.accessSync(baseHome, fs.constants.W_OK);
    }
  } catch {
    report.hubDirWritable = false;
  }

  if (ide?.settingsPath) {
    const sDir = path.dirname(ide.settingsPath);
    try {
      if (probeAppWrite) {
        fs.mkdirSync(sDir, { recursive: true });
      } else if (fs.existsSync(sDir)) {
        fs.accessSync(sDir, fs.constants.W_OK);
      }
    } catch {
      report.settingsDirWritable = false;
    }
  }

  if (withGlass && report.mainJsPath && !report.isTranslocatedOrReadOnlyDmg) {
    try {
      if (probeAppWrite) {
        // 零字节 `r+` 打开后立即关闭：在 macOS 13+ 上会直接唤起系统原生「允许更新其他应用程序 (App Management)」授权弹窗
        const fd = fs.openSync(report.mainJsPath, "r+");
        fs.closeSync(fd);
      } else {
        fs.accessSync(report.mainJsPath, fs.constants.W_OK);
      }
    } catch {
      report.appBundleWritable = false;
      if (process.platform === "darwin") {
        report.appWriteHint =
          "macOS 'App Management' permission is required for Liquid Glass translucency: enable Terminal & Visual Studio Code in System Settings -> Privacy & Security -> App Management.";
      } else if (process.platform === "linux") {
        report.appWriteHint = `Grant write access to VS Code's app directory for frosted glass: sudo chown -R "$USER" ${JSON.stringify(path.resolve(path.dirname(report.mainJsPath), ".."))}`;
      } else {
        report.appWriteHint =
          "Run PowerShell / VS Code once as Administrator if Windows blocks frosted-glass patching under C:\\Program Files.";
      }
    }
  }

  return report;
}

// 打印一键部署工具的参数说明与常见用法示例
function printHelp() {
  console.log(`
Multi-Harness Hub · 1-Click & CLI Deployer

Usage:
  ./install.sh [options]          (macOS / Linux)
  .\\install.ps1 [options]         (Windows PowerShell)
  npm run deploy -- [options]     (Cross-platform Node CLI)

Options:
  -y, --yes            Non-interactive 1-click install (auto Side Chat + CLI + Liquid Glass theme)
  --cli                1-command CLI-first deployment (sets launchMode = "terminal")
  --mode=<mode>        Default launch mode: auto | extension | terminal | desktop
  --with-glass         Enable auto sunrise/sunset Liquid Glass frosted theme (default: enabled)
  --no-glass           Opt out of frosted-glass translucency
  --sync-mcp           Discover & sync portable MCP servers + shared AGENTS.md across harnesses
  --ide=<ide>          Target IDE: auto | code | code-insiders | cursor
  --doctor, --check    Inspect local AI extensions, CLIs, permissions & MCP servers (read-only)
  --dry-run            Preview actions without writing to disk
  --uninstall          Uninstall Multi-Harness Hub extension
  -h, --help           Show this help message
`);
}

// 执行全流程一键部署：探测 IDE 与权限 -> 打包安装 VSIX -> 配置自动明暗毛玻璃主题 -> 注册 MCP 与重载信号
async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  // 按统一 `[标签] 内容` 格式在终端输出部署步骤日志
  const log = (tag, msg) => console.log(`[${tag}] ${msg}`);
  const ide = resolveIdeEnvironment(opts.ide);

  if (!ide) {
    console.error("[Err] Visual Studio Code CLI not found. Install VS Code from https://code.visualstudio.com/");
    process.exit(1);
  }
  log("OK", `Detected ${ide.name}: ${ide.cliBin}`);

  if (opts.uninstall && !opts.doctor) {
    if (opts.dryRun) {
      log("DryRun", "Would uninstall open-harness.multi-harness-hub");
      return;
    }
    for (const extId of ["open-harness.multi-harness-hub", "lazy-local.multi-harness-hub"]) {
      try {
        runIdeCli(ide.cliBin, ["--uninstall-extension", extId]);
      } catch {}
    }
    const mcpCleanup = unregisterBuiltinHubMcpServer({ baseHome: HOME });
    if (mcpCleanup.removed.length > 0) {
      log("OK", `Removed built-in harness-hub MCP registration from: ${mcpCleanup.removed.join(", ")}`);
    }
    if (ide.settingsPath && fs.existsSync(ide.settingsPath)) {
      try {
        const original = fs.readFileSync(ide.settingsPath, "utf8");
        const cur = parseJsonc(original);
        if (cur && typeof cur === "object") {
          let dirty = false;
          const assoc = cur["workbench.editorAssociations"];
          if (assoc && typeof assoc === "object") {
            for (const [pat, viewType] of Object.entries(assoc)) {
              if (viewType === HTML_BROWSER_VIEW_TYPE) {
                delete assoc[pat];
                dirty = true;
              }
            }
          }
          const hubGlassPath = path.resolve(path.join(HOME, ".multi-harness-hub", "glass.css"));
          const repoGlassPath = path.resolve(path.join(ROOT, "themes", "glass.css"));
          let remainingCssImports = [];
          if (Array.isArray(cur["vscode_vibrancy.imports"])) {
            const nextImports = cur["vscode_vibrancy.imports"].filter((p) => !isHubManagedGlass(p, hubGlassPath, repoGlassPath));
            remainingCssImports = nextImports.map(normalizePath);
            if (nextImports.length !== cur["vscode_vibrancy.imports"].length) {
              cur["vscode_vibrancy.imports"] = nextImports;
              dirty = true;
            }
          }
          const colorCust = cur["workbench.colorCustomizations"];
          if (colorCust && typeof colorCust === "object") {
            for (const glassScope of [
              "[Liquid Glass Light]",
              "[Liquid Glass Dark]",
              "[Liquid Glass Light][Default Light Modern]",
              "[Liquid Glass Dark][Default Dark Modern]",
            ]) {
              if (glassScope in colorCust) {
                delete colorCust[glassScope];
                dirty = true;
              }
            }
          }
          if (cur["workbench.colorTheme"] === "Liquid Glass Light") {
            cur["workbench.colorTheme"] = "Default Light Modern";
            dirty = true;
          } else if (cur["workbench.colorTheme"] === "Liquid Glass Dark") {
            cur["workbench.colorTheme"] = "Default Dark Modern";
            dirty = true;
          }
          if (cur["workbench.preferredLightColorTheme"] === "Liquid Glass Light") {
            cur["workbench.preferredLightColorTheme"] = "Default Light Modern";
            dirty = true;
          }
          if (cur["workbench.preferredDarkColorTheme"] === "Liquid Glass Dark") {
            cur["workbench.preferredDarkColorTheme"] = "Default Dark Modern";
            dirty = true;
          }
          if (dirty) {
            saveIdeSettings(ide.settingsPath, cur, original);
          }

          // 同步从 Electron `out/main.js` 的 Vibrancy 内联样式中剥离 `glass.css`，恢复原生右侧栏顶部切换头
          const permCheck = inspectPermissionsAndPrerequisites(ide, { withGlass: true, syncMcp: false });
          if (permCheck.appBundleWritable && permCheck.mainJsPath && fs.existsSync(permCheck.mainJsPath)) {
            const mainRaw = fs.readFileSync(permCheck.mainJsPath, "utf8");
            const marker = "global.vscode_vibrancy_plugin = ";
            const endMarker = "; try{ import(";
            const mStart = mainRaw.indexOf(marker);
            const mEnd = mStart >= 0 ? mainRaw.indexOf(endMarker, mStart + marker.length) : -1;
            if (mStart >= 0 && mEnd > mStart) {
              const pluginObj = JSON.parse(mainRaw.slice(mStart + marker.length, mEnd));
              if (pluginObj?.imports && typeof pluginObj.imports.css === "string") {
                const rebuiltCss = buildGlassBundle(remainingCssImports, warnMissingCss);
                if (pluginObj.imports.css !== rebuiltCss) {
                  pluginObj.imports.css = rebuiltCss;
                  const nextMain =
                    mainRaw.slice(0, mStart + marker.length) +
                    JSON.stringify(pluginObj) +
                    mainRaw.slice(mEnd);
                  atomicWriteTextSync(permCheck.mainJsPath, nextMain);
                  log("OK", `Cleaned Multi-Harness Hub CSS bundle from ${path.basename(permCheck.mainJsPath)}`);
                }
              }
            }
          }
        }
      } catch (error) {
        throw new Error("Could not complete settings cleanup. " + error.message);
      }
    }
    log("OK", `Uninstalled Multi-Harness Hub from ${ide.name}. Reload window to complete.`);
    return;
  }

  const eco = inspectEcosystem(ide);
  const mcpCat = discoverMcpCatalog(HOME);
  const perm = inspectPermissionsAndPrerequisites(ide, {
    withGlass: opts.withGlass,
    probeAppWrite: !opts.doctor && !opts.dryRun && opts.withGlass,
    checkAccessibility: process.platform === "darwin",
    baseHome: HOME,
  });

  console.log("\n  Harness         Extension    Local CLI");
  console.log("  --------------  -----------  ------------------------------");
  for (const h of eco) {
    const extBadge = h.hasExt ? "✓ Ready    " : "✗ Not found";
    const cliBadge = h.cliPath ? `✓ ${h.cliPath}` : "✗ Not found";
    console.log(`  ${h.name.padEnd(14)}  ${extBadge}  ${cliBadge}`);
  }
  console.log(`  Portable MCP Servers discovered: ${mcpCat.servers.length}`);
  console.log(
    `  Liquid Glass Permissions: ${
      perm.appBundleWritable ? "✓ Ready" : "⚠ Needs OS App Management / Write Permission"
    }`
  );
  if (perm.accessibilityApplicable) {
    console.log(
      `  Codex Turn-Jump Access  : ${
        perm.accessibilityTrusted
          ? "✓ Ready (Ensure Visual Studio Code is also toggled ON in Accessibility)"
          : "⚠ Enable Visual Studio Code in System Settings -> Privacy & Security -> Accessibility"
      }`
    );
  }
  console.log("");

  if (perm.isTranslocatedOrReadOnlyDmg) {
    console.error(`[Err] ${perm.appWriteHint}`);
    process.exit(1);
  }
  if (!perm.hubDirWritable || !perm.settingsDirWritable) {
    log("Warn", "Home config directory or IDE settings directory is not writable by current user; check folder ownership.");
  }
  if (!perm.appBundleWritable && perm.appWriteHint) {
    log("Perm", perm.appWriteHint);
    if (process.platform === "darwin" && !opts.doctor && !opts.dryRun) {
      try {
        execFileSync("open", [
          "x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles",
        ]);
      } catch {}
    }
  }

  if (opts.doctor) {
    return;
  }

  // 没装侧边栏扩展但装了本地命令行工具时，保持 auto 模式即可自动回退到终端启动
  const anyExt = eco.some((h) => h.hasExt);
  const anyCli = eco.some((h) => Boolean(h.cliPath));
  if (opts.mode === "auto" && !anyExt && anyCli) {
    log("Info", "No Side Chat extensions detected, but vendor CLIs are ready — keeping launchMode='auto' (auto-routes to CLI terminal).");
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const vsixPath = path.join(ROOT, "dist", `${pkg.name}-${pkg.version}.vsix`);

  log("Build", `Packaging ${pkg.name} v${pkg.version}...`);
  if (!opts.dryRun) {
    require("./package-vsix");
  }

  log("Install", `Installing ${ path.basename(vsixPath) } into ${ide.name}...`);
  if (!opts.dryRun) {
    try {
      runIdeCli(ide.cliBin, ["--uninstall-extension", "lazy-local.multi-harness-hub"]);
    } catch {}
    runIdeCli(ide.cliBin, ["--install-extension", vsixPath, "--force"]);
    log("OK", `Installed ${pkg.publisher}.${pkg.name}@${pkg.version}`);
  }

  // 开启三家 AI 的思考过程摘要展示，并在不改动用户原有规则的前提下写入 MCP 工具调用说明
  if (!opts.dryRun) {
    const cotRes = ensureNativeThinkingEnabled(HOME);
    if (cotRes.updated.length > 0) {
      log("OK", `Enabled native Chain-of-Thought summary for: ${cotRes.updated.join(", ")}`);
    }
    const mcpRuleRes = ensureMcpToolGuidanceInHarnesses(HOME);
    if (mcpRuleRes.updated.length > 0) {
      log("OK", `Updated harness-hub MCP auto-invocation rules for: ${mcpRuleRes.updated.join(", ")}`);
    }
  }

  // 可选：命令行直接同步三家 MCP 与全局 AGENTS.md / Optional 1-flag CLI MCP & global rules sync
  if (opts.syncMcp && !opts.dryRun) {
    if (mcpCat.servers.length > 0) {
      const mRes = syncMcpServers({
        servers: mcpCat.servers,
        targetHarnesses: ["antigravity", "codex", "claude"],
        baseHome: HOME,
      });
      if (mRes.ok) log("OK", `Synced ${mRes.serverCount} MCP server(s) across ${mRes.syncedHarnesses.join(", ")}`);
    }
    const rulesFile = ensureSharedGlobalRulesFile(HOME);
    const rRes = syncGlobalRulesToHarnesses({ sourceFile: rulesFile, baseHome: HOME });
    if (rRes.ok) log("OK", `Synced shared AGENTS.md rules across ${rRes.syncedHarnesses.join(", ")}`);
  }

  // 安全合并更新用户 settings.json（自动备份，绝不破坏用户原有注释外配置）
  // Safely merge IDE settings.json with timestamped backup
  const glassDest = path.join(HOME, ".multi-harness-hub", "glass.css");
  if (opts.withGlass && !opts.dryRun) {
    if (!eco.hasVibrancy) {
      try {
        log("Install", "Installing companion frosted-glass engine (illixion.vscode-vibrancy-continued)...");
        runIdeCli(ide.cliBin, ["--install-extension", "illixion.vscode-vibrancy-continued", "--force"]);
      } catch {
        log("Warn", "Could not auto-install illixion.vscode-vibrancy-continued from Marketplace.");
      }
    }
    fs.mkdirSync(path.dirname(glassDest), { recursive: true, mode: 0o700 });
    atomicWriteTextSync(glassDest, fs.readFileSync(path.join(ROOT, "themes", "glass.css"), "utf8"));
  }

  if (!opts.dryRun) {
    fs.mkdirSync(path.dirname(ide.settingsPath), { recursive: true });
    let cur = {};
    let original = null;
    if (fs.existsSync(ide.settingsPath)) {
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      const bakPath = `${ide.settingsPath}.mhh-bak.${stamp}`;
      fs.copyFileSync(ide.settingsPath, bakPath);
      // 仅轮转清理 Hub 专属 `.mhh-bak.` 命名空间的最近 3 份备份，绝不误删用户或第三方工具的 `.bak.*` 备份
      try {
        const dir = path.dirname(ide.settingsPath);
        const prefix = `${path.basename(ide.settingsPath)}.mhh-bak.`;
        const baks = fs
          .readdirSync(dir)
          .filter((f) => f.startsWith(prefix))
          .sort()
          .reverse();
        for (const oldBak of baks.slice(3)) {
          fs.rmSync(path.join(dir, oldBak), { force: true });
        }
      } catch {}
      try {
        original = fs.readFileSync(ide.settingsPath, "utf8");
        cur = parseJsonc(original);
      } catch {
        log("Warn", "Could not parse existing settings.json; skipped automatic settings merge.");
        cur = null;
      }
    }

    if (cur) {
      cur["claudeCode.preferredLocation"] = "sidebar";
      cur["workbench.startupEditor"] = "none";
      cur["harnessHub.launchMode"] = opts.mode;

      // 全局写入文档阅读模式与网页浏览器模式关联：.md 进阅读器、.html 进浏览器模式、代码走默认编辑器
      // Configure global reader/browser editor associations: .md -> Reader, .html -> Browser Mode, code -> Default Editor
      const prevAssoc =
        cur["workbench.editorAssociations"] && typeof cur["workbench.editorAssociations"] === "object"
          ? cur["workbench.editorAssociations"]
          : {};
      const desiredAssoc = { ...GLOBAL_READER_ASSOCIATIONS };
      if (!eco.hasPdfPreview) {
        delete desiredAssoc["*.pdf"];
      }
      cur["workbench.editorAssociations"] = {
        ...prevAssoc,
        ...desiredAssoc,
      };
      for (const [k, v] of Object.entries(GLOBAL_MARKDOWN_READER_SETTINGS)) {
        if (cur[k] === undefined) cur[k] = v;
      }

      if (opts.withGlass) {
        const glassCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "themes", "settings.glass.json"), "utf8"));
        const curColors =
          cur["workbench.colorCustomizations"] && typeof cur["workbench.colorCustomizations"] === "object"
            ? cur["workbench.colorCustomizations"]
            : {};
        const nextColors = { ...curColors };
        for (const [k, v] of Object.entries(glassCfg["workbench.colorCustomizations"] || {})) {
          nextColors[k] =
            v && typeof v === "object" && nextColors[k] && typeof nextColors[k] === "object"
              ? { ...nextColors[k], ...v }
              : v;
        }
        for (const [k, v] of Object.entries(glassCfg)) {
          if (k !== "workbench.colorCustomizations") cur[k] = v;
        }
        // 开启随系统日出日落自动切换（白天 Liquid Glass Light / 夜晚 Liquid Glass Dark），并按当前系统实际明暗对齐 `workbench.colorTheme`，防止 VS Code 反向把夜间偏好覆写成浅色
        // Enable OS sunrise/sunset auto-switching and align `workbench.colorTheme` with the live OS appearance so VS Code never clobbers `preferredDarkColorTheme`
        delete cur["window.systemColorTheme"];
        cur["window.autoDetectColorScheme"] = true;
        cur["workbench.preferredLightColorTheme"] = "Liquid Glass Light";
        cur["workbench.preferredDarkColorTheme"] = "Liquid Glass Dark";

        let osIsDark = !/light/i.test(String(cur["workbench.colorTheme"] || ""));
        if (process.platform === "darwin") {
          try {
            const out = execFileSync("/usr/bin/defaults", ["read", "-g", "AppleInterfaceStyle"], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
            });
            osIsDark = /dark/i.test(out);
          } catch {
            osIsDark = false;
          }
        } else if (process.platform === "win32") {
          try {
            const out = execFileSync(
              "reg.exe",
              [
                "query",
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize",
                "/v",
                "AppsUseLightTheme",
              ],
              { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
            );
            if (/AppsUseLightTheme\s+REG_DWORD\s+0x1\b/i.test(out)) {
              osIsDark = false;
            } else if (/AppsUseLightTheme\s+REG_DWORD\s+0x0\b/i.test(out)) {
              osIsDark = true;
            }
          } catch {}
        }
        cur["workbench.colorTheme"] = osIsDark ? "Liquid Glass Dark" : "Liquid Glass Light";

        // 同步刷新可能残留在 settings.json 内的旧语法高亮覆写块，让新版主题的柔和语法色生效
        // Refresh legacy tokenColorCustomizations blocks if present so updated Liquid Glass syntax tokens take effect cleanly
        if (cur["editor.tokenColorCustomizations"] && typeof cur["editor.tokenColorCustomizations"] === "object") {
          const lightTokens = JSON.parse(fs.readFileSync(path.join(ROOT, "themes", "liquid-glass-light.json"), "utf8")).tokenColors;
          const darkTokens = JSON.parse(fs.readFileSync(path.join(ROOT, "themes", "liquid-glass-dark.json"), "utf8")).tokenColors;
          const lightScope = "[Liquid Glass Light][Light+][Default Light+][Default Light Modern]";
          const darkScope = "[Liquid Glass Dark][Dark+][Default Dark+][Default Dark Modern]";
          if (cur["editor.tokenColorCustomizations"][lightScope] && Array.isArray(lightTokens)) {
            cur["editor.tokenColorCustomizations"][lightScope] = { textMateRules: lightTokens };
          }
          if (cur["editor.tokenColorCustomizations"][darkScope] && Array.isArray(darkTokens)) {
            cur["editor.tokenColorCustomizations"][darkScope] = { textMateRules: darkTokens };
          }
        }

        if (process.platform === "win32" && cur["vscode_vibrancy.type"] === "under-window") {
          cur["vscode_vibrancy.type"] = "acrylic";
        }
        cur["workbench.colorCustomizations"] = nextColors;

        cur["vscode_vibrancy.imports"] = syncGlassImports(
          cur["vscode_vibrancy.imports"], glassDest, path.join(ROOT, "themes", "glass.css")
        );
      }

      const cssTargets = opts.withGlass ? cur["vscode_vibrancy.imports"] : [];

      // 若 VS Code `out/main.js` 已注入 Vibrancy 运行时且可写，通过同目录临时文件原子替换同步最新 `glass.css`（杜绝磁盘满原地截断损坏启动文件）
      let newlyPatchedTurnRailCss = false;
      if (
        opts.withGlass &&
        perm.appBundleWritable &&
        perm.mainJsPath &&
        fs.existsSync(perm.mainJsPath) &&
        cssTargets.length > 0
      ) {
        try {
          const mainRaw = fs.readFileSync(perm.mainJsPath, "utf8");
          const hadMarkerBefore = mainRaw.includes(VIBRANCY_TURN_RAIL_MARKER);
          const hadExplorerMarkerBefore = mainRaw.includes(VIBRANCY_EXPLORER_SCRATCH_MARKER);
          const marker = "global.vscode_vibrancy_plugin = ";
          const endMarker = "; try{ import(";
          const mStart = mainRaw.indexOf(marker);
          const mEnd = mStart >= 0 ? mainRaw.indexOf(endMarker, mStart + marker.length) : -1;
          if (mStart >= 0 && mEnd > mStart) {
            const pluginObj = JSON.parse(mainRaw.slice(mStart + marker.length, mEnd));
            const combinedCss = buildGlassBundle(cssTargets, warnMissingCss);
            if (combinedCss && pluginObj?.imports) {
              if (pluginObj.imports.css !== combinedCss) {
                pluginObj.imports.css = combinedCss;
                const updatedMain =
                  mainRaw.slice(0, mStart + marker.length) +
                  JSON.stringify(pluginObj) +
                  mainRaw.slice(mEnd);
                atomicWriteTextSync(perm.mainJsPath, updatedMain);
                newlyPatchedTurnRailCss = true;
                log("OK", `Refreshed Vibrancy CSS bundle in ${path.basename(perm.mainJsPath)}`);
              }
              if (combinedCss.includes(VIBRANCY_TURN_RAIL_MARKER)) {
                const stampRes = recordVibrancyTurnRailStamp({
                  hadMarkerBefore,
                  baseHome: HOME,
                });
                newlyPatchedTurnRailCss ||= Boolean(stampRes.newlyPatched);
              }
              if (combinedCss.includes(VIBRANCY_EXPLORER_SCRATCH_MARKER)) {
                const expStampRes = recordVibrancyMarkerStamp({
                  marker: VIBRANCY_EXPLORER_SCRATCH_MARKER,
                  hadMarkerBefore: hadExplorerMarkerBefore,
                  baseHome: HOME,
                });
                if (expStampRes.newlyPatched) {
                  newlyPatchedTurnRailCss = true;
                }
              }
            } else {
              throw new Error("Missing Vibrancy imports in embedded configuration");
            }
          } else if (mainRaw.includes("VSCODE-VIBRANCY-START")) {
            throw new Error("Unrecognized Vibrancy configuration format");
          } else {
            log("Notice", "Enable Vibrancy and restart the IDE to load the configured CSS.");
          }
        } catch (err) {
          throw new Error(`Could not sync Vibrancy CSS in ${perm.mainJsPath}: ${err.message}`);
        }
      }

      saveIdeSettings(ide.settingsPath, cur, original);
      log("OK", `Updated ${ide.name} settings (launchMode="${opts.mode}")`);
      if (newlyPatchedTurnRailCss) {
        log("Notice", `Updated Hub CSS was written to Electron main.js — click VS Code's [Restart] button (or Cmd+Q & reopen once) to activate.`);
      }
    }

    // 所有扩展安装、思维链、MCP 与 settings.json 全部落盘后，向正在运行的 IDE 发送重载信号以自动弹出「Reload Window」提示框
    // Emit cross-process reload signal after all VSIX, MCP, and settings writes finish so running IDE windows auto-pop a Reload prompt
    const summaryParts = [`Installed ${pkg.name}@${pkg.version}`];
    if (opts.withGlass) summaryParts.push("configured crystal frosted-glass theme");
    if (opts.syncMcp) summaryParts.push("synced MCP servers & global rules");
    writeReloadSignal({
      reason: `${summaryParts.join(", ")} in ${ide.name}.`,
      source: "deploy.js",
      baseHome: HOME,
    });
  }

  console.log("");
  log("Ready", `Deployment complete! Reload ${ide.name} — "Agent Sessions" is mounted directly inside Explorer (Cmd+Shift+E / Ctrl+Shift+E).`);
  if (opts.withGlass) {
    log("Tip", "If VS Code shows a one-time 'installation appears to be corrupt' toast after enabling frosted glass, click its gear icon -> 'Don't Show Again'.");
  }
  log("Shortcuts", "Sidebar: Shift+Cmd+E  |  Turn Jump: Opt+Cmd+T  |  Omni-Search: Opt+Cmd+P  |  Switch Model: Shift+Cmd+H  |  Annotate Code: Opt+Cmd+K");
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[Err]", err?.message || err);
    process.exit(1);
  });
}

module.exports = {
  runIdeCli,
  saveIdeSettings,
  parseCliArgs,
  warnMissingCss,
  parseJsonc,
  inspectPermissionsAndPrerequisites,
};
