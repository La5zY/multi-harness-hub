// 处理拖放合并、打开历史、成员移除与笔记备份
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { planSessionFileMoves } = require("../core/sessionFileMoves");
const { showMergedMemory } = require("./mergedMemoryPanel");
const { resolveSessionGroupsPath, readSessionGroups, sameGroupMembers, mergeSessionGroups, ungroupSession } = require("../core/sessionGroups");
const { showMergedSessionHistory, isReadablePublicHistory } = require("./mergedSessionHistory");
const { supportsSessionHistory, resolvePublicHistoryPath } = require("../core/nativePublicHistory");

function sessionKey(session) {
  return session.harness + ":" + session.id;
}

class SessionGroupController {
  constructor({ vscode, registry, getConfig, getSessionScope, continueTarget, selectTarget, refresh, baseHome, showHistory = showMergedSessionHistory }) {
    Object.assign(this, { vscode, registry, getConfig, getSessionScope, continueTarget, selectTarget, refresh, baseHome, showHistory });
    this.panels = new Map();
    this.memories = new Map();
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
    if (!entry || entry.id !== key.slice(colon + 1) || entry.harness !== harness) return null;
    return { ...entry, ...this.getSessionScope?.(key), key, harness, nativeProjectPath: entry.projectPath, filePath: this._historyPath(entry) };
  }

  _historyPath(session) {
    const file = session.harness === "codex" ? session.filePath : resolvePublicHistoryPath(session, this.baseHome);
    return file && fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? file : "";
  }

  async merge(contextKey, options) {
    const groups = readSessionGroups(this.baseHome);
    if (options && Object.hasOwn(options, "sourceKey")) {
      if (typeof contextKey !== "string" || typeof options.sourceKey !== "string" || contextKey === options.sourceKey) return;
      return this._mergeInto(groups, contextKey, [options.sourceKey], true);
    }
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
    return this._mergeInto(groups, targetKey, sources.map(item => sessionKey(item.session)), false);
  }

  // 计划只从宿主快照生成，前端仅能指定会话。确认后再读一次，避免把过期清单套到新归属上。
  _movePlan(targetKey, keys) {
    const { workspace, env } = this.vscode;
    if (!workspace?.isTrusted || env?.remoteName) return { moves: [], skipped: [] };
    const dirty = new Set((workspace.textDocuments || []).filter(d => d.isDirty).map(d => d.uri.fsPath));
    const { sessions } = this.registry.loadAll(this.getConfig());
    return planSessionFileMoves(sessions, targetKey, keys, dirty, this.baseHome);
  }

  // 拖到哪一行就在哪个原生会话继续。真实文件的移动要求单独预览和明确确认。
  async _mergeInto(groups, targetKey, sourceKeys, dropped) {
    const keys = [targetKey, ...sourceKeys];
    const roots = new Set(keys);
    if (groups.some(group => group.sourceKeys.some(key => roots.has(key)))) {
      this.refresh();
      return this.vscode.window.showWarningMessage("A selected conversation already belongs to another group. Refresh and choose its main row.");
    }
    const sessions = keys.map(key => this._nativeSession(key));
    const target = sessions[0];
    if (sessions.some(session => !session?.filePath || !supportsSessionHistory(session))) {
      return this.vscode.window.showWarningMessage("Native history is unavailable for this selection.");
    }
    const nested = groups.filter(group => sourceKeys.includes(group.targetKey));
    const extra = nested.reduce((n, group) => n + group.sourceKeys.length, 0);
    const crossesProjects = sessions.some(session => !session.projectPath || session.projectPath !== target.projectPath ||
      session.projectId !== target.projectId || session.belongsToRealProject !== target.belongsToRealProject);
    const incoming = [...sourceKeys, ...nested.flatMap(g => g.sourceKeys)];
    const { moves, skipped } = (crossesProjects || extra) ? this._movePlan(targetKey, incoming) : { moves: [], skipped: [] };
    let selected = [];
    if (moves.length) {
      const choice = await this.vscode.window.showQuickPick(moves.map(move => ({
        label: path.relative(move.origin.path, move.from),
        description: move.from, detail: "→ " + move.to, move,
      })), {
        title: "Review files to move into " + target.title,
        placeHolder: "Recorded edits can include existing files. Select only the outputs you want to move.",
        canPickMany: true, matchOnDescription: true, matchOnDetail: true,
      });
      if (!choice) return;
      selected = choice.map(item => item.move);
    }
    if ((dropped && crossesProjects) || extra || moves.length || skipped.length) {
      const describe = s => s.title + " · " + s.harness + " · " + ([s.projectName, s.projectPath].filter(Boolean).join(" · ") || "No project");
      const detail = [
        "Continue in " + describe(target),
        ...sessions.slice(1).map(s => "Add " + describe(s)),
        extra ? "Includes " + extra + " more grouped conversation(s) and their saved memory edits." : "",
        selected.length ? "Move " + selected.length + " selected file(s) on disk. Splitting the group will not move them back." : "Files stay in their original locations.",
        ...selected.slice(0, 4).map(m => m.from + "\n→ " + m.to),
        selected.length > 4 ? "… and " + (selected.length - 4) + " more selected file(s)." : "",
        skipped.length ? skipped.length + " shared, busy or unverified edit(s) will stay in place." : "",
        "Original chats and project memories stay in place. No messages will be sent.",
      ].filter(Boolean).join("\n\n");
      const action = selected.length ? "Move Files and Merge" : "Merge";
      const answer = await this.vscode.window.showInformationMessage("Merge these conversations?", { modal: true, detail }, action);
      if (answer !== action) return;
    }
    for (const previous of sessions) {
      const session = this._nativeSession(previous.key);
      if (!session?.filePath || session.projectPath !== previous.projectPath || session.projectId !== previous.projectId ||
          session.nativeProjectPath !== previous.nativeProjectPath || session.filePath !== previous.filePath || !await isReadablePublicHistory(session)) {
        return this.vscode.window.showWarningMessage("Native history is unavailable or changed for " + previous.key + ".");
      }
    }
    if (selected.length) {
      const current = this._movePlan(targetKey, incoming);
      if (selected.some(old => !current.moves.some(m => m.from === old.from && m.to === old.to && m.key === old.key))) {
        return this.vscode.window.showWarningMessage("The move list changed. Review the files again before merging.");
      }
    }
    const updated = mergeSessionGroups(targetKey, sourceKeys, this.baseHome, {
      requireTargetRoot: true, expectedGroups: groups, moves: selected,
    });
    if (selected.length) this.registry.invalidateAll();
    this._closeChangedPanels(updated);
    this.refresh();
    this.vscode.window.setStatusBarMessage?.("Merged into " + target.title + " · Open Merged Memory from the group count.", 4500);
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
    // 选择框打开期间其他窗口可能移动或解散了所选组。
    if (!selected) return null;
    const current = readSessionGroups(this.baseHome).find(g => sameGroupMembers(g, selected.group));
    if (!current) await this.vscode.window.showWarningMessage("Group membership changed. Please choose the group again.");
    return current;
  }

  _sources(group) {
    return [group.targetKey, ...group.sourceKeys].map(key => {
      const colon = key.indexOf(":");
      return this._nativeSession(key, true) || { key, harness: key.slice(0, colon), id: key.slice(colon + 1), title: key, filePath: "" };
    });
  }

  // 历史与记忆共用成员快照和文件监听器，普通点击始终交给原生会话。
  _track(collection, group, panel) {
    if (!panel) return;
    if (!this.panels.size && !this.memories.size) fs.watchFile(this.groupFile, { persistent: false, interval: 700 }, this.onGroupFileChanged);
    collection.set(group.targetKey, { group, panel });
    panel.onDidDispose(() => {
      if (collection.get(group.targetKey)?.panel === panel) collection.delete(group.targetKey);
      if (!this.panels.size && !this.memories.size) fs.unwatchFile(this.groupFile, this.onGroupFileChanged);
    });
  }

  // 仅在成员一致时复用面板，换组后释放旧面板及其历史游标。
  _reveal(collection, group) {
    const existing = collection.get(group.targetKey);
    if (!existing) return false;
    if (sameGroupMembers(existing.group, group)) {
      existing.panel.reveal(existing.panel.viewColumn);
      return true;
    }
    existing.panel.dispose();
    return false;
  }

  async openMemory(targetKey) {
    const group = await this._chooseGroup(targetKey, "View Merged Memory");
    if (!group || this._reveal(this.memories, group)) return;
    const panel = showMergedMemory(this.vscode, {
      group, baseHome: this.baseHome,
      resolveSources: current => this._sources(current),
      onHistory: () => this.open(group.targetKey, { userGesture: false }),
      onRemove: (current, key) => this._remove(current, key),
    });
    this._track(this.memories, group, panel);
  }

  async open(targetKey, { userGesture = true } = {}) {
    const group = await this._chooseGroup(targetKey, "View Merged History");
    if (!group) return;
    if (userGesture) this.selectTarget?.(group.targetKey);
    if (this._reveal(this.panels, group)) return;
    // 文件监听有延迟，刷新历史和继续聊天前需立即核验用户打开的那一组。
    const stillCurrent = () => {
      if (this.panels.get(group.targetKey)?.panel !== panel) return false;
      if (readSessionGroups(this.baseHome).some(current => sameGroupMembers(current, group))) return true;
      panel.dispose();
      return false;
    };
    const sources = this._sources(group);
    const target = sources[0];
    const panel = this.showHistory(this.vscode, {
      title: target.title, targetId: target.id, targetKey: group.targetKey, sources,
      // 归档和恢复会移动文件。刷新时按原组的稳定 ID 找回成员，不复用已失效的路径。
      resolveSources: () => {
        if (!stillCurrent()) throw Error("Group membership changed. Reopen Merged History.");
        return this._sources(group);
      },
      onContinue: async id => {
        if (id !== target.id && id !== group.targetKey) return;
        if (!stillCurrent()) {
          await this.vscode.window.showWarningMessage("Group membership changed. Reopen Merged History.");
          return;
        }
        const current = this._nativeSession(group.targetKey);
        if (!current) {
          await this.vscode.window.showWarningMessage("The target conversation is unavailable.");
          return;
        }
        await this.continueTarget(current);
      },
    });
    this._track(this.panels, group, panel);
  }

  captureVisibleReader(targetKey) {
    const panel = this.panels.get(targetKey)?.panel;
    if (!panel?.visible) return null;
    return () => {
      if (this.panels.get(targetKey)?.panel === panel && panel.visible) panel.dispose();
    };
  }

  _closeChangedPanels(groups) {
    const byTarget = new Map(groups.map(group => [group.targetKey, group]));
    for (const [target, entry] of [...this.panels, ...this.memories]) {
      if (!sameGroupMembers(byTarget.get(target), entry.group)) entry.panel.dispose();
    }
  }

  dispose() {
    fs.unwatchFile(this.groupFile, this.onGroupFileChanged);
    for (const collection of [this.panels, this.memories]) {
      for (const { panel } of collection.values()) panel.dispose();
      collection.clear();
    }
  }

  async ungroup(targetKey) {
    const group = await this._chooseGroup(targetKey, "Dissolve History Group");
    if (group) await this._remove(group, group.targetKey);
  }

  async _remove(group, key) {
    const dissolve = key === group.targetKey || group.sourceKeys.length === 1;
    const backup = dissolve && group.memory?.some(entry => entry.text);
    if (key !== group.targetKey || group.memory?.length) {
      const action = backup ? "Save notes and dissolve" : dissolve ? "Dissolve" : "Remove source";
      const detail = backup ? "Your notes and edits will be saved locally in merged-memory-archive. No original chats will be deleted."
        : dissolve ? "Original chats stay in place. Saved pins, filters and conflict choices will be cleared."
          : "Original chats stay in place. Any manual edits stay with the remaining group.";
      const answer = await this.vscode.window.showWarningMessage(dissolve ? "Dissolve this history group?" : "Remove " + key + " from this group?",
        { modal: true, detail }, action);
      if (answer !== action) return;
    }
    const updated = ungroupSession(key, this.baseHome, group, file => {
      this.vscode.window.setStatusBarMessage?.("Saved merged notes to " + file, 10000);
    });
    this._closeChangedPanels(updated);
    this.refresh();
  }
}

module.exports = { SessionGroupController };
