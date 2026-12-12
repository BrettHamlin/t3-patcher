import { type CompanionExit, CompanionRunner } from "@app/companions";
import { type Companion, CompanionId } from "@app/contracts";
import { processCompanionRunner } from "@app/system";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { exists, read, temporary, write } from "./support/repo.ts";

const runnerIn = (logs: string) =>
  CompanionRunner.useSync((service) => service).pipe(
    Effect.provide(processCompanionRunner(logs, { graceAfterStop: "1 second" }).pipe(Layer.provide(NodeServices.layer))),
  );

const companion = (cwd: string, command: ReadonlyArray<string>, timeoutSeconds = 60): Companion => ({
  id: Schema.decodeSync(CompanionId)("tool"),
  cwd,
  command: [...command],
  enabled: true,
  timeoutSeconds,
});

/** Whether process `pid` is still running. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const kind = (exit: CompanionExit): string => exit.end.kind;

/** Set (or, for undefined, remove) each variable in this process's environment; returns what they were. */
const swapEnv = (values: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> => {
  const previous: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(values)) {
    previous[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return previous;
};

describe("processCompanionRunner", () => {
  it.live("runs the program from its folder without a shell, keeping stdout and stderr apart and both in its log", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* temporary;
        const path = yield* Path.Path;
        const tool = path.join(root, "tool");
        yield* write(
          path.join(tool, "deploy/upgrade.sh"),
          [
            "#!/bin/sh",
            'printf "%s\\n" "$1" > args.txt',
            'echo "applying migrations" >&2',
            "echo progress",
            'echo \'{"status":"upgraded","steps":2}\'',
          ].join("\n"),
        );
        yield* (yield* FileSystem.FileSystem).chmod(path.join(tool, "deploy/upgrade.sh"), 0o755);
        const logs = path.join(root, "work/logs/companions");
        const runner = yield* runnerIn(logs);
        const given = companion(tool, ["deploy/upgrade.sh", "two words; $(echo no shell)"]);
        const exit = yield* runner.run(given);
        const log = yield* read(runner.log(given));
        expect({
          exit: { ...exit, durationMs: exit.durationMs >= 0 && exit.durationMs < 30_000 },
          args: yield* read(path.join(tool, "args.txt")),
          logPath: runner.log(given),
          logLines: log.split("\n").toSorted(),
        }).toEqual({
          exit: {
            end: { kind: "exited", code: 0 },
            durationMs: true,
            stdout: 'progress\n{"status":"upgraded","steps":2}\n',
            stderr: "applying migrations\n",
          },
          args: "two words; $(echo no shell)\n",
          logPath: path.join(logs, "tool.log"),
          logLines: [
            "",
            "$ deploy/upgrade.sh 'two words; $(echo no shell)'",
            `(in ${tool})`,
            "[exit 0]",
            "applying migrations",
            "progress",
            '{"status":"upgraded","steps":2}',
          ].toSorted(),
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reports a non-zero exit, and a program or folder that isn't there as one it couldn't run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* temporary;
        const path = yield* Path.Path;
        const runner = yield* runnerIn(path.join(root, "logs"));
        const failing = yield* runner.run(companion(root, ["/bin/sh", "-c", "echo bad >&2; exit 3"]));
        const noProgram = yield* runner.run(companion(root, ["bin/missing"]));
        const noFolder = yield* runner.run(companion(path.join(root, "gone"), ["/bin/echo", "hi"]));
        expect({
          failing: { end: failing.end, stdout: failing.stdout, stderr: failing.stderr },
          noProgram: kind(noProgram),
          noFolder: kind(noFolder),
          logEnds: (yield* read(path.join(root, "logs/tool.log"))).trimEnd().split("\n").at(-1)?.startsWith("[couldn't run: "),
        }).toEqual({
          failing: { end: { kind: "exited", code: 3 }, stdout: "", stderr: "bad\n" },
          noProgram: "unstartable",
          noFolder: "unstartable",
          logEnds: true,
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("stops the command and everything it started at its timeout, keeping what it wrote", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* temporary;
        const path = yield* Path.Path;
        const runner = yield* runnerIn(path.join(root, "logs"));
        const script = "sleep 300 & echo $!; echo backfilling >&2; wait";
        const exit = yield* runner.run(companion(root, ["/bin/sh", "-c", script], 1));
        const child = Number.parseInt(exit.stdout.trim(), 10);
        expect({
          end: exit.end,
          stderr: exit.stderr,
          tookAboutTheTimeout: exit.durationMs >= 1000 && exit.durationMs < 3000,
          childStopped: Number.isInteger(child) && !alive(child),
          logEnds: (yield* read(path.join(root, "logs/tool.log"))).trimEnd().split("\n").at(-1),
          logKept: yield* exists(path.join(root, "logs/tool.log")),
        }).toEqual({
          end: { kind: "timed-out" },
          stderr: "backfilling\n",
          tookAboutTheTimeout: true,
          childStopped: true,
          logEnds: "[timed out after 1s: stopped]",
          logKept: true,
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("records a command a signal kills as killed, keeping what it wrote", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* temporary;
        const path = yield* Path.Path;
        const runner = yield* runnerIn(path.join(root, "logs"));
        const exit = yield* runner.run(companion(root, ["/bin/sh", "-c", "echo half; echo copying >&2; kill -9 $$"]));
        expect({
          kind: kind(exit),
          stdout: exit.stdout,
          stderr: exit.stderr,
          logEnds: (yield* read(path.join(root, "logs/tool.log"))).trimEnd().split("\n").at(-1)?.startsWith("[killed: "),
        }).toEqual({ kind: "killed", stdout: "half\n", stderr: "copying\n", logEnds: true });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("runs with the patcher's environment, without what only the patcher's own processes may see", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* temporary;
        const path = yield* Path.Path;
        const runner = yield* runnerIn(path.join(root, "logs"));
        const names = ["ELECTRON_RUN_AS_NODE", "T3_PATCHER_PREPULLED", "COMPANION_TEST_KEPT"];
        const before = yield* Effect.sync(() => swapEnv(Object.fromEntries(names.map((name) => [name, "1"]))));
        const exit = yield* runner
          .run(companion(root, ["/usr/bin/env"]))
          .pipe(Effect.ensuring(Effect.sync(() => swapEnv(before))));
        const seen = exit.stdout.split("\n").filter((line) => names.some((name) => line.startsWith(`${name}=`)));
        expect({ kind: kind(exit), seen }).toEqual({ kind: "exited", seen: ["COMPANION_TEST_KEPT=1"] });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
