// The CLI's commands, shared by the CLI entrypoint and verification harnesses.
import { Progress } from "@app/apply";
import {
  BuildPlatform,
  CaptureRequest,
  type CompanionResult,
  type PatchId,
  type RunReport,
  type Settings,
  type Stack,
  type Step,
  type UpdateItem,
} from "@app/contracts";
import { defaultSettings, fileLibrary, saveFeed, saveFeeds, saveSettings } from "@app/files";
import { recordedFeeds } from "@app/repos";
import { feedIndex, Library, library, moved, parsePatchId, toggled } from "@app/stack";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import {
  ANDROID_APK_RELATIVE_PATH,
  androidReleaseUrls,
  buildAndroidReleaseManifest,
  DEFAULT_ANDROID_RELEASE_REPO,
  DEFAULT_ANDROID_RELEASE_TAG,
  defaultAndroidVersionCode,
  encodeAndroidReleaseManifest,
  parseAndroidOutputMetadata,
  publishAndroidReleaseToGitHub,
  sha256File,
  stageAndroidReleaseAssets,
  verifyAndroidApkConnectConfig,
  withAndroidReleaseEnv,
} from "./androidRelease.ts";
import {
  applyStack,
  capturePatch,
  changeStack,
  companionsByHand,
  consumePrePulledEnv,
  decodeHandoff,
  defaultUserdata,
  devFor,
  installedVersion,
  lastRun,
  linkElectronCache,
  ownCloneUpdate,
  PREPULLED_ENV,
  resolvedVerifyWorkers,
  runPublishedUpdate,
  type Services,
  servicesFor,
  settingsFile,
  settingsIn,
  stackServices,
  updateCommand,
  updateSource,
  type Handoff,
  type UpdateRequest,
  userdataFolder,
  workspaceFor,
} from "./services.ts";
import {
  buildEnv,
  companionLine,
  companionLines,
  type Line,
  outcome,
  parse,
  refreshBuildEnv,
  stackLines,
  stepLine,
  updatingLine,
} from "./text.ts";

const USAGE = `usage: t3-patcher <command> [--userdata <folder>]
  init [--patches <folder>] [--work <folder>] [--force]
  status
  apply [--install] [--platform desktop|ios|android] [--device <id>]
  publish-android [--repo <owner/name>] [--tag <tag>] [--version-code <n>] [--notes <text>] [--apk <path>] [--dry-run]
  update [--t3 <version>] [--relaunch <pid>]
  index [--patches <folder>]
  workspace <id>
  dev <id>
  capture <id> --title <text> --summary <text>
  enable <id>
  disable <id>
  move <id> up|down
  companions list
  companions run [--id <id>]`;

class Usage extends Schema.TaggedError<Usage>()("Usage", { what: Schema.String }) {
  override get message(): string {
    return `${this.what}\n${USAGE}`;
  }
}

class Refused extends Schema.TaggedError<Refused>()("Refused", { why: Schema.String }) {
  override get message(): string {
    return this.why;
  }
}

const isSettled = (step: Step, report: RunReport): boolean => {
  if (step.status === "passed" || step.status === "skipped") return true;
  if (step.status !== "failed") return false;
  if (step.kind !== "journey") return true;
  return (
    step.note.includes("; first attempt failed: ") ||
    report.steps.some((other) => other.kind !== "journey" && other.status === "failed")
  );
};

/**
 * Prints each companion's line once it starts (with its log, since an upgrade can run for many minutes) and once it
 * finishes, in order.
 */
const companionTeller = Effect.gen(function* () {
  const cursor = yield* Ref.make({ done: 0, announced: -1 });
  return Effect.fn("tellCompanions")(function* (results: ReadonlyArray<CompanionResult>) {
    let { done, announced } = yield* Ref.get(cursor);
    while (done < results.length) {
      const result = results[done];
      if (result === undefined || result.status === "pending") break;
      if (result.status === "running") {
        if (announced < done) yield* Console.log(companionLine(result));
        announced = done;
        break;
      }
      yield* Console.log(companionLine(result));
      done += 1;
    }
    yield* Ref.set(cursor, { done, announced });
  });
});

/**
 * Prints what an update changes, when a report first says, and each step's final line in canonical plan order once
 * earlier steps have settled so stdout never depends on concurrent scheduling or host load; then the companions'.
 */
export const printer = Layer.effect(Progress)(
  Effect.gen(function* () {
    const nextIndex = yield* Ref.make(0);
    const told = yield* Ref.make<ReadonlyArray<UpdateItem> | undefined>(undefined);
    const tellCompanions = yield* companionTeller;
    return {
      report: Effect.fn("Progress.report")(function* (report: RunReport) {
        if (report.updating !== undefined && (yield* Ref.getAndSet(told, report.updating)) === undefined) {
          yield* Console.log(updatingLine(report.updating));
        }
        let cursor = yield* Ref.get(nextIndex);
        while (cursor < report.steps.length) {
          const step = report.steps[cursor];
          if (step === undefined || !isSettled(step, report)) break;
          yield* Console.log(stepLine(step));
          cursor += 1;
        }
        yield* Ref.set(nextIndex, cursor);
        if (cursor === report.steps.length) yield* tellCompanions(report.companions ?? []);
      }),
    };
  }),
);

/** Prints only the companions' lines: for `companions run`, whose report keeps the last run's steps. */
export const companionPrinter = Layer.effect(Progress)(
  Effect.gen(function* () {
    const tellCompanions = yield* companionTeller;
    return {
      report: Effect.fn("Progress.report")((report: RunReport) => tellCompanions(report.companions ?? [])),
    };
  }),
);

/** The work folder when none is given: <cache folder>/t3-patcher, from $BSTACK_CACHE_DIR or ~/.config/b-stack/config.toml. */
const cacheWork = Effect.fn("cacheWork")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configured = yield* Config.option(Config.String("BSTACK_CACHE_DIR"));
  if (Option.isSome(configured) && configured.value !== "") return path.join(configured.value, "t3-patcher");
  const file = path.join(home, ".config/b-stack/config.toml");
  const text = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
  const cache = /^\s*cache_dir\s*=\s*"([^"]+)"/m.exec(text)?.[1];
  if (cache !== undefined) return path.join(cache, "t3-patcher");
  return yield* new Refused({
    why: "no work folder: pass --work <folder>, or set $BSTACK_CACHE_DIR or cache_dir in ~/.config/b-stack/config.toml",
  });
});

/** Reads `verify_workers` from `~/.config/b-stack/config.toml` when present (else this machine's default). */
const configuredVerifyWorkers = Effect.fn("configuredVerifyWorkers")(function* (home: string) {
  const path = yield* Path.Path;
  const file = path.join(home, ".config/b-stack/config.toml");
  const parsed = yield* resolvedVerifyWorkers(home);
  if (parsed !== undefined) return parsed;
  return yield* new Refused({ why: `verify_workers in ${file} must be a whole number of at least 1` });
});

const init = Effect.fn("init")(function* (userdata: string, home: string, line: Line) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* settingsFile(userdata);
  if ((yield* fs.exists(file)) && !line.flags.has("force")) {
    return yield* new Refused({ why: `settings already exist at ${file}: pass --force to replace them` });
  }
  const patches = path.resolve(line.options.get("patches") ?? path.join(import.meta.dirname, "../../../patches"));
  const given = line.options.get("work");
  const work = given === undefined ? yield* cacheWork(home) : path.resolve(given);
  const verifyWorkers = yield* configuredVerifyWorkers(home);
  const settings = defaultSettings({ patches, work });
  yield* saveSettings(userdata, settings);
  yield* saveFeeds(userdata, { feeds: recordedFeeds(settings.repos) });
  yield* Console.log(`saved ${file}\npatches: ${patches}\nwork: ${work}`);
  const folder = path.join(work, "build-env");
  const env = path.join(folder, "env.sh");
  if (yield* fs.exists(env)) {
    if (line.flags.has("force")) {
      const existing = yield* fs.readFileString(env);
      yield* fs.writeFileString(env, refreshBuildEnv(existing, folder, yield* Config.String("PATH"), verifyWorkers));
      yield* Console.log(`build environment: updated ${env}`);
    } else {
      yield* Console.log(`build environment: ${env} (kept)`);
    }
  } else {
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(env, buildEnv(folder, yield* Config.String("PATH"), verifyWorkers));
    yield* Console.log(`build environment: wrote ${env}`);
  }
  yield* Console.log(yield* linkElectronCache(home, path.join(folder, "electron-cache")));
  yield* Console.log("T3 Code's build also needs `cargo` on that file's PATH: add it there if it isn't.");
});

const status = Effect.fn("status")(function* (
  userdata: string,
  settings: Settings,
  services: Layer.Layer<Services>,
) {
  yield* Console.log(`settings: ${yield* settingsFile(userdata)}`);
  const version = yield* installedVersion.pipe(
    Effect.match({ onFailure: (failure) => `unknown (${failure.message})`, onSuccess: (found) => found }),
    Effect.provide(services),
  );
  yield* Console.log(`installed: ${settings.target.name} ${version}`);
  const lines = stackLines(yield* library.pipe(Effect.provide(stackServices(userdata, settings))));
  yield* Console.log(["stack:", ...(lines.length === 0 ? ["(no patches)"] : lines)].join("\n  "));
  const last = yield* lastRun(userdata, settings.work);
  yield* Console.log(
    Option.isSome(last) ? `last run: ${outcome(last.value)} (version ${last.value.version})` : "last run: none",
  );
  const ran = Option.isSome(last) ? (last.value.companions ?? []) : [];
  if (ran.length > 0) yield* Console.log(ran.map(companionLine).join("\n"));
  const companions = companionLines(settings.companions ?? []);
  yield* Console.log(["companions:", ...(companions.length === 0 ? ["(none)"] : companions)].join("\n  "));
});

/** This repository: the CLI runs from apps/desktop/dist/ (or apps/desktop/src/). */
const repository = Effect.gen(function* () {
  return (yield* Path.Path).resolve(import.meta.dirname, "../../..");
});

/**
 * What an install records besides what it installed: the feeds, and how the app runs `update` with `userdata`. Run
 * from a clone the patcher keeps under the work folder, it records that clone; handed a run by a patcher from before
 * patch repositories were configurable, it records this patcher's own repository's clone (or, with that repository
 * off, the clone it runs from); so later updates never go through that older patcher again. Otherwise, the checkout
 * holding the patches folder.
 */
const recordSource = Effect.fn("recordSource")(function* (settings: Settings, userdata: string, fromOlder = false) {
  const repo = yield* repository;
  const searchPath = yield* Config.String("PATH");
  const path = yield* Path.Path;
  const inWork = repo.startsWith(`${path.resolve(settings.work)}${path.sep}`);
  const ownClone =
    inWork && !fromOlder
      ? yield* updateCommand(repo, userdata, searchPath)
      : fromOlder
        ? ((yield* ownCloneUpdate(settings, userdata, searchPath, repo)) ?? (yield* updateCommand(repo, userdata, searchPath)))
        : undefined;
  const update = ownClone ?? (yield* updateSource(settings, userdata, searchPath));
  const feeds = recordedFeeds(settings.repos);
  if (update === undefined || update.cwd === repo) return { feeds, update };
  const localBin = `${repo}/node_modules/.bin`;
  const keptPath = update.path
    .split(":")
    .filter((entry) => entry !== localBin)
    .join(":");
  return { feeds, update: { ...update, path: keptPath } };
});

/** Write patches/index.json (the feed) from the patches folder: this repository's, or --patches. */
const index = Effect.fn("index")(function* (line: Line) {
  const path = yield* Path.Path;
  const given = line.options.get("patches");
  const folder = given === undefined ? path.join(yield* repository, "patches") : path.resolve(given);
  const patches = yield* Library.use((found) => found.patches).pipe(Effect.provide(fileLibrary(folder)));
  const file = yield* saveFeed(folder, feedIndex(patches));
  yield* Console.log(`wrote ${file}: ${patches.map(({ manifest }) => `${manifest.id} ${manifest.version}`).join(", ") || "no patches"}`);
});

const updateRequest = (line: Line, handoff?: Handoff): Effect.Effect<UpdateRequest, Usage> => {
  const t3 = line.options.get("t3");
  const relaunch = line.options.get("relaunch");
  if (t3 !== undefined && !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(t3)) {
    return Effect.fail(new Usage({ what: `--t3 needs a version like 0.1.12, not ${t3}` }));
  }
  const pid = relaunch === undefined ? undefined : Number(relaunch);
  if (pid !== undefined && !(Number.isInteger(pid) && pid > 0)) {
    return Effect.fail(new Usage({ what: `--relaunch needs a process id, not ${relaunch ?? ""}` }));
  }
  return Effect.succeed({
    ...(t3 === undefined ? {} : { t3 }),
    ...(pid === undefined ? {} : { relaunch: pid }),
    ...(handoff === undefined ? {} : "prePulled" in handoff ? { prePulled: handoff.prePulled } : {}),
    ...(handoff !== undefined && "inheritedLock" in handoff && handoff.inheritedLock !== undefined
      ? { inheritedLock: handoff.inheritedLock }
      : {}),
  });
};

/** Change the stack with `change`, save it and print it. */
const restack = Effect.fn("restack")(function* (
  userdata: string,
  settings: Settings,
  raw: string,
  change: (stack: Stack, id: PatchId) => Stack | undefined,
) {
  const services = stackServices(userdata, settings);
  const id = yield* parsePatchId(raw);
  const view = yield* library.pipe(Effect.provide(services));
  if (!view.stack.entries.some((entry) => entry.id === id)) return yield* new Refused({ why: `no patch named ${id}` });
  const next = change(view.stack, id);
  const saved = next === undefined ? view : yield* changeStack(settings.work, next).pipe(Effect.provide(services));
  yield* Console.log(stackLines(saved).join("\n"));
});

export const command = Effect.fn("command")(function* (
  argv: ReadonlyArray<string>,
  makeServices: (userdata: string, settings: Settings) => Layer.Layer<Services> = servicesFor,
) {
  const line = parse(argv);
  const home = yield* Config.String("HOME");
  const userdata = userdataFolder(argv, defaultUserdata(home));
  const [name, first, second] = line.words;
  if (name === "init") {
    yield* init(userdata, home, line);
    return 0;
  }
  if (name === "index") {
    yield* index(line);
    return 0;
  }
  if (name === undefined) return yield* new Usage({ what: "no command" });
  const settings = yield* settingsIn(userdata);
  const services = makeServices(userdata, settings);
  const needId = (): Effect.Effect<string, Usage> =>
    first === undefined ? Effect.fail(new Usage({ what: `${name} needs a patch name` })) : Effect.succeed(first);
  switch (name) {
    case "status":
      yield* status(userdata, settings, services);
      return 0;
    case "apply": {
      if (line.flags.has("platform")) {
        return yield* new Usage({ what: "--platform needs desktop, ios or android" });
      }
      const rawPlatform = line.options.get("platform");
      const platform =
        rawPlatform === undefined
          ? undefined
          : yield* Schema.decodeUnknownEffect(BuildPlatform)(rawPlatform).pipe(
              Effect.mapError(() => new Usage({ what: `--platform must be desktop, ios or android, not ${rawPlatform}` })),
            );
      if (line.flags.has("device")) {
        return yield* new Usage({ what: "--device needs a device id" });
      }
      const device = line.options.get("device");
      if (device !== undefined && device.trim() === "") {
        return yield* new Usage({ what: "--device needs a non-empty device id" });
      }
      if (device !== undefined && (platform === undefined || platform === "desktop")) {
        return yield* new Usage({ what: "--device is only supported with --platform ios or --platform android" });
      }
      const report = yield* applyStack(
        userdata,
        settings,
        line.flags.has("install"),
        yield* recordSource(settings, userdata),
        {
          ...(platform === undefined ? {} : { platform }),
          ...(device === undefined ? {} : { device }),
        },
      ).pipe(Effect.provide(Layer.merge(services, printer)));
      yield* Console.log(outcome(report));
      return report.steps.some((step) => step.status === "failed") ? 1 : 0;
    }
    case "publish-android": {
      if (line.flags.has("repo")) return yield* new Usage({ what: "--repo needs owner/name" });
      if (line.flags.has("tag")) return yield* new Usage({ what: "--tag needs a release tag" });
      if (line.flags.has("version-code")) return yield* new Usage({ what: "--version-code needs a positive integer" });
      if (line.flags.has("notes")) return yield* new Usage({ what: "--notes needs text" });
      if (line.flags.has("apk")) return yield* new Usage({ what: "--apk needs a file path" });
      const repo = line.options.get("repo") ?? DEFAULT_ANDROID_RELEASE_REPO;
      if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
        return yield* new Usage({ what: `--repo must look like owner/name, not ${repo}` });
      }
      const tag = line.options.get("tag") ?? DEFAULT_ANDROID_RELEASE_TAG;
      const rawVersionCode = line.options.get("version-code");
      const nowMs = yield* Clock.currentTimeMillis;
      const requestedVersionCode =
        rawVersionCode === undefined ? defaultAndroidVersionCode(nowMs) : Number(rawVersionCode);
      if (
        rawVersionCode !== undefined &&
        (!/^\d+$/.test(rawVersionCode) || !Number.isSafeInteger(requestedVersionCode) || requestedVersionCode <= 0)
      ) {
        return yield* new Usage({ what: `--version-code needs a positive integer, not ${rawVersionCode}` });
      }
      const urls = androidReleaseUrls(repo, tag);
      const customApk = line.options.get("apk");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let t3Version: string;
      let apkPath: string;
      if (customApk === undefined) {
        const publishSettings = withAndroidReleaseEnv(settings, {
          versionCode: requestedVersionCode,
          manifestUrl: urls.manifestUrl,
        });
        if (publishSettings === undefined) {
          return yield* new Refused({ why: "no android mobile target configured in settings.json" });
        }
        const report = yield* applyStack(
          userdata,
          publishSettings,
          false,
          yield* recordSource(publishSettings, userdata),
          { platform: "android" },
        ).pipe(Effect.provide(Layer.merge(makeServices(userdata, publishSettings), printer)));
        yield* Console.log(outcome(report));
        if (report.steps.some((step) => step.status === "failed")) return 1;
        t3Version = report.version;
        apkPath = path.join(settings.work, "slots/stack", ANDROID_APK_RELATIVE_PATH);
      } else {
        apkPath = path.resolve(customApk);
        t3Version = yield* installedVersion.pipe(Effect.provide(services));
      }
      if (!(yield* fs.exists(apkPath))) {
        return yield* new Refused({ why: `Android APK not found at ${apkPath}` });
      }
      if (!line.flags.has("allow-unconfigured-connect")) {
        yield* verifyAndroidApkConnectConfig(apkPath);
      }
      const metadataPath = path.join(path.dirname(apkPath), "output-metadata.json");
      const metadata = (yield* fs.exists(metadataPath))
        ? parseAndroidOutputMetadata(yield* fs.readFileString(metadataPath))
        : undefined;
      const view = yield* library.pipe(Effect.provide(stackServices(userdata, settings)));
      const enabledPatches = view.stack.entries
        .filter((entry) => entry.enabled)
        .flatMap((entry) => {
          const found = view.patches.find((patch) => patch.id === entry.id);
          return found === undefined ? [] : [{ id: found.id, version: found.version }];
        });
      const sha256 = yield* sha256File(apkPath);
      const publishedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      const notes = line.options.get("notes");
      const manifest = buildAndroidReleaseManifest({
        versionCode: metadata?.versionCode ?? requestedVersionCode,
        ...(metadata === undefined ? {} : { mobileVersionName: metadata.versionName }),
        t3Version,
        patches: enabledPatches,
        apkUrl: urls.apkUrl,
        sha256,
        publishedAt,
        ...(notes === undefined ? {} : { notes }),
      });
      const staged = yield* stageAndroidReleaseAssets({
        work: settings.work,
        apkPath,
        manifest,
      });
      if (line.flags.has("dry-run")) {
        yield* Console.log(`staged: ${staged.stagingDir}`);
        yield* Console.log(yield* encodeAndroidReleaseManifest(manifest));
        return 0;
      }
      yield* publishAndroidReleaseToGitHub({
        repo,
        tag,
        stagedApkPath: staged.stagedApkPath,
        manifestPath: staged.manifestPath,
        notes: manifest.notes,
      });
      yield* Console.log(`published: ${urls.releaseUrl}`);
      yield* Console.log(`apk: ${urls.apkUrl}`);
      yield* Console.log(`manifest: ${urls.manifestUrl}`);
      yield* Console.log(`versionCode: ${manifest.versionCode}`);
      yield* Console.log(`sha256: ${manifest.sha256}`);
      return 0;
    }
    case "update": {
      const rawPrePulled = yield* Effect.sync(consumePrePulledEnv);
      const handoff =
        rawPrePulled !== undefined
          ? yield* decodeHandoff(rawPrePulled).pipe(
              Effect.mapError(() => new Usage({ what: `invalid ${PREPULLED_ENV}` })),
            )
          : undefined;
      const request = yield* updateRequest(line, handoff);
      const result = yield* runPublishedUpdate({
        userdata,
        settings,
        request,
        source: yield* recordSource(settings, userdata, request.inheritedLock !== undefined),
        runningRepository: yield* repository,
        searchPath: yield* Config.String("PATH"),
      }).pipe(Effect.provide(Layer.merge(services, printer)));
      if (result.kind === "handed-off") return result.code;
      yield* Console.log(outcome(result.report));
      return result.kind === "failed-before-cli" || result.report.steps.some((step) => step.status === "failed")
        ? 1
        : 0;
    }
    case "workspace":
      yield* Console.log(yield* workspaceFor(settings, yield* needId()).pipe(Effect.provide(services)));
      return 0;
    case "dev": {
      const result = yield* devFor({
        settings,
        raw: yield* needId(),
        patcherRoot: yield* repository,
      }).pipe(Effect.provide(services));
      return result.exitCode;
    }
    case "capture": {
      const request = yield* Schema.decodeEffect(CaptureRequest)({
        id: yield* needId(),
        title: line.options.get("title") ?? "",
        summary: line.options.get("summary") ?? "",
      }).pipe(Effect.mapError(() => new Usage({ what: "capture needs a valid patch name, --title and --summary" })));
      const manifest = yield* capturePatch(settings, request).pipe(Effect.provide(services));
      yield* Console.log(`captured ${manifest.id}`);
      return 0;
    }
    case "enable":
    case "disable": {
      const on = name === "enable";
      yield* restack(userdata, settings, yield* needId(), (stack, id) =>
        stack.entries.some((entry) => entry.id === id && entry.enabled !== on) ? toggled(stack, id) : undefined,
      );
      return 0;
    }
    case "move": {
      if (second !== "up" && second !== "down") return yield* new Usage({ what: "move needs up or down" });
      yield* restack(userdata, settings, yield* needId(), (stack, id) => moved(stack, id, second === "up" ? -1 : 1));
      return 0;
    }
    case "companions": {
      if (first === "list") {
        const lines = companionLines(settings.companions ?? []);
        yield* Console.log(lines.length === 0 ? "(no companions)" : lines.join("\n"));
        return 0;
      }
      if (first !== "run") return yield* new Usage({ what: "companions needs list or run" });
      if (line.flags.has("id")) return yield* new Usage({ what: "--id needs a companion name" });
      const results = yield* companionsByHand(userdata, settings, line.options.get("id")).pipe(
        Effect.provide(Layer.merge(services, companionPrinter)),
      );
      if (results.length === 0) {
        yield* Console.log("no companion is on: turn one on in settings.json, or name one with --id");
        return 0;
      }
      return results.every((result) => result.status === "passed") ? 0 : 1;
    }
    default:
      return yield* new Usage({ what: `unknown command ${name}` });
  }
});
