# pi-oracle

Follow the [agent engineering baseline](https://fitchhub.com/standards/agent-baseline.md) and [Oxlint and Oxfmt standard](https://fitchhub.com/standards/oxlint-oxfmt.md). See the [adoption record](docs/code-quality.md) for pinned editions and check coverage.

## Overview

`pi install npm:pi-oracle` ships a TypeScript extension, two prompt templates and a bundled worker for official Pi and Fitch Pi. Oracle uses the ChatGPT and Grok websites through isolated browser sessions. It uploads selected project files to the chosen provider.

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. Please file an issue or open a PR if you hit a Windows bug.

## Architecture and code map

1. `extensions/oracle/index.ts` registers five commands and five tools and wakes the session. `dispatch.ts` handles preflight and submission; `results.ts` formats replies. When prompt expansion is disabled, `before_agent_start` supplies guidance only for direct user invocations of `/oracle` and `/oracle-followup`.
2. In `extensions/oracle/`, `config.ts` validates settings and provider limits; `auth.ts`, `browser.ts` and `browser-config.ts` handle interactive login, browser state and launch settings. `oracle_preflight` and `oracle_submit` accept `followUpJobId` or an existing ChatGPT ID/URL via `chatGptConversationId`.
3. `archive.ts` selects and compresses files. `job-store.ts` reads and writes job records. `process.ts` verifies process ownership and locks. `jobs.ts` owns cancellation and `JobWatcher`. `worker.ts` (packed as `worker.mjs`) dispatches to `providers/chatgpt.ts` or `providers/grok.ts`. Read saved answers through `oracle_read`.

## Documentation map

- Human: [README](README.md) for first use; [reference](docs/reference.md) for configuration, uploads and structured tool results.
- Agent (contributor/explorer): [design](docs/ORACLE_DESIGN.md) for module boundaries and security invariants; [platform smoke guide](docs/platform-smoke.md) for Crabbox checks.
- Agent (runtime): [new request](prompts/oracle.md) and [same-thread follow-up](prompts/oracle-followup.md).

## Invariants and gotchas

- OpenRouter is prohibited by repository policy. Do not configure it or forward its credentials for smoke tests.
- Preserve unrelated active/saved Oracle jobs, artifacts, session records, and auth states (`~/.pi/agent/oracle/state/<provider>.json`). Clean up only processes, temp files, and job directories verified as owned by this task (using OS process start-token verification in `extensions/oracle/process.ts`).
- Never clone a live browser profile. Keep browser/auth overrides global, project settings trust-gated and uploads inside the project root with credential exclusions intact. See the design document before changing archive, process or browser boundaries.
- `test/unit/core.test.ts` matches the README Node.js bullet exactly against `package.json#engines.node`. Preserve its Markdown format.

## Verification

- Static checks: `npm run format:check`, `npm run lint` and `npm run typecheck`. Use `npm run format` to apply Oxfmt.
- Docs: `npm run test:core` checks the README contract. No live sign-in for documentation changes.
- All changes: `npm run verify:oracle` (also `npm test` or `npm run check:compat`) builds the worker and checks types, tests, smoke scripts and packed contents.
- Provider or auth changes: verify isolated Pi sessions end to end with ChatGPT (`instant`) and Grok (`fast`). Use `npm run smoke:real:doctor` before `npm run smoke:real:packed`. Platform checks use `npm run smoke:platform:all`.
