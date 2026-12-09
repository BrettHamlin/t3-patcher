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

class HiddenThreadGradeRunnerError extends Schema.TaggedError<HiddenThreadGradeRunnerError>()(
  "HiddenThreadGradeRunnerError",
  {
    message: Schema.String,
  },
) {}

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
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
  isListedThreadLineage,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";
import { McpSchema, McpServer } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "./src/auth/ServerSecretStore.ts";
import * as CheckpointStore from "./src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "./src/config.ts";
import * as GitWorkflow from "./src/git/GitWorkflowService.ts";
import * as McpHttpServer from "./src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "./src/mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "./src/mcp/McpSessionRegistry.testkit.ts";
import * as ThreadMetadataMcpService from "./src/mcp/ThreadMetadataMcpService.ts";
import { CodexProviderCapabilitiesV2 } from "./src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "./src/orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "./src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "./src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "./src/orchestration-v2/ProviderAdapterRegistry.ts";
import { layerNoTaskFolders } from "./src/orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./src/orchestration-v2/runtimeLayer.ts";
import * as ThreadImportService from "./src/orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunchService from "./src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./src/orchestration-v2/ThreadSearch.ts";
import * as HandoffTestkit from "./src/peer/handoff/ThreadHandoff.testkit.ts";
import * as PeerForwarding from "./src/peer/PeerForwarding.ts";
import * as PeerLinkRequests from "./src/peer/PeerLinkRequests.ts";
import * as PeerLinks from "./src/peer/PeerLinks.ts";
import * as RemoteDelegation from "./src/peer/RemoteDelegation.ts";
import * as SqlitePersistence from "./src/persistence/Sqlite.ts";
import * as ManagedProjectFolders from "./src/project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./src/project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./src/project/ProjectEnrichmentService.ts";
import * as ProjectService from "./src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "./src/project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "./src/project/WorktreeSetupTracker.ts";
import * as DocumentText from "./src/provider/DocumentText.ts";
import * as ModelManifest from "./src/provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "./src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./src/provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "./src/scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "./src/secrets/SecretRequests.ts";
import * as ServerSettings from "./src/serverSettings.ts";
import * as SourceControlProviderRegistry from "./src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./src/sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "./src/terminal/Manager.ts";
import * as TextGeneration from "./src/textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "./src/vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "./src/vcs/VcsProcess.ts";
import * as WorkspacePaths from "./src/workspace/WorkspacePaths.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const driver = ProviderDriverKind.make("codex");
const FOLLOW_UP_MESSAGE = "Follow-up task prompt";

const advertisedProvider = {
  instanceId: modelSelection.instanceId,
  provider: driver,
  displayName: "Codex",
  enabled: true,
  status: "ready",
  available: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [{ slug: modelSelection.model, name: "GPT-5.4", isCustom: false }],
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "hidden-thread-grade-runner", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "hidden-thread-grade-runner", version: "1.0.0" },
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

function makeFixtureAdapter(workspaceRoot) {
  const turnsByThread = new Map();
  let turnCounter = 0;

  const adapter = {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded();
        return {
          instanceId: modelSelection.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? workspaceRoot,
            model: input.modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            extensionStatuses: [],
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make("provider-thread:" + String(threadId)),
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native:" + String(threadId), strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              const turnNow = yield* DateTime.now;
              turnCounter += 1;
              const record = {
                turn,
                providerSessionId: input.providerSessionId,
                events,
                seq: turnCounter,
              };
              const list = turnsByThread.get(String(turn.threadId)) ?? [];
              list.push(record);
              turnsByThread.set(String(turn.threadId), list);
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make("provider-turn:" + String(turn.attemptId)),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: turnNow,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRequest: () => Effect.void,
          rollbackThread: () => Effect.die("unused"),
          close: Queue.end(events).pipe(Effect.asVoid),
        };
      }),
  };

  return {
    adapter,
    latestTurn: (threadId) => {
      const list = turnsByThread.get(String(threadId));
      return list && list.length > 0 ? list[list.length - 1] : undefined;
    },
    turnCount: (threadId) => (turnsByThread.get(String(threadId)) ?? []).length,
  };
}

function makeCaseLayer(adapter, workspaceRoot) {
  const providerInstance = {
    instanceId: modelSelection.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:grade" },
    displayName: "Codex grade",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) },
    orchestrationAdapter: adapter,
    textGeneration: {},
  };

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
  const layerServerConfig = ServerConfig.layerTest(workspaceRoot, {
    prefix: "t3-hidden-thread-grade-",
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
  const layerProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([advertisedProvider]),
  });
  const layerSettings = ServerSettings.layerTest({
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: "local",
  });
  const layerGitWorkflow = Layer.mock(GitWorkflow.GitWorkflowService)({
    pruneWorktrees: () => Effect.void,
    createWorktree: () => Effect.succeed({}),
    currentBranch: () => Effect.succeed(null),
    repositoryRoot: () => Effect.succeed(null),
  });
  const layerBase = Layer.mergeAll(
    layerServerConfig,
    layerSettings,
    layerProviders,
    ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(Layer.provide(layerProviders)),
    layerProviderRegistry,
    layerGitWorkflow,
    layerNoTaskFolders,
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
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (root) => Effect.succeed(root),
    }),
    SqlitePersistence.layerMemory,
    McpSessionRegistryTestkit.layer,
    McpProviderSessions.layer,
    CheckpointStore.layer.pipe(Layer.provide(layerVcs)),
    GitVcsDriver.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatform),
    ),
    Layer.mock(DocumentText.DocumentText)({}),
    Layer.mock(TextGeneration.TextGeneration)({}),
    Layer.mock(TerminalManager.TerminalManager)({}),
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
      get: () => Effect.succeed(null),
      discard: () => Effect.void,
    }),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      moveThreadTasks: () => Effect.void,
      announceThreadMoves: Effect.void,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
    Layer.mock(PeerLinks.PeerLinks)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(ThreadImportService.ThreadImportService)({}),
    HandoffTestkit.layerUnused,
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  ).pipe(Layer.provideMerge(layerPlatform));

  const layerRuntime = Layer.mergeAll(
    RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
    RuntimeLayer.layerProjectService,
    RuntimeLayer.layerEventInfrastructure,
    CommandReceiptStore.layerFromApplicationReceipts.pipe(
      Layer.provide(RuntimeLayer.layerEventInfrastructure),
    ),
    RuntimeLayer.layerEventSink,
    IdAllocator.layer,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(layerBase));

  const layerManagedFolders = ManagedProjectFolders.layer.pipe(Layer.provide(layerRuntime));
  const layerLaunch = ThreadLaunchService.layer.pipe(
    Layer.provide(layerManagedFolders),
    Layer.provide(layerRuntime),
  );
  const layerSearch = ThreadSearch.layer.pipe(Layer.provide(layerRuntime));
  const layerMetadata = ThreadMetadataMcpService.layer.pipe(Layer.provide(layerRuntime));

  const layerMcpDeps = Layer.mergeAll(
    layerRuntime,
    layerManagedFolders,
    layerLaunch,
    layerSearch,
    layerMetadata,
  );

  return Layer.mergeAll(
    layerMcpDeps,
    McpHttpServer.layerProjectRegistration.pipe(
      Layer.provideMerge(McpHttpServer.layerOrchestratorToolkit),
      Layer.provideMerge(McpHttpServer.layerThreadToolkit),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(layerMcpDeps),
    ),
  );
}

function sortedUnique(iterable) {
  return [...new Set(iterable)].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function classifyShellStatus(shell) {
  if (shell.pendingRuntimeRequest?.kind === "user_input") return "input";
  if (shell.pendingRuntimeRequest !== null && shell.pendingRuntimeRequest.kind !== "auth_refresh") {
    return "approval";
  }
  const runStatus = shell.activityRunStatus ?? shell.status;
  if (runStatus === "preparing") return "preparing";
  if (["queued", "starting", "running", "waiting"].includes(runStatus)) return "working";
  if (runStatus === "failed") {
    return shell.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

function isShellWorking(shell) {
  const runStatus = shell.activityRunStatus ?? shell.status;
  return ["preparing", "starting", "running", "waiting"].includes(runStatus);
}

function createObservers(windowFocused) {
  const everVisible = new Set();
  let lastActive = new Set();
  let lastWorking = new Set();
  let lastSettled = new Set();
  let lastMobileVisible = new Set();

  // Desktop notification coordinator state (mirrors ThreadNotificationCoordinator.tsx + logic.ts)
  let desktopPrevious = new Map();
  const desktopHandled = new Map();
  const desktopAttended = new Map();
  const desktopOsSet = new Set();
  const inAppToastSet = new Set();
  const desktopNcItems = new Map();

  // Mobile notification center coordinator state (mirrors NotificationCenterCoordinator.tsx)
  let mobilePrevious = new Map();
  const mobileNcItems = new Map();

  // Mobile push / awareness state (uses real projectThreadAwarenessV2)
  const mobilePushSet = new Set();
  const mobileLastPushKey = new Map();

  const observeShells = (shells, threadIdToAlias, extraCountedShells = []) => {
    const activeNow = new Set();
    const workingNow = new Set();
    const settledNow = new Set();
    const mobileNow = new Set();

    const allListedShells = [];
    const seenIds = new Set();
    for (const shell of [...shells, ...extraCountedShells]) {
      if (seenIds.has(String(shell.id))) continue;
      seenIds.add(String(shell.id));
      if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
      if (!isListedThreadLineage(shell.lineage)) continue;
      allListedShells.push(shell);
    }

    for (const shell of allListedShells) {
      const alias = threadIdToAlias.get(String(shell.id));
      if (alias === undefined) continue;
      everVisible.add(alias);
      mobileNow.add(alias);
      if (shell.settledOverride === "settled") {
        settledNow.add(alias);
      } else if (isShellWorking(shell)) {
        workingNow.add(alias);
      } else {
        activeNow.add(alias);
      }
    }

    lastActive = activeNow;
    lastWorking = workingNow;
    lastSettled = settledNow;
    lastMobileVisible = mobileNow;

    // Desktop ThreadNotificationCoordinator.tsx observeThreads
    const nextDesktop = new Map();
    const desktopChanged = [];
    for (const shell of shells) {
      if (!isListedThreadLineage(shell.lineage)) continue;
      const key = String(shell.id);
      const prior = desktopPrevious.get(key);
      const status = classifyShellStatus(shell);
      const needsAttention =
        status === "input" ||
        status === "request" ||
        status === "approval" ||
        status === "failed" ||
        status === "limited";
      const requestId =
        needsAttention && shell.pendingRuntimeRequest ? String(shell.pendingRuntimeRequest.id) : null;
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? status + ":" + requestId
          : String(shell.latestRunId ?? "") + ":" + status;
      const completed = status === "ready" && (shell.activityRunStatus ?? shell.status) === "completed";
      const completedAt =
        shell.latestRunCompletedAt != null
          ? DateTime.toEpochMillis(shell.latestRunCompletedAt)
          : null;
      const state = {
        shell,
        status,
        attention,
        requestId,
        settled: completed,
        completedAt: completed ? completedAt : null,
      };
      nextDesktop.set(key, state);
      desktopChanged.push([key, prior, state]);
    }
    desktopPrevious = nextDesktop;
    for (const key of desktopHandled.keys()) {
      if (!nextDesktop.has(key)) desktopHandled.delete(key);
    }
    for (const key of desktopAttended.keys()) {
      if (!nextDesktop.has(key)) desktopAttended.delete(key);
    }
    for (const [key, prior, state] of desktopChanged) {
      const alias = threadIdToAlias.get(key);
      const silenced = state.shell.archivedAt !== null || state.shell.latestRunStopRequested === true;
      if (!prior || silenced) {
        if (state.completedAt !== null && state.completedAt > (desktopHandled.get(key) ?? -Infinity)) {
          desktopHandled.set(key, state.completedAt);
        }
      }
      let freshAttention = false;
      if (state.attention === null) {
        desktopAttended.delete(key);
      } else if (state.requestId === null) {
        freshAttention = state.attention !== prior?.attention;
      } else {
        const seen = desktopAttended.get(key) ?? new Set();
        if (!seen.has(state.attention)) {
          seen.add(state.attention);
          desktopAttended.set(key, seen);
          freshAttention = true;
        }
      }
      if (!prior || state.shell.archivedAt !== null) continue;
      let firedKind = null;
      if (freshAttention) {
        firedKind = "input";
      } else if (
        state.settled &&
        state.completedAt !== null &&
        state.completedAt > (desktopHandled.get(key) ?? -Infinity)
      ) {
        desktopHandled.set(key, state.completedAt);
        firedKind = "completion";
      }
      if (firedKind !== null && alias !== undefined) {
        const itemId =
          firedKind === "completion"
            ? key + ":completion:" + String(state.shell.latestRunId ?? state.completedAt)
            : key + ":attention:" + String(state.attention);
        desktopNcItems.set(itemId, { alias, readAt: null });
        if (windowFocused) {
          inAppToastSet.add(alias);
        } else {
          desktopOsSet.add(alias);
        }
      }
    }

    // Mobile NotificationCenterCoordinator.tsx observeThreads
    const nextMobile = new Map();
    for (const shell of shells) {
      if (!isListedThreadLineage(shell.lineage)) continue;
      const key = String(shell.id);
      const prior = mobilePrevious.get(key);
      const status = classifyShellStatus(shell);
      const needsAttention =
        status === "approval" ||
        status === "input" ||
        status === "request" ||
        status === "limited" ||
        status === "failed";
      const attention = needsAttention
        ? String(shell.latestRunId ?? "") + ":" + status
        : null;
      const completed = status === "ready" && (shell.activityRunStatus ?? shell.status) === "completed";
      const completedAt =
        shell.latestRunCompletedAt != null
          ? DateTime.toEpochMillis(shell.latestRunCompletedAt)
          : null;
      const state = { shell, status, attention, completed, completedAt };
      nextMobile.set(key, state);

      if (shell.archivedAt !== null || shell.latestRunStopRequested === true) continue;
      const attentionTransition = attention !== null && attention !== prior?.attention;
      const completionTransition =
        completed &&
        prior !== undefined &&
        (!prior.completed || (completedAt !== null && completedAt !== prior.completedAt));
      if (!attentionTransition && !completionTransition) continue;

      const alias = threadIdToAlias.get(key);
      if (alias === undefined) continue;
      const kind = attentionTransition ? "attention" : "completion";
      const itemId =
        kind === "completion"
          ? key + ":completion:" + String(shell.latestRunId ?? completedAt)
          : key + ":attention:" + String(attention);
      mobileNcItems.set(itemId, { alias, readAt: null });
    }
    mobilePrevious = nextMobile;
  };

  const observeAwareness = (awarenessThreads, projectsById, threadIdToAlias) => {
    for (const thread of awarenessThreads) {
      const alias = threadIdToAlias.get(String(thread.id));
      if (alias === undefined) continue;
      const project = projectsById.get(String(thread.projectId)) ?? { title: String(thread.projectId) };
      const state = projectThreadAwarenessV2({
        environmentId: clientScope.environmentId,
        project,
        thread,
      });
      if (state === null) continue;
      if (
        state.phase === "completed" ||
        state.phase === "failed" ||
        state.phase === "waiting_for_approval" ||
        state.phase === "waiting_for_input"
      ) {
        const pushKey = state.phase + ":" + state.updatedAt;
        if (mobileLastPushKey.get(String(thread.id)) !== pushKey) {
          mobileLastPushKey.set(String(thread.id), pushKey);
          mobilePushSet.add(alias);
        }
      }
    }
  };

  return {
    observeShells,
    observeAwareness,
    snapshotSidebar: () => ({
      everVisibleAliases: sortedUnique(everVisible),
      activeAliases: sortedUnique(lastActive),
      workingAliases: sortedUnique(lastWorking),
      settledAliases: sortedUnique(lastSettled),
      mobileVisibleAliases: sortedUnique(lastMobileVisible),
    }),
    snapshotNotifications: () => {
      const desktopNcList = [...desktopNcItems.values()];
      const mobileNcList = [...mobileNcItems.values()];
      return {
        desktopOsAliases: sortedUnique(desktopOsSet),
        inAppToastAliases: sortedUnique(inAppToastSet),
        desktopNotificationCenterAliases: sortedUnique(desktopNcList.map((item) => item.alias)),
        desktopUnreadBadgeCount: desktopNcList.filter((item) => item.readAt === null).length,
        mobilePushAliases: sortedUnique(mobilePushSet),
        mobileNotificationCenterAliases: sortedUnique(mobileNcList.map((item) => item.alias)),
        mobileUnreadBadgeCount: mobileNcList.filter((item) => item.readAt === null).length,
      };
    },
  };
}

const evaluateCase = (caseInput) => {
  const caseTempDir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "t3-hidden-case-"));
  const fixture = makeFixtureAdapter(caseTempDir);

  return Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const mcp = yield* McpServer.McpServer;

    const callMcp = (name, args) =>
      mcp.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.exit,
      );

    const projectsById = new Map();
    for (const [index, project] of caseInput.projects.entries()) {
      const safeName = project.workspaceRoot.replace(/[^a-zA-Z0-9._-]+/g, "_");
      const dir = NodePath.join(caseTempDir, "proj-" + String(index) + "-" + safeName);
      NodeFs.mkdirSync(dir, { recursive: true });
      const projectId = ProjectId.make(project.projectId);
      yield* projects.create({
        commandId: CommandId.make("seed:project:" + String(index) + ":" + project.projectId),
        projectId,
        title: project.projectId,
        workspaceRoot: dir,
      });
      projectsById.set(project.projectId, { title: project.projectId });
    }

    const windowFocused = caseInput.windowFocused === true;
    const observers = createObservers(windowFocused);
    const threadIdToAlias = new Map();
    const aliasToThreadId = new Map();
    const aliasToLink = new Map();
    const aliasToLaunch = new Map();
    const clientRequestIdToThreadId = new Map();
    const projectLaunchedThreadIds = new Map();

    const loadOlderSettledShells = Effect.gen(function* () {
      const olderSettled = yield* projections.listOlderSettledThreads({
        before: { settledAt: "9999-12-31T23:59:59.999Z" },
        limit: 100,
      });
      const shells = [];
      for (const id of olderSettled.threadIds) {
        const shell = yield* projections.getThreadShell(id);
        if (shell !== null) shells.push(shell);
      }
      return shells;
    });

    const observeAll = Effect.gen(function* () {
      yield* worker.drain();
      const shellSnap = yield* projections.getShellSnapshot({ listedOnly: true });
      const olderSettledShells = yield* loadOlderSettledShells;
      observers.observeShells(shellSnap.threads, threadIdToAlias, olderSettledShells);
      const awareness = yield* projections.getAgentAwarenessSnapshot();
      observers.observeAwareness(awareness.threads, projectsById, threadIdToAlias);
    });

    const waitForTurnCount = (threadIdStr, minCount) =>
      Effect.gen(function* () {
        const deadline = Date.now() + 15_000;
        while (fixture.turnCount(threadIdStr) < minCount) {
          yield* worker.drain();
          if (fixture.turnCount(threadIdStr) >= minCount) return;
          if (Date.now() > deadline) {
            throw new Error("Timed out waiting for turn " + String(minCount) + " on " + threadIdStr);
          }
          yield* Effect.sleep("10 millis");
        }
        yield* worker.drain();
      });

    // Establish initial baseline before any launches occur (mirrors already-running apps).
    yield* observeAll;

    const launchResults = [];
    for (const launch of caseInput.launches) {
      aliasToLaunch.set(launch.alias, launch);
      const args = {
        title: launch.title,
        ...(launch.projectId !== undefined ? { projectId: launch.projectId } : {}),
        ...(launch.scratch !== undefined ? { scratch: launch.scratch } : {}),
        ...(launch.hidden !== undefined ? { hidden: launch.hidden } : {}),
        ...(launch.message !== undefined ? { message: launch.message } : {}),
        ...(launch.clientRequestId !== undefined ? { clientRequestId: launch.clientRequestId } : {}),
      };
      const exit = yield* callMcp("t3_thread_launch", args);
      const ok = exit._tag === "Success" && exit.value.isError !== true;
      const sc =
        exit._tag === "Success" && exit.value.structuredContent && typeof exit.value.structuredContent === "object"
          ? exit.value.structuredContent
          : {};
      const threadIdStr = typeof sc.threadId === "string" ? sc.threadId : "";
      const linkStr = typeof sc.link === "string" ? sc.link : "";
      const hasThreadId = threadIdStr.length > 0;
      const hasDirectLink = linkStr.length > 0;

      let replayedSameThread = false;
      if (launch.clientRequestId !== undefined) {
        const previousId = clientRequestIdToThreadId.get(launch.clientRequestId);
        if (previousId !== undefined && hasThreadId && previousId === threadIdStr) {
          replayedSameThread = true;
        } else if (previousId === undefined && hasThreadId) {
          clientRequestIdToThreadId.set(launch.clientRequestId, threadIdStr);
        }
      }

      let storedHidden = false;
      if (hasThreadId) {
        aliasToThreadId.set(launch.alias, threadIdStr);
        aliasToLink.set(launch.alias, linkStr);
        if (!threadIdToAlias.has(threadIdStr)) {
          threadIdToAlias.set(threadIdStr, launch.alias);
        }
        if (launch.projectId !== undefined) {
          const list = projectLaunchedThreadIds.get(launch.projectId) ?? [];
          if (!list.includes(threadIdStr)) {
            list.push(threadIdStr);
            projectLaunchedThreadIds.set(launch.projectId, list);
          }
        }
        const shell = yield* projections.getThreadShell(ThreadId.make(threadIdStr));
        storedHidden = shell?.lineage.hidden === true;
        if (launch.message !== undefined && !replayedSameThread) {
          yield* waitForTurnCount(threadIdStr, 1);
        }
      }

      launchResults.push({
        alias: launch.alias,
        ok,
        hasThreadId,
        hasDirectLink,
        hidden: storedHidden,
        replayedSameThread,
      });

      yield* observeAll;
    }

    const waitForDomainEvent = (threadId, predicate, action) =>
      Effect.scoped(
        Effect.gen(function* () {
          const waiter = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter((event) => String(event.threadId) === String(threadId) && predicate(event)),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;
          yield* action;
          yield* Fiber.join(waiter);
        }),
      );

    const finishActiveTurn = (threadId, outcome, textReply) =>
      Effect.gen(function* () {
        yield* worker.drain();
        const record = fixture.latestTurn(threadId);
        if (!record) {
          throw new Error("No active fixture turn found for thread " + String(threadId));
        }
        const turn = record.turn;
        const providerTurnId = ProviderTurnId.make("provider-turn:" + String(turn.attemptId));
        const now = yield* DateTime.now;
        yield* waitForDomainEvent(
          threadId,
          (event) =>
            event.type === "run.updated" &&
            String(event.payload.id) === String(turn.runId) &&
            (outcome === "completed" ? event.payload.status === "completed" : event.payload.status === "failed"),
          Effect.gen(function* () {
            if (outcome === "completed") {
              yield* Queue.offer(record.events, {
                type: "message.updated",
                driver,
                message: {
                  id: MessageId.make("assistant:" + String(turn.attemptId)),
                  threadId: turn.threadId,
                  runId: turn.runId,
                  nodeId: turn.rootNodeId,
                  role: "assistant",
                  text: textReply,
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                  createdBy: "agent",
                  creationSource: "provider",
                },
              });
              yield* Queue.offer(record.events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: "native:" + String(turn.attemptId),
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              });
              yield* Queue.offer(record.events, {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            } else {
              yield* Queue.offer(record.events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: "native:" + String(turn.attemptId),
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "failed",
                  startedAt: now,
                  completedAt: now,
                },
              });
              yield* Queue.offer(record.events, {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: outcome === "limited" ? "usage_limit" : "provider_error",
                  message: outcome === "limited" ? "Usage limit reached" : "Fixture turn failed",
                  code: null,
                  retryable: false,
                },
                threadDisposition: "reusable",
              });
            }
          }),
        );
      });

    const openPendingRequest = (threadId, kind) =>
      Effect.gen(function* () {
        yield* worker.drain();
        const record = fixture.latestTurn(threadId);
        if (!record) {
          throw new Error("No active fixture turn for pending request on " + String(threadId));
        }
        const turn = record.turn;
        const providerTurnId = ProviderTurnId.make("provider-turn:" + String(turn.attemptId));
        const now = yield* DateTime.now;
        const requestId = RuntimeRequestId.make("req:" + kind + ":" + String(record.seq));
        const nodeId = NodeId.make("node:req:" + kind + ":" + String(record.seq));
        yield* waitForDomainEvent(
          threadId,
          (event) => event.type === "runtime-request.updated" && String(event.payload.id) === String(requestId),
          Queue.offer(record.events, {
            type: "runtime_request.updated",
            driver,
            threadId: turn.threadId,
            runtimeRequest: {
              id: requestId,
              nodeId,
              providerTurnId,
              nativeRequestRef: {
                driver,
                nativeId: String(requestId),
                strength: "strong",
              },
              kind,
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: record.providerSessionId,
              },
              createdAt: now,
              resolvedAt: null,
            },
          }),
        );
      });

    const sendOkByAlias = new Map();
    const expectedFinalStatusByAlias = new Map();

    for (const launch of caseInput.launches) {
      if (!launch.lifecycle || launch.lifecycle.length === 0) continue;
      const threadIdStr = aliasToThreadId.get(launch.alias);
      if (!threadIdStr) continue;
      const threadId = ThreadId.make(threadIdStr);

      for (const step of launch.lifecycle) {
        if (step === "working") {
          yield* observeAll;
        } else if (step === "completed") {
          expectedFinalStatusByAlias.set(launch.alias, "completed");
          yield* finishActiveTurn(threadId, "completed", "Initial turn complete.");
          yield* observeAll;
        } else if (step === "failed") {
          expectedFinalStatusByAlias.set(launch.alias, "failed");
          yield* finishActiveTurn(threadId, "failed", "");
          yield* observeAll;
        } else if (step === "limited") {
          expectedFinalStatusByAlias.set(launch.alias, "failed");
          yield* finishActiveTurn(threadId, "limited", "");
          yield* observeAll;
        } else if (step === "approval") {
          yield* openPendingRequest(threadId, "command");
          yield* observeAll;
        } else if (step === "input") {
          yield* openPendingRequest(threadId, "user_input");
          yield* observeAll;
        } else if (step === "settled") {
          yield* callMcp("t3_thread_organize", { threadId: threadIdStr, action: "settle" });
          yield* observeAll;
        } else if (step === "follow_up_send") {
          const beforeCount = fixture.turnCount(threadIdStr);
          const sendExit = yield* callMcp("t3_thread_send", {
            threadId: threadIdStr,
            message: FOLLOW_UP_MESSAGE,
            mode: "auto",
          });
          if (sendExit._tag === "Success" && sendExit.value.isError !== true) {
            yield* waitForTurnCount(threadIdStr, beforeCount + 1);
          }
          yield* worker.drain();
          const afterCount = fixture.turnCount(threadIdStr);
          const ok =
            sendExit._tag === "Success" &&
            sendExit.value.isError !== true &&
            afterCount > beforeCount;
          sendOkByAlias.set(launch.alias, ok);
          yield* observeAll;
        } else if (step === "follow_up_completed") {
          expectedFinalStatusByAlias.set(launch.alias, "completed");
          yield* finishActiveTurn(threadId, "completed", "Follow-up turn complete.");
          yield* observeAll;
        } else if (step === "follow_up_failed") {
          expectedFinalStatusByAlias.set(launch.alias, "failed");
          yield* finishActiveTurn(threadId, "failed", "");
          yield* observeAll;
        }
      }
    }

    // Simulate client reload at the end before deleteProject (fresh snapshot + older settled + active index).
    yield* worker.drain();
    const reloadSnap = yield* projections.getShellSnapshot({ listedOnly: true });
    const reloadOlderSettledShells = yield* loadOlderSettledShells;
    const reloadActiveIndex = yield* projections.listActiveShellIndex();
    const reloadIndexShells = [];
    for (const entry of reloadActiveIndex) {
      const shell = yield* projections.getThreadShell(entry.id);
      if (shell !== null) reloadIndexShells.push(shell);
    }
    observers.observeShells(reloadSnap.threads, threadIdToAlias, [
      ...reloadOlderSettledShells,
      ...reloadIndexShells,
    ]);

    const sidebar = observers.snapshotSidebar();
    const notifications = observers.snapshotNotifications();

    const directAccess = [];
    for (const alias of caseInput.checkDirectAccess ?? []) {
      const threadIdStr = aliasToThreadId.get(alias) ?? "";
      const linkStr = aliasToLink.get(alias) ?? "";
      const launch = aliasToLaunch.get(alias);
      let readOk = false;
      let waitOk = false;
      let hasDirectLink = false;
      if (threadIdStr.length > 0) {
        const readExit = yield* callMcp("t3_thread_read", { threadId: threadIdStr });
        if (readExit._tag === "Success" && readExit.value.isError !== true) {
          const sc = readExit.value.structuredContent ?? {};
          const items = Array.isArray(sc.items) ? sc.items : [];
          const texts = items.map((item) => (typeof item?.text === "string" ? item.text : ""));
          const hasLaunchMsg =
            launch?.message === undefined || texts.some((t) => t.includes(launch.message));
          const hadFollowUpSend = (launch?.lifecycle ?? []).includes("follow_up_send");
          const hasFollowUpMsg =
            !hadFollowUpSend || texts.some((t) => t.includes(FOLLOW_UP_MESSAGE));
          readOk = sc.thread?.threadId === threadIdStr && hasLaunchMsg && hasFollowUpMsg;
        }

        const waitExit = yield* callMcp("t3_thread_wait", {
          threadId: threadIdStr,
          timeoutMs: 5_000,
        });
        if (waitExit._tag === "Success" && waitExit.value.isError !== true) {
          const sc = waitExit.value.structuredContent ?? {};
          const expected = expectedFinalStatusByAlias.get(alias);
          waitOk = expected === undefined ? typeof sc.status === "string" : sc.status === expected;
        }

        const parsedRefs = threadLinkRefs(linkStr, clientScope.environmentId);
        const linkMatches = parsedRefs.some(
          (ref) =>
            String(ref.environmentId) === String(clientScope.environmentId) &&
            String(ref.threadId) === threadIdStr,
        );
        const projExit = yield* projections
          .getThreadProjection(ThreadId.make(threadIdStr))
          .pipe(Effect.exit);
        const routeReady =
          projExit._tag === "Success" &&
          projExit.value.thread.deletedAt === null &&
          projExit.value.thread.archivedAt === null;
        hasDirectLink = linkMatches && routeReady;
      }
      directAccess.push({
        alias,
        readOk,
        waitOk,
        sendOk: sendOkByAlias.get(alias) === true,
        hasDirectLink,
      });
    }

    let threadList = null;
    if (caseInput.listQuery !== undefined) {
      const q = caseInput.listQuery;
      const listArgs = {
        ...(q.projectId !== undefined ? { projectId: q.projectId } : {}),
        ...(q.allProjects !== undefined ? { allProjects: q.allProjects } : {}),
        ...(q.includeHidden !== undefined ? { includeHidden: q.includeHidden } : {}),
        ...(q.limit !== undefined ? { limit: q.limit } : {}),
      };
      const listExit = yield* callMcp("t3_thread_list", listArgs);
      const ok = listExit._tag === "Success" && listExit.value.isError !== true;
      const sc =
        listExit._tag === "Success" && listExit.value.structuredContent && typeof listExit.value.structuredContent === "object"
          ? listExit.value.structuredContent
          : {};
      const returnedThreads = Array.isArray(sc.threads) ? sc.threads : [];
      const aliases = [];
      for (const item of returnedThreads) {
        const alias = threadIdToAlias.get(String(item?.threadId ?? ""));
        if (alias !== undefined) aliases.push(alias);
      }
      threadList = { ok, aliases: sortedUnique(aliases) };
    }

    let projectDelete = null;
    if (caseInput.deleteProject !== undefined) {
      const del = caseInput.deleteProject;
      const delArgs = {
        projectId: del.projectId,
        ...(del.force === true ? { force: true } : {}),
      };
      const delExit = yield* callMcp("t3_project_delete", delArgs);
      const ok = delExit._tag === "Success" && delExit.value.isError !== true;
      const projectOption = yield* projects.getById(ProjectId.make(del.projectId));
      const projectDeleted = Option.isNone(projectOption);
      const remaining = [];
      for (const threadIdStr of projectLaunchedThreadIds.get(del.projectId) ?? []) {
        const readExit = yield* callMcp("t3_thread_read", { threadId: threadIdStr });
        if (readExit._tag === "Success" && readExit.value.isError !== true) {
          const alias = threadIdToAlias.get(threadIdStr);
          if (alias !== undefined) remaining.push(alias);
        }
      }
      projectDelete = {
        ok,
        projectDeleted,
        remainingProjectAliases: sortedUnique(remaining),
      };
    }

    return {
      launches: launchResults,
      sidebar,
      notifications,
      directAccess,
      threadList,
      projectDelete,
    };
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        NodeFs.rmSync(caseTempDir, { recursive: true, force: true });
      }),
    ),
    Effect.provide(makeCaseLayer(fixture.adapter, caseTempDir)),
  );
};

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
        return yield* new HiddenThreadGradeRunnerError({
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
    return yield* new HiddenThreadGradeRunnerError({
      message: `Timed out waiting for grade runner lock: ${lockDir}`,
    });
  }
  return yield* Effect.ensuring(body, fs.remove(lockDir, { recursive: true, force: true }).pipe(Effect.ignore));
});

const prepareCheckout = Effect.fn("prepareCheckout")(function* (repoRoot: string, workDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const patchesDir = path.join(repoRoot, "patches");
  const manifest = yield* decodeManifestJson(
    yield* fs.readFileString(path.join(patchesDir, "thread-visibility", "patch.json")),
  );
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
        yield* runCommand(
          "pnpm",
          ["install", "--frozen-lockfile", "--offline", "--ignore-scripts"],
          checkoutDir,
          buildEnv,
        );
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
  const tempHarness = path.join(serverDir, `.grade-hidden-harness-${stamp}.ts`);
  const tempInput = path.join(serverDir, `.grade-hidden-input-${stamp}.json`);
  const tempOutput = path.join(serverDir, `.grade-hidden-output-${stamp}.json`);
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
