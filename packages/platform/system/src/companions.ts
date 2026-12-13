import { type CompanionEnd, type CompanionExit, CompanionRunner } from "@app/companions";
import type { Companion } from "@app/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

/** How much of the end of each stream a run keeps for its result: the summary is the last line, the tail the end. */
const KEPT = 64 * 1024;

const keepEnd = (kept: string, chunk: string): string => {
  const joined = kept + chunk;
  return joined.length > KEPT ? joined.slice(-KEPT) : joined;
};

/** The patcher's environment, without what only the patcher's own processes may see. */
const companionEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key !== "ELECTRON_RUN_AS_NODE" && key !== "T3_PATCHER_PREPULLED" && value !== undefined) env[key] = value;
  }
  return env;
};

const quoted = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

const footer = (end: CompanionEnd, timeoutSeconds: number): string => {
  switch (end.kind) {
    case "exited":
      return `[exit ${end.code}]`;
    case "timed-out":
      return `[timed out after ${timeoutSeconds}s: stopped]`;
    case "killed":
      return `[killed: ${end.reason}]`;
    case "unstartable":
      return `[couldn't run: ${end.reason}]`;
  }
};

/**
 * Runs companions' commands without a shell: the program (a relative path is taken from the companion's folder) with
 * its arguments, in its folder, with the patcher's environment. Its stdout and stderr go, as they come, to
 * `<logs>/<id>.log`, which starts with the command and ends with how it ended. In its own process group: at its
 * timeout, or once it exits, the group is sent SIGTERM, then SIGKILL after `graceAfterStop` (default 10 seconds), so
 * nothing it started outlives it.
 */
export const processCompanionRunner = (
  logs: string,
  options: { readonly graceAfterStop?: Duration.Input } = {},
): Layer.Layer<CompanionRunner, never, ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(CompanionRunner)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const grace = options.graceAfterStop ?? "10 seconds";
      const log = (companion: Companion): string => path.join(logs, `${companion.id}.log`);
      const append = (file: string, text: string) => fs.writeFileString(file, text, { flag: "a" }).pipe(Effect.ignore);

      return {
        log,
        run: Effect.fn("CompanionRunner.run")(function* (companion: Companion) {
          const file = log(companion);
          const [program = "", ...args] = companion.command;
          const executable = program.includes("/") ? path.resolve(companion.cwd, program) : program;
          let stdout = "";
          let stderr = "";
          let lineOpen = false;
          const started = yield* Clock.currentTimeMillis;
          // When it ended: a timeout's is when it's stopped, not after the grace its process group is given to exit.
          let endedAt: number | undefined;
          const end: CompanionEnd = yield* Effect.scoped(
            Effect.gen(function* () {
              yield* fs.makeDirectory(logs, { recursive: true });
              yield* fs.writeFileString(file, `$ ${companion.command.map(quoted).join(" ")}\n(in ${companion.cwd})\n`);
              const handle = yield* spawner.spawn(
                ChildProcess.make(executable, args, {
                  cwd: companion.cwd,
                  env: companionEnv(),
                  extendEnv: false,
                  stdin: "ignore",
                  detached: true,
                  killSignal: "SIGTERM",
                  forceKillAfter: grace,
                }),
              );
              const drain = yield* Stream.merge(
                handle.stdout.pipe(
                  Stream.decodeText,
                  Stream.tap((chunk) => Effect.sync(() => (stdout = keepEnd(stdout, chunk)))),
                ),
                handle.stderr.pipe(
                  Stream.decodeText,
                  Stream.tap((chunk) => Effect.sync(() => (stderr = keepEnd(stderr, chunk)))),
                ),
              ).pipe(
                Stream.tap((chunk) => Effect.sync(() => (lineOpen = chunk !== "" && !chunk.endsWith("\n")))),
                Stream.encodeText,
                Stream.run(fs.sink(file, { flag: "a" })),
                Effect.forkScoped,
              );
              const waited = yield* handle.exitCode.pipe(
                Effect.result,
                Effect.timeoutOption(Duration.seconds(companion.timeoutSeconds)),
              );
              endedAt = yield* Clock.currentTimeMillis;
              if (Option.isNone(waited)) {
                const timedOut: CompanionEnd = { kind: "timed-out" };
                return timedOut;
              }
              yield* Fiber.join(drain).pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
              // Started, but ended without an exit code (killed by a signal): what it wrote is kept.
              const exited: CompanionEnd = Result.isSuccess(waited.value)
                ? { kind: "exited", code: waited.value.success }
                : { kind: "killed", reason: waited.value.failure.message };
              return exited;
            }),
          ).pipe(
            Effect.catch((error) => {
              const unstartable: CompanionEnd = { kind: "unstartable", reason: error.message };
              return Effect.succeed(unstartable);
            }),
          );
          const ended = endedAt ?? (yield* Clock.currentTimeMillis);
          yield* append(file, `${lineOpen ? "\n" : ""}${footer(end, companion.timeoutSeconds)}\n`);
          const exit: CompanionExit = { end, durationMs: ended - started, stdout, stderr };
          return exit;
        }),
      };
    }),
  );
