"use strict";

const fs = require("node:fs");
const { resolveSessionGroupsPath, readSessionGroups, mergeSessionGroups, ungroupSession } = require("../core/sessionGroups");
const { supportsSessionHistory } = require("../core/historyEligibility");
const { showMergedSessionHistory, isReadablePublicHistory } = require("./mergedSessionHistory");
const { resolvePublicHistoryPath } = require("../core/nativePublicHistory");

function sessionKey(session) {
  return session.harness + ":" + session.id;
}

class SessionGroupController {
  constructor({ vscode, registry, getConfig, continueTarget, selectTarget, refresh, baseHome, showHistory = showMergedSessionHistory }) {
    Object.assign(this, { vscode, registry, getConfig, continueTarget, selectTarget, refresh, baseHome, showHistory });
    this.panels = new Map();
    this.groupFile = resolveSessionGroupsPath(baseHome);
    this.onGroupFileChanged = () => {
      try { this._closeChangedPanels(readSessionGroups(this.baseHome)); }
      catch { /* A failed read cannot establish a membership change. */ }
    };
  }

  // Pickers display native titles and stable IDs so identically named conversations remain distinguishable.
  _pickItem(session) {
    return {
      label: session.title || session.id, description: sessionKey(session),
      detail: session.projectPath || "", session,
    };
  }

  _nativeSession(key, includeArchived = false) {
    if (typeof key !== "string") return null;
    const colon = key.indexOf(":");
    if (colon < 1) return null;
    const harness = key.slice(0, colon);
    const entry = this.registry.get(harness)?.findHistoryThread?.(key.slice(colon + 1), { includeArchived });
    if (!entry) return null;
    return { ...entry, key, harness, filePath: this._historyPath(entry) };
  }

  _historyPath(session) {
    const file = session.harness === "codex" ? session.filePath : resolvePublicHistoryPath(session, this.baseHome);
    return file && fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? file : "";
  }

  async merge(contextKey) {
    const groups = readSessionGroups(this.baseHome);
    const hidden = new Set(groups.flatMap(group => group.sourceKeys));
    const sessions = [...this.registry.loadAll(this.getConfig()).sessions];
    const known = new Set(sessions.map(sessionKey));
    for (const key of [contextKey, ...groups.map(group => group.targetKey)]) {
      if (!key || known.has(key)) continue;
      const session = this._nativeSession(key);
      if (session) {
        sessions.push(session);
        known.add(key);
      }
    }
    const choices = sessions.filter(s => !hidden.has(sessionKey(s)) && supportsSessionHistory(s))
      .map(s => this._pickItem(s));
    if (choices.length < 2) {
      await this.vscode.window.showInformationMessage("Merging histories requires two available conversations with readable histories.");
      return;
    }
    const target = await this.vscode.window.showQuickPick(choices, {
      title: "Merge Histories · Choose the target conversation",
      placeHolder: "Continue future messages in this native conversation",
      matchOnDescription: true, matchOnDetail: true,
    });
    if (!target) return;
    const targetKey = sessionKey(target.session);
    const sourceChoices = choices.filter(item => sessionKey(item.session) !== targetKey);
    const sources = await this.vscode.window.showQuickPick(sourceChoices.map(item => ({
      ...item, picked: sessionKey(item.session) === contextKey,
    })), {
      title: "Merge Histories · Add histories to " + target.label,
      placeHolder: "Select one or more source conversations",
      canPickMany: true, matchOnDescription: true, matchOnDetail: true,
    });
    if (!sources?.length) return;
    const sourceKeys = sources.map(item => sessionKey(item.session));
    for (const key of [targetKey, ...sourceKeys]) {
      const session = this._nativeSession(key);
      if (!session?.filePath || !await isReadablePublicHistory(session)) {
        await this.vscode.window.showWarningMessage("Native history is unavailable for " + key + ".");
        return;
      }
    }
    this._closeChangedPanels(mergeSessionGroups(targetKey, sourceKeys, this.baseHome, { requireTargetRoot: true }));
    this.refresh();
    this.vscode.window.setStatusBarMessage?.("Histories merged into " + target.label, 3500);
  }

  async _chooseGroup(targetKey, title) {
    const groups = readSessionGroups(this.baseHome);
    const group = groups.find(g => g.targetKey === targetKey || g.sourceKeys.includes(targetKey));
    if (targetKey && group) return group;
    if (targetKey || !groups.length) {
      await this.vscode.window.showInformationMessage("No merged history is available for this conversation.");
      return null;
    }
    const selected = await this.vscode.window.showQuickPick(groups.map(g => ({
      group: g, label: this._nativeSession(g.targetKey)?.title || g.targetKey, description: g.targetKey,
    })), { title, matchOnDescription: true });
    return selected?.group;
  }

  async open(targetKey, { userGesture = true } = {}) {
    const group = await this._chooseGroup(targetKey, "View Merged History");
    if (!group) return;
    if (userGesture) this.selectTarget?.(group.targetKey);
    const existing = this.panels.get(group.targetKey);
    const membership = JSON.stringify(group.sourceKeys);
    if (existing?.membership === membership) {
      existing.panel.reveal(existing.panel.viewColumn);
      return;
    }
    existing?.panel.dispose();
    const sources = [group.targetKey, ...group.sourceKeys].map(key => {
      const colon = key.indexOf(":");
      return this._nativeSession(key, true) || { key, harness: key.slice(0, colon), id: key.slice(colon + 1), title: key, filePath: "" };
    });
    const target = sources[0];
    const panel = this.showHistory(this.vscode, {
      title: target.title, targetId: target.id, targetKey: group.targetKey, sources,
      onContinue: async id => {
        if (id !== target.id && id !== group.targetKey) return;
        const current = this._nativeSession(group.targetKey);
        if (!current) {
          await this.vscode.window.showWarningMessage("The target conversation is unavailable.");
          return;
        }
        await this.continueTarget(current);
      },
    });
    if (!panel) return;
    if (!this.panels.size) fs.watchFile(this.groupFile, { persistent: false, interval: 700 }, this.onGroupFileChanged);
    this.panels.set(group.targetKey, { membership, panel });
    panel.onDidDispose(() => {
      if (this.panels.get(group.targetKey)?.panel === panel) this.panels.delete(group.targetKey);
      if (!this.panels.size) fs.unwatchFile(this.groupFile, this.onGroupFileChanged);
    });
  }

  captureVisibleReader(targetKey) {
    const panel = this.panels.get(targetKey)?.panel;
    if (!panel?.visible) return null;
    return () => {
      if (this.panels.get(targetKey)?.panel === panel && panel.visible) panel.dispose();
    };
  }

  _closeChangedPanels(groups) {
    for (const [target, entry] of this.panels) {
      const group = groups.find(g => g.targetKey === target);
      if (!group || JSON.stringify(group.sourceKeys) !== entry.membership) entry.panel.dispose();
    }
  }

  dispose() {
    fs.unwatchFile(this.groupFile, this.onGroupFileChanged);
    for (const { panel } of this.panels.values()) panel.dispose();
    this.panels.clear();
  }

  async ungroup(targetKey) {
    const group = await this._chooseGroup(targetKey, "Dissolve History Group");
    if (!group) return;
    this._closeChangedPanels(ungroupSession(group.targetKey, this.baseHome));
    this.refresh();
  }
}

module.exports = { SessionGroupController };
