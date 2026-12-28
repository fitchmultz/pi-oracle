# pi-oracle Crabbox platform smoke

Crabbox runs the packed-tarball platform smoke across `macos` (Apple Silicon) and `ubuntu` (`platform-smoke.config.mjs`, `scripts/platform-smoke.mjs`, `scripts/oracle-real-smoke.mjs`).

## Prerequisites

- **Crabbox `>=0.26.0`:** `brew install openclaw/tap/crabbox` (override binary with `PI_ORACLE_SMOKE_CRABBOX`).
- **macOS target:** Remote Login enabled (`ssh $USER@localhost` non-interactive with `node`, `npm`, `git`, `rsync` on `PATH`; custom SSH port via `PI_ORACLE_SMOKE_MAC_PORT`).
- **Ubuntu target:** Docker running with image `pi-oracle-platform-smoke:node26.15.1` (`docker build -t pi-oracle-platform-smoke:node26.15.1 -f scripts/platform-smoke/Dockerfile.ubuntu .`; override via `PI_ORACLE_SMOKE_UBUNTU_IMAGE`).

## Validation commands

| Scope                 | Command                                                                                                                                                                   | Notes                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Everyday local gate   | `npm run verify:oracle`                                                                                                                                                   | Oxfmt, type-aware Oxlint, worker and extension builds, smoke invariants, `tsc --noEmit`, unit/native tests and `pack:check`. |
| Single target / suite | `node scripts/platform-smoke.mjs doctor --target <macos\|ubuntu>` then `node scripts/platform-smoke.mjs run --target <target> [--suite <platform-build\|real-extension>]` | Use for platform-sensitive changes (archiver, process locks, browser binary resolution, packaging, smoke harness).           |
| Full release gate     | `npm run release:check`                                                                                                                                                   | Runs `verify:oracle` then doctor-first `smoke:platform:all` across `macos,ubuntu` (`prepublishOnly`).                        |
| Source debug only     | `npm run smoke:real:source`                                                                                                                                               | Loads `extensions/oracle/index.ts` via `pi -e`; not release proof.                                                           |

Set `PI_ORACLE_RELEASE_TARBALL` (and optional `PI_ORACLE_RELEASE_SHA256`) to test a retained release candidate tarball locally; hosted release qualification (`.github/workflows/npm-release.yml`) runs the packed retained-tarball `/oracle-status` loader smoke directly against both official Pi and Fitch Pi hosts.

Default `real-extension` smoke installs the packed tarball into a clean trusted Pi project (`pi install -l ./node_modules/pi-oracle --approve`) and executes deterministic `/oracle-status` through Pi's loader with zero provider keys.

For a live model-agent run, set `PI_ORACLE_REAL_TEST_MODEL_AGENT=1` and supply `OPENAI_API_KEY`. The default is `openai` with `gpt-6-luna`. To use another provider, set `PI_ORACLE_REAL_TEST_PROVIDER` and `PI_ORACLE_REAL_TEST_MODEL` to a matching pair and supply that provider's credentials.

The symlink rejection diagnostic also requires provider credentials. Run it directly with `PI_ORACLE_REAL_TEST_NEGATIVE_SYMLINK=1 node scripts/oracle-real-smoke.mjs run`. The platform-smoke runner does not forward this flag.

Evidence writes to gitignored `.artifacts/platform-smoke/<run-id>/<target>/<suite>/` with automatic bearer/API-key/cookie secret scanning; do not commit or share raw artifacts without redaction.
