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
  type ExistingDevWorkspace,
} from "@app/dev";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

const decodeId = Schema.decodeEffect(PatchId);

const makeFakes = Effect.fn("makeFakes")(function* (input: {
  readonly installedVersion?: string;
  readonly existing?: ExistingDevWorkspace | undefined;
  readonly openPath?: string;
  readonly openFailure?: string;
  readonly runnerExit?: DevExit;
}) {
  const events = yield* Ref.make<ReadonlyArray<string>>([]);
  const launches = yield* Ref.make<ReadonlyArray<DevLaunch>>([]);
  const record = (entry: string) => Ref.update(events, (list) => [...list, entry]);
  const layer = Layer.mergeAll(
    Layer.succeed(DevWorkspace)({
      installedVersion: Effect.succeed(input.installedVersion ?? "0.1.15"),
      existing: (id) => record(`existing ${id}`).pipe(Effect.as(input.existing)),
      open: (id) =>
        record(`open ${id}`).pipe(
          Effect.andThen(
            input.openFailure !== undefined
              ? Effect.fail(new StepFailed({ reason: input.openFailure }))
              : Effect.succeed(input.openPath ?? `/work/slots/workspace-${id}`),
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

it.effect("opens a new workspace, announces folders before launching desktop dev mode, and stops on open failure", () =>
  Effect.gen(function* () {
    const id = yield* decodeId("middle");
    const work = "/fixture/patcher work";
    const fresh = yield* makeFakes({
      openPath: `${work}/slots/workspace-middle`,
      runnerExit: { kind: "exited", code: 7 },
    });
    const result = yield* runDev({ work, id }).pipe(Effect.provide(fresh.layer));
    expect(result).toEqual({
      workspace: "/fixture/patcher work/slots/workspace-middle",
      home: "/fixture/patcher work/dev-home/middle",
      reused: false,
      exitCode: 7,
    });
    expect(yield* Ref.get(fresh.events)).toEqual([
      "existing middle",
      "open middle",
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

    const broken = yield* makeFakes({ openFailure: "middle: conflicts left in app.txt" });
    const error = yield* runDev({ work, id }).pipe(Effect.provide(broken.layer), Effect.flip);
    expect(error).toEqual(new StepFailed({ reason: "middle: conflicts left in app.txt" }));
    expect(yield* Ref.get(broken.events)).toEqual(["existing middle", "open middle"]);
    expect(yield* Ref.get(broken.launches)).toEqual([]);
  }),
);

it.effect("reuses an existing ready workspace at the installed version and maps interrupt to exit 130", () =>
  Effect.gen(function* () {
    const id = yield* decodeId("middle");
    const work = "/fixture/patcher work/";
    const existing = yield* makeFakes({
      installedVersion: "0.1.15",
      existing: { path: "/fixture/patcher work/slots/workspace-middle", version: "0.1.15" },
      runnerExit: { kind: "interrupted" },
    });
    const result = yield* runDev({ work, id }).pipe(Effect.provide(existing.layer));
    expect(result).toEqual({
      workspace: "/fixture/patcher work/slots/workspace-middle",
      home: "/fixture/patcher work/dev-home/middle",
      reused: true,
      exitCode: 130,
    });
    expect(yield* Ref.get(existing.events)).toEqual([
      "existing middle",
      "home /fixture/patcher work/dev-home/middle",
      "announce workspace: /fixture/patcher work/slots/workspace-middle\nhome: /fixture/patcher work/dev-home/middle",
      "run /fixture/patcher work/slots/workspace-middle",
    ]);
  }),
);
