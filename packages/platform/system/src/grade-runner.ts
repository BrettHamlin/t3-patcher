import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const UPSTREAM_BASE_COMMIT = "bc0f04da94f64b5e487c598761a43b4cf06b2ac9";

class GradeRunnerError extends Schema.TaggedError<GradeRunnerError>()("GradeRunnerError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const PatcherSettingsWork = Schema.Struct({
  work: Schema.String,
});
const decodeSettingsWork = Schema.decodeUnknownEffect(Schema.fromJsonString(PatcherSettingsWork));

const SingleCaseEnvelope = Schema.Struct({
  cases: Schema.Array(
    Schema.Struct({
      layer: Schema.String,
      input: Schema.Unknown,
    }),
  ),
});
const encodeSingleCaseEnvelope = Schema.encodeEffect(Schema.fromJsonString(SingleCaseEnvelope));

const AdapterResponse = Schema.Struct({
  status: Schema.Literal("ok"),
  results: Schema.Array(
    Schema.Struct({
      ok: Schema.Boolean,
      value: Schema.Unknown,
    }),
  ),
});
const decodeAdapterResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(AdapterResponse));

const collectUtf8 = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
): Effect.Effect<string, PlatformError.PlatformError> =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const decoder = new TextDecoder();
      let text = "";
      for (const chunk of chunks) {
        text += decoder.decode(chunk, { stream: true });
      }
      return text + decoder.decode();
    }),
  );

const runCommand = Effect.fn("gradeRunner.runCommand")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly stdinText?: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const proc = ChildProcess.make(input.command, [...input.args], {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        stdin: input.stdinText !== undefined ? Stream.succeed(new TextEncoder().encode(input.stdinText)) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const handle = yield* spawner.spawn(proc);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectUtf8(handle.stdout), collectUtf8(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return {
        code: Number(exitCode),
        stdout,
        stderr,
      };
    }),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new GradeRunnerError({
          detail: `${input.command} failed to run: ${String(cause)}`,
        }),
    ),
  );
});

const resolveWorkDir = Effect.fn("gradeRunner.resolveWorkDir")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.option(Config.String("HOME")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isSome(home) && home.value.length > 0) {
    const settingsPath = path.join(home.value, ".t3", "userdata", "patcher", "settings.json");
    if (yield* fs.exists(settingsPath).pipe(Effect.orElseSucceed(() => false))) {
      const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
      if (Option.isSome(raw)) {
        const parsed = yield* decodeSettingsWork(raw.value).pipe(Effect.option);
        if (Option.isSome(parsed) && parsed.value.work.length > 0) {
          return parsed.value.work;
        }
      }
    }
  }
  const cacheDir = yield* Config.option(Config.String("BSTACK_CACHE_DIR")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isSome(cacheDir) && cacheDir.value.length > 0) {
    return path.join(cacheDir.value, "t3-patcher");
  }
  return yield* new GradeRunnerError({
    detail: "Could not resolve t3-patcher work directory from settings.json or BSTACK_CACHE_DIR.",
  });
});

const ensureAppliedCheckout = Effect.fn("gradeRunner.ensureAppliedCheckout")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = path.resolve(import.meta.dirname, "../../../..");
  const patchPath = path.join(repoRoot, "patches", "model-routing", "changes.patch");
  const workDir = yield* resolveWorkDir();
  const upstreamGit = path.join(workDir, "upstream.git");
  const buildEnvSh = path.join(workDir, "build-env", "env.sh");

  const hashRes = yield* runCommand({
    command: "git",
    args: ["hash-object", patchPath],
  });
  if (hashRes.code !== 0 || hashRes.stdout.trim().length === 0) {
    return yield* new GradeRunnerError({
      detail: `Failed to hash ${patchPath}: ${hashRes.stderr}`,
    });
  }
  const patchHash = hashRes.stdout.trim().slice(0, 16);
  const cacheBase = path.join(workDir, "grade-runner");
  const checkoutDir = path.join(cacheBase, `model-routing-${patchHash}`);
  const readyFile = path.join(checkoutDir, ".ready");

  if (yield* fs.exists(readyFile).pipe(Effect.orElseSucceed(() => false))) {
    return checkoutDir;
  }

  yield* fs.makeDirectory(cacheBase, { recursive: true }).pipe(
    Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
  );
  const nowMs = yield* Clock.currentTimeMillis;
  const stagingDir = path.join(cacheBase, `.staging-model-routing-${patchHash}-${String(nowMs)}`);
  yield* fs.makeDirectory(stagingDir, { recursive: true }).pipe(
    Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
  );

  const prepare = Effect.gen(function* () {
    const initRes = yield* runCommand({
      command: "git",
      args: ["init", "-q"],
      cwd: stagingDir,
    });
    if (initRes.code !== 0) {
      return yield* new GradeRunnerError({ detail: `git init failed: ${initRes.stderr}` });
    }

    const checkoutRes = yield* runCommand({
      command: "git",
      args: ["--git-dir", upstreamGit, "--work-tree", stagingDir, "checkout", UPSTREAM_BASE_COMMIT, "--", "."],
    });
    if (checkoutRes.code !== 0) {
      return yield* new GradeRunnerError({
        detail: `git checkout upstream base failed: ${checkoutRes.stderr}`,
      });
    }

    const applyRes = yield* runCommand({
      command: "git",
      args: ["apply", patchPath],
      cwd: stagingDir,
    });
    if (applyRes.code !== 0) {
      return yield* new GradeRunnerError({
        detail: `git apply model-routing patch failed: ${applyRes.stderr}`,
      });
    }

    const installCmd = `. "${buildEnvSh}" && pnpm install --frozen-lockfile --offline`;
    const installRes = yield* runCommand({
      command: "sh",
      args: ["-c", installCmd],
      cwd: stagingDir,
    });
    if (installRes.code !== 0) {
      return yield* new GradeRunnerError({
        detail: `pnpm install in grade checkout failed: ${installRes.stderr || installRes.stdout}`,
      });
    }

    yield* fs.writeFileString(path.join(stagingDir, ".ready"), `${patchHash}\n`).pipe(
      Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
    );

    const moved = yield* fs.rename(stagingDir, checkoutDir).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!moved && !(yield* fs.exists(readyFile).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new GradeRunnerError({
        detail: `Failed to place grade checkout at ${checkoutDir}`,
      });
    }
  });

  yield* prepare.pipe(
    Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
  return checkoutDir;
});

const runAdapterBatch = Effect.fn("gradeRunner.runAdapterBatch")(function* (stdinJson: string) {
  const path = yield* Path.Path;
  const checkoutDir = yield* ensureAppliedCheckout();
  const adapterPath = path.join(checkoutDir, "patcher", "model-routing-adapter.mjs");
  const res = yield* runCommand({
    command: process.execPath,
    args: [adapterPath],
    cwd: checkoutDir,
    stdinText: stdinJson,
  });
  if (res.code !== 0) {
    return yield* new GradeRunnerError({
      detail: `model-routing adapter exited ${String(res.code)}: ${res.stderr || res.stdout}`,
    });
  }
  return res.stdout;
});

export const modelRoutingPolicyAndLedger = async (input: unknown): Promise<unknown> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const requestJson = yield* encodeSingleCaseEnvelope({
        cases: [{ layer: "direct", input }],
      }).pipe(Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })));
      const responseJson = yield* runAdapterBatch(requestJson);
      const parsed = yield* decodeAdapterResponse(responseJson).pipe(
        Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
      );
      const first = parsed.results[0];
      if (first === undefined) {
        return yield* new GradeRunnerError({ detail: "Adapter returned no result." });
      }
      return first.value;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

const main = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const stdinText = yield* collectUtf8(stdio.stdin).pipe(
    Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
  );
  const stdoutText = yield* runAdapterBatch(stdinText);
  const output = stdoutText.endsWith("\n") ? stdoutText : `${stdoutText}\n`;
  yield* Stream.run(Stream.succeed(output), stdio.stdout()).pipe(
    Effect.mapError((cause) => new GradeRunnerError({ detail: String(cause) })),
  );
  return 0;
}).pipe(
  Effect.catch((error) =>
    Effect.gen(function* () {
      const stdio = yield* Stdio.Stdio;
      yield* Stream.run(Stream.succeed(`${error.message}\n`), stdio.stderr()).pipe(Effect.ignore);
      return 1;
    }),
  ),
  Effect.provide(NodeServices.layer),
);

if (import.meta.main) {
  Effect.runPromise(main).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 1;
    },
  );
}
