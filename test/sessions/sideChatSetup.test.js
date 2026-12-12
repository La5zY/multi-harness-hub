// 验证侧聊设置检查和 Claude 新版界面的启用条件
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { SideChatSetup } = require("../../src/services/sideChatSetup");

function fixture() {
  const calls = [], settings = {}, state = new Map();
  const host = {
    env: {},
    extensions: { getExtension: id => id === "anthropic.claude-code" && settings.installed },
    workspace: { getConfiguration: section => ({
      get: key => key === "enabledHarnesses" ? ["claude"] : undefined,
      inspect: key => key === "newLook" && settings.supported ? {
        defaultValue:false, globalValue:settings.newLook,
      } : undefined,
      update: async (key, value, scope) => {
        calls.push([section,key,value,scope]);
        settings[key] = value;
      },
    }) },
    ConfigurationTarget: { Global: 1 },
    window: {
      state: { focused:true },
      showInformationMessage: async (_prompt, action) => {
        calls.push(action);
        return action;
      },
    },
    commands: { executeCommand: async name => calls.push(name) },
  };
  const setup = new SideChatSetup(host, { get:key => state.get(key), update:(key,val) => state.set(key,val) });
  return { settings, calls, host, setup };
}

test("a late Claude install offers the new look once and only after the current glass bundle is active", async () => {
  const { settings, calls, setup } = fixture();
  await setup.offerClaudeLook();
  settings.installed = true;
  setup.glassActive = true;
  await setup.offerClaudeLook();
  settings.supported = true;
  setup.glassActive = false;
  await setup.offerClaudeLook();
  assert.deepEqual(calls, []);
  setup.glassActive = true;
  await Promise.all([setup.offerClaudeLook(), setup.offerClaudeLook()]);
  await setup.offerClaudeLook();
  assert.deepEqual(calls, ["Enable New Look", ["claudeCode","newLook",true,1], "Reload Window", "workbench.action.reloadWindow"]);
});

test("a previous preference, lost focus or an intervening settings edit wins over the setup prompt", async () => {
  const { settings, calls, host, setup } = fixture();
  setup.glassActive = true;
  Object.assign(settings, { installed:true, supported:true, newLook:false });
  await setup.offerClaudeLook();
  delete settings.newLook;
  host.window.state.focused = false;
  await setup.offerClaudeLook();
  host.window.state.focused = true;
  host.env.remoteName = "ssh-remote";
  await setup.offerClaudeLook();
  host.env.remoteName = undefined;
  host.window.showInformationMessage = async () => { settings.newLook = false; return "Enable New Look"; };
  await setup.offerClaudeLook();
  assert.deepEqual(calls, []);
});

test("declining onboarding leaves settings intact and manual setup can still enable the toolbar", async () => {
  const { settings, calls, host, setup } = fixture();
  setup.glassActive = true;
  Object.assign(settings, { installed:true, supported:true });
  const answers = ["Later", "Enable New Look", "Later"];
  host.window.showInformationMessage = async () => answers.shift();
  await setup.offerClaudeLook();
  await setup.offerClaudeLook();
  assert.deepEqual(calls, []);
  assert.ok(setup.inspectEnvironment().some(row => row.action === "claudeLook"));
  await setup.offerClaudeLook(true);
  assert.deepEqual(calls, [["claudeCode","newLook",true,1]]);
});
