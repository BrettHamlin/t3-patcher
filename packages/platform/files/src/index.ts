import {
  DEFAULT_PATCH_REPO,
  Feed,
  InstalledRecord,
  PatchFeeds,
  PatchManifest,
  RunReport,
  Settings,
  Stack,
  StepFailed,
  StorageFailed,
  type Patch,
} from "@app/contracts";
import { PatchWriter } from "@app/apply";
import { DevHome, devHomePath } from "@app/dev";
import { Library, StackStore } from "@app/stack";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

interface JsonFile<T> {
  readonly decode: (text: string) => Effect.Effect<T, Schema.SchemaError>;
  readonly encode: (value: T) => Effect.Effect<string, Schema.SchemaError>;
}

const jsonFile = <T, E>(schema: Schema.Codec<T, E>): JsonFile<T> => {
  const json = Schema.fromJsonString(schema, { space: 2 });
  const decode = Schema.decodeUnknownEffect(json);
  const encode = Schema.encodeEffect(json);
  return {
    decode: (text) => decode(text),
    encode: (value) => encode(value).pipe(Effect.map((text) => `${text}\n`)),
  };
};

const manifestJson = jsonFile(PatchManifest);
const stackJson = jsonFile(Stack);
const settingsJson = jsonFile(Settings);
const reportJson = jsonFile(RunReport);
const feedJson = jsonFile(Feed);
const installedJson = jsonFile(InstalledRecord);
const feedsJson = jsonFile(PatchFeeds);

const io = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const read = (file: string) =>
    Effect.flatMap(fs.exists(file), (exists) =>
      exists ? Effect.asSome(fs.readFileString(file)) : Effect.succeed(Option.none<string>()),
    );
  const write = Effect.fn("write")(function* (file: string, text: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    yield* fs.writeFileString(temporary, text);
    yield* fs.rename(temporary, file);
  });
  const load = <T>(file: string, codec: JsonFile<T>, what: string) =>
    Effect.gen(function* () {
      const text = yield* read(file);
      return Option.isSome(text) ? Option.some(yield* codec.decode(text.value)) : Option.none<T>();
    }).pipe(Effect.mapError(() => new StorageFailed({ what })));
  const save = <T>(file: string, codec: JsonFile<T>, value: T, what: string) =>
    Effect.flatMap(codec.encode(value), (text) => write(file, text)).pipe(
      Effect.mapError(() => new StorageFailed({ what })),
    );
  return { fs, path, read, write, load, save };
});

/** Every `<folder>/<id>/` with a patch.json and changes.patch, sorted by id. A missing folder has none. */
export const fileLibrary = (folder: string): Layer.Layer<Library, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Library)(
    Effect.gen(function* () {
      const { fs, path, read } = yield* io;
      const patch = (name: string) =>
        Effect.gen(function* () {
          const text = yield* read(path.join(folder, name, "patch.json"));
          if (Option.isNone(text)) return Option.none<Patch>();
          const manifest = yield* manifestJson.decode(text.value);
          if (manifest.id !== name) return yield* new StorageFailed({ what: `patch ${name}` });
          const diff = yield* fs.readFileString(path.join(folder, name, "changes.patch"));
          if (manifest.themePreset === undefined) return Option.some({ manifest, diff });
          const themeText = yield* fs.readFileString(
            path.join(folder, "..", "presets", "themes", `${manifest.themePreset}.json`),
          );
          return Option.some({ manifest, diff, themeText });
        }).pipe(Effect.mapError(() => new StorageFailed({ what: `patch ${name}` })));
      return {
        patches: Effect.gen(function* () {
          if (!(yield* fs.exists(folder))) return [];
          const entries = yield* fs.readDirectoryEntries(folder);
          const names = entries
            .filter((entry) => entry.type === "Directory")
            .map((entry) => entry.name)
            .toSorted();
          return (yield* Effect.forEach(names, patch)).flatMap((each) => (Option.isSome(each) ? [each.value] : []));
        }).pipe(Effect.catchTag("PlatformError", () => Effect.fail(new StorageFailed({ what: "the patches folder" })))),
      };
    }),
  );

/** Saves `<folder>/<id>/patch.json` and changes.patch, each through a temporary file and a rename. */
export const filePatchWriter = (folder: string): Layer.Layer<PatchWriter, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(PatchWriter)(
    Effect.gen(function* () {
      const { path, write } = yield* io;
      return {
        write: (patch: Patch) =>
          Effect.gen(function* () {
            const at = path.join(folder, patch.manifest.id);
            yield* write(path.join(at, "patch.json"), yield* manifestJson.encode(patch.manifest));
            yield* write(path.join(at, "changes.patch"), patch.diff);
          }).pipe(
            Effect.mapError(
              (error) => new StepFailed({ reason: `couldn't save patch ${patch.manifest.id}: ${error.message}` }),
            ),
          ),
      };
    }),
  );

/** Prepares `<work>/dev-home/<id>` so `dev` runs with an isolated `--home-dir` strictly inside the work folder. */
export const fileDevHome: Layer.Layer<DevHome, never, FileSystem.FileSystem | Path.Path> = Layer.effect(DevHome)(
  Effect.gen(function* () {
    const { fs, path } = yield* io;
    return {
      prepare: Effect.fn("DevHome.prepare")(function* (work, id) {
        const folder = devHomePath(path.resolve(work), id);
        yield* fs
          .makeDirectory(folder, { recursive: true })
          .pipe(Effect.mapError(() => new StepFailed({ reason: `couldn't make ${folder}` })));
        return folder;
      }),
    };
  }),
);

/** The stack in `<userdata>/stack.json`; a missing file is an empty stack. */
export const fileStackStore = (userdata: string): Layer.Layer<StackStore, never, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(StackStore)(
    Effect.gen(function* () {
      const { path, load, save } = yield* io;
      const file = path.join(userdata, "stack.json");
      return {
        load: load(file, stackJson, "the stack").pipe(Effect.map(Option.getOrElse((): Stack => ({ entries: [] })))),
        save: Effect.fn("StackStore.save")(function* (stack: Stack) {
          yield* save(file, stackJson, stack, "the stack");
        }),
      };
    }),
  );

export const loadSettings = (
  userdata: string,
): Effect.Effect<Settings, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, load } = yield* io;
    const settings = yield* load(path.join(userdata, "settings.json"), settingsJson, "settings");
    return Option.isSome(settings) ? settings.value : yield* new StorageFailed({ what: "settings" });
  });

export const saveSettings = (
  userdata: string,
  settings: Settings,
): Effect.Effect<void, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, save } = yield* io;
    yield* save(path.join(userdata, "settings.json"), settingsJson, settings, "settings");
  });

export const loadReport = (
  userdata: string,
): Effect.Effect<Option.Option<RunReport>, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, load } = yield* io;
    return yield* load(path.join(userdata, "last-run.json"), reportJson, "the last run");
  });

export const saveReport = (
  userdata: string,
  report: RunReport,
): Effect.Effect<void, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, save } = yield* io;
    yield* save(path.join(userdata, "last-run.json"), reportJson, report, "the last run");
  });

/** The feed's text, as `saveFeed` writes it to patches/index.json. */
export const feedText = (feed: Feed): Effect.Effect<string, StorageFailed> =>
  feedJson.encode(feed).pipe(Effect.mapError(() => new StorageFailed({ what: "the feed" })));

/** Write `<folder>/index.json`, the feed of the patches in `folder`; returns its path. */
export const saveFeed = (
  folder: string,
  feed: Feed,
): Effect.Effect<string, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, save } = yield* io;
    const file = path.join(folder, "index.json");
    yield* save(file, feedJson, feed, "the feed");
    return file;
  });

/** The record of the last install, `<userdata>/installed.json`; none before the first. */
export const loadInstalled = (
  userdata: string,
): Effect.Effect<Option.Option<InstalledRecord>, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, load } = yield* io;
    return yield* load(path.join(userdata, "installed.json"), installedJson, "the installed record");
  });

export const installThemePresets = Effect.fn("installThemePresets")(function* (
  userdata: string,
  patches: ReadonlyArray<Patch>,
) {
  const { path, read, write } = yield* io;
  for (const { manifest, themeText } of patches) {
    if (manifest.themePreset === undefined || themeText === undefined) continue;
    const name = `${manifest.themePreset}.json`;
    const destination = path.join(userdata, "..", "themes", name);
    const baseline = path.join(userdata, "theme-presets", name);
    yield* Effect.gen(function* () {
      const current = yield* read(destination);
      if (Option.isSome(current) && current.value !== themeText) {
        const previous = yield* read(baseline);
        if (Option.isNone(previous) || previous.value !== current.value) return;
      }
      if (Option.isNone(current) || current.value !== themeText) yield* write(destination, themeText);
      yield* write(baseline, themeText);
    }).pipe(Effect.mapError(() => new StorageFailed({ what: `theme preset ${name}` })));
  }
});

export const saveInstalled = (
  userdata: string,
  record: InstalledRecord,
): Effect.Effect<void, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, save } = yield* io;
    yield* save(path.join(userdata, "installed.json"), installedJson, record, "the installed record");
  });

/** Save `<userdata>/feeds.json`: the feeds the patched app checks, as the repositories that are on change. */
export const saveFeeds = (
  userdata: string,
  feeds: PatchFeeds,
): Effect.Effect<void, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, save } = yield* io;
    yield* save(path.join(userdata, "feeds.json"), feedsJson, feeds, "the feeds");
  });

/** `<userdata>/feeds.json`, if saved. */
export const loadFeeds = (
  userdata: string,
): Effect.Effect<Option.Option<PatchFeeds>, StorageFailed, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { path, load } = yield* io;
    return yield* load(path.join(userdata, "feeds.json"), feedsJson, "the feeds");
  });

const desktopArtifact =
  "node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64 --build-version {version}";
const splitBuild = `grep -q '"bundles-only"' scripts/build-desktop-artifact.ts`;
const androidSafeInstall =
  `. "$T3_PATCHER_ENV" && if [ -x "$HOME/.local/bin/adb-install-safe" ]; then "$HOME/.local/bin/adb-install-safe" \${T3_PATCHER_DEVICE:+-s "$T3_PATCHER_DEVICE"} apps/mobile/android/app/build/outputs/apk/release/app-release.apk; else ADB="$(command -v adb || echo "\${ANDROID_HOME:-\${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}/platform-tools/adb")" && "$ADB" \${T3_PATCHER_DEVICE:+-s "$T3_PATCHER_DEVICE"} install -r apps/mobile/android/app/build/outputs/apk/release/app-release.apk; fi`;
const defaultMobileConnectEnv = () => ({
  T3CODE_RELAY_URL: "https://relay.t3.codes",
  T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsudDMuY29kZXMk",
  T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
});

export const defaultSettings = (input: { readonly patches: string; readonly work: string }): Settings => ({
  patches: input.patches,
  work: input.work,
  resolver: `claude -p "$(cat "$T3_PATCHER_PROMPT")" --permission-mode acceptEdits`,
  repos: [DEFAULT_PATCH_REPO],
  target: {
    name: "T3 Code",
    repository: "https://github.com/pingdotgg/t3code.git",
    tag: "v{version}",
    installed: "/Applications/T3 Code (Beta).app",
    built: "release/mac-arm64/T3 Code (Beta).app",
    // Everything that writes the source tree: compiling aligns the release manifests. The app is packaged from those
    // bundles alongside the checks, when the build script can split (journey-kit); otherwise setup builds it all.
    setup: [
      {
        name: "install packages",
        run: `. "$T3_PATCHER_ENV" && if cmp -s pnpm-lock.yaml node_modules/.pnpm/lock.yaml && [ -x node_modules/.bin/vp ]; then true; else pnpm install --frozen-lockfile; fi`,
      },
      // The full Chromium T3's browser tests use (journey-kit), into the build env's browser folder.
      {
        name: "test browser",
        run: `. "$T3_PATCHER_ENV" && if ls "$PLAYWRIGHT_BROWSERS_PATH"/chromium-* >/dev/null 2>&1; then true; else pnpm --dir apps/web exec playwright install chromium; fi`,
      },
      { name: "env file", run: "test -f .env || cp .env.example .env" },
      {
        name: "bundles",
        run: `. "$T3_PATCHER_ENV" && if ${splitBuild}; then ${desktopArtifact} --bundles-only; else ${desktopArtifact}; fi`,
      },
    ],
    checks: [{ name: "changed files", run: `. "$T3_PATCHER_ENV" && pnpm exec vp run check:changed v{version}` }],
    build: [{ name: "app", run: `. "$T3_PATCHER_ENV" && if ${splitBuild}; then ${desktopArtifact} --skip-build; fi` }],
    format: {
      name: "format",
      run: `. "$T3_PATCHER_ENV" && if [ -x node_modules/.bin/vp ]; then files="$(git diff --name-only --diff-filter=ACMR HEAD; git ls-files --others --exclude-standard)" && if [ -n "$files" ]; then { git diff --name-only --diff-filter=ACMR -z HEAD; git ls-files --others --exclude-standard -z; } | xargs -0 pnpm exec vp fmt --no-error-on-unmatched-pattern; fi; fi`,
    },
    mobile: {
      ios: {
        checks: [{ name: "mobile typecheck", run: `. "$T3_PATCHER_ENV" && pnpm --dir apps/mobile exec effect-tsgo tsc --noEmit` }],
        build: [
          {
            name: "ios build",
            run: `. "$T3_PATCHER_ENV" && APP_VARIANT=production EXPO_NO_GIT_STATUS=1 pnpm --dir apps/mobile exec expo prebuild --clean --platform ios && (cd apps/mobile/ios && SCHEME="$(ls -d *.xcodeproj | head -n1 | sed 's/\\.xcodeproj$//')" && xcodebuild -workspace "$SCHEME.xcworkspace" -scheme "$SCHEME" -configuration Release -sdk iphonesimulator CODE_SIGNING_ALLOWED=NO build)`,
          },
        ],
        install: [
          {
            name: "ios install",
            run: `. "$T3_PATCHER_ENV" && APP_VARIANT=production pnpm --dir apps/mobile exec expo run:ios --configuration Release --no-bundler \${T3_PATCHER_DEVICE:+--device "$T3_PATCHER_DEVICE"}`,
          },
        ],
        env: defaultMobileConnectEnv(),
      },
      android: {
        checks: [{ name: "mobile typecheck", run: `. "$T3_PATCHER_ENV" && pnpm --dir apps/mobile exec effect-tsgo tsc --noEmit` }],
        build: [
          {
            name: "android apk",
            run: `. "$T3_PATCHER_ENV" && APP_VARIANT=production EXPO_NO_GIT_STATUS=1 pnpm --dir apps/mobile exec expo prebuild --clean --platform android && (cd apps/mobile/android && ./gradlew --no-daemon -Dkotlin.compiler.execution.strategy=in-process -Pkotlin.compiler.execution.strategy=in-process assembleRelease && i=0 && while [ "$i" -lt 50 ] && ps -Aww -o command= | grep -q '[G]radleDaemon'; do sleep 0.2; i=$((i + 1)); done)`,
          },
        ],
        install: [
          {
            name: "android install",
            run: androidSafeInstall,
          },
        ],
        env: defaultMobileConnectEnv(),
      },
    },
    env: { T3_PATCHER_ENV: `${input.work}/build-env/env.sh` },
  },
});
