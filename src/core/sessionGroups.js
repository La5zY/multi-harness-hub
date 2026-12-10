"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { HOME, isSafeSessionId } = require("./workspacePaths");
const { withFileLockSync, atomicWriteTextSync } = require("./fileStore");

// 原生记录只通过 harness:id 引用，Hub 独立保存分组。
function resolveSessionGroupsPath(baseHome = HOME) {
  return path.join(baseHome, ".multi-harness-hub", "session-groups.json");
}

// 校验带命名空间的原生会话标识，防止错误键被持久化。
function validateKey(key) {
  const match = typeof key === "string" && /^(antigravity|codex|claude):(.+)$/.exec(key);
  if (!match || key !== key.trim() || !isSafeSessionId(match[2]) || match[2] !== match[2].trim()) {
    throw new TypeError("Invalid native session key: " + String(key));
  }
}

// 每个会话最多归属一个组；损坏的存储必须保留供恢复。
function readSessionGroups(baseHome = HOME) {
  let raw;
  try {
    raw = fs.readFileSync(resolveSessionGroupsPath(baseHome), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const data = JSON.parse(raw);
  if (data?.version !== 1 || !Array.isArray(data.groups)) throw new Error("Invalid session group store");
  const seen = new Set();
  for (const group of data.groups) {
    if (!Array.isArray(group?.sourceKeys) || !group.sourceKeys.length) throw new Error("Invalid session group members");
    for (const key of [group.targetKey, ...group.sourceKeys]) {
      validateKey(key);
      if (seen.has(key)) throw new Error("Duplicate or cyclic session group membership: " + key);
      seen.add(key);
    }
  }
  return data.groups;
}

// 普通会话列表、搜索和打开操作在分组文件损坏时仍能访问原生记录。
function readGroupsForNavigation(baseHome = HOME) {
  try { return readSessionGroups(baseHome); }
  catch { return []; }
}

// 锁内重新加载，只有实际变动才原子替换文件。
function updateGroups(baseHome, edit) {
  const file = resolveSessionGroupsPath(baseHome);
  return withFileLockSync(file, () => {
    const current = readSessionGroups(baseHome);
    const next = edit(current);
    if (next !== current) {
      atomicWriteTextSync(file, JSON.stringify({ version: 1, groups: next }, null, 2) + "\n", { defaultMode: 0o600 });
    }
    return next;
  });
}

// 将已有组及其成员整体并入目标；请求目标已归组时使用原有代表会话。
function mergeSessionGroups(targetKey, sourceKeys, baseHome = HOME, { requireTargetRoot = false } = {}) {
  validateKey(targetKey);
  if (!Array.isArray(sourceKeys)) throw new TypeError("sourceKeys must be an array");
  sourceKeys.forEach(validateKey);
  return updateGroups(baseHome, groups => {
    const owners = new Map();
    for (const group of groups) {
      for (const key of [group.targetKey, ...group.sourceKeys]) owners.set(key, group);
    }
    const destination = owners.get(targetKey);
    if (requireTargetRoot && destination && destination.targetKey !== targetKey) {
      throw new Error("The selected target joined another group. Refresh and choose the destination again.");
    }
    const root = destination?.targetKey || targetKey;
    const members = new Set([root, ...(destination?.sourceKeys || [])]);
    const absorbed = new Set();
    for (const source of sourceKeys) {
      if (members.has(source)) continue;
      const group = owners.get(source);
      if (group) absorbed.add(group);
      for (const key of group ? [group.targetKey, ...group.sourceKeys] : [source]) members.add(key);
    }
    if (members.size === 1 + (destination?.sourceKeys.length || 0)) return groups;
    members.delete(root);
    const merged = { targetKey: root, sourceKeys: [...members] };
    const remaining = groups.filter(group => !absorbed.has(group));
    if (destination) return remaining.map(group => group === destination ? merged : group);
    return [...remaining, merged];
  });
}

// 来源退组后恢复单独显示；解除代表会话则恢复组内所有原生入口。
function ungroupSession(sessionKey, baseHome = HOME) {
  validateKey(sessionKey);
  return updateGroups(baseHome, groups => {
    const owner = groups.find(group => group.targetKey === sessionKey || group.sourceKeys.includes(sessionKey));
    if (!owner) return groups;
    if (owner.targetKey === sessionKey || owner.sourceKeys.length === 1) return groups.filter(group => group !== owner);
    const sourceKeys = owner.sourceKeys.filter(key => key !== sessionKey);
    return groups.map(group => group === owner ? { ...group, sourceKeys } : group);
  });
}

module.exports = { resolveSessionGroupsPath, readSessionGroups, readGroupsForNavigation, mergeSessionGroups, ungroupSession };
