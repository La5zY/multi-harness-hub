// 保存会话组成员及人工编辑，处理合组和拆分
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { HOME, isSafeSessionId } = require("./workspacePaths");
const { withFileLockSync, atomicWriteTextSync } = require("./fileStore");

const { combineMemory, validateMemory } = require("./mergedMemory");
const { commitSessionFileMoves } = require("./sessionFileMoves");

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
    if (group.memory !== undefined) validateMemory(group.memory);
    if (group.lastMerge !== undefined) {
      const { at, added, moved } = group.lastMerge || {};
      if (!Number.isSafeInteger(at) || at <= 0 || at > 8640000000000000 ||
          !Number.isInteger(added) || added < 1 || added > group.sourceKeys.length ||
          !Number.isSafeInteger(moved) || moved < 0) throw Error("Invalid merge receipt");
    }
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

// 顺序决定历史分页和记忆来源，单改笔记不应让阅读器失效。
function sameGroupMembers(left, right) {
  return !!left && !!right && left.targetKey === right.targetKey && left.sourceKeys.length === right.sourceKeys.length &&
    left.sourceKeys.every((key, i) => key === right.sourceKeys[i]);
}

// 锁内重新加载，只有实际变动才原子替换文件。
function updateGroups(baseHome, edit, moves = []) {
  const file = resolveSessionGroupsPath(baseHome);
  return withFileLockSync(file, () => {
    const current = readSessionGroups(baseHome);
    const next = edit(current);
    if (next !== current) {
      const json = JSON.stringify({ version: 1, groups: next }, null, 2) + "\n";
      const movedKeys = new Set((moves || []).map((m) => m.key).filter(Boolean));
      const committedGroup = next.find((g) => [...movedKeys].some((k) => g.targetKey === k || g.sourceKeys.includes(k)));
      const commitMeta = moves?.length
        ? {
            kind: "sessionGroups",
            file,
            expectedHash: createHash("sha256").update(json).digest("hex"),
            ...(committedGroup
              ? {
                  targetKey: committedGroup.targetKey,
                  sourceKeys: committedGroup.sourceKeys,
                  mergedAt: committedGroup.lastMerge?.at || 0,
                  movedCount: committedGroup.lastMerge?.moved ?? moves.length,
                }
              : {}),
          }
        : null;
      commitSessionFileMoves(moves, baseHome, () =>
        atomicWriteTextSync(file, json, { defaultMode: 0o600, preserveExistingMode: false }), commitMeta);
    }
    return next;
  });
}

// 从对话框确认到写入期间，其他窗口可能改了成员或笔记。只核对本次涉及的组。
function assertGroupsUnchanged(groups, expected, keys) {
  if (!expected) return;
  const involved = new Set(keys);
  const snapshot = list => JSON.stringify(list.filter(group =>
    [group.targetKey, ...group.sourceKeys].some(key => involved.has(key))));
  if (snapshot(groups) !== snapshot(expected)) throw Error("Group changed in another window. Refresh and try again.");
}

// 新版仍使用原来的分组文件，人工编辑与成员变更由同一把锁保护。
function saveGroupMemory(group, entries, baseHome = HOME) {
  validateMemory(entries);
  return updateGroups(baseHome, groups => {
    assertGroupsUnchanged(groups, [group], [group.targetKey]);
    const edited = { ...group, memory: entries };
    if (!entries.length) delete edited.memory;
    return groups.map(current => current.targetKey === group.targetKey ? edited : current);
  });
}

// 将已有组及其成员整体并入目标；请求目标已归组时使用原有代表会话。
function mergeSessionGroups(targetKey, sourceKeys, baseHome = HOME, { requireTargetRoot = false, expectedGroups, moves, mergedAt } = {}) {
  validateKey(targetKey);
  if (!Array.isArray(sourceKeys)) throw new TypeError("sourceKeys must be an array");
  sourceKeys.forEach(validateKey);
  return updateGroups(baseHome, groups => {
    assertGroupsUnchanged(groups, expectedGroups, [targetKey, ...sourceKeys]);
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
    // 新成员按顺序追加。回执随文件移动事务写入，只存计数和时间，不复制对话。
    if (mergedAt) merged.lastMerge = {
      at: mergedAt, added: members.size - (destination?.sourceKeys.length || 0), moved: moves?.length || 0,
    };
    const memory = combineMemory([destination, ...absorbed].filter(Boolean));
    if (memory.length) merged.memory = memory;
    const remaining = groups.filter(group => !absorbed.has(group));
    if (destination) return remaining.map(group => group === destination ? merged : group);
    return [...remaining, merged];
  }, moves);
}

// 来源退组后恢复单独显示；解除代表会话则恢复组内所有原生入口。
function ungroupSession(sessionKey, baseHome = HOME, expectedGroup, onArchived) {
  validateKey(sessionKey);
  let archive;
  const result = updateGroups(baseHome, groups => {
    if (expectedGroup) assertGroupsUnchanged(groups, [expectedGroup], [sessionKey]);
    const owner = groups.find(group => group.targetKey === sessionKey || group.sourceKeys.includes(sessionKey));
    if (!owner) return groups;
    if (owner.targetKey === sessionKey || owner.sourceKeys.length === 1) {
      // 在同一把锁内先核对组再备份，写入失败保留原组，过期请求不另存旧笔记。
      const notes = owner.memory?.filter(entry => entry.text);
      if (notes?.length) {
        archive = path.join(path.dirname(resolveSessionGroupsPath(baseHome)), "merged-memory-archive", randomUUID() + ".json");
        const { targetKey, sourceKeys } = owner;
        atomicWriteTextSync(archive, JSON.stringify({ targetKey, sourceKeys, notes }, null, 2),
          { defaultMode: 0o600, expectedText: null });
      }
      return groups.filter(group => group !== owner);
    }
    const sourceKeys = owner.sourceKeys.filter(key => key !== sessionKey);
    const updated = { ...owner, sourceKeys };
    delete updated.lastMerge;
    if (owner.memory) updated.memory = combineMemory([owner]);
    return groups.map(group => group === owner ? updated : group);
  });
  if (archive) onArchived?.(archive);
  return result;
}

module.exports = { resolveSessionGroupsPath, readSessionGroups, readGroupsForNavigation, sameGroupMembers, mergeSessionGroups, ungroupSession, saveGroupMemory };
