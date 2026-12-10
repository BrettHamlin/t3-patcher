import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { uiId } from "./ui.ts";

const Text = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));

/** A patch's name: lowercase letters, digits and '-', starting with a letter or digit. Only decoding makes one. */
export const PatchId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/)),
  Schema.brand("PatchId"),
);
export type PatchId = typeof PatchId.Type;

/** A full git commit hash. */
export const Commit = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{40}$/)), Schema.brand("Commit"));
export type Commit = typeof Commit.Type;

/** A shell command run in the app's source folder: a check, a build step or a journey. */
export const Command = Schema.Struct({ name: Text, run: Text });
export type Command = typeof Command.Type;

/** A journey: a command that drives the built app the way a user would, and what it proves. */
export const Journey = Schema.Struct({ name: Text, proves: Text, run: Text });
export type Journey = typeof Journey.Type;

/** A patch's version: a whole number from 1, raised by its author with each published change. */
export const PatchVersion = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));
export type PatchVersion = typeof PatchVersion.Type;

/**
 * patches/<id>/patch.json. `base` is the app version and upstream commit the diff was last made against. A manifest
 * without `version` is version 1.
 */
export const PatchManifest = Schema.Struct({
  id: PatchId,
  title: Text,
  themePreset: Schema.optionalKey(PatchId),
  summary: Text,
  version: PatchVersion.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  base: Schema.Struct({ version: Text, commit: Commit }),
  checks: Schema.Array(Command),
  journeys: Schema.Array(Journey).pipe(Schema.check(Schema.isMinLength(1))),
});
export type PatchManifest = typeof PatchManifest.Type;

/** A patch: its manifest and its diff (patches/<id>/changes.patch), applied over the app's source. */
export interface Patch {
  readonly manifest: PatchManifest;
  readonly diff: string;
  readonly themeText?: string;
}

/** The order patches apply in, and which are on. Kept in the user data folder. */
export const StackEntry = Schema.Struct({ id: PatchId, enabled: Schema.Boolean });
export type StackEntry = typeof StackEntry.Type;
export const Stack = Schema.Struct({ entries: Schema.Array(StackEntry) });
export type Stack = typeof Stack.Type;

export const MobilePlatform = Schema.Literals(["ios", "android"]);
export type MobilePlatform = typeof MobilePlatform.Type;

export const BuildPlatform = Schema.Literals(["desktop", "ios", "android"]);
export type BuildPlatform = typeof BuildPlatform.Type;

/** Mobile build, check and install commands for one platform (iOS or Android), run in the patched source folder. */
export const MobileTarget = Schema.Struct({
  checks: Schema.Array(Command).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  build: Schema.Array(Command),
  install: Schema.Array(Command),
  env: Schema.Record(Schema.String, Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});
export type MobileTarget = typeof MobileTarget.Type;

/** The app being patched: where its source is, how an installed version names its tag, how to check and build it. */
export const Target = Schema.Struct({
  name: Text,
  /** A git URL or folder with the app's history and release tags. */
  repository: Text,
  /** The tag for an installed version; `{version}` is replaced, e.g. "v{version}". */
  tag: Text,
  /** The installed app (a macOS .app folder). */
  installed: Text,
  /** The built app, relative to the source folder. */
  built: Text,
  /**
   * Prepare the source after every patch is applied (install packages, compile into it): everything that writes the
   * source tree. When there's setup, the checks run alongside the build and journeys, which mustn't change what the
   * checks read; without it (older settings), everything runs in turn. `{version}` is replaced in each.
   */
  setup: Schema.Array(Command).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** Run after every patch is applied and the setup, before installing. `{version}` is replaced in each. */
  checks: Schema.Array(Command),
  /** Build steps, in order. `{version}` is replaced in each. */
  build: Schema.Array(Command),
  /** Optional command run in a patch workspace right before capturing its diff (e.g. to format changed files). */
  format: Schema.optionalKey(Command),
  /** Optional mobile build and install targets (iOS and Android). */
  mobile: Schema.optionalKey(
    Schema.Struct({
      ios: Schema.optionalKey(MobileTarget),
      android: Schema.optionalKey(MobileTarget),
    }),
  ),
  /** Added to every command's environment. */
  env: Schema.Record(Schema.String, Schema.String),
});
export type Target = typeof Target.Type;

/** The patch repository settings start with: this repository, on its main branch. */
export const DEFAULT_REPO_URL = "https://github.com/BrettHamlin/t3-patcher.git";
export const FEED_URL = "https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/patches/index.json";
/** The branch a patch repository is pulled from when none is given. */
export const FEED_BRANCH = "main";

/** A git repository that publishes patches in its `patches/` folder; `update` pulls the ones that are on. */
export const PatchRepo = Schema.Struct({
  url: Text,
  branch: Text.pipe(Schema.withDecodingDefaultKey(Effect.succeed(FEED_BRANCH))),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** Its feed's URL, for a host whose feed can't be worked out from the repository's URL. */
  feed: Schema.optionalKey(Text),
});
export type PatchRepo = typeof PatchRepo.Type;

export const DEFAULT_PATCH_REPO = { url: DEFAULT_REPO_URL, branch: FEED_BRANCH, enabled: true } as const satisfies PatchRepo;

/** A companion's name: lowercase letters, digits and '-', starting with a letter or digit. Only decoding makes one. */
export const CompanionId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/)),
  Schema.brand("CompanionId"),
);
export type CompanionId = typeof CompanionId.Type;

/** How long a companion may run when settings don't say: an hour, since an upgrade can backfill for many minutes. */
export const COMPANION_TIMEOUT_SECONDS = 3600;
/** The longest timeout settings may give: a week, well inside what a timer can wait. */
export const COMPANION_TIMEOUT_MAX_SECONDS = 7 * 24 * 3600;

/**
 * Another tool's upgrade command, run after an install passes, so a machine that only gets updates through the
 * patcher keeps that tool current too. `command` is run without a shell, in `cwd`: exit 0 is ok, anything else failed;
 * its last stdout line may be a one-line JSON summary; its logs go to stderr.
 */
export const Companion = Schema.Struct({
  id: CompanionId,
  /** The folder the command runs in: an absolute path. */
  cwd: Text.pipe(Schema.check(Schema.isPattern(/^\//))),
  /** The program and its arguments; a relative program path is taken from `cwd`. */
  command: Schema.Array(Text).pipe(Schema.check(Schema.isMinLength(1))),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /** Stopped after this many seconds, and recorded as timed out. */
  timeoutSeconds: Schema.Int.pipe(
    Schema.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(COMPANION_TIMEOUT_MAX_SECONDS)),
    Schema.withDecodingDefaultKey(Effect.succeed(COMPANION_TIMEOUT_SECONDS)),
  ),
});
export type Companion = typeof Companion.Type;

/** Each companion once: two with the same name would make `companions run --id` ambiguous. */
export const Companions = Schema.Array(Companion).pipe(
  Schema.check(
    Schema.makeFilter<ReadonlyArray<Companion>>((companions) => new Set(companions.map((each) => each.id)).size === companions.length, {
      expected: "companions with different ids",
    }),
  ),
);

/** <user data>/patcher/settings.json. */
export const Settings = Schema.Struct({
  /** The folder of patches (patches/<id>/). */
  patches: Text,
  /** Where source checkouts, builds, logs, evidence and backups go. */
  work: Text,
  /** Shell text run in the source folder when a patch conflicts; $T3_PATCHER_PROMPT names a file explaining the task. */
  resolver: Text,
  /** The repositories `update` pulls patches from, in order: where two have a patch of the same name, the first's wins. */
  repos: Schema.Array(PatchRepo).pipe(Schema.withDecodingDefaultKey(Effect.succeed([DEFAULT_PATCH_REPO]))),
  /** Other tools' upgrade commands, run in order after an install passes. */
  companions: Schema.optionalKey(Companions),
  target: Target,
});
export type Settings = typeof Settings.Type;

export const StepKind = Schema.Literals([
  "pull",
  "source",
  "patch",
  "setup",
  "check",
  "build",
  "journey",
  "save",
  "install",
]);
export type StepKind = typeof StepKind.Type;
export const StepStatus = Schema.Literals(["pending", "running", "passed", "failed", "skipped"]);
export type StepStatus = typeof StepStatus.Type;

export const Step = Schema.Struct({ kind: StepKind, name: Text, status: StepStatus, note: Schema.String });
export type Step = typeof Step.Type;

/**
 * Something an update changes: the app ("T3 Code") or a patch (its id), from one version to another; `from` is ""
 * for a patch the update adds, and `to` is "removed" for an installed patch it leaves out.
 */
export const UpdateItem = Schema.Struct({ name: Text, from: Schema.String, to: Text });
export type UpdateItem = typeof UpdateItem.Type;

/** Where a companion's run is: waiting its turn, running, or how it ended. */
export const CompanionStatus = Schema.Literals(["pending", "running", "passed", "failed", "timed-out"]);
export type CompanionStatus = typeof CompanionStatus.Type;

/**
 * A companion's run after an install. `exitCode` is null until it exits, and when it was stopped at its timeout or
 * couldn't be started (`stderrTail` then says why). `summary` is its last non-empty stdout line (`lastLine`) when that
 * is JSON.
 */
export const CompanionResult = Schema.Struct({
  id: CompanionId,
  status: CompanionStatus,
  exitCode: Schema.NullOr(Schema.Int),
  durationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  lastLine: Schema.String,
  summary: Schema.optionalKey(Schema.Json),
  stderrTail: Schema.String,
  /** Its output, under the work folder's logs; empty until it starts. */
  log: Schema.String,
});
export type CompanionResult = typeof CompanionResult.Type;

/**
 * One run of the stack over the installed version, step by step. An update's run says what it updates. After an
 * install passes, each companion's run is added to it as it goes; companions never change the steps.
 */
export const RunReport = Schema.Struct({
  version: Schema.String,
  install: Schema.Boolean,
  platform: Schema.optionalKey(BuildPlatform),
  updating: Schema.optionalKey(Schema.Array(UpdateItem)),
  steps: Schema.Array(Step),
  companions: Schema.optionalKey(Schema.Array(CompanionResult)),
});
export type RunReport = typeof RunReport.Type;

/** <user data>/feeds.json: the feeds of the patch repositories that are on, which the patched app checks for updates. */
export const PatchFeeds = Schema.Struct({ feeds: Schema.Array(Schema.String) });
export type PatchFeeds = typeof PatchFeeds.Type;

/** A patch as the feed lists it. */
export const FeedEntry = Schema.Struct({ id: PatchId, title: Text, summary: Text, version: PatchVersion });
export type FeedEntry = typeof FeedEntry.Type;

/** patches/index.json: every patch in the folder, sorted by id. Written by `t3-patcher index`. */
export const Feed = Schema.Struct({ patches: Schema.Array(FeedEntry) });
export type Feed = typeof Feed.Type;

/**
 * <user data>/installed.json: what the last install put in place, where updates are published, and how the app runs
 * the patcher's `update`: an absolute command, its folder, and the PATH the patcher ran with, since the app runs it
 * without a shell and with its own PATH.
 */
export const InstalledPatch = Schema.Struct({
  id: PatchId,
  title: Schema.optionalKey(Text),
  summary: Schema.optionalKey(Text),
  version: PatchVersion,
});
export type InstalledPatch = typeof InstalledPatch.Type;

export const InstalledRecord = Schema.Struct({
  t3Version: Text,
  patches: Schema.Array(InstalledPatch),
  installedAt: Text,
  /** The first of `feeds`, or empty: patched apps from before `feeds` check only this one. */
  feed: Schema.String,
  /** The feed of each patch repository that's on and publishes one, in order: the patched app checks them all. */
  feeds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Missing when the install wasn't run from a checkout with scripts/patcher.py: update from the command line. */
  update: Schema.optionalKey(
    Schema.Struct({
      command: Schema.Array(Text).pipe(Schema.check(Schema.isMinLength(1))),
      cwd: Text,
      path: Text,
    }),
  ),
});
export type InstalledRecord = typeof InstalledRecord.Type;

/** What the user can see about the patches: each one, in stack order. */
export const LibraryView = Schema.Struct({ stack: Stack, patches: Schema.Array(PatchManifest) });
export type LibraryView = typeof LibraryView.Type;

/** A request to save the changes in a patch's workspace as the patch. */
export const CaptureRequest = Schema.Struct({ id: PatchId, title: Text, summary: Text });
export type CaptureRequest = typeof CaptureRequest.Type;

/** A step that couldn't finish, and why. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", { reason: Schema.String }) {
  override get message(): string {
    return this.reason;
  }
}

/** Patches, the stack, settings or a report couldn't be read or saved. */
export class StorageFailed extends Schema.TaggedError<StorageFailed>()("StorageFailed", { what: Schema.String }) {
  override get message(): string {
    return `couldn't read or save ${this.what}`;
  }
}

export class InvalidPatchId extends Schema.TaggedError<InvalidPatchId>()("InvalidPatchId", {}) {
  override get message(): string {
    return "patch names are lowercase letters, digits and '-', up to 48";
  }
}

export class InvalidRepoUrl extends Schema.TaggedError<InvalidRepoUrl>()("InvalidRepoUrl", {}) {
  override get message(): string {
    return "repository URL must be an https, ssh or file URL, or a local path, with no spaces";
  }
}

export class InvalidBranch extends Schema.TaggedError<InvalidBranch>()("InvalidBranch", {}) {
  override get message(): string {
    return "branch name must be non-empty, contain no spaces or '..', and not start with '-'";
  }
}

export class DuplicateRepo extends Schema.TaggedError<DuplicateRepo>()("DuplicateRepo", { url: Schema.String }) {
  override get message(): string {
    return `repository already configured: ${this.url}`;
  }
}

export class UnknownCompanion extends Schema.TaggedError<UnknownCompanion>()("UnknownCompanion", { id: Schema.String }) {
  override get message(): string {
    return `no companion named ${this.id} in settings`;
  }
}

export class RepoNotFound extends Schema.TaggedError<RepoNotFound>()("RepoNotFound", { url: Schema.String }) {
  override get message(): string {
    return `no repository named ${this.url}`;
  }
}

/** The answer to a bridge request: the value, or what went wrong in words. */
export const Answer = <A extends Schema.Top>(value: A) =>
  Schema.Union([
    Schema.Struct({ ok: Schema.Literal(true), value }),
    Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
  ]);

export * from "./ipc.ts";
export type { UiId } from "./ui.ts";

/** The stack: the patches in order, and changing the order and which are on. */
export const StackUi = {
  list: uiId("stack-list"),
  patch: uiId("stack-patch"),
  toggle: uiId("stack-toggle"),
  up: uiId("stack-up"),
  down: uiId("stack-down"),
  message: uiId("stack-message"),
} as const;

/** Applying the stack over the installed app. */
export const RunUi = {
  install: uiId("run-install"),
  apply: uiId("run-apply"),
  steps: uiId("run-steps"),
  outcome: uiId("run-outcome"),
  /** The companions run after the install, each one line. */
  companions: uiId("run-companions"),
} as const;

/** Making or changing a patch: its workspace, then capturing the changes. */
export const AuthorUi = {
  id: uiId("author-id"),
  title: uiId("author-title"),
  summary: uiId("author-summary"),
  open: uiId("author-open"),
  capture: uiId("author-capture"),
  message: uiId("author-message"),
} as const;

/** Patch repositories in settings: adding, turning on or off, and removing repositories. */
export const ReposUi = {
  list: uiId("repos-list"),
  url: uiId("repos-url"),
  branch: uiId("repos-branch"),
  feed: uiId("repos-feed"),
  add: uiId("repos-add"),
  toggle: uiId("repos-toggle"),
  remove: uiId("repos-remove"),
  message: uiId("repos-message"),
} as const;
