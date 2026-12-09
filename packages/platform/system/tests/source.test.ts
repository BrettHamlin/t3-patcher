import { Source } from "@app/apply";
import { StepFailed } from "@app/contracts";
import { gitSource } from "@app/system";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { applyElsewhere, exists, git, PATCHED, PROCESS_TEST_TIMEOUT_MS, read, sh, temporary, upstream, V11, write } from "./support/repo.ts";

/** A temporary folder with the upstream repository, and a Source over it with its work folder in `<root>/work`. */
const setup = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* temporary;
  const repo = yield* upstream(root);
  const work = path.join(root, "work");
  const layer = gitSource({ work, repository: repo.folder }).pipe(Layer.provide(NodeServices.layer));
  const source = yield* Source.useSync((service) => service).pipe(Effect.provide(layer));
  return { root, repo, work, source, join: (...parts: ReadonlyArray<string>) => path.join(...parts) };
});

const status = (folder: string) => sh(folder, "git", ["status", "--porcelain", "--untracked-files=all"]);

describe("gitSource", () => {
  it.live("opens a tag, applies a clean diff and commits it as a diff that reapplies", () =>
    Effect.gen(function* () {
      const { root, repo, work, source, join } = yield* setup;
      const workspace = yield* source.open("v1.1.0", "main");
      const conflicts = yield* workspace.apply(repo.clean);
      const diff = yield* workspace.commit("other");
      expect({ path: workspace.path, base: workspace.base, conflicts, diff }).toEqual({
        path: join(work, "slots", "main"),
        base: repo.v11,
        conflicts: [],
        diff: repo.clean,
      });
      expect(yield* applyElsewhere(join(root, "check"), repo.folder, "v1.1.0", diff, "other.txt")).toBe("left\nchanged\n");
      expect(yield* status(workspace.path)).toBe("");
      const head = (yield* sh(workspace.path, "git", ["rev-parse", "HEAD"])).trim();
      const kept = yield* sh(join(work, "upstream.git"), "git", ["rev-parse", `refs/t3-patcher/kept/${head}`]);
      expect(kept.trim()).toBe(head);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("leaves conflict markers with nothing unmerged in the index, then commits the resolution", () =>
    Effect.gen(function* () {
      const { root, repo, source, join } = yield* setup;
      const workspace = yield* source.open("v1.1.0", "main");
      const a = join(workspace.path, "a.txt");
      const applied = yield* workspace.apply(repo.conflicting);
      expect(applied).toEqual(["a.txt"]);
      expect(yield* read(a)).toBe("one\n<<<<<<< ours\ntwo upstream\n=======\ntwo patched\n>>>>>>> theirs\nthree\n");
      expect(yield* sh(workspace.path, "git", ["ls-files", "--unmerged"])).toBe("");
      expect(yield* status(workspace.path)).toBe(" M a.txt\n?? new.txt\n");
      expect(yield* workspace.conflicts).toEqual(["a.txt"]);

      yield* write(a, "one\ntwo upstream, patched\nthree\n");
      expect(yield* workspace.conflicts).toEqual([]);
      const diff = yield* workspace.commit("resolved");
      expect(yield* status(workspace.path)).toBe("");
      expect(yield* applyElsewhere(join(root, "check-a"), repo.folder, "v1.1.0", diff, "a.txt")).toBe(
        "one\ntwo upstream, patched\nthree\n",
      );
      expect(yield* applyElsewhere(join(root, "check-new"), repo.folder, "v1.1.0", diff, "new.txt")).toBe("new\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("falls back to .rej files when the repository lacks the diff's base blobs", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const unknown = repo.conflicting.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/gm, `index ${"1".repeat(40)}..${"2".repeat(40)}`);
      const workspace = yield* source.open("v1.1.0", "main");
      expect(yield* workspace.apply(unknown)).toEqual(["a.txt"]);
      expect(yield* workspace.conflicts).toEqual(["a.txt"]);
      expect(yield* status(workspace.path)).toBe("?? a.txt.rej\n?? new.txt\n");
      expect({ a: yield* read(join(workspace.path, "a.txt")), added: yield* read(join(workspace.path, "new.txt")) }).toEqual({
        a: V11,
        added: "new\n",
      });

      yield* write(join(workspace.path, "a.txt"), PATCHED);
      expect(yield* workspace.conflicts).toEqual(["a.txt"]);
      const diff = yield* workspace.commit("by hand");
      expect(yield* status(workspace.path)).toBe("");
      expect(yield* exists(join(workspace.path, "a.txt.rej"))).toBe(false);
      expect(diff.split("\n").filter((line) => line.startsWith("diff --git"))).toEqual([
        "diff --git a/a.txt b/a.txt",
        "diff --git a/new.txt b/new.txt",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("pending is the uncommitted changes, new files included, and empty when there are none", () =>
    Effect.gen(function* () {
      const { repo, source } = yield* setup;
      const workspace = yield* source.open("v1.0.0", "main");
      const none = yield* workspace.pending;
      expect(yield* workspace.apply(repo.conflicting)).toEqual([]);
      expect({ none, some: yield* workspace.pending }).toEqual({ none: "", some: repo.conflicting });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("existing returns the slot as it is, with the base it was opened at and the version it was marked for", () =>
    Effect.gen(function* () {
      const { repo, work, source, join } = yield* setup;
      expect(yield* Effect.flip(source.existing("main"))).toEqual(
        new StepFailed({ reason: "no workspace main; open it first" }),
      );
      const opened = yield* source.open("v1.0.0", "main");
      yield* opened.apply(repo.clean);
      yield* opened.commit("one");
      yield* opened.markReady("1.0.0");
      yield* write(join(opened.path, "draft.txt"), "draft\n");
      const { workspace: again, version } = yield* source.existing("main");
      expect({ path: again.path, base: again.base, version, pending: yield* again.pending }).toEqual({
        path: join(work, "slots", "main"),
        base: repo.v1,
        version: "1.0.0",
        pending: [
          "diff --git a/draft.txt b/draft.txt",
          "new file mode 100644",
          "index 0000000000000000000000000000000000000000..f3d43775e65ac68c0589a8961c9e665ee8436944",
          "--- /dev/null",
          "+++ b/draft.txt",
          "@@ -0,0 +1 @@",
          "+draft",
          "",
        ].join("\n"),
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("existing fails until the slot is marked ready, and again once it's reopened or its HEAD moves", () =>
    Effect.gen(function* () {
      const { repo, source } = yield* setup;
      const notReady = new StepFailed({ reason: "workspace main isn't ready: open it again" });
      const opened = yield* source.open("v1.0.0", "main");
      const before = yield* Effect.flip(source.existing("main"));
      yield* opened.markReady("1.0.0");
      const marked = (yield* source.existing("main")).version;
      yield* opened.apply(repo.clean);
      yield* opened.commit("moved");
      const moved = yield* Effect.flip(source.existing("main"));
      yield* opened.markReady("1.0.0");
      yield* source.open("v1.1.0", "main");
      const reopened = yield* Effect.flip(source.existing("main"));
      expect({ before, marked, moved, reopened }).toEqual({ before: notReady, marked: "1.0.0", moved: notReady, reopened: notReady });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("writes a .rej for a file deleted upstream, even when base blobs are missing", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      yield* git(repo.folder, "rm", "--quiet", "other.txt");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v1.2.0");
      yield* git(repo.folder, "tag", "v1.2.0");
      const unknown = (repo.conflicting + repo.clean).replace(
        /^index [0-9a-f]+\.\.[0-9a-f]+/gm,
        `index ${"1".repeat(40)}..${"2".repeat(40)}`,
      );
      const workspace = yield* source.open("v1.2.0", "main");
      expect(yield* workspace.apply(unknown)).toEqual(["a.txt", "other.txt"]);
      expect(yield* workspace.conflicts).toEqual(["a.txt", "other.txt"]);
      expect(yield* exists(join(workspace.path, "other.txt"))).toBe(false);
      expect(yield* read(join(workspace.path, "other.txt.rej"))).toBe(
        repo.clean.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/gm, `index ${"1".repeat(40)}..${"2".repeat(40)}`),
      );
      expect(yield* read(join(workspace.path, "new.txt"))).toBe("new\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("still three-way merges other files when upstream deleted a patched file in a removed subdirectory", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      yield* write(join(repo.folder, "sub", "gone.txt"), "alpha\nbeta\n");
      yield* git(repo.folder, "add", "sub/gone.txt");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v1.1.1");
      yield* git(repo.folder, "tag", "v1.1.1");
      yield* write(join(repo.folder, "sub", "gone.txt"), "alpha\nbeta patched\n");
      yield* git(repo.folder, "add", "sub/gone.txt");
      const goneDiff = yield* git(repo.folder, "diff", "--cached", "--binary", "--full-index", "HEAD");
      yield* write(join(repo.folder, "a.txt"), PATCHED);
      yield* write(join(repo.folder, "new.txt"), "new\n");
      yield* git(repo.folder, "add", "-A");
      const multi = yield* git(repo.folder, "diff", "--cached", "--binary", "--full-index", "HEAD");
      yield* git(repo.folder, "reset", "--quiet", "--hard");
      yield* git(repo.folder, "clean", "-fdq");

      yield* write(join(repo.folder, "a.txt"), "one\ntwo newer upstream\nthree\n");
      yield* git(repo.folder, "add", "a.txt");
      yield* git(repo.folder, "rm", "--quiet", "sub/gone.txt");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v1.2.0");
      yield* git(repo.folder, "tag", "v1.2.0");

      const workspace = yield* source.open("v1.2.0", "main");
      expect(yield* workspace.apply(multi)).toEqual(["a.txt", "sub/gone.txt"]);
      expect(yield* workspace.conflicts).toEqual(["a.txt", "sub/gone.txt"]);
      expect(yield* sh(workspace.path, "git", ["ls-files", "--unmerged"])).toBe("");
      // a.txt got a real three-way merge with conflict markers, not a .rej fallback.
      expect(yield* read(join(workspace.path, "a.txt"))).toBe(
        "one\n<<<<<<< ours\ntwo newer upstream\n=======\ntwo patched\n>>>>>>> theirs\nthree\n",
      );
      expect(yield* exists(join(workspace.path, "a.txt.rej"))).toBe(false);
      expect(yield* read(join(workspace.path, "new.txt"))).toBe("new\n");
      expect(yield* exists(join(workspace.path, "sub", "gone.txt"))).toBe(false);
      expect(yield* read(join(workspace.path, "sub", "gone.txt.rej"))).toBe(goneDiff);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("three-way merges when upstream already added a file the patch also adds", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      yield* write(join(repo.folder, "new.txt"), "from upstream\n");
      yield* git(repo.folder, "add", "new.txt");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v1.2.0");
      yield* git(repo.folder, "tag", "v1.2.0");

      const workspace = yield* source.open("v1.2.0", "main");
      expect(yield* workspace.apply(repo.conflicting)).toEqual(["a.txt", "new.txt"]);
      expect(yield* workspace.conflicts).toEqual(["a.txt", "new.txt"]);
      expect(yield* read(join(workspace.path, "a.txt"))).toBe(
        "one\n<<<<<<< ours\ntwo upstream\n=======\ntwo patched\n>>>>>>> theirs\nthree\n",
      );
      expect(yield* read(join(workspace.path, "new.txt"))).toBe(
        "<<<<<<< ours\nfrom upstream\n=======\nnew\n>>>>>>> theirs\n",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("writes a .rej when the patch deletes a file that upstream modified", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      yield* git(repo.folder, "checkout", "--quiet", "v1.0.0");
      yield* git(repo.folder, "rm", "--quiet", "a.txt");
      const removeA = yield* git(repo.folder, "diff", "--cached", "--binary", "--full-index", "HEAD");
      yield* git(repo.folder, "reset", "--quiet", "--hard");
      yield* git(repo.folder, "checkout", "--quiet", "main");

      const workspace = yield* source.open("v1.1.0", "main");
      expect(yield* workspace.apply(removeA)).toEqual(["a.txt"]);
      expect(yield* workspace.conflicts).toEqual(["a.txt"]);
      expect(yield* sh(workspace.path, "git", ["ls-files", "--unmerged"])).toBe("");
      expect(yield* read(join(workspace.path, "a.txt.rej"))).toBe(removeA);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("fails when the diff itself is malformed", () =>
    Effect.gen(function* () {
      const { source } = yield* setup;
      const workspace = yield* source.open("v1.1.0", "main");
      expect(yield* Effect.flip(workspace.apply("not a valid diff at all\n"))).toEqual(
        new StepFailed({ reason: 'the diff doesn\'t apply: error: No valid patches in input (allow with "--allow-empty")' }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("fails, naming the files, when a three-way merge leaves a conflict with no markers to resolve", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const data = join(repo.folder, "data.bin");
      yield* write(data, "head\0base\n");
      yield* git(repo.folder, "add", "data.bin");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v2.0.0");
      yield* write(data, "head\0patched\n");
      const diff = yield* git(repo.folder, "diff", "--binary", "--full-index", "HEAD");
      yield* write(data, "head\0upstream\n");
      yield* git(repo.folder, "commit", "--quiet", "-am", "v2.1.0");
      yield* git(repo.folder, "tag", "v2.1.0");
      const workspace = yield* source.open("v2.1.0", "main");
      expect(yield* Effect.flip(workspace.apply(diff))).toEqual(
        new StepFailed({ reason: "can't merge data.bin (binary or no text conflict); change the patch by hand" }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("reopening a slot resets and cleans it but keeps ignored files", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const first = yield* source.open("v1.0.0", "main");
      yield* write(join(first.path, "ignored", "kept.txt"), "kept\n");
      yield* write(join(first.path, "stray.txt"), "stray\n");
      yield* first.apply(repo.conflicting);
      yield* first.commit("patched");
      yield* write(join(first.path, "other.txt"), "edited\n");
      const second = yield* source.open("v1.1.0", "main");
      expect({
        path: second.path === first.path,
        base: second.base,
        ignored: yield* read(join(second.path, "ignored", "kept.txt")),
        stray: yield* exists(join(second.path, "stray.txt")),
        a: yield* read(join(second.path, "a.txt")),
        status: yield* status(second.path),
      }).toEqual({ path: true, base: repo.v11, ignored: "kept\n", stray: false, a: V11, status: "" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("fetches tags made upstream since the mirror was cloned", () =>
    Effect.gen(function* () {
      const { repo, source } = yield* setup;
      yield* source.open("v1.0.0", "main");
      yield* sh(repo.folder, "git", ["tag", "v1.2.0", repo.v1]);
      const later = yield* source.open("v1.2.0", "other");
      expect(later.base).toBe(repo.v1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("reuses a tag already in the mirror without fetching from origin", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const first = yield* source.open("v1.0.0", "main");
      yield* sh(repo.folder, "rm", ["-rf", repo.folder]);
      const cached = yield* source.open("v1.1.0", "other");
      const again = yield* source.open("v1.0.0", "main");
      expect({
        cachedBase: cached.base,
        againBase: again.base,
        samePath: again.path === first.path,
        a: yield* read(join(cached.path, "a.txt")),
      }).toEqual({
        cachedBase: repo.v11,
        againBase: repo.v1,
        samePath: true,
        a: V11,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("fails with a readable reason when the tag doesn't exist", () =>
    Effect.gen(function* () {
      const { repo, source } = yield* setup;
      expect(yield* Effect.flip(source.open("v9.9.9", "main"))).toEqual(
        new StepFailed({ reason: `no tag v9.9.9 in ${repo.folder}` }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("auto-merges non-overlapping JSON object conflicts deterministically and keeps true key conflicts", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const catalog = join(repo.folder, "en.json");
      const baseJson = `${JSON.stringify({ a: "one", b: "two" }, null, 2)}\n`;
      yield* write(catalog, baseJson);
      yield* git(repo.folder, "add", "en.json");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v3.0.0");
      yield* git(repo.folder, "tag", "v3.0.0");

      // Patch adds key "c" at the end (adjacent to upstream's new key "d", causing a git textual conflict).
      yield* write(catalog, `${JSON.stringify({ a: "one", b: "two", c: "patch" }, null, 2)}\n`);
      const patchAddC = yield* git(repo.folder, "diff", "--binary", "--full-index", "HEAD");
      // Patch also modifies key "b" (will truly conflict with upstream modifying "b").
      yield* write(catalog, `${JSON.stringify({ a: "one", b: "two-patch", c: "patch" }, null, 2)}\n`);
      const patchConflictB = yield* git(repo.folder, "diff", "--binary", "--full-index", "HEAD");
      yield* git(repo.folder, "reset", "--quiet", "--hard");

      // Upstream adds key "d" and modifies "b".
      yield* write(catalog, `${JSON.stringify({ a: "one", b: "two-upstream", d: "upstream" }, null, 2)}\n`);
      yield* git(repo.folder, "add", "en.json");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v3.1.0");
      yield* git(repo.folder, "tag", "v3.1.0");

      const workspace = yield* source.open("v3.1.0", "json-clean");
      const cleanConflicts = yield* workspace.apply(patchAddC);
      const mergedText = yield* read(join(workspace.path, "en.json"));
      const expectedMerged = `${JSON.stringify({ a: "one", b: "two-upstream", c: "patch", d: "upstream" }, null, 2)}\n`;

      const conflictingWs = yield* source.open("v3.1.0", "json-conflict");
      const trueConflicts = yield* conflictingWs.apply(patchConflictB);

      expect({ cleanConflicts, mergedText, trueConflicts }).toEqual({
        cleanConflicts: [],
        mergedText: expectedMerged,
        trueConflicts: ["en.json"],
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("auto-merges a JSON conflict when TMPDIR is inside a git repository", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const catalog = join(repo.folder, "en.json");
      yield* write(catalog, `${JSON.stringify({ a: "one", b: "two" }, null, 2)}\n`);
      yield* git(repo.folder, "add", "en.json");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v3.0.0");
      yield* git(repo.folder, "tag", "v3.0.0");
      yield* write(catalog, `${JSON.stringify({ a: "one", b: "two", c: "patch" }, null, 2)}\n`);
      const patchAddC = yield* git(repo.folder, "diff", "--binary", "--full-index", "HEAD");
      yield* git(repo.folder, "reset", "--quiet", "--hard");
      yield* write(catalog, `${JSON.stringify({ a: "one", b: "two", d: "upstream" }, null, 2)}\n`);
      yield* git(repo.folder, "add", "en.json");
      yield* git(repo.folder, "commit", "--quiet", "-m", "v3.1.0");
      yield* git(repo.folder, "tag", "v3.1.0");

      const scratch = join(repo.folder, ".scratch");
      yield* write(join(scratch, ".keep"), "");
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("TMPDIR", scratch)),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const workspace = yield* source.open("v3.1.0", "json-nested-tmp");
      const conflicts = yield* workspace.apply(patchAddC);
      expect({ conflicts, merged: yield* read(join(workspace.path, "en.json")) }).toEqual({
        conflicts: [],
        merged: `${JSON.stringify({ a: "one", b: "two", c: "patch", d: "upstream" }, null, 2)}\n`,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("caches resolved rebases by HEAD and diff so re-applying the same conflict skips resolution", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const first = yield* source.open("v1.1.0", "cached");
      const firstConflicts = yield* first.apply(repo.conflicting);
      yield* write(join(first.path, "a.txt"), "one\ntwo cached\nthree\n");
      const firstDiff = yield* first.commit("resolved");

      const second = yield* source.open("v1.1.0", "cached");
      const secondConflicts = yield* second.apply(repo.conflicting);
      const secondDiff = yield* second.commit("replayed");
      const content = yield* read(join(second.path, "a.txt"));

      expect({ firstConflicts, secondConflicts, sameDiff: secondDiff === firstDiff, content }).toEqual({
        firstConflicts: ["a.txt"],
        secondConflicts: [],
        sameDiff: true,
        content: "one\ntwo cached\nthree\n",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("saves and restores a verified built artifact keyed by HEAD and verification key", () =>
    Effect.gen(function* () {
      const { repo, source, join } = yield* setup;
      const ws = yield* source.open("v1.1.0", "verified");
      yield* ws.apply(repo.clean);
      yield* ws.commit("other");
      const built = join(ws.path, "release", "Demo.app");
      const payload = join(built, "Contents", "Info.plist");
      yield* write(payload, "<plist>v1.1.0</plist>\n");

      const beforeSave = yield* ws.restoreVerified?.("k1", built) ?? Effect.undefined;
      yield* ws.saveVerified?.("k1", built) ?? Effect.void;
      yield* sh(ws.path, "rm", ["-rf", built]);

      const missOtherKey = yield* ws.restoreVerified?.("k2", built) ?? Effect.undefined;
      const hitSameKey = yield* ws.restoreVerified?.("k1", built) ?? Effect.undefined;
      const restored = yield* read(payload);

      expect({
        beforeSave,
        missOtherKey,
        hit: hitSameKey !== undefined && hitSameKey.length === 12,
        restored,
      }).toEqual({
        beforeSave: undefined,
        missOtherKey: undefined,
        hit: true,
        restored: "<plist>v1.1.0</plist>\n",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);

  it.live("caches individual journey results keyed by tree, verification key, and journey id", () =>
    Effect.gen(function* () {
      const { repo, source } = yield* setup;
      const ws = yield* source.open("v1.1.0", "journey-cache");
      yield* ws.apply(repo.clean);
      yield* ws.commit("other");

      const beforeSave = yield* ws.checkJourneyCache?.("k1", "a:j1") ?? Effect.undefined;
      yield* ws.saveJourneyCache?.("k1", "a:j1") ?? Effect.void;

      const missOtherKey = yield* ws.checkJourneyCache?.("k2", "a:j1") ?? Effect.undefined;
      const missOtherJourney = yield* ws.checkJourneyCache?.("k1", "a:j2") ?? Effect.undefined;
      const hitSame = yield* ws.checkJourneyCache?.("k1", "a:j1") ?? Effect.undefined;

      expect({
        beforeSave,
        missOtherKey,
        missOtherJourney,
        hit: hitSame !== undefined && hitSame.length === 12,
      }).toEqual({
        beforeSave: undefined,
        missOtherKey: undefined,
        missOtherJourney: undefined,
        hit: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), PROCESS_TEST_TIMEOUT_MS);
});
