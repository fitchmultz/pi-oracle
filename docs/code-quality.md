# Engineering checks

Follow the latest standards linked from [AGENTS.md](../AGENTS.md). This adoption uses [Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) and [Strict Oxlint and Oxfmt v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md).

[package.json](../package.json) and [package-lock.json](../package-lock.json) define the Node and npm (`npm@11.21.0`) toolchain. The [TypeScript project](../tsconfig.json) covers the extension, worker, tests, and JavaScript smoke tooling, using Pi's extension view of the AI SDK. `skipLibCheck: true` is confined to this application project because transitive Google GenAI declarations require browser globals absent from Node; the repository owns zero maintained `.d.ts` (`.d.mts`, `.d.cts`) declaration or augmentation files, so no separate `skipLibCheck: false` declaration project is required.

## Coverage and pinning

The migration on branch `chore/standards-v1-5` (based on `origin/main` `08ccad6152e2304c37c124eb772563333c779e58`) uses Oxlint `1.99.0`, Oxfmt `0.84.0`, tsrs `7.1.0`, and TypeScript `7.1.2`. The 33 tracked JS/TS files from `git ls-files -co --exclude-standard` match both `tsc --listFilesOnly -p tsconfig.json` (project JS/TS files only) and `oxlint --debug=files .`:

- 18 extension modules (`extensions/oracle/**/*.ts`)
- 8 smoke scripts (`scripts/**/*.mjs`)
- 1 platform smoke configuration (`platform-smoke.config.mjs`)
- 6 test files including test support (`test/**/*.ts`)
- 0 maintained declaration files

[Oxlint](../.oxlintrc.json) implements Strict Oxlint and Oxfmt v6.2 Appendix A, with production structural limits (`15`/`4`/`7`/`1000`), test and dedicated type-test overrides (`20`/`5`/`8`/`off` and `no-empty-function: "off"`), and declaration overrides. [Oxfmt](../.oxfmtrc.json) owns supported source, documentation, and configuration files (51 matched files). npm owns `package-lock.json`. esbuild generates `extensions/oracle/worker.mjs` with its validation library bundled, and the runtime test copies just that file into a temporary package and executes it without a TypeScript loader.

[Dockerfile.ubuntu](../scripts/platform-smoke/Dockerfile.ubuntu) (mirrored in [platform-smoke.config.mjs](../platform-smoke.config.mjs)) pins both base images (`node:26.15.1-bookworm` and `cimg/node:26.15.1`) to immutable `@sha256` digests and installs `npm@11.21.0` matching `package.json#packageManager`. External GitHub Actions in `.github/workflows/*.yml` are pinned to full commit SHAs. First-party reusable calls to `fitchmultz/.github/.github/workflows/*.yml@main` remain at `@main` by contract because those workflows self-checkout `job.workflow_sha` and propagate `automation-ref`. [npm-version.yml](../.github/workflows/npm-version.yml) retains `concurrency.queue: max`.

## Verification

On the `chore/standards-v1-5` adoption worktree:

- `npm run verify:oracle` passed cleanly (`format:check` on 51 files, type-aware `lint` on 33 files with 0 warnings and 0 errors, `build:worker`, `check:oracle-extension`, `check:platform-smoke` invariants, `check:oracle-real-smoke`, `typecheck`, `test:all` with 89/89 tests passing, and `pack:check`).
- [scripts/lint-workflows.sh](../scripts/lint-workflows.sh) is the single workflow lint policy used locally and in CI. It expects `actionlint v1.7.12` and `shellcheck v0.12.0` (accepting optional `[actionlint-bin] [shellcheck-bin]` overrides that default to `PATH`), fails closed if either binary is missing or fails its version check, runs strict `actionlint` on all workflows except `npm-version.yml`, asserts `concurrency.queue: max` in `npm-version.yml`, and scopes the `queue` ignore to `npm-version.yml` only:

```bash
scripts/lint-workflows.sh
```

[Pi compatibility](../.github/workflows/pi-compatibility.yml) invokes this same script in CI (`workflow-lint` job), passing its checksum-verified `actionlint v1.7.12` and `shellcheck v0.12.0` binaries, alongside the delegated compatibility workflow.

This record reflects local worktree verification; link the PR and hosted CI runs on the candidate revision once pushed for full compatibility, build, and release qualification evidence. `npm run check:static` includes `npm run format:check` and `npm run lint`; the compiler runs separately in `npm run check:runtime` against each Pi target.
