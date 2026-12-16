# Multi-Harness Hub

**Keep one project moving across Codex, Claude Code and Antigravity in VS Code.**

See which assistants are working, browse the files they share and take the next step with the decisions from earlier chats in view.

[Install in VS Code](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) · [Open VSX](https://open-vsx.org/extension/open-harness/multi-harness-hub) · [Download VSIX](https://github.com/La5zY/multi-harness-hub/releases/latest) · [Simplified Chinese](https://github.com/La5zY/multi-harness-hub/blob/main/docs/README.zh-CN.md)

![VS Code showing the Atlas project, three assistant conversations, the shared disk folder and Nexus activity](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/workbench-overview.png)

*Atlas is a sample search app. Codex works on ranking, Claude Code tests empty results and Antigravity writes the guide. Both screenshots use sample sessions in VS Code.*

## Try it on one project

1. Install the extension in desktop VS Code 1.96 or later. Install and sign in to the assistant you use. You can start with just one.
2. Open a trusted local folder. Run **Harness Hub: Setup & Environment Check** in the Command Palette to check available integrations.
3. Open **Explorer → Agent Sessions**. Select a conversation to resume it in its native chat. Reloading the window reopens the highlighted conversation in Side Chat. Pulsing dots show activity in other conversations too.
4. Right-click a folder in Explorer and choose **Harness Hub: Show or Add as Project…**. Drag a conversation onto the project to group its work there.

Prefer the terminal? Run `code --install-extension open-harness.multi-harness-hub`. To install a downloaded VSIX, choose **Extensions → … → Install from VSIX…**.

## One folder for the whole team

Expand **atlas-search** in the sidebar to browse the live project folder. All three conversations share that tree. Rename the project label in Hub and the folder keeps its name on disk. Opening a workspace or previewing a file leaves your project list alone.

When Hub recognizes a moved project folder, it checks the disk identity before updating local Codex sessions. If a conversation is still open for writing, close it and reopen it through Agent Sessions. Hub checks the native directory and local catalog before continuing. It leaves archived conversations, subagents and original chat history alone.

Claude also needs a set of test queries from another folder. Choose **Link Files / Folders to Session…** on its conversation. Click **Samples ↗** to open the location in Finder or your system file manager. That link stays on the conversation. A standalone chat can also take you to its recorded output folders.

## Continue where another assistant left off

Drag a conversation onto the one you want to continue. Click the title to resume the target in its native chat. Use **View Merged History** to read both histories.

Choose **View progress** after a merge or open **Progress** on the conversation row. The same panel stays available under **Memory**. It shows how many chats joined and files moved, excerpts from recent assistant replies and pinned notes. Check the target Git snapshot separately. Grouping never merges branches or commits code. **Copy progress** puts the short handoff on your clipboard for you to review before sending.

![Merged memory for the ranking change with decisions and tasks attributed to Codex and Claude](https://raw.githubusercontent.com/La5zY/multi-harness-hub/main/docs/assets/session-memory.png)

In Atlas, Claude spotted that hidden products should be excluded before ranking. Pin that decision and use **Copy group context** to bring it to the next chat.

Open **…** on a conversation and choose **Continue Work**, **Hand Off Session** or **Isolated Worktree** (Git only). Pick an agent in the same menu. Use **←** or **Esc** to go back. Add optional instructions in the confirmation field, then press **Enter** to start or **Esc** to cancel. Each agent uses its own model settings.

- **History stays intact.** Grouping keeps both original threads and their native message histories. Group notes stay separate from project memory.
- **You choose what moves.** For a cross-project move, review eligible outputs, their destinations and any name changes before confirming. Files you skip stay in place. Dissolving a group leaves completed disk moves in place.
- **Assistants keep their own accounts.** Their models, quotas, permissions and attachment support still come from each provider.

### OpenAI Skydive · Manual

1. On a merged conversation, open **Progress** or **Memory**. Under **Latest progress**, choose **Review handoff…**. Edit the task and remove sensitive details. The draft starts with the same visible reports and group pins as **Copy progress**, across all projects in the group.
2. Optionally select **Add target project pins** to include saved notes from the target’s `SHARED_MEMORY.md`. This requires the target project root to be open in a trusted local workspace. Review the entire draft, then choose **Copy to clipboard**. Paste it into [Skydive on your Mac](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac) and send it yourself.
3. Return to the same group and choose **Paste result…**. Paste or summarize the result, review it and choose **Save group note**. Hub labels the note as manual and unverified. Pin it separately if you want it considered for future progress summaries.

Hub does not send a task, discover Skydive sessions, read the clipboard or access Skydive storage. The result stays in group memory, separate from native chats and project shared memory. Drafts are temporary. If a source changes before copying, keep any edits you need and refresh the panel. If the project uses an older memory directory or Hub cannot verify the file’s project, paste selected notes manually.

## On-call squad, role sync and workflows

Open the project folder as a trusted local VS Code workspace. The Nexus topbar keeps an on-call **Squad** pill inline next to Terminal and **Memory ↗** (without taking an extra row when idle). Click **Squad** to summon a task-matched multi-agent formation (for example **Build → Review, QA & Release** or **Diagnose → Fix → Regression Gate**), bind persistent project conversations, or save your role division as a reusable preset across projects. When an assistant's duty changes, Hub updates `SHARED_MEMORY.md` and can notify bound sessions directly in Side Chat—or an assistant can orchestrate this via `hub_squad_orchestrate` and `hub_task_propose_dag`.

- **Optional review loop** lets a reviewer return work to the builder. Set a limit of 1–8 rounds (default 3). If changes are still needed at the limit, the loop stops. A passing review waits for your final approval. Hub never commits or publishes from this loop.
- **Review every step** asks before each run and before sharing each result. **Run the plan** passes accepted results to direct dependants automatically. Codex workspace edits always stop for approval and acceptance. Run on a clean branch if you need to undo edits.
- **Run with quota handoff** allows one retry with another participating assistant after a verified quota failure on an eligible read-only step. A timeout or ambiguous response stops the workflow.
- **Workflow** shows results and decisions. Pause, change the assistant, request changes or stop. Stopping leaves existing edits in place. The separate arrow on a task card uses native chat permissions after confirmation.

Use current signed-in local CLIs for the selected providers. They can read project files and send context to their services using your account. Each project runs one workflow step at a time. Worktree links share writes with the original folder. Set `harnessHub.worktreeSharedPaths` to `[]` for no links.

## Everyday actions

| I want to… | macOS | Windows / Linux |
| --- | --- | --- |
| Search projects, chats and files | ⌥⌘P | Ctrl+Alt+P |
| Jump to an earlier prompt | ⌥⌘T | Ctrl+Alt+T |
| Attach files or folders to Side Chat | ⌥⌘A | Ctrl+Alt+A |
| Discuss selected code | ⌥⌘K | Ctrl+Alt+K |
| Open Nexus for activity, changes and AI news | ⌥⌘H | Ctrl+Alt+H |

**Find a turn.** Hover over the left edge of Side Chat, scroll or enter a turn number. If the native chat cannot reach the right message quickly, Hub shows the matching local question and reply. Choose **Try in chat** to request another native jump. Codex can require Accessibility permission on macOS or `xdotool` on Linux.

**Preview a drop.** On macOS with Liquid Glass active, drag from Finder to Side Chat. Hold Option or Alt over a Hub target to preview before attaching. Use **Harness Hub: Preview Attachments…** or the status bar to reopen the last batch. Explorer also supports multiselect. The local preview can show images, text, folders and document previews. Unsupported binaries show basic information. Native images, local path references and manual paste depend on the assistant.

**Reconnect a renamed file.** Hub uses verified moves and exact Git renames in trusted local workspace roots. If the match is uncertain, use **Manage Links** on the conversation to locate the file or unlink it. Native transcripts keep the original text.

## What runs on your machine

Hub reads local session records and Git state. In a trusted local window, startup can register the bundled `harness-hub` MCP server, add tool guidance and supply missing assistant preferences. Review **Harness Hub: Sync MCP Servers & Global Rules** before sharing rules across assistants. Saving the shared rules file in a trusted local window propagates its contents.

Handoffs and reviews send selected context to the chosen assistant. Live Room can share material with a room you join. The AI briefing fetches external feeds. **Liquid Glass** is optional and modifies the local VS Code installation. Enable it separately and follow the restart and permission prompts.

## Build and maintain

Run `npm test` for regressions or `npm run build` for a local VSIX. To test the staged snapshot before each commit, run `git config --local core.hooksPath .githooks`.

[What's changed](https://github.com/La5zY/multi-harness-hub/blob/main/CHANGELOG.md) · [Feature checks](https://github.com/La5zY/multi-harness-hub/blob/main/docs/feature-verification.md) · [Code map](https://github.com/La5zY/multi-harness-hub/blob/main/docs/code-map.md) · [Processes](https://github.com/La5zY/multi-harness-hub/blob/main/docs/process-lifecycle.md) · [Release guide](https://github.com/La5zY/multi-harness-hub/blob/main/.github/RELEASING.md) · [Report an issue](https://github.com/La5zY/multi-harness-hub/issues) · [MIT license](https://github.com/La5zY/multi-harness-hub/blob/main/LICENSE)
