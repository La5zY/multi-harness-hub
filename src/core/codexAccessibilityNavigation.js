// 在 macOS 上调度 Codex 原生轮次定位并处理超时
"use strict";

const { spawn } = require("node:child_process");
const { terminateOwnedChild } = require("./cliProcesses");
const path = require("node:path");

function navigateCodexAxTurn({ turnIndex, totalTurns, prompt, promptIsUnique, sessionId, editorPid, requireSessionMatch = false, sessionEvidence = [], referenceTurns = [], probeOnly = false, instant = false, signal } = {}) {
  const failure = reason => ({ ok: false, dispatched: false, keyboardSafe: false, sessionVerified: false, reason });
  if (process.platform !== "darwin") return Promise.resolve(failure("unsupported_platform"));
  if (signal?.aborted) return Promise.resolve(failure("cancelled"));
  return new Promise(resolve => {
    const helper = spawn("/usr/bin/osascript", ["-l", "JavaScript", path.join(__dirname, "codexAccessibilityNavigation.jxa.js")],
      { stdio: ["pipe", "pipe", "ignore"], signal });
    let output = "";
    // After an interrupted process we cannot tell whether an AX action already reached the host.
    const interrupted = reason => ({ ...failure(reason), dispatched: true });
    const timer = setTimeout(() => terminateOwnedChild(helper), instant ? 1200 : 18000);
    helper.stdout.setEncoding("utf8");
    helper.stdout.on("data", data => { if (output.length < 4096) output += data; });
    helper.stdin.on("error", () => {});
    helper.once("error", error => {
      clearTimeout(timer);
      if (signal?.aborted) terminateOwnedChild(helper);
      resolve(signal?.aborted ? interrupted("cancelled") : failure(error.code || "ax_unavailable"));
    });
    helper.once("close", code => {
      clearTimeout(timer);
      if (code === 0) {
        try { resolve(JSON.parse(output)); return; } catch {}
      }
      resolve(interrupted(signal?.aborted ? "cancelled" : "ax_interrupted"));
    });
    helper.stdin.end(JSON.stringify({ turnIndex, totalTurns, prompt, promptIsUnique, sessionId, editorPid, requireSessionMatch, sessionEvidence, referenceTurns, probeOnly, instant }));
  });
}

module.exports = { navigateCodexAxTurn };
