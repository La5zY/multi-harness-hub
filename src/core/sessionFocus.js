// 区分用户点选、原生会话焦点和后台活动
"use strict";

// Only an explicit native session or Home observation newer than the recorded baseline is accepted.
function evaluateSessionFocus(harness, state = {}, detected) {
  const selected = state.openSessionKey || "";
  const current = selected.startsWith(harness + ":") ? selected : "";
  if (!detected?.sessionId && !detected?.isHomeScreen) {
    return { key: current, accepted: false };
  }
  const candidate = detected.isHomeScreen ? "" : harness + ":" + detected.sessionId;
  if (state.launchLocked) {
    return { key: current, accepted: false };
  }
  const hasBaseline =
    state.hasBaseline !== undefined
      ? Boolean(state.hasBaseline)
      : state.selectedAt !== undefined && Number(state.selectedAt) > 0;
  const baseline = Number(state.selectedAt || 0);
  if (hasBaseline && Number(detected.focusedAt || 0) <= baseline) {
    return { key: current, accepted: false };
  }
  return { key: candidate, accepted: true };
}

function resolveSessionFocus(harness, state = {}, detected) {
  return evaluateSessionFocus(harness, state, detected).key;
}

module.exports = { evaluateSessionFocus, resolveSessionFocus };
