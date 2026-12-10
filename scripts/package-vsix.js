/**
 * 零外部依赖 VSIX 打包脚本（无需安装 vsce / npm 包）
 * Zero-dependency cross-platform VSIX packager (outputs to dist/<name>-<version>.vsix).
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

// 打包前置强制防回归门禁：任何历史回归测试未通过时直接中止打包，从根源阻断旧 Bug 随新包溜入本机或市场
execFileSync(process.execPath, [path.join(ROOT, "test", "hub.test.js")], {
  cwd: ROOT,
  stdio: "inherit",
});

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const distDir = path.join(ROOT, "dist");
fs.mkdirSync(distDir, { recursive: true });
const outFile = path.join(distDir, `${pkg.name}-${pkg.version}.vsix`);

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

const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json"/>
  <Default Extension="js" ContentType="application/javascript"/>
  <Default Extension="css" ContentType="text/css"/>
  <Default Extension="svg" ContentType="image/svg+xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="md" ContentType="text/markdown"/>
  <Default Extension="txt" ContentType="text/plain"/>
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
try {
  const extDir = path.join(stageDir, "extension");
  fs.mkdirSync(extDir, { recursive: true });

  fs.writeFileSync(path.join(stageDir, "[Content_Types].xml"), contentTypesXml, "utf8");
  fs.writeFileSync(path.join(stageDir, "extension.vsixmanifest"), vsixManifestXml, "utf8");

  for (const topFile of ["package.json", "README.md", "README.en.md", "CHANGELOG.md", "LICENSE"]) {
    const src = path.join(ROOT, topFile);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(extDir, topFile));
  }

  copyTree(path.join(ROOT, "src"), path.join(extDir, "src"), (n) => n.endsWith(".js"));
  copyTree(path.join(ROOT, "media"), path.join(extDir, "media"));
  copyTree(path.join(ROOT, "themes"), path.join(extDir, "themes"));

  // 在打包临时目录里生成唯一构建号 build-meta.json（不改动源码目录）：
  // 就算插件版本号没变，重新打包覆盖安装后，正在运行的 VS Code 也能识别到新包并提醒重载窗口。
  const builtAt = Date.now();
  const buildId = `${pkg.version}-${builtAt.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(
    path.join(extDir, "build-meta.json"),
    JSON.stringify({ name: pkg.name, version: pkg.version, builtAt, buildId }, null, 2) + "\n",
    "utf8"
  );

  const zipTmp = `${outFile}.tmp.${process.pid}.zip`;
  if (fs.existsSync(zipTmp)) fs.unlinkSync(zipTmp);

  if (process.platform === "win32") {
    const sysTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
    if (fs.existsSync(sysTar)) {
      execFileSync(sysTar, ["-a", "-c", "-f", zipTmp, "[Content_Types].xml", "extension.vsixmanifest", "extension"], {
        cwd: stageDir,
        stdio: "inherit",
      });
    } else {
      // 转义 PowerShell 单引号字符串中的引号字符，保证 Windows 打包命令安全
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
    fs.renameSync(zipTmp, outFile);
  } else {
    const zipBin = fs.existsSync("/usr/bin/zip") ? "/usr/bin/zip" : "zip";
    execFileSync(zipBin, ["-rq", zipTmp, "."], { cwd: stageDir });
    fs.renameSync(zipTmp, outFile);
  }

  console.log("Packaged VSIX:", outFile);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
