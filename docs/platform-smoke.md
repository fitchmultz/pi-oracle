# pi-oracle Crabbox platform smoke

Crabbox runs the packed-tarball platform smoke across `macos` (Apple Silicon) and `ubuntu` (`platform-smoke.config.mjs`, `scripts/platform-smoke.mjs`, `scripts/oracle-real-smoke.mjs`).

## Prerequisites

- **Crabbox `>=0.26.0`:** `brew install openclaw/tap/crabbox` (override binary with `PI_ORACLE_SMOKE_CRABBOX` or `PLATFORM_SMOKE_CRABBOX`).
- **macOS target:** Remote Login enabled (`ssh $USER@localhost` non-interactive with `node`, `npm`, `git`, `rsync` on `PATH`; custom SSH port via `PI_ORACLE_SMOKE_MAC_PORT` or `PLATFORM_SMOKE_MAC_PORT`).
- **Ubuntu target:** Docker running with image `pi-oracle-platform-smoke:node24.22.3` (`docker build -t pi-oracle-platform-smoke:node24.22.3 -f scripts/platform-smoke/Dockerfile.ubuntu .`; override via `PI_ORACLE_SMOKE_UBUNTU_IMAGE` or `PLATFORM_SMOKE_UBUNTU_IMAGE`).

## Validation commands

| Scope | Command | Notes |
| --- | --- | --- |
| Everyday local gate | `npm run verify:oracle` | Worker bundle, extension bundle check, smoke invariants, `tsc --noEmit`, unit/native tests, and `pack:check`. |
| Single target / suite | `node scripts/platform-smoke.mjs doctor --target <macos\|ubuntu>` then `node scripts/platform-smoke.mjs run --target <target> [--suite <platform-build\|real-extension>]` | Use for platform-sensitive changes (archiver, process locks, browser binary resolution, packaging, smoke harness). |
| Full release gate | `npm run release:check` | Runs `verify:oracle` then doctor-first `smoke:platform:all` across `macos,ubuntu` (`prepublishOnly`). |
| Source debug only | `npm run smoke:real:source` | Loads `extensions/oracle/index.ts` via `pi -e`; not release proof. |

Set `PI_ORACLE_RELEASE_TARBALL` (and optional `PI_ORACLE_RELEASE_SHA256`) to test a retained release candidate tarball; hosted release qualification (`.github/workflows/release-platform.yml`) runs both suites natively on macOS and Ubuntu.

Default `real-extension` smoke installs the packed tarball into a clean trusted Pi project (`pi install -l ./node_modules/pi-oracle --approve`) and executes deterministic `/oracle-status` through Pi's loader with zero provider keys. Opt into live model-agent or negative-symlink smoke debugging only when needed via `PI_ORACLE_REAL_TEST_MODEL_AGENT=1` (`ZAI_API_KEY` / `PI_ORACLE_REAL_TEST_PROVIDER` / `PI_ORACLE_REAL_TEST_MODEL`) or `PI_ORACLE_REAL_TEST_NEGATIVE_SYMLINK=1`.

Evidence writes to gitignored `.artifacts/platform-smoke/<run-id>/<target>/<suite>/` with automatic bearer/API-key/cookie secret scanning; do not commit or share raw artifacts without redaction.
