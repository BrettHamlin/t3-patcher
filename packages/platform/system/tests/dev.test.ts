import { DevRunner, devRunnerArgs } from "@app/dev";
import { processDevRunner } from "@app/system";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { temporary } from "./support/repo.ts";

const RecordedSchema = Schema.Struct({
  cwd: Schema.String,
  args: Schema.Array(Schema.String),
  t3CodeHome: Schema.String,
});
const decodeRecorded = Schema.decodeUnknownEffect(Schema.fromJsonString(RecordedSchema));

const PidsSchema = Schema.Struct({
  leader: Schema.Int,
  child: Schema.Int,
  detached: Schema.Int,
});
const decodePids = Schema.decodeUnknownEffect(Schema.fromJsonString(PidsSchema));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const waitForFile = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (yield* fs.exists(file)) return;
      yield* Effect.sleep("20 millis");
    }
  });

const waitForDead = (pids: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (pids.every((pid) => !alive(pid))) return;
      yield* Effect.sleep("20 millis");
    }
  });

const RECORDER_SCRIPT = [
  'import * as NodeChild from "node:child_process";',
  'import * as NodeFs from "node:fs";',
  'const recordPath = process.env.DEV_TEST_RECORD ?? "";',
  'const mode = process.env.DEV_TEST_MODE ?? "exit";',
  'const exitCode = Number.parseInt(process.env.DEV_TEST_EXIT ?? "0", 10);',
  'if (recordPath !== "") {',
  '  NodeFs.writeFileSync(recordPath, JSON.stringify({ cwd: NodeFs.realpathSync(process.cwd()), args: process.argv.slice(2), t3CodeHome: process.env.T3CODE_HOME ?? "" }));',
  '}',
  'if (mode === "wait") {',
  '  process.on("SIGINT", () => { process.exit(0); });',
  '  const child = NodeChild.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
  '  const detached = NodeChild.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });',
  '  detached.unref();',
  '  const pidsPath = process.env.DEV_TEST_PIDS ?? "";',
  '  NodeFs.writeFileSync(pidsPath + ".tmp", JSON.stringify({ leader: process.pid, child: child.pid ?? 0, detached: detached.pid ?? 0 }));',
  '  NodeFs.renameSync(pidsPath + ".tmp", pidsPath);',
  '  setInterval(() => {}, 1000);',
  '} else {',
  '  process.exit(exitCode);',
  '}',
].join("\n");

it.live(
  "runs scripts/dev-runner.ts dev:desktop with --home-dir, passes through exit codes, and kills detached descendants on SIGINT",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* temporary;
        const work = path.join(root, "patcher work");
        const workspace = path.join(work, "slots", "workspace-demo");
        const home = path.join(work, "dev-home", "demo");
        const recordFile = path.join(root, "recorded.json");
        const pidsFile = path.join(root, "pids.json");
        yield* fs.makeDirectory(path.join(workspace, "scripts"), { recursive: true });
        yield* fs.makeDirectory(home, { recursive: true });
        yield* fs.writeFileString(path.join(workspace, "package.json"), '{"type":"module"}\n');
        yield* fs.writeFileString(path.join(workspace, "scripts", "dev-runner.ts"), RECORDER_SCRIPT);

        const runWith = (
          targetEnv: Readonly<Record<string, string>>,
          subscribeInterrupt?: (trigger: (signal: NodeJS.Signals) => void) => () => void,
        ) =>
          DevRunner.use((runner) => runner.run({ workspace, home, args: devRunnerArgs(home) })).pipe(
            Effect.provide(
              processDevRunner({
                targetEnv,
                ...(subscribeInterrupt === undefined ? {} : { subscribeInterrupt }),
              }).pipe(Layer.provide(NodeServices.layer)),
            ),
          );

        const [zero, nonZero, interruptOutcome] = yield* Effect.all(
          [
            runWith({ DEV_TEST_RECORD: recordFile, DEV_TEST_MODE: "exit", DEV_TEST_EXIT: "0" }),
            runWith({ DEV_TEST_MODE: "exit", DEV_TEST_EXIT: "42" }),
            Effect.gen(function* () {
              let triggerInterrupt: ((signal: NodeJS.Signals) => void) | undefined;
              const fiber = yield* Effect.forkChild(
                runWith({ DEV_TEST_MODE: "wait", DEV_TEST_PIDS: pidsFile }, (trigger) => {
                  triggerInterrupt = trigger;
                  return () => {
                    triggerInterrupt = undefined;
                  };
                }),
              );
              yield* waitForFile(pidsFile);
              const pids = yield* decodePids(yield* fs.readFileString(pidsFile));
              yield* Effect.sleep("50 millis");
              triggerInterrupt?.("SIGINT");
              const interrupted = yield* Fiber.join(fiber);
              yield* waitForDead([pids.leader, pids.child, pids.detached]);
              return {
                interrupted,
                remaining: [pids.leader, pids.child, pids.detached].filter(alive).length,
              };
            }),
          ],
          { concurrency: "unbounded" },
        );
        const recorded = yield* decodeRecorded(yield* fs.readFileString(recordFile));
        const realWorkspace = yield* fs.realPath(workspace);
        expect({ zero, nonZero, recorded, interruptOutcome }).toEqual({
          zero: { kind: "exited", code: 0 },
          nonZero: { kind: "exited", code: 42 },
          recorded: {
            cwd: realWorkspace,
            args: ["dev:desktop", "--home-dir", home],
            t3CodeHome: home,
          },
          interruptOutcome: {
            interrupted: { kind: "interrupted" },
            remaining: 0,
          },
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
