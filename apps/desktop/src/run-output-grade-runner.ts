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
type CaseInput = typeof CaseInputSchema.Type;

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

interface FixturePatchDef {
  readonly id: string;
  readonly file: string;
  readonly content: string;
  readonly journeyName: string;
  readonly journeyRun: string;
}

const buildFixtureWorld = Effect.fn("buildFixtureWorld")(function* (input: {
  readonly root: string;
  readonly setup: ReadonlyArray<{ readonly name: string; readonly run: string }>;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly run: string }>;
  readonly build: ReadonlyArray<{ readonly name: string; readonly run: string }>;
  readonly patches: ReadonlyArray<FixturePatchDef>;
  readonly env?: Readonly<Record<string, string>>;
  readonly withPublishedRepo?: boolean;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  const userdata = path.join(input.root, "userdata");
  const work = path.join(input.root, "work");
  const upstream = path.join(input.root, "upstream");
  const installed = path.join(input.root, "Installed.app");
  const patchesDir = path.join(input.root, "patches");
  const published = path.join(input.root, "published.git");

  // 1. Upstream repo at v1.0.0
  yield* fs.makeDirectory(upstream, { recursive: true });
  yield* git(upstream, "init", "-b", "main");
  yield* writeFile(path.join(upstream, "Contents/Info.plist"), plist("1.0.0"));
  yield* writeFile(path.join(upstream, "Contents/Resources/app.txt"), "title: Hello\ncolor: blue\n");
  yield* git(upstream, "add", ".");
  yield* git(upstream, "commit", "-m", "v1.0.0");
  yield* git(upstream, "tag", "v1.0.0");
  const baseCommitRaw = (yield* git(upstream, "rev-parse", "v1.0.0^{commit}")).trim();
  const baseCommit = yield* Schema.decodeEffect(Commit)(baseCommitRaw);

  // 2. Installed.app
  yield* writeFile(path.join(installed, "Contents/Info.plist"), plist("1.0.0"));
  yield* writeFile(path.join(installed, "Contents/Resources/app.txt"), "title: Hello\ncolor: blue\n");

  // 3. Patches (each made against v1.0.0)
  const makePatchIn = Effect.fn("makePatchIn")(function* (destDir: string, spec: FixturePatchDef) {
    const id = yield* Schema.decodeEffect(PatchId)(spec.id);
    const scratch = path.join(input.root, `scratch-${spec.id}`);
    yield* git(input.root, "clone", "--quiet", upstream, scratch);
    yield* writeFile(path.join(scratch, spec.file), spec.content);
    yield* git(scratch, "add", ".");
    yield* git(scratch, "commit", "-m", spec.id);
    const diff = yield* git(scratch, "diff", "--binary", "--full-index", "HEAD~1", "HEAD");
    yield* fs.remove(scratch, { recursive: true, force: true });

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
    yield* writeFile(path.join(destDir, spec.id, "changes.patch"), diff);
  });

  yield* fs.makeDirectory(patchesDir, { recursive: true });
  for (const spec of input.patches) {
    yield* makePatchIn(patchesDir, spec);
  }

  // 4. Optional published bare repo for `update`
  if (input.withPublishedRepo === true) {
    const staging = path.join(input.root, "published-staging");
    yield* fs.makeDirectory(staging, { recursive: true });
    yield* git(staging, "init", "-b", "main");
    yield* runProc("cp", ["-R", patchesDir, path.join(staging, "patches")]);
    yield* git(staging, "add", ".");
    yield* git(staging, "commit", "-m", "publish patches");
    yield* git(input.root, "clone", "--bare", "--quiet", staging, published);
    yield* fs.remove(staging, { recursive: true, force: true });
  }

  // 5. Settings
  const settings: Settings = {
    patches: patchesDir,
    work,
    resolver: "exit 1",
    repos:
      input.withPublishedRepo === true
        ? [{ url: published, branch: "main", enabled: true }]
        : [],
    target: {
      name: "Fixture",
      repository: upstream,
      tag: "v{version}",
      installed,
      built: "out/App.app",
      setup: [...input.setup],
      checks: [...input.checks],
      build: [...input.build],
      env: input.env ?? {},
    },
  };
  yield* saveSettings(userdata, settings);

  return { userdata, work, installed, settings };
});

const readDiagnosticLines = Effect.fn("readDiagnosticLines")(function* (logsDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = yield* fs.exists(logsDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [];
  const entries = yield* fs.readDirectoryEntries(logsDir).pipe(Effect.orElseSucceed(() => []));
  const found = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "File") continue;
    const text = yield* fs.readFileString(path.join(logsDir, entry.name)).pipe(Effect.orElseSucceed(() => ""));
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

const evaluateCompareRuns = Effect.fn("evaluateCompareRuns")(function* (input: CompareRunsCase) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const container = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "run-output-cmp-" }));
      const worldRoot = path.join(container, "world");
      const templateRoot = path.join(container, "template");
      yield* fs.makeDirectory(worldRoot, { recursive: true });

      const buildCommand = "rm -rf out/App.app && mkdir -p out/App.app && cp -R Contents out/App.app/Contents";
      const checkCommand = input.outcome === "check_failed" ? "echo check-failed; exit 1" : "true";
      const journeyCommand = input.outcome === "journey_failed" ? "echo journey-failed; exit 1" : "true";

      yield* buildFixtureWorld({
        root: worldRoot,
        setup: [],
        checks: [{ name: "check-app", run: checkCommand }],
        build: [{ name: "build-app", run: buildCommand }],
        patches: [
          {
            id: "alpha",
            file: "Contents/Resources/alpha.txt",
            content: "alpha\n",
            journeyName: "alpha-journey",
            journeyRun: journeyCommand,
          },
        ],
        withPublishedRepo: input.command === "update",
      });

      // Snapshot the clean world so every run starts from identical files at the exact same paths.
      yield* runProc("cp", ["-R", worldRoot, templateRoot]);

      const userdata = path.join(worldRoot, "userdata");
      const logsDir = path.join(worldRoot, "work", "logs");
      const lastRunPath = path.join(userdata, "last-run.json");

      const runObservations: Array<CompareRunObservation> = [];
      const lastRunContents: Array<string> = [];
      const stdoutContents: Array<string> = [];

      for (const runSpec of input.runs) {
        yield* fs.remove(worldRoot, { recursive: true, force: true });
        yield* runProc("cp", ["-R", templateRoot, worldRoot]);

        const argv = [input.command, "--userdata", userdata];
        const { stdout } = yield* runCliCaptured(argv, runSpec);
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
  'mkdir -p "$COORD_DIR"',
  // Wait for build to finish or a journey to start (up to ~15s safety bound).
  "waited=0",
  'while [ ! -f "$COORD_DIR/build-done" ] && [ ! -f "$COORD_DIR/journey-started" ] && [ "$waited" -lt 300 ]; do',
  "  waited=$((waited + 1))",
  "  sleep 0.05",
  "done",
  // Hold the check open for up to 1.0s after build completes to observe if any journey starts alongside checks.
  "hold=0",
  'while [ ! -f "$COORD_DIR/journey-started" ] && [ "$hold" -lt 20 ]; do',
  "  hold=$((hold + 1))",
  "  sleep 0.05",
  "done",
  'if [ -f "$COORD_DIR/journey-started" ]; then',
  '  : > "$COORD_DIR/check-saw-journey"',
  "else",
  '  : > "$COORD_DIR/check-done"',
  "fi",
].join("\n");

const journeyScript = (journeyName: string, journeyCount: number): string =>
  [
    "set -eu",
    'mkdir -p "$COORD_DIR/active"',
    'if [ ! -f "$COORD_DIR/check-done" ]; then',
    '  : > "$COORD_DIR/journey-before-check"',
    "fi",
    ': > "$COORD_DIR/journey-started"',
    'if [ -f "$COORD_DIR/release" ]; then',
    "  exit 0",
    "fi",
    `: > "$COORD_DIR/active/${journeyName}"`,
    "last_count=0",
    "stable=0",
    'while [ ! -f "$COORD_DIR/release" ]; do',
    '  count=$(ls -1 "$COORD_DIR/active" | wc -l | tr -d " ")',
    `  if [ "$count" -ge ${journeyCount} ]; then`,
    `    echo "$count" > "$COORD_DIR/peak-${journeyName}"`,
    '    : > "$COORD_DIR/release"',
    "    break",
    "  fi",
    '  if [ "$count" -eq "$last_count" ]; then',
    "    stable=$((stable + 1))",
    "  else",
    "    last_count=$count",
    "    stable=0",
    "  fi",
    '  if [ "$stable" -ge 20 ]; then',
    `    echo "$count" > "$COORD_DIR/peak-${journeyName}"`,
    '    : > "$COORD_DIR/release"',
    "    break",
    "  fi",
    "  sleep 0.05",
    "done",
    `rm -f "$COORD_DIR/active/${journeyName}"`,
  ].join("\n");

const evaluateObserveScheduling = Effect.fn("evaluateObserveScheduling")(function* (input: ObserveSchedulingCase) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worldRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "run-output-sched-" }));
      const coordDir = path.join(worldRoot, "coord");
      yield* fs.makeDirectory(path.join(coordDir, "active"), { recursive: true });

      const patches: Array<FixturePatchDef> = Array.from({ length: input.journey_count }, (_, idx) => {
        const num = String(idx + 1).padStart(2, "0");
        const id = `patch-${num}`;
        const journeyName = `journey-${num}`;
        return {
          id,
          file: `Contents/Resources/${id}.txt`,
          content: `${id}\n`,
          journeyName,
          journeyRun: journeyScript(journeyName, input.journey_count),
        };
      });

      const buildCommand = [
        "rm -rf out/App.app && mkdir -p out/App.app && cp -R Contents out/App.app/Contents",
        ': > "$COORD_DIR/build-done"',
      ].join("\n");

      const { userdata } = yield* buildFixtureWorld({
        root: worldRoot,
        setup: [{ name: "setup-step", run: "true" }],
        checks: [{ name: "target-check", run: checkScript }],
        build: [{ name: "build-app", run: buildCommand }],
        patches,
        env: { COORD_DIR: coordDir },
      });

      const { code } = yield* runCliCaptured(["apply", "--userdata", userdata], input.host_load);
      if (code !== 0) {
        return yield* new RunnerError({ message: `observe_scheduling apply exited with code ${code}` });
      }

      const entries = yield* fs.readDirectoryEntries(coordDir);
      let peak = 0;
      for (const entry of entries) {
        if (entry.type === "File" && entry.name.startsWith("peak-")) {
          const raw = (yield* fs.readFileString(path.join(coordDir, entry.name))).trim();
          const parsed = Number.parseInt(raw, 10);
          if (Number.isInteger(parsed) && parsed > peak) peak = parsed;
        }
      }
      const startedBeforeCheck = yield* fs
        .exists(path.join(coordDir, "journey-before-check"))
        .pipe(Effect.orElseSucceed(() => false));
      const checkSawJourney = yield* fs
        .exists(path.join(coordDir, "check-saw-journey"))
        .pipe(Effect.orElseSucceed(() => false));

      const result: Observation = {
        peak_concurrent_journeys: peak,
        journeys_wait_for_checks: !startedBeforeCheck && !checkSawJourney,
      };
      return result;
    }),
  );
});

const evaluateLoadLegacyReport = Effect.fn("evaluateLoadLegacyReport")(function* (input: LoadLegacyReportCase) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const worldRoot = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "run-output-legacy-" }));
      const { userdata } = yield* buildFixtureWorld({
        root: worldRoot,
        setup: [],
        checks: [{ name: "check-app", run: "true" }],
        build: [{ name: "build-app", run: "true" }],
        patches: [],
      });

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

const evaluateCase = Effect.fn("evaluateCase")(function* (input: CaseInput) {
  switch (input.operation) {
    case "compare_runs": {
      const value: Observation = yield* evaluateCompareRuns(input);
      return value;
    }
    case "observe_scheduling": {
      const value: Observation = yield* evaluateObserveScheduling(input);
      return value;
    }
    case "load_legacy_report": {
      const value: Observation = yield* evaluateLoadLegacyReport(input);
      return value;
    }
  }
});

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const rawInput = yield* Stream.mkString(Stream.decodeText(stdio.stdin));
  const payload = yield* decodeInput(rawInput);
  // Run sequentially so observe_scheduling cases never starve each other's process spawns.
  const values = yield* Effect.forEach(payload.cases, (entry) => evaluateCase(entry.input), { concurrency: 1 });
  const results = values.map((value) => ({ ok: true as const, value }));
  const encoded = yield* encodeOutput({ status: "ok", results });
  process.stdout.write(`${encoded}\n`);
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
