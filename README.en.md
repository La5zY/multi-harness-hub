# Multi-Harness Hub

English | [简体中文](./README.md)

A zero-dependency VS Code workbench hub that unifies **Google Antigravity**, **OpenAI Codex**, and **Anthropic Claude Code** in one left sidebar: browse projects, real-time synced conversations, and per-session code files on the left, keep the center editor strictly for reading/editing code, and switch harnesses on the right (or inside integrated CLI terminals).

## Highlights

- **Project-First Multi-Agent Hierarchy & Shared Memory Hub (`Explorer → Agent Sessions`)**: Groups sessions by **Project** (automatically coalescing Antigravity, Codex, Claude Code, and linked Git worktrees into one top-level Project with multi-vendor presence icons). Launch **any flagship model & agent** on **any Project, Session, Code File, or Markdown Doc** to **Continue Work**, **Handoff**, **Branch (isolated worktree)**, or **Analyze** — backed by a Git-clean `SHARED_MEMORY.md` hub that unifies `AGENTS.md`, `CLAUDE.md`, vendor memories, and peer session progress.
- **Active Isolated Worktree Spawner + Shared Symlinks**: Spawn an isolated Git branch + worktree in one click with automatic zero-reinstall symlinking of `node_modules`, `.venv`, `.env`, and `orca.yaml` `shared:` entries, then launch your chosen AI harness right inside it.
- **Built-In 39-Tool `harness-hub` MCP Server + Unified MCP & Global Rules Sync**: Auto-registers the zero-dependency 39-tool `harness-hub` stdio MCP server across all 3 harnesses (ephemeral cross-model `/side` consultation via `hub_ask_peer_agent`, Shared Memory, Multi-Agent Task DAG, Slides/Canvas `.html` & Rich Doc `.md` generators, and LAN Live Collaboration Rooms), while losslessly syncing portable MCP servers (`0600` permissions + `.hub-bak` rotation) and `~/.multi-harness-hub/AGENTS.md`.
- **Line-Exact Code / Diff Annotation → Active AI (`⌥⌘K` / `Ctrl+Alt+K`)**: Select lines in any code editor or Before/After Git Diff editor, write a focused instruction, and send the exact file path, `L<start>-L<end>` range, snippet, and uncommitted diff context straight into the active right Side Chat.
- **Local Token Telemetry & Orphaned Record Cleanup**: 100% local SQLite/JSONL token usage badges & Today / 7d / Total summary (zero external quota probing), plus interactive cleanup for stale projects/sessions whose local folders were deleted.
- **Visual Multi-Agent Mission Control (`Nexus × Briefing`, `⌥⌘H` / `Ctrl+Alt+H`)**: Bidirectional focus sync between Right `Side Chat`, Left `Projects` & `Sessions`, and Center `Nexus`:
  - **Apple Liquid Glass Visual Flight Deck (`Nexus`)**: Clean 38px topbar (`+ Task` & zero-persistence `/side`), auto-expanding `Parallel Agents ──▶ Hot Files` band during concurrent runs, primary `Active` stage cards with SVG progress micro-rings & context gauges, project-scoped `Continue` resume cards (`.html` Browser Mode / `.md` Reader Mode / core code), and split `Changes` Git delta radar + `Projects` dock & 7-day compute spectrum.
  - **Global AI Intelligence Briefing (`Briefing`)**: Curated Economist × Substack editorial stream aggregating frontier labs (Anthropic, OpenAI, DeepMind), industry analysis (SemiAnalysis, MIT Tech Review), daily papers (Hugging Face Papers, Lil'Log), and independent Substacks — with cover imagery, custom RSS feeds (`harnessHub.customFeeds`), and 1-click **Deep Read** into each harness's persistent **`AI 情报精读`** thread.
- **Per-Session Code Files + Git / GitLens Synergy**: Extracts exact files created, edited, or inspected by each conversation right under that row with live Git status badges (`M`/`A`/`U`/`D`/`R`), one-click cross-workspace center-pane Diff preview, right-click **Cross-Model AI Code Review** (dedicated persistent **`AI 代码审查`** thread per harness), parallel `--worktree` branch pills & switchers, and progressive GitLens file-history/worktree enhancements.
- **Live Two-Way Editing**: Inline rename (double-click / `✏️` / `F2`), pin, archive, and delete sessions or projects via each vendor's native protocol (Antigravity `ConversationService`, Codex `app-server` JSON-RPC, Claude Code `custom-title` JSONL). Changes sync in real time across VS Code extensions, vendor CLIs, and Desktop apps.
- **Works for Extension, CLI-Only, Desktop, and Hybrid Users**: `harnessHub.launchMode` defaults to `auto` (prefers VS Code Side Chat, automatically falls back to integrated `agy` / `codex` / `claude` CLI terminal or Desktop app). Right-click any session to resume directly in the integrated terminal CLI at any time.
- **First-Class `Liquid Glass Light` & `Liquid Glass Dark` Themes**: Select **`Liquid Glass Light`** or **`Liquid Glass Dark`** directly in VS Code `Preferences: Color Theme` (`⌘K ⌘T`), paired with [themes/glass.css](./themes/glass.css) and [themes/settings.glass.json](./themes/settings.glass.json) for Apple frosted-pearl / smoked-obsidian translucency and zero-bleed solid menus.

## One-Click & CLI Deployment (Zero Node.js Prerequisite)

- **macOS (Double-Click)**: Unzip and double-click **`Install-Workbench.command`**.
- **macOS / Linux CLI**:
  ```bash
  ./install.sh                    # Interactive setup
  ./install.sh --yes              # 1-click silent hybrid install
  ./install.sh --cli              # 1-command CLI-first workflow (terminal mode)
  ./install.sh --yes --with-glass # Include auto light/dark airy crystal glass theme
  ./install.sh --yes --sync-mcp   # Sync MCP servers & shared AGENTS.md on install
  ./install.sh --doctor           # Read-only environment check
  ```
- **Cross-Platform npm / Node CLI**:
  ```bash
  npm run deploy        # Silent 1-click install
  npm run deploy:cli    # CLI-first install
  npm run doctor        # Environment check
  ```
- **Windows (PowerShell)**:
  ```powershell
  .\install.ps1 -Yes
  .\install.ps1 -Cli
  ```
- **Prebuilt VSIX**:
  ```bash
  code --install-extension dist/multi-harness-hub-2.0.0.vsix --force
  ```

## Architecture

- `src/core/`: Path/time/telemetry helpers (`types.js`), `StatCache` + `IncrementalJsonlIndex` + bounded coalescer (`cache.js`), native Git Diff & isolated worktree engine (`git.js`), cross-harness live session & subagent trace monitor (`sessionMonitor.js`), lossless 3-way MCP & global rules sync (`mcpSync.js`), WAL-safe read-only SQLite wrapper (`sqlite.js`), and cross-platform CLI/JSON-RPC runner (`process.js`).
- `src/providers/`: `BaseProvider` (Adapter + Strategy) implemented by `AntigravityProvider`, `CodexProvider`, and `ClaudeProvider`, aggregated by `ProviderRegistry` (Facade + Composite). Adding a 4th harness only requires adding one provider file and registering it in `registry.js`.
- `src/services/` & `media/`: `WorkspaceBridge` (editor + virtual Git Diff + CLI terminal + setup wizard), `SessionsViewProvider` (Mediator), `WelcomePanelController` (`Nexus × Briefing`), `SideChatTelemetryHud` + Omni-Search (`hudAndSearch.js`), and static CSP-hardened Webview assets (`media/webview.*`, `media/welcome.*`).

## Test & Build

```bash
npm test
npm run build
```

## License

[MIT](./LICENSE)
