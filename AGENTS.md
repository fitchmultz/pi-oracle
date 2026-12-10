# pi-oracle

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. Please file an issue or open a PR if you hit a Windows bug.

See `README.md` for commands/config, `docs/ORACLE_DESIGN.md` for module layout and security invariants, and `docs/platform-smoke.md` for Crabbox smoke gates.

## Workspace & runtime safety

- OpenRouter is prohibited by repository policy. Do not configure it or forward its credentials for smoke tests.

- Preserve unrelated active/saved Oracle jobs, artifacts, session records, and auth states (`~/.pi/agent/oracle/state/<provider>.json`). Clean up only processes, temp files, and job directories verified as owned by this task (using OS process start-token verification in `extensions/oracle/jobs.ts`).
- Run `npm run verify:oracle` (`npm test` / `npm run check:compat`) for local changes. When changing provider or auth flows, verify isolated `pi` sessions end-to-end against ChatGPT (`instant`) and Grok (`fast`).
