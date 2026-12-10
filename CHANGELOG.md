# Changelog

All notable changes to **Multi-Harness Hub** are documented in this file.

## [2.0.1] - 2026-12-10

### Added
- **Direct 1-Click Standalone Conversations & Neutral `Conversations` Workspace**: Added a dedicated `+` button on the **`CONVERSATIONS`** section header, 1-click standalone chat creation from the top `+` action inside any model workspace (`Antigravity`, `Codex`, or `Claude Code`), a 1-click **Move to Standalone Conversations** session menu action, and automatic mounting of a neutral `~/.multi-harness-hub/Conversations` workspace when VS Code launches with **No Folder Opened** (`harnessHub.autoMountStandaloneWorkspace`).
- **1-Click Side Chat Attachment Picker (`⌥⌘A` / `Ctrl+Alt+A`)**: Added `Harness Hub: Attach Files or Folders to Active Side Chat…` across the Command Palette, Explorer context menu, and `Agent Sessions -> Tools` menu to attach multiple files (`.pptx`, `.pdf`, images, code) and folders directly into the active Side Chat.

### Fixed
- **Strict `PROJECTS` vs `CONVERSATIONS` Isolation**: Prevented ordinary projectless conversations across Antigravity, Codex, and Claude Code from forcing a Project selection on launch or being arbitrarily merged into existing Projects via open workspace folders, broad home directories, or synthesized `ws:*` buckets.
- **Codex & Side Chat Universal Drag-and-Drop Attachments**: Fixed Electron sandboxed Webview drops silently ignoring non-image attachments (such as `.pptx`, `.pdf`, `.docx`, `.md`, source files, and folders from Finder, desktop apps, or `Agent Sessions`) by turning the Side Chat boundary rail into a zero-interference drag-and-drop attachment relay powered by `chatgpt.addFileToThread` and `claude-vscode.addToChat`.

### Changed
- **100% English Documentation, Installer Prompts & UI Descriptions**: Standardized all READMEs, release documentation (`.github/RELEASING.md`), installer scripts (`Install-Workbench.command`, `install.sh`, `install.ps1`), file-tree purpose summaries, Git Diff headings, and persistent review/deep-read session titles (`AI Briefing Deep Read`, `AI Code Review`) to English while maintaining backward compatibility with existing local threads.

## [2.0.0] - 2026-12-10

### Added
- **Unified Native `Explorer -> Agent Sessions` Workbench**: Seamlessly integrates alongside VS Code's native `Folders`, `Open Editors`, `Outline`, and `Timeline` panels with globally accessible cross-workspace **Projects** (preserving all cross-model conversations, tasks, and files inside every Project) and workspace-filtered standalone **Conversations** across **Google Antigravity**, **OpenAI Codex**, and **Anthropic Claude Code**.
- **Real-Time Bidirectional Side Chat Sync**: Instant focus highlight, rename, pin, archive, and permanent deletion sync across Left `Agent Sessions`, Center `Nexus` Flight Deck, and Right `Codex` / `Claude Code` / `Antigravity` Side Chats (with automatic companion SQLite catalog reconciliation and zero-flicker Webview state persistence).
- **Auto-Floating Side Chat Left-Boundary Conversation Turn Rail (`• | • | ... ⦿` & `⌥⌘T`)**: Strictly hidden on Start/New-Chat screens and auto-reveals smoothly when hovering the left boundary of active Antigravity, Codex, and Claude Code Side Chat conversations with Apple macOS Dock cosine-wave magnification, frameless single-line prompt summaries, vertical pointer scrubbing, and 1-click in-place turn jumping across all 3 harnesses.
- **Built-In 39-Tool `harness-hub` MCP Server**: Zero-dependency stdio MCP server exposing cross-model `/side` ephemeral peer reviews (`hub_ask_peer_agent`), Git-clean project `SHARED_MEMORY.md`, Multi-Agent Task DAGs, Slide Decks & Architecture Canvases (`.html` Browser Mode), Structured Specs (`.md` Reader Mode), and LAN Live Rooms.
- **Visual `Nexus × Briefing` Center Deck**: Live multi-agent telemetry micro-rings, strict project-scoped `Active` stage & `Continue` resume cards, `Changes` Git delta radar, `Projects` dock with 7-day compute spectrum, and Economist × Substack Global AI Intelligence Briefing with 1-click **Deep Read**.
- **First-Class `Liquid Glass Light` & `Liquid Glass Dark` Themes + 1-Click Deployment Parity**: Native VS Code Color Themes with automatic OS Sunrise/Sunset switching, upfront OS permission preflight (`App Management` & `Accessibility` on macOS, Gatekeeper quarantine cleanup, PowerShell guidance on Windows), clean `--uninstall` teardown, and out-of-the-box Marketplace onboarding (`Harness Hub: Enable Liquid Glass`).
