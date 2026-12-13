// Builds, hashes, stages, and publishes the patched Android APK + OTA manifest to GitHub Releases.
import type { Settings } from "@app/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const DEFAULT_ANDROID_RELEASE_REPO = "BrettHamlin/t3-patcher";
export const DEFAULT_ANDROID_RELEASE_TAG = "android-latest";
export const ANDROID_APK_ASSET_NAME = "t3-code-android.apk";
export const ANDROID_MANIFEST_ASSET_NAME = "android-release.json";
export const ANDROID_APK_RELATIVE_PATH = "apps/mobile/android/app/build/outputs/apk/release/app-release.apk";

export class AndroidReleaseError extends Schema.TaggedError<AndroidReleaseError>()("AndroidReleaseError", {
  why: Schema.String,
}) {
  override get message(): string {
    return this.why;
  }
}

export interface AndroidReleaseUrls {
  readonly releaseUrl: string;
  readonly apkUrl: string;
  readonly manifestUrl: string;
}

export const androidReleaseUrls = (repo: string, tag: string): AndroidReleaseUrls => ({
  releaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
  apkUrl: `https://github.com/${repo}/releases/download/${tag}/${ANDROID_APK_ASSET_NAME}`,
  manifestUrl: `https://github.com/${repo}/releases/download/${tag}/${ANDROID_MANIFEST_ASSET_NAME}`,
});

export const defaultAndroidVersionCode = (nowMs: number): number => Math.max(1, Math.floor(nowMs / 60_000));

const KOTLIN_IN_PROCESS_FLAG = "-Dkotlin.compiler.execution.strategy=in-process";

const gradleOptsWithInProcessKotlin = (existing: string | undefined): string => {
  const trimmed = existing?.trim() ?? "";
  if (trimmed === "") return KOTLIN_IN_PROCESS_FLAG;
  if (trimmed.includes("kotlin.compiler.execution.strategy=")) return trimmed;
  return `${trimmed} ${KOTLIN_IN_PROCESS_FLAG}`;
};

export const withAndroidReleaseEnv = (
  settings: Settings,
  env: { readonly versionCode: number; readonly manifestUrl: string },
): Settings | undefined => {
  const android = settings.target.mobile?.android;
  if (android === undefined) return undefined;
  return {
    ...settings,
    target: {
      ...settings.target,
      mobile: {
        ...settings.target.mobile,
        android: {
          ...android,
          env: {
            ...android.env,
            GRADLE_OPTS: gradleOptsWithInProcessKotlin(android.env["GRADLE_OPTS"]),
            T3CODE_ANDROID_VERSION_CODE: String(env.versionCode),
            T3CODE_ANDROID_UPDATE_MANIFEST_URL: env.manifestUrl,
          },
        },
      },
    },
  };
};

const GradleOutputElement = Schema.Struct({
  versionCode: Schema.Number,
  versionName: Schema.String,
});

const GradleOutputMetadata = Schema.Struct({
  elements: Schema.Array(GradleOutputElement),
});

export interface AndroidApkMetadata {
  readonly versionCode: number;
  readonly versionName: string;
}

export const parseAndroidOutputMetadata = (rawJson: string): AndroidApkMetadata | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  const decoded = Schema.decodeUnknownOption(GradleOutputMetadata)(parsed);
  if (Option.isNone(decoded)) return undefined;
  const first = decoded.value.elements[0];
  if (first === undefined || !Number.isInteger(first.versionCode) || first.versionCode <= 0) return undefined;
  const versionName = first.versionName.trim();
  if (versionName === "") return undefined;
  return { versionCode: first.versionCode, versionName };
};

export const AndroidReleaseManifestSchema = Schema.Struct({
  versionCode: Schema.Number,
  versionName: Schema.String,
  t3Version: Schema.String,
  patches: Schema.Array(Schema.String),
  apkUrl: Schema.String,
  sha256: Schema.String,
  publishedAt: Schema.String,
  notes: Schema.String,
});

export type AndroidReleaseManifest = typeof AndroidReleaseManifestSchema.Type;

export const encodeAndroidReleaseManifest = Schema.encodeEffect(
  Schema.fromJsonString(AndroidReleaseManifestSchema, { space: 2 }),
);

export interface AndroidReleaseManifestInput {
  readonly versionCode: number;
  readonly mobileVersionName?: string;
  readonly t3Version: string;
  readonly patches: ReadonlyArray<{ readonly id: string; readonly version: number }>;
  readonly apkUrl: string;
  readonly sha256: string;
  readonly publishedAt: string;
  readonly notes?: string;
}

export const buildAndroidReleaseManifest = (input: AndroidReleaseManifestInput): AndroidReleaseManifest => {
  const patchSpecs = input.patches.map((patch) => `${patch.id}@${patch.version}`).toSorted();
  const versionName =
    input.mobileVersionName !== undefined && input.mobileVersionName.trim() !== ""
      ? `${input.t3Version} (${input.mobileVersionName.trim()})`
      : input.t3Version;
  const notes =
    input.notes !== undefined && input.notes.trim() !== ""
      ? input.notes.trim()
      : patchSpecs.length === 0
        ? `T3 Code ${input.t3Version} Android release.`
        : `T3 Code ${input.t3Version} with ${patchSpecs.length} ${patchSpecs.length === 1 ? "patch" : "patches"}: ${patchSpecs.join(", ")}.`;
  return {
    versionCode: input.versionCode,
    versionName,
    t3Version: input.t3Version,
    patches: patchSpecs,
    apkUrl: input.apkUrl,
    sha256: input.sha256.toLowerCase(),
    publishedAt: input.publishedAt,
    notes,
  };
};

export const sha256File = Effect.fn("sha256File")(function* (filePath: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make("shasum", ["-a", "256", filePath], { stdin: "ignore" }));
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { code, stdout: stdout.trim(), stderr: stderr.trim() };
    }),
  ).pipe(
    Effect.mapError((error) => new AndroidReleaseError({ why: `could not hash ${filePath}: ${error.message}` })),
  );
  const digest = result.stdout.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (result.code !== 0 || !/^[0-9a-f]{64}$/.test(digest)) {
    const detail = result.stderr || result.stdout || `exit code ${result.code}`;
    return yield* new AndroidReleaseError({ why: `could not hash ${filePath}: ${detail}` });
  }
  return digest;
});

const ApkAppConfigSchema = Schema.Struct({
  extra: Schema.Struct({
    relay: Schema.Struct({
      url: Schema.String,
    }),
    clerk: Schema.Struct({
      publishableKey: Schema.String,
      jwtTemplate: Schema.String,
    }),
  }),
});

export const verifyAndroidAppConfigJson = (rawJson: string, apkPath: string): Effect.Effect<void, AndroidReleaseError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return Effect.fail(new AndroidReleaseError({ why: `${apkPath} has malformed assets/app.config` }));
  }
  const decoded = Schema.decodeUnknownOption(ApkAppConfigSchema)(parsed);
  if (Option.isNone(decoded)) {
    return Effect.fail(
      new AndroidReleaseError({
        why: `${apkPath} is missing T3 Connect / Clerk configuration in assets/app.config (build via t3-patcher with T3CODE_RELAY_URL, T3CODE_CLERK_PUBLISHABLE_KEY, and T3CODE_CLERK_JWT_TEMPLATE)`,
      }),
    );
  }
  const { relay, clerk } = decoded.value.extra;
  if (
    !relay.url.trim().startsWith("https://") ||
    clerk.publishableKey.trim() === "" ||
    clerk.jwtTemplate.trim() === ""
  ) {
    return Effect.fail(
      new AndroidReleaseError({
        why: `${apkPath} has empty or insecure T3 Connect / Clerk configuration in assets/app.config`,
      }),
    );
  }
  return Effect.void;
};

export const verifyAndroidApkConnectConfig = Effect.fn("verifyAndroidApkConnectConfig")(function* (apkPath: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("unzip", ["-p", apkPath, "assets/app.config"], { stdin: "ignore" }),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { code, stdout: stdout.trim(), stderr: stderr.trim() };
    }),
  ).pipe(
    Effect.mapError((error) => new AndroidReleaseError({ why: `could not inspect ${apkPath}: ${error.message}` })),
  );
  if (result.code !== 0 || result.stdout === "") {
    const detail = result.stderr || `exit code ${result.code}`;
    return yield* new AndroidReleaseError({ why: `could not read assets/app.config from ${apkPath}: ${detail}` });
  }
  yield* verifyAndroidAppConfigJson(result.stdout, apkPath);
});

export interface StagedAndroidRelease {
  readonly stagingDir: string;
  readonly stagedApkPath: string;
  readonly manifestPath: string;
}

export const stageAndroidReleaseAssets = Effect.fn("stageAndroidReleaseAssets")(function* (input: {
  readonly work: string;
  readonly apkPath: string;
  readonly manifest: AndroidReleaseManifest;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stagingDir = path.join(input.work, "android-release-staging");
  yield* fs.makeDirectory(stagingDir, { recursive: true });
  const stagedApkPath = path.join(stagingDir, ANDROID_APK_ASSET_NAME);
  const manifestPath = path.join(stagingDir, ANDROID_MANIFEST_ASSET_NAME);
  yield* fs.remove(stagedApkPath, { force: true });
  yield* fs.symlink(path.resolve(input.apkPath), stagedApkPath);
  const manifestJson = yield* encodeAndroidReleaseManifest(input.manifest);
  yield* fs.writeFileString(manifestPath, `${manifestJson}\n`);
  return { stagingDir, stagedApkPath, manifestPath } satisfies StagedAndroidRelease;
});

const runGh = Effect.fn("runGh")(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make("gh", args, { stdin: "ignore" }));
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { code, stdout: stdout.trim(), stderr: stderr.trim() };
    }),
  );
});

export const publishAndroidReleaseToGitHub = Effect.fn("publishAndroidReleaseToGitHub")(function* (input: {
  readonly repo: string;
  readonly tag: string;
  readonly stagedApkPath: string;
  readonly manifestPath: string;
  readonly notes: string;
}) {
  const view = yield* runGh(["release", "view", input.tag, "--repo", input.repo]);
  const upload =
    view.code === 0
      ? yield* runGh([
          "release",
          "upload",
          input.tag,
          input.stagedApkPath,
          input.manifestPath,
          "--repo",
          input.repo,
          "--clobber",
        ])
      : yield* runGh([
          "release",
          "create",
          input.tag,
          input.stagedApkPath,
          input.manifestPath,
          "--repo",
          input.repo,
          "--title",
          "T3 Code Android (Latest)",
          "--notes",
          input.notes,
          "--prerelease",
        ]);
  if (upload.code !== 0) {
    const detail = upload.stderr || upload.stdout || `exit code ${upload.code}`;
    return yield* new AndroidReleaseError({ why: `gh release upload failed: ${detail}` });
  }
});
