# Engineering checks

[AGENTS.md](../AGENTS.md) links the current standards. The [standards record](../.fitchhub/standards-record.json) pins the adopted editions. [package.json](../package.json) and [package-lock.json](../package-lock.json) own tool versions.

## Verification

- `npm run verify:oracle` checks formatting, type-aware lint, file sizes, waivers, and pins; builds the worker; and checks types, tests, smoke tooling, and packed contents. [Oxlint](../.oxlintrc.json) pairs its native TypeScript rule with [compiler-comments.mjs](../compiler-comments.mjs) to catch compiler directives in checked JavaScript and spellings the native rule misses.
- `npm run check:size` checks bytes and physical lines, including the byte limit for the platform smoke Dockerfile. `npm run check:waivers` validates the standards record, tracked scopes, and any removal probes.
- [Pi compatibility](../.github/workflows/pi-compatibility.yml) installs checksum-verified linters for `npm run check:static`, which runs [scripts/lint-workflows.sh](../scripts/lint-workflows.sh) alongside the repository checks. `npm run check:runtime` checks types and exercises each Pi host.

`npm run test:unit` includes the platform smoke harness tests. `npm run test:runtime` exercises the installed Pi host. Node runs files in parallel, each in its own process. To split a local run across workers, build the worker first with `npm run build:worker`, then run `node --test --test-shard=1/2 "test/**/*.test.{ts,mjs}"` on one worker and `--test-shard=2/2` on the other.

[.npmrc](../.npmrc) disables install scripts. Run `npm run build:worker` before packing locally. Bare `npm pack` skips the build hook. `npm run pack:check` rebuilds and verifies package contents; `npm run release:check` also runs the [platform smoke tests](platform-smoke.md).

## Pi host types

Oracle ships extension source, prompts, and a bundled worker, with no public library declarations. [tsconfig.json](../tsconfig.json) checks all maintained TypeScript and JavaScript under Node globals and maps `pi-ai` to the extension view supplied by Pi. It overrides the [strict base](../tsconfig.base.json) with `skipLibCheck: true` for two upstream declaration conflicts:

- `@earendil-works/pi-coding-agent` 1.12.0, `dist/core/tools/find.d.ts:7`: Node 26 types do not export `path.PlatformPath` (TS2694).
- `@google/genai` 3.6.1, `dist/node/node.d.ts`: `RequestInfo` (TS2552, lines 5860, 5869, and 10558) and `HeadersInit` (TS2304, line 15867) require browser declarations absent from this host.

[Core tests](../test/unit/core.test.ts) reject maintained declaration files, including hidden files in source snapshots without Git metadata. Packed checks load Oracle in official Pi and Fitch Pi. On SDK updates, run `npm run typecheck -- --skipLibCheck false` and remove the override when clean. Do not add DOM globals to the Node project.

## Release workflows

Update all `fitchmultz/.github` release and compatibility calls together. [The pin checker](../scripts/check-pins.mjs) requires full commit SHAs, rejects split automation revisions, and checks container digests. The [release workflow](../.github/workflows/npm-release.yml) passes `needs.plan.outputs.automation-ref` to its reusable workflows and checks out that same revision in `automation/`. The [compatibility workflow](../.github/workflows/pi-compatibility.yml) forwards `inputs.automation-ref`. Literal revisions must match across calls, inputs, and checkouts.

[Version reconciliation](../.github/workflows/npm-version.yml) needs `concurrency.queue: max` to preserve pending runs. [actionlint 1.7.12 lacks this key](https://github.com/rhysd/actionlint/pull/654). The workflow lint script validates the queue and cancellation settings and accepts only that one diagnostic on the validated line. Remove the filter when unmodified actionlint accepts the workflow.
