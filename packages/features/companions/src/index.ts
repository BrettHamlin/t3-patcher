// Companion upgrades: other tools' upgrade commands, run in order after an install passes, so a machine that only
// gets updates through the patcher keeps those tools current too. No I/O: a platform package runs the commands
// (CompanionRunner), and the composition root says where each change goes (CompanionProgress).
import { type Companion, type CompanionResult, type RunReport, UnknownCompanion } from "@app/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** How a companion's command ended: it exited, it was stopped at its timeout, it was killed by a signal before it
 * exited (it keeps what it wrote), or it couldn't be started. */
export type CompanionEnd =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "timed-out" }
  | { readonly kind: "killed"; readonly reason: string }
  | { readonly kind: "unstartable"; readonly reason: string };

/** What running a companion's command left: how it ended, how long it ran, and the end of its stdout and stderr. */
export interface CompanionExit {
  readonly end: CompanionEnd;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CompanionRunnerShape {
  /** The log `companion`'s run writes its stdout and stderr to. */
  readonly log: (companion: Companion) => string;
  /**
   * Run `companion.command` without a shell in `companion.cwd`, its output to its log, and stop it (with whatever it
   * started) after `companion.timeoutSeconds`. Never fails: a command that can't be started is an end too.
   */
  readonly run: (companion: Companion) => Effect.Effect<CompanionExit>;
}
export class CompanionRunner extends Context.Service<CompanionRunner, CompanionRunnerShape>()(
  "@app/companions/CompanionRunner",
) {}

/** Hears about the companions' runs as they go: called with every companion's result after each change. */
export interface CompanionProgressShape {
  readonly report: (results: ReadonlyArray<CompanionResult>) => Effect.Effect<void>;
}
export class CompanionProgress extends Context.Service<CompanionProgress, CompanionProgressShape>()(
  "@app/companions/CompanionProgress",
) {}

/** How many lines of a companion's stderr its result keeps. */
export const STDERR_TAIL_LINES = 20;

/** The last line of `text` that isn't blank, trimmed; empty when there's none. */
export const lastLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "") ?? "";

/** The last `count` lines of `text`, without trailing blank lines. */
export const tail = (text: string, count = STDERR_TAIL_LINES): string =>
  text.trimEnd().split("\n").slice(-count).join("\n");

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** `line` as JSON, when it is JSON. */
export const summaryOf = (line: string): Option.Option<Schema.Json> => (line === "" ? Option.none() : decodeJson(line));

/** A companion waiting its turn. */
export const pending = (companion: Companion): CompanionResult => ({
  id: companion.id,
  status: "pending",
  exitCode: null,
  durationMs: 0,
  lastLine: "",
  stderrTail: "",
  log: "",
});

/** A companion's result once its command has ended: exit 0 passed; any other exit, or no start, failed. */
export const finished = (companion: Companion, log: string, exit: CompanionExit): CompanionResult => {
  const last = lastLine(exit.stdout);
  const summary = summaryOf(last);
  const shared = {
    id: companion.id,
    durationMs: Math.max(0, Math.round(exit.durationMs)),
    lastLine: last,
    ...(Option.isSome(summary) ? { summary: summary.value } : {}),
    log,
  };
  switch (exit.end.kind) {
    case "exited":
      return {
        ...shared,
        status: exit.end.code === 0 ? "passed" : "failed",
        exitCode: exit.end.code,
        stderrTail: tail(exit.stderr),
      };
    case "timed-out":
      return { ...shared, status: "timed-out", exitCode: null, stderrTail: tail(exit.stderr) };
    case "killed":
      return { ...shared, status: "failed", exitCode: null, stderrTail: tail(`${exit.stderr.trimEnd()}\n${exit.end.reason}`.trim()) };
    case "unstartable":
      return { ...shared, status: "failed", exitCode: null, stderrTail: exit.end.reason };
  }
};

/** The companions that are on, in order: the ones an install runs. */
export const companionsOn = (companions: ReadonlyArray<Companion>): ReadonlyArray<Companion> =>
  companions.filter((companion) => companion.enabled);

/**
 * The companions a run starts, in order: the one named `only`, on or off (naming one is asking to run it), else every
 * one that's on.
 */
export const chosen = (
  companions: ReadonlyArray<Companion>,
  only?: string,
): Effect.Effect<ReadonlyArray<Companion>, UnknownCompanion> => {
  if (only === undefined) return Effect.succeed(companionsOn(companions));
  const found = companions.find((companion) => companion.id === only);
  return found === undefined ? Effect.fail(new UnknownCompanion({ id: only })) : Effect.succeed([found]);
};

/**
 * Whether companions follow `report`: a desktop run that installed, with every install step passed and no step
 * failed. A run that didn't install, stopped before installing, or built for a phone leaves them alone.
 */
export const afterInstall = (report: RunReport): boolean => {
  const installs = report.steps.filter((step) => step.kind === "install");
  return (
    report.install &&
    (report.platform ?? "desktop") === "desktop" &&
    installs.length > 0 &&
    installs.every((step) => step.status === "passed") &&
    !report.steps.some((step) => step.status === "failed")
  );
};

/** `report` with the companions' results; its steps are left as they are. */
export const withCompanions = (report: RunReport, results: ReadonlyArray<CompanionResult>): RunReport => ({
  ...report,
  companions: results,
});

/**
 * The results `report` already has with `results` in place of those with the same id (in their place), then the rest
 * of `results`: a companion run by hand replaces only its own result.
 */
export const mergedCompanions = (
  report: RunReport,
  results: ReadonlyArray<CompanionResult>,
): ReadonlyArray<CompanionResult> => {
  const kept = report.companions ?? [];
  return [
    ...kept.map((each) => results.find((result) => result.id === each.id) ?? each),
    ...results.filter((result) => !kept.some((each) => each.id === result.id)),
  ];
};

/** What a companion left pending or running says when the patcher stopped before it finished. */
export const INTERRUPTED = "interrupted: the patcher stopped before this companion finished";

/**
 * `report` as it stands once no run is going: a companion it still has pending or running never finished (the
 * patcher was stopped), so it failed, interrupted. Unchanged when there's none.
 */
export const withInterrupted = (report: RunReport): RunReport =>
  report.companions === undefined ||
  !report.companions.some((each) => each.status === "pending" || each.status === "running")
    ? report
    : withCompanions(
        report,
        report.companions.map((each) =>
          each.status === "pending" || each.status === "running"
            ? { ...each, status: "failed", exitCode: null, stderrTail: INTERRUPTED }
            : each,
        ),
      );

/**
 * Run `companions` in order, one at a time, reporting every result after each change: all pending first, then each
 * running and finished in turn. Never fails: a companion that fails, times out or can't start is recorded, and the
 * next one still runs. Returns every result.
 */
export const runCompanions: (
  companions: ReadonlyArray<Companion>,
) => Effect.Effect<ReadonlyArray<CompanionResult>, never, CompanionRunner | CompanionProgress> = Effect.fn(
  "runCompanions",
)(function* (companions) {
  const runner = yield* CompanionRunner;
  const progress = yield* CompanionProgress;
  let results: ReadonlyArray<CompanionResult> = companions.map(pending);
  const change = (index: number, result: CompanionResult) => {
    results = results.map((each, at) => (at === index ? result : each));
    return progress.report(results);
  };
  yield* progress.report(results);
  for (const [index, companion] of companions.entries()) {
    const log = runner.log(companion);
    yield* change(index, { ...pending(companion), status: "running", log });
    const exit = yield* runner.run(companion);
    yield* change(index, finished(companion, log, exit));
  }
  return results;
});

/** `ms` as hours, minutes and seconds ("1h 2m 3s", "4m 5s", "6s"), or milliseconds under a second ("250ms"). */
export const took = (ms: number): string => {
  if (ms < 1000) return `${ms}ms`;
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
};

/**
 * What a companion's result says besides its status, for the window and the command line: how it ended and how long
 * it took, its JSON summary, the end of its stderr when it didn't pass, and its log. Empty while it's pending.
 */
export const companionNote = (result: CompanionResult): string => {
  switch (result.status) {
    case "pending":
      return "";
    case "running":
      return `log ${result.log}`;
    case "passed":
    case "failed":
    case "timed-out": {
      const how =
        result.status === "timed-out"
          ? `timed out after ${took(result.durationMs)}`
          : result.exitCode === null
            ? "ended without an exit code"
            : `exit ${result.exitCode} in ${took(result.durationMs)}`;
      const summary = result.summary === undefined ? [] : [`summary ${JSON.stringify(result.summary)}`];
      const stderr = result.status === "passed" || result.stderrTail === "" ? [] : [result.stderrTail];
      return [[how, ...summary].join("; "), ...stderr, `log ${result.log}`].join("\n");
    }
  }
};
