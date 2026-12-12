// 合并组内的人工笔记、置顶、隐藏与冲突选择
"use strict";

const { createHash, randomUUID } = require("node:crypto");

// 原始摘录只存在于当前面板。磁盘只存用户明确写入的笔记和条目标记。
const kinds = new Set(["requirement", "decision", "task", "fact", "proposal", "note"]);
const validText = text => typeof text === "string" && text.trim().length > 0 && text.length <= 4000;
const newId = () => "note-" + randomUUID();

function validateMemory(entries) {
  const seen = new Set();
  if (!Array.isArray(entries)) throw Error("Invalid group memory");
  for (const item of entries) {
    if (!item || typeof item.id !== "string" || seen.has(item.id) ||
        !(item.custom ? /^note-[0-9a-f-]{36}$/ : /^[a-f0-9]{64}$/).test(item.id) ||
        ((item.custom || item.text !== undefined || item.kind !== undefined) &&
          (!validText(item.text) || !kinds.has(item.kind))) ||
        ["hidden", "pinned", "custom"].some(key => item[key] !== undefined && typeof item[key] !== "boolean") ||
        (item.choice !== undefined && (typeof item.choice !== "string" || !/^[a-f0-9]{64}$/.test(item.choice)))) {
      throw Error("Invalid or duplicate merged memory entry");
    }
    seen.add(item.id);
  }
}

// 不把成员变化前做出的冲突选择应用到新证据上。保留同一摘录的不同人工改写。
function combineMemory(groups) {
  const entries = new Map();
  for (const group of groups) {
    for (const entry of group.memory || []) {
      const copy = { ...entry };
      delete copy.choice;
      const previous = entries.get(copy.id);
      if (!previous) entries.set(copy.id, copy);
      else {
        if (copy.pinned) previous.pinned = true;
        if (copy.hidden) previous.hidden = true;
        if (copy.text && !previous.text) Object.assign(previous, { text: copy.text, kind: copy.kind });
        else if (copy.text && (previous.text !== copy.text || previous.kind !== copy.kind)) {
          const note = { ...copy, id: newId(), custom: true };
          entries.set(note.id, note);
        }
      }
    }
  }
  return [...entries.values()].filter(item => item.text || item.hidden || item.pinned);
}

// 只标记可逐字核对的相反开关或同一设置的不同取值。不能从时间先后推断需求已被替代。
function setting(text) {
  const body = text.trim().replace(/[。.]$/u, "")
    .replace(/^(?:请|必须|我?建议|我?决定|(?:please|must|we decided to|i suggest)\s+)/i, "").trim();
  const toggle = /^(enable |disable |allow |forbid |do not |never |禁止|不要|不得|允许|开启|启用|关闭|禁用)(.+)$/i.exec(body);
  if (toggle) {
    const verb = toggle[1].trim().toLowerCase();
    const disabled = /^(?:disable|forbid|do not|never|禁止|不要|不得|关闭|禁用)$/.test(verb);
    const subject = toggle[2].trim().replace(/^(?:开启|启用|允许|enable |allow )/i, "");
    return [subject.toLowerCase(), disabled ? "off" : "on"];
  }
  const assignment = /^([\p{L}][\p{L}\p{N}_ .-]{0,40}?)(?:[:：=]|采用|使用|选用| is | must be )\s*([\p{L}\p{N}_.+-]{1,64})$/iu.exec(body);
  if (assignment) return [assignment[1].trim().toLowerCase(), assignment[2].toLowerCase()];
}

// 一个冲突只代表候选分歧，原始条目及其来源始终保留。
function markConflicts(items) {
  const bySetting = new Map();
  for (const item of items) {
    delete item.conflictId;
    const pair = setting(item.text);
    if (!pair) continue;
    const [topic, value] = pair;
    if (!bySetting.has(topic)) bySetting.set(topic, { items: [], values: new Set() });
    const group = bySetting.get(topic);
    group.items.push(item);
    group.values.add(value);
  }
  for (const [topic, group] of bySetting) {
    if (group.values.size < 2) continue;
    // 原生摘录的 ID 已含原文摘要。人工改写保留原 ID，选择必须额外绑定改写的内容。
    const evidence = group.items.map(item => item.edited || item.custom
      ? JSON.stringify([item.id, item.kind, item.text]) : item.id).sort();
    const id = createHash("sha256").update(JSON.stringify([topic, evidence])).digest("hex");
    for (const item of group.items) item.conflictId = id;
  }
}

// 手改内容与原生出处分开，刷新后即使原文已移出读取范围，也不会默默删除笔记。
function materializeMemory(generated, entries = []) {
  const byId = new Map(generated.map(item => [item.id, { ...item }]));
  for (const entry of entries) {
    const item = byId.get(entry.id);
    if (!item && !entry.text) continue;
    const result = item || { id: entry.id, refs: [], custom: !!entry.custom };
    if (entry.text) {
      result.text = entry.text;
      result.kind = entry.kind;
      result.edited = !entry.custom;
    }
    result.pinned = !!entry.pinned;
    result.hidden = !!entry.hidden;
    byId.set(entry.id, result);
  }
  const items = [...byId.values()];
  if (entries.some(entry => entry.text)) markConflicts(items);
  for (const entry of entries) {
    const item = byId.get(entry.id);
    if (item && entry.choice) item.chosen = !item.hidden && item.conflictId === entry.choice;
  }
  return items.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
}

// 仅允许编辑本轮宿主提供的 ID。来源、证据、冲突关系均以宿主为准。
function amendMemory(entries = [], items, message) {
  const next = entries.map(entry => ({ ...entry }));
  const { type, id } = message;
  const input = () => {
    if (!kinds.has(message.kind) || !validText(message.text)) throw Error("Enter 1–4,000 characters and a valid category.");
    return { kind: message.kind, text: message.text.trim() };
  };
  if (type === "add") {
    next.push({ id: newId(), custom: true, ...input() });
  } else {
    const item = items.find(entry => entry.id === id);
    if (!item) throw Error("This entry is no longer available. Refresh memory.");
    let entry = next.find(row => row.id === id);
    if (!entry) { entry = { id }; next.push(entry); }
    // 即使随后撤销改写，也不自动恢复依据旧备选做出的选择。
    if (item.conflictId && ["choose", "edit", "reset", "delete"].includes(type)) {
      for (const row of next) if (row.choice === item.conflictId) delete row.choice;
    }
    switch (type) {
      case "pin": entry.pinned = !item.pinned; break;
      case "hide":
        entry.hidden = !item.hidden;
        delete entry.choice;
        break;
      case "choose":
        if (!item.conflictId || item.hidden) throw Error("This entry is not a visible alternative.");
        if (!item.chosen) entry.choice = item.conflictId;
        break;
      case "edit":
        Object.assign(entry, input());
        delete entry.choice;
        break;
      case "reset":
        if (item.custom || !item.edited) throw Error("No edit to undo.");
        delete entry.text;
        delete entry.kind;
        delete entry.choice;
        break;
      case "delete":
        if (!entry.custom) throw Error("Only your own notes can be deleted.");
        return next.filter(row => row !== entry);
      default: throw Error("Unknown memory action");
    }
  }
  return next.filter(item => item.text || item.pinned || item.hidden || item.choice);
}

// 只导出可见条目，不附加历史正文、文件路径或未采纳的冲突备选。
function memoryContext(items) {
  const resolved = new Set(items.filter(item => item.chosen && !item.hidden).map(item => item.conflictId));
  const active = items.filter(item => !item.hidden && (item.chosen || !resolved.has(item.conflictId)));
  const lines = active.map(item => {
    const label = item.conflictId && !item.chosen ? "Unresolved · " + item.kind : item.kind;
    const sources = [...new Set(item.refs.map(ref => ref.key))];
    return "- [" + label + "] " + item.text + (sources.length ? " (" + sources.join(", ") + ")" : "");
  });
  return lines.length ? "# Merged memory\n\n" + lines.join("\n") : "";
}

module.exports = { validateMemory, combineMemory, markConflicts, materializeMemory, amendMemory, memoryContext };
