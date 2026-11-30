# pi-oracle Project Instructions

This file contains project-specific guidance for this repository.

## Host qualification
- Qualify latest stable official Pi and latest maintained fork main independently; resolve version/commit once per workflow run and retain exact SDK/CLI evidence. Locked development dependencies are reproducible snapshots, not validation targets. Use the shared qualifier to select each host graph before offline checks; historical support floors do not waive fork qualification.

## Project map
- `extensions/oracle/index.ts`: Pi extension entry point registering tools, slash commands, TUI renderers, and event-driven session wake-ups.
- `extensions/oracle/config.ts`: Config loading (`isProjectTrusted` gated), provider specs, and ChatGPT tier / Grok mode normalization.
- `extensions/oracle/browser.ts`: Bundled `agent-browser` binary resolution, `doctor --json` Chrome check, and `BrowserSession` wrapper.
- `extensions/oracle/archive.ts`: Streaming `.tar.zst` / `.tar.gz` context archiver using `modern-tar/fs` + Node 24 `node:zlib`.
- `extensions/oracle/auth.ts`: Interactive headed `/oracle-auth` flow with exclusive provider locks and `state save`.
- `extensions/oracle/jobs.ts`: Atomic `job.json`, OS start-token PID verification, `O_EXCL` locks/notifications, verified cancel, and event-driven `JobWatcher`.
- `extensions/oracle/worker.ts`: Detached native Node 24 `.ts` job worker.
- `extensions/oracle/providers/`: Live-verified `chatgpt.ts`, `grok.ts`, shared helpers (`common.ts`), and `types.ts`.
- `prompts/`: `/oracle` and `/oracle-followup` prompt templates.
- `test/`: Core, runtime, provider, and native Pi extension test suites (`npm run verify:oracle`).
- `scripts/oracle-native.test.mjs`, `scripts/oracle-real-smoke.mjs`, `scripts/platform-smoke/`: Native Pi contract tests and packed-tarball cross-platform smoke gates.
- `README.md` is the user-facing entry point; `docs/ORACLE_DESIGN.md` is the durable architecture reference.

## Shared-workspace ownership
- Work in an isolated worktree and preserve unrelated user and agent changes.
- Reconcile and clean up changes, background processes, temp files, and job directories created by this task or verified as task-owned; investigate unknown ownership rather than assuming it is yours.
- Preserve unrelated jobs, saved auth states, saved responses/artifacts, and session records. Use process start-token verification and retention checks for Oracle runtime cleanup.

## Extension testing feedback
- Before shipping provider or extension changes, test with isolated `pi` sessions loading this local checkout and verify both ChatGPT and Grok flows end-to-end when provider/auth behavior changes.
- For quick live verification runs, prefer ChatGPT `instant` and Grok `fast` modes.
