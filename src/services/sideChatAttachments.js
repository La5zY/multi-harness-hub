"use strict";

async function deliverSideChatDrop(vscode, bridge, registry, harness, msg) {
  const invalidPaths = [];
  const filePaths = [];
  for (const fp of Array.isArray(msg.filePaths) ? msg.filePaths : []) {
    if (typeof fp === "string" && fp.trim()) filePaths.push(fp);
  }
  for (const raw of Array.isArray(msg.uris) ? msg.uris : []) {
    try {
      const parsed = vscode.Uri.parse(String(raw));
      if (parsed.scheme === "file" && parsed.fsPath) {
        filePaths.push(parsed.fsPath);
      } else {
        invalidPaths.push({ path: String(raw), error: "Expected a local file URI." });
      }
    } catch (error) {
      invalidPaths.push({ path: String(raw), error: error.message });
    }
  }
  const uploadedEntries = (Array.isArray(msg.entries) ? msg.entries : []).filter(entry =>
    entry && typeof entry.relPath === "string" && entry.relPath.trim()
  );
  const preparationFailures = (Array.isArray(msg.failures) ? msg.failures : []).filter(failure =>
    failure && typeof failure.error === "string" && failure.error.trim()
  ).map(failure => ({
    path: typeof failure.path === "string" ? failure.path : "",
    error: failure.error,
  }));
  preparationFailures.push(...invalidPaths);
  if (filePaths.length === 0 && uploadedEntries.length === 0) {
    showAttachmentResult(vscode.window, harness, {
      ok: false, status: "failed", failures: preparationFailures,
      error: "No attachable local files were received.",
    });
    return;
  }
  let result;
  try {
    result = await bridge.attachFilesToSideChat({
      filePaths,
      uploadedEntries,
      targetHarness: harness,
      registry,
    });
  } catch (error) {
    result = { ok: false, status: "failed", error: error?.message || String(error) };
  }
  if (preparationFailures.length > 0) {
    const bridgeFailures = Array.isArray(result?.failures) ? result.failures : [];
    const copied = result?.status === "copied" || result?.via === "clipboard";
    result = {
      ...result,
      status: !result?.ok ? "failed" : copied ? "copied" : "partial",
      dispatchedCount: copied ? 0 : result?.dispatchedCount ?? result?.count ?? 0,
      failures: [
        ...preparationFailures,
        ...bridgeFailures,
        ...(!result?.ok && bridgeFailures.length === 0
          ? [{ path: "", error: result?.error || "No attachment delivery result was received." }] : []),
      ],
    };
  }
  showAttachmentResult(vscode.window, harness, result);
}

function showAttachmentResult(window, harness, result) {
  const label = harness === "codex" ? "Codex" : harness === "claude" ? "Claude Code" : "Antigravity";
  const failures = Array.isArray(result?.failures) ? result.failures : [];
  const details = failures.slice(0, 3).map(failure =>
    [failure.path, failure.error].filter(Boolean).join(": ")
  ).filter(Boolean).join("; ") || result?.error || "No attachment delivery result was received.";
  if (result?.status === "partial") {
    window.showWarningMessage(
      `${label}: sent ${result.dispatchedCount || 0} attachment request(s); ${failures.length} item(s) failed. Check the chat input. ${details}`
    );
  } else if (!result?.ok || result.status === "failed") {
    window.showErrorMessage(`${label} attachment delivery failed: ${details}`);
  } else if (result.status === "copied" || result.via === "clipboard") {
    window.showWarningMessage(
      `${label}: only file paths were copied; no attachments were added. Paste the paths into the chat input to continue.` +
      (failures.length ? ` ${failures.length} item(s) failed: ${details}` : "")
    );
  }
}

module.exports = { deliverSideChatDrop };
