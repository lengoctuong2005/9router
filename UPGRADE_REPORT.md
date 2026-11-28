# UPGRADE_REPORT.md - 9Router vNext (`feat/9router-vnext`)

## Executive Summary

Branch `feat/9router-vnext` completed Wave 0 through Wave 4 (`P0-1..P4-4`, `P4-X`, plus standalone 3-process CLI packaging fix `ef565e1`) and was deployed to the live user systemd daemon `9router.service`. All staging checks passed on isolated temporary directories, live SQLite integrity and row counts remained intact (`providerConnections=86`, `combos=5`, `PRAGMA quick_check=ok`), and `9router.service` is active on `127.0.0.1:20128`.

## Implemented Wave 4 Modules & Integration Points

- **P4-1 (`88946ef`):** Added session taint provenance tracking, active `9R_CANARY_` honeypot leak detection, out-of-band 2FA challenges with attempt lockout (`MAX_2FA_ATTEMPTS = 5`) and action/session scope binding in [src/lib/security/taintGuard.js](src/lib/security/taintGuard.js), `hierarchy-breakout` scanning with strict quoted-code checks in [src/lib/knowledge/hygieneScanner.js](src/lib/knowledge/hygieneScanner.js), taint-aware shell blocking in [src/lib/agents/shellGuard.js](src/lib/agents/shellGuard.js), and admin-gated `/api/security/taint` in [src/app/api/security/taint/route.js](src/app/api/security/taint/route.js).
- **P4-2 (`044ab22`):** Added detached git-worktree multi-model consensus (`fusion-agentic`) in [open-sse/services/fusionAgentic.js](open-sse/services/fusionAgentic.js), SHA-256 tenant-scoped local dedup cache (`localDedupCache.js`), hybrid MCP tool paging and depth-2 schema minification in [src/lib/mcp/stdioSseBridge.js](src/lib/mcp/stdioSseBridge.js), and combo wiring in [open-sse/services/combo.js](open-sse/services/combo.js).
- **P4-3 (`fa1a2c2`):** Added AIMD/EWMA concurrency adaptation in [src/sse/services/accountConcurrency.js](src/sse/services/accountConcurrency.js), 5h quota bin-packing scoring in [src/shared/services/quotaBinPacking.js](src/shared/services/quotaBinPacking.js), model capability drift detection in [src/lib/modelCatalog/driftProbe.js](src/lib/modelCatalog/driftProbe.js), and auth/chat integration in [src/sse/services/auth.js](src/sse/services/auth.js) and [src/sse/handlers/chat.js](src/sse/handlers/chat.js).
- **P4-4 (`3f594ba`):** Added offline red-team and empty-SSE regression fixtures in [src/lib/chronos/regressionLab.js](src/lib/chronos/regressionLab.js), protected skill distillation drafting in [src/lib/knowledge/skillDistiller.js](src/lib/knowledge/skillDistiller.js), `/api/flight-recorder/regression` route in [src/app/api/flight-recorder/regression/route.js](src/app/api/flight-recorder/regression/route.js), and `9router chaos` CLI command in [cli/src/cli/commands/chaos.js](cli/src/cli/commands/chaos.js).
- **P4-X (`6c404a4`):** Added curated catalog (`0xcodila.com` 5 surfaces, 7 operator prompts, 23 external source references, untrusted-boundary auto-wrapping) in [src/lib/prompts/externalCatalog.js](src/lib/prompts/externalCatalog.js), 5 operator combo presets in [src/lib/presets/operatorComboPresets.js](src/lib/presets/operatorComboPresets.js), and `/api/native-prompts/catalog` in [src/app/api/native-prompts/catalog/route.js](src/app/api/native-prompts/catalog/route.js).
- **Standalone `--3proc` Bundle Fix (`ef565e1`):** Updated [cli/scripts/build-cli.js](cli/scripts/build-cli.js) to bundle IPC, isolated worker, and `open-sse` transitive dependencies into `cli/app`.

## Verification Results

- **Unit & Integration Tests:** Wave 4 + targeted regression suites (`19/19` files, `226/226` tests PASS) and Wave 0-4 aggregate isolated suites (`21/21` files, `165/165` tests PASS) via `scripts/run-isolated-tests.mjs`.
- **Static & Security Checks:** ESLint `0` errors/warnings across all modified/added JS files, `git diff --check` clean, and `python3 -I ~/.gemini/scripts/safety_guard.py --scan-file` clean on all committed targets.
- **Isolated Staging (`NODE_ENV=production`, temp `DATA_DIR`):**
  - `--3proc` (`127.0.0.1:20299`, control `20300`): `/api/health` `200`, `/v1/models` `200` (`1071` models), unauthenticated `/v1/chat/completions` & `/api/native-prompts/catalog` `401`, authenticated dashboard session `/api/native-topology`, `/api/native-prompts/catalog?view=presets`, `/api/flight-recorder/regression`, `/api/security/taint` all `200`, `/api/keys` `201`, authenticated `/v1/chat/completions` with unknown test model `404` (`No active credentials for provider: nonexistent-provider`), `9router chaos --json` `5/5 PASS`, `9router doctor --json` `11 pass / 1 warn / 0 fail`.
  - Monolith (`--tray`, `127.0.0.1:20298`): `/api/health` `200`, `/v1/models` `200` (`1071` models).
- **Live Deploy (`9router.service`, `127.0.0.1:20128`):**
  - Backup created before deploy: `~/.9router/db/backups/data.sqlite.bak-vnext-20261129-041139` (`quick_check=ok`, mode `0600`) and previous CLI artifacts preserved (`app.bak-vnext-20261129-041139`, `cli.js.bak-vnext-20261129-041139`).
  - Post-restart checks: `systemctl --user status 9router.service` active (running), `GET /api/health` `200`, `GET /v1/models` `200` (`188` active models), `data.sqlite` `quick_check=ok`, `providerConnections=86`, `combos=5`, live `9router doctor --json` (`11 pass / 1 warn / 0 fail`), live `9router chaos --json` (`5/5 PASS`).

## Deferred Items (Scope Lock)

- `Firecracker MicroVM`, `eBPF`, `TEE RA-TLS`, `Z3/CEGIS/E-Graph`, and `RLVR/LoRA` were excluded per Scope Lock.
- `tests/__baseline__/verify-no-regression.mjs` full checkout baseline run and live upstream provider prompts were not executed; `cli/app` remains gitignored/untracked build output.
