// Pure orchestration logic for `patcher.py dev <id>`: open or reuse a patch workspace, prepare an isolated home
// strictly inside the work folder, announce both folders before starting, run desktop dev mode, and resolve exit code.
import type { PatchId, StepFailed } from "@app/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** Exit code for a foreground command stopped by Ctrl-C (128 + SIGINT). */
export const INTERRUPT_EXIT_CODE = 130;

/** A ready workspace already present on disk for a patch id. */
export interface ExistingDevWorkspace {
  readonly path: string;
  readonly version: string;
}

/** Workspace lookup and creation for `dev`. Composition roots wire this to `@app/apply` and `@app/stack`. */
export interface DevWorkspaceShape {
  readonly installedVersion: Effect.Effect<string, StepFailed>;
  readonly existing: (id: PatchId) => Effect.Effect<ExistingDevWorkspace | undefined, StepFailed>;
  readonly open: (id: PatchId) => Effect.Effect<string, StepFailed>;
}
export class DevWorkspace extends Context.Service<DevWorkspace, DevWorkspaceShape>()("@app/dev/DevWorkspace") {}

/** Prepares the isolated `--home-dir` folder strictly inside the patcher's work folder. */
export interface DevHomeShape {
  readonly prepare: (work: string, id: PatchId) => Effect.Effect<string, StepFailed>;
}
export class DevHome extends Context.Service<DevHome, DevHomeShape>()("@app/dev/DevHome") {}

/** Absolute paths printed before launching the dev runner. */
export interface DevPaths {
  readonly workspace: string;
  readonly home: string;
}

/** Reports the workspace and isolated home folders before the dev runner starts. */
export interface DevReporterShape {
  readonly announce: (paths: DevPaths) => Effect.Effect<void>;
}
export class DevReporter extends Context.Service<DevReporter, DevReporterShape>()("@app/dev/DevReporter") {}

/** How the foreground desktop dev runner finished. */
export type DevExit =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "interrupted" };

/** Everything the platform runner needs to launch T3 Code's desktop dev mode. */
export interface DevLaunch {
  readonly workspace: string;
  readonly home: string;
  readonly args: ReadonlyArray<string>;
}

/** Runs T3 Code's desktop dev mode in the foreground and tears down its entire process tree on interrupt. */
export interface DevRunnerShape {
  readonly run: (launch: DevLaunch) => Effect.Effect<DevExit, StepFailed>;
}
export class DevRunner extends Context.Service<DevRunner, DevRunnerShape>()("@app/dev/DevRunner") {}

/** Final outcome of `runDev`. */
export interface DevSessionResult {
  readonly workspace: string;
  readonly home: string;
  readonly reused: boolean;
  readonly exitCode: number;
}

/** Isolated home folder strictly inside `work` for patch `id`. */
export const devHomePath = (work: string, id: PatchId): string => {
  const trimmed = work.length > 1 ? work.replace(/\/+$/, "") : work;
  return trimmed === "/" ? `/dev-home/${id}` : `${trimmed}/dev-home/${id}`;
};

/** Exact argv passed to Node to run T3 Code's desktop dev mode with an isolated `--home-dir`. */
export const devRunnerArgs = (home: string): ReadonlyArray<string> => [
  "scripts/dev-runner.ts",
  "dev:desktop",
  "--home-dir",
  home,
];

/** Shell exit status: 130 on Ctrl-C interrupt, otherwise the dev runner's exit code unchanged. */
export const resolveExitCode = (exit: DevExit): number => (exit.kind === "interrupted" ? INTERRUPT_EXIT_CODE : exit.code);

/** Human-readable lines naming both absolute folders, printed before launching the dev app. */
export const formatAnnouncement = (paths: DevPaths): string => `workspace: ${paths.workspace}\nhome: ${paths.home}`;

/**
 * Open or reuse the workspace for `id`, prepare an isolated home inside `work`, announce both folders while running,
 * launch T3 Code's desktop dev mode in the foreground, and return the resolved exit status.
 */
export const runDev: (input: {
  readonly work: string;
  readonly id: PatchId;
}) => Effect.Effect<DevSessionResult, StepFailed, DevWorkspace | DevHome | DevReporter | DevRunner> = Effect.fn(
  "runDev",
)(function* (input) {
  const workspaces = yield* DevWorkspace;
  const homes = yield* DevHome;
  const reporter = yield* DevReporter;
  const runner = yield* DevRunner;

  const installed = yield* workspaces.installedVersion;
  const existing = yield* workspaces.existing(input.id);
  const reused = existing !== undefined && existing.version === installed;
  const workspace = reused ? existing.path : yield* workspaces.open(input.id);
  const home = yield* homes.prepare(input.work, input.id);
  yield* reporter.announce({ workspace, home });
  const outcome = yield* runner.run({ workspace, home, args: devRunnerArgs(home) });
  return { workspace, home, reused, exitCode: resolveExitCode(outcome) };
});
