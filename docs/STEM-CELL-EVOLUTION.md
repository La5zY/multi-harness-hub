# Stem-Cell Architecture & Local Intelligence Omni-Search (`v2.8.0`)

## Overview

Multi-Harness Hub `v2.8.0` introduces two foundational native Rust subsystems in `rust/crates/mhh-engine` (compiled into Universal macOS `arm64 + x86_64` binaries for both `mhh_napi.node` and `mhh-core.bin`):

1. **Unified Local Intelligence Omni-Search (`rust/crates/mhh-engine/src/search.rs`)**:
   - Replaces fragmented per-sidebar search boxes with a single `⌘K` / `⌥⌘P` 2-column Spotlight across Orca and VS Code.
   - Hybrid scoring combining **BM25F** field weighting, **Smith-Waterman** camelCase/acronym fuzzy alignment, **ASCII trigrams + CJK bigrams**, **`4.2x` code symbol declaration boost**, and **`file:line` jump-to-edit** across **Memory & Skills**, **Source Code & Files**, and **Deep Multi-Vendor Agent Conversations**.
2. **Stem-Cell Polyglot Evolution Engine (`rust/crates/mhh-engine/src/evolution.rs`)**:
   - Evaluates any workspace across five workload axes (`ioPressure`, `memoryGcPressure`, `computePressure`, `concurrencyPressure`, `hostUiCoupling`) while respecting host ABI constraints (`VS Code Extension Host`, `Signed Electron/Orca UDS boundary`, `Cargo`, `Python`).
   - Synthesizes an actionable 4-phase **Strangler-Fig + Differential Shadow Verification** plan and maps how capabilities scale along the **7-Tier Regenerative Cascade** (`01 Skill → 02 Project → 03 Agent → 04 Model → 05 Product → 06 System → 07 Organization`).
