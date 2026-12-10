"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: delay } = require("node:timers/promises");
const { mergeSessionGroups } = require("../src/core/sessionGroups");

// 在专用用户目录内使用真实扩展打开两份合成原生记录，再读取编辑器实际渲染的网页。
async function run() {
  const { chromium } = require("playwright-core");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-history-editor-"));
  const home = path.join(temp, "home");
  const profile = path.join(temp, "profile");
  const workspace = path.join(temp, "workspace");
  const nativeDir = path.join(home, ".codex", "sessions");
  fs.mkdirSync(nativeDir, { recursive: true });
  fs.mkdirSync(workspace);
  fs.mkdirSync(path.join(profile, "User"), { recursive: true });
  fs.writeFileSync(path.join(profile, "User", "settings.json"), JSON.stringify({
    "workbench.startupEditor": "none", "harnessHub.autoFollowSystemTheme": false, "harnessHub.autoMountStandaloneWorkspace": false,
  }));
  const db = new DatabaseSync(path.join(nativeDir, "..", "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, cwd TEXT, rollout_path TEXT, archived INTEGER)");
  const ids = ["test-primary", "test-source"];
  try {
    for (const [i, id] of ids.entries()) {
      const file = path.join(nativeDir, "rollout-" + id + ".jsonl");
      const timestamp = new Date(1000 + i).toISOString();
      fs.writeFileSync(file, [
        { type: "session_meta", payload: { id } },
        { timestamp, type: "event_msg", payload: { type: "user_message", message: "Rendered message " + i } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      db.prepare("INSERT INTO threads VALUES (?,?,?,?,0)").run(id, "Native title " + i, workspace, file);
    }
  } finally { db.close(); }
  mergeSessionGroups("codex:" + ids[0], ["codex:" + ids[1]], home);
  const testRunner = path.join(temp, "open.cjs");
  fs.writeFileSync(testRunner, `
    exports.run = async () => {
      const vscode = require("vscode"), fs = require("node:fs");
      if (require("node:os").homedir() !== process.env.HUB_FIXTURE_HOME) throw Error("Unexpected user profile");
      await vscode.extensions.getExtension("open-harness.multi-harness-hub").activate();
      await vscode.commands.executeCommand("harnessHub.viewMergedHistory", "codex:test-primary");
      for(let i=0;i<240&&!fs.existsSync(process.env.HUB_FIXTURE_DONE);i++) await new Promise(r=>setTimeout(r,250));
    };
  `);
  const done = path.join(temp, "verified");
  // 仅把原生对话数据隔离到扩展宿主；macOS 桌面进程不使用虚构的登录用户目录。
  const extensionEnv = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"), XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"), HUB_FIXTURE_HOME: home, HUB_FIXTURE_DONE: done };
  const env = process.platform === "darwin"
    ? { ...process.env }
    : { ...process.env, ...extensionEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const host = spawn(process.env.VSCODE_EXECUTABLE, [
    ...(process.platform === "linux" ? ["--no-sandbox"] : []), "--remote-debugging-port=0", "--disable-gpu",
    "--skip-welcome", "--disable-workspace-trust", "--disable-extensions", "--locale=en",
    "--use-inmemory-secretstorage", "--extensionEnvironment=" + JSON.stringify(extensionEnv),
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    "--user-data-dir=" + profile, "--extensions-dir=" + path.join(temp, "extensions"),
    "--extensionDevelopmentPath=" + path.resolve(__dirname, ".."), "--extensionTestsPath=" + testRunner, workspace,
  ], { env, stdio: ["ignore", "pipe", "pipe"] });
  // 宿主退出测试模式或渲染进程无法响应时，给独立实例设置总时限。
  const watchdog = setTimeout(() => host.kill("SIGKILL"), 90000);
  watchdog.unref();
  let log = "", cdp;
  for (const stream of [host.stdout, host.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-8000); });
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    for (let i=0; i<250 && !fs.existsSync(portFile) && host.exitCode === null; i++) await delay(100);
    if (!fs.existsSync(portFile)) throw Error("VS Code failed to start. " + log);
    cdp = await chromium.connectOverCDP("http://127.0.0.1:" + fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]);
    let found = false;
    for (let i=0; i<160 && host.exitCode === null && !found; i++) {
      for (const page of cdp.contexts()[0].pages()) for (const frame of page.frames()) {
        const texts = await frame.locator("#items article pre").allTextContents().catch(() => []);
        if (!texts.length) continue;
        assert.deepEqual(texts, ["Rendered message 0", "Rendered message 1"]);
        assert.equal(await frame.getByRole("button", { name: /Continue.*Native title 0/ }).count(), 1);
        found = true;
        break;
      }
      if (!found) await delay(200);
    }
    assert.ok(found, "Merged history did not render. " + log);
    console.log("Real VS Code rendered both native histories and the target Continue action.");
  } finally {
    fs.writeFileSync(done, "");
    if (cdp) await cdp.close().catch(() => {});
    if (host.exitCode === null && host.signalCode === null) {
      const exited = new Promise(resolve => host.once("exit", resolve));
      host.kill();
      const fallback = setTimeout(() => host.kill("SIGKILL"), 3000);
      fallback.unref();
      await exited;
      clearTimeout(fallback);
    }
    clearTimeout(watchdog);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
