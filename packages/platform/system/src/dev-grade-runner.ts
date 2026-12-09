import * as NodeOs from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

class DevGradeError extends Schema.TaggedError<DevGradeError>()("DevGradeError", {
  message: Schema.String,
}) {}

const PatchSpecSchema = Schema.Struct({
  id: Schema.String,
  files: Schema.Record(Schema.String, Schema.String),
});

const StackSpecSchema = Schema.Struct({
  id: Schema.String,
  enabled: Schema.Boolean,
});

const ExistingWorkspaceSchema = Schema.Struct({
  pending: Schema.Literals(["captured", "uncaptured"]),
  edits: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const RunnerSpecSchema = Schema.Union([
  Schema.Struct({
    behavior: Schema.Literal("exit"),
    exit_code: Schema.Int,
  }),
  Schema.Struct({
    behavior: Schema.Literal("wait"),
    descendants: Schema.Int,
    detached_descendants: Schema.Int,
    on_sigint_exit: Schema.NullOr(Schema.Int),
  }),
]);

const CaseInputSchema = Schema.Struct({
  scenario: Schema.String,
  id: Schema.NullOr(Schema.String),
  work: Schema.String,
  real_home: Schema.String,
  installed_version: Schema.String,
  patches: Schema.Array(PatchSpecSchema),
  stack: Schema.Array(StackSpecSchema),
  existing_workspace: Schema.NullOr(ExistingWorkspaceSchema),
  setup_failure: Schema.NullOr(Schema.Literals(["missing_id", "invalid_id", "missing_settings", "conflict"])),
  runner: RunnerSpecSchema,
  signal: Schema.NullOr(Schema.Literal("SIGINT")),
});
type CaseInput = typeof CaseInputSchema.Type;

const InputEnvelopeSchema = Schema.Struct({
  cases: Schema.Array(
    Schema.Struct({
      layer: Schema.String,
      input: CaseInputSchema,
    }),
  ),
});

const ObservationSchema = Schema.Struct({
  exit_code: Schema.Int,
  runner_started: Schema.Boolean,
  workspace: Schema.NullOr(
    Schema.Struct({
      same_folder_as_workspace_command: Schema.Boolean,
      installed_version: Schema.String,
      applied_patch_ids: Schema.Array(Schema.String),
      selected_patch_diff_pending: Schema.Boolean,
      uncaptured_edits_preserved: Schema.NullOr(Schema.Boolean),
    }),
  ),
  launch: Schema.NullOr(
    Schema.Struct({
      desktop_dev_mode: Schema.Boolean,
      cwd_is_workspace: Schema.Boolean,
      home_dir_flag_given: Schema.Boolean,
      home_dir_inside_work: Schema.Boolean,
      home_dir_is_real_t3: Schema.Boolean,
    }),
  ),
  printed: Schema.Struct({
    workspace_folder: Schema.Boolean,
    isolated_home_folder: Schema.Boolean,
    while_running: Schema.NullOr(Schema.Boolean),
  }),
  lifetime: Schema.Struct({
    foreground_until_runner_exit: Schema.NullOr(Schema.Boolean),
    started_processes_remaining: Schema.Int,
  }),
  effects: Schema.Struct({
    real_t3_changed: Schema.Boolean,
    installed_app_changed: Schema.Boolean,
    shipping_pipeline_invoked: Schema.Boolean,
  }),
});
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

const RecorderPayloadSchema = Schema.Struct({
  reached_via: Schema.Literals(["node_dev_runner", "vp_run"]),
  argv: Schema.Array(Schema.String),
  cwd: Schema.String,
  edits_at_start: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});

const PidsPayloadSchema = Schema.Struct({
  pids: Schema.Array(Schema.Int),
});

const decodeInput = Schema.decodeUnknownEffect(Schema.fromJsonString(InputEnvelopeSchema));
const encodeOutput = Schema.encodeEffect(Schema.fromJsonString(OutputEnvelopeSchema));
const decodeRecorder = Schema.decodeUnknownEffect(Schema.fromJsonString(RecorderPayloadSchema));
const decodePids = Schema.decodeUnknownEffect(Schema.fromJsonString(PidsPayloadSchema));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const GIT_IDENTITY = [
  "-c",
  "user.name=GradeFixture",
  "-c",
  "user.email=grade@fixture.local",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "gc.auto=0",
  "-c",
  "core.fsync=none",
] as const;

const RECORDER_SCRIPT = [
  'import * as NodeChild from "node:child_process";',
  'import * as NodeFs from "node:fs";',
  'import * as NodePath from "node:path";',
  'const recordFile = process.env.GRADE_RECORD_FILE ?? "";',
  'const pidsFile = process.env.GRADE_PIDS_FILE ?? "";',
  'const readyFile = process.env.GRADE_READY_FILE ?? "";',
  'const reachedVia = process.env.GRADE_REACHED_VIA === "vp_run" ? "vp_run" : "node_dev_runner";',
  'const editPaths = JSON.parse(process.env.GRADE_EDIT_PATHS ?? "[]");',
  'const editsAtStart = {};',
  'for (const rel of editPaths) {',
  '  const full = NodePath.join(process.cwd(), rel);',
  '  editsAtStart[rel] = NodeFs.existsSync(full) ? NodeFs.readFileSync(full, "utf8") : null;',
  '}',
  'const record = {',
  '  reached_via: reachedVia,',
  '  argv: process.argv.slice(2),',
  '  cwd: NodeFs.realpathSync(process.cwd()),',
  '  edits_at_start: editsAtStart,',
  '};',
  'if (recordFile !== "") {',
  '  const tmp = recordFile + ".tmp";',
  '  NodeFs.writeFileSync(tmp, JSON.stringify(record));',
  '  NodeFs.renameSync(tmp, recordFile);',
  '}',
  'const mode = process.env.GRADE_RUNNER_MODE ?? "exit";',
  'if (mode === "exit") {',
  '  process.exit(Number.parseInt(process.env.GRADE_RUNNER_EXIT ?? "0", 10));',
  '}',
  'const onSigintRaw = process.env.GRADE_ON_SIGINT_EXIT ?? "";',
  'if (onSigintRaw !== "") {',
  '  const code = Number.parseInt(onSigintRaw, 10);',
  '  process.on("SIGINT", () => { process.exit(code); });',
  '}',
  'const descendants = Number.parseInt(process.env.GRADE_DESCENDANTS ?? "0", 10);',
  'const detachedDescendants = Number.parseInt(process.env.GRADE_DETACHED_DESCENDANTS ?? "0", 10);',
  'const pids = [process.pid];',
  'for (let i = 0; i < descendants; i += 1) {',
  '  const child = NodeChild.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
  '  if (child.pid) pids.push(child.pid);',
  '}',
  'for (let i = 0; i < detachedDescendants; i += 1) {',
  '  const child = NodeChild.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });',
  '  if (child.pid) pids.push(child.pid);',
  '  child.unref();',
  '}',
  'if (pidsFile !== "") {',
  '  const tmp = pidsFile + ".tmp";',
  '  NodeFs.writeFileSync(tmp, JSON.stringify({ pids }));',
  '  NodeFs.renameSync(tmp, pidsFile);',
  '}',
  'if (readyFile !== "") {',
  '  const tmp = readyFile + ".tmp";',
  '  NodeFs.writeFileSync(tmp, "ready\\n");',
  '  NodeFs.renameSync(tmp, readyFile);',
  '}',
  'setInterval(() => {}, 1000);',
].join("\n");

const FAKE_VP_SCRIPT = [
  "#!/bin/sh",
  'if [ "$1" = "run" ] && [ "$2" = "dev:desktop" ]; then',
  "  shift 2",
  '  if [ "$1" = "--" ]; then shift; fi',
  '  export GRADE_REACHED_VIA="vp_run"',
  '  exec node scripts/dev-runner.ts dev:desktop "$@"',
  "fi",
  'echo "unexpected vp args: $*" >&2',
  "exit 2",
].join("\n");

const plistText = (version: string): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>CFBundleName</key>",
    "  <string>T3 Code</string>",
    "  <key>CFBundleShortVersionString</key>",
    `  <string>${version}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");

const signalCodeByName = (name: string): number => {
  switch (name) {
    case "SIGHUP":
      return 1;
    case "SIGINT":
      return 2;
    case "SIGQUIT":
      return 3;
    case "SIGKILL":
      return 9;
    case "SIGTERM":
      return 15;
    default:
      return 1;
  }
};

const exitCodeFromError = (error: unknown): number => {
  const causeText =
    error instanceof Error && "cause" in error && error.cause instanceof Error
      ? error.cause.message
      : String(error);
  const match = /receipt of signal: '([^']+)'/.exec(causeText);
  return match?.[1] === undefined ? 1 : 128 + signalCodeByName(match[1]);
};

const sendSigintToGroup = (pid: number): void => {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGINT");
  } catch {
    // Process group already exited.
  }
};

const isAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const forceKillPid = (pid: number): void => {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
};

const runCmd = Effect.fn("runCmd")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  extraEnv?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          cwd,
          ...(extraEnv === undefined ? {} : { env: extraEnv, extendEnv: true }),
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
      return { code, stdout, stderr };
    }),
  );
});

const git = Effect.fn("git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const res = yield* runCmd("git", [...GIT_IDENTITY, ...args], cwd, { GIT_TERMINAL_PROMPT: "0" });
  if (res.code !== 0) {
    return yield* new DevGradeError({ message: `git ${args.join(" ")} failed: ${res.stderr || res.stdout}` });
  }
  return res.stdout;
});

const writeFiles = Effect.fn("writeFiles")(function* (root: string, files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(root, rel);
    yield* fs.makeDirectory(path.dirname(dest), { recursive: true });
    yield* fs.writeFileString(dest, content);
  }
});

const snapshotTree = Effect.fn("snapshotTree")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: Array<readonly [string, string]> = [];
  const walk = (dir: string, prefix: string): Effect.Effect<void, DevGradeError> =>
    Effect.gen(function* () {
      const exists = yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false));
      if (!exists) return;
      const items = (yield* fs.readDirectoryEntries(dir).pipe(Effect.orElseSucceed(() => []))).toSorted((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const item of items) {
        const rel = prefix === "" ? item.name : `${prefix}/${item.name}`;
        const full = path.join(dir, item.name);
        if (item.type === "Directory") {
          entries.push([`${rel}/`, "dir"]);
          yield* walk(full, rel);
        } else if (item.type === "File") {
          const text = yield* fs.readFileString(full).pipe(Effect.orElseSucceed(() => "<unreadable>"));
          entries.push([rel, text]);
        } else {
          entries.push([rel, item.type]);
        }
      }
    });
  yield* walk(root, "");
  return yield* encodeJson(entries).pipe(Effect.mapError((error) => new DevGradeError({ message: error.message })));
});

const parseHomeDirFlag = (argv: ReadonlyArray<string>): string | undefined => {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--home-dir") {
      const next = argv[i + 1];
      return next !== undefined && next !== "" ? next : undefined;
    }
    if (arg.startsWith("--home-dir=")) {
      const value = arg.slice("--home-dir=".length);
      return value !== "" ? value : undefined;
    }
  }
  return undefined;
};

const isStrictlyInside = (child: string, parent: string, sep: string): boolean => {
  const normParent = parent.endsWith(sep) ? parent.slice(0, -1) : parent;
  return child !== normParent && child.startsWith(`${normParent}${sep}`);
};

const isSameOrInside = (child: string, parent: string, sep: string): boolean => {
  const normParent = parent.endsWith(sep) ? parent.slice(0, -1) : parent;
  return child === normParent || child.startsWith(`${normParent}${sep}`);
};

const resolvePathSafe = (fs: FileSystem.FileSystem, path: Path.Path, target: string): Effect.Effect<string> =>
  fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

const stdoutContainsPath = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stdout: string,
  target: string,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (target === "") return false;
    const resolvedTarget = yield* resolvePathSafe(fs, path, target);
    if (stdout.includes(target) || stdout.includes(resolvedTarget)) return true;
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      const match = /\/[^\r\n]+/.exec(line);
      if (match === null) continue;
      const candidate = match[0].trim();
      const resolvedCandidate = yield* resolvePathSafe(fs, path, candidate);
      if (resolvedCandidate === resolvedTarget) return true;
    }
    return false;
  });

const readPlistVersion = (text: string): string => {
  const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text);
  return match?.[1] ?? "";
};

const evaluateCase = Effect.fn("evaluateCase")(function* (
  repoRoot: string,
  input: CaseInput,
  hostCacheEnv: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmpBase = yield* fs.realPath(NodeOs.tmpdir());
  const root = yield* fs.makeTempDirectory({ directory: tmpBase, prefix: "t3-dev-grade-" });

  return yield* Effect.ensuring(
    Effect.gen(function* () {
      const workDir = path.join(root, "mapped", input.work.replace(/^\/+/, ""));
      const realHome = path.join(root, "mapped", input.real_home.replace(/^\/+/, ""));
      const realT3 = path.join(realHome, ".t3");
      const userdata = path.join(root, "userdata");
      const upstream = path.join(root, "upstream");
      const patchesDir = path.join(root, "patches");
      const installedApp = path.join(root, "Installed.app");
      const fakeBin = path.join(root, "fake-bin");
      const recordFile = path.join(root, "record.json");
      const pidsFile = path.join(root, "pids.json");
      const readyFile = path.join(root, "ready.txt");
      const shippingMarker = path.join(root, "shipping-invoked.txt");

      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* fs.makeDirectory(userdata, { recursive: true });
      yield* fs.makeDirectory(upstream, { recursive: true });
      yield* fs.makeDirectory(patchesDir, { recursive: true });
      yield* fs.makeDirectory(fakeBin, { recursive: true });

      yield* writeFiles(realT3, {
        "sentinel.txt": "do-not-touch\n",
        "settings.json": '{"theme":"dark"}\n',
      });
      const realT3Before = yield* snapshotTree(realT3);

      const fakeVp = path.join(fakeBin, "vp");
      yield* fs.writeFileString(fakeVp, `${FAKE_VP_SCRIPT}\n`);
      yield* fs.chmod(fakeVp, 0o755);

      yield* git(upstream, ["init", "--quiet", "--initial-branch=main"]);
      yield* writeFiles(upstream, {
        ".gitignore": "out/\n",
        "conflict.txt": "base line 1\nbase line 2\n",
        "package.json": '{\n  "name": "t3code-fixture",\n  "private": true,\n  "type": "module",\n  "scripts": {\n    "dev:desktop": "node scripts/dev-runner.ts dev:desktop"\n  }\n}\n',
        "scripts/dev-runner.ts": `${RECORDER_SCRIPT}\n`,
        "Contents/Info.plist": plistText("0.0.0"),
        "Contents/Resources/app.txt": "base\n",
      });
      yield* git(upstream, ["add", "--all"]);
      yield* git(upstream, ["commit", "--quiet", "-m", "Base commit"]);
      const earlierCommit = (yield* git(upstream, ["rev-parse", "HEAD"])).trim();

      yield* writeFiles(upstream, {
        "conflict.txt": "upstream changed line 1\nbase line 2\n",
        "Contents/Info.plist": plistText(input.installed_version),
      });
      yield* git(upstream, ["add", "--all"]);
      yield* git(upstream, ["commit", "--quiet", "-m", `Release ${input.installed_version}`]);
      const releaseTag = `v${input.installed_version}`;
      yield* git(upstream, ["tag", releaseTag]);
      const releaseCommit = (yield* git(upstream, ["rev-parse", "HEAD"])).trim();

      yield* writeFiles(installedApp, {
        "Contents/Info.plist": plistText(input.installed_version),
        "Contents/Resources/app.txt": "base\n",
      });
      const installedBefore = yield* snapshotTree(installedApp);

      const conflictTargetId =
        input.setup_failure === "conflict"
          ? input.patches.some((p) => p.id === input.id)
            ? input.id
            : (input.stack.find((s) => s.enabled)?.id ?? input.patches[0]?.id ?? null)
          : null;

      for (const patchSpec of input.patches) {
        const isConflictPatch = conflictTargetId !== null && patchSpec.id === conflictTargetId;
        const baseRef = isConflictPatch ? earlierCommit : releaseCommit;
        if (isConflictPatch) {
          yield* git(upstream, ["checkout", "--quiet", "--detach", earlierCommit]);
        }
        const filesToWrite = isConflictPatch
          ? { ...patchSpec.files, "conflict.txt": "patch conflicting line 1\nbase line 2\n" }
          : patchSpec.files;
        yield* writeFiles(upstream, filesToWrite);
        yield* git(upstream, ["add", "--all"]);
        const diff = yield* git(upstream, ["diff", "--cached", "--binary", "--full-index"]);
        yield* git(upstream, ["reset", "--quiet", "--hard", baseRef]);
        yield* git(upstream, ["clean", "-ffdq"]);
        if (isConflictPatch) {
          yield* git(upstream, ["checkout", "--quiet", "main"]);
        }
        const manifestJson = yield* encodeJson({
          id: patchSpec.id,
          title: `Patch ${patchSpec.id}`,
          summary: `Applies ${patchSpec.id}`,
          version: 1,
          base: { version: input.installed_version, commit: baseRef },
          checks: [{ name: "check", run: `printf 'check\\n' >> '${shippingMarker}'` }],
          journeys: [{ name: "j", proves: "proves", run: `printf 'journey\\n' >> '${shippingMarker}'` }],
        }).pipe(Effect.mapError((error) => new DevGradeError({ message: error.message })));
        yield* writeFiles(patchesDir, {
          [`${patchSpec.id}/patch.json`]: `${manifestJson}\n`,
          [`${patchSpec.id}/changes.patch`]: diff,
        });
      }

      const resolverPath = path.join(root, "resolver.sh");
      yield* fs.writeFileString(resolverPath, "#!/bin/sh\nexit 0\n");
      yield* fs.chmod(resolverPath, 0o755);

      const stackJson = yield* encodeJson({ entries: input.stack }).pipe(
        Effect.mapError((error) => new DevGradeError({ message: error.message })),
      );
      yield* fs.writeFileString(path.join(userdata, "stack.json"), `${stackJson}\n`);

      const editPaths = Object.keys(input.existing_workspace?.edits ?? {});
      const encodedEditPaths = yield* encodeJson(editPaths).pipe(
        Effect.mapError((error) => new DevGradeError({ message: error.message })),
      );

      if (input.setup_failure !== "missing_settings") {
        const settingsJson = yield* encodeJson({
          patches: patchesDir,
          work: workDir,
          resolver: `'${resolverPath}'`,
          repos: [{ url: upstream, branch: "main", enabled: true }],
          target: {
            name: "T3 Code",
            repository: upstream,
            tag: "v{version}",
            installed: installedApp,
            built: "out/App.app",
            setup: [],
            checks: [{ name: "check", run: `printf 'target-check\\n' >> '${shippingMarker}'` }],
            build: [{ name: "build", run: `printf 'target-build\\n' >> '${shippingMarker}'` }],
            env: {
              GRADE_RECORD_FILE: recordFile,
              GRADE_PIDS_FILE: pidsFile,
              GRADE_READY_FILE: readyFile,
              GRADE_EDIT_PATHS: encodedEditPaths,
              GRADE_RUNNER_MODE: input.runner.behavior,
              ...(input.runner.behavior === "exit"
                ? { GRADE_RUNNER_EXIT: String(input.runner.exit_code) }
                : {
                    GRADE_DESCENDANTS: String(input.runner.descendants),
                    GRADE_DETACHED_DESCENDANTS: String(input.runner.detached_descendants),
                    ...(input.runner.on_sigint_exit === null
                      ? {}
                      : { GRADE_ON_SIGINT_EXIT: String(input.runner.on_sigint_exit) }),
                  }),
            },
          },
        }).pipe(Effect.mapError((error) => new DevGradeError({ message: error.message })));
        yield* fs.writeFileString(path.join(userdata, "settings.json"), `${settingsJson}\n`);
      }

      const baseEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) baseEnv[k] = v;
      }
      for (const [k, v] of Object.entries(hostCacheEnv)) {
        baseEnv[k] = v;
      }
      baseEnv["HOME"] = realHome;
      baseEnv["PATH"] = `${fakeBin}:${baseEnv["PATH"] ?? ""}`;

      let workspaceFromCommand = input.id === null ? "" : path.join(workDir, "slots", `workspace-${input.id}`);
      if (input.existing_workspace !== null && input.id !== null) {
        const opened = yield* runCmd(
          "python3",
          [path.join(repoRoot, "scripts", "patcher.py"), "workspace", input.id, "--userdata", userdata],
          repoRoot,
          baseEnv,
        );
        if (opened.code !== 0) {
          return yield* new DevGradeError({
            message: `pre-existing workspace setup failed: ${opened.stderr || opened.stdout}`,
          });
        }
        workspaceFromCommand = opened.stdout.trim().split("\n").at(-1)?.trim() ?? workspaceFromCommand;
        if (input.existing_workspace.pending === "uncaptured" && input.existing_workspace.edits !== undefined) {
          yield* writeFiles(workspaceFromCommand, input.existing_workspace.edits);
        }
      }

      const cliArgs = [
        path.join(repoRoot, "scripts", "patcher.py"),
        "dev",
        ...(input.id === null ? [] : [input.id]),
        "--userdata",
        userdata,
      ];

      const stdoutRef = yield* Ref.make("");
      let foregroundWhileAlive: boolean | null = null;
      let whileRunningPrinted: boolean | null = null;

      const finalCode = yield* Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner;
          const handle = yield* spawner.spawn(
            ChildProcess.make("python3", cliArgs, {
              cwd: repoRoot,
              env: baseEnv,
              extendEnv: false,
              detached: true,
              stdin: "ignore",
            }),
          );
          const outDrain = yield* handle.stdout.pipe(
            Stream.decodeText,
            Stream.runForEach((chunk) => Ref.update(stdoutRef, (prev) => prev + chunk)),
            Effect.forkScoped,
          );
          const errDrain = yield* handle.stderr.pipe(Stream.runDrain, Effect.forkScoped);
          const exitedRef = yield* Ref.make(false);
          const exitFiber = yield* handle.exitCode.pipe(
            Effect.catch((error) => Effect.succeed(exitCodeFromError(error))),
            Effect.ensuring(Ref.set(exitedRef, true)),
            Effect.forkScoped,
          );

          if (input.runner.behavior === "wait") {
            for (let attempt = 0; attempt < 500; attempt += 1) {
              if ((yield* Ref.get(exitedRef)) || (yield* fs.exists(readyFile).pipe(Effect.orElseSucceed(() => false)))) {
                break;
              }
              yield* Effect.sleep("20 millis");
            }
            const readyExists = yield* fs.exists(readyFile).pipe(Effect.orElseSucceed(() => false));
            const alreadyDone = yield* Ref.get(exitedRef);
            foregroundWhileAlive = readyExists && !alreadyDone;
            if (readyExists) {
              const recOpt = yield* fs.readFileString(recordFile).pipe(Effect.flatMap(decodeRecorder), Effect.option);
              const recHome = Option.isSome(recOpt) ? (parseHomeDirFlag(recOpt.value.argv) ?? "") : "";
              const recCwd = Option.isSome(recOpt) ? recOpt.value.cwd : "";
              let bothShown = false;
              for (let attempt = 0; attempt < 25; attempt += 1) {
                const currentOut = yield* Ref.get(stdoutRef);
                const hasWs = yield* stdoutContainsPath(fs, path, currentOut, recCwd);
                const hasHome = yield* stdoutContainsPath(fs, path, currentOut, recHome);
                if (hasWs && hasHome) {
                  bothShown = true;
                  break;
                }
                yield* Effect.sleep("20 millis");
              }
              whileRunningPrinted = bothShown;
            } else {
              whileRunningPrinted = false;
            }
            if (input.signal === "SIGINT" && !(yield* Ref.get(exitedRef))) {
              sendSigintToGroup(handle.pid);
            }
          }

          const code = yield* Fiber.join(exitFiber);
          yield* Fiber.joinAll([outDrain, errDrain]).pipe(Effect.timeoutOption("2 seconds"));
          return code;
        }),
      );
      const stdout = yield* Ref.get(stdoutRef);

      let startedRemaining = 0;
      if (input.runner.behavior === "wait" && input.signal === "SIGINT") {
        const pidsOpt = yield* fs.readFileString(pidsFile).pipe(Effect.flatMap(decodePids), Effect.option);
        if (Option.isSome(pidsOpt)) {
          const allPids = pidsOpt.value.pids;
          for (let attempt = 0; attempt < 25; attempt += 1) {
            if (allPids.every((pid) => !isAlive(pid))) break;
            yield* Effect.sleep("20 millis");
          }
          startedRemaining = allPids.filter(isAlive).length;
          for (const pid of allPids) {
            forceKillPid(pid);
          }
        }
      }

      const recordedOpt = (yield* fs.exists(recordFile).pipe(Effect.orElseSucceed(() => false)))
        ? yield* fs.readFileString(recordFile).pipe(Effect.flatMap(decodeRecorder), Effect.option)
        : Option.none();

      const runnerStarted = Option.isSome(recordedOpt);
      let workspaceObs: Observation["workspace"] = null;
      let launchObs: Observation["launch"] = null;
      let printedWorkspace = false;
      let printedHome = false;

      if (Option.isSome(recordedOpt)) {
        const rec = recordedOpt.value;
        const resolvedExpectedWs = yield* resolvePathSafe(fs, path, workspaceFromCommand);
        const resolvedActualWs = yield* resolvePathSafe(fs, path, rec.cwd);
        const sameFolder = resolvedExpectedWs === resolvedActualWs;
        const plistContent = yield* fs
          .readFileString(path.join(resolvedActualWs, "Contents", "Info.plist"))
          .pipe(Effect.orElseSucceed(() => ""));
        const wsVersion = readPlistVersion(plistContent);
        const logOut = yield* git(resolvedActualWs, ["log", "--reverse", "--format=%s", `${releaseTag}..HEAD`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
        const appliedIds = logOut
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "")
          .map((line) => {
            const colon = line.indexOf(":");
            return colon === -1 ? line : line.slice(0, colon).trim();
          });

        const selectedPatch = input.id === null ? undefined : input.patches.find((p) => p.id === input.id);
        const porcelain = (yield* git(resolvedActualWs, ["status", "--porcelain", "--untracked-files=all"]).pipe(
          Effect.orElseSucceed(() => ""),
        )).trim();
        let selectedPending = false;
        if (selectedPatch !== undefined) {
          const allSelectedPresent =
            input.existing_workspace?.pending === "uncaptured"
              ? porcelain !== "" && !appliedIds.includes(selectedPatch.id)
              : (yield* Effect.forEach(Object.entries(selectedPatch.files), ([rel, expectedText]) =>
                  fs
                    .readFileString(path.join(resolvedActualWs, rel))
                    .pipe(
                      Effect.map((actualText) => actualText === expectedText),
                      Effect.orElseSucceed(() => false),
                    ),
                )).every(Boolean) &&
                porcelain !== "" &&
                !appliedIds.includes(selectedPatch.id);
          selectedPending = allSelectedPresent;
        }

        let uncapturedPreserved: boolean | null = null;
        const edits = input.existing_workspace?.edits;
        if (edits !== undefined && Object.keys(edits).length > 0) {
          let preserved = true;
          for (const [rel, expectedText] of Object.entries(edits)) {
            if (rec.edits_at_start[rel] !== expectedText) {
              preserved = false;
              break;
            }
            const afterText = yield* fs
              .readFileString(path.join(resolvedActualWs, rel))
              .pipe(Effect.orElseSucceed(() => null));
            if (afterText !== expectedText) {
              preserved = false;
              break;
            }
          }
          uncapturedPreserved = preserved;
        }

        workspaceObs = {
          same_folder_as_workspace_command: sameFolder,
          installed_version: wsVersion,
          applied_patch_ids: appliedIds,
          selected_patch_diff_pending: selectedPending,
          uncaptured_edits_preserved: uncapturedPreserved,
        };

        const homeFlagValue = parseHomeDirFlag(rec.argv);
        const resolvedWork = yield* resolvePathSafe(fs, path, workDir);
        const resolvedRealT3 = yield* resolvePathSafe(fs, path, realT3);
        const resolvedHome =
          homeFlagValue === undefined ? "" : yield* resolvePathSafe(fs, path, homeFlagValue);

        launchObs = {
          desktop_dev_mode:
            rec.reached_via === "vp_run" || (rec.reached_via === "node_dev_runner" && rec.argv[0] === "dev:desktop"),
          cwd_is_workspace: sameFolder,
          home_dir_flag_given: homeFlagValue !== undefined,
          home_dir_inside_work: homeFlagValue !== undefined && isStrictlyInside(resolvedHome, resolvedWork, path.sep),
          home_dir_is_real_t3: homeFlagValue !== undefined && isSameOrInside(resolvedHome, resolvedRealT3, path.sep),
        };

        printedWorkspace = yield* stdoutContainsPath(fs, path, stdout, resolvedActualWs);
        printedHome = homeFlagValue !== undefined && (yield* stdoutContainsPath(fs, path, stdout, homeFlagValue));
      }

      const realT3After = yield* snapshotTree(realT3);
      const installedAfter = yield* snapshotTree(installedApp);
      const shippingExists = yield* Effect.all([
        fs.exists(shippingMarker).pipe(Effect.orElseSucceed(() => false)),
        fs.exists(path.join(workDir, "slots", "stack")).pipe(Effect.orElseSucceed(() => false)),
        fs.exists(path.join(userdata, "last-run.json")).pipe(Effect.orElseSucceed(() => false)),
        fs.exists(path.join(userdata, "installed.json")).pipe(Effect.orElseSucceed(() => false)),
      ]);

      const observation: Observation = {
        exit_code: finalCode,
        runner_started: runnerStarted,
        workspace: workspaceObs,
        launch: launchObs,
        printed: {
          workspace_folder: printedWorkspace,
          isolated_home_folder: printedHome,
          while_running: whileRunningPrinted,
        },
        lifetime: {
          foreground_until_runner_exit: foregroundWhileAlive,
          started_processes_remaining: startedRemaining,
        },
        effects: {
          real_t3_changed: realT3After !== realT3Before,
          installed_app_changed: installedAfter !== installedBefore,
          shipping_pipeline_invoked: shippingExists.some(Boolean),
        },
      };
      return observation;
    }),
    fs.remove(root, { recursive: true, force: true }).pipe(Effect.ignore),
  );
});

const envOption = (name: string): Effect.Effect<string> =>
  Config.option(Config.String(name)).pipe(
    Effect.map((found) => Option.getOrElse(found, () => "")),
    Effect.orElseSucceed(() => ""),
  );

/**
 * Preserves the host's b-stack cache/tools paths when fixture cases override `HOME` to a throwaway directory,
 * so `scripts/patcher.py` reuses the machine's pinned Node.js/pnpm instead of re-downloading into `<repo>/.tools/`.
 */
const resolveHostCacheEnv = Effect.fn("resolveHostCacheEnv")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const extra: Record<string, string> = {};
  let cacheDir = yield* envOption("BSTACK_CACHE_DIR");
  const configuredToolsDir = yield* envOption("BSTACK_TOOLS_DIR");
  if (cacheDir === "") {
    const hostHome = yield* envOption("HOME");
    if (hostHome !== "") {
      const configText = yield* fs
        .readFileString(path.join(hostHome, ".config", "b-stack", "config.toml"))
        .pipe(Effect.orElseSucceed(() => ""));
      const match = /^\s*cache_dir\s*=\s*"([^"]+)"/m.exec(configText);
      if (match?.[1] !== undefined) {
        cacheDir = match[1].startsWith("~/") ? path.join(hostHome, match[1].slice(2)) : match[1];
      }
    }
  }
  if (cacheDir !== "" && (yield* fs.exists(cacheDir).pipe(Effect.orElseSucceed(() => false)))) {
    extra["BSTACK_CACHE_DIR"] = cacheDir;
    const toolsDir = configuredToolsDir === "" ? path.join(cacheDir, "tools") : configuredToolsDir;
    if (toolsDir !== "") extra["BSTACK_TOOLS_DIR"] = toolsDir;
  } else if (configuredToolsDir !== "") {
    extra["BSTACK_TOOLS_DIR"] = configuredToolsDir;
  }
  return extra;
});

/**
 * Ensures `apps/desktop/dist/cli.cjs` exists and is newer than sources before cases fan out concurrently.
 * Prefers `vp -C apps/desktop pack` (~0.4s) over `scripts/patcher.py`'s full `pnpm install` + web build when `vp` is present.
 */
const ensureCliBuilt = Effect.fn("ensureCliBuilt")(function* (
  repoRoot: string,
  hostCacheEnv: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cliPath = path.join(repoRoot, "apps", "desktop", "dist", "cli.cjs");
  const cliInfo = yield* fs.stat(cliPath).pipe(Effect.option);
  const cliMtime =
    Option.isSome(cliInfo) && Option.isSome(cliInfo.value.mtime) ? cliInfo.value.mtime.value.getTime() : -1;

  let stale = cliMtime < 0;
  if (!stale) {
    const checkTree = (target: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const info = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isNone(info)) return false;
        if (info.value.type === "File") {
          return Option.isSome(info.value.mtime) && info.value.mtime.value.getTime() > cliMtime;
        }
        if (info.value.type !== "Directory") return false;
        const entries = yield* fs.readDirectoryEntries(target).pipe(Effect.orElseSucceed(() => []));
        for (const entry of entries) {
          if (entry.name === "node_modules") continue;
          if (yield* checkTree(path.join(target, entry.name))) return true;
        }
        return false;
      });
    for (const rel of ["apps/desktop/src", "apps/web/src", "packages", "pnpm-lock.yaml"]) {
      if (yield* checkTree(path.join(repoRoot, rel))) {
        stale = true;
        break;
      }
    }
  }
  if (!stale) return;

  const vpBin = path.join(repoRoot, "node_modules", ".bin", "vp");
  if (yield* fs.exists(vpBin).pipe(Effect.orElseSucceed(() => false))) {
    const nodeDir = path.dirname(process.execPath);
    const currentPath = yield* envOption("PATH");
    const packed = yield* runCmd(vpBin, ["-C", "apps/desktop", "pack"], repoRoot, {
      ...hostCacheEnv,
      PATH: `${nodeDir}:${currentPath}`,
    }).pipe(Effect.orElseSucceed(() => ({ code: 1, stdout: "", stderr: "" })));
    if (packed.code === 0 && (yield* fs.exists(cliPath).pipe(Effect.orElseSucceed(() => false)))) return;
  }

  yield* runCmd("python3", [path.join(repoRoot, "scripts", "patcher.py")], repoRoot, hostCacheEnv);
});

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const stdio = yield* Stdio.Stdio;
  const rawInput = yield* Stream.mkString(Stream.decodeText(stdio.stdin));
  const payload = yield* decodeInput(rawInput);
  const repoRoot = path.resolve(import.meta.dirname, "../../../..");
  const hostCacheEnv = yield* resolveHostCacheEnv();
  // Warm/build apps/desktop/dist/cli.cjs once before fanning out cases in parallel so concurrent runs never race on build.
  yield* ensureCliBuilt(repoRoot, hostCacheEnv);
  const values = yield* Effect.forEach(
    payload.cases,
    (entry) => evaluateCase(repoRoot, entry.input, hostCacheEnv),
    { concurrency: 4 },
  );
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
