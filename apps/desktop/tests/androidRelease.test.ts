import { defaultSettings } from "@app/files";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import {
  androidReleaseUrls,
  buildAndroidReleaseManifest,
  defaultAndroidVersionCode,
  parseAndroidOutputMetadata,
  sha256File,
  stageAndroidReleaseAssets,
  withAndroidReleaseEnv,
} from "../src/androidRelease.ts";

describe("androidRelease", () => {
  it("builds release, apk, and manifest URLs from repo and tag", () => {
    expect(androidReleaseUrls("BrettHamlin/t3-patcher", "android-latest")).toEqual({
      releaseUrl: "https://github.com/BrettHamlin/t3-patcher/releases/tag/android-latest",
      apkUrl: "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/t3-code-android.apk",
      manifestUrl: "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/android-release.json",
    });
  });

  it("derives monotonic epoch-minute versionCode with a floor of 1", () => {
    expect([defaultAndroidVersionCode(0), defaultAndroidVersionCode(1_796_106_000_000)]).toEqual([1, 29_935_100]);
  });

  it("injects Android release env vars while preserving existing android env", () => {
    const base = defaultSettings({ patches: "/p", work: "/w" });
    const existingAndroid = base.target.mobile?.android;
    if (existingAndroid === undefined) {
      throw new Error("defaultSettings should include android mobile target");
    }
    const withJava = {
      ...base,
      target: {
        ...base.target,
        mobile: {
          ...base.target.mobile,
          android: {
            ...existingAndroid,
            env: { JAVA_HOME: "/jdk17" },
          },
        },
      },
    };
    const updated = withAndroidReleaseEnv(withJava, {
      versionCode: 29_946_001,
      manifestUrl: "https://example.com/android-release.json",
    });
    expect(updated?.target.mobile?.android?.env).toEqual({
      JAVA_HOME: "/jdk17",
      GRADLE_OPTS: "-Dkotlin.compiler.execution.strategy=in-process",
      T3CODE_ANDROID_VERSION_CODE: "29946001",
      T3CODE_ANDROID_UPDATE_MANIFEST_URL: "https://example.com/android-release.json",
    });
    const { mobile: _mobile, ...targetWithoutMobile } = base.target;
    const withoutMobile = { ...base, target: targetWithoutMobile };
    expect(
      withAndroidReleaseEnv(withoutMobile, {
        versionCode: 29_946_001,
        manifestUrl: "https://example.com/android-release.json",
      }),
    ).toEqual(undefined);
  });

  it("parses Gradle output-metadata.json and rejects invalid payloads", () => {
    const valid = JSON.stringify({
      version: 3,
      elements: [{ versionCode: 29_946_001, versionName: "2.5.0" }],
    });
    expect([
      parseAndroidOutputMetadata(valid),
      parseAndroidOutputMetadata("not json"),
      parseAndroidOutputMetadata(JSON.stringify({ elements: [{ versionCode: 0, versionName: "2.5.0" }] })),
      parseAndroidOutputMetadata(JSON.stringify({ elements: [] })),
    ]).toEqual([{ versionCode: 29_946_001, versionName: "2.5.0" }, undefined, undefined, undefined]);
  });

  it("builds sorted Android release manifests with default or custom notes", () => {
    expect(
      buildAndroidReleaseManifest({
        versionCode: 29_946_001,
        mobileVersionName: "2.5.0",
        t3Version: "0.1.15",
        patches: [
          { id: "picks", version: 10 },
          { id: "environment-patches", version: 4 },
        ],
        apkUrl: "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/t3-code-android.apk",
        sha256: "ABCDEF01",
        publishedAt: "2026-12-08T23:35:00.000Z",
      }),
    ).toEqual({
      versionCode: 29_946_001,
      versionName: "0.1.15 (2.5.0)",
      t3Version: "0.1.15",
      patches: ["environment-patches@4", "picks@10"],
      apkUrl: "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/t3-code-android.apk",
      sha256: "abcdef01",
      publishedAt: "2026-12-08T23:35:00.000Z",
      notes: "T3 Code 0.1.15 with 2 patches: environment-patches@4, picks@10.",
    });

    expect(
      buildAndroidReleaseManifest({
        versionCode: 29_946_002,
        t3Version: "0.1.15",
        patches: [],
        apkUrl: "https://example.com/app.apk",
        sha256: "1234",
        publishedAt: "2026-12-08T23:35:00.000Z",
        notes: "  Custom release note  ",
      }),
    ).toEqual({
      versionCode: 29_946_002,
      versionName: "0.1.15",
      t3Version: "0.1.15",
      patches: [],
      apkUrl: "https://example.com/app.apk",
      sha256: "1234",
      publishedAt: "2026-12-08T23:35:00.000Z",
      notes: "Custom release note",
    });
  });

  it("hashes an APK file with SHA-256 and stages symlink + manifest", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped();
          const apkPath = path.join(dir, "app-release.apk");
          yield* fs.writeFileString(apkPath, "hello-apk");
          const digest = yield* sha256File(apkPath);
          const manifest = buildAndroidReleaseManifest({
            versionCode: 29_946_001,
            mobileVersionName: "2.5.0",
            t3Version: "0.1.15",
            patches: [{ id: "patch-updates", version: 6 }],
            apkUrl: "https://example.com/t3-code-android.apk",
            sha256: digest,
            publishedAt: "2026-12-08T23:35:00.000Z",
          });
          const staged = yield* stageAndroidReleaseAssets({ work: dir, apkPath, manifest });
          const written: unknown = JSON.parse(yield* fs.readFileString(staged.manifestPath));
          const linkedContent = yield* fs.readFileString(staged.stagedApkPath);
          expect({
            digest,
            linkedContent,
            written,
          }).toEqual({
            digest: "eeb4aa3d352b73209689c2f29796a13f31a4f7a0165e5d0a07daa8ed0322fa77",
            linkedContent: "hello-apk",
            written: manifest,
          });
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    );
  });
});
