import { type Patch, type RunReport, type Step, StepFailed } from "@app/contracts";
import { installedRecord, planJourneyConcurrency, Progress, run, Shell, Source, updates } from "@app/apply";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { commit, fakes, patch, resolvedDiff, target } from "./support/fakes.ts";

const folders = { evidence: "/evidence" } as const;

const codes = {
  pending: "-",
  running: "r",
  passed: "P",
  failed: "F",
  skipped: "s",
} as const satisfies Record<Step["status"], string>;

/** Each report Progress saw, as `<version>|<one letter per step status>`. */
const seen = (reports: ReadonlyArray<RunReport>): ReadonlyArray<string> =>
  reports.map((report) => `${report.version}|${report.steps.map((step) => codes[step.status]).join("")}`);

/** What Progress sees when all `count` steps pass. */
const allPassing = (count: number): ReadonlyArray<string> => [
  `|${"-".repeat(count)}`,
  ...Array.from({ length: count }, (_, index) => [
    `${index === 0 ? "" : "0.1.11"}|${"P".repeat(index)}r${"-".repeat(count - index - 1)}`,
    `0.1.11|${"P".repeat(index + 1)}${"-".repeat(count - index - 1)}`,
  ]).flat(),
];

const twoPatches = Effect.fn("twoPatches")(function* () {
  const baseCommit = yield* commit("b");
  const a = yield* patch("a", { baseCommit, checks: [{ name: "unit", run: "bun test a" }] });
  const b = yield* patch("b", { baseCommit });
  return [a, b];
});

const statusOf = (report: RunReport, name: string) => report.steps.find((step) => step.name === name)?.status;

const makeLatch = () => {
  let opened = false;
  const listeners: Array<() => void> = [];
  return {
    wait: Effect.callback<void>((resume) => {
      if (opened) {
        resume(Effect.void);
        return;
      }
      listeners.push(() => resume(Effect.void));
    }),
    open: Effect.sync(() => {
      opened = true;
      for (const notify of listeners.splice(0)) notify();
    }),
  };
};

describe("run", () => {
  it.effect("applies, checks, builds, proves and installs when everything passes", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const report = yield* run(target(), patches, true, folders).pipe(Effect.provide(fake.layer));
      expect(report).toEqual({
        version: "0.1.11",
        install: true,
        steps: [
          { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.11 (v0.1.11)" },
          { kind: "patch", name: "a", status: "passed", note: "applied" },
          { kind: "patch", name: "b", status: "passed", note: "applied" },
          { kind: "check", name: "typecheck", status: "passed", note: "" },
          { kind: "check", name: "a: unit", status: "passed", note: "" },
          { kind: "build", name: "build", status: "passed", note: "" },
          { kind: "journey", name: "a: a-journey", status: "passed", note: "" },
          { kind: "journey", name: "b: b-journey", status: "passed", note: "" },
          { kind: "save", name: "save patches", status: "passed", note: "nothing to save" },
          { kind: "install", name: "install", status: "passed", note: "installed /work/stack/release/T3 Code.app" },
        ],
      });
      const reports = yield* Ref.get(fake.reports);
      expect(seen(reports)).toEqual(allPassing(10));
      expect(reports.at(-1)).toEqual(report);
      expect(yield* Ref.get(fake.events)).toEqual([
        "open v0.1.11 in stack",
        "apply diff:a in /work/stack",
        "commit a: Title a in /work/stack",
        "apply diff:b in /work/stack",
        "commit b: Title b in /work/stack",
        "run typecheck",
        "run unit",
        "run build",
        "run a-journey",
        "run b-journey",
        "install /work/stack/release/T3 Code.app (0.1.11)",
      ]);
      expect(yield* Ref.get(fake.written)).toEqual([]);
      expect(yield* Ref.get(fake.installed)).toEqual(["/work/stack/release/T3 Code.app"]);
      expect(yield* Ref.get(fake.runLog)).toEqual(["journeys: 6 at once (load 0.00 on 12 cores)"]);
    }));

  it.effect("passes the version, source, patches, app and evidence folders to commands", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      yield* run(target(), patches, false, folders).pipe(Effect.provide(fake.layer));
      const env = {
        CI: "1",
        T3_PATCHER_VERSION: "0.1.11",
        T3_PATCHER_SOURCE: "/work/stack",
        T3_PATCHER_PATCHES: JSON.stringify([
          { id: "a", title: "Title a", summary: "Summary a", version: 1 },
          { id: "b", title: "Title b", summary: "Summary b", version: 1 },
        ]),
      };
      const journeyEnv = (id: string) => ({
        ...env,
        T3_PATCHER_APP: "/work/stack/release/T3 Code.app",
        T3_PATCHER_EVIDENCE: `/evidence/${id}/${id}-journey`,
      });
      expect(yield* Ref.get(fake.shellCalls)).toEqual([
        { folder: "/work/stack", command: { name: "typecheck", run: "bun typecheck --tag 0.1.11" }, env, attempt: "initial" },
        { folder: "/work/stack", command: { name: "unit", run: "bun test a" }, env, attempt: "initial" },
        { folder: "/work/stack", command: { name: "build", run: "bun build 0.1.11" }, env, attempt: "initial" },
        { folder: "/work/stack", command: { name: "a-journey", run: "run a-journey" }, env: journeyEnv("a"), attempt: "initial" },
        { folder: "/work/stack", command: { name: "b-journey", run: "run b-journey" }, env: journeyEnv("b"), attempt: "initial" },
      ]);
    }));

  it.effect("without install, has no install step and installs nothing", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const report = yield* run(target({ checks: [] }), patches.slice(1), false, folders).pipe(
        Effect.provide(fake.layer),
      );
      expect(report).toEqual({
        version: "0.1.11",
        install: false,
        steps: [
          { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.11 (v0.1.11)" },
          { kind: "patch", name: "b", status: "passed", note: "applied" },
          { kind: "build", name: "build", status: "passed", note: "" },
          { kind: "journey", name: "b: b-journey", status: "passed", note: "" },
          { kind: "save", name: "save patches", status: "passed", note: "nothing to save" },
        ],
      });
      expect(yield* Ref.get(fake.installed)).toEqual([]);
    }));

  it.effect("stops at a conflict the resolver can't clear: later steps skipped, nothing saved or installed", () =>
    Effect.gen(function* () {
      const fake = yield* fakes({
        conflicts: new Map([["diff:b", { files: ["src/x.ts", "src/y.ts"], resolves: false }]]),
      });
      const patches = yield* twoPatches();
      const report = yield* run(target(), patches, true, folders).pipe(Effect.provide(fake.layer));
      expect(report).toEqual({
        version: "0.1.11",
        install: true,
        steps: [
          { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.11 (v0.1.11)" },
          { kind: "patch", name: "a", status: "passed", note: "applied" },
          { kind: "patch", name: "b", status: "failed", note: "conflicts left in src/x.ts, src/y.ts" },
          { kind: "check", name: "typecheck", status: "skipped", note: "" },
          { kind: "check", name: "a: unit", status: "skipped", note: "" },
          { kind: "build", name: "build", status: "skipped", note: "" },
          { kind: "journey", name: "a: a-journey", status: "skipped", note: "" },
          { kind: "journey", name: "b: b-journey", status: "skipped", note: "" },
          { kind: "save", name: "save patches", status: "skipped", note: "" },
          { kind: "install", name: "install", status: "skipped", note: "" },
        ],
      });
      expect(seen(yield* Ref.get(fake.reports))).toEqual([
        "|----------",
        "|r---------",
        "0.1.11|P---------",
        "0.1.11|Pr--------",
        "0.1.11|PP--------",
        "0.1.11|PPr-------",
        "0.1.11|PPFsssssss",
      ]);
      expect(yield* Ref.get(fake.events)).toEqual([
        "open v0.1.11 in stack",
        "apply diff:a in /work/stack",
        "commit a: Title a in /work/stack",
        "apply diff:b in /work/stack",
        "resolve b (src/x.ts, src/y.ts) in /work/stack",
      ]);
      expect(yield* Ref.get(fake.written)).toEqual([]);
      expect(yield* Ref.get(fake.installed)).toEqual([]);
    }));

  it.effect("saves a patch whose conflicts were resolved, or whose base moved, onto this version", () =>
    Effect.gen(function* () {
      const fake = yield* fakes({ conflicts: new Map([["diff:a", { files: ["src/x.ts"], resolves: true }]]) });
      const baseCommit = yield* commit("b");
      const a = yield* patch("a", { baseCommit });
      const b = yield* patch("b", { baseCommit: yield* commit("c") });
      const c = yield* patch("c", { baseCommit });
      const report = yield* run(target({ checks: [], build: [] }), [a, b, c], false, folders).pipe(
        Effect.provide(fake.layer),
      );
      expect(report).toEqual({
        version: "0.1.11",
        install: false,
        steps: [
          { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.11 (v0.1.11)" },
          {
            kind: "patch",
            name: "a",
            status: "passed",
            note: "resolved conflicts in src/x.ts; to be saved for 0.1.11",
          },
          { kind: "patch", name: "b", status: "passed", note: "applied; to be saved for 0.1.11" },
          { kind: "patch", name: "c", status: "passed", note: "applied" },
          { kind: "journey", name: "a: a-journey", status: "passed", note: "" },
          { kind: "journey", name: "b: b-journey", status: "passed", note: "" },
          { kind: "journey", name: "c: c-journey", status: "passed", note: "" },
          { kind: "save", name: "save patches", status: "passed", note: "saved a, b" },
        ],
      });
      const rebased = { version: "0.1.11", commit: baseCommit };
      expect(yield* Ref.get(fake.written)).toEqual([
        { manifest: { ...a.manifest, base: rebased }, diff: resolvedDiff("diff:a") },
        { manifest: { ...b.manifest, base: rebased }, diff: "diff:b" },
      ]);
    }));

  it.effect("installs only over the version the build was made from", () =>
    Effect.gen(function* () {
      const fake = yield* fakes({ installedLater: "0.1.12" });
      const patches = yield* twoPatches();
      const report = yield* run(target(), patches, true, folders).pipe(Effect.provide(fake.layer));
      expect(report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`)).toEqual([
        "T3 Code source: passed 0.1.11 (v0.1.11)",
        "a: passed applied",
        "b: passed applied",
        "typecheck: passed ",
        "a: unit: passed ",
        "build: passed ",
        "a: a-journey: passed ",
        "b: b-journey: passed ",
        "save patches: passed nothing to save",
        "install: failed T3 Code is now 0.1.12, not 0.1.11: run again",
      ]);
      expect(yield* Ref.get(fake.installed)).toEqual([]);
    }));

  it.effect("a failing check stops the run before the build", () =>
    Effect.gen(function* () {
      const fake = yield* fakes({ failing: new Set(["unit"]) });
      const patches = yield* twoPatches();
      const report = yield* run(target(), patches, true, folders).pipe(Effect.provide(fake.layer));
      expect(report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`)).toEqual([
        "T3 Code source: passed 0.1.11 (v0.1.11)",
        "a: passed applied",
        "b: passed applied",
        "typecheck: passed ",
        "a: unit: failed unit exited 1",
        "build: skipped ",
        "a: a-journey: skipped ",
        "b: b-journey: skipped ",
        "save patches: skipped ",
        "install: skipped ",
      ]);
      expect(yield* Ref.get(fake.installed)).toEqual([]);
    }));

  it.effect("a failing journey saves nothing and installs nothing", () =>
    Effect.gen(function* () {
      const fake = yield* fakes({
        failing: new Set(["b-journey"]),
        conflicts: new Map([["diff:a", { files: ["src/x.ts"], resolves: true }]]),
      });
      const patches = yield* twoPatches();
      const report = yield* run(target(), patches, true, folders).pipe(Effect.provide(fake.layer));
      expect(report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`)).toEqual([
        "T3 Code source: passed 0.1.11 (v0.1.11)",
        "a: passed resolved conflicts in src/x.ts; to be saved for 0.1.11",
        "b: passed applied",
        "typecheck: passed ",
        "a: unit: passed ",
        "build: passed ",
        "a: a-journey: passed ",
        "b: b-journey: failed b-journey exited 1; first attempt failed: b-journey exited 1",
        "save patches: skipped ",
        "install: skipped ",
      ]);
      expect(yield* Ref.get(fake.written)).toEqual([]);
      expect(yield* Ref.get(fake.installed)).toEqual([]);
    }));

  it.effect("an update builds the wanted version's tag, says what it updates, and installs over the installed version, relaunching the app", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const updating = [
        { name: "T3 Code", from: "0.1.11", to: "0.1.12" },
        { name: "a", from: "1", to: "2" },
      ];
      const report = yield* run(target({ checks: [] }), patches.slice(1), true, folders, {
        version: "0.1.12",
        relaunch: 4242,
        updating,
      }).pipe(Effect.provide(fake.layer));
      expect(report).toEqual({
        version: "0.1.12",
        install: true,
        updating,
        steps: [
          { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.12 (v0.1.12)" },
          { kind: "patch", name: "b", status: "passed", note: "applied" },
          { kind: "build", name: "build", status: "passed", note: "" },
          { kind: "journey", name: "b: b-journey", status: "passed", note: "" },
          { kind: "save", name: "save patches", status: "passed", note: "nothing to save" },
          { kind: "install", name: "install", status: "passed", note: "installed /work/stack/release/T3 Code.app" },
        ],
      });
      expect((yield* Ref.get(fake.reports)).map((each) => each.updating)).toEqual(Array.from({ length: 13 }, () => updating));
      expect(yield* Ref.get(fake.events)).toEqual([
        "open v0.1.12 in stack",
        "apply diff:b in /work/stack",
        "commit b: Title b in /work/stack",
        "run build",
        "run b-journey",
        "install /work/stack/release/T3 Code.app (0.1.11) relaunching 4242",
      ]);
      expect((yield* Ref.get(fake.shellCalls)).map((call) => [call.command.run, call.env["T3_PATCHER_VERSION"]])).toEqual([
        ["bun build 0.1.12", "0.1.12"],
        ["run b-journey", "0.1.12"],
      ]);
    }));

  it.effect("with saving off, has no save step: the patch step says it was rebased, and nothing is written", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const baseCommit = yield* commit("b");
      const moved = yield* patch("a", { baseCommit: yield* commit("c") });
      const same = yield* patch("b", { baseCommit });
      const report = yield* run(target({ checks: [], build: [] }), [moved, same], false, folders, {
        version: "0.1.12",
        save: false,
      }).pipe(Effect.provide(fake.layer));
      expect(report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`)).toEqual([
        "T3 Code source: passed 0.1.12 (v0.1.12)",
        "a: passed applied; rebased for 0.1.12",
        "b: passed applied",
        "a: a-journey: passed ",
        "b: b-journey: passed ",
      ]);
      expect(yield* Ref.get(fake.written)).toEqual([]);
    }));

  it.effect("an update whose build fails never reaches the install step, so the app isn't quit or replaced", () =>
    Effect.gen(function* () {
      const fake = yield* fakes({ failing: new Set(["build"]) });
      const patches = yield* twoPatches();
      const report = yield* run(target({ checks: [] }), patches.slice(1), true, folders, {
        version: "0.1.12",
        relaunch: 4242,
        updating: [{ name: "T3 Code", from: "0.1.11", to: "0.1.12" }],
      }).pipe(Effect.provide(fake.layer));
      expect(report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`)).toEqual([
        "T3 Code source: passed 0.1.12 (v0.1.12)",
        "b: passed applied",
        "build: failed build exited 1",
        "b: b-journey: skipped ",
        "save patches: skipped ",
        "install: skipped ",
      ]);
      expect(yield* Ref.get(fake.events)).toEqual([
        "open v0.1.12 in stack",
        "apply diff:b in /work/stack",
        "commit b: Title b in /work/stack",
        "run build",
      ]);
      expect(yield* Ref.get(fake.installed)).toEqual([]);
    }));

  it.effect("runs distinct journeys concurrently, serializes matching log keys, and reruns failed journeys solo", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const baseCommit = yield* commit("b");
      const p1 = yield* patch("a", {
        baseCommit,
        checks: [{ name: "shared-check", run: "check-a" }],
        journeys: [{ name: "j-slow-pass", proves: "a", run: "j1" }],
      });
      const p2 = yield* patch("b", {
        baseCommit,
        checks: [{ name: "shared-check", run: "check-b" }],
        journeys: [{ name: "j-fast-fail", proves: "b", run: "j2" }],
      });
      const p3 = yield* patch("c", {
        baseCommit,
        journeys: [{ name: "j-other-pass", proves: "c", run: "j3" }],
      });

      const activeShared = yield* Ref.make(0);
      const maxShared = yield* Ref.make(0);
      const allThreeStarted = makeLatch();
      const activeJourneys = yield* Ref.make(0);
      const maxJourneys = yield* Ref.make(0);
      const j2Failed = makeLatch();
      const j2Attempts = yield* Ref.make(0);
      const j2SoloActive = yield* Ref.make(0);

      const concurrentShell = Layer.succeed(Shell)({
        run: Effect.fn("concurrentShell.run")(function* (_folder, command) {
          if (command.name === "shared-check") {
            const current = yield* Ref.updateAndGet(activeShared, (n) => n + 1);
            yield* Ref.update(maxShared, (m) => Math.max(m, current));
            yield* Effect.yieldNow;
            yield* Ref.update(activeShared, (n) => n - 1);
            return;
          }
          if (command.name === "j-slow-pass" || command.name === "j-fast-fail" || command.name === "j-other-pass") {
            const now = yield* Ref.updateAndGet(activeJourneys, (n) => n + 1);
            yield* Ref.update(maxJourneys, (m) => Math.max(m, now));
            if (command.name === "j-fast-fail") {
              const attempt = yield* Ref.updateAndGet(j2Attempts, (n) => n + 1);
              if (attempt === 1) {
                if (now >= 3) yield* allThreeStarted.open;
                yield* allThreeStarted.wait;
                yield* Ref.update(activeJourneys, (n) => n - 1);
                yield* j2Failed.open;
                return yield* new StepFailed({ reason: "j-fast-fail under load" });
              }
              yield* Ref.set(j2SoloActive, now);
              yield* Ref.update(activeJourneys, (n) => n - 1);
              return yield* new StepFailed({ reason: "j-fast-fail solo boom" });
            }
            if (now >= 3) yield* allThreeStarted.open;
            yield* j2Failed.wait;
            yield* Effect.yieldNow;
            yield* Ref.update(activeJourneys, (n) => n - 1);
          }
        }),
      });

      const report = yield* run(
        target({ setup: [{ name: "deps", run: "bun install" }], checks: [], build: [] }),
        [p1, p2, p3],
        true,
        folders,
      ).pipe(Effect.provide(Layer.merge(fake.layer, concurrentShell)));
      expect([
        yield* Ref.get(maxShared),
        yield* Ref.get(maxJourneys),
        yield* Ref.get(j2Attempts),
        yield* Ref.get(j2SoloActive),
        report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`),
      ]).toEqual([
        1,
        3,
        2,
        1,
        [
          "T3 Code source: passed 0.1.11 (v0.1.11)",
          "a: passed applied",
          "b: passed applied",
          "c: passed applied",
          "deps: passed ",
          "a: shared-check: passed ",
          "b: shared-check: passed ",
          "a: j-slow-pass: passed ",
          "b: j-fast-fail: failed j-fast-fail solo boom; first attempt failed: j-fast-fail under load",
          "c: j-other-pass: passed ",
          "save patches: skipped ",
          "install: skipped ",
        ],
      ]);
    }));

  it.effect("passes a journey that fails under load when its solo rerun succeeds", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const recorded = yield* Ref.make<ReadonlyArray<{ readonly name: string; readonly attempt: string | undefined; readonly evidence: string | undefined }>>([]);
      const flakyShell = Layer.succeed(Shell)({
        run: Effect.fn("flakyShell.run")(function* (_folder, command, env, attempt) {
          if (command.name === "a-journey") {
            yield* Ref.update(recorded, (all) => [
              ...all,
              { name: command.name, attempt, evidence: env["T3_PATCHER_EVIDENCE"] },
            ]);
            if (attempt === "initial") {
              return yield* new StepFailed({
                reason: "a-journey failed (exit 1; log /logs/a-journey.log): timeout under load",
              });
            }
          }
        }),
      });
      const report = yield* run(
        target({ setup: [{ name: "deps", run: "bun install" }], checks: [], build: [] }),
        patches,
        true,
        folders,
      ).pipe(Effect.provide(Layer.merge(fake.layer, flakyShell)));
      expect({
        calls: yield* Ref.get(recorded),
        installed: yield* Ref.get(fake.installed),
        aJourney: report.steps.find((step) => step.name === "a: a-journey"),
        bJourney: report.steps.find((step) => step.name === "b: b-journey"),
      }).toEqual({
        calls: [
          { name: "a-journey", attempt: "initial", evidence: "/evidence/a/a-journey" },
          { name: "a-journey", attempt: "solo-rerun", evidence: "/evidence/a/a-journey-solo-rerun" },
        ],
        installed: ["/work/stack/release/T3 Code.app"],
        aJourney: {
          kind: "journey",
          name: "a: a-journey",
          status: "passed",
          note: "passed on solo rerun; first attempt failed: a-journey failed (exit 1; log /logs/a-journey.log): timeout under load",
        },
        bJourney: {
          kind: "journey",
          name: "b: b-journey",
          status: "passed",
          note: "",
        },
      });
    }));

  it.effect("keeps first-attempt evidence and log reference when a solo rerun also fails", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const recorded = yield* Ref.make<ReadonlyArray<{ readonly name: string; readonly attempt: string | undefined; readonly evidence: string | undefined }>>([]);
      const failingShell = Layer.succeed(Shell)({
        run: Effect.fn("failingShell.run")(function* (_folder, command, env, attempt) {
          if (command.name === "a-journey") {
            yield* Ref.update(recorded, (all) => [
              ...all,
              { name: command.name, attempt, evidence: env["T3_PATCHER_EVIDENCE"] },
            ]);
            if (attempt === "initial") {
              return yield* new StepFailed({
                reason: "a-journey failed (exit 1; log /logs/a-journey.log): first boom",
              });
            }
            return yield* new StepFailed({
              reason: "a-journey failed (exit 2; log /logs/a-journey.solo-rerun.log): solo boom",
            });
          }
        }),
      });
      const report = yield* run(
        target({ setup: [{ name: "deps", run: "bun install" }], checks: [], build: [] }),
        patches,
        true,
        folders,
      ).pipe(Effect.provide(Layer.merge(fake.layer, failingShell)));
      expect({
        calls: yield* Ref.get(recorded),
        installed: yield* Ref.get(fake.installed),
        aJourney: report.steps.find((step) => step.name === "a: a-journey"),
      }).toEqual({
        calls: [
          { name: "a-journey", attempt: "initial", evidence: "/evidence/a/a-journey" },
          { name: "a-journey", attempt: "solo-rerun", evidence: "/evidence/a/a-journey-solo-rerun" },
        ],
        installed: [],
        aJourney: {
          kind: "journey",
          name: "a: a-journey",
          status: "failed",
          note: "a-journey failed (exit 2; log /logs/a-journey.solo-rerun.log): solo boom; first attempt failed: a-journey failed (exit 1; log /logs/a-journey.log): first boom",
        },
      });
    }));

  it.effect("with setup, runs it first, then the checks alongside the build and journeys", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const buildStarted = makeLatch();
      const ran = yield* Ref.make<ReadonlyArray<string>>([]);
      const lanes = Layer.succeed(Shell)({
        run: Effect.fn("lanes.run")(function* (_folder, command) {
          yield* Ref.update(ran, (all) => [...all, command.name]);
          if (command.name === "build") yield* buildStarted.open;
          // Passes only once the build is running, so the checks can't wait for the build to finish.
          if (command.name === "typecheck") yield* buildStarted.wait;
        }),
      });
      const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, true, folders).pipe(
        Effect.provide(Layer.merge(fake.layer, lanes)),
      );
      const commands = yield* Ref.get(ran);
      expect([report, commands[0], commands.toSorted()]).toEqual([
        {
          version: "0.1.11",
          install: true,
          steps: [
            { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.11 (v0.1.11)" },
            { kind: "patch", name: "a", status: "passed", note: "applied" },
            { kind: "patch", name: "b", status: "passed", note: "applied" },
            { kind: "setup", name: "deps", status: "passed", note: "" },
            { kind: "check", name: "typecheck", status: "passed", note: "" },
            { kind: "check", name: "a: unit", status: "passed", note: "" },
            { kind: "build", name: "build", status: "passed", note: "" },
            { kind: "journey", name: "a: a-journey", status: "passed", note: "" },
            { kind: "journey", name: "b: b-journey", status: "passed", note: "" },
            { kind: "save", name: "save patches", status: "passed", note: "nothing to save" },
            { kind: "install", name: "install", status: "passed", note: "installed /work/stack/release/T3 Code.app" },
          ],
        },
        "deps",
        ["a-journey", "b-journey", "build", "deps", "typecheck", "unit"],
      ]);
    }));

  it.effect("with setup, a check failing while the build runs stops the build: later steps skipped, nothing installed", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const buildStarted = makeLatch();
      const buildStopped = yield* Ref.make(false);
      const lanes = Layer.succeed(Shell)({
        run: Effect.fn("lanes.run")(function* (_folder, command) {
          if (command.name === "build") {
            return yield* buildStarted.open.pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Ref.set(buildStopped, true)),
            );
          }
          if (command.name === "typecheck") {
            yield* buildStarted.wait;
            return yield* new StepFailed({ reason: "typecheck exited 1" });
          }
        }),
      });
      const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, true, folders).pipe(
        Effect.provide(Layer.merge(fake.layer, lanes)),
      );
      expect([
        report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`),
        yield* Ref.get(buildStopped),
        yield* Ref.get(fake.installed),
      ]).toEqual([
        [
          "T3 Code source: passed 0.1.11 (v0.1.11)",
          "a: passed applied",
          "b: passed applied",
          "deps: passed ",
          "typecheck: failed typecheck exited 1",
          "a: unit: skipped ",
          "build: skipped ",
          "a: a-journey: skipped ",
          "b: b-journey: skipped ",
          "save patches: skipped ",
          "install: skipped ",
        ],
        true,
        [],
      ]);
    }));

  /** A shell where the build fails at once and typecheck finishes (or fails) only after; returns what each saw. */
  const buildFailsFirst = Effect.fn("buildFailsFirst")(function* (typecheckFails: boolean) {
    const fake = yield* fakes();
    const patches = yield* twoPatches();
    const buildFailed = makeLatch();
    const lanes = Layer.succeed(Shell)({
      run: Effect.fn("lanes.run")(function* (_folder, command) {
        if (command.name === "build") {
          yield* buildFailed.open;
          return yield* new StepFailed({ reason: "build exited 1" });
        }
        if (command.name === "typecheck") {
          yield* buildFailed.wait;
          yield* Effect.yieldNow;
          if (typecheckFails) return yield* new StepFailed({ reason: "typecheck exited 1" });
        }
      }),
    });
    const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, true, folders).pipe(
      Effect.provide(Layer.merge(fake.layer, lanes)),
    );
    const reports = yield* Ref.get(fake.reports);
    // The first report that shows the build failed, and what typecheck was doing then.
    const firstFailedBuild = reports.find((each) => statusOf(each, "build") === "failed");
    return {
      steps: report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`),
      typecheckWhenBuildFailed: firstFailedBuild === undefined ? undefined : statusOf(firstFailedBuild, "typecheck"),
      installed: yield* Ref.get(fake.installed),
    };
  });

  it.effect("with setup, a build failing while the checks run shows at once, and the checks still finish", () =>
    Effect.gen(function* () {
      expect(yield* buildFailsFirst(false)).toEqual({
        steps: [
          "T3 Code source: passed 0.1.11 (v0.1.11)",
          "a: passed applied",
          "b: passed applied",
          "deps: passed ",
          "typecheck: passed ",
          "a: unit: passed ",
          "build: failed build exited 1",
          "a: a-journey: skipped ",
          "b: b-journey: skipped ",
          "save patches: skipped ",
          "install: skipped ",
        ],
        typecheckWhenBuildFailed: "running",
        installed: [],
      });
    }));

  it.effect("with setup, when both lanes fail each failure keeps its reason", () =>
    Effect.gen(function* () {
      expect(yield* buildFailsFirst(true)).toEqual({
        steps: [
          "T3 Code source: passed 0.1.11 (v0.1.11)",
          "a: passed applied",
          "b: passed applied",
          "deps: passed ",
          "typecheck: failed typecheck exited 1",
          "a: unit: skipped ",
          "build: failed build exited 1",
          "a: a-journey: skipped ",
          "b: b-journey: skipped ",
          "save patches: skipped ",
          "install: skipped ",
        ],
        typecheckWhenBuildFailed: "running",
        installed: [],
      });
    }));

  it.effect("with setup, a step whose start is reported after an earlier step failed never runs", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const checkFailed = makeLatch();
      const started = yield* Ref.make<ReadonlyArray<string>>([]);
      const lanes = Layer.succeed(Shell)({
        run: Effect.fn("lanes.run")(function* (_folder, command) {
          yield* Ref.update(started, (all) => [...all, command.name]);
          if (command.name === "typecheck") {
            yield* checkFailed.open;
            return yield* new StepFailed({ reason: "typecheck exited 1" });
          }
        }),
      });
      // Holds the report that the build is running until the check has failed.
      const slowProgress = Layer.succeed(Progress)({
        report: (each) => (statusOf(each, "build") === "running" ? checkFailed.wait : Effect.void),
      });
      const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, true, folders).pipe(
        Effect.provide(Layer.mergeAll(fake.layer, lanes, slowProgress)),
      );
      expect([report.steps.map((step) => `${step.name}: ${step.status}`), yield* Ref.get(started)]).toEqual([
        [
          "T3 Code source: passed",
          "a: passed",
          "b: passed",
          "deps: passed",
          "typecheck: failed",
          "a: unit: skipped",
          "build: skipped",
          "a: a-journey: skipped",
          "b: b-journey: skipped",
          "save patches: skipped",
          "install: skipped",
        ],
        ["deps", "typecheck"],
      ]);
    }));

  it.effect("with setup, a running build stops before the check's failure is reported", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const buildRunning = makeLatch();
      const buildStopped = makeLatch();
      const lanes = Layer.succeed(Shell)({
        run: Effect.fn("lanes.run")(function* (_folder, command) {
          if (command.name === "build") {
            return yield* buildRunning.open.pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => buildStopped.open));
          }
          if (command.name === "typecheck") {
            yield* buildRunning.wait;
            // Lets the build's step settle in, as a real build's would, before the check fails.
            for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow;
            return yield* new StepFailed({ reason: "typecheck exited 1" });
          }
        }),
      });
      // Delivers the check's failure only once the build has stopped, so a build stopped after delivery never finishes.
      const slowProgress = Layer.succeed(Progress)({
        report: (each) => (statusOf(each, "typecheck") === "failed" ? buildStopped.wait : Effect.void),
      });
      const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, true, folders).pipe(
        Effect.provide(Layer.mergeAll(fake.layer, lanes, slowProgress)),
      );
      expect(report.steps.map((step) => `${step.name}: ${step.status}`)).toEqual([
        "T3 Code source: passed",
        "a: passed",
        "b: passed",
        "deps: passed",
        "typecheck: failed",
        "a: unit: skipped",
        "build: skipped",
        "a: a-journey: skipped",
        "b: b-journey: skipped",
        "save patches: skipped",
        "install: skipped",
      ]);
    }));

  it.effect("with setup, a check failing after the build passed leaves the build passed and stops the journeys", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const journeyRunning = makeLatch();
      const journeyStopped = yield* Ref.make(false);
      const lanes = Layer.succeed(Shell)({
        run: Effect.fn("lanes.run")(function* (_folder, command) {
          if (command.name === "a-journey" || command.name === "b-journey") {
            return yield* journeyRunning.open.pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Ref.set(journeyStopped, true)),
            );
          }
          if (command.name === "typecheck") {
            yield* journeyRunning.wait;
            return yield* new StepFailed({ reason: "typecheck exited 1" });
          }
        }),
      });
      const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, true, folders).pipe(
        Effect.provide(Layer.merge(fake.layer, lanes)),
      );
      expect([
        report.steps.map((step) => `${step.name}: ${step.status} ${step.note}`),
        yield* Ref.get(journeyStopped),
        yield* Ref.get(fake.installed),
      ]).toEqual([
        [
          "T3 Code source: passed 0.1.11 (v0.1.11)",
          "a: passed applied",
          "b: passed applied",
          "deps: passed ",
          "typecheck: failed typecheck exited 1",
          "a: unit: skipped ",
          "build: passed ",
          "a: a-journey: skipped ",
          "b: b-journey: skipped ",
          "save patches: skipped ",
          "install: skipped ",
        ],
        true,
        [],
      ]);
    }));

  it.effect("runs mobile checks, build and install commands with platform and device env, skipping desktop journeys and rebase saves", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const mobileTarget = target({
        mobile: {
          android: {
            checks: [{ name: "mobile typecheck", run: "bun mobile:typecheck" }],
            build: [{ name: "android release", run: "gradle --no-daemon assembleRelease {version}" }],
            install: [{ name: "adb install", run: `adb -s "$T3_PATCHER_DEVICE" install -r app.apk` }],
            env: {
              ANDROID_BUILD: "1",
              T3CODE_RELAY_URL: "https://relay.t3.codes",
              T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsudDMuY29kZXMk",
              T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
            },
          },
        },
      });
      const report = yield* run(mobileTarget, patches, true, folders, {
        platform: "android",
        device: "emulator-5558",
      }).pipe(Effect.provide(fake.layer));
      expect(report).toEqual({
        version: "0.1.11",
        install: true,
        platform: "android",
        steps: [
          { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.11 (v0.1.11)" },
          { kind: "patch", name: "a", status: "passed", note: "applied" },
          { kind: "patch", name: "b", status: "passed", note: "applied" },
          { kind: "check", name: "typecheck", status: "passed", note: "" },
          { kind: "check", name: "mobile typecheck", status: "passed", note: "" },
          { kind: "check", name: "a: unit", status: "passed", note: "" },
          { kind: "build", name: "android release", status: "passed", note: "" },
          { kind: "install", name: "adb install", status: "passed", note: "" },
        ],
      });
      const env = {
        CI: "1",
        ANDROID_BUILD: "1",
        T3CODE_RELAY_URL: "https://relay.t3.codes",
        T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsudDMuY29kZXMk",
        T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
        T3_PATCHER_VERSION: "0.1.11",
        T3_PATCHER_SOURCE: "/work/stack",
        T3_PATCHER_PATCHES: JSON.stringify([
          { id: "a", title: "Title a", summary: "Summary a", version: 1 },
          { id: "b", title: "Title b", summary: "Summary b", version: 1 },
        ]),
        T3_PATCHER_PLATFORM: "android",
        T3_PATCHER_DEVICE: "emulator-5558",
      };
      expect(yield* Ref.get(fake.shellCalls)).toEqual([
        { folder: "/work/stack", command: { name: "typecheck", run: "bun typecheck --tag 0.1.11" }, env, attempt: "initial" },
        { folder: "/work/stack", command: { name: "mobile typecheck", run: "bun mobile:typecheck" }, env, attempt: "initial" },
        { folder: "/work/stack", command: { name: "unit", run: "bun test a" }, env, attempt: "initial" },
        { folder: "/work/stack", command: { name: "android release", run: "gradle --no-daemon assembleRelease 0.1.11" }, env, attempt: "initial" },
        { folder: "/work/stack", command: { name: "adb install", run: `adb -s "$T3_PATCHER_DEVICE" install -r app.apk` }, env, attempt: "initial" },
      ]);
      expect(yield* Ref.get(fake.installed)).toEqual([]);
      expect(yield* Ref.get(fake.written)).toEqual([]);
    }));

  it.effect("fails cleanly when a mobile platform is missing or has empty build/install commands", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const missingReport = yield* run(target(), patches, false, folders, { platform: "ios" }).pipe(
        Effect.provide(fake.layer),
      );
      const emptyBuildTarget = target({
        mobile: { ios: { checks: [], build: [], install: [], env: {} } },
      });
      const emptyBuildReport = yield* run(emptyBuildTarget, patches, false, folders, { platform: "ios" }).pipe(
        Effect.provide(fake.layer),
      );
      const emptyInstallTarget = target({
        mobile: { ios: { checks: [], build: [{ name: "b", run: "true" }], install: [], env: {} } },
      });
      const emptyInstallReport = yield* run(emptyInstallTarget, patches, true, folders, { platform: "ios" }).pipe(
        Effect.provide(fake.layer),
      );
      const missingConnectEnvTarget = target({
        mobile: {
          ios: {
            checks: [],
            build: [{ name: "b", run: "true" }],
            install: [{ name: "i", run: "true" }],
            env: { T3CODE_RELAY_URL: "https://relay.t3.codes" },
          },
        },
      });
      const missingConnectEnvReport = yield* run(missingConnectEnvTarget, patches, true, folders, { platform: "ios" }).pipe(
        Effect.provide(fake.layer),
      );
      expect([missingReport, emptyBuildReport, emptyInstallReport, missingConnectEnvReport]).toEqual([
        {
          version: "",
          install: false,
          platform: "ios",
          steps: [
            { kind: "build", name: "ios target", status: "failed", note: "no ios mobile target configured in settings.json" },
          ],
        },
        {
          version: "",
          install: false,
          platform: "ios",
          steps: [
            { kind: "build", name: "ios target", status: "failed", note: "no ios build commands configured in settings.json" },
          ],
        },
        {
          version: "",
          install: true,
          platform: "ios",
          steps: [
            { kind: "build", name: "ios target", status: "failed", note: "no ios install commands configured in settings.json" },
          ],
        },
        {
          version: "",
          install: true,
          platform: "ios",
          steps: [
            {
              kind: "build",
              name: "ios target",
              status: "failed",
              note: "missing T3 Connect config in target.mobile.ios.env: T3CODE_CLERK_PUBLISHABLE_KEY, T3CODE_CLERK_JWT_TEMPLATE",
            },
          ],
        },
      ]);
      expect(yield* Ref.get(fake.events)).toEqual([]);
    }));
});

const update = {
  command: ["/usr/bin/python3", "/repo/scripts/patcher.py", "update"],
  cwd: "/repo",
  path: "/opt/homebrew/bin:/usr/bin:/bin",
} as const;

describe("installedRecord", () => {
  it.effect("records the version and each patch installed, with how to update it when there's a command", () =>
    Effect.gen(function* () {
      const baseCommit = yield* commit("b");
      const patches = [yield* patch("a", { baseCommit, version: 3 }), yield* patch("b", { baseCommit })];
      const installed = [
        { id: "a", title: "Title a", summary: "Summary a", version: 3 },
        { id: "b", title: "Title b", summary: "Summary b", version: 1 },
      ];
      expect([
        installedRecord("0.1.12", patches, "2026-11-24T10:00:00.000Z", ["https://feed", "https://other"], update),
        installedRecord("0.1.12", patches, "2026-11-24T10:00:00.000Z", [], undefined),
      ]).toEqual([
        {
          t3Version: "0.1.12",
          patches: installed,
          installedAt: "2026-11-24T10:00:00.000Z",
          feed: "https://feed",
          feeds: ["https://feed", "https://other"],
          update,
        },
        { t3Version: "0.1.12", patches: installed, installedAt: "2026-11-24T10:00:00.000Z", feed: "", feeds: [] },
      ]);
    }));

  it.effect("is written by the install step right after the app is replaced, only when it installs", () =>
    Effect.gen(function* () {
      const fake = yield* fakes();
      const patches = yield* twoPatches();
      const recorded = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (version: string, installed: ReadonlyArray<Patch>) =>
        Ref.update(recorded, (all) => [...all, `${version}: ${installed.map((each) => each.manifest.id).join(", ")}`]);
      yield* run(target(), patches, false, folders, { record }).pipe(Effect.provide(fake.layer));
      yield* run(target(), patches, true, folders, { record, version: "0.1.12" }).pipe(
        Effect.provide((yield* fakes({ failing: new Set(["unit"]) })).layer),
      );
      yield* run(target(), patches, true, folders, { record, version: "0.1.12" }).pipe(Effect.provide(fake.layer));
      expect(yield* Ref.get(recorded)).toEqual(["0.1.12: a, b"]);
    }));
});

describe("updates", () => {
  it.effect("lists the app when its version changes, each patch that is on whose version isn't the one installed or that is added, then installed patches left out", () =>
    Effect.gen(function* () {
      const baseCommit = yield* commit("b");
      const [a, b, c] = [
        yield* patch("a", { baseCommit, version: 2 }),
        yield* patch("b", { baseCommit, version: 5 }),
        yield* patch("c", { baseCommit, version: 1 }),
      ];
      const installed = {
        t3Version: "0.1.11",
        patches: [
          { id: a.manifest.id, version: 1 },
          { id: b.manifest.id, version: 5 },
        ],
        installedAt: "then",
        feed: "https://feed",
        update,
      };
      const before = [{ ...a.manifest, version: 2 }, { ...b.manifest, version: 4 }, c.manifest];
      expect([
        updates({ app: "T3 Code", t3: { from: "0.1.11", to: "0.1.12" }, installed, before, patches: [a, b, c] }),
        updates({ app: "T3 Code", t3: { from: "0.1.11", to: "0.1.11" }, installed: undefined, before, patches: [a, b, c] }),
        updates({ app: "T3 Code", t3: { from: "0.1.11", to: "0.1.11" }, installed, before, patches: [a, c] }),
      ]).toEqual([
        [
          { name: "T3 Code", from: "0.1.11", to: "0.1.12" },
          { name: "a", from: "1", to: "2" },
          { name: "c", from: "", to: "1" },
        ],
        [{ name: "b", from: "4", to: "5" }],
        [
          { name: "a", from: "1", to: "2" },
          { name: "c", from: "", to: "1" },
          { name: "b", from: "5", to: "removed" },
        ],
      ]);
    }));

  it("sizes journey concurrency to free CPU capacity and clamps to 1..8", () => {
    expect([
      planJourneyConcurrency({ cores: 20, load: 0 }),
      planJourneyConcurrency({ cores: 12, load: 0 }),
      planJourneyConcurrency({ cores: 12, load: 8.4 }),
      planJourneyConcurrency({ cores: 12, load: 11.2 }),
      planJourneyConcurrency({ cores: 12, load: 36.125 }),
      planJourneyConcurrency({ cores: 2, load: 0 }),
      planJourneyConcurrency({ cores: 1, load: 0 }),
    ]).toEqual([
      { atOnce: 8, cores: 20, load: 0, alongsideChecks: true },
      { atOnce: 6, cores: 12, load: 0, alongsideChecks: true },
      { atOnce: 1, cores: 12, load: 8.4, alongsideChecks: true },
      { atOnce: 1, cores: 12, load: 11.2, alongsideChecks: false },
      { atOnce: 1, cores: 12, load: 36.13, alongsideChecks: false },
      { atOnce: 1, cores: 2, load: 0, alongsideChecks: true },
      { atOnce: 1, cores: 1, load: 0, alongsideChecks: false },
    ]);
  });

  it.effect("when saturated, runs journeys after checks finish and one at a time", () =>
    Effect.gen(function* () {
      const fake = yield* fakes({ hostLoad: { cores: 12, load: 36 } });
      const patches = yield* twoPatches();
      const order = yield* Ref.make<ReadonlyArray<string>>([]);
      const shell = Layer.succeed(Shell)({
        run: Effect.fn("saturated.run")(function* (_folder, command) {
          yield* Ref.update(order, (all) => [...all, `start:${command.name}`]);
          yield* Effect.yieldNow;
          yield* Ref.update(order, (all) => [...all, `end:${command.name}`]);
        }),
      });
      const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, false, folders).pipe(
        Effect.provide(Layer.merge(fake.layer, shell)),
      );
      const events = yield* Ref.get(order);
      const unitEnd = events.indexOf("end:unit");
      const firstJourneyStart = Math.min(events.indexOf("start:a-journey"), events.indexOf("start:b-journey"));
      const aEnd = events.indexOf("end:a-journey");
      const bStart = events.indexOf("start:b-journey");
      expect({
        hasJourneyConcurrency: "journeyConcurrency" in report,
        runLog: yield* Ref.get(fake.runLog),
        journeysAfterPatchChecks: firstJourneyStart > unitEnd,
        journeysSerialized: bStart > aEnd,
      }).toEqual({
        hasJourneyConcurrency: false,
        runLog: ["journeys: 1 at once (load 36.00 on 12 cores, serialized after checks)"],
        journeysAfterPatchChecks: true,
        journeysSerialized: true,
      });
    }));

  it.effect("samples load immediately before verify for alongsideChecks and before journeys for atOnce", () =>
    Effect.gen(function* () {
      let currentLoad = { cores: 12, load: 36 };
      const fake = yield* fakes({ hostLoad: () => currentLoad });
      const patches = yield* twoPatches();
      const active = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      const shell = Layer.succeed(Shell)({
        run: Effect.fn("changingLoad.run")(function* (_folder, command) {
          if (command.name === "deps") {
            currentLoad = { cores: 12, load: 0 };
          }
          if (command.name.endsWith("-journey")) {
            const now = yield* Ref.updateAndGet(active, (n) => n + 1);
            yield* Ref.update(peak, (best) => Math.max(best, now));
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* Ref.update(active, (n) => n - 1);
          }
        }),
      });
      const report = yield* run(target({ setup: [{ name: "deps", run: "bun install" }] }), patches, false, folders).pipe(
        Effect.provide(Layer.merge(fake.layer, shell)),
      );
      expect({
        hasJourneyConcurrency: "journeyConcurrency" in report,
        runLog: yield* Ref.get(fake.runLog),
        peakJourneys: yield* Ref.get(peak),
      }).toEqual({
        hasJourneyConcurrency: false,
        runLog: ["journeys: 6 at once (load 0.00 on 12 cores, serialized after checks)"],
        peakJourneys: 2,
      });
    }));

  it.effect("caches individual journey results so a rerun skips passed journeys and runs only failed ones", () =>
    Effect.gen(function* () {
      const patches = yield* twoPatches();
      const cache = new Set<string>();
      const ran = yield* Ref.make<ReadonlyArray<string>>([]);
      const failB = yield* Ref.make(true);
      const fake = yield* fakes();
      const sourceWithCache = Layer.succeed(Source)({
        open: Effect.fn("cachedSource.open")(function* (tag: string, slot: string) {
          const base = yield* Source.use((s) => s.open(tag, slot)).pipe(Effect.provide(fake.layer));
          return {
            ...base,
            checkJourneyCache: (key: string, journeyId: string) =>
              Effect.sync(() => (cache.has(`${key}\0${journeyId}`) ? "cached123456" : undefined)),
            saveJourneyCache: (key: string, journeyId: string) =>
              Effect.sync(() => {
                cache.add(`${key}\0${journeyId}`);
              }),
          };
        }),
        existing: (slot: string) => Source.use((s) => s.existing(slot)).pipe(Effect.provide(fake.layer)),
      });
      const shell = Layer.succeed(Shell)({
        run: Effect.fn("cachedShell.run")(function* (_folder, command) {
          yield* Ref.update(ran, (all) => [...all, command.name]);
          if (command.name === "b-journey" && (yield* Ref.get(failB))) {
            return yield* new StepFailed({ reason: "b-journey failed" });
          }
        }),
      });
      const layer = Layer.mergeAll(fake.layer, sourceWithCache, shell);
      const first = yield* run(target({ checks: [], build: [] }), patches, false, folders).pipe(Effect.provide(layer));
      yield* Ref.set(ran, []);
      yield* Ref.set(failB, false);
      const second = yield* run(target({ checks: [], build: [] }), patches, false, folders).pipe(Effect.provide(layer));
      expect({
        firstA: first.steps.find((s) => s.name === "a: a-journey"),
        firstB: first.steps.find((s) => s.name === "b: b-journey"),
        secondRan: yield* Ref.get(ran),
        secondA: second.steps.find((s) => s.name === "a: a-journey"),
        secondB: second.steps.find((s) => s.name === "b: b-journey"),
      }).toEqual({
        firstA: { kind: "journey", name: "a: a-journey", status: "passed", note: "" },
        firstB: { kind: "journey", name: "b: b-journey", status: "failed", note: "b-journey failed; first attempt failed: b-journey failed" },
        secondRan: ["unit", "b-journey"],
        secondA: { kind: "journey", name: "a: a-journey", status: "passed", note: "cached (cached123456)" },
        secondB: { kind: "journey", name: "b: b-journey", status: "passed", note: "" },
      });
    }));
});
