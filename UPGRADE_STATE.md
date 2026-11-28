# UPGRADE_STATE.md - 9Router vNext (feat/9router-vnext)

| ID | Hạng mục | Trạng thái | Commit Hash | Bằng chứng Test |
|---|---|---|---|---|
| P0-1 | Nhánh `feat/9router-vnext`, backup `$DATA_DIR` an toàn và harness test cô lập | DONE | pending-hash | `p0-isolated-backup.test.js` 2/2 PASS; 4 DB backup `quickCheck=ok` mode `0600` |
| P0-2 | Edge Secret Redactor thống nhất (`requestLogger.js`, `requestDetailsRepo.js`, `promptVault.js`, `knowledgeBroker.js`, `agentBoard.js`) | IN_PROGRESS | - | - |
| P0-3 | Sửa `opencode-go-tool-session.real.test.js` tách bạch `PASS / FAIL / SKIP` | TODO | - | - |
| P0-4 | Golden Suite Offline/Mock (15-20 kịch bản) & baseline metrics | TODO | - | - |
| P1-1 | Parallel Tool Integrity Barrier trong `open-sse/translator/concerns/toolCall.js` | TODO | - | - |
| P1-2 | 7-Stage Token Saver: Compress-Once CAS, PXPIPE Content-Type Gate, Cache-ROI Telemetry | TODO | - | - |
| P1-3 | Structured Summary Bridge thay `stripHistoryForContext` trong `capacityAdapter.js` | TODO | - | - |
| P1-4 | Atomic Budget 4 Lớp & Runaway Kill-Switch (`chat.js`, `usageRepo.js`) | TODO | - | - |
| P1-5 | Mã hóa AES-256-GCM cho token/cookie `providerConnections` (OS Keychain / env unlock + migration an toàn) | TODO | - | - |
| P2-1 | Tách 3 tiến trình cô lập (`9r-data`, `9r-control`, `9r-workers`) qua IPC | TODO | - | - |
| P2-2 | 4 khóa nhân quả thống nhất xuyên suốt 6 kho + API truy vết Flight Recorder | TODO | - | - |
| P2-3 | Lệnh `9router doctor` (kèm `--fix` an toàn có backup) | TODO | - | - |
| P3-1 | Elastic Task-Gravity Gearbox (L0-L4), Auto-Upshift, Side-Channel Downshift, Smart Mode | TODO | - | - |
| P3-2 | Zero-Loss Mid-Stream Stitching (`emptyFailover.js`) + Hedged P99 Racing | TODO | - | - |
| P3-3 | Cross-Modal Virtual Co-Processors trong `capacityAdapter.js` | TODO | - | - |
| P3-4 | Live Runtime 300-Token Ring-Buffer + Mid-Flight Steering Injection (`<operator_steering>`) | TODO | - | - |
| P4-1 | Session Taint Tracking + Active Canary Honeypots + Out-of-Band 2FA | TODO | - | - |
| P4-2 | `combo.js` `fusion-agentic` trên git worktree + Hybrid MCP Paging/Minifier + Local Dedup Cache | TODO | - | - |
| P4-3 | Adaptive Concurrency (AIMD/EWMA) + Predictive 5h Quota Bin-Packing + Drift Probe | TODO | - | - |
| P4-4 | Chronos Regression Lab + `9router chaos` + Skill Distillation Draft | TODO | - | - |
| P4-X | Tích hợp bộ prompt & tham chiếu công cụ từ `0xcodila.com` (REA Home / Homecloud / Bot Status / Uncensored AI catalog filter) | TODO | - | - |
