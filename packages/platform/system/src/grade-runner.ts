import * as NodeOs from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

class GradeRunnerError extends Schema.TaggedError<GradeRunnerError>()("GradeRunnerError", {
  message: Schema.String,
}) {}

const PatchManifestSchema = Schema.Struct({
  base: Schema.Struct({
    version: Schema.String,
  }),
});

const SettingsSchema = Schema.Struct({
  work: Schema.optional(Schema.String),
});

const InputCaseSchema = Schema.Struct({
  layer: Schema.String,
  input: Schema.Unknown,
});

const PayloadSchema = Schema.Struct({
  cases: Schema.Array(InputCaseSchema),
});

const decodeManifestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PatchManifestSchema));
const decodeSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SettingsSchema));
const decodePayloadJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PayloadSchema));
const encodePayloadJson = Schema.encodeEffect(Schema.fromJsonString(PayloadSchema));

const HARNESS_SOURCE = `
import * as NodeFs from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { McpSchema, McpServer } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "./src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "./src/config.ts";
import * as GitWorkflow from "./src/git/GitWorkflowService.ts";
import * as McpHttpServer from "./src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "./src/mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "./src/mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "./src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "./src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "./src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./src/orchestration-v2/ProjectStore.ts";
import { layerNoTaskFolders } from "./src/orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./src/orchestration-v2/runtimeLayer.ts";
import * as ThreadManagementService from "./src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "./src/orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "./src/peer/PeerForwarding.ts";
import * as PeerLinkRequests from "./src/peer/PeerLinkRequests.ts";
import * as PeerLinks from "./src/peer/PeerLinks.ts";
import * as SqlitePersistence from "./src/persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "./src/project/ProjectEnrichmentService.ts";
import * as ProjectService from "./src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "./src/project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "./src/provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "./src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./src/provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "./src/scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "./src/serverSettings.ts";
import * as SourceControlProviderRegistry from "./src/sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "./src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "./src/vcs/VcsProcess.ts";
import * as WorkspacePaths from "./src/workspace/WorkspacePaths.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("unused"),
};

const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:grade" },
  displayName: "Codex grade",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) },
  orchestrationAdapter,
  textGeneration: {},
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "grade-runner", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "grade-runner", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const clientScope = {
  environmentId: EnvironmentId.make("env:grade"),
  requestNamespace: "grade-session",
  thread: undefined,
  client: {
    sessionId: "client:grade",
    label: "Grade Client",
    access: "full-access",
    linked: false,
  },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

function makeCaseLayer() {
  const layerPlatform = Layer.mergeAll(
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: () => Effect.succeed({ status: "no-script" }),
    }),
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused"),
    }),
  );
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-thread-move-grade-",
  });
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerServerConfig),
    Layer.provide(layerPlatform),
  );
  const layerProviders = Layer.merge(
    ModelManifest.layerTest,
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );
  const layerRuntime = Layer.mergeAll(
    RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
    RuntimeLayer.layerProjectService,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
    Layer.provide(layerServerConfig),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerProviders),
    Layer.provide(
      Layer.merge(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          createWorktree: () => Effect.succeed({}),
        }),
        layerNoTaskFolders,
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        peek: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(layerPlatform),
  );

  return Layer.mergeAll(
    layerRuntime,
    McpHttpServer.layerThreadToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(layerRuntime),
      Layer.provide(
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          moveThreadTasks: () => Effect.void,
          announceThreadMoves: Effect.void,
        }),
      ),
      Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  );
}

const evaluateCase = (caseInput) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const mcp = yield* McpServer.McpServer;

    for (const [index, project] of caseInput.projects.entries()) {
      const projectId = ProjectId.make(project.projectId);
      yield* projects.create({
        commandId: CommandId.make("seed:project:" + index + ":" + project.projectId),
        projectId,
        title: project.projectId,
        workspaceRoot: project.workspaceRoot,
      });
    }

    for (const [tIndex, thread] of caseInput.threads.entries()) {
      const threadId = ThreadId.make(thread.threadId);
      const projectId = ProjectId.make(thread.projectId);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("seed:thread:" + tIndex + ":" + thread.threadId),
        threadId,
        projectId,
        title: thread.title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      for (const [mIndex, text] of thread.messages.entries()) {
        const at = DateTime.makeUnsafe(1_760_000_000_000 + mIndex * 1_000);
        const msgKey = String(mIndex).padStart(6, "0");
        const commandId = CommandId.make("seed:msg:" + tIndex + ":" + msgKey);
        yield* eventSink.commitCommand({
          commandId,
          threadId,
          commandType: "seed.message",
          acceptedAt: at,
          effects: [],
          events: [
            {
              id: EventId.make("seed:msg:" + tIndex + ":" + msgKey),
              type: "message.updated",
              threadId,
              occurredAt: at,
              payload: {
                id: MessageId.make("msg:" + tIndex + ":" + msgKey),
                threadId,
                runId: null,
                nodeId: null,
                role: mIndex % 2 === 0 ? "user" : "assistant",
                text,
                attachments: [],
                streaming: false,
                createdAt: at,
                updatedAt: at,
                createdBy: mIndex % 2 === 0 ? "user" : "agent",
                creationSource: "web",
              },
            },
          ],
        });
      }
    }

    const callExit = yield* mcp
      .callTool({
        name: "t3_thread_move",
        arguments: {
          threadId: caseInput.request.threadId,
          projectId: caseInput.request.projectId,
        },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.exit,
      );

    const ok = callExit._tag === "Success" && callExit.value.isError !== true;

    const threadsAfter = [];
    for (const inputThread of caseInput.threads) {
      const threadId = ThreadId.make(inputThread.threadId);
      const records = yield* threads.getThreadRecords(threadId, ["messages"]);
      const projectOption = yield* projects.getById(records.thread.projectId);
      const workspaceRoot =
        records.thread.worktreePath ?? Option.getOrUndefined(projectOption)?.workspaceRoot ?? "";
      threadsAfter.push({
        threadId: records.thread.id,
        projectId: records.thread.projectId,
        title: records.thread.title,
        messages: records.messages.map((message) => message.text),
        workspaceRoot,
      });
    }

    return { ok, threads: threadsAfter };
  }).pipe(Effect.provide(makeCaseLayer()));

const inputFile = process.argv[2];
const outputFile = process.argv[3];
const payload = JSON.parse(NodeFs.readFileSync(inputFile, "utf8"));
const results = [];
for (const entry of payload.cases) {
  const value = await Effect.runPromise(evaluateCase(entry.input));
  results.push({ ok: true, value });
}
NodeFs.writeFileSync(outputFile, JSON.stringify({ status: "ok", results }) + "\\n", "utf8");
`;

const sha256Hex = (chunks: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const encoded = new TextEncoder().encode(chunks.join("\0"));
    const digest = await crypto.subtle.digest("SHA-256", encoded);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  });

const runCommand = Effect.fn("runCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner;
  const proc = ChildProcess.make(command, args, {
    cwd,
    ...(extraEnv === undefined ? {} : { env: extraEnv, extendEnv: true }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(proc);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* new GradeRunnerError({
          message: `Command failed (${command} ${args.join(" ")}): ${stdout}\n${stderr}`,
        });
      }
      return stdout;
    }),
  );
});

const resolveWorkDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = NodeOs.homedir();
  const settingsPath = path.join(home, ".t3", "userdata", "patcher", "settings.json");
  if (yield* fs.exists(settingsPath)) {
    const parsed = yield* decodeSettingsJson(yield* fs.readFileString(settingsPath));
    if (parsed.work !== undefined && parsed.work.length > 0) {
      return parsed.work;
    }
  }
  const envCache = yield* Config.option(Config.String("BSTACK_CACHE_DIR")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isSome(envCache) && envCache.value.length > 0) {
    return path.join(envCache.value, "t3-patcher");
  }
  const bstackConfig = path.join(home, ".config", "b-stack", "config.toml");
  if (yield* fs.exists(bstackConfig)) {
    const match = /^\s*cache_dir\s*=\s*"([^"]+)"/m.exec(yield* fs.readFileString(bstackConfig));
    const cacheDir = match?.[1];
    if (cacheDir !== undefined && cacheDir.length > 0) {
      return path.join(cacheDir, "t3-patcher");
    }
  }
  return path.join(NodeOs.tmpdir(), "t3-patcher-grade");
});

const readBuildEnv = Effect.fn("readBuildEnv")(function* (workDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const envScript = path.join(workDir, "build-env", "env.sh");
  if (!(yield* fs.exists(envScript))) return undefined;
  const output = yield* runCommand("/bin/sh", ["-c", `. "${envScript}" && env -0`], workDir).pipe(
    Effect.orElseSucceed(() => ""),
  );
  if (output === "") return undefined;
  const parsed: Record<string, string> = {};
  for (const entry of output.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) {
      parsed[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  }
  return parsed;
});

const withLock = Effect.fn("withLock")(function* <A, E, R>(lockDir: string, body: Effect.Effect<A, E, R>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(lockDir), { recursive: true });
  let acquired = false;
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const created = yield* fs.makeDirectory(lockDir, { recursive: false }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (created) {
      acquired = true;
      break;
    }
    yield* Effect.sleep("100 millis");
  }
  if (!acquired) {
    return yield* new GradeRunnerError({ message: `Timed out waiting for grade runner lock: ${lockDir}` });
  }
  return yield* Effect.ensuring(body, fs.remove(lockDir, { recursive: true, force: true }).pipe(Effect.ignore));
});

const prepareCheckout = Effect.fn("prepareCheckout")(function* (repoRoot: string, workDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const patchesDir = path.join(repoRoot, "patches");
  const manifest = yield* decodeManifestJson(yield* fs.readFileString(path.join(patchesDir, "thread-move", "patch.json")));
  const baseTag = `v${manifest.base.version}`;

  const names = (yield* fs.readDirectory(patchesDir)).toSorted();
  const patchIds: Array<string> = [];
  for (const name of names) {
    const info = yield* fs.stat(path.join(patchesDir, name)).pipe(Effect.orElseSucceed(() => undefined));
    if (info?.type === "Directory" && (yield* fs.exists(path.join(patchesDir, name, "patch.json")))) {
      patchIds.push(name);
    }
  }
  const kitIndex = patchIds.indexOf("journey-kit");
  if (kitIndex > 0) {
    patchIds.splice(kitIndex, 1);
    patchIds.unshift("journey-kit");
  }

  const hashChunks: Array<string> = [manifest.base.version];
  for (const id of patchIds) {
    hashChunks.push(id, yield* fs.readFileString(path.join(patchesDir, id, "changes.patch")));
  }
  const desiredHash = yield* sha256Hex(hashChunks);

  const gradeRoot = path.join(workDir, "grade-runner");
  const checkoutDir = path.join(gradeRoot, "t3code");
  const lockDir = path.join(gradeRoot, ".lock");
  const stampFile = path.join(checkoutDir, ".grade-runner-hash");
  const upstreamMirror = path.join(workDir, "upstream.git");

  return yield* withLock(
    lockDir,
    Effect.gen(function* () {
      yield* fs.makeDirectory(gradeRoot, { recursive: true });
      if (!(yield* fs.exists(path.join(checkoutDir, ".git")))) {
        yield* fs.remove(checkoutDir, { recursive: true, force: true }).pipe(Effect.ignore);
        const sourceRepo = (yield* fs.exists(upstreamMirror))
          ? upstreamMirror
          : "https://github.com/pingdotgg/t3code.git";
        yield* runCommand("git", ["clone", "--no-checkout", sourceRepo, checkoutDir], gradeRoot);
      }

      const currentStamp = (yield* fs.exists(stampFile))
        ? (yield* fs.readFileString(stampFile)).trim()
        : "";
      const hasModules = yield* fs.exists(path.join(checkoutDir, "apps", "server", "node_modules"));

      if (currentStamp !== desiredHash) {
        yield* runCommand("git", ["checkout", "--force", baseTag], checkoutDir);
        yield* runCommand("git", ["reset", "--hard", baseTag], checkoutDir);
        yield* runCommand(
          "git",
          ["clean", "-fdx", "-e", "node_modules", "-e", "apps/*/node_modules", "-e", "packages/*/node_modules"],
          checkoutDir,
        );
        yield* runCommand("git", ["config", "user.name", "t3-patcher-grade"], checkoutDir);
        yield* runCommand("git", ["config", "user.email", "grade@t3-patcher.local"], checkoutDir);
        for (const id of patchIds) {
          const patchPath = path.join(patchesDir, id, "changes.patch");
          yield* runCommand("git", ["apply", "--3way", "--whitespace=nowarn", patchPath], checkoutDir);
          yield* runCommand("git", ["add", "-A"], checkoutDir);
          yield* runCommand("git", ["commit", "-q", "--no-verify", "-m", `patch: ${id}`], checkoutDir);
        }
        yield* fs.writeFileString(stampFile, `${desiredHash}\n`);
      }

      if (!hasModules) {
        const buildEnv = yield* readBuildEnv(workDir);
        yield* runCommand("pnpm", ["install", "--frozen-lockfile", "--offline", "--ignore-scripts"], checkoutDir, buildEnv);
      }

      return checkoutDir;
    }),
  );
});

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stdio = yield* Stdio.Stdio;
  const rawInput = yield* Stream.mkString(Stream.decodeText(stdio.stdin));
  const payload = yield* decodePayloadJson(rawInput);
  const encodedPayload = yield* encodePayloadJson(payload);
  const repoRoot = path.resolve(import.meta.dirname, "../../../..");
  const workDir = yield* resolveWorkDir;
  const checkoutDir = yield* prepareCheckout(repoRoot, workDir);
  const serverDir = path.join(checkoutDir, "apps", "server");
  const stamp = `${String(process.pid)}-${String(yield* Clock.currentTimeMillis)}`;
  const tempHarness = path.join(serverDir, `.grade-harness-${stamp}.ts`);
  const tempInput = path.join(serverDir, `.grade-input-${stamp}.json`);
  const tempOutput = path.join(serverDir, `.grade-output-${stamp}.json`);
  yield* fs.writeFileString(tempHarness, HARNESS_SOURCE);
  yield* fs.writeFileString(tempInput, encodedPayload);
  const output = yield* Effect.ensuring(
    runCommand(process.execPath, [tempHarness, tempInput, tempOutput], serverDir).pipe(
      Effect.andThen(fs.readFileString(tempOutput)),
    ),
    Effect.all(
      [
        fs.remove(tempHarness, { force: true }).pipe(Effect.ignore),
        fs.remove(tempInput, { force: true }).pipe(Effect.ignore),
        fs.remove(tempOutput, { force: true }).pipe(Effect.ignore),
      ],
      { discard: true },
    ),
  );
  process.stdout.write(output);
}).pipe(Effect.provide(NodeServices.layer));

Effect.runPromise(program).then(
  () => {
    process.exitCode = 0;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
