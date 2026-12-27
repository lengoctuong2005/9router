# UPGRADE_STATE.md - 9Router vNext (feat/9router-vnext)

Overall status: **DEPLOYED & VERIFIED (GEN-3..GEN-7 SOFTWARE WAVES COMPLETE)**. Built on branch `feat/9router-gen-next` in isolated worktree `/home/tuong/Projects/9router-gen-next` (forked from `vnext-hardfreeze-20261129`, leaving sibling fork WIP edits untouched). Durable pre-deploy snapshot `/home/tuong/.local/share/9router/release-snapshots/pre-gen-next-20261129` verified (`4,751` entries, SHA-256 `376f5e6d...`). Live `9router.service` runs with `BUILD_ID` `67HtdpdtUe-UOwl7mT1mV`, SQLite schema `v3` (`quick_check=ok`, `86` `providerConnections`, `5` `combos`), `doctor` `12/0/0`, `chaos` `5/5`, and `chaos --scenario dst-replay` `1/1`. See [UPGRADE_REPORT.md](UPGRADE_REPORT.md) for wave breakdown and deferred hardware/research boundaries.

| Current gate | Status | Evidence |
|---|---|---|
| Wave A (Gen-3 completion) | Verified (`c217252`) | `bwrapRunner.js` + `shellGuard.js` test lock, `fusionAgentic.js` hard-signal arbiter + cross-family diff reviewer, schema `v3` + persisted `driftProbe.js` + `banditRouter.js`, `executionDag.js` + `sleepCompute.js`; `57/57` tests PASS across 9 files. |
| Wave B (Gen-4 & Gen-5 kernel) | Verified (`69fbb59`) | `runtimeSteering.js` thrash index, `gearbox.js` SLA routing, `atomicBudget.js` 20% verification reserve, `taintGuard.js` Biba/BLP lattice + attenuable capability tokens + SLSA receipts, `dstHarness.js` + `chaos.js` `--seed`, `intentContract.js` + real `/usr/bin/z3` `z3Oracle.js`; `38/38` new/core tests PASS. |
| Wave C (Gen-6 & Gen-7 primitives) | Verified (`76175d7`) | `localDedupCache.js` Turn FST barrier + `pure_action_cache`, `cacheRoi.js` + `doctor.js` 30-day `DEAD_WEIGHT` pruner, `fusionAgentic.js` Brier Red-Team bounty, `driftProbe.js` logit JSD spot-proofs; `24/24` files (`196/196` tests) PASS sequentially. |
| Live production deploy (`feat/9router-gen-next`) | Verified | `79M` standalone bundle (`cli-build-artifacts.test.js` `8/8`), `BUILD_ID` `67HtdpdtUe-UOwl7mT1mV` parity, `/api/health` `200`, `/v1/models` `200`, schema `v3` (`86`/`5`), `doctor` `12/0/0`, `chaos` `5/5`, `chaos --scenario dst-replay --seed 2026` `PASS`. |

| Current gate | Status | Evidence |
|---|---|---|
| Shutdown lifecycle & MaxListeners | Verified | `p2-causal-ledger.test.js` 11/11 PASS across 6 reloads; 20/20 isolated files (164/164 tests) with 0 warnings. |
| Python and Rust hook enforcement + v3 OOB | Verified in isolation | Real hook subprocesses + `oob-approval.test.js` + `p4-taint-canary-2fa.test.js` 43/43 PASS; 70/70 Rust tests PASS. Same-UID isolation remains an accepted operational limit. |
| Cross-process budget & settlement lifecycle | Verified | `hard-budget-enforcement.test.js` + `p1-atomic-budget.test.js` PASS (retry renewal, `$0` release, cross-day guard, stream cancel/error, TTL/dead-PID reap, 7d prune). |
| Standalone build & staging smoke | Verified | 80 MB `cli/app` (`cli-build-artifacts.test.js` 8/8 PASS); staging `--3proc` `health` 200, `models` 200, unauth 401; `doctor` 11/1/0, `chaos` 5/5. |
| Pre-deploy online snapshot & restore | Verified | `/home/tuong/.9router/backups/release-snapshots/pre-deploy-20261129T1018Z` (`4,721` entries, `0700`/`0600`, `quick_check=ok`, `86` `providerConnections`, `5` `combos`). |
| Live production deploy | Verified | `9router.service` active on `127.0.0.1:20128` (no Tailscale Serve/Funnel, 7/7 `POST` spoof probes `403`), `BUILD_ID` `2zIWwI7qFGExUyiWX4Wtc` + hooks parity confirmed, `/api/health` `200`, `/v1/models` `200` (`188`), `data.sqlite` `quick_check=ok` (`86`/`5`), `doctor` `12/0/0`, `chaos` `5/5`. |

| ID | Hạng mục | Trạng thái | Commit Hash | Bằng chứng Test |
|---|---|---|---|---|
| P0-1 | Nhánh `feat/9router-vnext`, backup `$DATA_DIR` an toàn và harness test cô lập | DONE | `3b08435` | `p0-isolated-backup.test.js` 2/2 PASS; 4 DB backup `quickCheck=ok` mode `0600` |
| P0-2 | Edge Secret Redactor thống nhất (`requestLogger.js`, `requestDetailsRepo.js`, `promptVault.js`, `knowledgeBroker.js`, `agentBoard.js`) | DONE | `da45aed` | `p0-secret-redactor.test.js` + `request-details-redaction.test.js` + `chronos-api.test.js` 16/16 PASS |
| P0-3 | Sửa `opencode-go-tool-session.real.test.js` tách bạch `PASS / FAIL / SKIP` | DONE | `3bfdef0` | `p0-test-state-classification.test.js` 5/5 PASS; 0 `expect(true).toBe(true)` trong `tests/translator/real/` |
| P0-4 | Golden Suite Offline/Mock (15-20 kịch bản) & baseline metrics | DONE | `95526e9` | `p0-golden-suite.test.js` 18/18 PASS; ESLint & `safety_guard.py` 0 lỗi |
| P1-1 | Parallel Tool Integrity Barrier trong `open-sse/translator/concerns/toolCall.js` | DONE | `ad2cc61` | `p1-parallel-tool-barrier.test.js` + `p0-golden-suite.test.js` 26/26 PASS |
| P1-2 | 7-Stage Token Saver: Compress-Once CAS, PXPIPE Content-Type Gate, Cache-ROI Telemetry | DONE | `554fec0` | `p1-token-saver-cache.test.js` + `pxpipe.test.js` + `p0-golden-suite.test.js` 32/32 PASS |
| P1-3 | Structured Summary Bridge thay `stripHistoryForContext` trong `capacityAdapter.js` | DONE | `7060826` | `p1-capacity-summary-bridge.test.js` 11/11 PASS; secret redaction verified |
| P1-4 | Atomic Budget 4 Lớp & Runaway Kill-Switch (`chat.js`, `usageRepo.js`) | DONE | `c4debd9` | `p1-atomic-budget.test.js` + `phase1-timeout-db-budget.test.js` + burst/TTL checks PASS |
| P1-5 | Mã hóa AES-256-GCM cho token/cookie `providerConnections` (OS Keychain / env unlock + migration an toàn) | DONE | `2f85af2` | `p1-credential-vault.test.js` + `db-settings-connections-opt.test.js` + export/import roundtrip PASS |
| P2-1 | Tách 3 tiến trình cô lập (`9r-data`, `9r-control`, `9r-workers`) qua IPC | DONE | `8dc68d2` | `p2-process-isolation.test.js` 8/8 PASS (TCP/UDS proxy provenance + worker SIGKILL < 1s) |
| P2-2 | 4 khóa nhân quả thống nhất xuyên suốt 6 kho + API truy vết Flight Recorder | DONE | `a74cadd` | `p2-causal-ledger.test.js` 6/6 + `chronos-api.test.js` PASS (6-store ledger + chat correlation) |
| P2-3 | Lệnh `9router doctor` (kèm `--fix` an toàn có backup) | DONE | `4331ab5` | `p2-doctor.test.js` 9/9 PASS (SQLite integrity, vault, perms, `--fix` symlink guard) |
| P3-1 | Elastic Task-Gravity Gearbox (L0-L4), Auto-Upshift, Side-Channel Downshift, Smart Mode | DONE | `f83efc1` | `p3-gearbox.test.js` + `combo-smart-router.test.js` PASS |
| P3-2 | Zero-Loss Mid-Stream Stitching (`emptyFailover.js`) + Hedged P99 Racing | DONE | `18a3f02` | `p3-stream-stitching.test.js` + `combo-empty-failover.test.js` PASS |
| P3-3 | Cross-Modal Virtual Co-Processors trong `capacityAdapter.js` | DONE | `0158412` | `p3-cross-modal-coprocessor.test.js` PASS (OpenAI/Responses/Claude/Gemini/Agy) |
| P3-4 | Live Runtime 300-Token Ring-Buffer + Mid-Flight Steering Injection (`<operator_steering>`) | DONE | `7158396` | `p3-steering-ringbuffer.test.js` + `system-inject.test.js` PASS (KV cache warm) |
| P4-1 | Session Taint Tracking, Active Canary Honeypots, 2FA Out-of-Band & Hierarchy Guard | DONE | `88946ef` | `p4-taint-canary-2fa.test.js` + `shell-guard.test.js` PASS |
| P4-2 | `combo.js` `fusion-agentic` trên git worktree, Hybrid MCP Paging/Minifier & Local Dedup Cache | DONE | `044ab22` | `p4-fusion-agentic-mcp.test.js` + `combo-strategies.test.js` + `mcp-bridge.test.js` PASS |
| P4-3 | Adaptive Concurrency (AIMD/EWMA), Predictive 5h Quota Bin-Packing & Drift Probe | DONE | `fa1a2c2` | `p4-aimd-binpack-drift.test.js` PASS |
| P4-4 | Chronos Regression Lab, `9router chaos` CLI & Skill Distillation Draft | DONE | `3f594ba` | `p4-regression-chaos-distill.test.js` + `9router chaos --json` 5/5 PASS |
| P4-X | Catalog `0xcodila.com`, 7 Operator Prompts, 23 External Sources & 5 Combo Presets | DONE | `6c404a4` | `p4-external-prompts-catalog.test.js` PASS; `ef565e1` CLI standalone `--3proc` bundle fix |
