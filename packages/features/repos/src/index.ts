import {
  DuplicateRepo,
  FEED_BRANCH,
  InvalidBranch,
  InvalidRepoUrl,
  type Patch,
  type PatchRepo,
  RepoNotFound,
} from "@app/contracts";
import * as Effect from "effect/Effect";

const GITHUB = /^(?:https?:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const GITLAB = /^(?:https?:\/\/gitlab\.com\/|(?:ssh:\/\/)?git@gitlab\.com[:/])([^\s]+?)(?:\.git)?\/?$/i;

/** The ways git may reach a patch repository: https, ssh (either form), file, or a local path. No remote helpers. */
const TRANSPORT = /^(?:https:\/\/[^/]|ssh:\/\/[^/]|file:\/\/\/|\/[^/]|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^/:])/;

/** A repository URL as given: trimmed, no spaces, and one git reaches over https, ssh, file or a local path. */
export const parseRepoUrl = (raw: string): Effect.Effect<string, InvalidRepoUrl> => {
  const url = raw.trim();
  return /\s/.test(url) || !TRANSPORT.test(url) ? Effect.fail(new InvalidRepoUrl()) : Effect.succeed(url);
};

/** Whether `branch` is a valid git branch name, by git's ref-name rules (`git check-ref-format --branch`). */
export const isBranchName = (branch: string): boolean =>
  branch !== "" &&
  branch !== "@" &&
  !branch.startsWith("-") &&
  !branch.startsWith("/") &&
  !branch.endsWith("/") &&
  !branch.endsWith(".") &&
  !branch.includes("..") &&
  !branch.includes("//") &&
  !branch.includes("@{") &&
  // What git forbids in a ref name: controls, space and DEL, and ~^:?*[\
  !Array.from({ length: branch.length }, (_, at) => branch.charCodeAt(at)).some((code) => code <= 0x20 || code === 0x7f) &&
  !/[~^:?*[\\]/.test(branch) &&
  branch.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));

/** A branch name as given (blank means the default branch), valid by git's ref-name rules. */
export const parseBranch = (raw: string): Effect.Effect<string, InvalidBranch> => {
  const trimmed = raw.trim();
  const branch = trimmed === "" ? FEED_BRANCH : trimmed;
  return isBranchName(branch) ? Effect.succeed(branch) : Effect.fail(new InvalidBranch());
};

/** An explicit feed URL as given: https, a host name (with an optional port), a path, and no spaces. */
export const parseFeedUrl = (raw: string): Effect.Effect<string, InvalidRepoUrl> => {
  const feed = raw.trim();
  const valid = /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::\d{1,5})?\/\S*$/;
  return valid.test(feed) ? Effect.succeed(feed) : Effect.fail(new InvalidRepoUrl());
};

/** The URL two spellings of one repository share: without trailing slashes or ".git", in lowercase. */
const canonical = (url: string): string =>
  url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();

/** Whether two URLs name the same repository, as far as a list of repositories goes (so one isn't added twice). */
export const sameRepo = (a: string, b: string): boolean => canonical(a) === canonical(b);

/** A GitHub or GitLab repository's host, owner and name, in lowercase as those hosts treat them; undefined elsewhere. */
const hostedName = (url: string): string | undefined => {
  const github = GITHUB.exec(url.trim());
  if (github !== null) return `github:${(github[1] ?? "").toLowerCase()}/${(github[2] ?? "").toLowerCase()}`;
  const gitlab = GITLAB.exec(url.trim());
  return gitlab === null ? undefined : `gitlab:${(gitlab[1] ?? "").toLowerCase()}`;
};

/**
 * Whether two URLs name exactly the same repository, for trusting its code: as given, but for a trailing slash, and
 * GitHub's and GitLab's owner and name, which those hosts treat alike in any case and with or without ".git".
 */
export const sameSource = (a: string, b: string): boolean => {
  const [ha, hb] = [hostedName(a), hostedName(b)];
  return ha !== undefined || hb !== undefined ? ha === hb : a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");
};

/** Add a repository, on, last; fails if the URL or branch isn't valid or the repository is already in the list. */
export const addRepo = (
  repos: ReadonlyArray<PatchRepo>,
  input: { readonly url: string; readonly branch: string; readonly feed?: string },
): Effect.Effect<ReadonlyArray<PatchRepo>, InvalidRepoUrl | InvalidBranch | DuplicateRepo> =>
  Effect.gen(function* () {
    const url = yield* parseRepoUrl(input.url);
    const branch = yield* parseBranch(input.branch);
    const given = input.feed?.trim() ?? "";
    const feed = given === "" ? undefined : yield* parseFeedUrl(given);
    if (repos.some((repo) => sameRepo(repo.url, url))) return yield* new DuplicateRepo({ url });
    return [...repos, { url, branch, enabled: true, ...(feed === undefined ? {} : { feed }) }];
  });

const named = (
  repos: ReadonlyArray<PatchRepo>,
  raw: string,
): Effect.Effect<string, InvalidRepoUrl | RepoNotFound> =>
  Effect.gen(function* () {
    const url = yield* parseRepoUrl(raw);
    const found = repos.find((repo) => sameRepo(repo.url, url));
    if (found === undefined) return yield* new RepoNotFound({ url });
    return found.url;
  });

/** Turn the repository named `url` on if it's off, off if it's on. */
export const toggleRepo = (
  repos: ReadonlyArray<PatchRepo>,
  url: string,
): Effect.Effect<ReadonlyArray<PatchRepo>, InvalidRepoUrl | RepoNotFound> =>
  Effect.map(named(repos, url), (found) =>
    repos.map((repo) => (repo.url === found ? { ...repo, enabled: !repo.enabled } : repo)),
  );

/** Take the repository named `url` out of the list; any repository can go, the default included. */
export const removeRepo = (
  repos: ReadonlyArray<PatchRepo>,
  url: string,
): Effect.Effect<ReadonlyArray<PatchRepo>, InvalidRepoUrl | RepoNotFound> =>
  Effect.map(named(repos, url), (found) => repos.filter((repo) => repo.url !== found));

/** A whole list as the window saves it, checked: every URL and branch valid, and no repository twice. */
export const checkedRepos = (
  repos: ReadonlyArray<PatchRepo>,
): Effect.Effect<ReadonlyArray<PatchRepo>, InvalidRepoUrl | InvalidBranch | DuplicateRepo> =>
  Effect.gen(function* () {
    const kept: Array<PatchRepo> = [];
    for (const repo of repos) {
      const url = yield* parseRepoUrl(repo.url);
      const branch = yield* parseBranch(repo.branch);
      if (repo.feed !== undefined) yield* parseFeedUrl(repo.feed);
      if (kept.some((each) => sameRepo(each.url, url))) return yield* new DuplicateRepo({ url });
      kept.push({ ...repo, url, branch });
    }
    return kept;
  });

/** The repositories that are on, in the list's order: updates pull these. */
export const enabledRepos = (repos: ReadonlyArray<PatchRepo>): ReadonlyArray<PatchRepo> =>
  repos.filter((repo) => repo.enabled);


/** A branch as a URL path: each part encoded, the slashes between them kept. */
const branchPath = (branch: string): string => branch.split("/").map(encodeURIComponent).join("/");

/** How a repository is named in a report: "owner/name" for GitHub, else its URL. */
export const repoName = (url: string): string => {
  const match = GITHUB.exec(url.trim());
  return match === null ? url.trim() : `${match[1] ?? ""}/${match[2] ?? ""}`;
};

/**
 * The feed (patches/index.json on its branch) of a repository: the one it names, else GitHub's or GitLab's raw file;
 * undefined for other hosts.
 */
export const repoFeedUrl = (repo: PatchRepo): string | undefined => {
  if (repo.feed !== undefined) return repo.feed;
  const github = GITHUB.exec(repo.url.trim());
  if (github !== null) {
    return `https://raw.githubusercontent.com/${github[1] ?? ""}/${github[2] ?? ""}/${branchPath(repo.branch)}/patches/index.json`;
  }
  const gitlab = GITLAB.exec(repo.url.trim());
  if (gitlab !== null) return `https://gitlab.com/${gitlab[1] ?? ""}/-/raw/${branchPath(repo.branch)}/patches/index.json`;
  return undefined;
};

/**
 * The feeds the patched app checks for updates: one for each repository that's on, in order; "" for one with no feed,
 * which keeps its place (a patch it has wins over a later repository's, so the app can't offer those).
 */
export const recordedFeeds = (repos: ReadonlyArray<PatchRepo>): ReadonlyArray<string> =>
  enabledRepos(repos).map((repo) => repoFeedUrl(repo) ?? "");

/** The patches of several repositories, in the list's order: where two have a patch of the same name, the first's is kept. */
export const mergePatches = (sources: ReadonlyArray<ReadonlyArray<Patch>>): ReadonlyArray<Patch> => {
  const seen = new Map<string, Patch>();
  for (const patch of sources.flat()) {
    if (!seen.has(patch.manifest.id)) seen.set(patch.manifest.id, patch);
  }
  return [...seen.values()].toSorted((a, b) => (a.manifest.id < b.manifest.id ? -1 : a.manifest.id > b.manifest.id ? 1 : 0));
};
