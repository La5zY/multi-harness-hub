// 为 Codex 交接选择目标并处理派发与确认
"use strict";

const { randomUUID } = require("node:crypto");
const { resolveHandoff, recordHandoff, withHandoffReservation } = require("../core/handoffRouting");

// 只接受完整显示名或明确的版本标签前缀，相同版本多个线程时交由调用者选择。
function namedCandidates(threads, name) {
  const wanted = name.trim().toLowerCase();
  const exact = threads.filter((item) => item.title.toLowerCase() === wanted);
  if (exact.length || !/^v?\d+(?:\.\d+)+$/.test(wanted)) return exact;
  return threads.filter((item) => item.title.split(/\s+/u, 1)[0].toLowerCase() === wanted);
}

// 将候选列表限制到可供当前侧栏或 MCP 选择的大小。
function choices(threads) {
  return threads.slice(0, 25).map(({ id, title }) => ({ sessionId: id, title }));
}

// 绑定选择和实际发送在同一临界区完成，直到收到目标线程回执后再放行另一次接力。
async function sendCodexHandoff({ registry, vscode, bridge, baseHome }, request) {
  if (!vscode.workspace.isTrusted) return { ok: false, accepted: false, error: "Side Chat handoff requires a trusted workspace" };
  const provider = registry.get("codex");
  const { projectPath, sourceHarness, sourceSessionId, targetSessionId, targetTitle, prompt, mode = "continue" } = request;
  const taskId = request.taskId || (sourceSessionId ? undefined : randomUUID());
  const route = {
    baseHome, projectPath, sourceHarness, sourceSessionId, targetHarness: "codex", targetSessionId, mode, taskId,
    lookupTarget: provider.findHandoffThread.bind(provider),
  };
  let receipt;
  let dispatching = false;
  try {
    return await withHandoffReservation(route, async () => {
      if (targetTitle) {
        if (targetSessionId || mode === "new") {
          return { ok: false, accepted: false, error: "Specify a target title, target ID, or new task separately" };
        }
        const matches = namedCandidates(provider.listHandoffThreads(projectPath), targetTitle);
        if (matches.length !== 1) {
          return { ok: false, accepted: false, taskId, code: matches.length ? "HANDOFF_AMBIGUOUS" : "HANDOFF_TARGET_UNAVAILABLE",
            error: "No unique matching Codex conversation title in this workspace", candidates: choices(matches) };
        }
        route.targetSessionId = matches[0].id;
      }
      let sessionId;
      try {
        ({ sessionId } = resolveHandoff(route));
      } catch (error) {
        if (!["HANDOFF_UNBOUND", "HANDOFF_AMBIGUOUS", "HANDOFF_TARGET_UNAVAILABLE"].includes(error.code)) throw error;
        return { ok: false, accepted: false, code: error.code, error: error.message, taskId, candidates: choices(provider.listHandoffThreads(projectPath)) };
      }

      dispatching = true;
      receipt = await registry.sendPrompt("codex", vscode, bridge, {
        sideChatHandoff: true, mode: "extension", projectPath, prompt, sessionId,
        deadline: request.deadline, signal: request.signal,
      });
      if (receipt.accepted !== true) return { ...receipt, taskId };
      try {
        recordHandoff({ ...route, sessionId: receipt.sessionId });
      } catch (error) {
        // 发送已确认，落盘错误只报告给调用方，避免为了修复绑定重复发消息。
        return { ...receipt, taskId, warning: "Turn accepted. Could not save its task binding: " + error.message };
      }
      return { ...receipt, taskId };
    });
  } catch (error) {
    if (receipt) return { ...receipt, taskId, warning: error.message };
    return { ok: false, accepted: dispatching ? null : false, code: error.code, error: error.message, taskId };
  }
}

module.exports = { sendCodexHandoff };
