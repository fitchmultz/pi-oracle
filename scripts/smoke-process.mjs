export const USE_PROCESS_GROUP = process.platform !== "win32";

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {NodeJS.Signals} signal
 */
function signalChild(child, signal) {
  try {
    if (USE_PROCESS_GROUP) {
      if (child.pid !== undefined) {
        process.kill(-child.pid, signal);
      }
    } else if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      console.error(error);
    }
  }
}

/**
 * Tracks a child spawned with `detached: USE_PROCESS_GROUP`.
 * @param {import("node:child_process").ChildProcess} child
 * @param {number} timeoutMs
 * @param {number} timeoutGraceMs
 */
export function trackSmokeChild(child, timeoutMs, timeoutGraceMs) {
  /** @type {Error | undefined} */
  let error;
  /** @type {NodeJS.Timeout | undefined} */
  let escalation;
  let closed = false;
  let stopping = false;
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          stop(timeoutGraceMs);
        }, timeoutMs)
      : undefined;
  const kill = () => {
    clearTimeout(escalation);
    escalation = undefined;
    signalChild(child, "SIGKILL");
  };
  child.on("error", (cause) => {
    error = cause;
  });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null, error: Error | undefined, timedOut: boolean }>} */
  const done = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      // With the leader and its pipes closed, finish escalation now instead
      // of leaving a delayed signal against a potentially recycled group ID.
      if (escalation !== undefined && USE_PROCESS_GROUP) {
        kill();
      }
      clearTimeout(escalation);
      clearTimeout(timer);
      closed = true;
      resolve({ code, signal, error, timedOut });
    });
  });

  /** @param {number} graceMs */
  function stop(graceMs) {
    if (closed || stopping) {
      return;
    }
    stopping = true;
    if (graceMs === 0) {
      kill();
    } else {
      signalChild(child, "SIGTERM");
      escalation = setTimeout(kill, graceMs);
    }
  }

  return { done, stop };
}

/**
 * @param {Set<ReturnType<typeof trackSmokeChild>>} children
 * @param {number} graceMs
 */
export async function stopSmokeChildren(children, graceMs) {
  await Promise.allSettled(
    Array.from(children, (child) => {
      child.stop(graceMs);
      return child.done;
    }),
  );
}

/** @param {() => Promise<void>} stop */
export function handleSmokeSignals(stop) {
  /** @type {Promise<void> | undefined} */
  let shutdown;
  /** @param {number} exitCode */
  function interrupt(exitCode) {
    if (shutdown !== undefined) {
      return;
    }
    process.exitCode = exitCode;
    shutdown = stop().catch((/** @type {unknown} */ error) => {
      console.error(error);
    });
  }
  const onInt = () => interrupt(130);
  const onTerm = () => interrupt(143);
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  return {
    isInterrupted: () => shutdown !== undefined,
    async drain() {
      await shutdown;
    },
    dispose() {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    },
  };
}
