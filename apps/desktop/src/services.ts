// What the window and the CLI share: the user data folder, its settings, the real services, and each operation.
import {
  capture,
  type HostLoad,
  Installation,
  installedRecord,
  openWorkspace,
  Progress,
  PublishedPatches,
  type Synced,
  run,
  updates,
  type PatchWriter,
  type RunOptions,
  Resolver,
  type RunLog,
  type Shell,
  Source,
} from "@app/apply";
import {
  chosen as chosenCompanions,
  companionsOn,
  CompanionProgress,
  afterInstall,
  type CompanionRunner,
  mergedCompanions,
  runCompanions,
  withCompanions,
  withInterrupted,
} from "@app/companions";
import {
  DevReporter,
  DevWorkspace,
  formatAnnouncement,
  runDev,
} from "@app/dev";
import {
  DEFAULT_REPO_URL,
  PatchManifest,
  StepFailed,
  type BuildPlatform,
  type CaptureRequest,
  type InstalledRecord,
  type Patch,
  type PatchId,
  type RunReport,
  type Settings,
  type Stack,
  type Step,
} from "@app/contracts";
import {
  fileDevHome,
  fileLibrary,
  filePatchWriter,
  fileStackStore,
  loadInstalled,
  loadReport,
  loadSettings,
  loadFeeds,
  saveFeeds,
  installThemePresets,
  saveInstalled,
  saveReport,
} from "@app/files";
import { checkedRepos, enabledRepos, mergePatches, recordedFeeds, repoName, sameSource } from "@app/repos";
import {
  appended,
  arranged,
  before,
  library,
  Library,
  parsePatchId,
  saveStack,
  selected,
  StackStore,
} from "@app/stack";
import {
  cloneName,
  commandResolver,
  commandShell,
  gitPublishedPatches,
  gitSource,
  hostLoad,
  macInstallation,
  processCompanionRunner,
  processDevRunner,
  runLog,
} from "@app/system";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import type * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { defaultVerifyWorkers, parseVerifyWorkers } from "./text.ts";

export class Busy extends Schema.TaggedError<Busy>()("Busy", { pid: Schema.Number }) {
  override get message(): string {
    return `another run is going (pid ${this.pid})`;
  }
}

/** Whether process `pid` is running: signal 0 checks without sending; EPERM means it runs as someone else. */
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/** Take the lock file for this process: create it holding the pid, or take it over from a process that has ended. */
const takeLock = Effect.fn("takeLock")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory((yield* Path.Path).dirname(file), { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    const taken = yield* fs.writeFileString(file, `${process.pid}\n`, { flag: "wx" }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.succeed(false),
      ),
    );
    if (taken) return;
    const pid = Number.parseInt(yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")), 10);
    if (attempt > 0 || (Number.isInteger(pid) && pid > 0 && alive(pid))) return yield* new Busy({ pid });
    yield* fs.remove(file, { force: true });
  }
});

/** Whether a live process holds `<work>/patcher.lock`: a run (with its companions) is going. */
export const runGoing = Effect.fn("runGoing")(function* (work: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(work, "patcher.lock");
  const pid = Number.parseInt(yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")), 10);
  return Number.isInteger(pid) && pid > 0 && alive(pid);
});

/**
 * The last run's report as it stands: when no run is going, companions a stopped patcher left pending or running
 * show as failed, interrupted. None before the first run.
 */
export const lastRun = Effect.fn("lastRun")(function* (userdata: string, work: string) {
  const last = yield* loadReport(userdata);
  if (Option.isNone(last) || (yield* runGoing(work))) return last;
  return Option.some(withInterrupted(last.value));
});

/** Remove the lock file if this process still holds it. */
const dropLock = Effect.fn("dropLock")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const held = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  if (held.trim() === String(process.pid)) yield* fs.remove(file, { force: true });
});

/**
 * Run `effect` holding `<work>/patcher.lock`, so the window and the CLI never use the work folder's checkouts at once.
 * Fails with Busy while another live process holds it, unless `inheritedOwnerPid` names the parent holding it for us.
 */
export const locked = <A, E, R>(
  work: string,
  effect: Effect.Effect<A, E, R>,
  inheritedOwnerPid?: number,
): Effect.Effect<A, E | Busy | PlatformError.PlatformError, R | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = (yield* Path.Path).join(work, "patcher.lock");
    if (inheritedOwnerPid !== undefined && inheritedOwnerPid > 0 && alive(inheritedOwnerPid)) {
      const held = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
      if (held.trim() === String(inheritedOwnerPid)) return yield* effect;
    }
    return yield* Effect.acquireUseRelease(
      takeLock(file),
      () => effect,
      () => dropLock(file).pipe(Effect.ignore),
    );
  });

/** The user data folder: `--userdata <folder>` (or `--data <folder>`, the starter's test harness's flag), else `fallback`. */
export const userdataFolder = (argv: ReadonlyArray<string>, fallback: string): string => {
  const flag = argv.findIndex((each) => each === "--userdata" || each === "--data");
  return (flag === -1 ? undefined : argv[flag + 1]) ?? fallback;
};

/** Where the user data folder is when none is given: under the home folder, so it outlives T3 Code upgrades. */
export const defaultUserdata = (home: string): string => `${home}/.t3/userdata/patcher`;

export class NoSettings extends Schema.TaggedError<NoSettings>()("NoSettings", {}) {
  override get message(): string {
    return "no settings: run `python3 scripts/patcher.py init`";
  }
}

/** The settings file's path; the files package keeps settings there. */
export const settingsFile = Effect.fn("settingsFile")(function* (userdata: string) {
  return (yield* Path.Path).join(userdata, "settings.json");
});

/** The settings saved in `userdata`; NoSettings if there are none yet. */
export const settingsIn = Effect.fn("settingsIn")(function* (userdata: string) {
  const exists = yield* (yield* FileSystem.FileSystem)
    .exists(yield* settingsFile(userdata))
    .pipe(Effect.orElseSucceed(() => false));
  if (!exists) return yield* new NoSettings();
  return yield* loadSettings(userdata);
});

const libraryIn = (folder: string) => fileLibrary(folder).pipe(Layer.provide(NodeServices.layer));

/** The patches of `folders` as one library: where two have a patch of the same name, the first's is kept. */
const mergedLibrary = (folders: ReadonlyArray<string>): Layer.Layer<Library> =>
  Layer.succeed(Library)({
    patches: Effect.forEach(folders, (folder) =>
      Library.use((found) => found.patches).pipe(Effect.provide(libraryIn(folder))),
    ).pipe(Effect.map(mergePatches)),
  });

/**
 * The patches and the stack: all that listing and reordering patches needs. The patches are the patches folder's,
 * then those last pulled from each repository that's on, so patches an update installed can be listed and turned off.
 */
export const stackServices = (userdata: string, settings: Settings): Layer.Layer<Library | StackStore> =>
  Layer.merge(
    mergedLibrary([
      settings.patches,
      ...enabledRepos(settings.repos).map((repo) => `${settings.work}/repos/${cloneName(repo.url)}/patches`),
    ]),
    fileStackStore(userdata).pipe(Layer.provide(NodeServices.layer)),
  );

export type Services =
  | Library
  | StackStore
  | PatchWriter
  | Source
  | Shell
  | Resolver
  | Installation
  | PublishedPatches
  | HostLoad
  | RunLog
  | CompanionRunner;

const hostVerifyWorkers = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const probe = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("sysctl", ["-n", "hw.logicalcpu", "hw.memsize"], { stdin: "ignore" }),
      );
      const [out, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return code === 0 ? out : "";
    }),
  ).pipe(Effect.orElseSucceed(() => ""));
  const [coresRaw = "", memRaw = ""] = probe.trim().split(/\s+/);
  const cores = Number.parseInt(coresRaw, 10);
  const memoryBytes = Number.parseInt(memRaw, 10);
  return Number.isFinite(cores) && Number.isFinite(memoryBytes) ? defaultVerifyWorkers(cores, memoryBytes) : 1;
});

/** Reads `verify_workers` from `<home>/.config/b-stack/config.toml`, else this machine's default; undefined when invalid. */
export const resolvedVerifyWorkers = Effect.fn("resolvedVerifyWorkers")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(home, ".config/b-stack/config.toml");
  const text = (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))
    ? yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
    : "";
  const parsed = parseVerifyWorkers(text, 0);
  return parsed === 0 ? yield* hostVerifyWorkers : parsed;
});

/** Every real service for `settings`: the patches and stack, git, commands and the installed app. */
export const servicesFor = (userdata: string, settings: Settings): Layer.Layer<Services> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const logs = path.join(settings.work, "logs");
      const home = Option.getOrElse(
        yield* Config.option(Config.String("HOME")).pipe(Effect.orElseSucceed(() => Option.none<string>())),
        () => "",
      );
      const verifyWorkers =
        (home === "" ? undefined : yield* resolvedVerifyWorkers(home)) ?? (yield* hostVerifyWorkers);
      const shellDefaults = {
        BSTACK_VERIFY_WORKERS: String(verifyWorkers),
        NODE_COMPILE_CACHE: path.join(settings.work, "build-env/node-compile-cache"),
        npm_config_prefer_offline: "true",
      };
      return Layer.mergeAll(
        filePatchWriter(settings.patches),
        gitSource({ work: settings.work, repository: settings.target.repository }),
        commandShell(logs, shellDefaults),
        commandResolver({ command: settings.resolver, logs, defaults: { ...shellDefaults, ...settings.target.env } }),
        macInstallation({ installed: settings.target.installed, backups: path.join(settings.work, "backups") }),
        gitPublishedPatches({ root: path.join(settings.work, "repos") }),
        hostLoad,
        runLog(logs),
        processCompanionRunner(path.join(logs, "companions")),
      );
    }),
  ).pipe(Layer.provide(NodeServices.layer), Layer.merge(stackServices(userdata, settings)));

const patchNamed = Effect.fn("patchNamed")(function* (id: string) {
  const patches = yield* (yield* Library).patches;
  return patches.find((patch) => patch.manifest.id === id);
});

/** Save a changed stack, holding the lock so it can't interleave with a run or a capture; returns the patches. */
export const changeStack = Effect.fn("changeStack")(function* (work: string, stack: Stack) {
  return yield* locked(
    work,
    Effect.gen(function* () {
      yield* saveStack(stack);
      return yield* library;
    }),
  );
});

/**
 * What an installed record says besides what was installed: where updates come from, and how to run them (none when
 * the patcher wasn't run from a checkout with scripts/patcher.py).
 */
export interface RecordSource {
  readonly feeds: ReadonlyArray<string>;
  readonly update: InstalledRecord["update"];
}

/** Saves the installed record of an install; the install step runs it right after replacing the app. */
const recorder =
  (userdata: string, source: RecordSource) =>
  (version: string, patches: ReadonlyArray<Patch>): Effect.Effect<void, StepFailed> =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* installThemePresets(userdata, patches);
      yield* saveInstalled(userdata, installedRecord(version, patches, now, source.feeds, source.update));
      // feeds.json is the window's to keep as the repositories change; an install only makes it when there's none (the
      // first install), so it never writes back feeds the window has since changed.
      if (Option.isNone(yield* loadFeeds(userdata).pipe(Effect.orElseSucceed(() => Option.none())))) {
        const current = yield* settingsIn(userdata).pipe(Effect.option);
        if (Option.isSome(current)) yield* saveFeeds(userdata, { feeds: recordedFeeds(current.value.repos) });
      }
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.mapError((failure) => new StepFailed({ reason: failure.message })),
    );

/**
 * After a run whose install passed: each companion that's on, in order (see @app/companions), each one's result added
 * to the report as it goes, which `tell` hears. They run after the install step has replaced the app and opened it
 * again, so the app is never kept waiting on them; the run's steps, and so its outcome, never change. Returns the
 * report with them.
 */
const companionsAfter = Effect.fn("companionsAfter")(function* (
  settings: Settings,
  report: RunReport,
  tell: (report: RunReport) => Effect.Effect<void>,
) {
  const companions = companionsOn(settings.companions ?? []);
  if (!afterInstall(report) || companions.length === 0) return report;
  const results = yield* runCompanions(companions).pipe(
    Effect.provideService(CompanionProgress, { report: (sofar) => tell(withCompanions(report, sofar)) }),
  );
  return withCompanions(report, results);
});

/**
 * Apply the patches that are on, in stack order, and keep the report as the last run. An install saves the
 * installed record as soon as the app is replaced; when it passed, the companions run after it. Holds the lock
 * throughout, companions included, so nothing else replaces the last run while they add to it.
 */
export const applyStack = Effect.fn("applyStack")(function* (
  userdata: string,
  settings: Settings,
  install: boolean,
  source: RecordSource,
  options?: { readonly platform?: BuildPlatform; readonly device?: string },
) {
  const evidence = (yield* Path.Path).join(settings.work, "evidence");
  return yield* locked(
    settings.work,
    Effect.gen(function* () {
      const patches = yield* (yield* Library).patches;
      const { stack } = yield* library;
      const chosen = selected(stack, patches);
      const report: RunReport = yield* run(settings.target, chosen, install, { evidence }, {
        record: recorder(userdata, source),
        ...(options?.platform === undefined ? {} : { platform: options.platform }),
        ...(options?.device === undefined ? {} : { device: options.device }),
      });
      yield* saveReport(userdata, report);
      return yield* companionsAfter(settings, report, yield* reporter(userdata));
    }),
  );
});

/**
 * Run companions by hand: the one named `only` (on or off), else each one that's on, in order, each result saved into
 * the last run's report as it goes in place of that companion's earlier one (a report with no steps when there's no
 * last run), as after an install. Holds the lock. Returns their results; none when no companion is on.
 */
export const companionsByHand = Effect.fn("companionsByHand")(function* (
  userdata: string,
  settings: Settings,
  only?: string,
) {
  return yield* locked(
    settings.work,
    Effect.gen(function* () {
      const companions = yield* chosenCompanions(settings.companions ?? [], only);
      if (companions.length === 0) return [];
      const last = yield* loadReport(userdata).pipe(Effect.orElseSucceed(() => Option.none<RunReport>()));
      const base = withInterrupted(Option.getOrElse(last, (): RunReport => ({ version: "", install: false, steps: [] })));
      const progress = yield* Progress;
      // Saved in place of each one's earlier result; told only this run's.
      return yield* runCompanions(companions).pipe(
        Effect.provideService(CompanionProgress, {
          report: (results) =>
            saveReport(userdata, withCompanions(base, mergedCompanions(base, results))).pipe(
              Effect.ignore,
              Effect.andThen(progress.report(withCompanions(base, results))),
            ),
        }),
      );
    }),
  );
});

const SyncedRepo = Schema.Struct({
  url: Schema.String,
  from: Schema.NullOr(Schema.String),
  to: Schema.String,
  reset: Schema.Boolean,
});

/** What the pull did, handed to the published patcher: each repository's patches folder and sync, in order. */
const PrePulled = Schema.Struct({
  folders: Schema.Array(Schema.String),
  before: Schema.Array(PatchManifest),
  synced: Schema.Array(SyncedRepo),
  lockPid: Schema.optionalKey(Schema.Int),
});
export type PrePulled = typeof PrePulled.Type;

/**
 * What a parent patcher hands its own repository's patcher, in `T3_PATCHER_PREPULLED`. `folder` and `synced` are that
 * repository's clone, which is all a patcher from before patch repositories were configurable reads (it ignores the
 * rest, and applies that clone alone); `folders` and `syncedRepos` are every repository's, in order.
 */
const HandoffPayload = Schema.Struct({
  folder: Schema.String,
  before: Schema.Array(PatchManifest),
  synced: SyncedRepo,
  lockPid: Schema.optionalKey(Schema.Int),
  folders: Schema.optionalKey(Schema.Array(Schema.String)),
  syncedRepos: Schema.optionalKey(Schema.Array(SyncedRepo)),
});
const handoffJson = Schema.fromJsonString(HandoffPayload);

export const PREPULLED_ENV = "T3_PATCHER_PREPULLED";

/**
 * What a parent patcher handed over: what it pulled, or, from a patcher that pulled only its one clone, just the lock
 * it holds, so this process pulls the repositories that are on itself.
 */
export type Handoff = { readonly prePulled: PrePulled } | { readonly inheritedLock: number | undefined };

export const decodeHandoff = (raw: string) =>
  Schema.decodeEffect(handoffJson)(raw).pipe(
    Effect.map((payload): Handoff =>
      payload.folders !== undefined && payload.syncedRepos !== undefined
        ? {
            prePulled: {
              folders: payload.folders,
              synced: payload.syncedRepos,
              before: payload.before,
              ...(payload.lockPid === undefined ? {} : { lockPid: payload.lockPid }),
            },
          }
        : { inheritedLock: payload.lockPid },
    ),
  );

/** The payload for a handoff to the repository at `own` in `pulled`. */
const encodeHandoff = (pulled: PrePulled, own: number, lockPid: number) =>
  Schema.encodeEffect(handoffJson)({
    folder: pulled.folders[own] ?? "",
    before: pulled.before,
    synced: pulled.synced[own] ?? { url: "", from: null, to: "", reset: false },
    lockPid,
    folders: pulled.folders,
    syncedRepos: pulled.synced,
  });

/** Reads and removes `T3_PATCHER_PREPULLED` from `process.env` so no child process inherits stale handoff data. */
export const consumePrePulledEnv = (): string | undefined => {
  const raw = process.env[PREPULLED_ENV];
  delete process.env[PREPULLED_ENV];
  return raw;
};

/** How `update` is asked to run: the app version to build, the running app's pid to quit and open again, and any pre-synced published state. */
export interface UpdateRequest {
  readonly t3?: string;
  readonly relaunch?: number;
  readonly prePulled?: PrePulled;
  /** The pid of a parent patcher holding the lock for this run, which pulls for itself. */
  readonly inheritedLock?: number;
}

const short = (commit: string): string => commit.slice(0, 7);

const pull = (name: string, status: Step["status"], note: string): Step => ({ kind: "pull", name, status, note });

/** The pull step's note: what the sync of the published clone did. */
export const syncedNote = (synced: Synced): string => {
  if (synced.from === null) return `cloned ${synced.url} at ${short(synced.to)}`;
  if (synced.from === synced.to) return `up to date at ${short(synced.to)}`;
  return `${short(synced.from)} → ${short(synced.to)}${synced.reset ? " (reset to the published branch)" : ""}`;
};

const NO_REPOS = "no patch repository is on: add one, or turn one on, under Repositories in T3 Patcher";

const pullReport = (steps: ReadonlyArray<Step>): RunReport => ({ version: "", install: true, steps });

/** The git checkout holding `patchesFolder`, when it has `scripts/patcher.py`. */
const patcherCheckout = Effect.fn("patcherCheckout")(function* (patchesFolder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  let folder = path.resolve(patchesFolder);
  while (!(yield* exists(path.join(folder, ".git"))) && path.dirname(folder) !== folder) {
    folder = path.dirname(folder);
  }
  const script = path.join(folder, "scripts", "patcher.py");
  return (yield* exists(script)) ? { checkout: folder, script } : undefined;
});

const applyPulled = Effect.fn("applyPulled")(function* (
  userdata: string,
  settings: Settings,
  request: UpdateRequest,
  source: RecordSource,
  pulled: PrePulled,
  tell: (report: RunReport) => Effect.Effect<void>,
) {
  const evidence = (yield* Path.Path).join(settings.work, "evidence");
  const pulledSteps = pulled.synced.map((synced) => pull(repoName(synced.url), "passed", syncedNote(synced)));
  const publishedLibrary = mergedLibrary(pulled.folders);
  const storeLayer = fileStackStore(userdata).pipe(Layer.provide(NodeServices.layer));
  const patches = yield* Library.use((found) => found.patches).pipe(Effect.provide(publishedLibrary));
  const saved = yield* StackStore.use((store) => store.load).pipe(Effect.provide(storeLayer));
  const stack = yield* saveStack(saved).pipe(Effect.provide(Layer.merge(publishedLibrary, storeLayer)));
  const chosen = selected(stack, patches);
  const installed = yield* (yield* Installation).version.pipe(Effect.orElseSucceed(() => "unknown"));
  const updating = updates({
    app: settings.target.name,
    t3: { from: installed, to: request.t3 ?? installed },
    installed: Option.getOrUndefined(yield* loadInstalled(userdata).pipe(Effect.orElseSucceed(() => Option.none()))),
    before: pulled.before,
    patches: chosen,
  });
  const withPull = (report: RunReport): RunReport => ({ ...report, steps: [...pulledSteps, ...report.steps] });
  const prefixed = Layer.succeed(Progress)({ report: Effect.fn("Progress.report")((report) => tell(withPull(report))) });
  const options: RunOptions = {
    updating,
    save: false,
    record: recorder(userdata, source),
    ...(request.t3 === undefined ? {} : { version: request.t3 }),
    ...(request.relaunch === undefined ? {} : { relaunch: request.relaunch }),
  };
  const report = withPull(yield* run(settings.target, chosen, true, { evidence }, options).pipe(Effect.provide(prefixed)));
  yield* saveReport(userdata, report);
  return yield* companionsAfter(settings, report, tell);
});

const reporter = Effect.fn("reporter")(function* (userdata: string) {
  const progress = yield* Progress;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("tell")(function* (report: RunReport) {
    yield* progress.report(report);
    yield* saveReport(userdata, report).pipe(
      Effect.ignore,
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });
});

/**
 * Sync each patch repository that's on, in order, telling each step as it goes; the first that fails stops the pull,
 * and the rest are skipped. Returns what was pulled, or the failed report.
 */
const pullAndReport = Effect.fn("pullAndReport")(function* (
  settings: Settings,
  tell: (report: RunReport) => Effect.Effect<void>,
) {
  const checked = yield* checkedRepos(enabledRepos(settings.repos)).pipe(Effect.result);
  if (Result.isFailure(checked)) {
    const failed = pullReport([pull("patches", "failed", `the repositories in settings: ${checked.failure.message}`)]);
    yield* tell(failed);
    return Result.fail(failed);
  }
  const repos = checked.success;
  if (repos.length === 0) {
    const failed = pullReport([pull("patches", "failed", NO_REPOS)]);
    yield* tell(failed);
    return Result.fail(failed);
  }
  const names = repos.map((repo) => repoName(repo.url));
  const shown = (done: ReadonlyArray<Step>, current: Step, rest: Step["status"]) =>
    pullReport([...done, current, ...names.slice(done.length + 1).map((name) => pull(name, rest, ""))]);
  yield* tell(shown([], pull(names[0] ?? "patches", "running", ""), "pending"));
  const fs = yield* FileSystem.FileSystem;
  const published = yield* PublishedPatches;
  const folders = repos.map((repo) => published.folder(repo));
  // Before the sync: the published patches last pulled, or, the first time, the patches folder.
  const pulledBefore: Array<string> = [];
  for (const folder of folders) {
    if (yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false))) pulledBefore.push(folder);
  }
  // Only for saying what's updated: a cached clone it can't read (one the sync will fix) never stops the pull.
  const was = yield* library.pipe(
    Effect.provide(pulledBefore.length === 0 ? libraryIn(settings.patches) : mergedLibrary(pulledBefore)),
    Effect.map((found) => found.patches),
    Effect.orElseSucceed((): ReadonlyArray<PatchManifest> => []),
  );
  const done: Array<Step> = [];
  const synced: Array<Synced> = [];
  for (const [index, repo] of repos.entries()) {
    const name = names[index] ?? repo.url;
    if (index > 0) yield* tell(shown(done, pull(name, "running", ""), "pending"));
    const result = yield* published.sync(repo).pipe(Effect.result);
    if (Result.isFailure(result)) {
      const failed = shown(done, pull(name, "failed", result.failure.reason), "skipped");
      yield* tell(failed);
      return Result.fail(failed);
    }
    synced.push(result.success);
    done.push(pull(name, "passed", syncedNote(result.success)));
  }
  const pulled: PrePulled = { folders, before: [...was], synced };
  return Result.succeed(pulled);
});

/**
 * Update: sync the published patches (a clone of each patch repository that's on, under the work folder, which
 * nothing else edits) to each repository's branch; patches that are new there join the stack on. Then apply the
 * stack, with the published patches of every repository that's on, and install it, building `request.t3` if given, else the installed version.
 * Patches rebased onto that version aren't saved: the clone stays as published. Each report is saved as the last run
 * as it changes, so the app can follow it; the first steps are the pulls. Nothing is installed unless every step
 * passes; the install saves the installed record right after replacing the app. Holds the lock throughout.
 */
export const updateStack = Effect.fn("updateStack")(function* (
  userdata: string,
  settings: Settings,
  request: UpdateRequest,
  source: RecordSource,
) {
  return yield* locked(
    settings.work,
    Effect.gen(function* () {
      const tell = yield* reporter(userdata);
      if (request.prePulled !== undefined) {
        return yield* applyPulled(userdata, settings, request, source, request.prePulled, tell);
      }
      const pulled = yield* pullAndReport(settings, tell);
      return Result.isFailure(pulled)
        ? pulled.failure
        : yield* applyPulled(userdata, settings, request, source, pulled.success, tell);
    }),
    request.prePulled?.lockPid ?? request.inheritedLock,
  );
});

export interface PublishedUpdateInput {
  readonly userdata: string;
  readonly settings: Settings;
  readonly request: UpdateRequest;
  readonly source: RecordSource;
  readonly runningRepository: string;
  readonly searchPath: string;
  readonly pythonCommand?: string;
  readonly onOutput?: {
    readonly stdout: (chunk: string) => Effect.Effect<void>;
    readonly stderr: (chunk: string) => Effect.Effect<void>;
  };
}

export type PublishedUpdateOutcome =
  | { readonly kind: "in-process"; readonly report: RunReport }
  | { readonly kind: "handed-off"; readonly code: number }
  | { readonly kind: "failed-before-cli"; readonly report: RunReport; readonly code: number };

/**
 * Syncs each patch repository that's on to its branch first while holding `<work>/patcher.lock`; when the patcher's
 * own repository (the origin of the checkout it runs from) is among them and its clone holds `scripts/patcher.py`
 * (and this process wasn't handed a pull), invalidates any stale CLI bundle if the commit changed and runs that
 * `scripts/patcher.py` under the same lock, so changes to `t3-patcher` itself always build and run automatically.
 */
/** The URL of the git origin of the checkout holding `folder`; undefined when there's none. */
const originOf = Effect.fn("originOf")(function* (folder: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const url = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-C", folder, "remote", "get-url", "origin"], { stdin: "ignore" }),
      );
      const [out, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], {
        concurrency: "unbounded",
      });
      return code === 0 ? out.trim() : "";
    }),
  ).pipe(Effect.orElseSucceed(() => ""));
  return url === "" ? undefined : url;
});

/**
 * How the app runs `update` from the clone of the patcher's own repository (the origin of `runningRepository`, else
 * the default) under the work folder, when that repository is on: updates keep that clone current, so the command
 * always runs a patcher that knows the repositories in settings. Undefined when that repository is off.
 */
export const ownCloneUpdate = Effect.fn("ownCloneUpdate")(function* (
  settings: Settings,
  userdata: string,
  searchPath: string,
  runningRepository: string,
) {
  const ownUrl = (yield* originOf(runningRepository)) ?? DEFAULT_REPO_URL;
  const own = enabledRepos(settings.repos).find((repo) => sameSource(repo.url, ownUrl));
  if (own === undefined) return undefined;
  const clone = (yield* Path.Path).join(settings.work, "repos", cloneName(own.url));
  return yield* updateCommand(clone, userdata, searchPath);
});

export const runPublishedUpdate = Effect.fn("runPublishedUpdate")(function* (input: PublishedUpdateInput) {
  const path = yield* Path.Path;
  const resolvedUserdata = path.resolve(input.userdata);
  if (input.request.prePulled !== undefined || input.request.inheritedLock !== undefined) {
    const report = yield* updateStack(resolvedUserdata, input.settings, input.request, input.source);
    const inProcess: PublishedUpdateOutcome = { kind: "in-process", report };
    return inProcess;
  }
  const fs = yield* FileSystem.FileSystem;
  const tell = yield* reporter(resolvedUserdata);
  return yield* locked(
    input.settings.work,
    Effect.gen(function* () {
      const pulled = yield* pullAndReport(input.settings, tell);
      if (Result.isFailure(pulled)) {
        const done: PublishedUpdateOutcome = { kind: "in-process", report: pulled.failure };
        return done;
      }
      // The patcher itself updates only from its own repository (the one it runs from, else the default), when that's
      // on: never from another patch repository.
      const ownUrl = (yield* originOf(input.runningRepository)) ?? DEFAULT_REPO_URL;
      const own = pulled.success.synced.findIndex((synced) => sameSource(synced.url, ownUrl));
      const ownSynced = pulled.success.synced[own];
      const ownFolder = pulled.success.folders[own];
      const found = ownFolder === undefined ? undefined : yield* patcherCheckout(ownFolder);
      // A patcher from before patch repositories were configurable would apply its own clone alone: with others
      // pulled too, it isn't handed the run, which goes on here with every repository's patches.
      const multiRepo =
        found === undefined
          ? false
          : yield* fs
              .readFileString(path.join(found.checkout, "apps", "desktop", "src", "services.ts"))
              .pipe(
                Effect.map((text) => text.includes("syncedRepos")),
                Effect.orElseSucceed(() => false),
              );
      const targetPatcher = multiRepo || pulled.success.synced.length === 1 ? found : undefined;
      if (targetPatcher === undefined) {
        const report = yield* applyPulled(
          resolvedUserdata,
          input.settings,
          input.request,
          input.source,
          pulled.success,
          tell,
        );
        const done: PublishedUpdateOutcome = { kind: "in-process", report };
        return done;
      }
      if (ownSynced !== undefined && ownSynced.from !== ownSynced.to) {
        yield* fs
          .remove(path.join(targetPatcher.checkout, "apps", "desktop", "dist", "cli.cjs"), { force: true })
          .pipe(Effect.ignore);
      }
      const runningBin = path.join(path.resolve(input.runningRepository), "node_modules", ".bin");
      const cleanedPath = distinctPath(input.searchPath)
        .split(":")
        .filter((entry) => entry !== runningBin)
        .join(":");
      const python = input.pythonCommand ?? (yield* onPath("python3", cleanedPath)) ?? "/usr/bin/python3";
      const encodedPrePulled = yield* encodeHandoff(pulled.success, own, process.pid);
      const childArgs = [
        targetPatcher.script,
        "update",
        "--userdata",
        resolvedUserdata,
        ...(input.request.t3 === undefined ? [] : ["--t3", input.request.t3]),
        ...(input.request.relaunch === undefined ? [] : ["--relaunch", String(input.request.relaunch)]),
      ];
      const writeStdout =
        input.onOutput?.stdout ?? ((chunk: string) => Effect.sync(() => void process.stdout.write(chunk)));
      const writeStderr =
        input.onOutput?.stderr ?? ((chunk: string) => Effect.sync(() => void process.stderr.write(chunk)));
      const spawned = yield* Effect.scoped(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const handle = yield* spawner.spawn(
            ChildProcess.make(python, childArgs, {
              cwd: targetPatcher.checkout,
              env: { PATH: cleanedPath, [PREPULLED_ENV]: encodedPrePulled },
              extendEnv: true,
              stdin: "ignore",
            }),
          );
          const kept: Array<string> = [];
          const outDrain = yield* handle.stdout.pipe(
            Stream.decodeText,
            Stream.runForEach((chunk) => Effect.sync(() => kept.push(chunk)).pipe(Effect.andThen(writeStdout(chunk)))),
            Effect.forkScoped,
          );
          const errDrain = yield* handle.stderr.pipe(
            Stream.decodeText,
            Stream.runForEach((chunk) => Effect.sync(() => kept.push(chunk)).pipe(Effect.andThen(writeStderr(chunk)))),
            Effect.forkScoped,
          );
          const code = yield* handle.exitCode;
          yield* Fiber.joinAll([outDrain, errDrain]).pipe(Effect.timeoutOption("2 seconds"));
          return { code, output: kept.join("") };
        }),
      ).pipe(Effect.result);
      const outcome = Result.isSuccess(spawned)
        ? spawned.success
        : { code: 1, output: `couldn't run ${python}: ${spawned.failure.message}` };
      if (outcome.code !== 0) {
        const saved = yield* loadReport(resolvedUserdata).pipe(Effect.orElseSucceed(() => Option.none<RunReport>()));
        if (Option.isNone(saved) || !saved.value.steps.some((step) => step.status === "failed")) {
          const lines = outcome.output.trimEnd().split("\n").slice(-20).join("\n");
          const reason = lines === "" ? `published patcher exited with code ${outcome.code}` : lines;
          const name = ownSynced === undefined ? "patches" : repoName(ownSynced.url);
          const failed: RunReport = { version: "", install: true, steps: [pull(name, "failed", reason)] };
          yield* tell(failed);
          const beforeCli: PublishedUpdateOutcome = { kind: "failed-before-cli", report: failed, code: outcome.code };
          return beforeCli;
        }
      }
      const handedOff: PublishedUpdateOutcome = { kind: "handed-off", code: outcome.code };
      return handedOff;
    }),
  );
});

/** `searchPath` (a PATH value) with each folder once, where it first appears. */
export const distinctPath = (searchPath: string): string =>
  [...new Set(searchPath.split(":").filter((folder) => folder !== ""))].join(":");

/** The first `name` in the folders of `searchPath` (a PATH value), as an absolute path; undefined if none has it. */
export const onPath = Effect.fn("onPath")(function* (name: string, searchPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const folder of searchPath.split(":")) {
    if (!path.isAbsolute(folder)) continue;
    const candidate = path.join(folder, name);
    const info = yield* fs.stat(candidate).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "File") return candidate;
  }
  return undefined;
});

/**
 * How the app runs this repository's `update` with `userdata`: python3 (absolute, found on `searchPath`) running
 * scripts/patcher.py in `repository`, with `searchPath` (each folder once) as its PATH. The app runs it without a
 * shell, with that PATH, so an update it starts finds the same python3 and tools and records the same again.
 */
export const updateCommand = Effect.fn("updateCommand")(function* (
  repository: string,
  userdata: string,
  searchPath: string,
) {
  const path = yield* Path.Path;
  const kept = distinctPath(searchPath);
  const python = (yield* onPath("python3", kept)) ?? "/usr/bin/python3";
  const command = [python, path.join(repository, "scripts", "patcher.py"), "update", "--userdata", path.resolve(userdata)];
  const update: InstalledRecord["update"] = { command, cwd: repository, path: kept };
  return update;
});

/**
 * How the app runs `update` for these settings: from the checkout that holds the patches folder (its nearest
 * folder with .git), when that checkout has scripts/patcher.py; else none, and updates run from the command line.
 */
export const updateSource = Effect.fn("updateSource")(function* (
  settings: Settings,
  userdata: string,
  searchPath: string,
) {
  const found = yield* patcherCheckout(settings.patches);
  if (found === undefined) return undefined;
  return yield* updateCommand(found.checkout, userdata, searchPath);
});

const prepareWorkspace = Effect.fn("prepareWorkspace")(function* (
  settings: Settings,
  id: PatchId,
  options?: { readonly keepUncaptured?: boolean },
) {
  return yield* locked(
    settings.work,
    Effect.gen(function* () {
      const patches = yield* (yield* Library).patches;
      const { stack } = yield* library;
      return yield* openWorkspace(settings.target, before(stack, patches, id), yield* patchNamed(id), id, options);
    }),
  );
});

/** Open the workspace for patch `raw` (new or existing): the patches before it applied. Returns its folder. */
export const workspaceFor = Effect.fn("workspaceFor")(function* (settings: Settings, raw: string) {
  return yield* prepareWorkspace(settings, yield* parsePatchId(raw));
});

/**
 * Open or refresh a clean workspace like `workspace <id>` while keeping uncaptured edits, prepare an isolated home
 * under `settings.work`, print both folders while running, and run T3 Code's desktop dev mode in the foreground.
 */
export const devFor = Effect.fn("devFor")(function* (input: {
  readonly settings: Settings;
  readonly raw: string;
  readonly patcherRoot: string;
}) {
  const id = yield* parsePatchId(input.raw);
  const installation = yield* Installation;
  const source = yield* Source;
  const resolver = yield* Resolver;
  const patchesService = yield* Library;
  const stackStore = yield* StackStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const devWorkspaceLayer = Layer.succeed(DevWorkspace)({
    prepare: Effect.fn("DevWorkspace.prepare")((patchId) =>
      prepareWorkspace(input.settings, patchId, { keepUncaptured: true }).pipe(
        Effect.provideService(Installation, installation),
        Effect.provideService(Source, source),
        Effect.provideService(Resolver, resolver),
        Effect.provideService(Library, patchesService),
        Effect.provideService(StackStore, stackStore),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError((error) => (error._tag === "StepFailed" ? error : new StepFailed({ reason: error.message }))),
      ),
    ),
  });

  const devReporterLayer = Layer.succeed(DevReporter)({
    announce: Effect.fn("DevReporter.announce")((paths) =>
      Effect.sync(() => {
        process.stdout.write(`${formatAnnouncement(paths)}\n`);
      }),
    ),
  });

  const nodeLayer = Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, fs),
    Layer.succeed(Path.Path, path),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const layers = Layer.mergeAll(
    devWorkspaceLayer,
    devReporterLayer,
    fileDevHome.pipe(Layer.provide(nodeLayer)),
    processDevRunner({ targetEnv: input.settings.target.env, patcherRoot: input.patcherRoot }).pipe(
      Layer.provide(nodeLayer),
    ),
  );

  return yield* runDev({ work: input.settings.work, id }).pipe(Effect.provide(layers));
});

/**
 * Save the changes in a patch's workspace as the patch. A new patch goes last in the stack, on: its workspace had
 * every patch that is on applied. Returns its manifest.
 */
export const capturePatch = Effect.fn("capturePatch")(function* (settings: Settings, request: CaptureRequest) {
  return yield* locked(
    settings.work,
    Effect.gen(function* () {
      const existing = yield* patchNamed(request.id);
      const patch = yield* capture(settings.target, request, existing);
      if (existing === undefined) {
        const patches = yield* (yield* Library).patches;
        yield* saveStack(appended(arranged(patches, yield* (yield* StackStore).load), request.id));
      }
      const manifest: PatchManifest = patch.manifest;
      return manifest;
    }),
  );
});

/** The installed app's version. */
export const installedVersion = Effect.gen(function* () {
  return yield* (yield* Installation).version;
});

/**
 * electron-builder downloads Electron into <home>/Library/Caches/electron whatever the environment says, so that
 * folder becomes a link to `cache` (on the work folder's drive). A real folder already there is left alone: says
 * how to move it. Returns the line to print.
 */
export const linkElectronCache = Effect.fn("linkElectronCache")(function* (home: string, cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const link = path.join(home, "Library", "Caches", "electron");
  const target = yield* fs.readLink(link).pipe(Effect.option);
  if (Option.isSome(target)) return `electron download cache: ${link} -> ${target.value} (kept)`;
  if (yield* fs.exists(link)) {
    return `electron download cache: ${link} is a folder on this drive; move its contents to ${cache}, delete it, and run init --force to link it`;
  }
  yield* fs.makeDirectory(cache, { recursive: true });
  yield* fs.makeDirectory(path.dirname(link), { recursive: true });
  yield* fs.symlink(cache, link);
  return `electron download cache: linked ${link} -> ${cache}`;
});
