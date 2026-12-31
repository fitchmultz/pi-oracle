import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { getOracleStatePath, type OracleProvider } from "../../extensions/oracle/config.ts";
import { getJobDir, readJob, type OracleJob } from "../../extensions/oracle/jobs.ts";
import { expectRecord, oracleDir, setTestEnv } from "../support.ts";

const PACKAGE_ROOT: string = fileURLToPath(new URL("../../", import.meta.url));

export const DEFAULT_MOCK_DRIVER = `export async function run(ctx: {
  onConversation: (info: { chatUrl: string }) => Promise<void>;
  onArchiveUploaded: () => Promise<void>;
}) {
  await ctx.onConversation({ chatUrl: "https://chatgpt.com/c/ext-test-1" });
  await ctx.onArchiveUploaded();
  return {
    responseText: "Extension test oracle reply.",
    chatUrl: "https://chatgpt.com/c/ext-test-1",
    artifacts: [],
  };
}
`;

type ActiveTool = AgentSession["agent"]["state"]["tools"][number];
type CatalogTool = ReturnType<AgentSession["getAllTools"]>[number];
type FauxResponses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];

function createWorkerTracker(t: TestContext) {
  const workers = new Map<string, { child: ChildProcess; exited: Promise<void> }>();
  const spawn = childProcess.spawn;
  const spawnMock = t.mock.method(
    childProcess,
    "spawn",
    (...callArgs: Parameters<typeof spawn>) => {
      const child = spawn(...callArgs);
      const rawArgs: unknown = callArgs[1];
      if (
        Array.isArray(rawArgs) &&
        typeof rawArgs[1] === "string" &&
        rawArgs[2] === "--wait-for-launch"
      ) {
        const exited = new Promise<void>((resolveExit) => {
          child.once("exit", () => resolveExit());
          child.once("error", () => resolveExit());
        });
        workers.set(resolve(rawArgs[1]), { child, exited });
      }
      return child;
    },
  );

  return {
    async waitForWorker(jobId: string): Promise<OracleJob> {
      const tracked = workers.get(resolve(getJobDir(jobId)));
      assert.ok(tracked, `expected spawned Oracle worker for job ${jobId}`);
      if (tracked.child.exitCode === null && tracked.child.signalCode === null) {
        tracked.child.ref();
      }
      await tracked.exited;
      const job = readJob(jobId);
      assert.ok(job, `missing job record for ${jobId} after worker exit`);
      return job;
    },
    async cleanup(): Promise<void> {
      try {
        for (const { child } of workers.values()) {
          if (child.exitCode === null && child.signalCode === null) {
            child.ref();
            child.kill("SIGKILL");
          }
        }
        await Promise.allSettled(Array.from(workers.values(), ({ exited }) => exited));
      } finally {
        spawnMock.mock.restore();
      }
    },
  };
}

export interface OracleWorkspace {
  readonly root: string;
  readonly projectDir: string;
  readonly agentDir: string;
  readonly jobsDir: string;
}

interface WorkspaceOptions {
  readonly readme?: boolean;
  readonly driverSource?: string;
}

interface SessionOptions {
  readonly cwd?: string;
  readonly projectTrusted?: boolean;
  readonly tools?: string[];
  readonly extensionFactories?: ExtensionFactory[];
  readonly responses?: FauxResponses;
  readonly trackWorkers?: TestContext | undefined;
}

export interface OracleSession extends AsyncDisposable {
  readonly workspace: OracleWorkspace;
  readonly session: AgentSession;
  readonly loader: DefaultResourceLoader;
  readonly extensionErrors: unknown[];
  readonly catalog: Map<string, CatalogTool>;
  readonly tool: (name: string) => ActiveTool;
  readonly verifyOutput: (name: string, result: { structuredContent?: unknown }) => void;
  readonly commandOutputs: () => unknown[];
  readonly waitForWorker: (jobId: string) => Promise<OracleJob>;
}

export async function createOracleWorkspace(
  t: TestContext,
  prefix: string,
  options: WorkspaceOptions = {},
): Promise<OracleWorkspace> {
  const root = await oracleDir(t, prefix);
  const projectDir = join(root, "project");
  const agentDir = join(root, "agent");
  const jobsDir = join(root, "jobs");

  await Promise.all([
    mkdir(projectDir, { recursive: true }),
    mkdir(agentDir, { recursive: true }),
    mkdir(join(root, "data", "state"), { recursive: true }),
    mkdir(jobsDir, { recursive: true }),
  ]);

  if (options.readme !== false) {
    await writeFile(join(projectDir, "README.md"), "# Test Project\n");
  }

  let mockDriverPath: string | undefined;
  if (options.driverSource !== undefined) {
    mockDriverPath = join(root, "mock-driver.ts");
    await writeFile(mockDriverPath, options.driverSource);
  }

  setTestEnv(t, "PI_CODING_AGENT_DIR", agentDir);
  setTestEnv(t, "PI_ORACLE_DRIVER_MODULE", mockDriverPath);
  setTestEnv(t, "PI_ORACLE_AGENT_BROWSER_BIN", undefined);
  setTestEnv(t, "PI_OFFLINE", "1");

  return { root, projectDir, agentDir, jobsDir };
}

export async function openOracleSession(
  workspace: OracleWorkspace,
  options: SessionOptions = {},
): Promise<OracleSession> {
  const cwd = options.cwd ?? workspace.projectDir;
  const settingsManager = SettingsManager.inMemory(
    { compaction: { enabled: false }, retry: { enabled: false } },
    options.projectTrusted === undefined ? undefined : { projectTrusted: options.projectTrusted },
  );
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: workspace.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noContextFiles: true,
    ...(options.extensionFactories === undefined
      ? {}
      : { extensionFactories: options.extensionFactories }),
    additionalExtensionPaths: [PACKAGE_ROOT],
  });
  await loader.reload();

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(workspace.agentDir, "models-store.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  const faux = fauxProvider();
  if (options.responses !== undefined) {
    faux.setResponses(options.responses);
  }
  modelRuntime.registerNativeProvider(faux.provider);

  let session: AgentSession;
  try {
    ({ session } = await createAgentSession({
      cwd,
      agentDir: workspace.agentDir,
      modelRuntime,
      resourceLoader: loader,
      model: faux.getModel(),
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      tools: options.tools ?? ["oracle_*"],
    }));
  } catch (error) {
    await modelRuntime.dispose();
    throw error;
  }

  const workerTracker =
    options.trackWorkers === undefined ? undefined : createWorkerTracker(options.trackWorkers);
  let disposed = false;
  const dispose = async () => {
    if (disposed) {
      return;
    }
    disposed = true;
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
      await Promise.allSettled([modelRuntime.dispose(), workerTracker?.cleanup()]);
    }
  };

  const extensionErrors: unknown[] = [];
  try {
    await session.bindExtensions({
      mode: "json",
      onError: (err) => extensionErrors.push(err),
    });
  } catch (error) {
    await dispose();
    throw error;
  }

  const catalog = new Map(session.getAllTools().map((item) => [item.name, item]));
  return {
    workspace,
    session,
    loader,
    extensionErrors,
    catalog,
    tool(name: string): ActiveTool {
      const found = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(found, `expected active tool ${name}`);
      return found;
    },
    verifyOutput(name: string, result: { structuredContent?: unknown }): void {
      const schema = catalog.get(name)?.outputSchema;
      assert.ok(schema, `${name} should publish an outputSchema`);
      assert.ok(
        Check(schema, result.structuredContent),
        `${name}: ${JSON.stringify(result.structuredContent)}`,
      );
    },
    commandOutputs(): unknown[] {
      return session.sessionManager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "oracle-command-output"
            ? [entry.content]
            : [],
        );
    },
    waitForWorker(jobId: string): Promise<OracleJob> {
      assert.ok(workerTracker, "worker tracking is not enabled for this session");
      return workerTracker.waitForWorker(jobId);
    },
    [Symbol.asyncDispose]: dispose,
  };
}

export async function createOracleSession(
  t: TestContext,
  prefix: string,
  options: WorkspaceOptions & Omit<SessionOptions, "trackWorkers"> = {},
): Promise<OracleSession> {
  const workspace = await createOracleWorkspace(t, prefix, options);
  return openOracleSession(workspace, {
    ...options,
    trackWorkers: options.driverSource === undefined ? undefined : t,
  });
}

export function structuredOutput(result: { structuredContent?: unknown }): Record<string, unknown> {
  const { structuredContent } = result;
  expectRecord(structuredContent);
  return structuredContent;
}

export function submittedJobId(result: { structuredContent?: unknown }): string {
  const { jobId } = structuredOutput(result);
  assert.ok(typeof jobId === "string" && jobId.length > 0);
  return jobId;
}

export async function writeAuthState(
  provider: OracleProvider,
  cookies: readonly { name: string; value: string }[] = [{ name: "sid", value: "ok" }],
): Promise<void> {
  await writeFile(getOracleStatePath(provider), JSON.stringify({ cookies }));
}
