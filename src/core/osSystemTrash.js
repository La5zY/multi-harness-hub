/**
 * Cross-platform OS System Trash adapter for non-VS-Code hosts (Orca trusted worker & standalone MCP).
 * 跨平台系统废纸篓适配器（供 Orca 独立宿主进程与独立 MCP 服务安全调用，兼容 removePathWithTrash 契约）。
 *
 * Design invariants / 设计约束：
 * 1. Never modifies `removePathWithTrash(null, ...)` semantics (null still throws `System Trash is unavailable`).
 * 2. In isolated test/sandbox environments (`baseHome !== HOME`), moves items atomically into `<baseHome>/.Trash/`
 *    so automated tests never touch the user's real OS Trash.
 * 3. On macOS (`darwin`), invokes native `/usr/bin/trash` (`NSFileManager.trashItemAtURL`, zero Finder AppleScript TCC popups,
 *    supports Finder "Put Back" and external volumes), with atomic `~/.Trash` rename fallback.
 * 4. On Linux, tries `gio trash` / `trash-put`, falling back to Freedesktop XDG `~/.local/share/Trash/{files,info}`.
 * 5. On Windows (`win32`), uses `Microsoft.VisualBasic.FileIO.FileSystem` `SendToRecycleBin` via env-passed target path.
 * 6. Always verifies the original path is `ENOENT` on disk before resolving; otherwise throws so `trashSessionFiles`
 *    keeps its pending receipt intact for safe retry.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { HOME, normalizePath } = require("./workspacePaths");

function runExecFile(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: opts.timeoutMs || 12000,
        windowsHide: true,
        env: opts.env || process.env,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          error: err ? stderr?.toString().trim() || err.message : "",
          stdout: stdout?.toString() || "",
        });
      }
    );
  });
}

function buildUniqueTrashDest(trashFilesDir, sourcePath) {
  const ext = path.extname(sourcePath);
  const stem = path.basename(sourcePath, ext) || "item";
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const suffix =
      attempt === 0
        ? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        : `${Date.now()}-${attempt}-${Math.random().toString(36).slice(2, 9)}`;
    const candidateName = `${stem}-${suffix}${ext}`;
    const candidatePath = path.join(trashFilesDir, candidateName);
    if (!fs.existsSync(candidatePath)) {
      return { candidateName, candidatePath };
    }
  }
  const fallbackName = `${stem}-${process.pid}-${Date.now()}${ext}`;
  return {
    candidateName: fallbackName,
    candidatePath: path.join(trashFilesDir, fallbackName),
  };
}

function moveIntoTrashDirectorySync(normTarget, trashFilesDir) {
  fs.mkdirSync(trashFilesDir, { recursive: true, mode: 0o700 });
  const { candidateName, candidatePath } = buildUniqueTrashDest(trashFilesDir, normTarget);
  try {
    fs.renameSync(normTarget, candidatePath);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      fs.cpSync(normTarget, candidatePath, {
        recursive: true,
        dereference: false,
        errorOnExist: true,
        force: false,
      });
      fs.lstatSync(candidatePath);
      fs.rmSync(normTarget, { recursive: true, force: false });
    } else {
      throw err;
    }
  }
  return { candidateName, candidatePath };
}

function assertRemovedFromSource(normTarget) {
  try {
    fs.lstatSync(normTarget);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  throw new Error(`System Trash did not remove target path: ${normTarget}`);
}

/**
 * Move a file or directory to OS System Trash (or `<baseHome>/.Trash` when `baseHome` is an isolated test root).
 * 将指定文件或目录安全移入系统废纸篓（隔离测试环境移入 `<baseHome>/.Trash`）。
 */
async function movePathToOsSystemTrash(targetPath, { baseHome = HOME } = {}) {
  const norm = normalizePath(targetPath);
  if (!norm) return false;

  let stat;
  try {
    stat = fs.lstatSync(norm);
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }

  const homeNorm = normalizePath(HOME);
  const baseNorm = normalizePath(baseHome || HOME);
  if (
    norm === "/" ||
    /^[A-Za-z]:[\\/]?$/.test(norm) ||
    norm === homeNorm ||
    (baseNorm && norm === baseNorm)
  ) {
    throw new Error("Refusing to delete system root or user home directory");
  }

  // [ZH] 隔离沙盒 / 单元测试模式：绝不触碰真实系统废纸篓，统一原子移入 <baseHome>/.Trash
  // [EN] Isolated test/sandbox mode: never touch real user OS Trash; move atomically into <baseHome>/.Trash
  if (baseNorm && homeNorm && baseNorm !== homeNorm) {
    moveIntoTrashDirectorySync(norm, path.join(baseNorm, ".Trash"));
    assertRemovedFromSource(norm);
    return true;
  }

  if (process.platform === "darwin") {
    if (fs.existsSync("/usr/bin/trash")) {
      const res = await runExecFile("/usr/bin/trash", [norm]);
      if (res.ok) {
        try {
          assertRemovedFromSource(norm);
          return true;
        } catch {}
      }
    }
    moveIntoTrashDirectorySync(norm, path.join(homeNorm, ".Trash"));
    assertRemovedFromSource(norm);
    return true;
  }

  if (process.platform === "win32") {
    const isDir = stat.isDirectory() && !stat.isSymbolicLink();
    const psScript = isDir
      ? "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:MHH_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')"
      : "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:MHH_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')";
    const res = await runExecFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        timeoutMs: 15000,
        env: { ...process.env, MHH_TRASH_TARGET: path.resolve(norm) },
      }
    );
    if (!res.ok) {
      throw new Error(`Windows Recycle Bin failed: ${res.error || "unknown error"}`);
    }
    assertRemovedFromSource(norm);
    return true;
  }

  // Linux / Freedesktop XDG Trash
  for (const [bin, args] of [
    ["gio", ["trash", "--", norm]],
    ["trash-put", ["--", norm]],
  ]) {
    const res = await runExecFile(bin, args);
    if (res.ok) {
      try {
        assertRemovedFromSource(norm);
        return true;
      } catch {}
    }
  }

  const xdgDataHome = normalizePath(process.env.XDG_DATA_HOME || "") || path.join(homeNorm, ".local", "share");
  const xdgTrashRoot = path.join(xdgDataHome, "Trash");
  const xdgFilesDir = path.join(xdgTrashRoot, "files");
  const xdgInfoDir = path.join(xdgTrashRoot, "info");
  fs.mkdirSync(xdgFilesDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(xdgInfoDir, { recursive: true, mode: 0o700 });
  const { candidateName, candidatePath } = buildUniqueTrashDest(xdgFilesDir, norm);
  const deletionDate = new Date().toISOString().slice(0, 19);
  const encodedPath = norm
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const infoFile = path.join(xdgInfoDir, `${candidateName}.trashinfo`);
  fs.writeFileSync(
    infoFile,
    `[Trash Info]\nPath=${encodedPath}\nDeletionDate=${deletionDate}\n`,
    { mode: 0o600 }
  );
  try {
    fs.renameSync(norm, candidatePath);
  } catch (err) {
    try {
      fs.unlinkSync(infoFile);
    } catch {}
    if (err && err.code === "EXDEV") {
      fs.cpSync(norm, candidatePath, {
        recursive: true,
        dereference: false,
        errorOnExist: true,
        force: false,
      });
      fs.writeFileSync(
        infoFile,
        `[Trash Info]\nPath=${encodedPath}\nDeletionDate=${deletionDate}\n`,
        { mode: 0o600 }
      );
      fs.lstatSync(candidatePath);
      fs.rmSync(norm, { recursive: true, force: false });
    } else {
      throw err;
    }
  }
  assertRemovedFromSource(norm);
  return true;
}

/**
 * Create a minimal `vscodeApi`-compatible System Trash adapter for `removePathWithTrash`.
 * 创建兼容 `removePathWithTrash` 契约的纯 Node 系统废纸篓宿主适配器。
 */
function createOsSystemTrashVscodeAdapter({ baseHome = HOME } = {}) {
  return {
    isStandaloneOsTrashAdapter: true,
    Uri: {
      file(fsPath) {
        return { scheme: "file", fsPath: String(fsPath || "") };
      },
    },
    workspace: {
      fs: {
        async delete(uri, options = {}) {
          if (options && options.useTrash === false) {
            throw new Error("Direct non-Trash deletion is prohibited by System Trash adapter");
          }
          const rawTarget = typeof uri === "string" ? uri : uri?.fsPath || "";
          await movePathToOsSystemTrash(rawTarget, { baseHome });
        },
      },
    },
  };
}

module.exports = {
  movePathToOsSystemTrash,
  createOsSystemTrashVscodeAdapter,
};
