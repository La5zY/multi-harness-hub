# Changelog

All notable changes to **Multi-Harness Hub** are documented in this file.

## [2.8.16] - 2026-12-23

- **Zero-Unmount In-Place Turn Card Reconciler & Persistent Hover Actions (`syncTurnDomElement`)**: Eliminated the systemic bug where `.mhh-ti-turn-actions` (`⧉ Copy` / `Edit & reuse`) flashed in lockstep with the `Thinking…` breathing light during live streaming and background tailing. Replaced full-card `createTurnDomElement` + `stream.replaceChild(nextEl, curEl)` swaps in `flushStreamDomNow` and `reconcileInspectorTurnsDom` with sub-signature-gated in-place DOM reconciliation (`syncTurnDomElement`) plus positional same-role turn claiming across initial `0..96` character body streaming—keeping `.mhh-ti-turn`, `.mhh-breath-dot`, `.mhh-ti-cot-diff-pill`, and `.mhh-ti-turn-actions` (`Copy`) 100% mounted (`0` DOM unmounts, `0` hover drops, `0` opacity re-transitions).
- **GPU Compositor Layer Isolation & Pure-Transform/Opacity Breathing Keyframes (Orca & VS Code)**: Promoted `.mhh-breath-dot`, `.mhh-vhp-beacon`, native Orca worktree status dots (`:empty:not(button):not(a)`), and VS Code `:is(.status-dot, .proj-dirty-dot).running` onto dedicated GPU compositor layers (`will-change: transform, opacity; backface-visibility: hidden; contain: layout style; isolation: isolate; transform: translate3d(0, 0, 0)`), removed per-frame `box-shadow` rasterization from `@keyframes mhhHubBreathe` and `@keyframes hub-breathe`, and stripped `transform` stacking contexts from hovered `.mhh-ti-turn-actions` / `.mhh-md-figure-bar` so Retina CoreGraphics LCD subpixel text antialiasing on `Copy` and session titles never oscillates.
- **Global `2100ms` Wall-Clock Phase Sync, Packet Deduplication & Signature/Hover-Gated Surfaces**: Unified all 7 Orca breathing-dot sites under `createSyncedBreathDot` (`animationDelay: -${Date.now() % 2100}ms`, 1:1 with VS Code), deduplicated unchanged `650ms` `pollInspectorTurn` snapshots in `applyPacket`, and added deterministic `dataset.renderSig` / hover-deferral guards across `populateLiveExecutionHud`, `renderDemandOrchestratorUi` (`concurrentBar`, `inlineQueueEl`, `demandDeck`), composer quiet pills (`worktreeTopBtn`, `quietRuntimeBtn`, `quietPermBtn`, `quietFilesBtn`), and `renderUnifiedSidebarTree`.
- **Single-Flight Standalone Turn Worker Bundle Guard**: Removed the duplicate footer invocation in `buildStandaloneTurnWorkerCjsBundle` (`scripts/build-orca-plugin.js`) and added an in-process job-path idempotency lock in `runDetachedTurnWorkerFromJobFile` (`orca/host/detachedTurnSupervisor.js`), preventing standalone Node fallback workers from double-spawning CLI processes that race on `<requestId>.state.json`.

## [2.8.15] - 2026-12-23

- **Native Rust Resident Turn Supervisor & Zero-GC 3-Vendor Stream Engine (`turn_supervisor.rs`)**: Migrates background detached conversation supervision, 3-vendor streaming NDJSON parsing (Antigravity `stream-json` + `PLANNER_RESPONSE`, OpenAI Codex `item.*`, Claude Code `content_block_*`), live Antigravity `libsqlite3` `.db` + `mmap` `transcript.jsonl` Chain-of-Thought harvesting, model/tier fallback retries, `55ms` coalesced atomic `<requestId>.state.json` writes, companion turn persistence, and `prompt-queues.json` settlement directly into the resident ~5.6 MB `mhh-core` Rust Unix Domain Socket daemon (`turn_start`, `turn_read`, `turn_find`, `turn_list`, `turn_abort` RPCs + `mhh_napi.node` state readers). Eliminates spawning an ~68–92 MB Node/V8 `--turn-worker` process per active conversation turn (`0` extra processes, `256 KiB` native thread stack, `< 0.25 ms` launch latency vs `~45 ms` V8 cold boot).
- **Active-Turn Daemon Hot-Upgrade Immunity & Shared-Daemon Abort Guard**: Tracks `activeTurns` atomically inside `mhh-core` (ignoring `SIGHUP` and `SIGPIPE`) and hardens `ensureRustCoreDaemon` (`deferredUpgradeUntilIdle: true`) and `abortDetachedTurn` so upgrading or stopping a single conversation turn never terminates the shared `mhh-core` daemon or interrupts sibling in-flight turns.
- **Zero-Split Rust `transcript_full.jsonl` Step Hydrator, Zero-Copy `libz` Buffer ZIP Extraction & Signed-Host UDS Penetration**: Adds `hydrate_truncated_steps_from_full_jsonl` (`mmap_scan.rs` + `hydrateAgyFullStepsJson`) to hydrate truncated Antigravity steps without allocating multi-megabyte V8 line arrays, wires `napi_get_buffer_info` (`extractZipXmlBufferJson`) into `universalDocumentDiff.js` for zero-copy native `libz` decompression across `.pptx` / `.docx` / `.xlsx` / `.odp` / `.odt` / `.ods` / `.epub` buffers, and enables synchronous UDS penetration (`queryRustDaemonSync`) inside Apple-signed hosts where in-process `.node` `dlopen` is restricted by Library Validation.

## [2.8.14] - 2026-12-23

- **Zero-Interruption Detached Turn Supervisor Across Orca Restarts, Plugin Updates & UI Reloads**: Decouples all in-flight Antigravity, Codex, and Claude conversations from Orca `trusted-worker`, `orcaPrismDaemon`, and UI window lifetimes via a standalone system-Node supervisor (`orca/host/detachedTurnSupervisor.js` -> `runtime/detachedTurnWorker.cjs`, spawned with `detached: true` / `setsid` and `stdio: "ignore"` so parent teardown never triggers `SIGTERM`, `SIGHUP`, or `EPIPE`). Atomically journals live Chain-of-Thought, tool calls, plan checklists, and streaming reply deltas every `55ms` to `~/.multi-harness-hub/live-turns/<requestId>.state.json` and completes companion turn persistence and prompt-queue settlement even while Orca is closed.
- **0ms In-Flight Stream Re-Attachment & Dynamic Gateway Failover**: Removes the destructive `activeInspectorRuns` `SIGTERM` loop from `workerCore.dispose()`, re-adopts running detached turns on controller startup (protecting active `prompt-queues.json` items from duplicate re-queuing), enriches `openSession` with Frame-1 `inFlightTurn` snapshots and `sessionKey`-addressable `pollInspectorTurn` lookups, and adds `mountReattachedDetachedStream` + automatic `ORIGIN` port failover in `orcaPrismClient.js` so refreshing the UI (`⌘R`) or reopening Orca immediately restores the live streaming thoughts, reply, and Stop (`■`) control in place.
- **Live-Turn-Aware Non-Disruptive Harness Updates**: Adds `detectActiveAgentTurnOnHost` and `triggerNonDisruptiveCdpRendererHotPush` to `scripts/build-orca-plugin.js` and `orca/prism/installOrcaPrism.js` (and removes the redundant post-install `orca plugin restart` call), hot-pushing UI/CSS updates in `< 40ms` over CDP with `preserveBackendStreams: true` while deferring `orca plugin install` worker registration via a detached idle-gate until active conversations finish—preventing mid-turn native ACP server restarts.

## [2.8.13] - 2026-12-23

- **Zero-Gutter Floating Auto-Hiding Overlay Scrollbars Across Orca & VS Code (`0px` Track Seam)**: Eliminated the vertical white scrollbar gutter seam on the right edge of Briefing and across all scrollable panes when using external mice or non-overlay OS scrollbar modes. Replaced layout-occupying `::-webkit-scrollbar { width: 5px/6px }` and `scrollbar-width: thin` rules with `scrollbar-width: none !important` + `0px` WebKit scrollbar suppression, flush right-edge geometry (`border-right: 0` on `.mhh-vault-slide-track` and host `--sidebar` root canvas sync on `nexus.html`), and a GPU-composited floating auto-hiding overlay scroll pill (`#mhh-orca-floating-scroll-pill` / `.hub-floating-scroll-pill`) that floats over content only while scrolling, supports thumb dragging on hover, and fades out cleanly after `720ms`.

## [2.8.12] - 2026-12-23

- **Far-Right Window Edge Briefing Trigger & Constant-Velocity (`480ms linear`) Calm Motion**: Moves the Briefing hover trigger strictly to the far-right edge of the main Orca window (`winW - 9px`, with `#mhh-orca-briefing-edge-cue` anchored at `winW - 3px`) instead of the divider seam between Center Stage and Right-Sidebar Explorer—eliminating accidental Briefing popups while browsing Explorer or Source Control—and replaces the snappy `320ms cubic-bezier` clip wipe with a calm, constant-velocity `transform: translate3d(...)` `480ms linear` expand/collapse transition while keeping Orca's 40px native right activity rail uncovered for 1-click return to any native panel.
- **Native `Papers with Code` (`https://paperswithcode.co`) Right-Sidebar Workbench & Live REST API v1 Integration**: Mounts a persistent Electron `<webview>` workbench (`#mhh-orca-pwc-stage` + `#mhh-orca-pwc-webview`, `partition="persist:mhh-paperswithcode"`) directly inside the Right Sidebar alongside Briefing (`← Brief`, `[AI Chat | PDF | Code & SOTA]` mode switcher, `‹` Back, `↻` Reload, `↗` Browser, and `⇥` Return to Sidebar) and opens `ViewColumn.Beside` in VS Code. Across all 3 paper-study entry points—mentioning a paper in session chat, attaching a `.pdf` / `.tex` / `.bib` file, or clicking any paper link or `✦ Deep Read` in Briefing—automatically opens native `paperswithcode.co`, programmatically uploads attached local paper files via `/local-file?kind=base64` into `.chat-composer input[type="file"]`, fills `.chat-composer textarea`, and auto-sends the structured `@arxivId` study prompt while querying live `https://paperswithcode.co/api/v1` (`/papers/{id}?include_resources=true`, `/papers/search`, and `/research/papers/{id}/read` full-text Markdown).
- **Zero-False-Positive Paper Intent Router & Dossier Relevance Verification**: Hardens `detectPaperDeepReadIntent` and `detectClientPaperIntent` with `META_ENGINEERING_NOISE_RE`, strict academic URL / arXiv ID / quoted-title matching, `ti:` arXiv queries, and `verifyDossierMatchesQuery` title-token overlap verification—eliminating false-positive prompt hijacking when discussing UI or `Papers with Code` integration bugs and retiring the dead `/search?q_meta=` and `paperswithcode.com` endpoints.
- **Orca `computer-use` (`ORCA_CLI_COMMAND`) Spawn Inheritance & macOS Transient Screenshot Drop Staging**: Auto-injects `ORCA_CLI_COMMAND` in `buildInspectorSpawnEnv` so all spawned Antigravity, Codex, and Claude CLI turns natively access `orca computer` and `orca-cli`, and stages dropped or file-picked macOS `NSIRD_screencaptureui_*` / `TemporaryItems` transient screenshot blobs into `~/.multi-harness-hub/attachments/` at drop time before macOS revokes child-process TCC read access.

## [2.8.11] - 2026-12-23

- **Eliminated Mid-Turn Stream Pause / Split-Brain Gateway Hijack & Background Warm-Pipe `SIGTERM` Thrashing**: Resolved active conversations pausing or terminating when opening or switching to another conversation window: hardened `isLiveEmbeddedOwnerInPidFileAsync` (`3000ms` health timeout + OS PID liveness guard so `standalone-daemon` never hijacks `daemon.pid` or hotswaps `ORIGIN` during I/O bursts), pinned each active turn's `sendInspectorTurn` and `pollInspectorTurn` RPCs to its spawning `pinnedGatewayOrigin`, and retired eager background `prewarmInspectorTurn` CLI process spawning/eviction on conversation view/focus.
- **Zero-Lag Historical Conversation Opening (`< 4ms` Frame-1 Tail Rendering, Hover Prefetch & Fast Step Hydration)**: Made `openSession` non-blocking via `preferStaleCache: true` (deferring full-repo `git status` refresh off the click path), added `90ms` hover prefetch (`prefetchOnly: true`) on `.mhh-ut-conv-row`, raised `PAYLOAD_MEMO_LIMIT` to `36` with pre-`realpathSync` path deduplication in `collectVerifiedSessionFiles`, pre-filtered `transcript_full.jsonl` via fast `"step_index"` integer regex before `JSON.parse` (`4 MiB` tail window), and upgraded `renderConversationThreadInspector` to render the latest `18` turns synchronously in Frame 1 while progressively prepending older turns via `requestAnimationFrame` with exact scroll-height anchoring.
- **Multi-Session Concurrency Switcher Bar & In-Timeline Queued Follow-Up Turn Cards**: Added `#mhh-ti-concurrent-bar` beneath `.mhh-ti-header` for `0ms` 1-click switching across all concurrently running or queued conversations across projects and standalone chats (with `_streamReqId`-bound DOM rebinding preventing duplicate or lost live streaming bubbles), and rendered follow-up prompts sent into a running conversation directly inside `.mhh-ti-stream` (`#mhh-ti-inline-queue` / `.mhh-ti-queued-card`) right below the live Chain-of-Thought frontier with inline `Steer Now`, `Parallel`, `Edit`, and `Coalesce All` actions.
- **Spotlight-Grade Fuzzy Global Omni-Search, Universal Multi-Tier Highlighting & Dynamic Relevance Ranking (Orca & VS Code)**: Added zero-allocation 1-edit Damerau-Levenshtein typo tolerance, boosted camelCase/path-boundary subsequence scoring, and ordered non-contiguous CJK subsequence matching in Rust `mhh-engine`; upgraded `appendHighlightedQueryText` to highlight exact tokens, CJK subsequences, camelCase acronyms, and 1-edit typos across Titles, Subtitles/Paths, inline Matched Content Snippets (`.mhh-omni-item-snip`), and the Preview Pane with `12ms` `AbortController`-backed live keystroke indexing, live domain hit counts, and strict top-to-bottom `score DESC` relevance ranking across Orca (`⌘K` / `⌥⌘P`) and VS Code (`⌥⌘P`, `qp.sortByLabel = false`).
- **Monochrome Shattered Crystal Stream Icon & Compact Composer Bar (`Mem.` & Icon-Only Terminal)**: Preserves the original 16-sliver dynamic shattered liquid-crystal stream geometry & motion while restyling Dark themes to pearl white-grey with a soft halo and Light themes to crisp Obsidian Black (`#09090b`–`#3f3f46`); shortens the composer Memory button label to `Mem.` and converts the bottom Terminal toggle into a clean icon-only trigger.
- **Full Session Theme Decoupling & Clean User Message Bubbles**: Eliminated hardcoded royal-blue and slate-navy styles across user message bubbles (`.mhh-ti-turn.is-user .mhh-ti-bubble`), blockquotes, code blocks, file chips, parallel demand lanes, effort bars, composer focus rings, send button, bottom vendor rail, popovers, and modals—binding every surface dynamically to Orca's active theme tokens (`--accent`, `--secondary`, `--muted`, `--primary`, `--popover`, `--border`) with zero `"You"` label on user messages.

## [2.8.10] - 2026-12-23

- **Fixed Orca `trusted-worker` Crash Loop (`registered undeclared command hub.toggleThemeSkin`)**: Removed the leftover `orca.commands.register("hub.toggleThemeSkin")` call in `orca/host/workerCore.js` after `Liquid Glass` theme separation in `v2.8.8` retired `hub.toggleThemeSkin` from `orca-plugin.json` `contributes.commands`, eliminating Orca's fatal undeclared-command worker termination (`Stopped after an error — It kept crashing`). Hardened `test/orca/orcaPlugin.test.js` `mockOrca` to strictly enforce `orca-plugin.json` declaration parity across `commands.register`, `events.on`, and `statusBar.update`.

## [2.8.9] - 2026-12-23

- **Retired Redundant Orca `AI Agent Vault` (`vault`) & Unified 100% Full-History Global Omni-Search (`⌘K` / `⌥⌘P`)**: Hides Orca's redundant right-activity-bar `vault` icon and `ai-vault` panel while `Multi-Harness Hub` is active (auto-closing the right sidebar onto native `Explorer` whenever `rightSidebarTab === "vault"` and restoring `vault` in `0ms` on plugin disable). Upgrades the native Rust `mhh-engine` search core (`sqlite_proto.rs` + `search.rs`) to ingest Orca's `ai-vault/session-search.sqlite` (`sessions` union including secondary `agy-sessions/*` accounts, custom `codex_home`, branch, message counts, and archived worktrees, filtered by `deleted-sessions.json` tombstones and subagent prefixes), query `messages_fts` + parameterized CJK `LIKE` across Turn #1..#600+ in `< 0.5ms`, extract clean human prose from JSONL logs, and index centralized Hub memory buckets (`~/.multi-harness-hub/project-memory/*`) alongside distilled 3D Tesseract session memories (`~/.multi-harness-hub/session-groups.json`).
- **Rock-Solid Seam-Crossing Floating Briefing Drawer & Explicit Collapse Button (`⇥`)**: Eliminates synthetic Chromium Out-Of-Process Iframe (`vaultFrame`) `pointerleave` self-collapses and right-rail coordinate false-positives (`clientX > drawerRight + 6`). Relays cross-frame `mhh:briefingPointerActive` heartbeats so crossing the Main-Stage / Right-Sidebar divider seam from left to right and hovering anywhere to the right of the seam keeps Briefing 100% steady until the cursor returns to the center workspace (`320ms` grace) or the user clicks the new top-right icon-only **Collapse (`⇥`)** button (`#collapseBriefingBtn` / `Esc`, guarded by `briefingManuallyCollapsedLatch`).
- **End-to-End Orca Font Rendering Adaptation & Clean User Chat Bubbles**: Dynamically binds every UI, chat, Chain-of-Thought, split code reader, Omni-Search Spotlight, popover, docked terminal, and cross-frame Briefing surface to Orca's live font settings (`appFontFamily`, `editorFontFamily`, `editorLigatures`, `terminalFontFamily`, `terminalFontSize`, `terminalFontWeight`, and `codeFontSmoothing`), and removes the redundant `"You"` header label above user message bubbles.

## [2.8.8] - 2026-12-23

- **Silky Right-Edge Hover Auto-Sliding Floating Briefing Drawer & Zero Right-Rail Extension Icon**: Removes the plugin panel button (`contributes.panels`) from Orca's right activity bar and eliminates 1,430+ lines of legacy right-sidebar takeover code (`syncVaultCommandDeckVisibility` no longer touches or hides Orca's native `vault` / `explorer` / `source-control` panels). Mounts a GPU-composited floating Briefing drawer (`#mhh-orca-vault-deck` + ambient hairline cue `#mhh-orca-briefing-edge-cue`) that smoothly glides out (`translate3d`, `cubic-bezier(0.22, 1, 0.36, 1)`) when the cursor slides to the right edge of the main workspace (or via `⌥⌘H`), stays steady while reading or typing into inline inputs, and smoothly retracts on pointer exit, outside click, or `Esc`. Opens VS Code Briefing non-intrusively in `ViewColumn.Beside`.
- **Intelligent Dual-Route `Deep Read` (`Papers with Code` Paper Dossier Lecture vs In-Session Article/Substack Summary)**: Eliminates clipboard prompt-copy fallbacks, `sendPromptToPane` modals, and external jumps to `github.com/orgs/paperswithcode`. Automatically classifies items via `isAcademicPaperItem`: academic papers query `Papers with Code` REST API, Hugging Face Papers API, arXiv Atom API, and linked official GitHub repository `README.md` in parallel (`queryPapersWithCodeDossier`) and auto-send a structured paper+code guided lecture directly into the active conversation (strictly obeying Chinese-in/Chinese-out and English-in/English-out); general tech articles, lab dispatches, and Substack essays fetch full-text excerpts and auto-send directly into the active conversation for a concise guided summary.
- **Refined `Still waters run deep.` Masthead, Spacious Category Tabs & Dedicated `Substack` Seed Store**: Removes the top date/kicker line (`GLOBAL AI BRIEFING · DATE`), pairs `Still waters run deep.` cleanly on one row with compact source freshness (`16/16 · 20m`) and an icon-only `↻` refresh button, fixes jammed category tabs (`gap: 15px`) into distinct peer desks (**`Top` · `Papers` · `Substack` · `Labs` · `Agents` · `Voices`**), and adds persistent cross-IDE user Substack seed subscriptions (`~/.multi-harness-hub/substack-feeds.json` + `harnessHub.substackFeeds`, accepting `@handle` or URL) subject to the same dual-route `Deep Read`.
- **In-Session Natural-Language Cross-Vendor Memory Merge & 4-Domain Rust Omni-Search Parity**: Extends `src/core/naturalWorkflowOrchestrator.js` with `parseNaturalMemoryMergeIntent` and `materializeNaturalMemoryMerge` so natural-language requests inside a single conversation automatically fuse cross-vendor session groups (`Antigravity ⇄ Codex ⇄ Claude`), sync `SHARED_MEMORY.md`, and inject `<cross_vendor_merged_memory>` context across Orca and VS Code; aligns VS Code `⌥⌘P` Omni-Search (`src/services/hudAndSearch.js`) with all 4 Rust search domains (`Memory & Skills`, `Code & Files`, `Agent Conversations`, and `Stem-Cell Architecture Vitality`).
- **Standalone `Liquid Glass Theme` Plugin Separation (`liquid-glass-theme`) for Both Orca & VS Code**: Cleanly separates `Liquid Glass Dark` and `Liquid Glass Light` out of `Multi-Harness Hub` (`contributes.themes` removed from both `package.json` and `orca-plugin.json`, `deploy.js` defaults `withGlass: false`) into standalone independently installable theme packages built via `scripts/build-theme-plugins.js` (`open-harness.liquid-glass-theme` VSIX for VS Code and `liquid-glass-theme` plugin for Orca).

## [2.8.7] - 2026-12-23

- **100% Decoupled Theme Engine Across Orca & VS Code (`0ms` Cross-Process Host CSS Token Inheritance)**: Completely decouples all Hub layout, navigation, conversation, search, and workflow features from the Obsidian/Glacier Prism theme. In Orca, outer Liquid Glass radial mist and 44px micro-grid rules are strictly gated behind `html[data-mhh-prism-optics="1"]` (activated only when `liquid-glass-dark` or `liquid-glass-light` is the selected Orca theme), while `--mhh-*` variables inherit live host CSS tokens (`--background`, `--editor-surface`, `--sidebar`, `--card`, `--popover`, `--foreground`, `--muted-foreground`, `--border`, `--primary`) and push `0ms` cross-process updates into right-sidebar `<webview>` frames via `executeJavaScript` + `<html style>` / `<head>` observers (`PRISM_OPTIC_BG_HEXES`) across One Dark Pro, GitHub, VS Code Default, Orca Default, and custom tinted sidebars.
- **Retired Legacy Nexus SaaS Board (`#nexusView`) Across VS Code & Orca — Pure Editorial `Briefing · Papers with Code`**: Removes `#nexusView`, `.deck-topbar`, `[Nexus | Briefing]` mode switchers, 1-second background dashboard polling, Orca's `NEXUS & WORKFLOW` right-sidebar header label, and `#mhh-orca-vault-segbar` (`Board` button that caused Workspace Board flicker) — eliminating over 6,500 lines of SaaS card/controller/CSS bloat while keeping all 42 MCP tools and in-session natural-language/voice orchestration 100% intact. Both VS Code's center Briefing desk and Orca's right sidebar now open directly into frameless **Global AI Briefing & `Papers with Code` Guided Study** (press `Enter` or speak/ask naturally in any session).
- **Native In-Card Workflow & Live Process Fusion Inside Orca's Workspace Board & Global De-Boxing**: Projects multi-agent Workflow DAG steps (created naturally via voice or text in any session) and live cross-IDE active processes (`Antigravity`, `Codex`, `Claude Code`) directly into Orca's native **Workspace Board** project cards via `mainStore.setAgentStatus` / `dropAgentStatus` and `updateWorktreeMeta` (`Todo` / `In progress` / `In review` / `Done`) — with zero external top bars, zero SaaS CRUD buttons, 1-click jump back to the linked conversation, and 100% `@tanstack/react-virtual` auto-measured row heights. Strips protruding nested rounded-rectangle borders and drop-shadows globally across sidebars, Chain-of-Thought, and Workspace Board cards.

## [2.8.6] - 2026-12-23

- **Natural-Language Session Workflow Orchestration & De-Boxed Orca Workspace Board Fusion**: Adds `src/core/naturalWorkflowOrchestrator.js` across both Orca (`workerCore.js`) and VS Code (`harnessProviderRegistry.js`) so multi-agent task assignments expressed naturally inside any conversation (e.g. assigning duties across Antigravity, Codex, and Claude or asking to spawn a new peer session) automatically materialize an ordered Workflow DAG, sync `SHARED_MEMORY.md`, dispatch/spawn peer agent turns, and auto-relay downstream steps on completion. Retires the redundant stacked Right-Sidebar `Hub` cards and embeds live frameless workflow badges (`.mhh-wb-inline-wf`) plus a floating Liquid-Glass topology popover (`#mhh-orca-wb-flow-popover`) directly onto Orca's de-boxed native **Workspace Board** without altering fixed virtualizer card heights.
- **Enriched `Briefing · Papers with Code` Research-to-Repo Workbench**: Deeply integrates the official `paperswithcode` GitHub Organization open-source ecosystem (`https://github.com/orgs/paperswithcode/repositories?type=all` — `paperswithcode-data`, `galai`, `axcell`, `sota-extractor`, `paperswithcode-client`, `sota-table-annotations`) and live paper-to-GitHub repository badges (`Code ★stars ↗`, `PwC ↗`, `arXiv ↗`) into AI Briefing across Orca and VS Code, adding a dedicated `Papers & Code` workbench tab with 1-click search, repo exploration, and 4-stage repo-grounded guided paper study.
- **Real-Time Incremental Rust Omni-Search Index & Screen-Centered Draggable Spotlight**: Upgrades `rust/crates/mhh-engine/src/search.rs` with an in-process `(mtime_sec, mtime_nsec, size)`-keyed `IncrementalFileIndex` (`0ms` re-use on unchanged workspace files, instant re-indexing on disk edits) plus deep Antigravity `.db` Protobuf step and companion `.jsonl` turn search, fixes cross-domain jump routing (auto-closing Workspace Board overlays, matching `orca-*` session IDs, scrolling directly to the matched conversation turn, and opening Stem-Cell Refactoring Blueprints), and centers `#mhh-orca-omni-spotlight` dead-center on screen (`50% / 50%`) with smooth pointer-captured free dragging (`.mhh-omni-grip`).
- **Rust Engine, `mhh-core` Daemon & Bridge Hardening**: Fixes DFS directory-walk premature `break` at depth > 7 in `search.rs` and `evolution.rs` (converting to `continue` with visited-set deduplication so sibling directories are never skipped), eliminates `SIGBUS` exposure on concurrently truncated live JSONL files via bounded `Seek + Read` in `mmap_scan.rs`, guards UTF-8 char boundaries and `sqlite3_bind_text` byte lengths in `sqlite_proto.rs` and `ontology.rs`, switches `is_file_flock_held` to non-contending `LOCK_SH | LOCK_NB` and aligns `prompt-queues.json` schema keys in `prompt_queue.rs`, caps aggregate ZIP/OOXML inflation entries and byte budgets in `diff.rs`, serializes cross-IDE database reconciliation and bounds UDS RPC frames in `mhh-daemon`, and offloads `omniSearchAsync`, `analyzeProjectEvolutionAsync`, and `reconcileEcosystemDatabasesAsync` over `mhh-core` Unix Domain Socket with `client.setEncoding("utf8")` and lock-aware daemon restarts in `rustBridge.js`.
- **Zero-Failure Historical Image Attachments, Keyed Turn Reconciliation & Queue Auto-Drain Safety**: Decodes Antigravity Protobuf `field_no = 9` media items (including inline base64 thumbnails) in both Rust (`sqlite_proto.rs`) and JS (`orcaSessionHistory.js`), preserves image-only user turns across Antigravity, Codex, and Claude Code, parses `## Attached Files & Folders` in `workerCore.js` (`extractPromptAttachmentHints`), sniffs image magic bytes before extension maps with async `sips` transcoding and credential-path guards in `embeddedPrismHost.js`, replaces positional `O(N^2)` turn DOM patching with `O(N)` `turnKey`-indexed reconciliation and eager async image decoding in `orcaPrismClient.js`, and settles background-drained prompt queue items on actual CLI completion (`activeInspectorSessionKeys`) so queued follow-ups never interrupt an active turn.
- **Idle CPU Optimization, File-Locked Live-Run Store, Scoped Git Invalidation & MCP Traversal Guards**: Replaces full-file `fs.readFileSync` on multi-tens-of-MB `transcript.jsonl` logs during 650ms CoT polling with 64 KB `readFileTailUtf8` slices, throttles idle fallback stat/pane polling when kernel FSEvents is active, wraps `orca-live-runs.json` in cross-process `withFileLockSync` with `2.5s` live-PID overlay invalidation and cascade cleanup on session delete, scopes VS Code `onDidSaveTextDocument` Git cache invalidation to the saved repository (`invalidateGitCacheForPath`), fingerprint-gates `SideChatDropzoneProvider.refresh()`, guards IME composition `Escape` keydowns, blocks relative destination traversal into protected credential/harness paths in `hub_manage_files`, and excludes Orca-only core modules from `.vsix` packaging.

## [2.8.5] - 2026-12-22

- **Eliminated Zombie `Working` Spinner & Stale Plan Checklist After Turn Completion**: Adds real OS PID liveness verification (`ownerPid` + `childPid`) and automatic disk self-pruning to `~/.multi-harness-hub/orca-live-runs.json` (`src/core/companionTurnsStore.js`) plus worker disposal cleanup (`orca/host/workerCore.js`), guards `src/core/sessionMonitor.js` against stale companion runs overwriting newer native IDE `update_steps` checklists, uses final `transcript.jsonl` flush `mtimeMs` (`transcriptDoneMs`) when settling multi-second streamed `PLANNER_RESPONSE` turns in `src/providers/antigravityProvider.js`, and requires active `running` session/subagent state before displaying `.mhh-ti-live-hud` in `orca/prism/orcaPrismClient.js`.

## [2.8.4] - 2026-12-22

- **Single Morphing Composer Primary Button (`↑ Send` ⇄ `■ Stop` ⇄ `↑ Queue`) & Floating Top `Worktree + Local/Cloud` Strip**: Retires the dual side-by-side `■` + `↑` circular buttons and guarantees a single-line composer bottom toolbar across narrow widths (`flex: 0 0 auto` on non-folder action controls). Uses one morphing circular primary button (`↑` Send when idle; red `■` Stop when streaming with an empty composer; morphs back into `↑` Queue/Send follow-up as soon as text or attachments are entered while `Esc` stops active generation in-place without closing the conversation stage). Adds a top-of-composer floating context strip (`.mhh-ti-card-top-strip`) combining an interactive **Git Worktree** selector (`⑂ <worktree / branch> ▾` with 1-click sibling worktree creation) and the **`Local / Cloud`** runtime selector.
- **Full-Stack Session CRUD Reconciliation Across Vendor Stores, Orca SQLite & Live Renderer Tabs**: Fixes undeletable `orca-*` placeholder chats (`Codex Chat`, `Antigravity Chat`) and synchronizes Create, Read, Rename, Pin, Move, Archive, and Delete atomically across vendor stores, Orca's `agent-session-domain.db` (`PRAGMA foreign_keys = OFF` outside transaction + linked `adopted_native_id` & `tabs` cleanup), `ai-vault/session-search.sqlite` (`session_titles_fts` + `messages_fts` + `files`), `session-parse-cache.v10.sqlite`, Orca's live Zustand `mainStore.unifiedTabsByWorktree`, and exact-ID Hub tombstones (`deleted-sessions.json` with zero 8-char UUIDv7 prefix collisions). Auto-prunes empty 0-turn `orca-*` placeholder shells once inactive.
- **Zero `"Failed to fetch"` Toast Storms, Stable Loopback Port Reuse & Self-Healing Stream Locks**: Eliminates dual-daemon port-rotation races during `deploy:orca` (`orca plugin restart` vs `LaunchAgent` / standalone daemon), persists `preferred-port.json` across embedded worker restarts while preserving live DOM for instant `HOTSWAP_ENDPOINT` takeover, deduplicates/caps toast notifications (`<= 3`), silences background RPC retries, hardens warm `stream-json` `stdin` `EPIPE` & worktree `cwd` rotation, and auto-unlocks orphaned/stale `"running"` sessions (`pollInspectorTurn` + `enqueueSessionPrompt` `actuallyBusy` verification) so follow-up prompts inside running or stopped sessions never hang.
- **Left-Sidebar Header `+` Hover-Reveal Parity**: Aligns Orca's `Projects` / `Workspaces` section header `+` (`New workspace`) button with its sibling header icons (`opacity: 0` at rest, smooth fade-in on header hover, keyboard focus, or open menu state).

## [2.8.3] - 2026-12-22

- **Zero-Failure Image Attachment Thumbnails & Live Endpoint Hotswap**: Hydrates in-memory `dataUrl` previews immediately on drag-and-drop, `<input type="file">`, and `Cmd+V` paste so uploaded screenshots render in `0ms` without depending on loopback HTTP round-trips; adds live `window.__MHH_ORCA_PRISM_HOTSWAP_ENDPOINT__` `ORIGIN`/`TOKEN` recovery, multi-tier `file://` + vector fallback (`bindResilientLocalImage`), top-right corner action badge placement (`.mhh-ti-att-acts` at `-6px`), Unicode NFC/NFD path normalization, and on-the-fly macOS `sips` transcoding for `.heic`/`.heif`/`.tiff` images.
- **Composer Bottom Muted-Gray Controls with Full-Stack `Permissions` & `Local / Cloud` Selectors**: Restores muted-gray session utilities (`Folder`, `Memory`, `Terminal`) to the bottom toolbar of the composer card and adds full-stack **`Local / Cloud`** runtime switching (synced with Orca `runtimeEnvironments`, `orcaProfiles`, and remote `executionHostId` dispatch) alongside **`Permissions`** (`Full Access`, `Workspace Auto`, and `Read-Only · Plan`), propagating real sandbox and permission flags (`--dangerously-skip-permissions` / `--sandbox` / `--mode` / `--permission-mode`) across Antigravity, Codex, Claude Code, warm `stream-json` pipes, and Orca native store settings.
- **Dynamic Shattered Cosmic Cube (Tesseract) Memory Icon**: Redesigns the `Memory` icon across both Orca and VS Code into an open, fractured 6-shard isometric 3D Tesseract whose polyhedral crystal fragments independently breathe and drift around a pulsing Cherenkov cyan-indigo quantum core.

## [2.8.2] - 2026-12-22

- **Zero-Duplication Progressive Turn Diffs & Floating Liquid-Glass Hover Preview**: Eliminates the redundant full-width `.mhh-ti-changes-bar` box below assistant messages and replaces it with a single progressive inline diff capsule (`.mhh-ti-cot-diff-pill`, e.g. `3 files +910 -73`) beside the Chain-of-Thought summary row. When the Dual-Column CoT workbench is expanded, the inline capsule auto-hides while the right column (`File Changes & Trace +910 -73 [Review ↗]`) displays live file edits and compact tool traces; when collapsed, hovering the capsule opens a floating translucent Liquid-Glass file preview card (`#mhh-orca-turn-diff-hover-card`) with 1-click jump to Semantic Split Diff.
- **Single Live Frontier Plan Checklist (Zero CoT vs Live HUD Checklist Overlap)**: Makes the execution plan checklist mutually exclusive between the active streaming turn and the live frontier HUD (`.mhh-ti-live-hud`): while a turn is running, the animated step checklist renders exclusively once in the frontier HUD directly below the active turn (with automatic live-tail checklist fallback), auto-hides upon completion, and renders inside `.mhh-ti-cot-plan-box` only when a user expands a completed historical turn.
- **Just-in-Time Subagent Telemetry & Retired Redundant `Overview` Dropdown**: Filters the composer subagent banner (`#mhh-ti-demand-orchestrator`) and Nexus Dashboard swarm badges to active `status === "running"` subagents only (deduplicating repeated roles as `research ×3` and auto-hiding at `0px` as soon as subagents finish), completely retires the duplicate top-right `#mhh-orca-overview-popover` menu, purifies the composer bottom toolbar to input-only controls (`+` attachment and vendor/model/effort switcher), and relocates contextual session utilities (files folder chip when `files.length > 0`, icon-only 3D Rotating Memory Prism, and icon-only `>_` System Terminal toggle) to the session top header.

## [2.8.1] - 2026-12-22

- **Real POSIX `flock` Lock Probe, Warm `38ms` Stream-JSON Session Pipe & Cross-IDE Live Sync (`Orca ⇄ VS Code`)**: Replaces `fs.existsSync` lock checks on stale 0-byte `~/.gemini/antigravity/presence/*.lock` and `~/.codex/thread-writer-locks/*.lock` files with a non-blocking kernel POSIX `flock` probe in Rust (`mhh-engine`, `mhh_napi.node`, and `mhh-core check-flock`), restoring direct native `--resume <sessionId>` writes into shared `.db`/`.jsonl` stores whenever a conversation is unlocked. Pre-warms persistent `--input-format stream-json --output-format stream-json` pipes while reading or focusing the composer in Orca (`~38ms` turn acceptance vs `~5.0s` cold boot, automatically yielding locks on window blur or idle and inheriting active Orca vendor account directories), and centralizes `~/.multi-harness-hub/orca-inspector-turns` + `orca-live-runs.json` in `src/core/companionTurnsStore.js` so VS Code's `ProviderRegistry`, `SessionMonitor`, Status HUD, and `MergedSessionHistory` reflect Orca turns in `<150ms`.
- **Eliminated Premature `180s` CLI Timeout Kill**: Removes the destructive 180-second stdout-silence kill watchdog on in-place agent turns and passes `--print-timeout 0` to `agy`, allowing long builds, full test suites, subagent workflows, and deep `High`/`XHigh` reasoning turns to run uninterrupted (with instant user cancellation via `■ Stop` and lossless partial-progress persistence).
- **Live Streaming Text Chain-of-Thought & Dual-Column `Reasoning & Plan ⇄ File Changes` Workbench**: Polls fresher native trajectories (`conversations/<id>.db` WAL and `transcript.jsonl`) every `650ms` while streaming so full Markdown reasoning paragraphs (`1..24` thoughts), live `update_steps` plan checklists, and edited-file line deltas (`+add -del`) render simultaneously during thinking instead of waiting for turn completion. Pairs `Reasoning & Plan` on the left with `File Changes & Compact Collapsible Tool Trace` on the right inside `.mhh-ti-cot-dual`, adds a VS Code-parity `N files changed +add -del › [Review]` bar on file-modifying turns, and retires the duplicate Right-Sidebar `Changes` list.
- **Zero Scroll-to-Top Jump & Hover Message Copy Action Bar**: Preserves exact scroll offsets and user scroll-pinning across `.mhh-ti-stream` and `.mhh-ti-cot-col` / `.mhh-ti-cot-body` DOM reconciliations so scrolling never snaps back to the top during live streaming or tail polling, and adds a hover action bar underneath user and assistant messages with 1-click Copy (`Copy` → `✓ Copied`) and Reuse-in-Composer controls.

## [2.8.0] - 2026-12-22

- **Native Rust Local Intelligence Omni-Search (`⌘K` / `⌥⌘P`) & Retired Redundant Search Bars**: Consolidates all search across **Memory & Skills**, **Source Code Symbols & Exact Lines (`file:line`)**, **Deep Multi-Vendor Agent Conversations**, and **Stem-Cell Architecture Hotspots** into a single 2-column Liquid Glass Spotlight (`#mhh-orca-omni-spotlight` in Orca and `⌥⌘P` in VS Code) powered by a native Rust hybrid engine (`rust/crates/mhh-engine/src/search.rs`: BM25F + Smith-Waterman camelCase/acronym fuzzy matching + ASCII trigrams/CJK bigrams + `4.2x` symbol declaration boost + live contextual preview + 1-keystroke inline/full-editor jump-to-edit). Retires redundant Left-Sidebar and Right-Sidebar search boxes and redesigns the Right-Sidebar `Hub` into a clean 3-zone spatial collaborator (**Workflow Topology**, **Universal File Changes**, and **Memory Prism & Stem-Cell Vitality Radar**).
- **Authoritative Standalone Project Attribution & Zero `Documents/Orca` Container Buckets**: Protects authoritative standalone CLI/Codex conversations from being adopted into active projects when viewed in Orca (`agent-session-domain.db`) or run from ambient directory defaults, and classifies top-level workspace container directories (`~/Documents/Orca`, `~/Documents/Orca/Projects`, `~/Developer`, etc.) as non-project containers so pure Q&A sessions route cleanly to `Standalone` across both VS Code and Orca (`session-search.sqlite` & `scope_cwds`).
- **Stem-Cell Polyglot Architecture Vitality Engine (`rust/crates/mhh-engine/src/evolution.rs`)**: Adds a native Rust 5-axis workload-to-language fitness router (`ioPressure`, `memoryGcPressure`, `computePressure`, `concurrencyPressure`, `hostUiCoupling`) that respects host ABI boundaries, produces a 4-phase **Strangler-Fig + Differential Shadow Verification** refactoring blueprint, and establishes the 7-tier regenerative cascade (`01 Skill → 02 Project → 03 Agent → 04 Model → 05 Product → 06 System → 07 Organization`).
- **3D Rotating Memory Prism, Orca Neural Duplex Voice Wakeup & Full-State Breathing Light**: Upgrades the `Memory` icon across Orca and VS Code to a 3D rotating crystalline prism with orbiting memory shards, aligns Duplex Voice Mode (`|||||`) with Orca's 3-argument local Whisper neural speech ABI (`startDictation(modelId, context, sessionId)` + `feedAudio(Float32Array, sampleRate, sessionId)` + VAD utterance finalization + floating live glass Voice HUD pill with barge-in), and restores full-state `2.1s` breathing indicators on both expanded active projects and right-nozzle active 3D Pixel Prism conversation rows in Light and Dark themes.

## [2.7.1] - 2026-12-22

- **Post-Rust Repository Consolidation & Zero Duplicate Filenames**: Unifies `orca-plugin/` and `orca-prism/` into a single `orca/` source tree (`orca/host/`, `orca/prism/`, `orca/panel/`), moves assembled Orca plugin build artifacts outside the VS Code workspace (`~/.multi-harness-hub/orca-plugin-bundle`), removes the redundant root `orca-plugin.json` and duplicated media/theme/binary copies, renames `media/agentSessionsWebview.js` and `media/mergedMemoryWebview.js` to eliminate `src/` vs `media/` filename collisions, and archives legacy pre-Rust review notes under `docs/archive/`.
- **Universal `Session Files` Deduplication & Multi-Level Path Disambiguation**: Filters generated build outputs (`rust/target`, `dist`, `node_modules`, legacy `orca-plugin` mirror bundles), collapses external export mirror copies into their canonical in-project source file, and performs multi-level ancestor disambiguation (`mhh-engine/lib.rs` vs `mhh-napi/lib.rs`, `mhh-daemon/Cargo.toml` vs `mhh-engine/Cargo.toml`) across both VS Code and Orca so identical bare filenames never repeat in Session Files.
- **Translucent Frosted-Glass Fold Capsule, SVG Bounds & Card Containment**: Replaces full-width opaque white session fold bars with compact `fit-content` translucent frosted-glass pills (`.mhh-ut-fold-pill` with `backdrop-filter: blur(10px)`), previews the top 2 recent conversations directly before folding older threads, enforces intrinsic `14x14` / `12px` bounds on vendor fold SVGs, constrains active 3D Pixel Prism rows cleanly within `.mhh-ut-wt-card`, and restores the built-in `Orca` workspace `Sparkles` badge.
- **Right-Sidebar `Agent Session History` Virtualizer, `scope_cwds` Attribution & Fixed-Slot Workspace Board**: Scopes CJK heading headroom strictly to panel headings so `overflow: hidden` on `.line-clamp-1` and `.line-clamp-2` is never overridden, upserts `scope_cwds` in `session-parse-cache.v10.sqlite` so active Antigravity conversations stay attributed to their owning project instead of `Unknown location`, tombstones `/conversations/` and `/brain/` subagents, aligns `#mhh-orca-fused-workflow` and `#mhh-orca-fused-changes` on a flush `12px` grid, and preserves fixed virtualizer slot heights on Workspace Board cards with 1-click jump-back.

## [2.7.0] - 2026-12-22

- **Native Rust Core Engine & Cross-Database Ontology Reconciler (`mhh-core` + `mhh_napi.node`)**: Introduces a zero-GC native Rust workspace (`mhh-engine`, `mhh-napi`, `mhh-daemon`) compiled as macOS Universal Binaries (`arm64 + x86_64`) with automatic JS fallback. Phase 1 runs a single kernel-`flock`-guarded `mhh-core` daemon (`~1.7 MB` live RSS) over Unix Domain Socket (`~/.multi-harness-hub/run/mhh-core.sock`) shared simultaneously by VS Code, Orca, and the 42-tool MCP runtime. Phase 2 accelerates synchronous hot paths in-process via Node-API (`mmap` head/tail log slicing, zero-subprocess WAL `libsqlite3` + wire Protobuf Antigravity 2.0 step decoding, `< 0.5ms` Orca `agent-session-domain.db` native session & turn ingestion, transactional `ai-vault/session-search.sqlite` + `session-parse-cache.v10.sqlite` + `conversation_summaries.db` reconciliation, Myers/LCS + CJK inline-token diffing, and `libz` OOXML/ODF archive extraction).
- **Single-Layer Symbiotic Left Sidebar, Restored Native Agent History & CJK Typography**: Removes the dual-layer `peekNativeSidebar` passthrough toggle and `.mhh-wb-workflow-pill` badges so no hidden overlay layer can ever trap or fragment conversations, strips `detached@*` transient worktrees across all repo-family views, merges Orca-native `agent-session-domain.db` sessions 1:1 with VS Code/CLI transcripts, restores Orca's native Right-Sidebar `Agent Session History` directly below compact collapsible Workflow & File Changes strips, and fixes CJK top-stroke clipping on Right-Sidebar headings.
- **Line-1-First Continuation Envelopes, CLI Project Adoption & Workspace Board Jump-Back**: Places the user's natural-language instruction on Line 1 above `<prior_conversation_context>` so native CLI/IDE indexers never generate `# Conversation Context (...)` titles, adopts workspace-scoped `.db`-only CLI sessions into their owning registered project, deduplicates `git-worktree` vs `folder:` clones on Orca's Workspace Board, surfaces live project conversations on board cards, binds capture-phase 1-click jump-back, and upgrades the in-session Parallel Demand Lanes HUD.
- **Cross-Vendor Conversation Attachment Sync, Center-Workspace `Overview` & Cache Tightening**: Syncs user turn attachments across Antigravity, Codex, and Claude Code into `68x68px` rounded-12px square thumbnail galleries directly above user bubbles, anchors `#mhh-orca-overview-popover` inside the Center Workspace (`#mhh-orca-thread-inspector`), and enforces strict low-memory LRU bounds across all host caches.

## [2.6.0] - 2026-12-22

- **Calm Native Chain-of-Thought & Floating Glass `Overview` Popover**: Replaces bulky boxed live progress banners and unformatted bold reasoning dumps with structured Markdown Chain-of-Thought typography and a whisper-quiet frontier status line across Orca and VS Code. Adds a top-right floating translucent `Overview` popover fusing `Review (+add -del)`, `Files`, `Terminal`, `Papers with Code`, collapsible `Workflow & Tasks`, `Modified Files`, and `Skills & Memory` so panels stay deep, uncluttered, and progressively disclosed.
- **Global `Papers with Code` (`https://paperswithcode.co`) Closed-Loop Deep Read**: Clicking `Deep Read` in AI Briefing, expressing a paper-study intent or attaching a `.pdf` paper in any conversation, or resolving `@paper:<query or path>` over MCP launches `https://paperswithcode.co` directly inside the Center Workspace (Orca embedded browser tab and VS Code Center Simple Browser) while auto-filling and auto-dispatching a 4-stage guided paper + code study prompt to the active session model.
- **Zero-Interruption Typing on Attachment Upload & VSync 60-120fps 3D Pixel Prism**: Preserves live composer `<textarea>` DOM instances, CJK IME composition state, and exact cursor selection across attachment drops/pastes/uploads and background refreshes in both VS Code and Orca, and upgrades the 3D Pixel Prism wave to zero-throttle native VSync (`60fps / 120fps ProMotion`) with 28-level sub-pixel LUT interpolation.
- **Durable Lossless Prompt Queue & In-Session Parallel Demand Orchestrator**: Adds a shared write-ahead disk ledger (`~/.multi-harness-hub/prompt-queues.json`) across VS Code and Orca so rapid-fire follow-up demands submitted while an agent is working never block or get lost across reloads, supporting automatic sequential drain, multi-prompt coalescing, immediate steering, parallel sibling forking, and a live Parallel Project Execution Radar.
- **Canonical Project-Worktree-Session-Subagent Attribution & Zero `Unknown location`**: Strips transient `.orca-preparing` detached Git worktrees, recovers full human prompts from truncated `# Conversation Context (...)` transcripts and attachment preambles, automatically attributes continuation and repo-editing CLI conversations into their owning project in both VS Code and Orca, detects unindexed `brain/*` `SYSTEM_MESSAGE` subagents, and maps any surviving `Unknown location` group headers to their real project name.
- **Sub-Second Cross-Terminal FSEvents Live Sync (`< 250ms`) & Kanban Navigation**: Wires recursive `ProviderRegistry.watch` FSEvents directly into the Orca Prism gateway, fixes CJK top-stroke clipping in Right-Sidebar headings, collapses secondary panels by default, and exits Orca's Kanban board immediately when clicking any conversation.

## [2.5.4] - 2026-12-21

- **Antigravity 2.0 SQLite Trajectory & CoT Support**: Decodes native Antigravity 2.0 `conversations/<uuid>.db` protobuf steps (`USER_INPUT`, `PLANNER_RESPONSE`, reasoning thoughts, and tool calls) with zero external dependencies, deduplicates Codex multi-event reasoning/tool items, coalesces streaming Claude `message.id` turns, and filters internal `<SYSTEM_MESSAGE>` envelopes from user bubbles.
- **Full-Stack Linear Performance & ReDoS Hardening**: Replaces remaining backtracking Markdown table/inline link scanners and URL credential redactors with linear `O(N)` parsers, enforces streaming inflation budgets in Universal Document Diff archives, bounds directory drag traversal (`MAX_FILES`, `MAX_DEPTH`), and adds 5s TTL memoization for verified session file stats.
- **Multiline-Safe Config Sync, Non-Destructive Boot & Security Boundaries**: Preserves multiline TOML arrays and strings when updating `~/.codex/config.toml`, keeps plugin activation non-destructive toward user global rule files unless explicitly triggered, blocks symlink escapes into credential or harness dot-directories across Studio and file tools, and preserves upstream `Set-Cookie` headers in Live Room previews.
- **Orca Lifecycle, RPC Parity & Duplex Voice Polish**: Eliminates `launchd` daemon restart races on plugin activation, forwards project directory identity across workflow actions, unwraps Claude `--include-partial-messages` stream deltas, cleans POSIX CLI process groups on abort/timeout, prevents text-selection drags from triggering file-drop halos, and hardens duplex voice teardown across session switches.

## [2.5.3] - 2026-12-21

- **Seamless Out-of-Coalition Orca Auto-Coupling**: Replaces the in-tree `nohup` relaunch shell (which macOS `launchd` terminated along with `Orca.app`'s application coalition before `open` ran) with a detached `LSBackgroundOnly` `Orca Relauncher.app` managed directly by `launchd`, clears stale `DevToolsActivePort` files, auto-attaches silently on subsequent Dock or auto-update launches with a 60-second circuit breaker, localizes first-time onboarding with the official Orca icon, and adds a 1-click activation button in the right-sidebar panel and status bar.

## [2.5.2] - 2026-12-21

This release delivers the symbiotic **Orca Spatial Workbench** companion plugin (`La5zY/orca-multi-harness-hub`), full-stack cross-IDE synchronization (`VS Code ⇄ Orca`), dynamic Codex account entitlement discovery, and bilingual Marketplace documentation:

- **Symbiotic Orca 3-Column Workbench & Marketplace Package (`manifestVersion: 2`)**: Couples unified Project -> Worktree -> Conversation trees (with 1:1 native Orca icons, 3D Pixel Prism wave, and pure luminous white folder toggle), in-session real-time Chain-of-Thought streaming, split-pane file/diff reader, right-sidebar `Workflow | Briefing` Agent Hub, collapsible Session Files Explorer drawer, duplex voice mode, and 0ms zero-restart teardown without modifying `Orca.app`.
- **Dynamic Codex Entitlement Discovery & In-Place Multi-Vendor Relay**: Automatically discovers entitled models and service tiers from `~/.codex/models_cache.json` and `config.toml`, self-heals unsupported model slugs, retries rejected `-m` flags cleanly without leaving orphaned turns, and streams real-time Chain-of-Thought across Antigravity, Codex, and Claude Code.
- **Chronological Companion Merge & Sub-Second Live CoT Reconciliation**: Interleaves native transcripts and in-place companion turns by monotonic causal timestamps with `O(1)` stat memoization and full signature-reconciled DOM updates.
- **7D Continuity Mergers, Universal Semantic Diff & Zero-Conflict 42-Tool MCP**: Adds SHA-256 provenance-locked conversation/project mergers, pure-Node semantic diffing across `.pptx`/`.docx`/`.xlsx`/`.pdf`/code/CJK prose, consented disk AI ecosystem alignment, and unified standalone `~/.multi-harness-hub/bin/hubMcpServer.cjs` registration across VS Code and Orca.

## [2.5.1] - 2026-12-16

This update includes the 2.5.0 changes below. The 2.5.0 candidate was held before publication.

- Live Room task assignments now send only task fields and an optional author. Local project paths and workflow metadata stay on the sender's machine when assigning a task.

## [2.5.0] - 2026-12-16 (release candidate)

- Open **Squad** in Nexus to assign project roles, bind conversations and save reusable presets. The workflow expands in place only when needed.
- Hand work between Antigravity, Codex and Claude Code. Hub checks the destination and holds uncertain deliveries for review to prevent duplicate sends.
- Enable the optional builder and reviewer loop and set a limit of 1–8 rounds (default 3). Changes to an approved artifact trigger another review. Final release always requires your approval.
- Keep session activity indicators tied to running turns and follow verified project folder moves. Improve recovery after interrupted workflows and attachment drops.

## [2.4.6] - 2026-12-13

- Only running conversations and their projects show activity dots in Agent Sessions. Unread replies and requests for input remain in tooltips.
- Follow verified project folder moves in local Codex sessions, including native resume, handoff and the local catalog. Retry after the writer releases its lock. Stop on conflicting folder identities.
- Run native macOS UI tests only when VS Code is closed, so a test instance cannot leave the working editor marked as running in the background.

## [2.4.5] - 2026-12-13

- Keep running indicators pulsing during renames, selection changes and concurrent work. Reduced motion keeps them steady. Unread replies use a hollow circle and requests for input use a diamond.
- Hover over a grouped conversation's indicator to see which members triggered it.
- Detect new activity in older Codex threads when file notifications are missed. Ignore delayed completion or approval events from a different turn.

## [2.4.4] - 2026-12-13

- Keep Windows path separators intact when copying Antigravity file and folder references containing spaces.
- Reopen the highlighted Agent Sessions conversation in its native Side Chat after a window reload. Background windows wait for focus. A new selection takes priority over a pending restore.
- Keep merged conversations on their continuation target. Skip unavailable chats and never launch a terminal or desktop app during automatic restoration.

## [2.4.3] - 2026-12-13

- After grouping chats, show how many conversations joined and how many files moved. Open **View progress** for recent assistant replies, pinned decisions and the target Git snapshot. Git branches stay unchanged.
- Keep progress accessible in **Memory**. Copy the short handoff only on request. Older groups can show recent reports even when the original move count is unknown.
- Keep a quick click on a title after using a menu or progress button from triggering rename.

## [2.4.2] - 2026-12-13

- Prevent the standalone Conversations folder heading from flashing while Explorer restores a window. Keep the folder available for projectless chats. A real folder with the same name shows its heading when its files load or after two seconds.

## [2.4.1] - 2026-12-13

- Choose an agent directly in the sidebar action menu. Go back with the left arrow or Escape. Review instructions before sending.
- Show one entry per enabled agent. The receiving client controls the model. Keep the current agent first for continuation and offer other agents first for handoff.
- Stop if the selected agent becomes unavailable or Git cannot create the requested worktree. Cancelling a collaboration preserves pending standalone conversations.

## [2.4.0] - 2026-12-13

### Workflows with human checkpoints

- Choose a lead and reviewer in Nexus or propose a dependency graph over MCP. Review the plan before running it in an open, trusted local project. Each project runs one step at a time.
- Review each start and result, or authorize the read-only plan. Codex workspace edits always require separate approval and acceptance. Pause, retry, switch reviewers or request revisions without approving unfinished work.
- See all tasks, including tasks beyond the first four. Unfinished prerequisites block completion. Only a confirmed provider quota error can trigger optional handoff to another approved assistant.

### Files, attachments and navigation

- Follow unambiguous Git renames in trusted workspace roots. Reconnect missing links manually. Keep newly linked files separate from historical outputs after a path is reused. Preview a second cross-project move with its current source.
- Drag a batch or use Explorer multiselect. Hold Option or Alt over the Hub drop target to preview before attaching. Reject remote paths in local attachment commands. Keep clipboard contents when Antigravity accepts the entire batch.
- Browse earlier turns by number, keyboard or wheel. Open the matching local transcript when a native scroll cannot be verified quickly. Avoid long chains of automatic key presses.
- Honor empty worktree link settings. Environment files and Orca sharing now require opt-in. Reject duplicate slide IDs before a presentation is updated.

## [2.3.0] - 2026-12-13

### One shared folder per project

- Expand the actual disk folder inside Agent Sessions. Opening a workspace or previewing a file leaves the project list unchanged. Use **Show or Add as Project…** to register a folder or find a file's project.
- Click a linked folder on a conversation to open it in the system file manager. Only explicit links create these shortcuts inside projects. Edits inherited from other conversations stay in the history.
- Preview selected outputs before moving conversations across projects. Confirm the destinations, skip shared or busy files and keep the originals if saving the new group fails.

### More reliable handoffs

- Keep Git review inside the selected project and respect separate worktrees. Resolve relative Codex edits from the thread's actual working directory.
- Keep turn navigation, activity and Nexus tied to the right conversation. Count attachment-only turns once and exclude background notifications.
- Report partial attachment delivery when the clipboard fails. Preserve native handling of file paths containing a number sign.
- Keep explicit assistant preferences, check local workspace trust for configuration changes and use the installed extension index when registering the MCP server.
- Refresh chats without refetching news. Release inactive folder watchers, avoid duplicate preview reloads and ignore late replies after a panel closes.

## [2.2.1] - 2026-12-13

- Choose projects once in Agent Sessions. Nexus follows that selection, keeps Memory and Terminal available, and gives the Git branch and change totals separate space in narrow layouts.
- Distinguish projects, subprojects and folders with separate icons. Project files show the linked folder. Session files show the filtered working set, including single files. Hover for the path and file source.
- Keep separate projects distinct when names or paths match. Manually linked reference files no longer count as edits or simultaneous work.
- Use the same parent and session project IDs in the sidebar and MCP tools. Verify existing Codex thread assignments across restarts without rewriting the native database.
- Remove a stale offline project from the list after confirmation. Hub checks for linked sessions, nested projects and folders that came back online before changing its registry.
- On macOS, drag PNG, JPEG or WebP images together from Finder directly into the Codex composer for native previews. Mixed batches and the Hub picker continue to use file references.

## [2.2.0] - 2026-12-13

- Show each project root once. Expand **Files** for its contents. Registered subprojects keep their own headings without a duplicate folder in the parent tree.
- Rename projects inline with **F2**. The **Files** menu now stays open when clicked and asks for confirmation before renaming a linked folder on disk.
- Link files or folders to a session without moving the originals. Linked folders follow new children, respect exclusions, and show a notice when the preview is incomplete.
- Studio checks the last exported content before saving. If another document or an editor changed the destination, compare it or choose another path. Stale task cards cannot resend a pending assignment.
- Live Room shares deliverables independently. Replacing a task board or shared memory requires an explicit request with the current room revision.
- File pickers and drops verify the native chat throughout delivery. Codex turn navigation resumes tracking new database entries after a rollback.
- Merged history checks message ownership and visibility, and refreshes archived sources. Edited memory entries are checked again for conflicts before copying.
- Keep selection on a renamed project and refresh linked files across windows even when the original conversation log has not changed.
- Discard callbacks from a closed Side Chat and reject actions from stale merged history or memory views.
- Protect user MCP settings during upgrades. Preserve unrelated TOML examples and array tables, skip identical writes and report configurations that cannot be merged safely.
- Retry a Studio save after a failed metadata commit on Windows. Protect files replaced during a save even when their text is identical.
- Pick up macOS file drags that announce their file types late, including the next drop after cancellation.
- Drag conversations between projects and providers to merge histories. The drop target stays the native chat for future messages. Source projects retain a link, and activity stays with its original project.
- Open **Memory · N** to review local excerpts, compare sources, resolve conflicts and manage personal notes. Memory is created on demand for groups only. It never updates project memory or sends messages to a provider.
- Use **Files · N** to filter the existing project tree to one conversation. Click it again or choose **All files** to clear the filter without switching chats.
- Restore individual conversations or dissolve a group. Manual notes and edits can be saved locally before dissolution. Concurrent changes require a refresh.

## [2.1.1] - 2026-12-12

- Studio follows documents, slides and canvases when their project moves. Reusing the old directory for another project no longer sends edits to its copy. Explicit exports outside the project keep their destination.
- Codex opens conversations in the originating editor window, including VS Code Insiders. Stale navigation stops when you switch windows.
- Setup now checks the installed Liquid Glass stylesheet and offers Claude’s new look when available. Hub leaves your appearance settings alone before you opt in. Setup & Environment Check reports SQLite availability and Linux turn navigation requirements.

- Drag files directly from Finder into an open Codex Side Chat on macOS with Liquid Glass. The new `harnessHub.finderFileDrops` setting controls automatic detection. The receiver checks the target again before sending file references and reports a detected chat switch.
- Drop files onto a provider icon in Agent Sessions. File imports preserve same-name documents, distinguish missing data from empty files and report partial failures. When a browser supplies a file and a matching name, Hub checks the bytes before reusing a local path.
- Crossing Agent Sessions or Nexus with local files prepares the Side Chat drop target. If the receiving pane misses a Hub drag, a retry action lets you choose whether to send it. Dropping on a project in a short Explorer pane keeps the file in that project.
- With Liquid Glass and Claude Code’s new look, the Side Chat toolbar hides the duplicate Session History action and keeps New Session. Background Claude tasks leave the current chat in place. Renaming, archiving or deleting a chat no longer reloads unrelated Webviews.
- Codex turn jumps on macOS skip redundant accessibility scans. The clicked dot shows a pending state immediately and the ring moves after confirmation.
- The turn rail uses the magnified dot position for the caption and the click. Codex navigation handles Chinese marker labels, delayed content and short final turns.
- On macOS, Hub can reconnect moved folders on the internal Data volume by matching the folder identity inside your home directory. Unavailable projects keep their names and show Offline.
- Named projects without folders keep their own tasks, artifacts and notes. Changes from an outdated dashboard are rejected. Pinned Markdown examples survive refreshes.
- A manual row selection stays independent of background activity and the native conversation used for turn navigation. Marking all recent conversations read now covers all three providers at their maximum settings.
- Codex uses its configured model. Dispatch waits for the matching thread and turn, leaves the current chat in place for background tasks and avoids resending after a lost receipt.

- Git review reads bounded snapshots of untracked files. Codex detects replaced window logs, including a replacement with the previous file size and modification time.
- The sidebar, Nexus and conversation rail check the origin of incoming UI messages. Native turn navigation keeps request data separate from the operating system script and checks the foreground before sending each key.
- Old project directories are discovered from ownership records. The Hub preserves ambiguous copies for review. Feed excerpts, project notes and file summaries handle incomplete markup and preserve literal code examples.
- Local handoff and Live Room sharing validate the selected communication files and project records. Invalid registrations or share requests leave existing records intact.

## [2.1.0] - 2026-12-11

- The Side Chat turn rail picks up new messages while a conversation is open. Codex reconciles native history with the live log, keeps the same turn selected when late replies arrive, and shows checkpoints for long conversations. The turn picker lists the full history.
- Claude Code and Antigravity stop stepping when the active native chat or window changes. An out-of-range jump keeps its previous marker, and a delivered command is distinguished from a verified viewport.
- Project task dispatch now reserves a task across windows before sending it. Late receipts preserve completed tasks. The dashboard only shows the selected project's collaboration room.
- Multiple windows preserve unread timestamps, dedicated conversation IDs and concurrent project memory updates. Closing an HTML preview during startup releases its port. Timed-out peer reviews release their child process and return a short diagnostic.
- Ephemeral peer answers open as read-only Markdown in the current window. Task receipts distinguish accepted work, a prepared draft, and a copy to the clipboard. Webviews render project and task labels as text.
- Windows waits for the owned Codex process to close after a failed handoff. Concurrent file creation preserves the existing file, and project, annotation and settings writers check the latest stored values.
- New project memory folders use the exact filesystem path and a full SHA-256 identifier. Verified legacy folders stay in place. The Hub shows a recovery location when old records do not identify their project.
- Agent Sessions, Nexus, native session files, telemetry, Git and process management now have separate, explicitly named modules. The repository includes a feature verification table and a process lifecycle guide.

## [2.0.21] - 2026-12-10

- The Side Chat turn rail keeps the turn you pressed while its dots animate. Dragging still selects the dot at the release position.
- Codex turn navigation now checks the native pane independently of the Hub's workspace filter. On macOS it can locate a message in the native transcript and verify that it entered the viewport, including while other threads are running. A changed session or an unconfirmed jump leaves the previous marker in place.
- Selecting a turn after manually scrolling or reopening a Codex thread starts from the actual view. Long keyboard navigation can be cancelled, and the rail distinguishes key delivery from a verified arrival.

## [2.0.20] - 2026-12-10

- Clicking a grouped conversation resumes the target native chat directly from Agent Sessions, Nexus or search. Choose **View Merged History** in the conversation menu to open the read-only timeline.
- Completing a history merge keeps you in the current view.
- Rapid clicks open the most recently selected conversation in the originating window. If the group target was archived or removed, a surviving source can still be opened directly. Refreshing a busy history reader picks up newly appended messages.
- Project removal counts native conversations and checks membership again after confirmation. An interrupted removal preserves a conversation that resumed writing. Project and attachment updates preserve unreadable metadata for recovery.
- Concurrent history-group writes retry transient file-sharing errors on Windows. Live Room status returns room metadata, and local administrative credentials are kept out of status results and process arguments.

## [2.0.19] - 2026-12-10

- Click a conversation to select it in the Hub. Each running session has its own activity light. Background updates and native focus probes preserve the last clicked row. The turn rail and chat controls track the conversation open in Side Chat.
- **Merge Histories…** groups readable Codex, Claude Code and Antigravity histories under one sidebar entry. Browse messages by source and time, refresh to see new turns and continue in the chosen native thread. Ungrouping restores the separate entries.
- Delayed project launches and handoffs preserve manual session assignments across windows.
- Removed the duplicate attachment picker from Tools. The native composer, file drag and drop and the attachment shortcut remain available.

## [2.0.18] - 2026-12-10

- Removed the token totals from the sidebar Tools menu and its maintenance entry. The Nexus dashboard continues to show daily and weekly usage and the breakdown by harness.

## [2.0.17] - 2026-12-10

- The sidebar pulses while a session is working. Waiting for input and unread replies have static indicators. Git changes in an empty project no longer light up its activity indicator.
- Drag a project header onto another project or its materials folder to move the whole folder there. You can also open the project menu and choose **Move Project Folder into Another Project…**. The project keeps its sessions and files. The move stops if the destination name is taken or the folders are on different volumes.
- Projects on the macOS Data volume retain their session assignments when the device number changes after reboot.

## [2.0.16] - 2026-12-10

- Moving or renaming a replacement folder at an offline project's previous path now preserves the original project's identity, aliases and shared memory.
- Codex Side Chat handoffs stop before dispatch when the selected project folder disappears during activation.
- Session cleanup validates native log paths before sending files to Trash. The test suite now uses a temporary user profile for local commits, builds and CI.

## [2.0.15] - 2026-12-10

- Projects added in a model workspace or from the sidebar share one local folder catalog. Empty workspaces expose the add button, and selecting a folder opens its file tree.
- The catalog tracks folder identity through local renames and retains session assignments. The project menu includes separate actions for editing its display name and renaming its folder on disk.
- Fixed session cleanup and partial failure reporting, Codex handoff deadlines, workspace trust checks, read-only previews, and the install and packaging checks.

## [2.0.14] - 2026-12-10

- Codex handoffs can resume a named thread and remember its task across model switches. The new `hub_handoff_to_codex` MCP tool routes to a matching open workspace window and returns a dispatch receipt.
- Ordinary test runs skip the separate VS Code window used to capture the Explorer DOM. CI explicitly enables the live capture.

## [2.0.13] - 2026-12-10

### Changed
- **Unified Context-Menu Convergence (Agent-Native `/side`)**:
  - Removed all duplicate manual `Ask Side Question (/side)` entries from Project, Session, Folder, and File right-click context menus so human conversations route cleanly through native Side Chat panels while ephemeral zero-pollution `/side` consultations run invisibly through the built-in `hub_ask_peer_agent` MCP tool.
- **100% Zero-Blend OEM Brand Icon Opacity (Including Drag State)**:
  - Locked `.proj-harnesses`, `hub-active-icon-glow`, `.dr-vendors`, and `.dragging-row` brand icons to `opacity: 1` across resting, hover, drag, and active animation midpoint states so OEM brand SVGs never alpha-blend with underlying surfaces.
- **Multi-Layer Automated Anti-Regression Defense**:
  - Added live VS Code Explorer DOM + Chromium computed-style regression testing (`test/rendered.test.js`), unified managed `glass.css` import sync (`src/core/glassImports.js`), staged-index Git `pre-commit` verification (`.githooks/pre-commit`), and mandatory pre-package / CI rendered gates.

### Fixed
- **Context-Scoped Explorer `> Conversations` Scratch Header Suppression Across VS Code 1.133+ / 1.150+**:
  - Scoped `themes/glass.css` scratch-header hiding via a native `harnessHub.isStandaloneWorkspace` toolbar marker across `.pane-header`, `h3.title`, and legacy `.icon` structures (while preserving any real user project named `Conversations`), and unified external `vscode_vibrancy.imports` syncing before Electron `out/main.js` bundling.
- **Antigravity Native Attachment, Resilient Fallback & Panel Focus Alignment**:
  - Updated `attachFilesToSideChat` so native `antigravity.addFileToChat` file-chip injection, `@path` clipboard copy, and `antigravity.panel.focus` execute with independent fault tolerance and accurate mixed file/folder counts.

## [2.0.12] - 2026-12-10

### Changed
- **Theme-Invariant OEM Factory Brand Icons Across All Surfaces**:
  - Replaced `fill="currentColor"` theme-tinted model glyphs across `Agent Sessions` (filter chips, `+` New Chat popover, Project participating-model badges, Session rows, context menus) and `Nexus × Briefing` (Active Stage badges, Parallel Flow pills, Handoff buttons, Project Dock, Deep-Read selector) with **100% authentic OEM factory brand colors**: Google Antigravity's official **4-color spectral gradient `A`** (unique per-instance SVG gradient IDs, immune to duplicate `<defs>` or hidden-container bugs), OpenAI Codex / ChatGPT's signature **`#10A37F` Emerald Blossom**, and Anthropic Claude Code's official **`#D97757` Terracotta Starburst**.
  - Active flowing pixel-prism rows and collaborative Project headers now preserve the exact OEM icon colors untouched over a soft crystal separator halo instead of overriding icon fills to white or purple.
- **Streamlined Global `≡` (`Tools`) Menu**:
  - Focused the top-right `≡` menu on core global actions (`Nexus Dashboard & AI Briefing`, honest `Copy @File Mentions for Antigravity…` / `Attach Files to <Model> Side Chat…`, `Sync MCP & Global Rules`, conditional `Mark All Read (N)`, and `Environment & Maintenance` with integrated session refresh and orphan cleanup), eliminating 6 redundant items that duplicated per-Project context menus, the right-edge Turn Rail, or agent-native MCP tools.

### Fixed
- **Global Codex Deep Audit Hardening (Security, Cross-Process Atomicity, Concurrency & UI Performance)**:
  - **Deletion & Filesystem Boundaries**: Enforced `isSafeSessionId` and `isStrictSubpath` across `AntigravityProvider`, `CodexProvider`, `ClaudeProvider`, and `fileTreeSync`; verified `(dev, ino)` identity on case-only renames; blocked external directory symlink escapes on file creation and untracked Git diff previews; protected dominant-repo rehomed Claude transcripts during Project deletion; prevented `reconcileDeletedCatalogSessions` from treating `archived = 1` Codex threads as deleted orphans; and blocked moving a Project root outside itself via drag-and-drop.
  - **Cross-Process Atomic Locking & Multi-Window Isolation**: Added stale-recovering file locks and symlink-preserving atomic writes (`withFileLockSync` + `atomicWriteTextSync`) across `path-remaps.json`, `project-topology.json`, `session-extra-files.json`, `worktree-placements.json`, `SHARED_MEMORY.md`, Studio/Task-DAG stores, `claude-annotations.json`, `session_index.jsonl`, `.codex-global-state.json`, and Live Room stores; isolated concurrent `/side` answers, multi-session CLI terminals, and per-project Live Room bindings across windows; restricted Claude `/side` to read-only CLI tools (`--tools Read,Grep,Glob`) without silent cross-vendor fallback on explicit targets.
  - **LAN Room, HTML Preview, RSS & Deploy Hardening**: Isolated Live Room localhost port previews onto derived one-way preview tokens and `/preview/<roomId>/` cookies while requiring explicit token headers on mutating room `POST` APIs; gated scripted HTML preview navigation behind modal confirmation; added DNS-resolved private-IP checks across HTTP redirects in `newsFeed.js`; enforced VS Code Restricted Mode trust checks on worktree creation; switched `deploy.js` `out/main.js` updates and `package-vsix.js` builds to atomic temp-file replacement with Hub-namespaced `.mhh-bak.` rotation.
  - **Frontend Performance & Interaction Polish**: Lazy-rendered collapsed Project session trees on demand, auto-slept the 60fps Pixel-Prism `rAF` loop whenever all prism canvases scroll offscreen (waking instantly on scroll), fixed double-click title rename vs. single-click session open, guarded keyboard `Enter`/`Space` on child action buttons, and preserved post-mount Codex session launch intents.

## [2.0.11] - 2026-12-10

### Fixed
- **Persistent Model Icons & Status Indicators on Hover / Click (Zero Disappearing Badges)**:
  - Removed the hover/focus rules that hid participating Project model badges (`.proj-harnesses`: Antigravity, Codex, Claude Code), Project dirty indicators (`.proj-dirty-dot`), and Session activity dots (`.status-dot`) when hovering or clicking a Project or Session row.
  - Project rows now yield only the rightmost count pill (`padding-right: 43px`) on hover so `[+]` and `[⋯]` appear cleanly beside the glowing model icons without overlap or vertical reflow; Session activity dots smoothly shift `23px` left of `[⋯]` on hover; removed sticky `:focus-within` action triggers so clicking a row and moving the pointer away immediately restores its clean resting layout.
  - Illuminated `[+]` and `[⋯]` hover action buttons (`.mini-act`) in crisp pure white (`#ffffff`) on translucent dark micro-wafers over active session and collaborative Project right-hand deep prism nozzles.
- **Permanent Multi-Root & Tombstone Deletion for Antigravity / CLI Conversations (No Self-Resurrection)**:
  - Fixed a cross-root re-indexing bug where deleting an Antigravity conversation created under a secondary `app_data_dir` (such as `antigravity-cli`) via `ConversationService/DeleteConversation` only removed the summary row from `~/.gemini/antigravity/conversation_summaries.db`, allowing `~/.gemini/antigravity-cli/conversations/<id>.db` to be re-indexed back into `CONVERSATIONS` seconds later.
  - `AntigravityProvider.deleteSession` now discovers all participating `~/.gemini/antigravity*` roots (`app_data_dir`), invokes CLI cleanup per secondary `app_data_dir`, purges `conversation_summaries`, `conversations_fts`, `conversation_parents`, `conversations/<id>.{db,pb,json}`, `brain/<id>`, `annotations/<id>.pbtxt`, and stale `presence/<id>.lock` across every root, and records a persistent deletion tombstone (`~/.multi-harness-hub/deleted-antigravity-sessions.json`) so background indexers can never resurrect a deleted conversation.

## [2.0.10] - 2026-12-10

### Changed
- **Silky 60fps Rocket-Plume Fluidity (Eliminated Unfocused Webview 12fps Throttle & Binary Pop-In)**:
  - Removed the `!document.hasFocus()` `84ms` (`12fps`) / `33ms` (`20–30fps` uneven v-sync) frame-loop throttle inside the sidebar Webview iframe so the active session and collaborative Project highlights run at a locked, buttery-smooth **60fps** (`~0.45–0.65 ms/frame`) even while typing in the Right Side Chat or Center Editor, pausing only when `document.hidden` or `reduceMotion` is active.
  - Replaced binary spark thresholds and hard opacity floor jumps (`aMin = 0.38`) with smooth Hermite (`smoothstep`) advection and a 14-step eased alpha ramp (`PRISM_ALPHA_LEVELS = 14`, `aMin = 0.08..0.10 -> 0.96`), eliminating single-frame pixel blink/pop-in.
- **Denser, Slightly Larger Shattered-Prism 3D Pixels**:
  - Scaled each `2x` Retina prism shard tier up by `+1` device pixel (`3px / 4px / 5px / 6px` multi-shape shards on a compact `5–6px` micro-fractured lattice) and increased active wave coverage from `~42%` to **`~76%–84%`** (`baseThresh = 0.25 / 0.27`), eliminating sparse empty gaps while preserving undulating rocket-plume billows and `1px` jewel bevel seams.
- **Luminous Self-Glowing Active Icons & High-Contrast Right-Nozzle Indicators**:
  - Added semantic luminescence (`hub-active-icon-glow`) to active session model icons (`.session-item.active .sess-icon`) and collaborative Project right-side model badges (`.project-header.is-collab-project .proj-h-ic`): incandescent `#ffffff` vector cores with dual-layer sapphire / emerald / amethyst neon coronas over deep color nozzles, jewel-lit high-contrast halos over daylight white crystal, and crisp glowing white status dots & timestamps on right-hand deep accent nozzles.

## [2.0.9] - 2026-12-10

### Changed
- **Right-to-Left Solid Gradient + Rocket-Plume Shattered-Prism 3D Pixel Highlight**:
  - Replaced diagonal plane-wave and radial conic-fan patterns on active conversation cards and multi-agent Project headers with a **solid horizontal Right-to-Left (`270deg`) gradient** (`Deep Accent → Soft Crystal → Pure White`: Sapphire Blue for Antigravity, Jade Emerald for Codex / ChatGPT, Ultra Amethyst for Claude Code, and a live participating-only color blend for collaborative Projects).
  - Upgraded the `2x` Retina canvas engine to **rocket-plume Right-to-Left (`←`) fluid dynamics** with **shattered-prism 3D pixel granularity**: a high-energy right-edge nozzle core expanding leftward via domain-warped 2D Murmur3 isotropic turbulent billows (zero diagonal stripe artifacts), multi-scale fractured prism chips (`sparkTile`, `smallTile`, `midTile`, rectangular `sw × sh` shards, and `crestTile` 3D raised blocks with `±1` device-pixel shatter jitter and `±2`-step facet refraction), top-left specular bevels, and bottom-right 3D extrusion at `~0.4–0.6 ms/frame`.

### Fixed
- **Permanent Fix for Codex Standalone No-Folder Chat (`"Unable to send message — Please open a folder or workspace to continue"`) Without Explorer Clutter**:
  - Restored automatic neutral `~/.multi-harness-hub/Conversations` single-folder mounting (`ensureStandaloneWorkspaceMounted`, configurable via `harnessHub.autoMountStandaloneWorkspace`) when VS Code starts with zero open folders or launches a standalone Codex chat, satisfying OpenAI Codex's VS Code extension requirement (`canUseProjectlessThreads: false`) while automatically pruning the scratch folder whenever a real project folder is added in a multi-root workspace.
  - Fixed `themes/glass.css` (`hub-standalone-explorer-hide-v1`) to match VS Code `ExplorerView`'s exact unlocalized `.pane-header > .icon[aria-label="Conversations" i]` DOM node in both collapsed (`>`) and expanded (`v`) states (and hide any stray split-view sash), completely eliminating the redundant `> Conversations` folder header above `Agent Sessions` while keeping all standalone chats strictly inside `CONVERSATIONS` across `AntigravityProvider`, `CodexProvider`, `ClaudeProvider`, and `ProviderRegistry`.

## [2.0.8] - 2026-12-10

### Fixed
- **Full-Strip Crystal-Clear 3D Pixel-Prism Wave (Eliminated Milky Haze & Perimeter-Only Ring)**:
  - Removed the interior sanctuary hole and spatial alpha fade-out so the flowing 3D micro-pixel lattice renders uniformly across the entire active session card and collaborative Project row (`x = 0..w, y = 0..h`) rather than only around the outer rim.
  - Eliminated all milky/foggy visual layers across both `Liquid Glass Light` and `Liquid Glass Dark`: stripped full-card background gradient washes, diagonal sheen sweeps, external gray drop-shadow squares that bled into inter-pixel gaps, and CSS layer opacity washing on idle collaborative projects.
  - Upgraded the device-pixel renderer to a 3-tier swelling & rising micro-facet wave (`smallTile -> tile -> crestTile` with overhead `1px` jewel bevels and pure untouched transparent glass between every pixel), preserving crisp AAA text legibility and sub-millisecond frame times (`~0.5–0.8 ms/frame`).

## [2.0.7] - 2026-12-10

### Changed
- **Live Collaborative Project Colors**: Multi-agent Project headers now render exactly the colors of the agents that participate, recomputed on every refresh. Antigravity + Codex flows blue and green, Antigravity + Claude Code flows blue and purple, Codex + Claude Code flows green and purple, and all three flow blue, green and purple. The pixel relief, the rotating 1px shard rim, the glass tint, and the active icon/count accents all follow the live participant set (no more fixed rainbow with pink and amber).

## [2.0.6] - 2026-12-10

### Fixed
- **No More White Slabs or Black Bars on Active Rows**: Active sessions and focused projects previously painted a near-opaque white fill (Light) or near-opaque navy fill (Dark) plus a `backdrop-filter` that can composite dark inside VS Code webviews, breaking the Liquid Glass translucency. They now use a faint model-tinted glass wash with a thin accent edge, so the frosted sidebar shows through in both themes.
- **Cleaner Pixel Relief Colors**: Light-theme highlight bevels use pale model tints instead of pure white, the white sheen band is now a faint color sweep, dark-theme pixels use brighter luminous tones with softer relief shadows, and heavy text halos were removed.

## [2.0.5] - 2026-12-10

### Fixed
- **Project Row Hover Actions Layout Regression**: A v2.0.4 stacking rule (`.project-header > *`) outranked `.proj-actions { position: absolute }`, pushing every project's hover `+` / `⋯` buttons into the text flow. The rule now excludes `.proj-actions`, restoring the zero-reflow floating actions.
- **Blank-Frame Flicker on List Refresh**: Active session and collaborative project prism canvases are now reused across sidebar re-renders and painted synchronously on first mount, so background state pushes never flash an empty card.

### Changed
- **Faster, Crisper Pixel-Prism Engine**: Rewrote the embossed pixel renderer to snap every tile to whole device pixels, cache per-canvas grid geometry, quantize colors into a pre-built lookup table, and batch same-color pixels into a single fill (about 0.2–0.6 ms per frame for all visible prisms). The loop drops to ~12 fps when the window is unfocused, stops when hidden, and honors both `prefers-reduced-motion` and VS Code's `workbench.reduceMotion`.
- **Calmer, More Legible Relief**: Pixels now concentrate in a flowing perimeter band with a faint interior shimmer, keeping model icons, titles, metadata, status dots, and count badges fully legible in both Liquid Glass themes. README showcase plates were regenerated to match.

## [2.0.4] - 2026-12-10

### Added
- **Semantic 4-Colorway 3D Embossed Pixel-Prism Relief**: Upgraded active conversation cards and multi-agent collaborative Project headers in `Agent Sessions` to a viewport-culled `2.3px` 3D embossed micro-pixel crystal lattice (top-left specular bevels, sub-pixel drop shadows, 18-segment micro-faceted rotating `1px` perimeter rings, and a calm text-reading sanctuary) tailored by agent identity — **Sapphire Blue** for **Antigravity**, **Jade Emerald Green** for **Codex / ChatGPT**, **Ultra Amethyst Purple** for **Claude Code**, and **Polychromatic Spectrum** for collaborative **Projects** involving two or more model families across both `Liquid Glass Dark` and `Liquid Glass Light`.
- **Product Showcase, Design Philosophy & System Architecture Plates**: Added `2x` Retina workbench overview, tactile design-grammar comparison, and 3-layer system architecture blueprint plates (`docs/assets/`) along with a dedicated **Design Philosophy** guide across GitHub and VS Code Marketplace documentation.

## [2.0.3] - 2026-12-10

### Added
- **Flowing Prismatic Ultra-Shard Active Session Highlight**: Styled the active conversation card (`.session-item.active`) in `Agent Sessions` with a segmented rotating `1px` prismatic crystal border ring (`@property --hub-ultra-angle`) and five counter-drifting multi-angle polygonal glass facets inspired by Claude Code's `Fable` / `Ultra` thinking-effort aesthetic, tailored for both `Liquid Glass Dark` and `Liquid Glass Light` with full `prefers-reduced-motion` support.

### Fixed
- **Zero-Flicker Session Switching (Eliminated `Target -> Previous -> Target` Bounce)**:
  - Fixed `AntigravityProvider.detectFocusedSession`, `ClaudeProvider.detectFocusedSession`, and `detectActiveSideChatHarness` treating unrelated `state.vscdb-wal` writes (such as the sidebar Webview's own `vscode.setState()` persistence ~140ms after a click) as fresh Side Chat focus timestamps for the previously open conversation or harness panel.
  - Added end-to-end `runWithSessionLaunchLock` protection across Left `Agent Sessions`, Center `Nexus`, `Omni-Search`, and `SideChatTurnRailProvider` so neither active harness selection nor left-tree highlight can bounce back to the previous conversation while a Side Chat switch is in flight, automatically unlocking as soon as the target conversation mounts.
  - Updated `AntigravityProvider.launchInExtension` and `CodexProvider.launchInExtension` to dispatch the target `sessionId` route directly before focusing the container, avoiding briefly painting the previous thread in the Right Side Chat pane.

## [2.0.2] - 2026-12-10

### Fixed
- **Left `Agent Sessions` Scroll Sovereignty (Zero Auto-Yank)**: Eliminated the background focus ping-pong between `WelcomePanelController`, `SessionsViewProvider`, and `CodexProvider` that repeatedly scrolled the left sidebar back to the currently open conversation when users scrolled upward through long `PROJECTS` and `CONVERSATIONS` lists, and added explicit user-scroll and pointer-hover guards in the sidebar Webview.
- **Clean Native `Explorer` Layout Without Synthetic `> Conversations` Folder Pane**: Removed automatic workspace-folder hijacking onto `~/.multi-harness-hub/Conversations` (and automatically closes legacy single-folder `Conversations` mounts on reload) so VS Code's native Explorer never renders a redundant `> Conversations` folder accordion above `Agent Sessions`, while keeping `PROJECTS` and `CONVERSATIONS` cleanly separated inside `Agent Sessions`.
- **Fast-Drag Side Chat Dropzone & Center Editor File Drops**: Added a `360ms` IPC resize grace window on the Side Chat attachment dropzone to prevent premature `dragleave` collapse during fast Finder/Explorer drags, pre-expanded the dropzone when dragging file chips from Center `Nexus`, scoped `glass.css` Webview pointer-event overrides strictly to sidebar `WebviewView`s so dragging files onto the Center Editor opens tabs normally, and shrunk post-jump Turn Rail focus blur immediately so it never blocks Side Chat scrolling.
- **Standalone vs. Project Isolation & Safe Teardown**: Prevented unsent standalone `+` clicks from re-homing subsequent Project/DAG launches, preserved original working directories for standalone Claude Code CLI `--resume`, isolated standalone and persistent `AI Briefing Deep Read` threads from overwriting project `SHARED_MEMORY.md`, hardened monorepo sub-project `collectGitDiff` and orphaned session cleanup, and expanded `--uninstall` to strip bundled `glass.css` from Electron `out/main.js`.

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
