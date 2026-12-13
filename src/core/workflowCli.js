// 工作流只认 CLI 的最终答复。侧聊预填、剪贴板和“进程已启动”均不能解锁下游。
"use strict";
const { execFileAsync } = require("./cliProcesses");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const ENGINES = ["codex", "claude", "antigravity"];

// 保留用户选择的顶层模型，不把整份 CLI 配置及其外部工具带入自动流程。
function codexModelArgs() {
  try {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const root = fs.readFileSync(path.join(home, "config.toml"), "utf8").split(/^\s*\[/m, 1)[0];
    const model = root.match(/^\s*model\s*=\s*["']([\w.-]+)["']/m)?.[1];
    if (model) return ["--model", model];
  } catch {
    /* 未指定时采用本机 CLI 默认模型 */
  }
  return [];
}

// 输入仅进标准输入，不写命令行或额外的会话文件。
function invocation(engine, prompt, writable) {
  if (writable && engine !== "codex") throw new Error("Workspace editing requires a Codex checkpoint");
  if (engine === "codex")
    return {
      args: [
        "exec",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
        ...codexModelArgs(),
        "-s",
        writable ? "workspace-write" : "read-only",
        "-c",
        'approval_policy="never"',
        "-c",
        "sandbox_workspace_write.network_access=false",
        "-c",
        'web_search="disabled"',
        "-",
      ],
      input: prompt,
    };
  if (engine === "claude")
    return {
      args: [
        "-p",
        "--no-session-persistence",
        "--output-format",
        "json",
        "--restricted",
        "--safe-mode",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--permission-mode",
        "dontAsk",
        "--tools",
        "Read,Grep,Glob",
      ],
      input: prompt,
    };
  if (engine !== "antigravity") throw new Error("Unknown workflow engine");
  return {
    args: [
      "--mode",
      "plan",
      "--sandbox",
      "--disable-slash-commands",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--settings",
      JSON.stringify({
        permissions: {
          deny: ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "read_url(*)"],
        },
      }),
    ],
    input: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
  };
}

// 识别各家的终态，截断、错误和缺失结果都必须人工核对。
function parseReply(engine, stdout) {
  if (engine === "claude") {
    const final = JSON.parse(stdout);
    return final.type === "result" && final.subtype === "success" && !final.is_error ? final.result : "";
  }
  let answer = "",
    complete = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    if (engine === "antigravity") {
      if (e.event === "result" && e.result?.status === "SUCCESS") {
        complete = true;
        answer = e.result.response;
      } else if (e.event === "result" || e.event === "error") return "";
    } else {
      if (e.type === "turn.failed" || e.type === "error") return "";
      if (e.type === "item.completed" && e.item?.type === "agent_message") answer = e.item.text;
      if (e.type === "turn.completed") complete = true;
    }
  }
  return complete ? answer : "";
}

// 日志、文件名和模型生成的正文都不能授权跨供应商转交。
function quotaFailure(engine, stdout) {
  try {
    const last = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
    let error;
    if (engine === "codex" && last.type === "turn.failed") error = last.error;
    if (engine === "claude" && last.type === "result" && last.is_error) error = last.error;
    if (engine === "antigravity" && last.event === "result" && last.result?.status === "ERROR") error = last.result.error;
    const code = typeof error === "string" ? error : error?.code;
    return ["insufficient_quota", "usage_limit_reached", "quota_exhausted", "resource_exhausted"].includes(code?.toLowerCase?.());
  } catch {
    return false;
  }
}

async function runWorkflowCli({ binary, engine, projectPath, prompt, writable, signal }, execute = execFileAsync) {
  if (!binary) return { error: "CLI unavailable. Check installation and sign-in." };
  if (signal?.aborted) return { error: "Cancelled" };
  const { args, input } = invocation(engine, prompt, writable);
  const env = { ...process.env, MHH_EPHEMERAL_SIDE: "1", MHH_WORKFLOW: "1" };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const result = await execute(binary, args, 300000, { input, env, cwd: projectPath, signal });
  if (signal?.aborted) return { error: "Cancelled" };
  if (result.killed || result.signal) return { error: "CLI stopped. Check the project before retrying." };
  if (quotaFailure(engine, result.stdout)) return { quota: true, error: "Provider quota exhausted" };
  if (!result.ok) return { error: "CLI failed. Check sign-in, permissions and CLI version." };
  let answer;
  try {
    answer = parseReply(engine, result.stdout);
  } catch {
    /* 无有效的最终回执 */
  }
  if (typeof answer !== "string" || !answer.trim()) return { error: "No verified final response. Check the run before retrying." };
  if (answer.length > 120000) return { error: "Result exceeds 120,000 characters. Split this task before retrying." };
  return { answer: answer.trim() };
}

module.exports = { ENGINES, runWorkflowCli };
