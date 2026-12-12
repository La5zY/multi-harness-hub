// 区分用户点选、原生会话焦点和后台活动
"use strict";

// Only an explicit native session or Home observation can supersede a local selection.
function resolveSessionFocus(harness, state = {}, detected) {
  const selected = state.openSessionKey || "";
  const current = selected.startsWith(harness + ":") ? selected : "";
  if (!detected?.sessionId && !detected?.isHomeScreen) return current;
  const candidate = detected.isHomeScreen ? "" : harness + ":" + detected.sessionId;
  if (candidate === current) return current;
  if (state.launchLocked) return current;
  const baseline = Number(state.selectedAt || 0);
  if (baseline && Number(detected.focusedAt || 0) <= baseline) return current;
  return candidate;
}

module.exports = { resolveSessionFocus };
