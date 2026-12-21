#!/usr/bin/env node
/**
 * [ZH] 零外部依赖的 Rust 核心引擎双架构通用二进制构建脚本（`aarch64-apple-darwin` + `x86_64-apple-darwin` Universal Binary）
 * [EN] Zero-dependency Universal Binary builder for Multi-Harness Hub's Rust core daemon (`mhh-core.bin`) and Node-API accelerator (`mhh_napi.node`).
 */
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const MANIFEST = path.join(ROOT, "rust", "Cargo.toml");
const TARGET_ROOT = path.join(ROOT, "rust", "target");

function resolveCargoBinary() {
  const candidates = [
    process.env.CARGO,
    path.join(os.homedir(), ".cargo", "bin", "cargo"),
    "/opt/homebrew/bin/cargo",
    "/usr/local/bin/cargo",
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return "cargo";
}

function buildRustArtifacts() {
  const cargo = resolveCargoBinary();
  const cargoBinDir = path.dirname(cargo);
  const homeDir = os.homedir();
  const remapFlags = [
    `--remap-path-prefix=${ROOT}=/mhh`,
    `--remap-path-prefix=${homeDir}=/builder`,
  ].join(" ");
  const env = {
    ...process.env,
    PATH: `${cargoBinDir}:${process.env.PATH || ""}`,
    MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET || "11.0",
    RUSTFLAGS: [process.env.RUSTFLAGS || "", remapFlags].filter(Boolean).join(" "),
  };

  if (process.platform === "darwin") {
    const targets = ["aarch64-apple-darwin", "x86_64-apple-darwin"];
    for (const triple of targets) {
      execFileSync(
        cargo,
        ["build", "--release", "--manifest-path", MANIFEST, "--target", triple],
        { cwd: ROOT, env, stdio: "inherit" }
      );
    }

    const outDir = path.join(ROOT, "native", "darwin-universal");
    fs.mkdirSync(outDir, { recursive: true });

    const outDaemon = path.join(outDir, "mhh-core.bin");
    const outNapi = path.join(outDir, "mhh_napi.node");

    execFileSync(
      "/usr/bin/lipo",
      [
        "-create",
        "-output",
        outDaemon,
        path.join(TARGET_ROOT, "aarch64-apple-darwin", "release", "mhh-core"),
        path.join(TARGET_ROOT, "x86_64-apple-darwin", "release", "mhh-core"),
      ],
      { cwd: ROOT, stdio: "inherit" }
    );
    fs.chmodSync(outDaemon, 0o755);

    execFileSync(
      "/usr/bin/lipo",
      [
        "-create",
        "-output",
        outNapi,
        path.join(TARGET_ROOT, "aarch64-apple-darwin", "release", "libmhh_napi.dylib"),
        path.join(TARGET_ROOT, "x86_64-apple-darwin", "release", "libmhh_napi.dylib"),
      ],
      { cwd: ROOT, stdio: "inherit" }
    );
    fs.chmodSync(outNapi, 0o644);

    const daemonKb = (fs.statSync(outDaemon).size / 1024).toFixed(1);
    const napiKb = (fs.statSync(outNapi).size / 1024).toFixed(1);
    const lipoDaemon = execFileSync("/usr/bin/lipo", ["-info", outDaemon], { encoding: "utf8" }).trim();
    const lipoNapi = execFileSync("/usr/bin/lipo", ["-info", outNapi], { encoding: "utf8" }).trim();
    console.log(`[mhh-rust] Built Universal Daemon: ${outDaemon} (${daemonKb} KB) | ${lipoDaemon}`);
    console.log(`[mhh-rust] Built Universal N-API : ${outNapi} (${napiKb} KB) | ${lipoNapi}`);
    return { outDaemon, outNapi };
  }

  // Non-macOS native build fallback
  execFileSync(cargo, ["build", "--release", "--manifest-path", MANIFEST], {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  const platKey = `${process.platform}-${process.arch}`;
  const outDir = path.join(ROOT, "native", platKey);
  fs.mkdirSync(outDir, { recursive: true });
  const exeExt = process.platform === "win32" ? ".exe" : "";
  const libName =
    process.platform === "win32"
      ? "mhh_napi.dll"
      : process.platform === "darwin"
        ? "libmhh_napi.dylib"
        : "libmhh_napi.so";
  const outDaemon = path.join(outDir, `mhh-core.bin${exeExt}`);
  const outNapi = path.join(outDir, "mhh_napi.node");
  fs.copyFileSync(path.join(TARGET_ROOT, "release", `mhh-core${exeExt}`), outDaemon);
  fs.copyFileSync(path.join(TARGET_ROOT, "release", libName), outNapi);
  try {
    fs.chmodSync(outDaemon, 0o755);
  } catch {}
  return { outDaemon, outNapi };
}

if (require.main === module) {
  buildRustArtifacts();
}

module.exports = { buildRustArtifacts };
