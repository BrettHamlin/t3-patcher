import { Commit, StepFailed } from "@app/contracts";
import { PublishedPatches, Source, type Workspace } from "@app/apply";
import { isBranchName } from "@app/repos";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { couldnt, lastLines, run, stepFailed } from "./process.ts";

const AUTHOR = ["-c", "user.name=t3-patcher", "-c", "user.email=t3-patcher@localhost", "-c", "commit.gpgsign=false"] as const;
// Diffs others apply: the standard a/ b/ prefixes and no colour, whatever the user's git config says.
const DIFF = ["--binary", "--full-index", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"] as const;
const ENV = { GIT_TERMINAL_PROMPT: "0" } as const;

const paths = (output: string): ReadonlyArray<string> => output.split("\0").filter((entry) => entry !== "");
const sortedUnique = (entries: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(entries)].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const slotRef = (slot: string): string => `refs/t3-patcher/slots/${slot}`;
const hasMarkers = (content: string): boolean =>
  content.split("\n").some((line) => line.startsWith("<<<<<<< ") || line.startsWith(">>>>>>> "));
// `git apply` error lines that don't name a file with a .rej (a rejected hunk's "while searching for:" names none):
// changes it skipped rather than rejected.
const unaccounted = (stderr: string, rejects: ReadonlyArray<string>): ReadonlyArray<string> =>
  stderr
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("error: ") &&
        line !== "error: while searching for:" &&
        !rejects.some((name) => line.includes(name)),
    );

const isFileLevelConflict = (stderr: string): boolean =>
  stderr.split("\n").some(
    (line) =>
      line.startsWith("error: ") &&
      (line.includes(": No such file or directory") ||
        line.includes(": already exists in working directory") ||
        line.includes(": already exists in index") ||
        line.includes(": does not exist in index") ||
        line.includes(": is a directory") ||
        line.includes(": wrong type") ||
        line.includes("removal patch leaves file contents") ||
        line.startsWith("error: cannot read the current contents of ")),
  );

const cEscapeByte = (ch: string): number | undefined => {
  switch (ch) {
    case "a":
      return 0x07;
    case "b":
      return 0x08;
    case "f":
      return 0x0c;
    case "n":
      return 0x0a;
    case "r":
      return 0x0d;
    case "t":
      return 0x09;
    case "v":
      return 0x0b;
    case "\\":
      return 0x5c;
    case '"':
      return 0x22;
    default:
      return undefined;
  }
};

/** Decodes a git C-quoted path (when wrapped in double quotes), or returns it as-is. */
const unquoteGitPath = (raw: string): string => {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: Array<number> = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (ch !== "\\" || i + 1 >= inner.length) {
      bytes.push(...encoder.encode(ch));
      continue;
    }
    const next = inner[i + 1] ?? "";
    const octal = inner.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
      continue;
    }
    const mapped = cEscapeByte(next);
    if (mapped !== undefined) {
      bytes.push(mapped);
      i += 1;
      continue;
    }
    bytes.push(...encoder.encode(next));
    i += 1;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
};

const stripDiffPrefix = (value: string, prefix: "a/" | "b/"): string =>
  value.startsWith(prefix) ? value.slice(prefix.length) : value;

const parseDiffHeaderPath = (rest: string): string | undefined => {
  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "\\") {
        i += 2;
        continue;
      }
      if (rest[i] === '"') {
        i += 1;
        break;
      }
      i += 1;
    }
    const second = rest.slice(i).trimStart();
    if (second.startsWith('"')) return stripDiffPrefix(unquoteGitPath(second), "b/");
    if (second.startsWith("b/")) return second.slice(2);
    return undefined;
  }
  const mid = (rest.length - 1) / 2;
  if (Number.isInteger(mid) && rest.startsWith("a/") && rest.slice(mid, mid + 3) === " b/") {
    const left = rest.slice(2, mid);
    const right = rest.slice(mid + 3);
    if (left === right) return right;
  }
  const split = rest.lastIndexOf(" b/");
  return split === -1 ? undefined : rest.slice(split + 3);
};

interface DiffSection {
  readonly path: string;
  readonly text: string;
  readonly isBinary: boolean;
}

const JsonObjectSchema = Schema.Record(Schema.String, Schema.Unknown);
type JsonObject = typeof JsonObjectSchema.Type;

const isJsonObject = Schema.is(JsonObjectSchema);
const parseJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(JsonObjectSchema));

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isJsonObject(value)) {
    const keys = Object.keys(value).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

const jsonEqual = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

const isLexSorted = (keys: ReadonlyArray<string>): boolean =>
  keys.every((key, index) => index === 0 || (keys[index - 1] ?? "") <= key);

/** Key-level 3-way merge for JSON objects; returns none if both sides changed the same key incompatibly. */
const mergeJsonObjects = (base: JsonObject, ours: JsonObject, theirs: JsonObject): Option.Option<Record<string, unknown>> => {
  const merged = new Map<string, unknown>(Object.entries(ours));
  const changedKeys = new Set([...Object.keys(base), ...Object.keys(theirs)]);
  for (const key of changedKeys) {
    const inBase = Object.hasOwn(base, key);
    const inOurs = Object.hasOwn(ours, key);
    const inTheirs = Object.hasOwn(theirs, key);
    const baseVal = base[key];
    const oursVal = ours[key];
    const theirsVal = theirs[key];
    if (inBase && inTheirs && jsonEqual(baseVal, theirsVal)) continue;
    if (!inBase && inTheirs) {
      if (!inOurs) {
        merged.set(key, theirsVal);
      } else if (jsonEqual(oursVal, theirsVal)) {
        continue;
      } else if (isJsonObject(oursVal) && isJsonObject(theirsVal)) {
        const sub = mergeJsonObjects({}, oursVal, theirsVal);
        if (Option.isNone(sub)) return Option.none();
        merged.set(key, sub.value);
      } else {
        return Option.none();
      }
    } else if (inBase && !inTheirs) {
      if (!inOurs) continue;
      if (jsonEqual(oursVal, baseVal)) {
        merged.delete(key);
      } else {
        return Option.none();
      }
    } else if (inBase && inTheirs) {
      if (inOurs && jsonEqual(oursVal, baseVal)) {
        merged.set(key, theirsVal);
      } else if (inOurs && jsonEqual(oursVal, theirsVal)) {
        continue;
      } else if (isJsonObject(baseVal) && isJsonObject(oursVal) && isJsonObject(theirsVal)) {
        const sub = mergeJsonObjects(baseVal, oursVal, theirsVal);
        if (Option.isNone(sub)) return Option.none();
        merged.set(key, sub.value);
      } else {
        return Option.none();
      }
    }
  }
  const oursKeys = Object.keys(ours);
  const orderedKeys = isLexSorted(oursKeys)
    ? [...merged.keys()].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [...merged.keys()];
  const result: Record<string, unknown> = {};
  for (const key of orderedKeys) {
    result[key] = merged.get(key);
  }
  return Option.some(result);
};

const extractTopLevelJsonEntries = (text: string): Map<string, string> => {
  const entries = new Map<string, string>();
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]?.trim() !== "{") i += 1;
  i += 1;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line === "}") break;
    const match = /^[ \t]+("(?:\\.|[^"\\])*")\s*:/.exec(line);
    if (match === null) {
      i += 1;
      continue;
    }
    let key: string;
    try {
      key = JSON.parse(match[1] ?? "") as string;
    } catch {
      i += 1;
      continue;
    }
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let seenColon = false;
    for (; i < lines.length; i += 1) {
      const current = lines[i] ?? "";
      for (let j = 0; j < current.length; j += 1) {
        const ch = current[j] ?? "";
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (!seenColon) {
          if (ch === ":") seenColon = true;
          continue;
        }
        if (ch === "{" || ch === "[") depth += 1;
        else if (ch === "}" || ch === "]") depth -= 1;
      }
      if (seenColon && !inString && depth <= 0) {
        i += 1;
        break;
      }
    }
    const block = lines.slice(start, i).join("\n").replace(/,\s*$/, "");
    entries.set(key, block);
  }
  return entries;
};

const formatMergedJson = (
  oursText: string,
  ours: Record<string, unknown>,
  theirsText: string,
  theirs: Record<string, unknown>,
  merged: Record<string, unknown>,
): string => {
  const indent = /^\n?([ \t]+)"/m.exec(oursText)?.[1] ?? "  ";
  const trailing = oursText.endsWith("\n") ? "\n" : "";
  const oursEntries = extractTopLevelJsonEntries(oursText);
  const theirsEntries = extractTopLevelJsonEntries(theirsText);
  const keys = Object.keys(merged);
  if (keys.length === 0) return `{}${trailing}`;
  const formattedEntries = keys.map((key) => {
    const existingOurs = oursEntries.get(key);
    if (
      existingOurs !== undefined &&
      Object.prototype.hasOwnProperty.call(ours, key) &&
      canonicalJson(ours[key]) === canonicalJson(merged[key])
    ) {
      return existingOurs;
    }
    const existingTheirs = theirsEntries.get(key);
    if (
      existingTheirs !== undefined &&
      Object.prototype.hasOwnProperty.call(theirs, key) &&
      canonicalJson(theirs[key]) === canonicalJson(merged[key])
    ) {
      return existingTheirs;
    }
    const serialized = JSON.stringify(merged[key], null, indent);
    const indented = serialized.replace(/\n/g, `\n${indent}`);
    return `${indent}${JSON.stringify(key)}: ${indented}`;
  });
  return `{\n${formattedEntries.join(",\n")}\n}${trailing}`;
};

const extractBaseBlobSha = (sectionText: string): string | undefined => {
  const match = /^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})(?:\s|$)/m.exec(sectionText);
  const sha = match?.[1];
  return sha !== undefined && !/^0+$/.test(sha) ? sha : undefined;
};

const sha256Hex = (text: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  });

const rebaseCacheKey = (headSha: string, diff: string): Effect.Effect<string> => sha256Hex(`${headSha}\0${diff}`);

const formatCacheMarker = (tree: Commit): string => `${JSON.stringify({ tree })}\n`;

const isSafeRelativePath = (name: string): boolean =>
  name !== "" && !name.startsWith("/") && !name.split("/").includes("..");

const parseDiffSection = (text: string): DiffSection | undefined => {
  const lines = text.split("\n");
  const header = lines[0] ?? "";
  if (!header.startsWith("diff --git ")) return undefined;
  let plusPath: string | undefined;
  let minusPath: string | undefined;
  let renameTo: string | undefined;
  let renameFrom: string | undefined;
  let isBinary = false;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.startsWith("@@ ")) break;
    if (line === "GIT binary patch" || line.startsWith("Binary files ")) {
      isBinary = true;
      break;
    }
    if (line.startsWith("+++ ")) {
      const value = unquoteGitPath(line.slice(4));
      if (value !== "/dev/null") plusPath = stripDiffPrefix(value, "b/");
    } else if (line.startsWith("--- ")) {
      const value = unquoteGitPath(line.slice(4));
      if (value !== "/dev/null") minusPath = stripDiffPrefix(value, "a/");
    } else if (line.startsWith("rename to ")) {
      renameTo = unquoteGitPath(line.slice("rename to ".length));
    } else if (line.startsWith("copy to ")) {
      renameTo = unquoteGitPath(line.slice("copy to ".length));
    } else if (line.startsWith("rename from ")) {
      renameFrom = unquoteGitPath(line.slice("rename from ".length));
    } else if (line.startsWith("copy from ")) {
      renameFrom = unquoteGitPath(line.slice("copy from ".length));
    }
  }
  const filePath = plusPath ?? renameTo ?? minusPath ?? renameFrom ?? parseDiffHeaderPath(header.slice("diff --git ".length));
  if (filePath === undefined || !isSafeRelativePath(filePath)) return undefined;
  return { path: filePath, text, isBinary };
};

/** Splits a `git diff` into per-file sections; returns empty if it isn't a valid git diff. */
const splitDiff = (diff: string): ReadonlyArray<DiffSection> => {
  const starts: Array<number> = [];
  let offset = 0;
  while (offset < diff.length) {
    if (diff.startsWith("diff --git ", offset)) starts.push(offset);
    const next = diff.indexOf("\n", offset);
    if (next === -1) break;
    offset = next + 1;
  }
  if (starts.length === 0) return [];
  const sections: Array<DiffSection> = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i] ?? 0;
    const end = starts[i + 1] ?? diff.length;
    const parsed = parseDiffSection(diff.slice(start, end));
    if (parsed === undefined) return [];
    sections.push(parsed);
  }
  return sections;
};

/**
 * The app's source from git: a bare mirror of `repository` at `<work>/upstream.git`, and each slot a worktree of it
 * at `<work>/slots/<slot>`.
 */
export const gitSource = (input: {
  readonly work: string;
  readonly repository: string;
}): Layer.Layer<Source, never, ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(Source)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const mirror = path.join(input.work, "upstream.git");
      const slots = path.join(input.work, "slots");
      const rebaseCache = path.join(input.work, "rebase-cache");
      const verifiedCache = path.join(input.work, "verified-cache");
      const journeyCache = path.join(input.work, "journey-cache");
      // One open at a time: they share the mirror.
      const opening = yield* Semaphore.make(1);

      const attempt = (cwd: string, args: ReadonlyArray<string>) => run(spawner, "git", args, { cwd, env: ENV });
      const git = (cwd: string, args: ReadonlyArray<string>): Effect.Effect<string, StepFailed> =>
        attempt(cwd, args).pipe(
          Effect.flatMap((output) =>
            output.code === 0
              ? Effect.succeed(output.stdout)
              : Effect.fail(
                  stepFailed(
                    `git ${args.find((arg) => !arg.startsWith("-") && !arg.includes("=")) ?? ""} failed (exit ${output.code}): ${lastLines(output.stderr === "" ? output.stdout : output.stderr)}`,
                  ),
                ),
          ),
        );
      const commitOf = (cwd: string, revision: string): Effect.Effect<Commit, StepFailed> =>
        git(cwd, ["rev-parse", "--verify", "--quiet", revision]).pipe(
          Effect.flatMap((sha) => Schema.decodeEffect(Commit)(sha.trim())),
          Effect.mapError(() => stepFailed(`no commit ${revision}`)),
        );

      const readyFile = (slot: string): string => path.join(slots, `${slot}.ready`);
      const head = (folder: string) => commitOf(folder, "HEAD");
      const tree = (folder: string) => commitOf(folder, "HEAD^{tree}");

      const workspace = (folder: string, base: Commit, ready: string): Workspace => {
        let pendingRebaseKey: string | undefined;
        const untracked = git(folder, ["ls-files", "--others", "--exclude-standard", "-z"]).pipe(Effect.map(paths));
        const unmerged = git(folder, ["diff", "--name-only", "--diff-filter=U", "-z"]).pipe(Effect.map(paths));
        const rejected = untracked.pipe(
          Effect.map((files) => files.filter((name) => name.endsWith(".rej")).map((name) => name.slice(0, -4))),
        );
        const withMarkers = Effect.fn("Workspace.withMarkers")(function* (candidates: ReadonlyArray<string>) {
          const found: Array<string> = [];
          for (const name of candidates) {
            const content = yield* fs.readFileString(path.join(folder, name)).pipe(Effect.orElseSucceed(() => ""));
            if (hasMarkers(content)) found.push(name);
          }
          return found;
        });
        const marked = Effect.gen(function* () {
          const changed = paths(yield* git(folder, ["diff", "--name-only", "--no-renames", "-z", "HEAD"]));
          return yield* withMarkers(sortedUnique([...changed, ...(yield* untracked)]));
        });
        const addAll = git(folder, ["add", "-A"]);
        const writeReject = Effect.fn("Workspace.writeReject")(function* (name: string, content: string) {
          const reject = path.join(folder, `${name}.rej`);
          yield* fs
            .makeDirectory(path.dirname(reject), { recursive: true })
            .pipe(Effect.mapError(couldnt(`make ${path.dirname(reject)}`)));
          yield* fs.writeFileString(reject, content).pipe(Effect.mapError(couldnt(`write ${reject}`)));
        });
        const tryMergeJsonConflict = Effect.fn("Workspace.tryMergeJsonConflict")(function* (
          section: DiffSection,
          temporary: string,
        ) {
          if (section.isBinary || !section.path.endsWith(".json")) return false;
          const baseSha = extractBaseBlobSha(section.text);
          if (baseSha === undefined) return false;
          const baseOut = yield* attempt(folder, ["cat-file", "blob", baseSha]);
          if (baseOut.code !== 0) return false;
          const oursOut = yield* attempt(folder, ["show", `HEAD:${section.path}`]);
          if (oursOut.code !== 0) return false;
          const baseObj = parseJsonObject(baseOut.stdout);
          const oursObj = parseJsonObject(oursOut.stdout);
          if (Option.isNone(baseObj) || Option.isNone(oursObj)) return false;
          const scratchHash = yield* sha256Hex(section.path);
          const scratch = path.join(temporary, `json-${scratchHash.slice(0, 12)}`);
          const scratchFile = path.join(scratch, section.path);
          const scratchPatch = path.join(scratch, ".section.patch");
          yield* fs
            .makeDirectory(path.dirname(scratchFile), { recursive: true })
            .pipe(Effect.mapError(couldnt(`make ${path.dirname(scratchFile)}`)));
          yield* fs.writeFileString(scratchFile, baseOut.stdout).pipe(Effect.mapError(couldnt(`write ${scratchFile}`)));
          yield* fs.writeFileString(scratchPatch, section.text).pipe(Effect.mapError(couldnt(`write ${scratchPatch}`)));
          // Its own repository, so `git apply` doesn't find one enclosing a TMPDIR and skip the file as outside it.
          const initialized = yield* attempt(scratch, ["init", "--quiet"]);
          if (initialized.code !== 0) return false;
          const applied = yield* attempt(scratch, ["apply", "--whitespace=nowarn", scratchPatch]);
          if (applied.code !== 0) return false;
          const theirsText = yield* fs.readFileString(scratchFile).pipe(Effect.orElseSucceed(() => ""));
          const theirsObj = parseJsonObject(theirsText);
          if (Option.isNone(theirsObj)) return false;
          const merged = mergeJsonObjects(baseObj.value, oursObj.value, theirsObj.value);
          if (Option.isNone(merged)) return false;
          const target = path.join(folder, section.path);
          yield* fs
            .writeFileString(
              target,
              formatMergedJson(oursOut.stdout, oursObj.value, theirsText, theirsObj.value, merged.value),
            )
            .pipe(Effect.mapError(couldnt(`write ${target}`)));
          yield* fs.remove(path.join(folder, `${section.path}.rej`), { force: true }).pipe(Effect.ignore);
          return true;
        });
        const resolveJsonConflicts = Effect.fn("Workspace.resolveJsonConflicts")(function* (
          conflicts: ReadonlyArray<string>,
          sections: ReadonlyArray<DiffSection>,
          temporary: string,
        ) {
          if (conflicts.length === 0 || sections.length === 0) return sortedUnique(conflicts);
          const byPath = new Map(sections.map((section) => [section.path, section]));
          const remaining: Array<string> = [];
          for (const name of sortedUnique(conflicts)) {
            const section = byPath.get(name);
            if (section !== undefined && (yield* tryMergeJsonConflict(section, temporary))) continue;
            remaining.push(name);
          }
          return remaining;
        });
        const journeyCacheEntry = Effect.fn("Workspace.journeyCacheEntry")(function* (key: string, journeyId: string) {
          const currentTree = yield* tree(folder).pipe(Effect.option);
          if (Option.isNone(currentTree)) return undefined;
          const digest = yield* sha256Hex(`${currentTree.value}\0${key}\0${journeyId}`);
          return {
            tree: currentTree.value,
            digest,
            marker: path.join(journeyCache, `${digest}.json`),
          };
        });
        return {
          path: folder,
          base,
          apply: Effect.fn("Workspace.apply")(function* (diff: string) {
            pendingRebaseKey = undefined;
            if (diff.trim() === "") return [];
            return yield* Effect.scoped(
              Effect.gen(function* () {
                const currentTree = yield* tree(folder);
                const cacheKey = yield* rebaseCacheKey(currentTree, diff);
                const cachedFile = path.join(rebaseCache, `${cacheKey}.patch`);
                if (yield* fs.exists(cachedFile).pipe(Effect.orElseSucceed(() => false))) {
                  const checked = yield* attempt(folder, ["apply", "--check", "--whitespace=nowarn", cachedFile]);
                  if (checked.code === 0) {
                    const applied = yield* attempt(folder, ["apply", "--whitespace=nowarn", cachedFile]);
                    if (applied.code === 0) return [];
                  }
                }
                const temporary = yield* fs
                  .makeTempDirectoryScoped({ prefix: "t3-patcher-" })
                  .pipe(Effect.mapError(couldnt("make a temporary folder")));
                const patch = path.join(temporary, "changes.patch");
                yield* fs.writeFileString(patch, diff).pipe(Effect.mapError(couldnt(`write ${patch}`)));
                const merged = yield* attempt(folder, ["apply", "--3way", "--whitespace=nowarn", patch]);
                if (merged.code === 0) return [];
                const sections = splitDiff(diff);
                const conflicted = yield* unmerged;
                if (conflicted.length > 0) {
                  const textual = yield* withMarkers(conflicted);
                  const unmarked = sortedUnique(conflicted.filter((name) => !textual.includes(name)));
                  if (unmarked.length > 0) {
                    const byPath = new Map(sections.map((section) => [section.path, section]));
                    const unresolvable = unmarked.filter((name) => {
                      const section = byPath.get(name);
                      return section === undefined || section.isBinary;
                    });
                    if (unresolvable.length > 0) {
                      return yield* stepFailed(
                        `can't merge ${unresolvable.join(", ")} (binary or no text conflict); change the patch by hand`,
                      );
                    }
                    // Unmarked text conflicts (e.g. patch deletes a file upstream modified): leave a .rej for the resolver.
                    yield* git(folder, ["reset", "-q"]);
                    for (const name of unmarked) {
                      const section = byPath.get(name);
                      if (section !== undefined) yield* writeReject(name, section.text);
                    }
                    const remaining = yield* resolveJsonConflicts(conflicted, sections, temporary);
                    if (remaining.length > 0) pendingRebaseKey = cacheKey;
                    return remaining;
                  }
                  // Keep the conflict markers in the files, but leave the index as at HEAD, with nothing unmerged.
                  yield* git(folder, ["reset", "-q"]);
                  const remaining = yield* resolveJsonConflicts(conflicted, sections, temporary);
                  if (remaining.length > 0) pendingRebaseKey = cacheKey;
                  return remaining;
                }
                // Whole-patch --3way failed with nothing unmerged (e.g. a file was deleted/moved/added upstream, or
                // base blobs are absent). Apply file-by-file so every other file still gets 3-way merged, and turn
                // text file-level conflicts into .rej files so the resolver can adapt them instead of aborting.
                if (sections.length > 0) {
                  const sectionPatch = path.join(temporary, "section.patch");
                  const conflicts: Array<string> = [];
                  for (const section of sections) {
                    yield* fs
                      .writeFileString(sectionPatch, section.text)
                      .pipe(Effect.mapError(couldnt(`write ${sectionPatch}`)));
                    if (sections.length > 1) {
                      const oneMerged = yield* attempt(folder, ["apply", "--3way", "--whitespace=nowarn", sectionPatch]);
                      if (oneMerged.code === 0) continue;
                      const oneUnmerged = yield* unmerged;
                      if (oneUnmerged.length > 0) {
                        const textual = yield* withMarkers(oneUnmerged);
                        const unmarked = sortedUnique(oneUnmerged.filter((name) => !textual.includes(name)));
                        if (unmarked.length > 0) {
                          if (section.isBinary) {
                            return yield* stepFailed(
                              `can't merge ${unmarked.join(", ")} (binary or no text conflict); change the patch by hand`,
                            );
                          }
                          yield* git(folder, ["reset", "-q"]);
                          for (const name of unmarked) {
                            yield* writeReject(name, section.text);
                          }
                          conflicts.push(...oneUnmerged);
                          continue;
                        }
                        yield* git(folder, ["reset", "-q"]);
                        conflicts.push(...oneUnmerged);
                        continue;
                      }
                    }
                    const partial = yield* attempt(folder, ["apply", "--reject", "--whitespace=nowarn", sectionPatch]);
                    if (partial.code === 0) continue;
                    const rejectFile = path.join(folder, `${section.path}.rej`);
                    const hasReject = yield* fs.exists(rejectFile).pipe(Effect.mapError(couldnt(`read ${rejectFile}`)));
                    const skipped = unaccounted(partial.stderr, hasReject ? [section.path] : []);
                    if (hasReject && skipped.length === 0) {
                      conflicts.push(section.path);
                      continue;
                    }
                    if (!section.isBinary && isFileLevelConflict(partial.stderr)) {
                      yield* writeReject(section.path, section.text);
                      conflicts.push(section.path);
                      continue;
                    }
                    return yield* stepFailed(
                      `the diff doesn't apply: ${skipped.length > 0 ? skipped.join("; ") : lastLines(partial.stderr)}`,
                    );
                  }
                  // Leave the index as at HEAD so all applied changes, conflict markers and .rej files live in the working tree.
                  yield* git(folder, ["reset", "-q"]);
                  const remaining = yield* resolveJsonConflicts(conflicts, sections, temporary);
                  if (remaining.length > 0) pendingRebaseKey = cacheKey;
                  return remaining;
                }
                // Fallback for non-git diffs that don't split into `diff --git` sections.
                const partial = yield* attempt(folder, ["apply", "--reject", "--whitespace=nowarn", patch]);
                const rejects = yield* rejected;
                if (partial.code !== 0 && rejects.length === 0) {
                  return yield* stepFailed(`the diff doesn't apply: ${lastLines(partial.stderr)}`);
                }
                const skipped = unaccounted(partial.stderr, rejects);
                if (skipped.length > 0) {
                  return yield* stepFailed(`the diff doesn't apply: ${skipped.join("; ")}`);
                }
                const remaining = sortedUnique(rejects);
                if (remaining.length > 0) pendingRebaseKey = cacheKey;
                return remaining;
              }),
            );
          }),
          conflicts: Effect.gen(function* () {
            return sortedUnique([...(yield* unmerged), ...(yield* marked), ...(yield* rejected)]);
          }),
          commit: Effect.fn("Workspace.commit")(function* (message: string) {
            for (const name of yield* untracked) {
              if (name.endsWith(".orig") || name.endsWith(".rej")) {
                yield* fs.remove(path.join(folder, name)).pipe(Effect.mapError(couldnt(`remove ${name}`)));
              }
            }
            yield* addAll;
            yield* git(folder, [
              ...AUTHOR,
              "commit",
              "--quiet",
              "--no-verify",
              "--allow-empty",
              "--allow-empty-message",
              "-m",
              message,
            ]);
            const sha = yield* commitOf(folder, "HEAD");
            yield* git(folder, ["update-ref", `refs/t3-patcher/kept/${sha}`, sha]);
            const committedDiff = yield* git(folder, ["diff", ...DIFF, "HEAD~1", "HEAD"]);
            if (pendingRebaseKey !== undefined) {
              const key = pendingRebaseKey;
              pendingRebaseKey = undefined;
              const target = path.join(rebaseCache, `${key}.patch`);
              const temp = `${target}.${process.pid}.tmp`;
              yield* fs
                .makeDirectory(rebaseCache, { recursive: true })
                .pipe(
                  Effect.andThen(fs.writeFileString(temp, committedDiff)),
                  Effect.andThen(fs.rename(temp, target)),
                  Effect.ignore,
                );
            }
            return committedDiff;
          }),
          pending: Effect.gen(function* () {
            yield* addAll;
            return yield* git(folder, ["diff", "--cached", ...DIFF, "HEAD"]);
          }),
          markReady: Effect.fn("Workspace.markReady")(function* (version: string) {
            const sha = yield* head(folder);
            yield* fs.writeFileString(ready, `${version}\n${sha}\n`).pipe(Effect.mapError(couldnt(`write ${ready}`)));
          }),
          restoreVerified: Effect.fn("Workspace.restoreVerified")(function* (key: string, dest: string) {
            const currentTree = yield* tree(folder).pipe(Effect.option);
            if (Option.isNone(currentTree)) return undefined;
            const digest = yield* sha256Hex(`${currentTree.value}\0${key}`);
            const entryDir = path.join(verifiedCache, digest);
            const marker = path.join(entryDir, "ready.json");
            const artifact = path.join(entryDir, "artifact");
            const hasMarker = yield* fs.exists(marker).pipe(Effect.orElseSucceed(() => false));
            const hasArtifact = yield* fs.exists(artifact).pipe(Effect.orElseSucceed(() => false));
            if (!hasMarker || !hasArtifact) return undefined;
            const destDir = path.dirname(dest);
            const prepared = yield* fs
              .makeDirectory(destDir, { recursive: true })
              .pipe(Effect.andThen(fs.remove(dest, { recursive: true, force: true })), Effect.as(true), Effect.orElseSucceed(() => false));
            if (!prepared) return undefined;
            const cloned = yield* run(spawner, "cp", ["-cR", artifact, dest]).pipe(
              Effect.map((out) => out.code === 0),
              Effect.orElseSucceed(() => false),
            );
            if (!cloned) {
              const copied = yield* run(spawner, "ditto", [artifact, dest]).pipe(
                Effect.map((out) => out.code === 0),
                Effect.orElseSucceed(() => false),
              );
              if (!copied) return undefined;
            }
            return digest.slice(0, 12);
          }),
          saveVerified: Effect.fn("Workspace.saveVerified")(function* (key: string, built: string) {
            const currentTree = yield* tree(folder).pipe(Effect.option);
            if (Option.isNone(currentTree)) return;
            if (!(yield* fs.exists(built).pipe(Effect.orElseSucceed(() => false)))) return;
            const digest = yield* sha256Hex(`${currentTree.value}\0${key}`);
            const entryDir = path.join(verifiedCache, digest);
            const tmpDir = `${entryDir}.${process.pid}.tmp`;
            const tmpArtifact = path.join(tmpDir, "artifact");
            yield* Effect.gen(function* () {
              yield* fs.remove(tmpDir, { recursive: true, force: true });
              yield* fs.makeDirectory(tmpDir, { recursive: true });
              const cloned = yield* run(spawner, "cp", ["-cR", built, tmpArtifact]).pipe(
                Effect.map((out) => out.code === 0),
                Effect.orElseSucceed(() => false),
              );
              if (!cloned) {
                const copied = yield* run(spawner, "ditto", [built, tmpArtifact]).pipe(
                  Effect.map((out) => out.code === 0),
                  Effect.orElseSucceed(() => false),
                );
                if (!copied) {
                  yield* fs.remove(tmpDir, { recursive: true, force: true });
                  return;
                }
              }
              yield* fs.writeFileString(path.join(tmpDir, "ready.json"), `{"tree":"${currentTree.value}"}\n`);
              yield* fs.remove(entryDir, { recursive: true, force: true });
              yield* fs.rename(tmpDir, entryDir);
              // Keep the 3 most recent verified artifacts so cache size stays bounded.
              const entries = yield* fs.readDirectory(verifiedCache).pipe(Effect.orElseSucceed(() => []));
              const stamped: Array<{ readonly name: string; readonly mtime: number }> = [];
              for (const name of entries) {
                if (name.endsWith(".tmp")) continue;
                const info = yield* fs.stat(path.join(verifiedCache, name)).pipe(Effect.option);
                if (Option.isSome(info) && Option.isSome(info.value.mtime)) {
                  stamped.push({ name, mtime: info.value.mtime.value.getTime() });
                }
              }
              stamped.sort((a, b) => b.mtime - a.mtime);
              for (const old of stamped.slice(3)) {
                yield* fs.remove(path.join(verifiedCache, old.name), { recursive: true, force: true }).pipe(Effect.ignore);
              }
            }).pipe(Effect.ignore);
          }),
          checkJourneyCache: Effect.fn("Workspace.checkJourneyCache")(function* (key: string, journeyId: string) {
            const entry = yield* journeyCacheEntry(key, journeyId);
            if (entry === undefined) return undefined;
            const exists = yield* fs.exists(entry.marker).pipe(Effect.orElseSucceed(() => false));
            return exists ? entry.digest.slice(0, 12) : undefined;
          }),
          saveJourneyCache: Effect.fn("Workspace.saveJourneyCache")(function* (key: string, journeyId: string) {
            const entry = yield* journeyCacheEntry(key, journeyId);
            if (entry === undefined) return;
            yield* Effect.gen(function* () {
              yield* fs.makeDirectory(journeyCache, { recursive: true });
              yield* fs.writeFileString(entry.marker, formatCacheMarker(entry.tree));
              const entries = yield* fs.readDirectory(journeyCache).pipe(Effect.orElseSucceed(() => []));
              if (entries.length > 128) {
                const stamped: Array<{ readonly name: string; readonly mtime: number }> = [];
                for (const name of entries) {
                  const info = yield* fs.stat(path.join(journeyCache, name)).pipe(Effect.option);
                  if (Option.isSome(info) && Option.isSome(info.value.mtime)) {
                    stamped.push({ name, mtime: info.value.mtime.value.getTime() });
                  }
                }
                stamped.sort((a, b) => b.mtime - a.mtime);
                for (const old of stamped.slice(128)) {
                  yield* fs.remove(path.join(journeyCache, old.name), { force: true }).pipe(Effect.ignore);
                }
              }
            }).pipe(Effect.ignore);
          }),
        };
      };

      const isWorktree = (folder: string) =>
        fs.exists(path.join(folder, ".git")).pipe(Effect.mapError(couldnt(`read ${folder}`)));

      const ensureMirror = Effect.gen(function* () {
        if (yield* fs.exists(path.join(mirror, "HEAD")).pipe(Effect.mapError(couldnt(`read ${mirror}`)))) {
          return false;
        }
        yield* fs.makeDirectory(input.work, { recursive: true }).pipe(Effect.mapError(couldnt(`make ${input.work}`)));
        yield* git(input.work, ["clone", "--bare", "--quiet", input.repository, mirror]).pipe(
          Effect.mapError((error) => stepFailed(`couldn't clone ${input.repository}: ${error.reason}`)),
        );
        return true;
      });

      const resolveTag = Effect.fn("Source.resolveTag")(function* (tag: string) {
        const cloned = yield* ensureMirror;
        const revision = `refs/tags/${tag}^{commit}`;
        const cached = yield* commitOf(mirror, revision).pipe(Effect.option);
        if (Option.isSome(cached)) return cached.value;
        // Offline is fine when the tag is already here; fetch only when the mirror lacks it.
        const fetched = cloned
          ? { code: 0, stdout: "", stderr: "" }
          : yield* attempt(mirror, ["fetch", "--quiet", "--tags", "--force", "origin"]);
        return yield* commitOf(mirror, revision).pipe(
          Effect.mapError(() =>
            stepFailed(
              fetched.code === 0
                ? `no tag ${tag} in ${input.repository}`
                : `no tag ${tag} in ${input.repository} (couldn't fetch: ${lastLines(fetched.stderr, 5)})`,
            ),
          ),
        );
      });

      return {
        open: Effect.fn("Source.open")(function* (tag: string, slot: string) {
          return yield* opening.withPermit(
            Effect.gen(function* () {
              const ready = readyFile(slot);
              yield* fs.remove(ready, { force: true }).pipe(Effect.mapError(couldnt(`remove ${ready}`)));
              const base = yield* resolveTag(tag);
              const folder = path.join(slots, slot);
              if (!(yield* isWorktree(folder))) {
                yield* fs.makeDirectory(slots, { recursive: true }).pipe(Effect.mapError(couldnt(`make ${slots}`)));
                yield* git(mirror, ["worktree", "prune"]);
                yield* git(mirror, ["worktree", "add", "--quiet", "--detach", folder, base]);
              } else {
                const current = yield* head(folder).pipe(Effect.option);
                const dirty = yield* git(folder, ["status", "--porcelain", "--untracked-files=all"]);
                if (Option.isNone(current) || current.value !== base || dirty !== "") {
                  yield* git(folder, ["checkout", "--quiet", "--force", "--detach", base]);
                  yield* git(folder, ["reset", "--quiet", "--hard"]);
                  yield* git(folder, ["clean", "-ffdq"]);
                }
              }
              yield* git(mirror, ["update-ref", slotRef(slot), base]);
              return workspace(folder, base, ready);
            }),
          );
        }),
        existing: Effect.fn("Source.existing")(function* (slot: string) {
          const folder = path.join(slots, slot);
          const missing = stepFailed(`no workspace ${slot}; open it first`);
          if (!(yield* isWorktree(folder))) return yield* missing;
          const base = yield* commitOf(folder, slotRef(slot)).pipe(Effect.mapError(() => missing));
          const ready = readyFile(slot);
          const notReady = stepFailed(`workspace ${slot} isn't ready: open it again`);
          const [version = "", sha = ""] = (yield* fs
            .readFileString(ready)
            .pipe(Effect.mapError(() => notReady))).split("\n");
          if (version === "" || sha !== (yield* head(folder))) return yield* notReady;
          return { workspace: workspace(folder, base, ready), version };
        }),
      };
    }),
  );

/** The folder a repository's clone gets under the root: readable, and distinct for each URL. */
export const cloneName = (url: string): string => {
  let hash = 2166136261;
  for (let i = 0; i < url.length; i += 1) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const stem = url
    .replace(/\.git\/?$/i, "")
    .replace(/^[a-z]+:\/\//i, "")
    .replace(/^git@/, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(-40)
    .replace(/^-+/, "");
  const hex = hash.toString(16).padStart(8, "0");
  return stem === "" ? hex : `${stem}-${hex}`;
};

/** The published patches: each patch repository cloned to `<root>/<cloneName(url)>`, with its patches in `patches/`. */
export const gitPublishedPatches = (input: {
  readonly root: string;
}): Layer.Layer<PublishedPatches, never, ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
  Layer.effect(PublishedPatches)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Patch repositories are reached over these alone: never a remote helper a URL names.
      const env = { ...ENV, GIT_ALLOW_PROTOCOL: "https:ssh:file" };
      const attempt = (cwd: string, args: ReadonlyArray<string>) => run(spawner, "git", args, { cwd, env });
      const git = (cwd: string, args: ReadonlyArray<string>): Effect.Effect<string, StepFailed> =>
        attempt(cwd, args).pipe(
          Effect.flatMap((output) =>
            output.code === 0
              ? Effect.succeed(output.stdout.trim())
              : Effect.fail(
                  stepFailed(
                    `git ${args[0] ?? ""} failed in ${cwd} (exit ${output.code}): ${lastLines(output.stderr === "" ? output.stdout : output.stderr, 5)}`,
                  ),
                ),
          ),
        );
      const cloneOf = (url: string) => path.join(input.root, cloneName(url));
      // Fetch the branch, and make sure what came is that branch: git can resolve refs/heads/<name> to a tag called
      // "refs/heads/<name>" when there's no such branch, so the fetched commit must be the remote's exact branch ref.
      const fetchBranch = Effect.fn("fetchBranch")(function* (clone: string, branch: string) {
        const ref = `refs/heads/${branch}`;
        yield* git(clone, ["fetch", "--quiet", "origin", ref]);
        const fetched = yield* git(clone, ["rev-parse", "FETCH_HEAD"]);
        const listed = (yield* git(clone, ["ls-remote", "origin", ref]))
          .split("\n")
          .map((line) => line.split("\t"))
          .find(([, name]) => name === ref);
        if (listed?.[0] !== fetched) return yield* stepFailed(`the repository has no branch ${branch}`);
      });
      return {
        folder: (repo) => path.join(cloneOf(repo.url), "patches"),
        sync: Effect.fn("PublishedPatches.sync")(function* (repo) {
          const { url, branch } = repo;
          if (!isBranchName(branch)) return yield* stepFailed(`not a branch name: ${branch}`);
          if (url.startsWith("-")) return yield* stepFailed(`not a repository URL: ${url}`);
          const clone = cloneOf(url);
          const cloned = yield* fs.exists(path.join(clone, ".git")).pipe(Effect.mapError(couldnt(`read ${clone}`)));
          if (!cloned) {
            // A new clone takes exactly the branch (refs/heads/<branch>), as every later fetch does: never a tag.
            yield* fs.remove(clone, { recursive: true, force: true }).pipe(Effect.mapError(couldnt(`remove ${clone}`)));
            yield* fs.makeDirectory(clone, { recursive: true }).pipe(Effect.mapError(couldnt(`make ${clone}`)));
            const made = yield* Effect.gen(function* () {
              yield* git(clone, ["init", "--quiet"]);
              yield* git(clone, ["remote", "add", "origin", url]);
              yield* fetchBranch(clone, branch);
              yield* git(clone, ["checkout", "--quiet", "-B", "published", "FETCH_HEAD"]);
              return yield* git(clone, ["rev-parse", "HEAD"]);
            }).pipe(Effect.tapError(() => fs.remove(clone, { recursive: true, force: true }).pipe(Effect.ignore)));
            return { url, from: null, to: made, reset: false };
          }
          yield* git(clone, ["remote", "set-url", "origin", url]);
          yield* fetchBranch(clone, branch);
          const from = (yield* attempt(clone, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout.trim();
          const forward = yield* attempt(clone, ["merge", "--ff-only", "--quiet", "FETCH_HEAD"]);
          // It's a cache: when it can't fast-forward, is ahead of the published branch (a fast-forward "succeeds"
          // then), or has changes, it becomes the published branch again.
          const dirty = (yield* git(clone, ["status", "--porcelain"])) !== "";
          const ahead = (yield* git(clone, ["rev-parse", "HEAD"])) !== (yield* git(clone, ["rev-parse", "FETCH_HEAD"]));
          const reset = forward.code !== 0 || dirty || ahead;
          if (reset) {
            yield* git(clone, ["reset", "--quiet", "--hard", "FETCH_HEAD"]);
            yield* git(clone, ["clean", "-ffdxq"]);
          }
          return { url, from: from === "" ? null : from, to: yield* git(clone, ["rev-parse", "HEAD"]), reset };
        }),
      };
    }),
  );
