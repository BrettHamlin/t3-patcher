import { Installation } from "@app/apply";
import { StepFailed } from "@app/contracts";
import { macInstallation } from "@app/system";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { exists, read, temporary, write } from "./support/repo.ts";

/** A stand-in .app: an Info.plist with `version`, a marker file, and a copy of sleep as its executable. */
const fakeApp = (app: string, version: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* write(
      path.join(app, "Contents", "Info.plist"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        "  <key>CFBundleShortVersionString</key>",
        `  <string>${version}</string>`,
        "</dict>",
        "</plist>",
        "",
      ].join("\n"),
    );
    yield* write(path.join(app, "Contents", "Resources", "marker"), version);
    yield* fs.makeDirectory(path.join(app, "Contents", "MacOS"), { recursive: true });
    yield* fs.copyFile("/bin/sleep", path.join(app, "Contents", "MacOS", "x"));
  }).pipe(Effect.orDie);

const setup = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* temporary;
  const installed = path.join(root, "Applications", "T3 Code.app");
  const backups = path.join(root, "backups");
  const built = path.join(root, "build", "T3 Code.app");
  yield* fakeApp(installed, "0.1.11");
  yield* fakeApp(built, "0.1.12");
  const installationOf = (app: string) =>
    Installation.useSync((service) => service).pipe(
      Effect.provide(macInstallation({ installed: app, backups }).pipe(Layer.provide(NodeServices.layer))),
    );
  const installation = yield* installationOf(installed);
  const marker = (app: string) => read(path.join(app, "Contents", "Resources", "marker"));
  return { root, installed, backups, built, installation, installationOf, marker, join: (...parts: ReadonlyArray<string>) => path.join(...parts) };
});

describe("macInstallation", () => {
  it.live("reads the installed version, and says when it can't", () =>
    Effect.gen(function* () {
      const { root, installation, installationOf, join } = yield* setup;
      const missing = join(root, "Missing.app");
      expect(yield* installation.version).toBe("0.1.11");
      expect(yield* Effect.flip((yield* installationOf(missing)).version)).toEqual(
        new StepFailed({ reason: `couldn't read the installed version of ${missing}` }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("installs the built app, keeping the previous one as a numbered backup", () =>
    Effect.gen(function* () {
      const { installed, backups, built, installation, marker, join } = yield* setup;
      const first = yield* installation.install(built, "0.1.11");
      yield* fakeApp(built, "0.1.13");
      const second = yield* installation.install(built, "0.1.12");
      yield* write(join(backups, "T3 Code-0.1.13-1.app", "taken"), "");
      yield* fakeApp(built, "0.1.14");
      const third = yield* installation.install(built, "0.1.13");
      expect([first, second, third]).toEqual([
        `installed; the previous app is at ${join(backups, "T3 Code-0.1.11-1.app")}`,
        `installed; the previous app is at ${join(backups, "T3 Code-0.1.12-1.app")}`,
        `installed; the previous app is at ${join(backups, "T3 Code-0.1.13-2.app")}`,
      ]);
      expect([
        yield* installation.version,
        yield* marker(installed),
        yield* marker(join(backups, "T3 Code-0.1.11-1.app")),
        yield* marker(join(backups, "T3 Code-0.1.12-1.app")),
        yield* marker(join(backups, "T3 Code-0.1.13-2.app")),
        yield* exists(built),
      ]).toEqual(["0.1.14", "0.1.14", "0.1.11", "0.1.12", "0.1.13", true]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("fails, changing nothing, when the built app is missing", () =>
    Effect.gen(function* () {
      const { root, installed, backups, installation, marker, join } = yield* setup;
      const missing = join(root, "nowhere.app");
      expect(yield* Effect.flip(installation.install(missing, "0.1.11"))).toEqual(
        new StepFailed({ reason: `no built app at ${missing}` }),
      );
      expect([yield* marker(installed), yield* exists(backups)]).toEqual(["0.1.11", false]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("refuses while the installed app is running", () =>
    Effect.gen(function* () {
      const { root, installed, built, installation, marker, join } = yield* setup;
      yield* launchable(installed, "0.1.11", join(root, "opened.txt"));
      const running = yield* stay(installed);
      expect(yield* running.isRunning).toBe(true);
      expect(yield* Effect.flip(installation.install(built, "0.1.11"))).toEqual(
        new StepFailed({ reason: "quit T3 Code first" }),
      );
      expect(yield* marker(installed)).toBe("0.1.11");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("fails, changing nothing, when the installed version is no longer the one the build was made from", () =>
    Effect.gen(function* () {
      const { installed, backups, built, installation, marker } = yield* setup;
      yield* fakeApp(installed, "0.1.12");
      expect(yield* Effect.flip(installation.install(built, "0.1.11"))).toEqual(
        new StepFailed({ reason: "T3 Code is now 0.1.12, not 0.1.11: apply again" }),
      );
      expect([yield* marker(installed), yield* exists(backups)]).toEqual(["0.1.12", false]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("with relaunch, quits the running app, replaces it, records the install, then opens it, in that order", () =>
    Effect.gen(function* () {
      const { root, installed, backups, built, marker, join } = yield* setup;
      const events = join(root, "events.txt");
      yield* launchable(installed, "0.1.11", join(root, "opened.txt"));
      const installation = yield* Installation.useSync((service) => service).pipe(
        Effect.provide(
          macInstallation({
            installed,
            backups,
            quitTimeout: "10 seconds",
            opener: ["/bin/sh", "-c", `echo "opened $1" >> '${events}'`, "sh"],
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
      const running = yield* stay(installed);
      // At the record: whether the old app still runs, and which app is in place.
      const record = Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const line = `recorded: running ${yield* running.isRunning}, installed ${yield* marker(installed)}\n`;
        yield* fs.writeFileString(events, line, { flag: "a" });
      }).pipe(Effect.orDie, Effect.provide(NodeServices.layer));
      const note = yield* installation.install(built, "0.1.11", { relaunch: running.pid, installed: record });
      expect([note, yield* read(events), yield* marker(join(backups, "T3 Code-0.1.11-1.app"))]).toEqual([
        `installed and reopened; the previous app is at ${join(backups, "T3 Code-0.1.11-1.app")}`,
        `recorded: running false, installed 0.1.12\nopened ${installed}\n`,
        "0.1.11",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("with relaunch, keeps the install and its record when the app can't be opened again, and says so", () =>
    Effect.gen(function* () {
      const { root, installed, backups, built, marker, join } = yield* setup;
      const opened = join(root, "opened.txt");
      yield* launchable(installed, "0.1.11", opened);
      const installation = yield* Installation.useSync((service) => service).pipe(
        Effect.provide(
          macInstallation({ installed, backups, quitTimeout: "10 seconds", opener: ["/bin/sh", "-c", "echo no display >&2; exit 1", "sh"] }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const running = yield* stay(installed);
      const recorded = yield* Ref.make(false);
      const note = yield* installation.install(built, "0.1.11", { relaunch: running.pid, installed: Ref.set(recorded, true) });
      expect([note, yield* Ref.get(recorded), yield* marker(installed)]).toEqual([
        `installed, but couldn't open ${installed}: no display; the previous app is at ${join(backups, "T3 Code-0.1.11-1.app")}`,
        true,
        "0.1.12",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("records the install right after replacing the app, and says when the record can't be saved", () =>
    Effect.gen(function* () {
      const { installed, backups, built, installation, marker, join } = yield* setup;
      const atRecord = yield* Ref.make("");
      const note = yield* installation.install(built, "0.1.11", {
        installed: marker(installed).pipe(
          Effect.flatMap((found) => Ref.set(atRecord, found)),
          Effect.provide(NodeServices.layer),
        ),
      });
      yield* fakeApp(built, "0.1.13");
      const failed = yield* Effect.flip(
        installation.install(built, "0.1.12", { installed: Effect.fail(new StepFailed({ reason: "disk full" })) }),
      );
      expect([note, yield* Ref.get(atRecord), failed, yield* marker(installed)]).toEqual([
        `installed; the previous app is at ${join(backups, "T3 Code-0.1.11-1.app")}`,
        "0.1.12",
        new StepFailed({ reason: "installed, but couldn't record the install: disk full" }),
        "0.1.13",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("with relaunch, fails changing nothing when the app doesn't quit in time", () =>
    Effect.gen(function* () {
      const { root, installed, backups, built, marker, join } = yield* setup;
      const opened = join(root, "opened.txt");
      yield* launchable(installed, "0.1.11", opened);
      // Should this ever reach the reopen, it must not ask LaunchServices to open a stand-in (it could show a dialog).
      const installation = yield* Installation.useSync((service) => service).pipe(
        Effect.provide(
          macInstallation({ installed, backups, quitTimeout: "1 second", opener: ["/usr/bin/true"] }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const stubborn = yield* stay(installed, "ignore");
      expect(yield* Effect.flip(installation.install(built, "0.1.11", { relaunch: stubborn.pid }))).toEqual(
        new StepFailed({ reason: "T3 Code didn't quit within 1s" }),
      );
      expect([yield* stubborn.isRunning, yield* marker(installed), yield* exists(backups), yield* exists(opened)]).toEqual([
        true,
        "0.1.11",
        false,
        false,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("with relaunch, terminates detached processes running the app's executable after the app quits", () =>
    Effect.gen(function* () {
      const { root, installed, backups, built, marker, join } = yield* setup;
      const events = join(root, "events.txt");
      yield* launchable(installed, "0.1.11", join(root, "opened.txt"));
      const installation = yield* Installation.useSync((service) => service).pipe(
        Effect.provide(
          macInstallation({
            installed,
            backups,
            quitTimeout: "3 seconds",
            opener: ["/bin/sh", "-c", `echo "opened $1" >> '${events}'`, "sh"],
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
      const mainApp = yield* stay(installed, "quit", "ready-main");
      const detached = yield* stay(installed, "quit", "ready-detached");
      const note = yield* installation.install(built, "0.1.11", { relaunch: mainApp.pid });
      expect([
        note,
        yield* mainApp.isRunning,
        yield* detached.isRunning,
        yield* marker(installed),
        yield* read(events),
      ]).toEqual([
        `installed and reopened; the previous app is at ${join(backups, "T3 Code-0.1.11-1.app")}`,
        false,
        false,
        "0.1.12",
        `opened ${installed}\n`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("with relaunch, escalates detached helpers that ignore SIGTERM to SIGKILL after the app quits", () =>
    Effect.gen(function* () {
      const { root, installed, backups, built, marker, join } = yield* setup;
      const events = join(root, "events.txt");
      yield* launchable(installed, "0.1.11", join(root, "opened.txt"));
      const installation = yield* Installation.useSync((service) => service).pipe(
        Effect.provide(
          macInstallation({
            installed,
            backups,
            quitTimeout: "3 seconds",
            opener: ["/bin/sh", "-c", `echo "opened $1" >> '${events}'`, "sh"],
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
      const mainApp = yield* stay(installed, "quit", "ready-main");
      const stubbornDetached = yield* stay(installed, "ignore", "ready-stubborn-detached");
      const note = yield* installation.install(built, "0.1.11", { relaunch: mainApp.pid });
      expect([
        note,
        yield* mainApp.isRunning,
        yield* stubbornDetached.isRunning,
        yield* marker(installed),
        yield* read(events),
      ]).toEqual([
        `installed and reopened; the previous app is at ${join(backups, "T3 Code-0.1.11-1.app")}`,
        false,
        false,
        "0.1.12",
        `opened ${installed}\n`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("with relaunch on a headless serve process, restarts serve directly instead of opening the GUI app", () =>
    Effect.gen(function* () {
      const { root, installed, backups, built, join } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner;
      const realRoot = yield* fs.realPath(root);
      const workDir = join(realRoot, "work folder");
      const baseDir = join(realRoot, "t3 home");
      const events = join(realRoot, "events.txt");
      const relaunched = join(realRoot, "relaunched.txt");
      const ready = join(realRoot, "serve-ready");
      const nodeBin = join(realRoot, "node");
      yield* fs.symlink(nodeExecutable(), nodeBin);
      yield* fs.makeDirectory(workDir, { recursive: true });
      yield* serveApp(installed, "0.1.11", nodeBin, ready, relaunched);
      yield* serveApp(built, "0.1.12", nodeBin, ready, relaunched);
      const installation = yield* Installation.useSync((service) => service).pipe(
        Effect.provide(
          macInstallation({
            installed,
            backups,
            quitTimeout: "10 seconds",
            opener: ["/bin/sh", "-c", `echo "gui $1" >> '${events}'`, "sh"],
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
      const serverArgs = [
        "--require",
        join(installed, "Contents", "Resources", "app.asar", "compileCache.cjs"),
        join(installed, "Contents", "Resources", "app.asar", "apps", "server", "dist", "bin.mjs"),
        "serve",
        "--host",
        "0.0.0.0",
        "--base-dir",
        baseDir,
      ];
      const running = yield* spawner.spawn(
        ChildProcess.make(join(installed, "Contents", "MacOS", "x"), serverArgs, {
          cwd: workDir,
          stdin: "ignore",
          env: {
            ELECTRON_RUN_AS_NODE: "1",
            READY: ready,
            SECRET_TOKEN: "s3cr3t",
            T3_PATCHER_PREPULLED: '{"stale-server":true}',
          },
          extendEnv: true,
        }),
      );
      yield* waitFor(ready);
      const record = fs.writeFileString(events, "recorded\n", { flag: "a" }).pipe(Effect.orDie, Effect.provide(NodeServices.layer));
      const previousPrePulled = setInternalEnv("T3_PATCHER_PREPULLED", '{"stale":true}');
      const note = yield* installation.install(built, "0.1.11", { relaunch: running.pid, installed: record }).pipe(
        Effect.ensuring(Effect.sync(() => setInternalEnv("T3_PATCHER_PREPULLED", previousPrePulled))),
      );
      const restarted = yield* waitFor(relaunched);
      expect([note, yield* read(events), restarted]).toEqual([
        `installed and reopened; the previous app is at ${join(backups, "T3 Code-0.1.11-1.app")}`,
        "recorded\n",
        [`0.1.12|1|unset|s3cr3t|${workDir}`, ...serverArgs].join("\n") + "\n",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
});

const setInternalEnv = (key: string, value: string | undefined): string | undefined => {
  const previous = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  return previous;
};

const nodeExecutable = (): string => process.execPath;

const serveAppScript = (nodeBin: string, version: string, ready: string, relaunched: string): string =>
  [
    `#!${nodeBin}`,
    'import("node:fs").then((fs) => {',
    `  if (!fs.existsSync('${ready}')) {`,
    '    process.on("SIGTERM", () => process.exit(0));',
    `    fs.writeFileSync('${ready}', "");`,
    "    setInterval(() => {}, 1000);",
    "    return;",
    "  }",
    "  const lines = [",
    "    [",
    `      '${version}',`,
    '      process.env.ELECTRON_RUN_AS_NODE ?? "",',
    '      process.env.T3_PATCHER_PREPULLED ?? "unset",',
    '      process.env.SECRET_TOKEN ?? "missing",',
    "      fs.realpathSync(process.cwd()),",
    '    ].join("|"),',
    "    ...process.argv.slice(2),",
    "  ];",
    `  const tmp = '${relaunched}.tmp';`,
    '  fs.writeFileSync(tmp, lines.join("\\n") + "\\n");',
    `  fs.renameSync(tmp, '${relaunched}');`,
    "});",
    "",
  ].join("\n");

/**
 * A stand-in app whose executable runs under Node (non-SIP, so `KERN_PROCARGS2` exposes its environment just as it
 * does for Electron) as a headless server on its first launch, and on relaunch writes its version,
 * `ELECTRON_RUN_AS_NODE`, `T3_PATCHER_PREPULLED`, `SECRET_TOKEN`, working directory and every argument to `relaunched`.
 */
const serveApp = (app: string, version: string, nodeBin: string, ready: string, relaunched: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fakeApp(app, version);
    const executable = path.join(app, "Contents", "MacOS", "x");
    yield* fs.remove(executable, { force: true });
    yield* write(executable, serveAppScript(nodeBin, version, ready, relaunched));
    yield* fs.chmod(executable, 0o755);
  }).pipe(Effect.orDie);

/**
 * A stand-in app that can be opened: a background-only bundle (no window or Dock icon) whose executable, opened with
 * no arguments, appends its version to `opened`; with `stay`, it runs until it's sent SIGTERM (or, with `ignore`, it
 * ignores SIGTERM and quits by itself after 2 seconds).
 */
const launchable = (app: string, version: string, opened: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* write(
      path.join(app, "Contents", "Info.plist"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        "  <key>CFBundleIdentifier</key>",
        `  <string>dev.t3-patcher.test.${path.basename(path.dirname(path.dirname(app)))}.${version.replaceAll(".", "-")}</string>`,
        "  <key>CFBundleExecutable</key>",
        "  <string>x</string>",
        "  <key>CFBundlePackageType</key>",
        "  <string>APPL</string>",
        "  <key>LSBackgroundOnly</key>",
        "  <true/>",
        "  <key>CFBundleShortVersionString</key>",
        `  <string>${version}</string>`,
        "</dict>",
        "</plist>",
        "",
      ].join("\n"),
    );
    yield* write(path.join(app, "Contents", "Resources", "marker"), version);
    const executable = path.join(app, "Contents", "MacOS", "x");
    yield* write(
      executable,
      [
        "#!/bin/sh",
        'if [ "$1" = stay ]; then',
        '  if [ "$2" = ignore ]; then trap "" TERM; : > "$READY"; sleep 2; exit 0; fi',
        '  trap "exit 0" TERM',
        '  : > "$READY"',
        "  while :; do sleep 0.1; done",
        "fi",
        `echo ${version} >> '${opened}'`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executable, 0o755);
  }).pipe(Effect.orDie);

/** The installed stand-in running from its executable until the test's scope closes, once its traps are set. */
const stay = (app: string, mode: "quit" | "ignore" = "quit", readyName = `ready-${mode}`) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner;
    const path = yield* Path.Path;
    // In the test's own folder (<root>/Applications/<app>), so no other test or run has made it already.
    const ready = `${path.dirname(path.dirname(app))}/${readyName}`;
    const handle = yield* spawner.spawn(
      ChildProcess.make(path.join(app, "Contents", "MacOS", "x"), ["stay", mode], {
        stdin: "ignore",
        env: { READY: ready },
        extendEnv: true,
      }),
    );
    yield* waitFor(ready);
    return handle;
  });

/** `file`'s content once it exists, waiting up to 10 seconds; "(never)" if it doesn't appear. */
const waitFor = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (let tries = 0; tries < 100; tries += 1) {
      if (yield* fs.exists(file)) return yield* fs.readFileString(file);
      yield* Effect.sleep("100 millis");
    }
    return "(never)";
  }).pipe(Effect.orDie);
