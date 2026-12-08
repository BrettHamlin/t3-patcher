import {
  DEFAULT_PATCH_REPO,
  DEFAULT_REPO_URL,
  DuplicateRepo,
  FEED_URL,
  InvalidBranch,
  InvalidRepoUrl,
  PatchManifest,
  RepoNotFound,
  type Patch,
  type PatchRepo,
} from "@app/contracts";
import {
  addRepo,
  checkedRepos,
  enabledRepos,
  mergePatches,
  recordedFeeds,
  removeRepo,
  repoFeedUrl,
  repoName,
  toggleRepo,
} from "@app/repos";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const decodeManifest = Schema.decodeEffect(PatchManifest);

const patch = (id: string, title: string): Effect.Effect<Patch> =>
  decodeManifest({
    id,
    title,
    summary: `Summary for ${id}`,
    base: { version: "1.0.0", commit: "a".repeat(40) },
    checks: [],
    journeys: [{ name: "works", proves: "it works", run: "true" }],
  }).pipe(
    Effect.orDie,
    Effect.map((manifest) => ({ manifest, diff: `diff ${title}\n` })),
  );

const alice = { url: "https://github.com/alice/patches.git", branch: "dev", enabled: true } as const satisfies PatchRepo;
const bob = { url: "https://github.com/bob/patches", branch: "main", enabled: true } as const satisfies PatchRepo;

describe("patch repositories", () => {
  it.effect("adds repositories on, turns any of them off and on, and removes any, the default included", () =>
    Effect.gen(function* () {
      const added = yield* addRepo([DEFAULT_PATCH_REPO], { url: " https://github.com/alice/patches.git ", branch: " dev " });
      const withDefaultBranch = yield* addRepo(added, { url: "https://github.com/bob/patches", branch: "" });
      const defaultOff = yield* toggleRepo(withDefaultBranch, DEFAULT_REPO_URL);
      const defaultOn = yield* toggleRepo(defaultOff, DEFAULT_REPO_URL);
      const defaultRemoved = yield* removeRepo(defaultOn, "https://github.com/BrettHamlin/t3-patcher");
      expect({ added, withDefaultBranch, defaultOff, defaultOn, defaultRemoved }).toEqual({
        added: [DEFAULT_PATCH_REPO, alice],
        withDefaultBranch: [DEFAULT_PATCH_REPO, alice, bob],
        defaultOff: [{ ...DEFAULT_PATCH_REPO, enabled: false }, alice, bob],
        defaultOn: [DEFAULT_PATCH_REPO, alice, bob],
        defaultRemoved: [alice, bob],
      });
    }),
  );

  it.effect("refuses bad URLs and branches, a repository twice, and repositories that aren't listed", () =>
    Effect.gen(function* () {
      const failures = yield* Effect.all([
        Effect.flip(addRepo([], { url: "   ", branch: "" })),
        Effect.flip(addRepo([], { url: "https://example.com/a b", branch: "" })),
        Effect.flip(addRepo([], { url: "https://example.com/r.git", branch: "-bad" })),
        Effect.flip(addRepo([], { url: "https://example.com/r.git", branch: "a..b" })),
        Effect.flip(addRepo([DEFAULT_PATCH_REPO], { url: "https://github.com/bretthamlin/t3-patcher/", branch: "" })),
        Effect.flip(toggleRepo([], "https://example.com/none.git")),
        Effect.flip(removeRepo([alice], "https://example.com/none.git")),
        Effect.flip(checkedRepos([alice, { ...alice, url: "https://github.com/alice/patches", enabled: false }])),
      ]);
      expect(failures).toEqual([
        new InvalidRepoUrl(),
        new InvalidRepoUrl(),
        new InvalidBranch(),
        new InvalidBranch(),
        new DuplicateRepo({ url: "https://github.com/bretthamlin/t3-patcher/" }),
        new RepoNotFound({ url: "https://example.com/none.git" }),
        new RepoNotFound({ url: "https://example.com/none.git" }),
        new DuplicateRepo({ url: "https://github.com/alice/patches" }),
      ]);
    }),
  );

  it.effect("checks a saved list: trims each URL and branch and keeps the order and on/off", () =>
    Effect.gen(function* () {
      const checked = yield* checkedRepos([
        { url: " /local/patches.git ", branch: " ", enabled: false },
        { ...DEFAULT_PATCH_REPO, enabled: true },
      ]);
      expect(checked).toEqual([{ url: "/local/patches.git", branch: "main", enabled: false }, DEFAULT_PATCH_REPO]);
    }),
  );

  it("names repositories and lists the feed of each GitHub repository that's on, in order", () => {
    const repos: ReadonlyArray<PatchRepo> = [
      { url: "/local/bare/patches.git", branch: "main", enabled: true },
      { ...DEFAULT_PATCH_REPO, enabled: false },
      { url: "git@github.com:alice/custom-patches.git", branch: "release", enabled: true },
    ];
    expect({
      enabled: enabledRepos(repos),
      recorded: recordedFeeds([...repos, DEFAULT_PATCH_REPO]),
      byDefault: recordedFeeds([DEFAULT_PATCH_REPO]),
      none: recordedFeeds([{ ...DEFAULT_PATCH_REPO, enabled: false }]),
      ssh: repoFeedUrl({ url: "ssh://git@github.com/org/repo.git", branch: "v2", enabled: true }),
      local: repoFeedUrl({ url: "/tmp/repo.git", branch: "main", enabled: true }),
      names: [repoName(DEFAULT_REPO_URL), repoName("git@github.com:alice/custom-patches.git"), repoName("/tmp/repo.git")],
    }).toEqual({
      enabled: [
        { url: "/local/bare/patches.git", branch: "main", enabled: true },
        { url: "git@github.com:alice/custom-patches.git", branch: "release", enabled: true },
      ],
      recorded: ["https://raw.githubusercontent.com/alice/custom-patches/release/patches/index.json", FEED_URL],
      byDefault: [FEED_URL],
      none: [],
      ssh: "https://raw.githubusercontent.com/org/repo/v2/patches/index.json",
      local: undefined,
      names: ["BrettHamlin/t3-patcher", "alice/custom-patches", "/tmp/repo.git"],
    });
  });

  it.effect("merges the repositories' patches: the first repository's wins a name both have", () =>
    Effect.gen(function* () {
      const a1 = yield* patch("a", "first-a");
      const b1 = yield* patch("b", "first-b");
      const a2 = yield* patch("a", "second-a");
      const c2 = yield* patch("c", "second-c");
      expect(mergePatches([[b1, a1], [c2, a2]])).toEqual([a1, b1, c2]);
    }),
  );
});
