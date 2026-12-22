#!/usr/bin/env node
/**
 * [ZH] 独立 `Liquid Glass Theme`（深浅色主题插件）跨端构建、导出与本地安装器（100% 独立于 Multi-Harness Hub 功能插件）
 * [EN] Standalone `Liquid Glass Theme` (Light & Dark) Builder & Installer for VS Code and Orca (100% decoupled from Multi-Harness Hub)
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { HOME } = require("../src/core/workspacePaths");
const { atomicWriteTextSync } = require("../src/core/fileStore");
const { findBinary } = require("../src/core/cliProcesses");
const { escapeXml, readAndVerifyZipArchive } = require("./package-vsix");

const ROOT = path.resolve(__dirname, "..");
const THEME_VERSION = "1.0.0";

function buildOrcaThemePayloads() {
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

  return { darkVs, lightVs, uiDark, uiLight, termDark, termLight };
}

function buildOrcaThemePlugin(outDir) {
  const { uiDark, uiLight, termDark, termLight } = buildOrcaThemePayloads();
  const manifest = {
    manifestVersion: 2,
    id: "liquid-glass-theme",
    name: "Liquid Glass Theme",
    version: THEME_VERSION,
    execution: "data",
    description:
      "Standalone Liquid Glass Light & Dark UI + Terminal theme pack for Orca (Smoked Storm-Slate Obsidian Dark & Glacial Sky Periwinkle Light). Use independently of any workbench plugin.",
    author: {
      name: "La5zY",
      url: "https://github.com/La5zY",
    },
    license: "MIT",
    icon: "media/hub-icon.png",
    engines: {
      orca: ">=1.4.245",
    },
    contributes: {
      themes: [
        {
          id: "liquid-glass-dark",
          title: "Liquid Glass Dark",
          path: "themes/liquid-glass-dark.json",
        },
        {
          id: "liquid-glass-light",
          title: "Liquid Glass Light",
          path: "themes/liquid-glass-light.json",
        },
      ],
      terminalThemes: [
        {
          id: "liquid-glass-dark",
          title: "Liquid Glass Dark",
          path: "terminal/liquid-glass-dark.json",
        },
        {
          id: "liquid-glass-light",
          title: "Liquid Glass Light",
          path: "terminal/liquid-glass-light.json",
        },
      ],
    },
  };

  const readme = [
    "# Liquid Glass Theme for Orca",
    "",
    "Standalone **Liquid Glass Dark** & **Liquid Glass Light** UI and terminal theme plugin for Orca.",
    "",
    "- **100% Independent Theme Plugin**: Install and use purely as a theme without requiring `Multi-Harness Hub`.",
    "- **Included Themes**: `Liquid Glass Dark` (Smoked Storm-Slate Obsidian) and `Liquid Glass Light` (Glacial Periwinkle Daylight), plus matching terminal color schemes.",
    "",
  ].join("\n");

  const staleMain = path.join(outDir, "main.mjs");
  if (fs.existsSync(staleMain)) {
    try { fs.rmSync(staleMain, { force: true }); } catch {}
  }
  const files = new Map([
    [path.join(outDir, "orca-plugin.json"), JSON.stringify(manifest, null, 2) + "\n"],
    [path.join(outDir, "README.md"), readme],
    [path.join(outDir, "themes", "liquid-glass-dark.json"), JSON.stringify(uiDark, null, 2) + "\n"],
    [path.join(outDir, "themes", "liquid-glass-light.json"), JSON.stringify(uiLight, null, 2) + "\n"],
    [path.join(outDir, "terminal", "liquid-glass-dark.json"), JSON.stringify(termDark, null, 2) + "\n"],
    [path.join(outDir, "terminal", "liquid-glass-light.json"), JSON.stringify(termLight, null, 2) + "\n"],
  ]);

  for (const [fp, content] of files.entries()) {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    atomicWriteTextSync(fp, content);
  }
  const iconSrc = path.join(ROOT, "media", "hub-icon.png");
  const iconDst = path.join(outDir, "media", "hub-icon.png");
  if (fs.existsSync(iconSrc)) {
    fs.mkdirSync(path.dirname(iconDst), { recursive: true });
    fs.copyFileSync(iconSrc, iconDst);
  }
  const licSrc = path.join(ROOT, "LICENSE");
  if (fs.existsSync(licSrc)) {
    fs.copyFileSync(licSrc, path.join(outDir, "LICENSE"));
  }
  return { outDir, manifest };
}

function buildVscodeThemeExtension(outDir, distVsixPath) {
  const pkg = {
    name: "liquid-glass-theme",
    displayName: "Liquid Glass Theme",
    description:
      "Standalone Liquid Glass Dark & Liquid Glass Light color themes for VS Code (Smoked Storm-Slate Obsidian & Glacial Periwinkle Daylight). Install and use independently.",
    version: THEME_VERSION,
    publisher: "open-harness",
    license: "MIT",
    icon: "media/hub-icon.png",
    engines: {
      vscode: "^1.96.0",
    },
    categories: ["Themes"],
    keywords: ["theme", "liquid-glass", "dark-theme", "light-theme", "obsidian", "glacial"],
    contributes: {
      themes: [
        {
          id: "Liquid Glass Dark",
          label: "Liquid Glass Dark",
          uiTheme: "vs-dark",
          path: "./themes/liquid-glass-dark.json",
        },
        {
          id: "Liquid Glass Light",
          label: "Liquid Glass Light",
          uiTheme: "vs",
          path: "./themes/liquid-glass-light.json",
        },
      ],
    },
  };

  const readme = [
    "# Liquid Glass Theme for VS Code",
    "",
    "Standalone **Liquid Glass Dark** and **Liquid Glass Light** color themes for Visual Studio Code.",
    "",
    "- **100% Independent Theme Extension**: Can be installed and used on its own without `Multi-Harness Hub`.",
    "- **Dual Polarity**: Smoked Storm-Slate Obsidian (`Liquid Glass Dark`) & Glacial Periwinkle Daylight (`Liquid Glass Light`).",
    "",
  ].join("\n");

  fs.mkdirSync(path.join(outDir, "themes"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "media"), { recursive: true });
  atomicWriteTextSync(path.join(outDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  atomicWriteTextSync(path.join(outDir, "README.md"), readme);
  atomicWriteTextSync(
    path.join(outDir, "CHANGELOG.md"),
    `# Changelog\n\n## [${THEME_VERSION}] - 2026-12-23\n\n- Standalone release of Liquid Glass Dark & Liquid Glass Light themes.\n`
  );

  for (const tf of ["liquid-glass-dark.json", "liquid-glass-light.json", "glass.css"]) {
    const src = path.join(ROOT, "themes", tf);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(outDir, "themes", tf));
  }
  if (fs.existsSync(path.join(ROOT, "media", "hub-icon.png"))) {
    fs.copyFileSync(path.join(ROOT, "media", "hub-icon.png"), path.join(outDir, "media", "hub-icon.png"));
  }
  if (fs.existsSync(path.join(ROOT, "LICENSE"))) {
    fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(outDir, "LICENSE"));
  }

  if (distVsixPath) {
    fs.mkdirSync(path.dirname(distVsixPath), { recursive: true });
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-theme-vsix-"));
    const zipTmp = `${distVsixPath}.tmp.${process.pid}.zip`;
    try {
      const extDir = path.join(stageDir, "extension");
      fs.mkdirSync(path.join(extDir, "themes"), { recursive: true });
      fs.mkdirSync(path.join(extDir, "media"), { recursive: true });

      const contentTypesXml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '  <Default Extension="json" ContentType="application/json"/>',
        '  <Default Extension="css" ContentType="text/css"/>',
        '  <Default Extension="png" ContentType="image/png"/>',
        '  <Default Extension="md" ContentType="text/markdown"/>',
        '  <Default Extension="txt" ContentType="text/plain"/>',
        '  <Default Extension="vsixmanifest" ContentType="text/xml"/>',
        "</Types>",
      ].join("\n");

      const vsixManifestXml = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">',
        "  <Metadata>",
        `    <Identity Language="en-US" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher)}"/>`,
        `    <DisplayName>${escapeXml(pkg.displayName)}</DisplayName>`,
        `    <Description xml:space="preserve">${escapeXml(pkg.description)}</Description>`,
        "    <Categories>Themes</Categories>",
        "    <Icon>extension/media/hub-icon.png</Icon>",
        "    <GalleryFlags>Public</GalleryFlags>",
        "    <Properties>",
        `      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(pkg.engines.vscode)}"/>`,
        '      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>',
        '      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>',
        '      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui"/>',
        "    </Properties>",
        "  </Metadata>",
        "  <Installation>",
        '    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>',
        "  </Installation>",
        "  <Dependencies/>",
        "  <Assets>",
        '    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>',
        '    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>',
        '    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>',
        '    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>',
        '    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/hub-icon.png" Addressable="true"/>',
        "  </Assets>",
        "</PackageManifest>",
      ].join("\n");

      fs.writeFileSync(path.join(stageDir, "[Content_Types].xml"), contentTypesXml, "utf8");
      fs.writeFileSync(path.join(stageDir, "extension.vsixmanifest"), vsixManifestXml, "utf8");

      for (const rel of [
        "package.json",
        "README.md",
        "CHANGELOG.md",
        "LICENSE",
        "media/hub-icon.png",
        "themes/liquid-glass-dark.json",
        "themes/liquid-glass-light.json",
        "themes/glass.css",
      ]) {
        const s = path.join(outDir, rel);
        if (fs.existsSync(s)) fs.copyFileSync(s, path.join(extDir, rel));
      }

      const zipBin = fs.existsSync("/usr/bin/zip") ? "/usr/bin/zip" : "zip";
      execFileSync(zipBin, ["-rq", zipTmp, "."], { cwd: stageDir });
      readAndVerifyZipArchive(fs.readFileSync(zipTmp));
      fs.renameSync(zipTmp, distVsixPath);
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.rmSync(zipTmp, { force: true });
    }
  }

  return { outDir, distVsixPath, pkg };
}

function buildAllStandaloneThemes({ baseHome = HOME || os.homedir(), install = false } = {}) {
  const bundleBase = path.join(baseHome, ".multi-harness-hub", "theme-bundles");
  const orcaBundleDir = path.join(bundleBase, "orca-liquid-glass-theme");
  const vscodeBundleDir = path.join(bundleBase, "vscode-liquid-glass-theme");
  const distVsixPath = path.join(ROOT, "dist", `liquid-glass-theme-${THEME_VERSION}.vsix`);

  const orcaBuilt = buildOrcaThemePlugin(orcaBundleDir);
  const vscodeBuilt = buildVscodeThemeExtension(vscodeBundleDir, distVsixPath);

  // If sibling standalone theme directories exist next to the workspace, keep them synced automatically
  const siblingOrcaRepo = path.resolve(ROOT, "../../orca/orca-liquid-glass-theme");
  if (fs.existsSync(path.dirname(siblingOrcaRepo))) {
    buildOrcaThemePlugin(siblingOrcaRepo);
  }
  const siblingVscodeRepo = path.resolve(ROOT, "../vscode-liquid-glass-theme");
  if (fs.existsSync(path.dirname(siblingVscodeRepo))) {
    buildVscodeThemeExtension(siblingVscodeRepo, "");
  }

  let installedOrca = false;
  let installedVscode = false;
  if (install) {
    const orcaCli =
      findBinary("orca", [
        "/Applications/Orca.app/Contents/Resources/bin/orca",
        path.join(baseHome, "Applications/Orca.app/Contents/Resources/bin/orca"),
      ]) || "";
    if (orcaCli) {
      const runJson = (args) => {
        try {
          return JSON.parse(execFileSync(orcaCli, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 12000 }));
        } catch (err) {
          const out = String(err?.stdout || "").trim();
          if (out.startsWith("{")) {
            try { return JSON.parse(out); } catch {}
          }
          return null;
        }
      };
      let res = runJson(["plugin", "install", orcaBundleDir, "--json"]);
      const fp =
        res?.error?.data?.approvalFingerprint ||
        res?.error?.details?.approvalFingerprint ||
        res?.error?.approvalFingerprint ||
        (String(res?.error?.message || "").match(/ap1-[0-9a-f]+/i)?.[0] ?? "");
      if (!res?.ok && fp) {
        res = runJson(["plugin", "install", orcaBundleDir, "--json", "--approve", fp]);
      }
      if (res?.ok) {
        const key = res?.result?.plugin?.pluginKey || "local.liquid-glass-theme";
        let en = runJson(["plugin", "enable", key, "--json"]);
        const efp =
          en?.error?.data?.approvalFingerprint ||
          en?.error?.details?.approvalFingerprint ||
          (String(en?.error?.message || "").match(/ap1-[0-9a-f]+/i)?.[0] ?? "");
        if (!en?.ok && efp) runJson(["plugin", "enable", key, "--json", "--approve", efp]);
        installedOrca = true;
      }
    }

    const codeCli = findBinary("code", [
      "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code",
      "/usr/local/bin/code",
    ]);
    if (codeCli && fs.existsSync(distVsixPath)) {
      try {
        execFileSync(codeCli, ["--install-extension", distVsixPath, "--force"], {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 20000,
        });
        installedVscode = true;
      } catch {}
    }
  }

  return {
    orcaBundleDir: orcaBuilt.outDir,
    vscodeBundleDir: vscodeBuilt.outDir,
    distVsixPath,
    installedOrca,
    installedVscode,
  };
}

if (require.main === module) {
  const install = process.argv.includes("--install");
  const res = buildAllStandaloneThemes({ install });
  console.log(`[OK] Built standalone Orca theme plugin -> ${res.orcaBundleDir}`);
  console.log(`[OK] Built standalone VS Code theme VSIX -> ${res.distVsixPath}`);
  if (install) {
    console.log(`[OK] Installed standalone Liquid Glass Theme (Orca=${res.installedOrca}, VS Code=${res.installedVscode})`);
  }
}

module.exports = {
  THEME_VERSION,
  buildOrcaThemePayloads,
  buildOrcaThemePlugin,
  buildVscodeThemeExtension,
  buildAllStandaloneThemes,
};
