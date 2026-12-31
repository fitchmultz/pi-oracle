import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildPlatformBuildCommand } from "../../scripts/platform-smoke/targets.mjs";
import { testDir } from "../support.ts";

const posixOnly = { skip: process.platform === "win32" && "requires executable POSIX fixtures" };

for (const piListWorks of [true, false]) {
  await test(
    piListWorks
      ? "platform build verifies a packed install and removes its temporary project"
      : "platform build rejects a broken packed install and removes its temporary project",
    posixOnly,
    async (t) => {
      const cwd = await testDir(t, "oracle-platform-build-");
      const bin = join(cwd, "node_modules", ".bin");
      await mkdir(bin, { recursive: true });
      await Promise.all([
        writeFile(join(bin, "agent-browser"), "#!/bin/sh\nexit 0\n", { mode: 0o700 }),
        writeFile(
          join(bin, "pi"),
          `#!/bin/sh
case "$1" in
  install)
    [ "$2" = "-l" ] && [ "$3" = "./node_modules/pi-oracle" ] && [ -d "$3" ] &&
      [ "$PI_OFFLINE" = "1" ] && [ -d "$PI_CODING_AGENT_DIR" ] ;;
  list)
    [ -z "$FAKE_PI_LIST_FAILURE" ] || exit 7
    [ -d node_modules/pi-oracle ] || exit 8
    echo ./node_modules/pi-oracle ;;
  *) exit 9 ;;
esac
`,
          { mode: 0o700 },
        ),
        writeFile(
          join(cwd, "npm"),
          `#!/bin/sh
command=$1
shift
case "$command" in
  ci) [ "$1" = "--ignore-scripts" ] ;;
  run) [ "$1" = "verify:oracle:platform" ] || [ "$1" = "build:worker" ] ;;
  init) touch package.json ;;
  pack)
    case " $* " in *" --ignore-scripts "*) ;; *) exit 9 ;; esac
    while [ "$#" -gt 1 ]; do
      if [ "$1" = "--pack-destination" ]; then
        touch "$2/fixture.tgz" && echo fixture.tgz
        exit $?
      fi
      shift
    done
    exit 9 ;;
  install)
    case " $* " in *" --ignore-scripts "*) ;; *) exit 9 ;; esac
    for tarball do :; done
    [ -f "$tarball" ] && mkdir -p node_modules/pi-oracle ;;
  *) exit 9 ;;
esac
`,
          { mode: 0o700 },
        ),
      ]);
      const result = spawnSync("/bin/bash", ["-c", buildPlatformBuildCommand()], {
        cwd,
        env: {
          HOME: cwd,
          PATH: `${cwd}:${dirname(process.execPath)}:/usr/bin:/bin`,
          FAKE_PI_LIST_FAILURE: piListWorks ? "" : "1",
        },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, piListWorks ? 0 : 1, `${result.stdout}\n${result.stderr}`);
      if (piListWorks) {
        assert.match(result.stdout, /PLATFORM_BUILD_OK/);
      } else {
        assert.match(result.stderr, /PLATFORM_BUILD_FAILED:.*list=7/);
      }
      assert.deepEqual(await readdir(join(cwd, ".platform-smoke-runs")), []);
    },
  );
}
