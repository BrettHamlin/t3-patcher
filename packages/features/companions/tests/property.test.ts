// Random lists of companions with random outcomes, checked against a model of the spec. Seeded, so a failure prints a
// seed and the list that reproduces it; no library.
import { type Companion, CompanionId, type CompanionResult } from "@app/contracts";
import { chosen, type CompanionExit, CompanionProgress, CompanionRunner, runCompanions } from "@app/companions";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

const generator = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const id = Schema.decodeSync(CompanionId);

interface Out {
  readonly stdout: string;
  readonly lastLine: string;
  readonly summary?: unknown;
}

/** Stdout endings the runner can leave, and what the spec says the result keeps of each. */
const STDOUTS = [
  { stdout: "", lastLine: "" },
  { stdout: "upgraded\n", lastLine: "upgraded" },
  { stdout: 'log\n{"status":"ok","n":2}\n', lastLine: '{"status":"ok","n":2}', summary: { status: "ok", n: 2 } },
  { stdout: '{"status":"ok"}\n\n  \n', lastLine: '{"status":"ok"}', summary: { status: "ok" } },
  { stdout: "[1, 2]", lastLine: "[1, 2]", summary: [1, 2] },
  { stdout: "{not json\n", lastLine: "{not json" },
] as const satisfies ReadonlyArray<Out>;

type Outcome = "ok" | "fails" | "times-out" | "killed" | "unstartable";

/**
 * The spec: the companions that are on run in list order (or just the one named, on or off); each passes on exit 0
 * and fails on any other exit, when a signal kills it (keeping its stderr) or when it can't start, keeps its last
 * stdout line (and that line's JSON) and the end of its stderr; one failing never stops the next. Progress hears all of them pending, then each running and
 * finished, so each report is finished ones, at most one running, then pending ones.
 */
const model = (
  companion: Companion,
  outcome: Outcome,
  code: number,
  durationMs: number,
  out: Out,
): CompanionResult => {
  const log = `/logs/${companion.id}.log`;
  const shared = {
    id: companion.id,
    durationMs,
    lastLine: out.lastLine,
    ...(out.summary === undefined ? {} : { summary: Schema.decodeUnknownSync(Schema.Json)(out.summary) }),
    log,
  };
  switch (outcome) {
    case "ok":
      return { ...shared, status: "passed", exitCode: 0, stderrTail: "err" };
    case "fails":
      return { ...shared, status: "failed", exitCode: code, stderrTail: "err" };
    case "times-out":
      return { ...shared, status: "timed-out", exitCode: null, stderrTail: "err" };
    case "killed":
      return { ...shared, status: "failed", exitCode: null, stderrTail: "err\nkilled by a signal" };
    case "unstartable":
      return { ...shared, status: "failed", exitCode: null, stderrTail: "couldn't start" };
  }
};

const exitFor = (outcome: Outcome, code: number, durationMs: number, stdout: string): CompanionExit => {
  switch (outcome) {
    case "ok":
      return { end: { kind: "exited", code: 0 }, durationMs, stdout, stderr: "err\n" };
    case "fails":
      return { end: { kind: "exited", code }, durationMs, stdout, stderr: "err\n" };
    case "times-out":
      return { end: { kind: "timed-out" }, durationMs, stdout, stderr: "err\n" };
    case "killed":
      return { end: { kind: "killed", reason: "killed by a signal" }, durationMs, stdout, stderr: "err\n" };
    case "unstartable":
      return { end: { kind: "unstartable", reason: "couldn't start" }, durationMs, stdout, stderr: "" };
  }
};

const settled = (status: CompanionResult["status"]): boolean =>
  status === "passed" || status === "failed" || status === "timed-out";

it.effect("matches the model over 300 random lists of companions", () =>
  Effect.gen(function* () {
    const outcomes: ReadonlyArray<Outcome> = ["ok", "fails", "times-out", "killed", "unstartable"];
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = generator(seed);
      const pick = <A>(items: ReadonlyArray<A>): A | undefined => items[Math.floor(random() * items.length)];
      const count = Math.floor(random() * 6);
      const plans = Array.from({ length: count }, (_, index) => {
        const companion: Companion = {
          id: id(`c${index}`),
          cwd: `/tools/c${index}`,
          command: [`bin/c${index}`],
          enabled: random() < 0.7,
          timeoutSeconds: 1 + Math.floor(random() * 3600),
        };
        return {
          companion,
          outcome: pick(outcomes) ?? "ok",
          code: 1 + Math.floor(random() * 120),
          durationMs: Math.floor(random() * 5_000_000),
          out: pick<Out>(STDOUTS) ?? { stdout: "", lastLine: "" },
        };
      });
      const named = random() < 0.25 && plans.length > 0 ? pick(plans)?.companion.id : undefined;
      const story = `${plans.map((p) => `${p.companion.id}${p.companion.enabled ? "" : " (off)"} ${p.outcome}`).join(", ")}${named === undefined ? "" : `; only ${named}`}`;

      const ran = yield* Ref.make<ReadonlyArray<string>>([]);
      const reports = yield* Ref.make<ReadonlyArray<ReadonlyArray<CompanionResult>>>([]);
      const layer = Layer.mergeAll(
        Layer.succeed(CompanionRunner)({
          log: (companion) => `/logs/${companion.id}.log`,
          run: (companion) =>
            Effect.gen(function* () {
              yield* Ref.update(ran, (all) => [...all, companion.id]);
              const plan = plans.find((p) => p.companion.id === companion.id);
              if (plan === undefined) return yield* Effect.die("ran a companion that isn't in the list");
              return exitFor(plan.outcome, plan.code, plan.durationMs, plan.out.stdout);
            }),
        }),
        Layer.succeed(CompanionProgress)({ report: (results) => Ref.update(reports, (all) => [...all, results]) }),
      );

      const list = plans.map((p) => p.companion);
      const picked = yield* chosen(list, named);
      const results = yield* runCompanions(picked).pipe(Effect.provide(layer));

      const expectedPlans = plans.filter((p) => (named === undefined ? p.companion.enabled : p.companion.id === named));
      const expected = expectedPlans.map((p) => model(p.companion, p.outcome, p.code, p.durationMs, p.out));
      const seen = yield* Ref.get(reports);
      const shapes = seen.map((report) => report.map((each) => each.status));
      const wellOrdered = shapes.every((statuses) => {
        const firstUnsettled = statuses.findIndex((status) => !settled(status));
        const rest = firstUnsettled === -1 ? [] : statuses.slice(firstUnsettled);
        const [head, ...after] = rest;
        return (head === undefined || head === "pending" || head === "running") && after.every((status) => status === "pending");
      });
      expect(
        { results, ran: yield* Ref.get(ran), reports: seen.length, last: seen.at(-1), wellOrdered },
        `seed ${seed}: ${story}`,
      ).toEqual({
        results: expected,
        ran: expectedPlans.map((p) => p.companion.id),
        reports: 1 + 2 * expected.length,
        last: expected,
        wellOrdered: true,
      });
    }
  }),
);
