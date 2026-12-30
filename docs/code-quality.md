# Engineering checks

Follow the standards linked from [AGENTS.md](../AGENTS.md). The [standards record](../.fitchhub/standards-record.json) pins the adopted editions and records standing waivers. [package.json](../package.json) and [package-lock.json](../package-lock.json) own npm tool versions. The package scripts and executable configs for [Oxlint](../.oxlintrc.json), [Oxfmt](../.oxfmtrc.json), and [TypeScript](../tsconfig.json) define the checks. CI workflow runs record which checks ran and their results for the revision tested.

## Verification

- `npm run verify:oracle` checks formatting, type-aware lint, file sizes, and waivers; builds the worker; and checks types, tests, smoke tooling, and packed contents.
- `npm run check:size` runs the [file-size guard](../tools/check-size.sh).
- `npm run check:waivers` runs `node tools/check-waivers.mjs --probe` to validate the standards record, reject expired waivers, and run the configured removal probes to detect stale waivers.
- [scripts/lint-workflows.sh](../scripts/lint-workflows.sh) runs `actionlint`, ShellCheck on tracked `.sh` scripts, and the pin checker. The `actionlint` compatibility exception for `concurrency.queue: max` is scoped to `npm-version.yml`.
- `node scripts/check-pins.mjs` checks full commit SHA pins for third-party GitHub Actions and SHA-256 digests for container images. It enforces the first-party `@main` exception recorded below.
- [Pi compatibility CI](../.github/workflows/pi-compatibility.yml) gates `compatibility` with `needs: workflow-lint`, so workflow, shell, and pin checks must pass before merge. The fleet compatibility workflow runs `npm run check:static` for repository checks and `npm run check:runtime` against each Pi target.

[.npmrc](../.npmrc) sets `ignore-scripts=true` by default. Run `npm run build:worker` before packing locally, `npm run pack:check` to verify package contents, or `npm run release:check` for release verification. Bare `npm pack` does not run the build hook under this policy.

## Standing waivers

The standards record is the source of truth for each waiver's approved scope, rationale, compensating checks, approval, and expiry or removal condition:

- `tsconfig-skiplibcheck-genai`: Transitive Google GenAI declarations use browser globals that the Node TypeScript project does not provide. The core tests enforce that the repository tracks no maintained `.d.ts`, `.d.mts`, or `.d.cts` files, and packed-consumer checks exercise both Pi hosts.
- `first-party-fleet-reusable-workflows-main`: [npm-release.yml](../.github/workflows/npm-release.yml) propagates `automation-ref` across its release jobs so qualification can reuse receipts for the same fleet revision. [npm-version.yml](../.github/workflows/npm-version.yml) invokes `npm-release-bump.yml@main` directly. The approved standing waiver in the [standards record](../.fitchhub/standards-record.json) covers both workflows; the pin checker still enforces immutable third-party action and container references.
