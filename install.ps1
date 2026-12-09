<#
.SYNOPSIS
  Multi-Harness Hub Windows 一键部署入口（若提示脚本策略受限，可执行：powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes）
  Multi-Harness Hub Windows 1-click & CLI installer.
.EXAMPLE
  .\install.ps1 -Yes              # 一键完整部署（默认开启自动明暗毛玻璃主题） / 1-click full install (Liquid Glass on by default)
  .\install.ps1 -Cli              # 纯 CLI 终端模式部署 / CLI-first install
  .\install.ps1 -NoGlass          # 禁用毛玻璃透明效果 / Opt out of frosted glass
  .\install.ps1 -SyncMcp          # 同步三家 MCP 与 AGENTS.md / Sync MCP & global rules
  .\install.ps1 -Doctor           # 环境与权限体检 / Environment & permissions check
  .\install.ps1 -Uninstall        # 卸载 / Uninstall
#>
param(
  [ValidateSet("auto", "extension", "terminal", "desktop")]
  [string]$Mode = "auto",
  [switch]$Yes,
  [switch]$Cli,
  [switch]$WithGlass,
  [switch]$NoGlass,
  [switch]$SyncMcp,
  [switch]$Doctor,
  [switch]$DryRun,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$DeployScript = Join-Path $Root "scripts\deploy.js"

$ForwardArgs = @()
if ($Yes)       { $ForwardArgs += "--yes" }
if ($Cli)       { $ForwardArgs += "--cli" }
elseif ($Mode)  { $ForwardArgs += "--mode=$Mode" }
if ($NoGlass)   { $ForwardArgs += "--no-glass" }
elseif ($WithGlass) { $ForwardArgs += "--with-glass" }
if ($SyncMcp)   { $ForwardArgs += "--sync-mcp" }
if ($Doctor)    { $ForwardArgs += "--doctor" }
if ($DryRun)    { $ForwardArgs += "--dry-run" }
if ($Uninstall) { $ForwardArgs += "--uninstall" }

# 优先使用系统 node.exe，缺失时自动借用 VS Code / Insiders / Cursor 内置 Electron Node，零前置依赖
# Prefer system node.exe; fall back to VS Code's embedded Electron Node runtime
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($NodeCmd) {
  & $NodeCmd.Source $DeployScript @ForwardArgs
  exit $LASTEXITCODE
}

$ElectronCandidates = @(
  (Join-Path $env:LOCALAPPDATA "Programs\Microsoft VS Code\Code.exe"),
  "C:\Program Files\Microsoft VS Code\Code.exe",
  (Join-Path $env:LOCALAPPDATA "Programs\Microsoft VS Code Insiders\Code - Insiders.exe"),
  "C:\Program Files\Microsoft VS Code Insiders\Code - Insiders.exe",
  (Join-Path $env:LOCALAPPDATA "Programs\cursor\Cursor.exe")
)

foreach ($Exe in $ElectronCandidates) {
  if ($Exe -and (Test-Path $Exe)) {
    $env:ELECTRON_RUN_AS_NODE = "1"
    & $Exe $DeployScript @ForwardArgs
    exit $LASTEXITCODE
  }
}

Write-Error "未检测到 Node.js 或 Visual Studio Code，请先从 https://code.visualstudio.com/ 安装。"
exit 1
