<#
.SYNOPSIS
  Multi-Harness Hub Windows 1-Click & CLI Installer.
  (If PowerShell execution policy blocks scripts, run: powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes)
.EXAMPLE
  .\install.ps1 -Yes              # 1-click full install (Liquid Glass enabled by default)
  .\install.ps1 -Cli              # CLI-first install (integrated terminal mode)
  .\install.ps1 -NoGlass          # Opt out of frosted glass translucency
  .\install.ps1 -SyncMcp          # Sync MCP servers & global AGENTS.md across harnesses
  .\install.ps1 -Doctor           # Environment & permissions preflight check
  .\install.ps1 -Uninstall        # Cleanly uninstall extension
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

# Prefer system node.exe; fall back to VS Code / Insiders / Cursor embedded Electron Node runtime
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

Write-Error "Neither Node.js nor Visual Studio Code was detected. Please install VS Code from https://code.visualstudio.com/ first."
exit 1
