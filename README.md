# Multi-Harness Hub

A zero-dependency VS Code AI workbench that unifies **Google Antigravity**, **OpenAI Codex**, and **Anthropic Claude Code** into one seamless workspace: manage cross-model **Projects**, direct standalone **Conversations**, and per-chat **Code Files** in the left Explorer sidebar, orchestrate concurrent agents and frontier AI research in the center **Nexus × Briefing** deck, and work inside any Side Chat or integrated CLI terminal on the right.

![Multi-Harness Hub — Unified Liquid Glass AI Workbench](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/workbench-overview.png)

## Design Philosophy

Multi-Harness Hub is crafted around three core product principles:

1. **Native Restraint Over Chrome Bloat**: Rather than bolting on another sidebar icon or noisy control panel, `Agent Sessions` mounts directly inside VS Code's native **Explorer** (`⇧⌘E`), complex cross-agent capabilities (ephemeral `/side` peer reviews, Task DAGs, Slide Decks, Architecture Canvases, LAN Rooms) operate invisibly as a **40-tool agent-native MCP bus**, and the Side Chat **Turn Rail** occupies `0px` of chrome at rest — blossoming with macOS Dock cosine-wave magnification only when your pointer approaches the left boundary.
2. **Semantic Tactile Pixel-Prism Identity**: Active conversations and multi-agent projects flow from **Right to Left (`←`)** over a **solid horizontal gradient** (deep accent on the right fading smoothly through light crystal to pure white on the left — zero diagonal stripes) topped with **rocket-plume jetting 3D shattered-prism micro-pixels** (domain-warped isotropic billows + multi-size fractured prism chips with top-left specular bevels and bottom-right 3D extrusion) that encode model ownership at a glance — **Sapphire Blue → Sky → White** for **Antigravity**, **Jade Emerald → Mint → White** for **Codex / ChatGPT**, **Ultra Amethyst → Lavender → White** for **Claude Code**, and a **live participating-only multi-color blend** whenever several model families collaborate inside one Project (Antigravity + Codex flows blue and green; add Claude Code and purple joins in real time).
3. **Lock-Proof Local Truth & Zero-Restart Dual Glass**: Reads live SQLite WAL and JSONL stores in read-only mode without fighting active extension locks, guards session transitions end-to-end against focus bounce, and shifts between **Liquid Glass Dark** (Smoked Storm-Obsidian) and **Liquid Glass Light** (Frosted Glacial-Pearl) automatically at Sunrise and Sunset in `0ms`.

![Tactile Pixel-Prism Identity & Sunrise/Sunset Dual Liquid Glass](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/design-language.png)

## Highlights

- **Global Cross-Workspace `PROJECTS` + Strict Standalone `CONVERSATIONS` (`Explorer -> Agent Sessions`)**:
  - **Cross-Vendor Project Continuity**: All **Projects** (and every cross-model conversation, task, and file inside each Project) remain globally accessible across `All`, `Antigravity`, `Codex`, and `Claude` workspace tabs so any agent can pick up shared memory or hand off tasks seamlessly.
  - **Direct 1-Click Standalone Conversations**: Start an ordinary standalone conversation directly in any model workspace via the top-bar `+` or the `CONVERSATIONS` `+` button — even when VS Code starts with **No Folder Opened** (powered by an automatic neutral `~/.multi-harness-hub/Conversations` workspace mount whose synthetic Explorer folder header is automatically hidden so `Explorer` stays spotless). Ordinary standalone chats stay strictly inside **`CONVERSATIONS`** and are never arbitrarily merged into existing Projects.
  - **1-Click Cross-Agent Collaboration**: Launch **any flagship model & agent** on **any Project, Session, Code File, or Markdown Document** to **Continue Work**, **Handoff**, **Branch (isolated Git worktree)**, or **Analyze** — backed by a Git-clean `SHARED_MEMORY.md` hub.
- **Choose a project**. Opening files, folders or multi-root workspaces leaves Projects unchanged. In a new working folder, ordinary chats start in **Conversations**. Existing project registrations from Hub and the assistants are respected. Use **Projects → +** or **Harness Hub: Show or Add as Project…** in Explorer. Selecting a file finds its most specific project or asks before adding its repository or containing folder. A verified linked Git worktree uses its main repository.
- **Names and disk folders**. Press **F2** on a project heading to edit its display name. The folder below it shows the actual name on disk. Hover to see the full path. Use the folder’s **⋯ → Rename Linked Folder on Disk…** to review both paths before renaming. Use **×** beside an offline project to forget its registration after confirmation.
- **Browse project files**. Click the folder name under a project to expand its live contents inside Agent Sessions. All conversations in the project share one tree. Hover over the folder for recorded edits and their sources. Agent commands without recorded output paths can still create files visible in the tree.
- **Open external folders**. Drag an external folder or file onto a conversation to link it. The folder name on that row opens the linked folder or the file’s parent in Finder, File Explorer or your system file manager. Select **+N** for other links. Merged conversations retain explicit links. Reading or editing external files alone adds no shortcut to a project conversation. Standalone conversations also show their output folders.
- **Save project outputs**. When creating a Hub document, deck or canvas with an explicit registered project path, Hub saves a Markdown or HTML file there. Matching names get a numbered suffix. Specify `outputPath` to choose another location. Native agents keep their working directories. The project folder shows their files as soon as they appear on disk.
- **Nested projects and session activity**. Stacked layers mark a project. A branching icon marks a subproject. Folder icons mark directories. Drag a project header onto another project or a folder in its file tree to nest the whole folder on disk. Its sessions stay with it. Use **Project actions → Show as Independent Project** to list it at the top level again. A pulsing dot indicates work in progress. Waiting for input and unread replies have static indicators.
- **Attach files to Side Chat**. Drag PDFs, presentations, documents, spreadsheets, images or folders onto the **Codex**, **Claude Code** or **Antigravity** icon at the top of **Agent Sessions**. You can also press **`⌥⌘A`** (`Ctrl+Alt+A`) for the active chat.
  - On a local Mac with Liquid Glass enabled, open Codex Side Chat first. For native image previews in a compatible Codex chat, drag a batch containing only PNG, JPEG or WebP images from Finder onto the composer. For other files and mixed batches, drag to the center of the chat and release when **Drop to attach to Codex** appears. The Hub file picker and the Hub drop area send file references. The turn rail may be switched off. Set `harnessHub.finderFileDrops` to `codex` (default), `all` for all three providers, or `off` to disable automatic detection.
  - If the chat changes or Hub cannot verify the destination, delivery stops. Open the intended chat, check which files are already in its input, and retry only the missing items.
  - Each window with a supported visible chat uses one local helper to detect file drags. It checks drag types, image eligibility and mouse button state. Only the receiving panel reads files after you drop them. The helper stops when you hide the last supported panel.
  - With Liquid Glass, moving a file across Agent Sessions or Nexus prepares a drop area in Side Chat. Release when **Drop to attach** appears. You can also enter from the left edge of Side Chat. A missed drag from Hub offers a retry if the pointer ends on the right. Choosing the action sends the reference to the named chat.
  - If the browser supplies only file contents, Hub stages up to 120 MiB per drop in `~/.multi-harness-hub/staged-attachments`. Staging another batch removes batches older than seven days. For larger batches, choose files by path with the shortcut. Codex accepts a file-reference request without confirming that a chip appeared. Check the chat input before sending.
- **Side Chat history**. Select conversations in Agent Sessions. With Liquid Glass and the Claude Code user setting `claudeCode.newLook` enabled, the right toolbar hides Session History and keeps New Session. Reload the window after changing the setting. Codex and Antigravity still control the history menus inside their chat views.
- **Merge conversations by dragging**. Drag a conversation onto the one you want to continue in, or choose **… → Merge Histories…**. Drop onto a project heading to reassign a conversation. Original chats and project memories stay in place. A link from the source project opens the group. **Memory · N** counts the conversations in the group.
  - When you drop a chat on a project or another chat, Hub can move recorded outputs into a registered local destination. In a trusted window, review the original and proposed paths, select the files to move and confirm. These can include existing files you edited. Collisions get a new name. Leave the selection empty to keep files in place. Cancel to stop the operation. Splitting a group keeps moved files at the destination.
- **Merged memory**. Select **Memory · N** on a grouped row. Search by project, conversation or text. Expand quotes, pin a decision, edit or hide entries, choose between conflicting suggestions, or add a note. **Refresh** reads recent changes. **Copy group context** copies the whole curated group across all filters, omitting hidden entries and rejected alternatives. Check it before sharing. Hub sends nothing to a model automatically. Ordinary sessions have no separate memory store.
- **Local history and undo**. Select **History** to browse the original public messages in time order. Automatic memory uses bounded local excerpts and simple rules. Large or unreadable histories may be incomplete. Use **×** beside a source to remove it or **Dissolve group…** to restore separate rows. Hub offers to save manual notes and edits in `~/.multi-harness-hub/merged-memory-archive/` before dissolving.
- **Left-Boundary Auto-Floating Side Chat Turn Rail (`• | • | ... ⦿` & `⌥⌘T` / `Ctrl+Alt+T`)**:
  - Strictly hidden on Start/New-Chat screens and invisible at rest; smoothly floats out when hovering the left boundary of active **Antigravity**, **Codex**, and **Claude Code** Side Chat conversations with **Apple macOS Dock cosine-wave magnification**, **frameless single-line prompt captions**, vertical pointer scrubbing, and 1-click in-place turn jumping across all 3 harnesses.
- **Active Isolated Worktree Spawner + Shared Symlinks**:
  - Spawn an isolated Git branch + worktree (`~/.multi-harness-hub/worktrees/<repo>/<branch>`) in one click with automatic zero-reinstall symlinking of `node_modules`, `.venv`, `.env`, and `orca.yaml` `shared:` entries, then launch your chosen AI harness right inside it.
- **Built-In 40-Tool `harness-hub` MCP Server + Lossless 3-Way MCP & Global Rules Sync**:
  - Auto-registers the zero-dependency 40-tool `harness-hub` stdio MCP server across all 3 harnesses: ephemeral zero-pollution `/side` peer reviews (`hub_ask_peer_agent`), Shared Project Memory, Multi-Agent Task DAGs, Slide Decks & Architecture Canvases (`.html` Browser Mode), Structured Specs (`.md` Reading Mode), and LAN Live Collaboration Rooms.
  - In Live Room, `hub_room_share_artifact` shares deliverables only by default. To replace a deliverable, review `hub_room_status` and pass its `roomState.room.stateRevision` as `expectedRevision`. To also replace tasks and shared memory, set `syncProjectState` to true and omit `artifactId`. Missing local files leave room data untouched. Empty local files or task lists can clear it.
  - Losslessly merges portable MCP servers across `~/.gemini/config/mcp_config.json`, `~/.codex/config.toml`, and `~/.claude.json` (`0600` permissions + `.hub-bak` rotation) and syncs `~/.multi-harness-hub/AGENTS.md` on save (`⌘S`).
- **Line-Exact Code / Diff Annotation -> Active AI (`⌥⌘K` / `Ctrl+Alt+K`)**:
  - Select lines in any code editor or Before/After Git Diff view, add an instruction, and send the exact file path, `L<start>-L<end>` range, code snippet, and uncommitted diff context directly to the active Side Chat.
- **Visual Multi-Agent Mission Control (`Nexus × Briefing`, `⌥⌘H` / `Ctrl+Alt+H`)**:
  - **Apple Liquid Glass Flight Deck (`Nexus`)**: Auto-expanding `Parallel Agents ──▶ Hot Files` band during concurrent runs, project-scoped `Active` stage cards with SVG progress micro-rings & context gauges, `Continue` resume cards (`.html` Browser Mode / `.md` Reading Mode / core code), `Changes` Git delta radar, a direct link to the current project’s memory, and 7-day token usage. Select projects in **Agent Sessions**.
  - **Global AI Intelligence Briefing (`Briefing`)**: Curated editorial stream aggregating frontier labs (Anthropic, OpenAI, Google DeepMind), industry analysis (SemiAnalysis, MIT Tech Review), daily papers (Hugging Face Papers, Lil'Log), and independent Substacks — with custom RSS feeds (`harnessHub.customFeeds`) and 1-click **Deep Read** into each harness's persistent **`AI Briefing Deep Read`** thread.
- **Linked inputs and Git review**
  - Choose **Link Files / Folders to Session…** or drop existing local files onto a conversation to keep the originals in place. Dragging within the tree onto a folder moves files. Hold Alt or Option to copy them. When a drag supplies only file contents, Hub needs a project folder to save them.
  - Linked folders update as files appear. Use **Unlink File or Folder from Session…** to remove a reference while keeping the original on disk.
  - The file tree shows purpose summaries, live Git status badges (`M`/`A`/`U`/`D`/`R`), one-click Diff preview and **Cross-Model AI Code Review** from the context menu.
- **Local Token Telemetry & Orphaned Record Cleanup**:
  - 100% local SQLite/JSONL token usage badges & Today / 7d / Total summary (zero external quota probing), plus interactive cleanup for stale projects and sessions whose local folders were removed.
- **First-Class `Liquid Glass Light` & `Liquid Glass Dark` Themes**:
  - Native VS Code Color Themes with zero-restart automatic OS Sunrise/Sunset appearance switching, paired with [themes/glass.css](./themes/glass.css) and [themes/settings.glass.json](./themes/settings.glass.json) for frosted-pearl / smoked-obsidian translucency and crisp solid popovers.

## One-Click Deployment & OS Permissions Preflight

Install **open-harness.multi-harness-hub** in desktop VS Code and install the official extensions for the providers you use. Sign in to each provider separately. The Marketplace package runs with VS Code’s built-in runtime. No source checkout or separate Node installation is required for Hub.

1. Open **Explorer → Agent Sessions**. Run **Harness Hub: Setup & Environment Check** to see installed providers, SQLite support and available Side Chat features. Update VS Code if its runtime lacks built-in SQLite. The optional `sqlite3` command only provides read access.
2. For floating turn dots and the direct Finder drop target, select **Enable Frosted Glass** or run **Harness Hub: Enable Liquid Glass**. Vibrancy updates the local VS Code installation and may need OS permission. Fully quit and reopen VS Code when prompted. With a read-only installation, use the Turn Directory and Attach Files or Folders commands instead.
3. To keep Claude history on the left, accept **Enable New Look** and reload the window. If you chose Later, open **Setup & Environment Check → Claude Side Chat history**. This user preference applies across windows. The Codex and Antigravity extensions control their own embedded history menus.
4. If Antigravity replaces Explorer, move its entire Activity Bar icon to the Secondary Side Bar so its chat and turn rail stay together. On macOS, Codex turn jumps require Accessibility permission. Linux keyboard navigation needs `xdotool` and a compatible X11 window. For direct Finder drops, use a local macOS window with an open chat.

- **Automatic OS Permissions Preflight**:
  - **macOS Gatekeeper, `App Management` & `Accessibility`**: `Install-Workbench.command` and `install.sh` automatically clear `com.apple.quarantine`, detect read-only DMG/`AppTranslocation` mounts, preflight write access to `Visual Studio Code.app/Contents/Resources/app/out/main.js` (`System Settings -> Privacy & Security -> App Management`), and check `Privacy & Security -> Accessibility` for 1-click Codex Side Chat in-place turn stepping (with deep-link guidance).
  - **Marketplace Out-of-the-Box Onboarding**: Installing from the VS Code Marketplace prompts a 1-click **Enable Frosted Glass** setup on first launch (also available anytime via `Harness Hub: Enable Liquid Glass`).
- **macOS (Double-Click in Finder)**: Unzip and double-click **`Install-Workbench.command`**.
- **macOS / Linux CLI**:
  ```bash
  ./install.sh                    # One-step setup (Liquid Glass + built-in harness-hub MCP)
  ./install.sh --yes              # Silent 1-click full install
  ./install.sh --sync-mcp         # Also unify third-party MCP servers & shared AGENTS.md
  ./install.sh --yes --no-glass   # Install without patching VS Code main.js Vibrancy runtime
  ./install.sh --cli              # CLI-first workflow (integrated terminal mode)
  ./install.sh --doctor           # Read-only environment & OS permission preflight check
  ./install.sh --uninstall        # Cleanly uninstall extension & revert patches
  ```
- **Cross-Platform npm / Node CLI**:
  ```bash
  npm run deploy                  # Silent 1-click full install
  npm run deploy:cli              # CLI-first install
  npm run doctor                  # Environment & permissions check
  ```
- **Windows (PowerShell)**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes
  .\install.ps1 -Yes -NoGlass
  .\install.ps1 -Cli
  ```
- **Prebuilt VSIX & Marketplace Packaging**:
  ```bash
  code --install-extension dist/multi-harness-hub-2.2.0.vsix --force
  npm run package:marketplace     # Validate & package official Marketplace VSIX via @vscode/vsce
  npm run publish:marketplace     # Publish to VS Code Marketplace
  ```

See the [Release and maintenance guide](https://github.com/La5zY/multi-harness-hub/blob/main/.github/RELEASING.md) for automated GitHub Actions OIDC Marketplace & Open VSX publishing details.

## Keyboard Shortcuts

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| **Omni-Search** (Chats, Files, Projects & Commands) | `⌥⌘P` | `Ctrl+Alt+P` |
| **Side Chat Conversation Turn Directory** | `⌥⌘T` | `Ctrl+Alt+T` |
| **Attach Files or Folders to Active Side Chat** | `⌥⌘A` | `Ctrl+Alt+A` |
| **Open Nexus Flight Deck & AI Briefing** | `⌥⌘H` | `Ctrl+Alt+H` |
| **Annotate Code / Diff Selection -> Active AI** | `⌥⌘K` | `Ctrl+Alt+K` |
| **Switch Flagship Model / Harness** | `⇧⌘H` | `Ctrl+Shift+H` |
| **Focus `Explorer -> Agent Sessions`** | `⇧⌘E` | `Ctrl+Shift+E` |

## Architecture

![Multi-Harness Hub System Architecture Blueprint](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/architecture-blueprint.png)

- `src/core/`: Path/time/telemetry & standalone scratch isolation (`workspacePaths.js`, `sessionFiles.js`, `sessionRecords.js`, `tokenTelemetry.js`), `StatCache` + `IncrementalJsonlIndex` + bounded coalescer (`fileChangeCache.js`), native Git Diff & isolated worktree engine (`gitWorkspace.js`), live multi-agent & subagent trace monitor (`sessionMonitor.js`), 3-harness turn outline & Codex native key-stepper (`turnOutline.js`, `codexTurnStepper.js`), lossless 3-way MCP & global rules sync (`mcpSync.js`), WAL-safe read-only SQLite wrapper (`sqlite.js`), and cross-platform CLI/JSON-RPC runner (`cliProcesses.js`).
- `src/providers/` & `src/mcp/`: `BaseProvider` implemented by `AntigravityProvider`, `CodexProvider`, and `ClaudeProvider`, aggregated by `ProviderRegistry`, plus the built-in zero-dependency 40-tool stdio MCP server (`src/mcp/hubMcpServer.js`).
- `src/services/` & `media/`: `WorkspaceBridge` (editor + virtual Git Diff + Side Chat attachment bridge + 3-harness turn jump + setup wizard), `AgentSessionsSidebarProvider`, `SideChatTurnRailProvider` (left-gutter Dock-magnified Turn Rail & universal file dropzone), `NexusDashboardController` (`Nexus × Briefing`), `HtmlBrowserEditorProvider` (`.html` Browser Mode), `SideChatTelemetryHud` + Omni-Search (`hudAndSearch.js`), and CSP-hardened Webview assets (`media/agentSessionsSidebar.*`, `media/nexusDashboard.*`, `media/turnRail.*`).

## Continue a task in Codex Side Chat

For a follow-up such as “send this back to Codex”, use `hub_handoff_to_codex` with the exact open workspace folder and a stable `taskId` or originating session ID. The default `continue` mode reuses the linked thread. On the first handoff to an older thread, pass its visible title or leading version tag as `targetTitle`, or choose its `targetSessionId` from the matching workspace candidates. A standalone Codex conversation can be resumed from its original working directory. Use `new` to start a separate task. The receipt confirms the turn was submitted. Background read-only reviews still use `hub_ask_peer_agent`.

## Test & Build

[Feature verification](https://github.com/La5zY/multi-harness-hub/blob/main/docs/feature-verification.md) · [Source map](https://github.com/La5zY/multi-harness-hub/blob/main/docs/code-map.md) · [Process lifecycle](https://github.com/La5zY/multi-harness-hub/blob/main/docs/process-lifecycle.md)

Run `git config --local core.hooksPath .githooks` once per clone to test the staged snapshot before each commit. The local packager also runs the regression suite. CI checks Explorer, chat interactions and file drops in VS Code and Chromium. It then installs the packaged VSIX in a clean VS Code profile and verifies startup, commands, settings, routing and the bundled stylesheet.

```bash
npm test
npm run build
```

## License

[MIT](./LICENSE)
