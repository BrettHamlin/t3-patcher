import { Progress } from "@app/apply";
import type { CompanionResult, RunReport } from "@app/contracts";
import { loadReport, loadSettings } from "@app/files";
import { companionRuns, publishedWorld, type World } from "@app/fixtures";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { command } from "../src/cliProgram.ts";
import { applyStack, type RecordSource, servicesFor, updateStack } from "../src/services.ts";

const noop = (): void => {};

const source = { feeds: [], update: undefined } as const satisfies RecordSource;

/** A new folder (its real path) holding a published world, removed after `use`. */
const inWorld = async <A>(world: World, use: (data: string) => Promise<A>): Promise<A> => {
  const { data, remove } = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix: "companions-" }));
      return { data: made, remove: fs.remove(made, { recursive: true, force: true }) };
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  try {
    await publishedWorld(data, world);
    return await use(data);
  } finally {
    await Effect.runPromise(remove.pipe(Effect.provide(NodeServices.layer)));
  }
};

/** A companion's result without its duration, which depends on the machine: whether it's a whole number of ms. */
const steady = ({ durationMs, ...rest }: CompanionResult) => ({ ...rest, timed: Number.isInteger(durationMs) && durationMs >= 0 });

/** Run `operation` with the real services over the world in `data`, recording each report Progress hears. */
const runIn = (data: string, operation: "update" | "apply" | "apply --install") =>
  Effect.runPromise(
    Effect.gen(function* () {
      const settings = yield* loadSettings(data);
      const reports = yield* Ref.make<ReadonlyArray<RunReport>>([]);
      const progress = Layer.succeed(Progress)({ report: (report) => Ref.update(reports, (all) => [...all, report]) });
      const services = Layer.mergeAll(servicesFor(data, settings), progress, NodeServices.layer);
      const report =
        operation === "update"
          ? yield* updateStack(data, settings, {}, source).pipe(Effect.provide(services))
          : yield* applyStack(data, settings, operation === "apply --install", source).pipe(Effect.provide(services));
      return { report, reports: yield* Ref.get(reports), lastRun: yield* loadReport(data) };
    }).pipe(Effect.provide(NodeServices.layer)),
  );

/** Run the command line with `argv` against the world in `data`: its exit code (or error), what it printed, the last run. */
const cli = (data: string, ...argv: ReadonlyArray<string>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const printed: Array<string> = [];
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
          printed.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
        },
        table: noop,
        time: noop,
        timeEnd: noop,
        timeLog: noop,
        trace: noop,
        warn: noop,
      };
      const ran = yield* command([...argv, "--userdata", data]).pipe(
        Effect.provideService(Console.Console, console),
        Effect.result,
      );
      return {
        code: Result.isSuccess(ran) ? ran.success : ran.failure.message,
        printed: [...printed],
        lastRun: yield* loadReport(data),
      };
    }).pipe(Effect.provide(NodeServices.layer)),
  );

/** What was printed, its durations (which depend on the machine) as "<t>". */
const timeless = (printed: ReadonlyArray<string>): ReadonlyArray<string> =>
  printed.map((each) => each.replaceAll(/ in \d+(ms|s)\b/g, " in <t>"));

const statuses = (reports: ReadonlyArray<RunReport>) =>
  reports.flatMap((report) => (report.companions === undefined ? [] : [report.companions.map((each) => each.status)]));

describe("companion upgrades", () => {
  it("run after an update installs, in order, each result kept in the last run as it goes, the steps unchanged", async () => {
    await inWorld(
      { installed: "1.0.0", patches: ["notes-one"], resolver: "stubborn", companions: ["upgrades", "off", "breaks"] },
      async (data) => {
        const seen = await runIn(data, "update");
        const logs = `${data}/work/logs/companions`;
        expect({
          steps: seen.report.steps.map((step) => `${step.status} ${step.kind}`),
          companions: (seen.report.companions ?? []).map(steady),
          lastRun: seen.lastRun,
          heard: statuses(seen.reports),
          lastHeard: seen.reports.at(-1),
          withoutCompanions: seen.reports.findLast((report) => report.companions === undefined)?.steps,
          runs: { upgrades: await companionRuns(data, "upgrades"), off: await companionRuns(data, "off") },
        }).toEqual({
          steps: [
            "passed pull",
            "passed source",
            "passed patch",
            "passed check",
            "passed check",
            "passed build",
            "passed journey",
            "passed install",
          ],
          companions: [
            {
              id: "upgrades",
              status: "passed",
              exitCode: 0,
              lastLine: '{"status":"upgraded","version":"2"}',
              summary: { status: "upgraded", version: "2" },
              stderrTail: "upgrading",
              log: `${logs}/upgrades.log`,
              timed: true,
            },
            {
              id: "breaks",
              status: "failed",
              exitCode: 2,
              lastLine: "",
              stderrTail: "migration 3 failed",
              log: `${logs}/breaks.log`,
              timed: true,
            },
          ],
          lastRun: Option.some(seen.report),
          heard: [
            ["pending", "pending"],
            ["running", "pending"],
            ["passed", "pending"],
            ["passed", "running"],
            ["passed", "failed"],
          ],
          lastHeard: seen.report,
          withoutCompanions: seen.report.steps,
          runs: { upgrades: "--json|two words|\n", off: "(never run)" },
        });
      },
    );
  });

  it("don't run after a run that doesn't install", async () => {
    await inWorld({ installed: "1.0.0", patches: ["notes-one"], resolver: "stubborn", companions: ["upgrades"] }, async (data) => {
      const seen = await runIn(data, "apply");
      expect({
        companions: seen.report.companions,
        heard: statuses(seen.reports),
        runs: await companionRuns(data, "upgrades"),
      }).toEqual({ companions: undefined, heard: [], runs: "(never run)" });
    });
  });

  it("are listed and run by hand from the command line, each replacing only its own result in the last run", async () => {
    await inWorld(
      { installed: "1.0.0", patches: ["notes-one"], resolver: "stubborn", companions: ["upgrades", "off", "breaks"] },
      async (data) => {
        const installed = await runIn(data, "apply --install");
        const list = await cli(data, "companions", "list");
        const off = await cli(data, "companions", "run", "--id", "off");
        const all = await cli(data, "companions", "run");
        const unknown = await cli(data, "companions", "run", "--id", "nope");
        const logs = `${data}/work/logs/companions`;
        const companions = `${data}/companions`;
        expect({
          list: { code: list.code, printed: list.printed },
          off: {
            code: off.code,
            printed: timeless(off.printed),
            steps: Option.map(off.lastRun, (report) => report.steps),
            companions: Option.map(off.lastRun, (report) => (report.companions ?? []).map((each) => `${each.id} ${each.status}`)),
          },
          all: {
            code: all.code,
            printed: timeless(all.printed),
            companions: Option.map(all.lastRun, (report) => (report.companions ?? []).map((each) => `${each.id} ${each.status}`)),
          },
          unknown: unknown.code,
          runs: { off: await companionRuns(data, "off"), upgrades: await companionRuns(data, "upgrades") },
        }).toEqual({
          list: {
            code: 0,
            printed: [
              [
                `upgrades [on] in ${companions}/upgrades: ./upgrade.sh --json 'two words' (timeout 60s)`,
                `off [off] in ${companions}/off: ./upgrade.sh --json 'two words' (timeout 60s)`,
                `breaks [on] in ${companions}/breaks: ./upgrade.sh --json 'two words' (timeout 60s)`,
              ].join("\n"),
            ],
          },
          off: {
            code: 0,
            printed: [
              `[running] companion off — log ${logs}/off.log`,
              `[passed] companion off — exit 0 in <t>; summary {"status":"upgraded","version":"2"}\nlog ${logs}/off.log`,
            ],
            steps: Option.map(installed.lastRun, (report) => report.steps),
            companions: Option.some(["upgrades passed", "breaks failed", "off passed"]),
          },
          all: {
            code: 1,
            printed: [
              `[running] companion upgrades — log ${logs}/upgrades.log`,
              `[passed] companion upgrades — exit 0 in <t>; summary {"status":"upgraded","version":"2"}\nlog ${logs}/upgrades.log`,
              `[running] companion breaks — log ${logs}/breaks.log`,
              `[failed] companion breaks — exit 2 in <t>\nmigration 3 failed\nlog ${logs}/breaks.log`,
            ],
            companions: Option.some(["upgrades passed", "breaks failed", "off passed"]),
          },
          unknown: "no companion named nope in settings",
          runs: { off: "--json|two words|\n", upgrades: "--json|two words|\n--json|two words|\n" },
        });
      },
    );
  });
});
