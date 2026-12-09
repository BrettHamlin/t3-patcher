// Random dev-session scenarios checked against an independent model of the spec. Seeded, deterministic, no library.
import { PatchId, StepFailed } from "@app/contracts";
import { DevHome, DevReporter, DevRunner, DevWorkspace, runDev, type DevExit } from "@app/dev";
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

const WORK_ROOTS = ["/tmp/work", "/fixture/patcher work", "/var/cache/t3/"] as const;
const IDS = ["alpha", "beta-1", "middle", "fresh-patch"] as const;
const EXIT_CODES = [0, 1, 2, 42, 130] as const;

it.effect("matches the dev orchestration model across 200 random scenarios", () =>
  Effect.gen(function* () {
    const decodeId = Schema.decodeEffect(PatchId);
    for (let seed = 1; seed <= 200; seed += 1) {
      const random = generator(seed);
      const pick = <A>(items: ReadonlyArray<A>, fallback: A): A =>
        items[Math.floor(random() * items.length)] ?? fallback;
      const rawId = pick(IDS, "alpha");
      const id = yield* decodeId(rawId);
      const work = pick(WORK_ROOTS, "/tmp/work");
      const installedVersion = random() < 0.5 ? "0.1.15" : "0.2.0";
      const existingKind = random() < 0.34 ? "none" : random() < 0.72 ? "same-version" : "other-version";
      const openFails = random() < 0.25;
      const interrupted = random() < 0.3;
      const runnerCode = pick(EXIT_CODES, 0);
      const runnerExit: DevExit = interrupted ? { kind: "interrupted" } : { kind: "exited", code: runnerCode };

      const cleanWork = work.endsWith("/") ? work.slice(0, -1) : work;
      const expectedWorkspace = `${cleanWork}/slots/workspace-${rawId}`;
      const expectedHome = `${cleanWork}/dev-home/${rawId}`;
      const shouldReuse = existingKind === "same-version";
      const shouldFail = !shouldReuse && openFails;

      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const push = (entry: string) => Ref.update(events, (list) => [...list, entry]);
      const layer = Layer.mergeAll(
        Layer.succeed(DevWorkspace)({
          installedVersion: Effect.succeed(installedVersion),
          existing: () =>
            push("existing").pipe(
              Effect.as(
                existingKind === "none"
                  ? undefined
                  : {
                      path: expectedWorkspace,
                      version: existingKind === "same-version" ? installedVersion : "0.0.1",
                    },
              ),
            ),
          open: () =>
            push("open").pipe(
              Effect.andThen(
                openFails
                  ? Effect.fail(new StepFailed({ reason: `${rawId}: conflict` }))
                  : Effect.succeed(expectedWorkspace),
              ),
            ),
        }),
        Layer.succeed(DevHome)({
          prepare: () => push("home").pipe(Effect.as(expectedHome)),
        }),
        Layer.succeed(DevReporter)({
          announce: (paths) => push(`announce:${paths.workspace}|${paths.home}`),
        }),
        Layer.succeed(DevRunner)({
          run: (launch) => push(`run:${launch.workspace}:${launch.args.join(" ")}`).pipe(Effect.as(runnerExit)),
        }),
      );

      const outcome = yield* runDev({ work, id }).pipe(Effect.provide(layer), Effect.result);
      const actual =
        outcome._tag === "Failure"
          ? {
              ok: false as const,
              reason: outcome.failure.reason,
              events: yield* Ref.get(events),
            }
          : {
              ok: true as const,
              result: outcome.success,
              events: yield* Ref.get(events),
            };

      const expected = shouldFail
        ? {
            ok: false as const,
            reason: `${rawId}: conflict`,
            events: ["existing", "open"],
          }
        : {
            ok: true as const,
            result: {
              workspace: expectedWorkspace,
              home: expectedHome,
              reused: shouldReuse,
              exitCode: interrupted ? 130 : runnerCode,
            },
            events: [
              "existing",
              ...(shouldReuse ? [] : ["open"]),
              "home",
              `announce:${expectedWorkspace}|${expectedHome}`,
              `run:${expectedWorkspace}:scripts/dev-runner.ts dev:desktop --home-dir ${expectedHome}`,
            ],
          };

      expect(actual, `seed ${seed}`).toEqual(expected);
    }
  }),
);
