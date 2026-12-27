# Engineering checks

Follow the latest standards linked from [AGENTS.md](../AGENTS.md). This adoption uses [Agentic Engineering Baseline v1.0](https://fitchhub.com/standards/agent-baseline/v1.0.md) and [Strict Oxlint and Oxfmt v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md).

[package.json](../package.json) and [package-lock.json](../package-lock.json) define the Node and npm toolchain. The [TypeScript project](../tsconfig.json) covers the extension, worker, tests and JavaScript smoke tooling. It uses Pi's extension view of the AI SDK. Dependency declaration checks remain skipped because the transitive Google GenAI declarations require browser globals absent from this Node project. The repository owns no declaration files.

## Coverage at adoption

The migration based on `f0a69d067a341117bc8df356f6d1285f0424cf32` used TypeScript 7.1.2, Oxlint 1.99.0 with tsrs 7.1.0 and Oxfmt 0.84.0. The tracked and new JS/TS paths from `git ls-files -co --exclude-standard` matched both `tsc --listFilesOnly` (project JS/TS only) and `oxlint --debug=files .`: 18 extension modules, 8 smoke scripts, the platform smoke configuration and 6 test files including test support. [Oxlint](../.oxlintrc.json) uses the test profile only under `test/`.

[Oxfmt](../.oxfmtrc.json) owns supported source, documentation and configuration files. npm owns the lockfile. esbuild generates `extensions/oracle/worker.mjs` with its validation library bundled. The runtime test copies just that file into a temporary package and runs it without a TypeScript loader.

## Verification

On the adoption worktree, `npm run typecheck`, `npm run format:check` and `npm run lint` passed with no warnings or errors. The worker build, package check, smoke invariants and 36 targeted tests passed, including both provider drivers, job recovery and execution of the standalone worker under plain Node. This is local evidence, not a full CI or live-provider result.

`npm run check:static` includes `npm run format:check` and `npm run lint`. The compiler runs separately in `npm run check:runtime` against each Pi target. [Pi compatibility](../.github/workflows/pi-compatibility.yml) delegates to the shared workflow. `npm run verify:oracle` combines the checks for local verification. Use the run for the exact candidate revision as evidence for full tests, builds and package checks.
