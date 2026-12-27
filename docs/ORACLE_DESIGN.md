# pi-oracle Architecture & Design

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. Please file an issue or open a PR if you hit a Windows bug.

`pi-oracle` drives `chatgpt.com` and `grok.com` asynchronously through bundled `agent-browser` sessions.

OpenRouter is intentionally unsupported by repository policy. The real-smoke harness rejects it before starting Pi or forwarding credentials.

## Module Layout

- `extensions/oracle/index.ts`, `dispatch.ts` and `results.ts`: Register 5 tools (`oracle_preflight`, `oracle_submit`, `oracle_status`, `oracle_read`, `oracle_cancel`), 5 slash commands (`/oracle-auth`, `/oracle-status`, `/oracle-read`, `/oracle-cancel`, `/oracle-clean`) with fuzzy completions, TUI renderers, and session wake-ups; `prompts/oracle.md` and `prompts/oracle-followup.md` supply `/oracle` and `/oracle-followup`.
- `extensions/oracle/config.ts`: Provider limits (ChatGPT 512 MiB `.tar.zst`; Grok 150 MiB `.tar.gz`), ChatGPT tier and Grok mode validation, data/jobs/state paths, and `isProjectTrusted`-gated config loading.
- `extensions/oracle/browser.ts`, `browser-config.ts` and `auth.ts`: Resolve bundled platform `agent-browser` from `node_modules`, run `doctor --json`, wrap `execFile` + `AbortSignal`, and run `/oracle-auth` under an `O_EXCL` provider lock saving `0600` storage state + User-Agent metadata.
- `extensions/oracle/archive.ts`: Streaming `modern-tar/fs` + `node:zlib` (`createZstdCompress` / `createGzip`) archiver with `.gitignore`/nested-repo rules, secret/state exclusions, `realpath` root-boundary checks, and `topDirectories` size diagnostics.
- `extensions/oracle/jobs.ts`, `job-store.ts`, `process.ts` and `worker.ts`: Atomic `job.json`, OS start-token PID verification (`/proc/<pid>/stat` on Linux, UTC/C-locale `ps -o lstart=` on macOS and other POSIX hosts, process creation time on Windows), `link()` worker locks, event-driven `JobWatcher`, and detached worker concurrency/thread serialization (bundled to `worker.mjs` for npm packages). The cancel marker triggers worker cleanup on every platform. POSIX also sends `SIGTERM`; Windows waits for the marker-driven exit. Either can escalate to `SIGKILL` after the grace period and a fresh identity check.
- `extensions/oracle/providers/`: `chatgpt.ts` (Radix power slider `0..4` + `agent-browser download` artifacts), `grok.ts` (5-mode menu + `#subscribe` paywall detection + `/c/<id>` follow-ups), `common.ts`, and `types.ts`.

## Security & Reliability Invariants

1. **Isolated browser auth (`0600`):** Explicit headed sign-in saved to `~/.pi/agent/oracle/state/<provider>.json`; never scrapes OS keychains or clones live Chrome profiles.
2. **Project trust boundary:** Project `.pi/oracle.json` loads only when `ctx.isProjectTrusted() === true` and overrides only safe defaults (`defaults`, `worker`, `artifacts`, `cleanup`), never browser binaries or launch flags. `AGENT_BROWSER_CONFIG` is pinned so untrusted `./agent-browser.json` is ignored while preserving trusted user settings (stripping output-format, boundary, session-routing, and action-policy keys; preserving `caCert` on Linux browser launches while omitting it off Linux). POSIX writes sanitized copies only into a verified owner-only (`0700`) cache directory. On Windows, Oracle scrubs environment keys case-insensitively and reuses the user's file when no keys are scrubbed. Otherwise, it forwards trusted settings through the environment and repeatable path flags. Origin headers use a per-invocation config file in an owner-only directory; Oracle removes it when the CLI exits.
3. **Archive containment:** Every entry and symlink target is verified via `realpath` inside the project root (ancestor symlinks skipped). Credentials (`.env*` except templates, keys, `.npmrc`, `.netrc`, `.pypirc`, `*.tfstate*`, `secrets/`), VCS dirs, and agent/artifact dirs (`.pi`, `.oracle-context`, `.artifacts`, `.crabbox`) are always excluded.
4. **Start-token process ownership:** Launchers record `(pid, startToken, nonce)`; workers claim `worker.lock` and a shared admission slot. Cancel and reconciliation check OS start tokens asynchronously and reject recycled PIDs. A new worker or lock requires a verified start token; Windows launchers retry unavailable identity queries before failing. Oracle retains jobs and locks for live PIDs whose identity could not be verified and never signals those PIDs.
5. **Event-driven idle:** `JobWatcher` arms `fs.promises.watch` before checking job state. The reconciliation sweep also delivers completions if native watching fails, and stops when there are no tracked jobs.
