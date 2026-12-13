// 在全新和升级配置中验证安装包激活、命令和设置
"use strict";

// 只把测试探针作为开发扩展。被测 Hub 必须由宿主从实际安装的 VSIX 加载。
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const execute = require("node:util").promisify(execFile);
const { assertStandaloneCodeHost } = require("./fixtures/standaloneCodeHost");

async function probe() {
  const { setTimeout: delay } = require("node:timers/promises");
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const path = require("node:path");
  const vscode = require("vscode");
  const { HUB_TEST_ROOT: dir, HUB_TEST_VERSION: version } = process.env;
  assert.equal(require("node:os").homedir(), path.join(dir, "home"));
  const hub = vscode.extensions.getExtension("open-harness.multi-harness-hub");
  assert.equal(hub?.packageJSON.version, version);
  assert.equal(path.dirname(hub.extensionPath), path.join(dir, "extensions"));
  assert.equal(hub.packageJSON.publisher, "open-harness");
  for (const name of ["openai.chatgpt", "anthropic.claude-code", "google.google-antigravity", "illixion.vscode-vibrancy-continued"]) {
    assert.equal(vscode.extensions.getExtension(name), undefined);
  }
  // 不通过显式 activate 绕过用户首次启动路径。
  for (let i = 0; i < 120 && !hub.isActive; i++) await delay(100);
  assert.ok(hub.isActive, "Hub failed to start automatically");
  const commands = new Set(await vscode.commands.getCommands(true));
  for (const {command} of hub.packageJSON.contributes.commands) assert.ok(commands.has(command), command);
  for (const setting of Object.keys(hub.packageJSON.contributes.configuration.properties)) {
    assert.ok(vscode.workspace.getConfiguration().inspect(setting), setting);
  }
  await vscode.commands.executeCommand("harnessHub.sessionsView.focus");
  // 用当前宿主真实的 URI 转换验证窗口定位。没有向协议处理程序发送会话。
  const uri = vscode.Uri.parse(vscode.env.uriScheme + "://openai.chatgpt/local/check");
  const routed = await vscode.env.asExternalUri(uri);
  assert.equal(routed.path, uri.path);
  assert.equal(routed.scheme, uri.scheme);
  assert.equal(routed.authority, uri.authority);
  assert.match(new URLSearchParams(routed.query).get("windowId") || "", /^[1-9]\d*$/);
  const css = path.join(dir, "home", ".multi-harness-hub", "glass.css");
  const expected = fs.readFileSync(path.join(hub.extensionPath, "themes/glass.css"), "utf8");
  for (let i = 0; i < 60; i++) {
    try {
      if (fs.readFileSync(css, "utf8") === expected) break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(100);
  }
  assert.equal(fs.readFileSync(css, "utf8") === expected, true, "profile stylesheet not synchronized");
  const marker = path.join(dir, "home", ".multi-harness-hub", "test-upgrade.txt");
  if (process.env.HUB_TEST_UPGRADE === "yes") {
    assert.equal(fs.readFileSync(marker, "utf8"), "retain this user file");
  }
  if (process.env.HUB_TEST_CURRENT === "yes") {
    await delay(500);
    // 会话刷新只更新本机数据，不能顺带强制请求新闻订阅。
    const { NexusDashboardController } = require(path.join(hub.extensionPath, "src/services/nexusDashboardPanel"));
    const panel = NexusDashboardController.prototype;
    const original = panel.refresh;
    let forced = 0;
    panel.refresh = function (force) { if (force) forced++; };
    try {
      await vscode.commands.executeCommand("harnessHub.refreshSessions");
      assert.equal(forced, 0);
    } finally {
      panel.refresh = original;
    }
    assert.equal(vscode.workspace.getConfiguration("window").get("autoDetectColorScheme"), false,
      "a fresh install must respect an explicit appearance setting before Liquid Glass is enabled");
    // 工作区的根和打开的编辑器只决定当前环境。升级时保留旧版已登记的项目。
    const roots = vscode.workspace.workspaceFolders.map(f => f.uri.fsPath);
    const folder = roots.at(-1);
    const topology = path.join(dir, "home", ".multi-harness-hub", "project-topology.json");
    const read = () => fs.existsSync(topology) ? fs.readFileSync(topology, "utf8") : "";
    const registered = raw => raw ? Object.values(JSON.parse(raw).customProjects).map(p => p.path).sort() : [];
    const before = process.env.HUB_TEST_UPGRADE === "yes"
      ? fs.readFileSync(path.join(dir, "before-upgrade"), "utf8") : "";
    assert.deepEqual(registered(read()), registered(before));
    const file = path.join(folder, "file in project.md");
    const loose = path.join(dir, "loose.md");
    fs.writeFileSync(file, "project");
    fs.writeFileSync(loose, "standalone");
    await vscode.window.showTextDocument(vscode.Uri.file(loose), { preview: true });
    if (vscode.workspace.workspaceFile) {
      const extra = path.join(dir, "extra root");
      fs.mkdirSync(extra);
      assert.ok(vscode.workspace.updateWorkspaceFolders(roots.length, 0, { uri: vscode.Uri.file(extra) }));
      for (let i = 0; i < 50 && !vscode.workspace.workspaceFolders.some(f => f.uri.fsPath === extra); i++) {
        await delay(100);
      }
      assert.ok(vscode.workspace.workspaceFolders.some(f => f.uri.fsPath === extra));
    }
    assert.equal(read(), before, "previewing a file or changing workspace folders registered a project");
    const add = resource => vscode.commands.executeCommand("harnessHub.useAsProject", vscode.Uri.file(resource));
    const selected = await add(folder);
    assert.ok(selected.ok);
    assert.equal(selected.projectPath, folder);
    const explicit = read();
    assert.deepEqual(registered(explicit), [...new Set([...registered(before), folder])].sort());
    assert.equal((await add(file)).projectId, selected.projectId);
    assert.equal(read(), explicit, "file lookup rewrote the project hierarchy");
  }
  fs.writeFileSync(path.join(dir, "verified"), version);
}

// macOS 的外层超时只能结束 open。让测试宿主先收到探针失败，正常走自己的退出流程。
async function runMacProbe() {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("VSIX activation probe timed out")), 45000);
    });
    await Promise.race([probe(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// 参数可依次指定旧版和新版，使用同一个全新用户目录验收升级。
async function run() {
  assertStandaloneCodeHost();
  const binary = process.env.VSCODE_EXECUTABLE;
  assert.ok(binary, "set VSCODE_EXECUTABLE to the VS Code executable");
  const app = process.platform === "darwin" ? path.resolve(fs.realpathSync(binary), "../../..") : "";
  if (app) assert.equal(path.extname(app), ".app", "expected a VS Code .app/Contents/MacOS executable");
  const cliRoot = app ? path.join(app, "Contents/Resources/app") : path.dirname(binary);
  const cli = process.env.VSCODE_CLI || path.join(cliRoot, "bin", "code");
  const packages = process.argv.slice(2);
  assert.ok(packages.length, "provide a packaged VSIX");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hub-install-")));
  const home = path.join(dir, "home");
  const profile = path.join(dir, "profile");
  const runner = path.join(dir, "probe");
  const workspace = path.join(dir, "新项目 with spaces");
  const workspaceFile = path.join(dir, "multi-root.code-workspace");
  const verified = path.join(dir, "verified");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = ["--user-data-dir=" + profile, "--extensions-dir=" + path.join(dir, "extensions"),
    "--use-inmemory-secretstorage", ...(process.platform === "darwin" ? ["--use-mock-keychain"] : ["--no-sandbox"])];
  try {
    for (const p of [home, runner, workspace, path.join(profile, "User")]) fs.mkdirSync(p, {recursive:true});
    const nested = path.join(workspace, "inner");
    fs.mkdirSync(nested);
    fs.writeFileSync(workspaceFile, JSON.stringify({ folders: [
      { path: workspace, name: "Outer label" }, { path: nested, name: "Inner label" },
    ] }));
    fs.writeFileSync(path.join(runner, "package.json"), JSON.stringify({
      publisher:"fixture", name:"hub-install-probe", version:"1.0.0", engines:{ vscode:"^1.96.0" },
    }));
    const script = path.join(dir, "test.cjs");
    fs.writeFileSync(script, probe.toString() + "\nexports.run = " + (app ? runMacProbe.toString() : "probe"));
    fs.writeFileSync(path.join(profile, "User", "settings.json"), JSON.stringify({
      "telemetry.telemetryLevel":"off", "extensions.autoUpdate":false, "extensions.autoCheckUpdates":false,
      "workbench.startupEditor":"none", "update.mode":"none", "window.autoDetectColorScheme":false,
    }));
    for (const [index, vsix] of packages.entries()) {
      const settings = path.join(profile, "User", "settings.json");
      if (index > 0) {
        const topology = path.join(home, ".multi-harness-hub", "project-topology.json");
        fs.writeFileSync(path.join(dir, "before-upgrade"), fs.existsSync(topology) ? fs.readFileSync(topology) : "");
        const previous = JSON.parse(fs.readFileSync(settings, "utf8"));
        fs.writeFileSync(settings, JSON.stringify({ ...previous, "window.autoDetectColorScheme":false }));
      }
      const version = path.basename(vsix).match(/-(\d+\.\d+\.\d+)\.vsix$/)?.[1];
      assert.ok(version, "expected versioned VSIX filename");
      await execute(cli, [...args, "--install-extension", path.resolve(vsix), "--force"], {env, timeout:60000});
      const isolated = { HOME:home, USERPROFILE:home, CODEX_HOME:path.join(home,".codex"),
        CLAUDE_CONFIG_DIR:path.join(home,".claude"), XDG_CONFIG_HOME:path.join(home,".config"),
        XDG_DATA_HOME:path.join(home,".local","share"), HUB_TEST_ROOT:dir, HUB_TEST_VERSION:version,
        HUB_TEST_CURRENT:index === packages.length - 1 ? "yes" : "no", HUB_TEST_UPGRADE:index ? "yes" : "no" };
      const hostArgs = [...args, "--disable-gpu", "--disable-workspace-trust", "--skip-welcome",
        "--extensionEnvironment=" + JSON.stringify(isolated), "--extensionDevelopmentPath=" + runner,
        "--extensionTestsPath=" + script, packages.length === 1 ? workspaceFile : workspace];
      // 安装期间也可能有用户打开工作窗口，再检查一次。
      assertStandaloneCodeHost();
      const launchArgs = app ? ["-n", "-g", "-W", "-a", app, "--args", ...hostArgs] : hostArgs;
      await execute(app ? "/usr/bin/open" : binary, launchArgs, {
        timeout:60000, maxBuffer:2*1024*1024, env:app ? env : {...env,...isolated},
      });
      // open 只报告启动和等待结果，必须由本轮探针写入对应版本才算通过。
      assert.ok(fs.existsSync(verified), "VS Code exited without verifying Hub " + version);
      assert.equal(fs.readFileSync(verified, "utf8"), version);
      fs.unlinkSync(verified);
      fs.writeFileSync(path.join(home, ".multi-harness-hub", "test-upgrade.txt"), "retain this user file");
      console.log("Installed VSIX verified in isolated VS Code", version);
    }
  } finally {
    fs.rmSync(dir, { recursive:true, force:true, maxRetries:5 });
  }
}

run().catch(error => {
  console.error([error.message, error.stdout?.slice(-2000), error.stderr?.slice(-2000)].filter(Boolean).join("\n"));
  process.exitCode = 1;
});
