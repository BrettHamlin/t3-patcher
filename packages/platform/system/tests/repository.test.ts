import { PublishedPatches } from "@app/apply";
import { StepFailed } from "@app/contracts";
import { cloneName, gitPublishedPatches } from "@app/system";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { exists, git, read, temporary, write } from "./support/repo.ts";

const head = (folder: string) => git(folder, "rev-parse", "HEAD").pipe(Effect.map((sha) => sha.trim()));

/**
 * A published repository (bare, a stand-in for GitHub) with patches/ on main; the author's checkout of it at
 * `<root>/dev`; and the clone updates use, under `<root>/work/repos`.
 */
const published = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* temporary;
  const origin = path.join(root, "origin.git");
  const author = path.join(root, "author");
  const dev = path.join(root, "dev");
  const repos = path.join(root, "work", "repos");
  const clone = path.join(repos, cloneName(origin));
  yield* write(path.join(author, "patches", "a", "patch.json"), "{}\n");
  yield* git(author, "init", "--quiet", "--initial-branch=main");
  yield* git(author, "add", "-A");
  yield* git(author, "commit", "--quiet", "-m", "one");
  yield* git(root, "clone", "--quiet", "--bare", author, origin);
  yield* git(author, "remote", "add", "origin", origin);
  yield* git(root, "clone", "--quiet", origin, dev);
  const service = yield* PublishedPatches.useSync((each) => each).pipe(
    Effect.provide(gitPublishedPatches({ root: repos }).pipe(Layer.provide(NodeServices.layer))),
  );
  const repo = { url: origin, branch: "main", enabled: true };
  /** A new commit on origin's main, changing patch a. */
  const publish = (text: string) =>
    Effect.gen(function* () {
      yield* write(path.join(author, "patches", "a", "patch.json"), `${text}\n`);
      yield* git(author, "commit", "--quiet", "-am", text);
      yield* git(author, "push", "--quiet", "origin", "main");
      return yield* head(author);
    });
  const patchA = path.join(clone, "patches", "a", "patch.json");
  return { root, origin, author, dev, repos, clone, repo, service, publish, patchA, first: yield* head(author) };
});

describe("gitPublishedPatches", () => {
  it.live("clones origin the first time, then fast-forwards, and says when it's up to date", () =>
    Effect.gen(function* () {
      const { origin, clone, repo, service, publish, patchA, first } = yield* published;
      const folder = service.folder(repo);
      const cloned = yield* service.sync(repo);
      const same = yield* service.sync(repo);
      const second = yield* publish('{"v":2}');
      const moved = yield* service.sync(repo);
      expect([folder, cloned, same, moved, yield* read(patchA)]).toEqual([
        `${clone}/patches`,
        { url: origin, from: null, to: first, reset: false },
        { url: origin, from: first, to: first, reset: false },
        { url: origin, from: first, to: second, reset: false },
        '{"v":2}\n',
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("never minds the author's checkout: another branch, local changes or local commits", () =>
    Effect.gen(function* () {
      const { origin, dev, repo, service, publish, patchA, first } = yield* published;
      yield* service.sync(repo);
      yield* git(dev, "checkout", "--quiet", "-b", "feature");
      yield* write(`${dev}/patches/a/patch.json`, '{"draft":true}\n');
      yield* git(dev, "commit", "--quiet", "-am", "local");
      yield* write(`${dev}/patches/a/patch.json`, '{"uncommitted":true}\n');
      const second = yield* publish('{"v":2}');
      expect([yield* service.sync(repo), yield* read(patchA)]).toEqual([
        { url: origin, from: first, to: second, reset: false },
        '{"v":2}\n',
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("resets a clone that can't fast-forward, or was changed, to the published branch", () =>
    Effect.gen(function* () {
      const { origin, clone, repo, service, publish, patchA } = yield* published;
      yield* service.sync(repo);
      yield* write(patchA, '{"edited":true}\n');
      yield* git(clone, "commit", "--quiet", "-am", "edited in the clone");
      const edited = yield* head(clone);
      const second = yield* publish('{"v":2}');
      const diverged = yield* service.sync(repo);
      yield* write(patchA, '{"uncommitted":true}\n');
      yield* write(`${clone}/stray.txt`, "stray\n");
      const changed = yield* service.sync(repo);
      expect([diverged, changed, yield* read(patchA), yield* exists(`${clone}/stray.txt`)]).toEqual([
        { url: origin, from: edited, to: second, reset: true },
        { url: origin, from: second, to: second, reset: true },
        '{"v":2}\n',
        false,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("resets a clone that is ahead of the published branch, though a fast-forward would succeed", () =>
    Effect.gen(function* () {
      const { origin, clone, repo, service, patchA, first } = yield* published;
      yield* service.sync(repo);
      yield* write(patchA, '{"ahead":true}\n');
      yield* git(clone, "commit", "--quiet", "-am", "ahead in the clone");
      const ahead = yield* head(clone);
      expect([yield* service.sync(repo), yield* head(clone), yield* read(patchA)]).toEqual([
        { url: origin, from: ahead, to: first, reset: true },
        first,
        "{}\n",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("keeps each repository in its own clone, on the branch it names", () =>
    Effect.gen(function* () {
      const { root, origin, author, repos, clone, repo, service, first } = yield* published;
      yield* git(author, "checkout", "--quiet", "-b", "dev");
      yield* write(`${author}/patches/b/patch.json`, "{}\n");
      yield* git(author, "add", "-A");
      yield* git(author, "commit", "--quiet", "-m", "b on dev");
      const devHead = yield* head(author);
      const other = `${root}/other.git`;
      yield* git(root, "clone", "--quiet", "--bare", author, other);
      const otherRepo = { url: other, branch: "dev", enabled: true };
      const syncs = [yield* service.sync(repo), yield* service.sync(otherRepo)];
      expect({
        syncs,
        folders: [service.folder(repo), service.folder(otherRepo)],
        b: [yield* exists(`${clone}/patches/b/patch.json`), yield* exists(`${repos}/${cloneName(other)}/patches/b/patch.json`)],
        distinct: cloneName(origin) !== cloneName(other),
      }).toEqual({
        syncs: [
          { url: origin, from: null, to: first, reset: false },
          { url: other, from: null, to: devHead, reset: false },
        ],
        folders: [`${clone}/patches`, `${repos}/${cloneName(other)}/patches`],
        b: [false, true],
        distinct: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

  it.live("fails, leaving no clone, when the repository can't be reached", () =>
    Effect.gen(function* () {
      const { root, repos, service } = yield* published;
      const missing = { url: `${root}/missing.git`, branch: "main", enabled: true };
      const failure = yield* Effect.flip(service.sync(missing));
      expect([failure, yield* exists(`${repos}/${cloneName(missing.url)}`)]).toEqual([
        new StepFailed({
          reason: `git clone failed in ${repos} (exit 128): fatal: repository '${missing.url}' does not exist`,
        }),
        false,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
});
