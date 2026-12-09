// Random stacks with random outcomes for every step, checked against a model of the spec. Seeded, so a failure
// prints a seed and the stack that reproduces it; no library.
import type { Command, Patch, StepKind } from "@app/contracts";
import { planJourneyConcurrency, run } from "@app/apply";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import { type Conflict, commit, fakes, patch, target } from "./support/fakes.ts";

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

interface Planned {
  readonly kind: StepKind;
  readonly name: string;
  readonly broken: boolean;
}

// Each seed runs twice: in turn (no setup), which replays the original cases exactly, then with setup, whose lanes run
// the checks beside the build.
const PROPERTY_TEST_TIMEOUT_MS = 30_000;

it.effect("matches the model over 300 random stacks, in turn and with setup", () =>
  Effect.gen(function* () {
    const current = yield* commit("b");
    const stale = yield* commit("c");
    const cases = Array.from({ length: 300 }, (_, k) => k + 1).flatMap((seed) => [
      { seed, setupLength: 0 },
      { seed, setupLength: 1 + (seed % 2) },
    ]);
    for (const { seed, setupLength } of cases) {
      const random = generator(seed);
      const count = (most: number) => Math.floor(random() * (most + 1));
      const failing = new Set<string>();
      const rollFailure = (name: string) => {
        const failed = random() < 0.08;
        if (failed) failing.add(name);
        return failed;
      };
      const story: Array<string> = [];

      const conflicts = new Map<string, Conflict>();
      const patches: Array<Patch> = [];
      const patchSteps: Array<Planned> = [];
      const needsSave: Array<string> = [];
      const patchCount = 1 + count(2);
      for (let index = 0; index < patchCount; index += 1) {
        const id = `p${index}`;
        const roll = random();
        const outcome = roll < 0.6 ? "clean" : roll < 0.85 ? "resolved" : "left";
        const moved = random() < 0.3;
        const checks: Array<Command> = Array.from({ length: count(1) }, (_, k) => ({ name: `${id}-check${k}`, run: "x" }));
        const journeys = Array.from({ length: 1 + count(1) }, (_, k) => ({ name: `${id}-j${k}`, proves: "x", run: "x" }));
        const made = yield* patch(id, { baseCommit: moved ? stale : current, checks, journeys });
        patches.push(made);
        if (outcome !== "clean") conflicts.set(made.diff, { files: ["f.ts"], resolves: outcome === "resolved" });
        patchSteps.push({ kind: "patch", name: id, broken: outcome === "left" });
        if (outcome === "resolved" || moved) needsSave.push(id);
        story.push(`${id} ${outcome}${moved ? " moved" : ""}`);
      }
      const setup = Array.from({ length: setupLength }, (_, k) => ({ name: `t-setup${k}`, run: "x" }));
      const targetChecks = Array.from({ length: count(2) }, (_, k) => ({ name: `t-check${k}`, run: "x" }));
      const build = Array.from({ length: 1 + count(1) }, (_, k) => ({ name: `t-build${k}`, run: "x" }));
      const install = random() < 0.5;
      const installFails = random() < 0.25;
      const updated = random() < 0.15;
      const cores = 1 + Math.floor(random() * 16);
      const verifyLoad = Math.round(random() * cores * 3 * 100) / 100;
      const journeyLoad = Math.round(random() * cores * 3 * 100) / 100;
      const verifySnapshot = { cores, load: verifyLoad };
      const journeySnapshot = { cores, load: journeyLoad };
      const verifyConcurrency = planJourneyConcurrency(verifySnapshot);
      const journeyConcurrencyPlan = planJourneyConcurrency(journeySnapshot);
      const expectedConcurrency = {
        ...journeyConcurrencyPlan,
        alongsideChecks: verifyConcurrency.alongsideChecks,
      };

      const plan: ReadonlyArray<Planned> = [
        { kind: "source", name: "T3 Code source", broken: false },
        ...patchSteps,
        ...setup.map((command) => ({ kind: "setup" as const, name: command.name, broken: rollFailure(command.name) })),
        ...targetChecks.map((check) => ({ kind: "check" as const, name: check.name, broken: rollFailure(check.name) })),
        ...patches.flatMap((p) =>
          p.manifest.checks.map((check) => ({
            kind: "check" as const,
            name: `${p.manifest.id}: ${check.name}`,
            broken: rollFailure(check.name),
          })),
        ),
        ...build.map((command) => ({ kind: "build" as const, name: command.name, broken: rollFailure(command.name) })),
        ...patches.flatMap((p) =>
          p.manifest.journeys.map((journey) => ({
            kind: "journey" as const,
            name: `${p.manifest.id}: ${journey.name}`,
            broken: rollFailure(journey.name),
          })),
        ),
        { kind: "save", name: "save patches", broken: false },
        ...(install ? [{ kind: "install" as const, name: "install", broken: installFails || updated }] : []),
      ];
      story.push(`setup ${setup.length}`, `failing ${[...failing].join(" ")}`, `install ${install}${installFails ? " fails" : ""}${updated ? " updated" : ""}`);

      const firstFailure = plan.findIndex((step) => step.broken);
      const passedUpTo = firstFailure === -1 ? plan.length : firstFailure;
      const firstFailedIsJourney = firstFailure !== -1 && plan[firstFailure]?.kind === "journey";
      const expectedSteps = plan.map((step, index) => {
        if (firstFailedIsJourney && step.kind === "journey") {
          return `${step.kind} ${step.name}: ${step.broken ? "failed" : "passed"}`;
        }
        return `${step.kind} ${step.name}: ${index < passedUpTo ? "passed" : index === passedUpTo ? "failed" : "skipped"}`;
      });
      const firstJourneyIndex = plan.findIndex((step) => step.kind === "journey");
      const reachedJourneys = firstFailure === -1 || firstFailure >= firstJourneyIndex;
      const savedAll = passedUpTo > plan.findIndex((step) => step.kind === "save");
      const expectedJourneyAttempts = !reachedJourneys
        ? []
        : patches.flatMap((p) =>
            p.manifest.journeys.flatMap((journey) => {
              const initial = `${journey.name}:initial:/e/${p.manifest.id}/${journey.name}`;
              return firstFailedIsJourney && failing.has(journey.name)
                ? [initial, `${journey.name}:solo-rerun:/e/${p.manifest.id}/${journey.name}-solo-rerun`]
                : [initial];
            }),
          ).toSorted();
      const expected = {
        steps: expectedSteps,
        written: savedAll ? needsSave : [],
        installed: install && firstFailure === -1 ? ["/work/stack/release/T3 Code.app"] : [],
        lastReportIsResult: true,
        journeyConcurrency: reachedJourneys ? expectedConcurrency : undefined,
        concurrencyInRange:
          expectedConcurrency.atOnce >= 1 &&
          expectedConcurrency.atOnce <= 8 &&
          (journeyLoad >= cores ? expectedConcurrency.atOnce === 1 : true) &&
          (verifyLoad >= cores ? !expectedConcurrency.alongsideChecks : true),
        journeyAttempts: expectedJourneyAttempts,
      };

      const journeyCache = new Set<string>();
      let loadReads = 0;
      const hostLoad = () => {
        loadReads += 1;
        return loadReads === 1 ? verifySnapshot : journeySnapshot;
      };
      const fake = yield* fakes({
        conflicts,
        failing,
        installFails,
        hostLoad,
        journeyCache,
        ...(updated ? { installedLater: "0.1.12" } : {}),
      });
      const report = yield* run(target({ setup, checks: targetChecks, build }), patches, install, { evidence: "/e" }).pipe(
        Effect.provide(fake.layer),
      );
      const journeyCalls = (yield* Ref.get(fake.shellCalls))
        .filter((call) => call.env["T3_PATCHER_EVIDENCE"] !== undefined)
        .map((call) => `${call.command.name}:${call.attempt}:${call.env["T3_PATCHER_EVIDENCE"] ?? ""}`)
        .toSorted();
      const actual = {
        steps: report.steps.map((step) => `${step.kind} ${step.name}: ${step.status}`),
        written: (yield* Ref.get(fake.written)).map((saved) => saved.manifest.id),
        installed: yield* Ref.get(fake.installed),
        lastReportIsResult: (yield* Ref.get(fake.reports)).at(-1) === report,
        journeyConcurrency: report.journeyConcurrency,
        concurrencyInRange: true,
        journeyAttempts: journeyCalls,
      };
      expect(actual, `seed ${seed}, setup ${setupLength}: ${story.join(", ")}`).toEqual(expected);

      if (firstFailedIsJourney) {
        const passedJourneys = new Set(
          plan.filter((step) => step.kind === "journey" && !step.broken).map((step) => step.name),
        );
        const rerunFailing = new Set([...failing].filter((name) => !plan.some((step) => step.kind === "journey" && step.name.endsWith(`: ${name}`))));
        const rerunFake = yield* fakes({
          conflicts,
          failing: rerunFailing,
          installFails,
          hostLoad,
          journeyCache,
          ...(updated ? { installedLater: "0.1.12" } : {}),
        });
        const rerun = yield* run(target({ setup, checks: targetChecks, build }), patches, false, { evidence: "/e" }).pipe(
          Effect.provide(rerunFake.layer),
        );
        const rerunShellNames = new Set((yield* Ref.get(rerunFake.shellCalls)).map((call) => call.command.name));
        expect(
          {
            journeySteps: rerun.steps
              .filter((step) => step.kind === "journey")
              .map((step) => ({ name: step.name, status: step.status, note: step.note })),
            ranCachedJourney: patches.some((p) =>
              p.manifest.journeys.some(
                (j) => passedJourneys.has(`${p.manifest.id}: ${j.name}`) && rerunShellNames.has(j.name),
              ),
            ),
          },
          `rerun seed ${seed}, setup ${setupLength}: ${story.join(", ")}`,
        ).toEqual({
          journeySteps: plan
            .filter((step) => step.kind === "journey")
            .map((step) => ({
              name: step.name,
              status: "passed",
              note: passedJourneys.has(step.name) ? "cached (cached123456)" : "",
            })),
          ranCachedJourney: false,
        });
      }
    }
  }), PROPERTY_TEST_TIMEOUT_MS);
