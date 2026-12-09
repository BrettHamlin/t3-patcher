import { HostLoad, type HostLoadSnapshot } from "@app/apply";
import {
  Commit,
  PatchId,
  PatchManifest,
  type Settings,
  StepKind,
  StepStatus,
} from "@app/contracts";
import { loadReport, saveSettings } from "@app/files";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { command } from "./cliProgram.ts";
import { type Services, servicesFor } from "./services.ts";

class RunnerError extends Schema.TaggedError<RunnerError>()("RunnerError", {
  message: Schema.String,
}) {}

const SnapshotSchema = Schema.Struct({
  cores: Schema.Int,
  load: Schema.Number,
});

const HostLoadSpecSchema = Schema.Struct({
  verify: SnapshotSchema,
  journeys: SnapshotSchema,
});
type HostLoadSpec = typeof HostLoadSpecSchema.Type;

const StepInputSchema = Schema.Struct({
  kind: StepKind,
  name: Schema.String,
  status: StepStatus,
  note: Schema.String,
});

const LegacyConcurrencySchema = Schema.Struct({
  atOnce: Schema.Int,
  cores: Schema.Int,
  load: Schema.Number,
  alongsideChecks: Schema.Boolean,
});

const LegacyReportSchema = Schema.Struct({
  version: Schema.String,
  install: Schema.Boolean,
  journeyConcurrency: Schema.optionalKey(LegacyConcurrencySchema),
  steps: Schema.Array(StepInputSchema),
});

const CompareRunsCaseSchema = Schema.Struct({
  operation: Schema.Literal("compare_runs"),
  command: Schema.Literals(["apply", "update"]),
  outcome: Schema.Literals(["passed", "journey_failed", "check_failed"]),
  runs: Schema.Array(HostLoadSpecSchema),
});
type CompareRunsCase = typeof CompareRunsCaseSchema.Type;

const ObserveSchedulingCaseSchema = Schema.Struct({
  operation: Schema.Literal("observe_scheduling"),
  journey_count: Schema.Int,
  host_load: HostLoadSpecSchema,
});
type ObserveSchedulingCase = typeof ObserveSchedulingCaseSchema.Type;

const LoadLegacyReportCaseSchema = Schema.Struct({
  operation: Schema.Literal("load_legacy_report"),
  legacy_report: LegacyReportSchema,
});
type LoadLegacyReportCase = typeof LoadLegacyReportCaseSchema.Type;

const CaseInputSchema = Schema.Union([
  CompareRunsCaseSchema,
  ObserveSchedulingCaseSchema,
  LoadLegacyReportCaseSchema,
]);

const InputEnvelopeSchema = Schema.Struct({
  cases: Schema.Array(
    Schema.Struct({
      layer: Schema.String,
      input: CaseInputSchema,
    }),
  ),
});

const CompareRunObservationSchema = Schema.Struct({
  last_run_has_journey_concurrency: Schema.Boolean,
  stdout_has_journeys_line: Schema.Boolean,
  diagnostic_lines: Schema.NullOr(Schema.Array(Schema.String)),
});
type CompareRunObservation = typeof CompareRunObservationSchema.Type;

const CompareRunsResultSchema = Schema.Struct({
  runs: Schema.Array(CompareRunObservationSchema),
  last_run_identical: Schema.Boolean,
  stdout_identical: Schema.Boolean,
});

const ObserveSchedulingResultSchema = Schema.Struct({
  peak_concurrent_journeys: Schema.Int,
  journeys_wait_for_checks: Schema.Boolean,
});

const StepOutputSchema = Schema.Struct({
  kind: Schema.String,
  name: Schema.String,
  status: Schema.String,
  note: Schema.String,
});

const LoadLegacyReportResultSchema = Schema.Struct({
  loaded: Schema.Boolean,
  version: Schema.String,
  install: Schema.Boolean,
  steps: Schema.Array(StepOutputSchema),
  status_stdout_has_journeys_line: Schema.Boolean,
});

const ObservationSchema = Schema.Union([
  CompareRunsResultSchema,
  ObserveSchedulingResultSchema,
  LoadLegacyReportResultSchema,
]);
type Observation = typeof ObservationSchema.Type;

const OutputEnvelopeSchema = Schema.Struct({
  status: Schema.Literal("ok"),
  results: Schema.Array(
    Schema.Struct({
      ok: Schema.Literal(true),
      value: ObservationSchema,
    }),
  ),
});

const decodeInput = Schema.decodeEffect(Schema.fromJsonString(InputEnvelopeSchema));
const encodeOutput = Schema.encodeEffect(Schema.fromJsonString(OutputEnvelopeSchema));
const decodeJsonObject = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(PatchManifest, { space: 2 }));
const encodeLegacyReport = Schema.encodeEffect(Schema.fromJsonString(LegacyReportSchema, { space: 2 }));

const noop = (): void => {};

const plist = (version: string): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>CFBundleName</key>",
    "  <string>Fixture</string>",
    "  <key>CFBundleShortVersionString</key>",
    `  <string>${version}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");

const newFileDiff = (file: string, line: string): string =>
  [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${file}`,
    "@@ -0,0 +1 @@",
    `+${line}`,
    "",
  ].join("\n");

const GIT_IDENTITY = [
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.com",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "gc.auto=0",
  "-c",
  "protocol.file.allow=always",
] as const;

const GIT_ENV = {
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
} as const;

const runProc = Effect.fn("runProc")(function* (
  cmd: string,
  args: ReadonlyArray<string>,
  cwd?: string,
  env?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(cmd, [...args], {
          cwd,
          env: env === undefined ? undefined : { ...env },
          extendEnv: true,
          stdin: "ignore",
        }),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (code !== 0) {
        return yield* new RunnerError({
          message: `${cmd} ${args.join(" ")} failed (exit ${code}): ${(stdout + stderr).trim()}`,
        });
      }
      return stdout;
    }),
  );
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  runProc("git", [...GIT_IDENTITY, ...args], cwd, GIT_ENV);

const writeFile = Effect.fn("writeFile")(function* (file: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, content);
});

const makeCaptureConsole = (): { readonly console: Console.Console; readonly text: () => string } => {
  const lines: Array<string> = [];
  const console: Console.Console = {
    assert: noop,
    clear: noop,
    count: noop,
    countReset: noop,
    debug: noop,
    dir: noop,
    dirxml: noop,
    error: noop,
    group: noop,
    groupCollapsed: noop,
    groupEnd: noop,
    info: noop,
    log: (...args: ReadonlyArray<unknown>) => {
      lines.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    },
    table: noop,
    time: noop,
    timeEnd: noop,
    timeLog: noop,
    trace: noop,
    warn: noop,
  };
  return { console, text: () => (lines.length === 0 ? "" : `${lines.join("\n")}\n`) };
};

const substitutedHostLoad = (spec: HostLoadSpec): Layer.Layer<HostLoad> =>
  Layer.effect(HostLoad)(
    Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      return {
        snapshot: Ref.updateAndGet(reads, (n) => n + 1).pipe(
          Effect.map((count): HostLoadSnapshot => (count === 1 ? spec.verify : spec.journeys)),
        ),
      };
    }),
  );

interface SharedFixtures {
  readonly upstream: string;
  readonly baseCommit: Commit;
  readonly publishedPassed: string;
  readonly publishedJourneyFailed: string;
}

interface FixturePatchDef {
  readonly id: string;
  readonly file: string;
  readonly line: string;
  readonly journeyName: string;
  readonly journeyRun: string;
}

const writePatch = Effect.fn("writePatch")(function* (
  destDir: string,
  baseCommit: Commit,
  spec: FixturePatchDef,
) {
  const path = yield* Path.Path;
  const id = yield* Schema.decodeEffect(PatchId)(spec.id);
  const manifest: PatchManifest = {
    id,
    title: `Patch ${spec.id}`,
    summary: `Summary for ${spec.id}`,
    version: 1,
    base: { version: "1.0.0", commit: baseCommit },
    checks: [],
    journeys: [{ name: spec.journeyName, proves: `${spec.id} works`, run: spec.journeyRun }],
  };
  const manifestJson = yield* encodeManifest(manifest);
  yield* writeFile(path.join(destDir, spec.id, "patch.json"), `${manifestJson}\n`);
  yield* writeFile(path.join(destDir, spec.id, "changes.patch"), newFileDiff(spec.file, spec.line));
});

/** Creates read-only upstream and published bare repos once for the whole batch. */
const createSharedFixtures = Effect.fn("createSharedFixtures")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "run-output-shared-" }));
  const upstream = path.join(root, "upstream");

  yield* fs.makeDirectory(upstream, { recursive: true });
  yield* git(upstream, "init", "-b", "main");
  yield* writeFile(path.join(upstream, "Contents/Info.plist"), plist("1.0.0"));
  yield* writeFile(path.join(upstream, "Contents/Resources/app.txt"), "title: Hello\ncolor: blue\n");
  yield* git(upstream, "add", ".");
  yield* git(upstream, "commit", "-m", "v1.0.0");
  yield* git(upstream, "tag", "v1.0.0");
  const baseCommitRaw = (yield* git(upstream, "rev-parse", "v1.0.0^{commit}")).trim();
  const baseCommit = yield* Schema.decodeEffect(Commit)(baseCommitRaw);

  const makePublished = Effect.fn("makePublished")(function* (name: string, journeyRun: string) {
    const staging = path.join(root, `staging-${name}`);
    const bare = path.join(root, `${name}.git`);
    yield* fs.makeDirectory(staging, { recursive: true });
    yield* git(staging, "init", "-b", "main");
    yield* writePatch(path.join(staging, "patches"), baseCommit, {
      id: "alpha",
      file: "Contents/Resources/alpha.txt",
      line: "alpha",
      journeyName: "alpha-journey",
      journeyRun,
    });
    yield* git(staging, "add", ".");
    yield* git(staging, "commit", "-m", "publish patches");
    yield* git(root, "clone", "--bare", "--quiet", staging, bare);
    yield* fs.remove(staging, { recursive: true, force: true });
    return bare;
  });

  const publishedPassed = yield* makePublished("published-passed", "true");
  const publishedJourneyFailed = yield* makePublished("published-journey-failed", "echo journey-failed; exit 1");

  const shared: SharedFixtures = {
    upstream,
    baseCommit,
    publishedPassed,
    publishedJourneyFailed,
  };
  return shared;
});

const readDiagnosticLines = Effect.fn("readDiagnosticLines")(function* (logsDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = yield* fs.exists(logsDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [];
  const entries = yield* fs.readDirectory(logsDir, { recursive: true }).pipe(Effect.orElseSucceed(() => []));
  const found = new Set<string>();
  for (const entry of entries) {
    const file = path.join(logsDir, entry);
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") continue;
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith("journeys: ")) {
        found.add(line);
      }
    }
  }
  return [...found].toSorted();
});

const runCliCaptured = Effect.fn("runCliCaptured")(function* (
  argv: ReadonlyArray<string>,
  hostLoadSpec?: HostLoadSpec,
) {
  const capture = makeCaptureConsole();
  const makeServices = (userdata: string, settings: Settings): Layer.Layer<Services> =>
    hostLoadSpec === undefined
      ? servicesFor(userdata, settings)
      : Layer.merge(servicesFor(userdata, settings), substitutedHostLoad(hostLoadSpec));
  const code = yield* command(argv, makeServices).pipe(
    Effect.provideService(Console.Console, capture.console),
  );
  return { code, stdout: capture.text() };
});

const evaluateCompareRuns = Effect.fn("evaluateCompareRuns")(function* (
  shared: SharedFixtures,
  input: CompareRunsCase,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const container = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "run-output-cmp-" }));
      const worldRoot = path.join(container, "world");
      const userdata = path.join(worldRoot, "userdata");
      const work = path.join(worldRoot, "work");
      const installed = path.join(worldRoot, "Installed.app");
      const patchesDir = path.join(worldRoot, "patches");
      const logsDir = path.join(work, "logs");
      const lastRunPath = path.join(userdata, "last-run.json");

      const buildCommand = "rm -rf out/App.app && mkdir -p out/App.app && cp -R Contents out/App.app/Contents";
      const checkCommand = input.outcome === "check_failed" ? "echo check-failed; exit 1" : "true";
      const journeyCommand = input.outcome === "journey_failed" ? "echo journey-failed; exit 1" : "true";
      const publishedUrl =
        input.outcome === "journey_failed" ? shared.publishedJourneyFailed : shared.publishedPassed;

      const settings: Settings = {
        patches: patchesDir,
        work,
        resolver: "exit 1",
        repos:
          input.command === "update"
            ? [{ url: publishedUrl, branch: "main", enabled: true }]
            : [],
        target: {
          name: "Fixture",
          repository: shared.upstream,
          tag: "v{version}",
          installed,
          built: "out/App.app",
          setup: [],
          checks: [{ name: "check-app", run: checkCommand }],
          build: [{ name: "build-app", run: buildCommand }],
          env: {},
        },
      };

      const runObservations: Array<CompareRunObservation> = [];
      const lastRunContents: Array<string> = [];
      const stdoutContents: Array<string> = [];

      for (const runSpec of input.runs) {
        yield* fs.remove(worldRoot, { recursive: true, force: true });
        yield* writeFile(path.join(installed, "Contents/Info.plist"), plist("1.0.0"));
        yield* writeFile(path.join(installed, "Contents/Resources/app.txt"), "title: Hello\ncolor: blue\n");
        yield* writePatch(patchesDir, shared.baseCommit, {
          id: "alpha",
          file: "Contents/Resources/alpha.txt",
          line: "alpha",
          journeyName: "alpha-journey",
          journeyRun: journeyCommand,
        });
        yield* saveSettings(userdata, settings);

        const { stdout } = yield* runCliCaptured([input.command, "--userdata", userdata], runSpec);
        const lastRunText = yield* fs.readFileString(lastRunPath);
        const parsedLastRun = yield* decodeJsonObject(lastRunText);
        const hasJourneyConcurrency = Object.prototype.hasOwnProperty.call(parsedLastRun, "journeyConcurrency");
        const stdoutHasJourneysLine = stdout.split(/\r?\n/).some((line) => line.startsWith("journeys: "));
        const diagnosticLines =
          input.outcome === "check_failed" ? null : yield* readDiagnosticLines(logsDir);

        lastRunContents.push(lastRunText);
        stdoutContents.push(stdout);
        runObservations.push({
          last_run_has_journey_concurrency: hasJourneyConcurrency,
          stdout_has_journeys_line: stdoutHasJourneysLine,
          diagnostic_lines: diagnosticLines,
        });
      }

      const firstLastRun = lastRunContents[0] ?? "";
      const firstStdout = stdoutContents[0] ?? "";
      const result: Observation = {
        runs: runObservations,
        last_run_identical: lastRunContents.every((content) => content === firstLastRun),
        stdout_identical: stdoutContents.every((content) => content === firstStdout),
      };
      return result;
    }),
  );
});

const checkScript = [
  "set -eu",
  'while [ ! -f "$COORD_DIR/check-release" ]; do',
  "  sleep 0.02",
  "done",
].join("\n");

const journeyScript = (journeyName: string): string =>
  [
    "set -eu",
    'if [ ! -f "$COORD_DIR/check-done" ]; then',
    '  : > "$COORD_DIR/journey-before-check"',
    "fi",
    ': > "$COORD_DIR/journey-started"',
    'if [ -f "$COORD_DIR/released" ]; then',
    "  exit 0",
    "fi",
    `: > "$COORD_DIR/active/${journeyName}"`,
    'while [ ! -f "$COORD_DIR/released" ]; do',
    "  sleep 0.02",
    "done",
    `rm -f "$COORD_DIR/active/${journeyName}"`,
  ].join("\n");

const evaluateObserveScheduling = Effect.fn("evaluateObserveScheduling")(function* (
  shared: SharedFixtures,
  input: ObserveSchedulingCase,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worldRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "run-output-sched-" }));
      const userdata = path.join(worldRoot, "userdata");
      const work = path.join(worldRoot, "work");
      const installed = path.join(worldRoot, "Installed.app");
      const patchesDir = path.join(worldRoot, "patches");
      const coordDir = path.join(worldRoot, "coord");
      const activeDir = path.join(coordDir, "active");

      yield* fs.makeDirectory(activeDir, { recursive: true });
      yield* writeFile(path.join(installed, "Contents/Info.plist"), plist("1.0.0"));
      yield* writeFile(path.join(installed, "Contents/Resources/app.txt"), "title: Hello\ncolor: blue\n");

      for (let idx = 0; idx < input.journey_count; idx += 1) {
        const num = String(idx + 1).padStart(2, "0");
        const id = `patch-${num}`;
        const journeyName = `journey-${num}`;
        yield* writePatch(patchesDir, shared.baseCommit, {
          id,
          file: `Contents/Resources/${id}.txt`,
          line: id,
          journeyName,
          journeyRun: journeyScript(journeyName),
        });
      }

      const buildCommand = [
        "rm -rf out/App.app && mkdir -p out/App.app && cp -R Contents out/App.app/Contents",
        ': > "$COORD_DIR/build-done"',
      ].join("\n");

      const settings: Settings = {
        patches: patchesDir,
        work,
        resolver: "exit 1",
        repos: [],
        target: {
          name: "Fixture",
          repository: shared.upstream,
          tag: "v{version}",
          installed,
          built: "out/App.app",
          setup: [{ name: "setup-step", run: "true" }],
          checks: [{ name: "target-check", run: checkScript }],
          build: [{ name: "build-app", run: buildCommand }],
          env: { COORD_DIR: coordDir },
        },
      };
      yield* saveSettings(userdata, settings);

      const peakRef = yield* Ref.make(0);
      const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
      const buildDoneFile = path.join(coordDir, "build-done");
      const journeyStartedFile = path.join(coordDir, "journey-started");
      const checkSawJourneyFile = path.join(coordDir, "check-saw-journey");
      const checkDoneFile = path.join(coordDir, "check-done");
      const checkReleaseFile = path.join(coordDir, "check-release");
      const releasedFile = path.join(coordDir, "released");

      // In-process coordinator watches coordDir with zero child-process polling overhead.
      const coordinator = yield* Effect.gen(function* () {
        // Phase A: hold target-check until either a journey starts alongside it or 450ms pass after build-done.
        while (!(yield* exists(buildDoneFile)) && !(yield* exists(journeyStartedFile))) {
          yield* Effect.sleep("20 millis");
        }
        let checkTicks = 0;
        while (!(yield* exists(journeyStartedFile)) && checkTicks < 22) {
          checkTicks += 1;
          yield* Effect.sleep("20 millis");
        }
        if (yield* exists(journeyStartedFile)) {
          yield* fs.writeFileString(checkSawJourneyFile, "");
        } else {
          yield* fs.writeFileString(checkDoneFile, "");
        }
        yield* fs.writeFileString(checkReleaseFile, "");

        // Phase B: hold started journeys open until all start or active count is stable for 500ms.
        let lastCount = 0;
        let stableTicks = 0;
        while (true) {
          const active = yield* fs.readDirectory(activeDir).pipe(Effect.orElseSucceed(() => []));
          const count = active.length;
          if (count > 0) {
            yield* Ref.update(peakRef, (best) => Math.max(best, count));
            if (count >= input.journey_count) break;
            if (count === lastCount) {
              stableTicks += 1;
              if (stableTicks >= 25) break;
            } else {
              lastCount = count;
              stableTicks = 0;
            }
          }
          yield* Effect.sleep("20 millis");
        }
        yield* fs.writeFileString(releasedFile, "");
      }).pipe(Effect.forkScoped);

      const { code } = yield* runCliCaptured(["apply", "--userdata", userdata], input.host_load);
      yield* Fiber.interrupt(coordinator);
      if (code !== 0) {
        return yield* new RunnerError({ message: `observe_scheduling apply exited with code ${code}` });
      }

      const startedBeforeCheck = yield* exists(path.join(coordDir, "journey-before-check"));
      const checkSawJourney = yield* exists(checkSawJourneyFile);
      const peak = yield* Ref.get(peakRef);

      const result: Observation = {
        peak_concurrent_journeys: peak,
        journeys_wait_for_checks: !startedBeforeCheck && !checkSawJourney,
      };
      return result;
    }),
  );
});

const evaluateLoadLegacyReport = Effect.fn("evaluateLoadLegacyReport")(function* (
  shared: SharedFixtures,
  input: LoadLegacyReportCase,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worldRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "run-output-legacy-" }));
      const userdata = path.join(worldRoot, "userdata");
      const work = path.join(worldRoot, "work");
      const installed = path.join(worldRoot, "Installed.app");
      const patchesDir = path.join(worldRoot, "patches");

      yield* fs.makeDirectory(patchesDir, { recursive: true });
      yield* writeFile(path.join(installed, "Contents/Info.plist"), plist("1.0.0"));
      const settings: Settings = {
        patches: patchesDir,
        work,
        resolver: "exit 1",
        repos: [],
        target: {
          name: "Fixture",
          repository: shared.upstream,
          tag: "v{version}",
          installed,
          built: "out/App.app",
          setup: [],
          checks: [{ name: "check-app", run: "true" }],
          build: [{ name: "build-app", run: "true" }],
          env: {},
        },
      };
      yield* saveSettings(userdata, settings);

      const reportPath = path.join(userdata, "last-run.json");
      const legacyText = yield* encodeLegacyReport(input.legacy_report);
      yield* fs.writeFileString(reportPath, `${legacyText}\n`);

      const loadedOption = yield* loadReport(userdata).pipe(Effect.option);
      const { stdout } = yield* runCliCaptured(["status", "--userdata", userdata]);
      const statusHasJourneysLine = stdout.split(/\r?\n/).some((line) => line.startsWith("journeys: "));

      if (Option.isNone(loadedOption) || Option.isNone(loadedOption.value)) {
        const failed: Observation = {
          loaded: false,
          version: "",
          install: false,
          steps: [],
          status_stdout_has_journeys_line: statusHasJourneysLine,
        };
        return failed;
      }

      const report = loadedOption.value.value;
      const result: Observation = {
        loaded: true,
        version: report.version,
        install: report.install,
        steps: report.steps.map((step) => ({
          kind: step.kind,
          name: step.name,
          status: step.status,
          note: step.note,
        })),
        status_stdout_has_journeys_line: statusHasJourneysLine,
      };
      return result;
    }),
  );
});

const program = Effect.scoped(
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    const rawInput = yield* Stream.mkString(Stream.decodeText(stdio.stdin));
    const payload = yield* decodeInput(rawInput);
    const shared = yield* createSharedFixtures();

    const outputs: Array<Observation | undefined> = Array.from({ length: payload.cases.length }, () => undefined);
    const indexed = payload.cases.map((entry, index) => ({ index, input: entry.input }));

    const legacyCases: Array<{ readonly index: number; readonly input: LoadLegacyReportCase }> = [];
    const compareCases: Array<{ readonly index: number; readonly input: CompareRunsCase }> = [];
    const schedulingCases: Array<{ readonly index: number; readonly input: ObserveSchedulingCase }> = [];

    for (const item of indexed) {
      switch (item.input.operation) {
        case "load_legacy_report":
          legacyCases.push({ index: item.index, input: item.input });
          break;
        case "compare_runs":
          compareCases.push({ index: item.index, input: item.input });
          break;
        case "observe_scheduling":
          schedulingCases.push({ index: item.index, input: item.input });
          break;
      }
    }

    yield* Effect.forEach(
      legacyCases,
      ({ index, input }) =>
        evaluateLoadLegacyReport(shared, input).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              outputs[index] = value;
            }),
          ),
        ),
      { concurrency: 8, discard: true },
    );

    yield* Effect.forEach(
      compareCases,
      ({ index, input }) =>
        evaluateCompareRuns(shared, input).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              outputs[index] = value;
            }),
          ),
        ),
      { concurrency: 8, discard: true },
    );

    yield* Effect.forEach(
      schedulingCases,
      ({ index, input }) =>
        evaluateObserveScheduling(shared, input).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              outputs[index] = value;
            }),
          ),
        ),
      { concurrency: 3, discard: true },
    );

    const results: Array<{ readonly ok: true; readonly value: Observation }> = [];
    for (const value of outputs) {
      if (value === undefined) {
        return yield* new RunnerError({ message: "missing evaluation output" });
      }
      results.push({ ok: true, value });
    }
    const encoded = yield* encodeOutput({ status: "ok", results });
    process.stdout.write(`${encoded}\n`);
  }),
).pipe(Effect.provide(NodeServices.layer));

Effect.runPromise(program).then(
  () => {
    process.exitCode = 0;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
