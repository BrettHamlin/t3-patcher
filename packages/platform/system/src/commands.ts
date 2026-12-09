import type { PatchManifest } from "@app/contracts";
import { type Attempt, Resolver, RunLog, Shell } from "@app/apply";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { couldnt, failureSummary, lastLines, runLogged, stepFailed } from "./process.ts";

const fileName = (name: string): string => name.replace(/[^A-Za-z0-9._-]+/g, "-");

const logFileName = (name: string, attempt: Attempt): string =>
  attempt === "solo-rerun" ? `${fileName(name)}.solo-rerun.log` : `${fileName(name)}.log`;

/** Runs commands with /bin/sh; each command's output goes to `<logs>/<command name>.log` (or `.solo-rerun.log` on retry). */
export const commandShell = (
  logs: string,
  defaults: Readonly<Record<string, string>> = {},
): Layer.Layer<Shell, never, ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Shell)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return {
        run: Effect.fn("Shell.run")(function* (folder, command, env, attempt = "initial") {
          yield* fs.makeDirectory(logs, { recursive: true }).pipe(Effect.mapError(() => stepFailed(`couldn't make ${logs}`)));
          const log = path.join(logs, logFileName(command.name, attempt));
          const result = yield* runLogged(spawner, fs, { folder, script: command.run, env, defaults, log });
          if (result.code !== 0) {
            return yield* stepFailed(`${command.name} failed (exit ${result.code}; log ${log}): ${failureSummary(result.output)}`);
          }
        }),
      };
    }),
  );

/** Writes run-level diagnostics to `<logs>/patcher/run.log`, cleared at the start of each run; command logs are files directly in `<logs>`, so no command name can reach it. */
export const runLog = (
  logs: string,
): Layer.Layer<RunLog, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(RunLog)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join(logs, "patcher");
      const file = path.join(folder, "run.log");
      return {
        reset: fs.remove(file, { force: true }).pipe(Effect.ignore),
        write: Effect.fn("RunLog.write")(function* (line: string) {
          yield* Effect.gen(function* () {
            yield* fs.makeDirectory(folder, { recursive: true });
            yield* fs.writeFileString(file, `${line}\n`, { flag: "a" });
          }).pipe(Effect.ignore);
        }),
      };
    }),
  );

const prompt = (patch: PatchManifest, files: ReadonlyArray<string>): string =>
  [
    `# Resolve the conflicts of patch "${patch.title}"`,
    "",
    "This folder is the app's source at a newer version than the patch was made for. The patch below was applied",
    "over it, and some of its changes didn't fit.",
    "",
    "## The patch",
    "",
    `- Name: ${patch.id}`,
    `- Title: ${patch.title}`,
    `- Made for version ${patch.base.version} (commit ${patch.base.commit})`,
    "",
    patch.summary,
    "",
    "## Files with conflicts",
    "",
    "Each has conflict markers (<<<<<<< / ======= / >>>>>>>), or a `.rej` file beside it holding the changes that",
    "didn't apply (if upstream deleted or moved the file, only its `.rej` file exists; if upstream also added the",
    "file, the `.rej` file holds the patch's version).",
    "",
    ...files.map((file) => `- ${file}`),
    "",
    "## What to do",
    "",
    "- Resolve each file so that upstream's changes are kept AND the patch's intent is preserved.",
    "- If a conflicted file was deleted or moved upstream, check git history to see where its logic moved and apply the patch's intent there (or drop the change if the code it touched was removed).",
    "- Remove every conflict marker, and delete the `.rej` files once their changes are in.",
    "- Don't run package installs, codegen, builds, typechecks, linters, or test suites: the patcher runs setup, checks, build, and journeys automatically once all patches are applied.",
    "- Don't change unrelated files, and don't commit.",
    "- Only edit files. Don't install packages, build, run tests or type checks, or open apps, browsers or computer use: the patcher runs every check after you finish.",
    "",
  ].join("\n");

/** Resolves conflicts by running `command` (an agent) with /bin/sh in the workspace; $T3_PATCHER_PROMPT names the task. */
export const commandResolver = (input: {
  readonly command: string;
  readonly logs: string;
  readonly defaults?: Readonly<Record<string, string>>;
}): Layer.Layer<Resolver, never, ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Resolver)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      return {
        resolve: Effect.fn("Resolver.resolve")(function* (workspace, patch, files) {
          yield* fs.makeDirectory(input.logs, { recursive: true }).pipe(Effect.mapError(couldnt(`make ${input.logs}`)));
          const file = path.join(input.logs, `resolve-${patch.id}.md`);
          yield* fs.writeFileString(file, prompt(patch, files)).pipe(Effect.mapError(couldnt(`write ${file}`)));
          const log = path.join(input.logs, `resolve-${patch.id}.log`);
          const result = yield* runLogged(spawner, fs, {
            folder: workspace,
            script: input.command,
            env: { T3_PATCHER_PROMPT: file },
            ...(input.defaults === undefined ? {} : { defaults: input.defaults }),
            log,
          });
          if (result.code !== 0) {
            return yield* stepFailed(`resolver failed (exit ${result.code}; log ${log}): ${lastLines(result.output)}`);
          }
        }),
      };
    }),
  );
