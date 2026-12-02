# pi-oracle Architecture & Design

`pi-oracle` is a lean, native Node 24 TypeScript Pi extension that drives `chatgpt.com` and `grok.com` through bundled `agent-browser` sessions.

## Module Layout

- `extensions/oracle/config.ts`: Provider specs (OpenAI 512 MB / `.tar.zst`; xAI Grok 150 MB / `.tar.gz`), tier/mode normalization (including legacy ChatGPT preset aliases), dynamic data/jobs/state paths, and `projectTrusted`-gated config loading.
- `extensions/oracle/browser.ts`: Resolves the bundled platform-native `agent-browser` binary directly from `node_modules` (working even when npm install scripts are disabled), wraps execution with `execFile` + `AbortSignal`, runs `agent-browser doctor --json` for auto-install detection, and exposes `BrowserSession`.
- `extensions/oracle/archive.ts`: Pure Node 24 + `modern-tar/fs` streaming `.tar.zst` (`zlib.createZstdCompress`) and `.tar.gz` (`zlib.createGzip`) builder with `.gitignore` awareness, nested-repo expansion, secret/state exclusions, root-boundary symlink validation, and overflow size diagnostics.
- `extensions/oracle/auth.ts`: Interactive headed `/oracle-auth` flow with exclusive per-provider lock (`O_EXCL`), real in-page session probes (`/api/auth/session` on ChatGPT; `Account menu` + composer on Grok), atomic `state save` (`0600`), and saved User-Agent metadata.
- `extensions/oracle/jobs.ts`: Atomic `job.json` updates, OS process start-token verification (`/proc/<pid>/stat` on Linux, `ps -p <pid> -o lstart=` on macOS), process locks published with `link()`, exclusive `notified` markers, verified `SIGTERM` to `SIGKILL` cancellation, retention pruning, and `JobWatcher` notifications.
- `extensions/oracle/worker.ts`: Detached Node 24 worker. It limits concurrent runs and serializes work in the same conversation, waking queued jobs with `fs.watch`. It verifies archive deletion after upload and closes the browser session on exit.
- `extensions/oracle/providers/chatgpt.ts` & `grok.ts`: Live-verified provider drivers supporting ChatGPT's Radix model power slider (`0..4`), Grok's 5-mode menu (`Auto`/`Fast`/`Expert`/`Build`/`Heavy` + `#subscribe` paywall detection), follow-up turn baseline isolation, and native `agent-browser download` artifact capture.
- `extensions/oracle/index.ts`: Pi extension wiring 5 tools, 5 slash commands with fuzzy argument completions, custom TUI renderers, and restart-durable wake-up notifications.

## Security & Reliability Invariants

1. **No host keychain scraping or Chrome profile cloning**: Authentication uses explicit interactive sign-in saved with `0600` permissions in `~/.pi/agent/oracle/state/<provider>.json`.
2. **Project trust boundary**: Project `.pi/oracle.json` is loaded only when Pi reports `ctx.isProjectTrusted() === true`, and can override only safe defaults (`defaults`, `worker`, `artifacts`, `cleanup`), never browser executable paths or launch flags. Oracle supplies its own `agent-browser` config and does not pass through ambient runtime settings.
3. **Archive safety**: Every input file and symlink target is checked with `realpath` against the project root. Nested Git checkouts use their own ignore rules, and symlinks back to an ancestor are not followed. Credential files (`.env*` except templates, keys, `.npmrc`, `.netrc`, `.pypirc`, `*.tfstate*`, `secrets/`), VCS dirs, and agent state dirs (`.pi`, `.oracle-context`, `.artifacts`, `.crabbox`) are always excluded.
4. **Process identity & single-writer state**: The launcher records `(pid, startToken, nonce)` before handing the job off to its worker. Workers acquire an exclusive `worker.lock` and claim a running slot under a shared admission lock. Cancellation and reconciliation reject recycled PIDs whose OS start token does not match.
5. **Zero idle overhead**: `JobWatcher` watches active jobs owned by the current session. A terminal job remains watched until its notification succeeds or has already been claimed.
