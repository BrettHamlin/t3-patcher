// Test setup: a whole fake world in a journey's data folder, which is also the app's user data folder. Only a
// devDependency (arch gate), so the shipped app can't use it.
//
// <data>/upstream       a git repository with tags v1.0.0 and v1.1.0: Contents/Info.plist and Contents/Resources/app.txt
// <data>/Installed.app  the "installed" app: that tree at the chosen version
// <data>/patches/<id>/  patches made with git against v1.0.0
// <data>/work/          the work folder (source checkouts, logs, backups)
// <data>/settings.json  written with the files package, as `python3 scripts/patcher.py init` would
//
// A published world (`publishedWorld`) also has, as `update` expects:
// <data>/published.git  the published repository (a bare stand-in for GitHub), branch main, with patches/ in it
// <data>/repo/          a clone of it, on main; settings' patches folder is <data>/repo/patches, and their one patch
//                        repository is <data>/published.git
import {
  type Companion,
  CompanionId,
  Commit,
  DEFAULT_PATCH_REPO,
  type Patch,
  PatchManifest,
  type Settings,
  StorageFailed,
} from "@app/contracts";
import { loadSettings, saveSettings } from "@app/files";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** The fixture app's versions: each is a tag in the upstream repository. */
export type FixtureVersion = "1.0.0" | "1.1.0";

/**
 * The fixture patches, all made against v1.0.0:
 * - `notes-one` adds Contents/Resources/notes.txt ("one")
 * - `notes-two` adds "two" to that file, so it applies only after notes-one
 * - `red-color` changes app.txt's `color: blue` to `color: red`; v1.1.0 changed that line too, so it conflicts there
 */
export type FixturePatch = "notes-one" | "notes-two" | "red-color";

/** How conflicts are resolved: `fixing` writes the intended app.txt; `stubborn` does nothing. */
export type FixtureResolver = "fixing" | "stubborn";

/**
 * Companions in settings, in the order given, each run as `./upgrade.sh --json "two words"` in
 * <data>/companions/<name>/ (no shell, so "two words" stays one argument), which records each run's arguments there:
 * - `upgrades` logs to stderr and ends stdout with a JSON summary, exit 0
 * - `breaks` logs a failed migration to stderr, exit 2
 * - `off` is like `upgrades`, but turned off
 */
export type FixtureCompanion = "upgrades" | "breaks" | "off";

export interface World {
  readonly installed: FixtureVersion;
  readonly patches: ReadonlyArray<FixturePatch>;
  readonly resolver: FixtureResolver;
  readonly companions?: ReadonlyArray<FixtureCompanion>;
}

const APP_TXT = {
  "1.0.0": "title: Hello\ncolor: blue\n",
  "1.1.0": "title: Hello\ncolor: green\nsize: large\n",
} as const satisfies Readonly<Record<FixtureVersion, string>>;
/** app.txt once `red-color` is resolved over v1.1.0: the patch's color, and v1.1.0's new line. */
const RESOLVED = "title: Hello\ncolor: red\nsize: large\n";

const plist = (version: string): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>CFBundleName</key>",
    "  <string>Fixture</string>",
    "  <key>CFBundleShortVersionString</key>",
    `  <string>${version}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");

interface FixturePatchSpec {
  readonly title: string;
  readonly summary: string;
  /** Patches applied (and committed) before this one is made. */
  readonly after: ReadonlyArray<FixturePatch>;
  /** Files written, relative to the source folder, with their whole new content. */
  readonly writes: Readonly<Record<string, string>>;
  readonly check: string;
  readonly journey: string;
}

const PATCHES = {
  "notes-one": {
    title: "Add notes",
    summary: "Adds a notes file.",
    after: [],
    writes: { "Contents/Resources/notes.txt": "one\n" },
    check: "test -f Contents/Resources/notes.txt",
    journey: "grep -qx one out/App.app/Contents/Resources/notes.txt",
  },
  "notes-two": {
    title: "Second note",
    summary: "Adds a second line to the notes.",
    after: ["notes-one"],
    writes: { "Contents/Resources/notes.txt": "one\ntwo\n" },
    check: "grep -qx two Contents/Resources/notes.txt",
    journey: "grep -qx two out/App.app/Contents/Resources/notes.txt",
  },
  "red-color": {
    title: "Red color",
    summary: "Makes the app red.",
    after: [],
    writes: { "Contents/Resources/app.txt": "title: Hello\ncolor: red\n" },
    check: "grep -qx 'color: red' Contents/Resources/app.txt",
    journey: "grep -qx 'color: red' out/App.app/Contents/Resources/app.txt",
  },
} as const satisfies Readonly<Record<FixturePatch, FixturePatchSpec>>;

class GitFailed extends Schema.TaggedError<GitFailed>()("GitFailed", { command: Schema.String, output: Schema.String }) {
  override get message(): string {
    return `git ${this.command} failed: ${this.output}`;
  }
}

const IDENTITY = [
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.com",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "gc.auto=0",
  "-c",
  "core.fsync=none",
] as const;

/** Run git in `cwd`; its output, or GitFailed. */
const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(ChildProcess.make("git", [...IDENTITY, ...args], { cwd }));
      const [output, errors, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (code !== 0) return yield* new GitFailed({ command: args.join(" "), output: errors });
      return output;
    }),
  );

const writeAll = Effect.fn("writeAll")(function* (folder: string, files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [name, text] of Object.entries(files)) {
    yield* fs.makeDirectory(path.dirname(path.join(folder, name)), { recursive: true });
    yield* fs.writeFileString(path.join(folder, name), text);
  }
});

/** The tree of the fixture app at `version`. */
const tree = (version: FixtureVersion): Readonly<Record<string, string>> => ({
  "Contents/Info.plist": plist(version),
  "Contents/Resources/app.txt": APP_TXT[version],
});

const makePatchInPlace = Effect.fn("makePatchInPlace")(function* (
  repo: string,
  commit100: string,
  id: FixturePatch,
) {
  const spec = PATCHES[id];
  for (const before of spec.after) {
    yield* writeAll(repo, PATCHES[before].writes);
    yield* git(repo, ["add", "--all"]);
    yield* git(repo, ["commit", "--quiet", "-m", before]);
  }
  yield* writeAll(repo, spec.writes);
  yield* git(repo, ["add", "--all"]);
  const diff = yield* git(repo, ["diff", "--cached", "--binary", "--full-index"]);
  yield* git(repo, ["reset", "--quiet", "--hard", commit100]);
  yield* git(repo, ["clean", "-ffdq"]);
  const manifest: PatchManifest = {
    id: yield* Schema.decodeEffect(PatchManifest.fields.id)(id),
    title: spec.title,
    summary: spec.summary,
    version: 1,
    base: { version: "1.0.0", commit: yield* Schema.decodeEffect(Commit)(commit100) },
    checks: [{ name: "check", run: spec.check }],
    journeys: [{ name: "built", proves: `the built app has ${id}`, run: spec.journey }],
  };
  const patch: Patch = { manifest, diff };
  return patch;
});

const makePatch = Effect.fn("makePatch")(function* (upstream: string, scratch: string, id: FixturePatch) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(scratch, { recursive: true, force: true });
  yield* git(upstream, ["clone", "--quiet", "--shared", upstream, scratch]);
  yield* git(scratch, ["checkout", "--quiet", "v1.0.0"]);
  const commit = (yield* git(scratch, ["rev-parse", "HEAD"])).trim();
  return yield* makePatchInPlace(scratch, commit, id);
});

const writePatch = Effect.fn("writePatch")(function* (folder: string, patch: Patch) {
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(PatchManifest))(patch.manifest);
  yield* writeAll(folder, {
    [`${patch.manifest.id}/patch.json`]: `${encoded}\n`,
    [`${patch.manifest.id}/changes.patch`]: patch.diff,
  });
});

const RESOLVERS = {
  fixing: `#!/bin/sh\nprintf '${RESOLVED.replaceAll("\n", "\\n")}' > Contents/Resources/app.txt\n`,
  stubborn: "#!/bin/sh\nexit 0\n",
} as const satisfies Readonly<Record<FixtureResolver, string>>;

const UPGRADES = [
  "#!/bin/sh",
  'printf "%s|" "$@" >> runs.txt',
  "echo >> runs.txt",
  "echo 'upgrading' >&2",
  "echo 'checking schema'",
  `echo '{"status":"upgraded","version":"2"}'`,
  "",
].join("\n");

const COMPANIONS = {
  upgrades: UPGRADES,
  breaks: ["#!/bin/sh", 'printf "%s|" "$@" >> runs.txt', "echo >> runs.txt", "echo 'migration 3 failed' >&2", "exit 2", ""].join("\n"),
  off: UPGRADES,
} as const satisfies Readonly<Record<FixtureCompanion, string>>;

/** Each companion's folder and script in <data>/companions/, and its entry in settings. */
const makeCompanions = Effect.fn("makeCompanions")(function* (data: string, names: ReadonlyArray<FixtureCompanion>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const made: Array<Companion> = [];
  for (const name of names) {
    const cwd = path.join(data, "companions", name);
    yield* writeAll(cwd, { "upgrade.sh": COMPANIONS[name] });
    yield* fs.chmod(path.join(cwd, "upgrade.sh"), 0o755);
    made.push({
      id: yield* Schema.decodeEffect(CompanionId)(name),
      cwd,
      command: ["./upgrade.sh", "--json", "two words"],
      enabled: name !== "off",
      timeoutSeconds: 60,
    });
  }
  return made;
});

const makeUpstreamWithPatches = Effect.fn("makeUpstreamWithPatches")(function* (
  folder: string,
  patchesFolder: string,
  patchIds: ReadonlyArray<FixturePatch>,
  extraBaseFiles?: Readonly<Record<string, string>>,
) {
  yield* (yield* FileSystem.FileSystem).makeDirectory(folder, { recursive: true });
  yield* git(folder, ["init", "--quiet", "--initial-branch=main"]);
  yield* writeAll(folder, { ".gitignore": "out/\n", ...extraBaseFiles, ...tree("1.0.0") });
  yield* git(folder, ["add", "--all"]);
  yield* git(folder, ["commit", "--quiet", "-m", "Release 1.0.0"]);
  yield* git(folder, ["tag", "v1.0.0"]);
  if (patchIds.length > 0) {
    const commit100 = (yield* git(folder, ["rev-parse", "HEAD"])).trim();
    for (const id of patchIds) {
      yield* writePatch(patchesFolder, yield* makePatchInPlace(folder, commit100, id));
    }
  }
  yield* writeAll(folder, tree("1.1.0"));
  yield* git(folder, ["add", "--all"]);
  yield* git(folder, ["commit", "--quiet", "-m", "Release 1.1.0"]);
  yield* git(folder, ["tag", "v1.1.0"]);
});

const build = Effect.fn("build")(function* (data: string, world: World) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const upstream = path.join(data, "upstream");
  const patches = path.join(data, "patches");
  yield* makeUpstreamWithPatches(upstream, patches, world.patches);
  yield* writeAll(path.join(data, "Installed.app"), tree(world.installed));
  const resolver = path.join(data, "resolve.sh");
  yield* fs.writeFileString(resolver, RESOLVERS[world.resolver]);
  yield* fs.chmod(resolver, 0o755);
  const companions = world.companions === undefined ? undefined : yield* makeCompanions(data, world.companions);
  const settings: Settings = {
    patches,
    work: path.join(data, "work"),
    resolver: `'${resolver}'`,
    repos: [DEFAULT_PATCH_REPO],
    ...(companions === undefined ? {} : { companions }),
    target: {
      name: "Fixture",
      repository: upstream,
      tag: "v{version}",
      installed: path.join(data, "Installed.app"),
      built: "out/App.app",
      setup: [],
      checks: [{ name: "plist", run: "test -f Contents/Info.plist" }],
      build: [{ name: "copy", run: "rm -rf out && mkdir -p out/App.app && cp -R Contents out/App.app/" }],
      env: {},
    },
  };
  yield* saveSettings(data, settings);
});

const node = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

/** Build the fake world in `data` (the journey's data folder) before the app starts. */
export const patcherWorld = (data: string, world: World): Promise<void> => node(build(data, world));

/** A file inside the installed app, e.g. "Contents/Resources/notes.txt"; "(missing)" if it isn't there. */
export const installedFile = (data: string, file: string): Promise<string> =>
  node(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const at = (yield* Path.Path).join(data, "Installed.app", file);
      return (yield* fs.exists(at)) ? yield* fs.readFileString(at) : "(missing)";
    }),
  );

/**
 * The arguments of each run of companion `name`, one run a line, each argument followed by "|" (so
 * "--json|two words|" is one run); "(never run)" if it hasn't run.
 */
export const companionRuns = (data: string, name: FixtureCompanion): Promise<string> =>
  node(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const at = (yield* Path.Path).join(data, "companions", name, "runs.txt");
      return (yield* fs.exists(at)) ? yield* fs.readFileString(at) : "(never run)";
    }),
  );

/** The base version saved in patch `id`'s patch.json. */
export const savedBase = (data: string, id: FixturePatch): Promise<string> =>
  node(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const text = yield* fs.readFileString((yield* Path.Path).join(data, "patches", id, "patch.json"));
      const manifest = yield* Schema.decodeEffect(Schema.fromJsonString(PatchManifest))(text).pipe(
        Effect.mapError(() => new StorageFailed({ what: `patch ${id}` })),
      );
      return manifest.base.version;
    }),
  );

/** Write `text` to `file` inside a patch workspace folder (as the app showed it), the way an author would edit it. */
export const editInWorkspace = (folder: string, file: string, text: string): Promise<void> =>
  node(writeAll(folder, { [file]: text }));

/** A file in a patch workspace folder (as the app showed it); "(missing)" if it isn't there. */
export const workspaceFile = (folder: string, file: string): Promise<string> =>
  node(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const at = (yield* Path.Path).join(folder, file);
      return (yield* fs.exists(at)) ? yield* fs.readFileString(at) : "(missing)";
    }),
  );

const buildPublished = Effect.fn("buildPublished")(function* (data: string, world: World) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* build(data, world);
  const repo = path.join(data, "repo");
  const published = path.join(data, "published.git");
  yield* fs.makeDirectory(repo, { recursive: true });
  yield* git(repo, ["init", "--quiet", "--initial-branch=main"]);
  yield* fs.rename(path.join(data, "patches"), path.join(repo, "patches"));
  yield* writeAll(repo, { "README": "patches\n" });
  yield* git(repo, ["add", "--all"]);
  yield* git(repo, ["commit", "--quiet", "-m", "Patches"]);
  yield* git(data, ["clone", "--quiet", "--bare", repo, published]);
  yield* git(repo, ["remote", "add", "origin", published]);
  yield* git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  yield* git(repo, ["branch", "--quiet", "--set-upstream-to=origin/main", "main"]);
  const settings = yield* loadSettings(data);
  yield* saveSettings(data, {
    ...settings,
    patches: path.join(repo, "patches"),
    repos: [{ url: published, branch: "main", enabled: true }],
  });
});

/** A change published to <data>/published.git: a patch's version raised, a fixture patch added, or one removed. */
export type Publication =
  | { readonly kind: "bump"; readonly id: FixturePatch; readonly version: number }
  | { readonly kind: "add"; readonly id: FixturePatch }
  | { readonly kind: "remove"; readonly id: FixturePatch };

const publishAll = Effect.fn("publishAll")(function* (data: string, changes: ReadonlyArray<Publication>) {
  if (changes.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const clone = path.join(data, "publishing");
  yield* fs.remove(clone, { recursive: true, force: true });
  yield* git(data, ["clone", "--quiet", "--shared", path.join(data, "published.git"), clone]);
  const patches = path.join(clone, "patches");
  for (const change of changes) {
    if (change.kind === "remove") {
      yield* fs.remove(path.join(patches, change.id), { recursive: true });
    } else if (change.kind === "add") {
      yield* writePatch(patches, yield* makePatch(path.join(data, "upstream"), path.join(data, "scratch"), change.id));
      yield* fs.remove(path.join(data, "scratch"), { recursive: true, force: true });
    } else {
      const file = path.join(patches, change.id, "patch.json");
      const json = Schema.fromJsonString(PatchManifest);
      const manifest = yield* Schema.decodeEffect(json)(yield* fs.readFileString(file));
      yield* fs.writeFileString(file, `${yield* Schema.encodeEffect(json)({ ...manifest, version: change.version })}\n`);
    }
    yield* git(clone, ["add", "--all"]);
    yield* git(clone, ["commit", "--quiet", "-m", `${change.kind} ${change.id}`]);
  }
  yield* git(clone, ["push", "--quiet", "origin", "HEAD:main"]);
  yield* fs.remove(clone, { recursive: true, force: true });
});

/** Build the fake world in `data` with its patches folder in a clone of a published repository. */
export const publishedWorld = (data: string, world: World): Promise<void> => node(buildPublished(data, world));

/** Publish `changes` to the world's published repository, one commit each. */
export const publish = (data: string, changes: ReadonlyArray<Publication>): Promise<void> =>
  node(publishAll(data, changes));

/** Commit a new file in the git repository at `folder`, so it has a commit its origin doesn't. */
export const commitUnpublished = (folder: string): Promise<void> =>
  node(
    Effect.gen(function* () {
      yield* writeAll(folder, { "local.txt": "local\n" });
      yield* git(folder, ["add", "--all"]);
      yield* git(folder, ["commit", "--quiet", "-m", "Local"]);
    }),
  );

/** Run git in `folder` with `args`; its output. */
export const gitIn = (folder: string, ...args: ReadonlyArray<string>): Promise<string> => node(git(folder, args));

/** The commit HEAD names in the git repository at `folder`. */
export const headOf = (folder: string): Promise<string> =>
  node(git(folder, ["rev-parse", "HEAD"]).pipe(Effect.map((sha) => sha.trim())));

const DEV_RECORDER_SOURCE = [
  'import * as NodeFs from "node:fs";',
  'import * as NodePath from "node:path";',
  'const recordFile = process.env.DEV_RECORD_FILE ?? "";',
  'const readText = (rel) => { const p = NodePath.join(process.cwd(), rel); return NodeFs.existsSync(p) ? NodeFs.readFileSync(p, "utf8") : "(missing)"; };',
  'if (recordFile !== "") {',
  '  NodeFs.writeFileSync(recordFile, JSON.stringify({',
  '    cwd: NodeFs.realpathSync(process.cwd()),',
  '    args: process.argv.slice(2),',
  '    t3CodeHome: process.env.T3CODE_HOME ?? "",',
  '    notesContent: readText("Contents/Resources/notes.txt"),',
  '    appContent: readText("Contents/Resources/app.txt"),',
  '  }));',
  '}',
  'process.exit(Number.parseInt(process.env.DEV_EXIT_CODE ?? "0", 10));',
].join("\n");

const DevRecordedSchema = Schema.Struct({
  cwd: Schema.String,
  args: Schema.Array(Schema.String),
  t3CodeHome: Schema.String,
  notesContent: Schema.String,
  appContent: Schema.String,
});
export type DevRecorded = typeof DevRecordedSchema.Type;
const decodeDevRecorded = Schema.decodeUnknownEffect(Schema.fromJsonString(DevRecordedSchema));

const buildDevWorld = Effect.fn("buildDevWorld")(function* (data: string, world: World) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const upstream = path.join(data, "upstream");
  const patches = path.join(data, "patches");
  yield* makeUpstreamWithPatches(upstream, patches, world.patches, {
    "package.json": '{\n  "name": "fixture-app",\n  "private": true,\n  "type": "module",\n  "scripts": {\n    "dev:desktop": "node scripts/dev-runner.ts dev:desktop"\n  }\n}\n',
    "scripts/dev-runner.ts": `${DEV_RECORDER_SOURCE}\n`,
  });
  yield* writeAll(path.join(data, "Installed.app"), tree(world.installed));
  const resolver = path.join(data, "resolve.sh");
  yield* fs.writeFileString(resolver, RESOLVERS[world.resolver]);
  yield* fs.chmod(resolver, 0o755);
  const realHome = path.join(data, "real-home");
  const recordFile = path.join(data, "dev-record.json");
  yield* writeAll(realHome, { ".t3/sentinel.txt": "real-t3-untouched\n" });
  const work = path.join(data, "work");
  const settings: Settings = {
    patches,
    work,
    resolver: `'${resolver}'`,
    repos: [DEFAULT_PATCH_REPO],
    target: {
      name: "Fixture",
      repository: upstream,
      tag: "v{version}",
      installed: path.join(data, "Installed.app"),
      built: "out/App.app",
      setup: [],
      checks: [{ name: "plist", run: "test -f Contents/Info.plist" }],
      build: [{ name: "copy", run: "rm -rf out && mkdir -p out/App.app && cp -R Contents out/App.app/" }],
      env: { DEV_RECORD_FILE: recordFile },
    },
  };
  yield* saveSettings(data, settings);
  return { realHome, work, recordFile };
});

/** Build a fixture world whose upstream source includes a `scripts/dev-runner.ts` recorder and isolated `real-home/.t3`. */
export const devWorld = (
  data: string,
  world: World,
): Promise<{ readonly realHome: string; readonly work: string; readonly recordFile: string }> =>
  node(buildDevWorld(data, world));

/** Run the built CLI's `dev <id>` against `data` with `HOME=realHome` and return stdout, exit code, and recorded launch. */
export const runDevCli = (
  data: string,
  id: string,
  options: { readonly realHome: string; readonly recordFile: string; readonly exitCode?: number },
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly recorded: DevRecorded | null;
  readonly sentinel: string;
  readonly realWorkspace: string;
}> =>
  node(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const repoRoot = path.resolve(import.meta.dirname, "../../..");
        const cliPath = path.join(repoRoot, "apps", "desktop", "dist", "cli.cjs");
        yield* fs.remove(options.recordFile, { force: true });
        const handle = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [cliPath, "dev", id, "--userdata", data], {
            cwd: repoRoot,
            env: {
              HOME: options.realHome,
              DEV_EXIT_CODE: String(options.exitCode ?? 0),
            },
            extendEnv: true,
            stdin: "ignore",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        const recorded = (yield* fs.exists(options.recordFile))
          ? yield* decodeDevRecorded(yield* fs.readFileString(options.recordFile))
          : null;
        const sentinel = yield* fs.readFileString(path.join(options.realHome, ".t3", "sentinel.txt"));
        const workspaceDir = path.join(data, "work", "slots", `workspace-${id}`);
        const realWorkspace = (yield* fs.exists(workspaceDir)) ? yield* fs.realPath(workspaceDir) : "";
        return { exitCode, stdout, stderr, recorded, sentinel, realWorkspace };
      }),
    ),
  );
