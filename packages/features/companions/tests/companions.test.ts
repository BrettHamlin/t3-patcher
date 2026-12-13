import {
  type Companion,
  CompanionId,
  type CompanionResult,
  type RunReport,
  Settings,
  type Step,
  UnknownCompanion,
} from "@app/contracts";
import {
  afterInstall,
  chosen,
  companionNote,
  type CompanionExit,
  CompanionProgress,
  CompanionRunner,
  INTERRUPTED,
  lastLine,
  mergedCompanions,
  runCompanions,
  summaryOf,
  tail,
  took,
  withCompanions,
  withInterrupted,
} from "@app/companions";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

const id = Schema.decodeSync(CompanionId);

const companion = (name: string, enabled = true): Companion => ({
  id: id(name),
  cwd: `/tools/${name}`,
  command: ["bin/upgrade", "--json"],
  enabled,
  timeoutSeconds: 3600,
});

const exited = (code: number, stdout = "", stderr = "", durationMs = 1500): CompanionExit => ({
  end: { kind: "exited", code },
  durationMs,
  stdout,
  stderr,
});

/** A runner whose companions end as `exits` says (exit 0 otherwise), and a progress that keeps every report. */
const fakes = (exits: Readonly<Record<string, CompanionExit>>) =>
  Effect.gen(function* () {
    const ran = yield* Ref.make<ReadonlyArray<string>>([]);
    const reports = yield* Ref.make<ReadonlyArray<ReadonlyArray<CompanionResult>>>([]);
    const layer = Layer.mergeAll(
      Layer.succeed(CompanionRunner)({
        log: (each) => `/work/logs/companions/${each.id}.log`,
        run: (each) =>
          Ref.update(ran, (all) => [...all, each.id]).pipe(Effect.as(exits[each.id] ?? exited(0))),
      }),
      Layer.succeed(CompanionProgress)({
        report: (results) => Ref.update(reports, (all) => [...all, results]),
      }),
    );
    return { ran, reports, layer };
  });

const result = (name: string, fields: Partial<CompanionResult>): CompanionResult => ({
  id: id(name),
  status: "pending",
  exitCode: null,
  durationMs: 0,
  lastLine: "",
  stderrTail: "",
  log: "",
  ...fields,
});

const step = (kind: Step["kind"], status: Step["status"]): Step => ({ kind, name: kind, status, note: "" });
const report = (fields: Partial<RunReport>): RunReport => ({
  version: "1.0.0",
  install: true,
  steps: [step("source", "passed"), step("build", "passed"), step("install", "passed")],
  ...fields,
});

const decode = (companions: unknown) =>
  Schema.decodeUnknownOption(Settings)({
    patches: "/p",
    work: "/w",
    resolver: "r",
    target: { name: "T", repository: "/r", tag: "v{version}", installed: "/a", built: "b", checks: [], build: [], env: {} },
    ...(companions === undefined ? {} : { companions }),
  }).pipe(Option.map((settings) => settings.companions));

describe("running companions", () => {
  it.effect("runs each one in order and reports every change: all pending, then each running and finished", () =>
    Effect.gen(function* () {
      const { ran, reports, layer } = yield* fakes({
        "ai-insight": exited(0, 'fetching\n{"status":"upgraded","steps":3}\n\n', "applying sql\n", 61_000),
        other: exited(0, "done\n", "", 250),
      });
      const results = yield* runCompanions([companion("ai-insight"), companion("other")]).pipe(Effect.provide(layer));
      const insightDone = result("ai-insight", {
        status: "passed",
        exitCode: 0,
        durationMs: 61_000,
        lastLine: '{"status":"upgraded","steps":3}',
        summary: { status: "upgraded", steps: 3 },
        stderrTail: "applying sql",
        log: "/work/logs/companions/ai-insight.log",
      });
      const otherDone = result("other", {
        status: "passed",
        exitCode: 0,
        durationMs: 250,
        lastLine: "done",
        log: "/work/logs/companions/other.log",
      });
      expect({ results, ran: yield* Ref.get(ran), reports: yield* Ref.get(reports) }).toEqual({
        results: [insightDone, otherDone],
        ran: ["ai-insight", "other"],
        reports: [
          [result("ai-insight", {}), result("other", {})],
          [result("ai-insight", { status: "running", log: "/work/logs/companions/ai-insight.log" }), result("other", {})],
          [insightDone, result("other", {})],
          [insightDone, result("other", { status: "running", log: "/work/logs/companions/other.log" })],
          [insightDone, otherDone],
        ],
      });
    }),
  );

  it.effect("records a failure, a timeout and a command that can't start, and still runs the next one", () =>
    Effect.gen(function* () {
      const { ran, layer } = yield* fakes({
        broken: exited(2, "", "step 1\nmigration 3 failed\n", 4000),
        slow: { end: { kind: "timed-out" }, durationMs: 3_600_000, stdout: "backfilling\n", stderr: "still going\n" },
        missing: { end: { kind: "unstartable", reason: "no such folder /tools/missing" }, durationMs: 3, stdout: "", stderr: "" },
        killed: { end: { kind: "killed", reason: "killed by SIGKILL" }, durationMs: 900, stdout: "half\n", stderr: "copying\n" },
      });
      const results = yield* runCompanions([
        companion("broken"),
        companion("slow"),
        companion("missing"),
        companion("killed"),
        companion("last"),
      ]).pipe(Effect.provide(layer));
      expect({ results, ran: yield* Ref.get(ran) }).toEqual({
        results: [
          result("broken", {
            status: "failed",
            exitCode: 2,
            durationMs: 4000,
            stderrTail: "step 1\nmigration 3 failed",
            log: "/work/logs/companions/broken.log",
          }),
          result("slow", {
            status: "timed-out",
            durationMs: 3_600_000,
            lastLine: "backfilling",
            stderrTail: "still going",
            log: "/work/logs/companions/slow.log",
          }),
          result("missing", {
            status: "failed",
            durationMs: 3,
            stderrTail: "no such folder /tools/missing",
            log: "/work/logs/companions/missing.log",
          }),
          result("killed", {
            status: "failed",
            durationMs: 900,
            lastLine: "half",
            stderrTail: "copying\nkilled by SIGKILL",
            log: "/work/logs/companions/killed.log",
          }),
          result("last", {
            status: "passed",
            exitCode: 0,
            durationMs: 1500,
            log: "/work/logs/companions/last.log",
          }),
        ],
        ran: ["broken", "slow", "missing", "killed", "last"],
      });
    }),
  );

  it.effect("with no companions reports one empty list and runs nothing", () =>
    Effect.gen(function* () {
      const { ran, reports, layer } = yield* fakes({});
      const results = yield* runCompanions([]).pipe(Effect.provide(layer));
      expect({ results, ran: yield* Ref.get(ran), reports: yield* Ref.get(reports) }).toEqual({
        results: [],
        ran: [],
        reports: [[]],
      });
    }),
  );
});

describe("output", () => {
  it("takes the last line that isn't blank, its JSON when it is JSON, and the end of stderr", () => {
    const stderr = Array.from({ length: 30 }, (_, k) => `line ${k + 1}`).join("\n");
    expect({
      last: lastLine('one\n  {"ok": true}  \n\n   \n'),
      none: lastLine("\n \n"),
      json: summaryOf('{"ok": true}'),
      number: summaryOf("42"),
      text: summaryOf("upgraded to 1.2"),
      empty: summaryOf(""),
      tail: tail(`${stderr}\n\n`),
      short: tail("only\n"),
    }).toEqual({
      last: '{"ok": true}',
      none: "",
      json: Option.some({ ok: true }),
      number: Option.some(42),
      text: Option.none(),
      empty: Option.none(),
      tail: Array.from({ length: 20 }, (_, k) => `line ${k + 11}`).join("\n"),
      short: "only",
    });
  });

  it("says how each one ended, how long it took, its summary, the end of stderr when it didn't pass, and its log", () => {
    const log = "/work/logs/companions/x.log";
    expect([
      companionNote(result("x", {})),
      companionNote(result("x", { status: "running", log })),
      companionNote(result("x", { status: "passed", exitCode: 0, durationMs: 3_723_000, summary: { ok: true }, stderrTail: "warn", log })),
      companionNote(result("x", { status: "failed", exitCode: 1, durationMs: 65_000, stderrTail: "boom\nbang", log })),
      companionNote(result("x", { status: "timed-out", durationMs: 3_600_000, stderrTail: "", log })),
      companionNote(result("x", { status: "failed", durationMs: 2, stderrTail: "no such file bin/upgrade", log })),
    ]).toEqual([
      "",
      `log ${log}`,
      `exit 0 in 1h 2m 3s; summary {"ok":true}\nlog ${log}`,
      `exit 1 in 1m 5s\nboom\nbang\nlog ${log}`,
      `timed out after 1h 0m 0s\nlog ${log}`,
      `ended without an exit code\nno such file bin/upgrade\nlog ${log}`,
    ]);
  });

  it("writes durations in hours, minutes and seconds, or milliseconds under a second", () => {
    expect([took(0), took(999), took(1000), took(59_999), took(60_000), took(3_599_000), took(3_600_000)]).toEqual([
      "0ms",
      "999ms",
      "1s",
      "59s",
      "1m 0s",
      "59m 59s",
      "1h 0m 0s",
    ]);
  });
});

describe("which companions run", () => {
  it.effect("every one that's on, in order; or the one named, even when it's off; a name not in settings is refused", () =>
    Effect.gen(function* () {
      const list = [companion("a"), companion("b", false), companion("c")];
      const unknown = yield* chosen(list, "zzz").pipe(Effect.flip);
      expect({
        on: (yield* chosen(list)).map((each) => each.id),
        named: (yield* chosen(list, "b")).map((each) => each.id),
        unknown,
        none: yield* chosen([]),
      }).toEqual({ on: ["a", "c"], named: ["b"], unknown: new UnknownCompanion({ id: "zzz" }), none: [] });
    }),
  );

  it("follow a desktop run whose install passed, and no other", () => {
    expect({
      installed: afterInstall(report({})),
      desktop: afterInstall(report({ platform: "desktop" })),
      updated: afterInstall(report({ steps: [step("pull", "passed"), step("install", "passed")] })),
      notInstalling: afterInstall(report({ install: false, steps: [step("source", "passed"), step("build", "passed")] })),
      installFailed: afterInstall(report({ steps: [step("build", "passed"), step("install", "failed")] })),
      stoppedEarly: afterInstall(report({ steps: [step("build", "failed"), step("install", "skipped")] })),
      unfinished: afterInstall(report({ steps: [step("build", "passed"), step("install", "running")] })),
      phone: afterInstall(report({ platform: "android", steps: [step("build", "passed"), step("install", "passed")] })),
      pullFailed: afterInstall(report({ steps: [step("pull", "failed")] })),
    }).toEqual({
      installed: true,
      desktop: true,
      updated: true,
      notInstalling: false,
      installFailed: false,
      stoppedEarly: false,
      unfinished: false,
      phone: false,
      pullFailed: false,
    });
  });

  it("are added to the report without changing its steps", () => {
    const results = [result("a", { status: "running", log: "/l" })];
    expect(withCompanions(report({}), results)).toEqual({ ...report({}), companions: results });
  });

  it("run by hand replace only their own results, in place, and add new ones after", () => {
    const a = result("a", { status: "passed", exitCode: 0, log: "/a" });
    const b = result("b", { status: "failed", exitCode: 1, log: "/b" });
    const bAgain = result("b", { status: "running", log: "/b" });
    const c = result("c", { status: "pending" });
    expect({
      none: mergedCompanions(report({}), [c]),
      replaced: mergedCompanions(report({ companions: [a, b] }), [bAgain, c]),
    }).toEqual({ none: [c], replaced: [a, bAgain, c] });
  });

  it("left pending or running by a stopped patcher show as failed, interrupted", () => {
    const done = result("a", { status: "passed", exitCode: 0, log: "/a" });
    const running = result("b", { status: "running", log: "/b" });
    const waiting = result("c", {});
    const interrupted = { status: "failed" as const, exitCode: null, stderrTail: INTERRUPTED };
    expect({
      noCompanions: withInterrupted(report({})),
      finished: withInterrupted(report({ companions: [done] })),
      stopped: withInterrupted(report({ companions: [done, running, waiting] })),
    }).toEqual({
      noCompanions: report({}),
      finished: report({ companions: [done] }),
      stopped: report({ companions: [done, { ...running, ...interrupted }, { ...waiting, ...interrupted }] }),
    });
  });
});

describe("settings", () => {
  it("are optional, default to on with an hour's timeout (a week at most), and need an absolute folder, a command and different ids", () => {
    const insight = { id: "ai-insight", cwd: "/Users/me/Code/ai-insight-mcp", command: ["deploy/upgrade.sh", "--json"] };
    expect({
      none: decode(undefined),
      defaults: decode([insight]),
      given: decode([{ ...insight, enabled: false, timeoutSeconds: 60 }]),
      relative: decode([{ ...insight, cwd: "Code/ai-insight-mcp" }]),
      noCommand: decode([{ ...insight, command: [] }]),
      blankArg: decode([{ ...insight, command: [""] }]),
      zeroTimeout: decode([{ ...insight, timeoutSeconds: 0 }]),
      week: decode([{ ...insight, timeoutSeconds: 604_800 }]),
      overAWeek: decode([{ ...insight, timeoutSeconds: 604_801 }]),
      badId: decode([{ ...insight, id: "AI Insight" }]),
      twice: decode([insight, { ...insight, cwd: "/elsewhere" }]),
    }).toEqual({
      none: Option.some(undefined),
      defaults: Option.some([{ ...insight, id: id("ai-insight"), enabled: true, timeoutSeconds: 3600 }]),
      given: Option.some([{ ...insight, id: id("ai-insight"), enabled: false, timeoutSeconds: 60 }]),
      relative: Option.none(),
      noCommand: Option.none(),
      blankArg: Option.none(),
      zeroTimeout: Option.none(),
      week: Option.some([{ ...insight, id: id("ai-insight"), enabled: true, timeoutSeconds: 604_800 }]),
      overAWeek: Option.none(),
      badId: Option.none(),
      twice: Option.none(),
    });
  });
});
