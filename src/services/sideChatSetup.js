// 检查侧聊环境并引导配置 Claude 工具栏
"use strict";

const { sqliteSupport } = require("../core/sqlite");
const { linuxTurnTool } = require("../core/codexTurnStepper");

// 右侧的历史按钮只能在 Claude 官方新版界面中单独隐藏。用户设置作用于所有窗口。
function claudeLook(host) {
  if (host.env.remoteName || !host.extensions.getExtension("anthropic.claude-code")) return null;
  const config = host.workspace.getConfiguration("claudeCode");
  const setting = config.inspect("newLook");
  if (typeof setting?.defaultValue !== "boolean") return null;
  return { config, explicit: setting.globalValue, enabled: setting.globalValue ?? setting.defaultValue };
}

// 初装、扩展后装、用户回到窗口和手动环境检查共用同一入口。
class SideChatSetup {
  constructor(host, globalState) {
    this.host = host;
    this.state = globalState;
    this.glassActive = false;
    this.prompting = false;
  }

  async offerClaudeLook(manual = false) {
    const { host, state } = this;
    const key = "harnessHub.claudeLookOffered";
    if (!this.glassActive || this.prompting || host.window.state?.focused === false) return;
    const look = claudeLook(host);
    if (!look || look.enabled) return;
    if (!manual && (look.explicit !== undefined || state?.get(key) ||
        !host.workspace.getConfiguration("harnessHub").get("enabledHarnesses", []).includes("claude"))) return;
    this.prompting = true;
    try {
      const answer = await host.window.showInformationMessage(
        "Keep session history in Agent Sessions and hide the duplicate button in Claude Side Chat? This enables Claude Code’s new look in all VS Code windows after reload.",
        "Enable New Look", "Later"
      );
      if (answer === "Enable New Look") {
        // 在等待确认期间，另一个窗口可能已更改设置或卸载插件。
        const current = claudeLook(host);
        if (!this.glassActive || !current || current.enabled || current.explicit !== look.explicit) return;
        await current.config.update("newLook", true, host.ConfigurationTarget.Global);
        const choice = await host.window.showInformationMessage("Reload this window to apply Claude Code’s new look.", "Reload Window", "Later");
        if (choice === "Reload Window") await host.commands.executeCommand("workbench.action.reloadWindow");
      }
      await state?.update(key, true);
    } catch (error) {
      await host.window.showWarningMessage("Claude Side Chat setup could not finish. " + error.message);
    } finally {
      this.prompting = false;
    }
  }

  // 只有已加载的样式能说明侧聊覆盖层可用。装了主题引擎并不代表当前窗口已加载。
  inspectEnvironment() {
    const items = [];
    const sqlite = sqliteSupport();
    items.push({
      label: "$(database) Local conversation storage",
      description: sqlite === "native" ? "Built-in SQLite" : sqlite === "read-only" ? "SQLite CLI · read only" : "SQLite unavailable",
      detail: sqlite === "native" ? "SQLite sessions can be read and updated." : "Update VS Code for built-in SQLite. Missing database access can hide conversations.",
      action: "noop",
    });
    if (process.platform === "linux") {
      const tool = linuxTurnTool();
      items.push({ label: "$(symbol-event) Codex turn navigation", description: tool || "xdotool unavailable",
        detail: "Automatic keyboard navigation needs xdotool and an X11 window. You can also use Alt+Up / Alt+Down in chat.", action: "noop" });
    }
    if (this.host.extensions.getExtension("google.google-antigravity")) {
      items.push({ label: "$(layout-sidebar-right) Antigravity Side Chat", description: "View placement",
        detail: "If Antigravity replaces Explorer, move the entire Antigravity activity icon to the Secondary Side Bar to keep the turn rail with the chat.",
        action: "noop" });
    }
    const look = claudeLook(this.host);
    if (look) items.push({
      label: "$(history) Claude Side Chat history",
      description: !this.glassActive ? "Enable Liquid Glass first" : look.enabled ? "New look enabled" : "Enable Claude Code’s new look…",
      detail: "Hide Session History in the right toolbar and keep New Session. Reload after changing the user setting.",
      action: !this.glassActive ? "enableGlass" : look.enabled ? "noop" : "claudeLook",
    });
    return items;
  }
}

module.exports = { SideChatSetup };
