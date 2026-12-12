// 按窗口记录并恢复挂载工作区后要继续的操作
"use strict";

function createPostMountActions(globalState, windowIdentity, standalonePath) {
  const key = "harnessHub.pendingPostMountAction." + windowIdentity;
  return {
    async save(action) {
      if (!windowIdentity) return false;
      await globalState.update(key, { ...action, savedAt: Date.now() });
      return true;
    },
    async clear() {
      if (windowIdentity) await globalState.update(key, undefined);
    },
    async consume(folders) {
      if (!windowIdentity || folders?.length !== 1 || folders[0]?.uri?.fsPath !== standalonePath) return null;
      const action = globalState.get(key);
      if (!action) return null;
      await globalState.update(key, undefined);
      return Date.now() - action.savedAt < 30000 && action.harness ? action : null;
    },
  };
}

module.exports = { createPostMountActions };
