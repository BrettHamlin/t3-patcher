// Random sequences of adds, toggles and removals, checked step by step against a model of the spec. Seeded, so a
// failure prints a seed and steps that reproduce it; no library.
import {
  DEFAULT_PATCH_REPO,
  type DuplicateRepo,
  type InvalidBranch,
  type InvalidRepoUrl,
  type PatchRepo,
  type RepoNotFound,
} from "@app/contracts";
import { addRepo, enabledRepos, removeRepo, toggleRepo } from "@app/repos";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

const generator = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

type Operation = "add" | "toggle" | "remove";

const POOL = [
  { url: DEFAULT_PATCH_REPO.url, branch: "" },
  { url: "https://github.com/alice/patches.git", branch: "main" },
  { url: "https://github.com/bob/patches.git", branch: "dev" },
  { url: "/local/carol/patches.git", branch: "release" },
] as const;

/**
 * The spec: a repository not in the list is added last, on (a blank branch is main); one already there is left as it
 * is. Toggling flips one that's there; removing takes it out, the default included. Asking for one that isn't there
 * changes nothing.
 */
const model = (
  current: ReadonlyArray<PatchRepo>,
  operation: Operation,
  target: { readonly url: string; readonly branch: string },
): ReadonlyArray<PatchRepo> => {
  const exists = current.some((repo) => repo.url === target.url);
  switch (operation) {
    case "add":
      return exists ? current : [...current, { url: target.url, branch: target.branch === "" ? "main" : target.branch, enabled: true }];
    case "toggle":
      return current.map((repo) => (repo.url === target.url ? { ...repo, enabled: !repo.enabled } : repo));
    case "remove":
      return current.filter((repo) => repo.url !== target.url);
  }
};

const PROPERTY_TEST_TIMEOUT_MS = 30_000;

it.effect("matches the model over 200 random sequences, and updates pull exactly the repositories that are on", () =>
  Effect.gen(function* () {
    const operations: ReadonlyArray<Operation> = ["add", "toggle", "remove"];
    for (let seed = 1; seed <= 200; seed += 1) {
      const random = generator(seed);
      let actual: ReadonlyArray<PatchRepo> = [DEFAULT_PATCH_REPO];
      let expected: ReadonlyArray<PatchRepo> = [DEFAULT_PATCH_REPO];
      const steps: Array<string> = [];
      for (let step = 0; step < 30; step += 1) {
        const operation = operations[Math.floor(random() * operations.length)];
        const target = POOL[Math.floor(random() * POOL.length)];
        if (operation === undefined || target === undefined) return yield* Effect.die("nothing chosen");
        steps.push(`${operation} ${target.url}`);
        const changed: Effect.Effect<
          ReadonlyArray<PatchRepo>,
          InvalidRepoUrl | InvalidBranch | DuplicateRepo | RepoNotFound
        > =
          operation === "add"
            ? addRepo(actual, target)
            : operation === "toggle"
              ? toggleRepo(actual, target.url)
              : removeRepo(actual, target.url);
        const before = actual;
        actual = yield* changed.pipe(Effect.orElseSucceed(() => before));
        expected = model(expected, operation, target);
        expect(
          { list: actual, pulled: enabledRepos(actual) },
          `seed ${seed}: ${steps.join(", ")}`,
        ).toEqual({ list: expected, pulled: expected.filter((repo) => repo.enabled) });
      }
    }
  }),
  PROPERTY_TEST_TIMEOUT_MS,
);
