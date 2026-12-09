import { PatchId, StepFailed } from "@app/contracts";
import {
  DevHome,
  DevReporter,
  DevRunner,
  DevWorkspace,
  devHomePath,
  formatAnnouncement,
  runDev,
  type DevExit,
  type DevLaunch,
} from "@app/dev";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

const decodeId = Schema.decodeEffect(PatchId);

const makeFakes = Effect.fn("makeFakes")(function* (input: {
  readonly workspacePath?: string;
  readonly prepareFailure?: string;
  readonly runnerExit?: DevExit;
}) {
  const events = yield* Ref.make<ReadonlyArray<string>>([]);
  const launches = yield* Ref.make<ReadonlyArray<DevLaunch>>([]);
  const record = (entry: string) => Ref.update(events, (list) => [...list, entry]);
  const layer = Layer.mergeAll(
    Layer.succeed(DevWorkspace)({
      prepare: (id) =>
        record(`prepare ${id}`).pipe(
          Effect.andThen(
            input.prepareFailure !== undefined
              ? Effect.fail(new StepFailed({ reason: input.prepareFailure }))
              : Effect.succeed(input.workspacePath ?? `/work/slots/workspace-${id}`),
          ),
        ),
    }),
    Layer.succeed(DevHome)({
      prepare: (work, id) => {
        const home = devHomePath(work, id);
        return record(`home ${home}`).pipe(Effect.as(home));
      },
    }),
    Layer.succeed(DevReporter)({
      announce: (paths) => record(`announce ${formatAnnouncement(paths)}`),
    }),
    Layer.succeed(DevRunner)({
      run: (launch) =>
        record(`run ${launch.workspace}`).pipe(
          Effect.andThen(Ref.update(launches, (list) => [...list, launch])),
          Effect.as(input.runnerExit ?? { kind: "exited", code: 0 }),
        ),
    }),
  );
  return { events, launches, layer };
});

it.effect("prepares the workspace, announces folders before launching desktop dev mode, and stops on prepare failure", () =>
  Effect.gen(function* () {
    const id = yield* decodeId("middle");
    const work = "/fixture/patcher work";
    const fresh = yield* makeFakes({
      workspacePath: `${work}/slots/workspace-middle`,
      runnerExit: { kind: "exited", code: 7 },
    });
    const result = yield* runDev({ work, id }).pipe(Effect.provide(fresh.layer));
    expect(result).toEqual({
      workspace: "/fixture/patcher work/slots/workspace-middle",
      home: "/fixture/patcher work/dev-home/middle",
      exitCode: 7,
    });
    expect(yield* Ref.get(fresh.events)).toEqual([
      "prepare middle",
      "home /fixture/patcher work/dev-home/middle",
      "announce workspace: /fixture/patcher work/slots/workspace-middle\nhome: /fixture/patcher work/dev-home/middle",
      "run /fixture/patcher work/slots/workspace-middle",
    ]);
    expect(yield* Ref.get(fresh.launches)).toEqual([
      {
        workspace: "/fixture/patcher work/slots/workspace-middle",
        home: "/fixture/patcher work/dev-home/middle",
        args: [
          "scripts/dev-runner.ts",
          "dev:desktop",
          "--home-dir",
          "/fixture/patcher work/dev-home/middle",
        ],
      },
    ]);

    const broken = yield* makeFakes({ prepareFailure: "middle: conflicts left in app.txt" });
    const error = yield* runDev({ work, id }).pipe(Effect.provide(broken.layer), Effect.flip);
    expect(error).toEqual(new StepFailed({ reason: "middle: conflicts left in app.txt" }));
    expect(yield* Ref.get(broken.events)).toEqual(["prepare middle"]);
    expect(yield* Ref.get(broken.launches)).toEqual([]);
  }),
);

it.effect("strips trailing slash from work when preparing home and maps interrupt to exit 130", () =>
  Effect.gen(function* () {
    const id = yield* decodeId("middle");
    const work = "/fixture/patcher work/";
    const existing = yield* makeFakes({
      workspacePath: "/fixture/patcher work/slots/workspace-middle",
      runnerExit: { kind: "interrupted" },
    });
    const result = yield* runDev({ work, id }).pipe(Effect.provide(existing.layer));
    expect(result).toEqual({
      workspace: "/fixture/patcher work/slots/workspace-middle",
      home: "/fixture/patcher work/dev-home/middle",
      exitCode: 130,
    });
    expect(yield* Ref.get(existing.events)).toEqual([
      "prepare middle",
      "home /fixture/patcher work/dev-home/middle",
      "announce workspace: /fixture/patcher work/slots/workspace-middle\nhome: /fixture/patcher work/dev-home/middle",
      "run /fixture/patcher work/slots/workspace-middle",
    ]);
  }),
);
