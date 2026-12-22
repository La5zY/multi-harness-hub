# Multi-Harness Hub for Orca (`Orca Prism` + `orca-plugin`)

Lossless deep workbench coupling (`orca/prism/`, identical CDP optical architecture to `Antigravity Prism.app` — **0 bytes modified inside `/Applications/Orca.app`**) paired with a native `trusted-worker` Orca plugin (`orca/host/`, `manifestVersion: 2`, `pluginApi: 1`).

Shares the exact same `~/.multi-harness-hub` curated project hierarchy, aliases, merged session groups, task DAGs, `SHARED_MEMORY.md`, and 42-tool MCP server as VS Code while coupling directly into Orca's native workbench positions:

1. **Orca Native Left Sidebar (`[data-sidebar-content-shell]`)**:
   - Mounts Multi-Harness Hub's **Agent Sessions** directly into Orca's primary left sidebar (`PROJECTS` with parent/child nesting + clean `CONVERSATIONS`, 3D Pixel Prism surging wave `canvas.pixel-prism-canvas`, OEM 4-color Antigravity / `#10A37F` Codex / `#D97757` Claude icons, `Memory · N` Merged Memory capsules, live expandable disk file tree with Git badges, and inline `F2` rename).
   - Preserves Orca's native sidebar drag-resize handle and `⌘B` collapse toggle, with a bottom-right `⇄ Orca Bots` capsule (`⌥⌘B`) to peek at stock Orca `Bots / Worktrees` in 0ms without touching React's DOM nodes.
2. **Orca Topbar & Wide Center Stage (`[data-app-page-column]`)**:
   - Docks a frosted Liquid Glass `[● Nexus 2/2 | Briefing]` pill in Orca's top window bar (`⌥⌘H`).
   - Clicking `Nexus` or `Briefing` unfolds the full **Nexus & Workflow** visual stage board (with temporary in-place step reassignment across Antigravity, Codex, and Claude + 1-click dispatch to live Orca terminal panes) and **Global AI Briefing** (`Still waters run deep.`) across Orca's wide Center Stage, and auto-reveals Orca's live Chat / Terminal / Code Editor whenever you select a project, conversation, terminal, or file in the Left Sidebar.
   - Retains the optional Right-Sidebar `Nexus & Workflow` plugin panel for side-by-side split view (without any duplicate right-sidebar `Agent Sessions` panel).
3. **Full-Window Frosted Liquid Glass Modals & Home Subagent Noise Filter**:
   - Renders `Quick Switch (⌥⌘P)`, `Merged Memory`, `SHARED_MEMORY.md`, and workflow dispatch modals centered at full width across Orca's main window.
   - Non-destructively hides internal `nesting_depth > 0` `invoke_subagent` child transcripts (`Unknown location` clutter) on Orca's native Home history list.
4. **Standalone 42-tool MCP server (`mcp/hubMcpServer.cjs`) & Liquid Glass Dark / Light themes**:
   - Registers `harness-hub` in Orca's `mcp-servers/.orca/bot-tools.json` and syncs coordinated Liquid Glass UI & terminal themes with `<html class="light|dark">`.

## Deploy & Launch

```sh
npm run deploy:orca
```

This builds the Orca plugin bundle into `~/.multi-harness-hub/orca-plugin-bundle`, starts the persistent local `orca/prism/orcaPrismDaemon.js` watcher (`127.0.0.1` token-authenticated loopback), and installs **`~/Documents/Orca/Orca Prism.app`** alongside `Antigravity Prism.app`.

- Double-click **`Orca Prism.app`** to launch (or gracefully relaunch) `/Applications/Orca.app` with `--remote-debugging-port=0` so Left Sidebar & Center Stage coupling attach automatically.
- Diagnostics & teardown:
  ```sh
  node orca/prism/installOrcaPrism.js --status
  node orca/prism/installOrcaPrism.js --remove
  ```

## Build & verify

```sh
npm run build:orca   # Rebuild orca-plugin/main.mjs, mcp/hubMcpServer.cjs, catalog, manifests & themes
npm run check:orca   # Verify all committed Orca artifacts match a fresh build
```
