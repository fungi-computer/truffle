import { constants, realpathSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import * as Result from "effect/Result";
import { parse } from "shell-quote";
import { z } from "zod";
import type { LinuxSandboxProfile } from "./private-local-sandbox-policy.js";

/** What one launch let a command write, kept to explain a refusal afterwards. */
export type SandboxWrites = Readonly<{
  /** The Agent's folder: Git reports its own paths relative to it. */
  folder: string;
  granted: readonly string[];
  /** Read-only on purpose even inside a grant: Git administration, .fungi. */
  guarded: readonly string[];
  /** Read-only mode's folder, which Linux binds over the private /tmp. */
  readOnlyFolder: readonly string[];
}>;

/** The same profile that bwrap or Seatbelt enforces, as facts about writes. */
export function sandboxWrites(
  profile: LinuxSandboxProfile,
  platform: "linux" | "darwin",
): SandboxWrites {
  const workspace = profile.mode === "workspace";
  // Seatbelt grants no package caches, and its temp keeps the host's own path.
  const roots =
    platform === "linux"
      ? [...profile.writable, "/tmp"]
      : [
          ...(workspace ? [profile.writableRoot] : []),
          realpathSync(profile.temporaryDirectory),
        ];
  return {
    folder: profile.writableRoot,
    granted:
      workspace && profile.memory !== undefined
        ? [...roots, profile.memory]
        : roots,
    // These are already launch-policy facts. Do not canonicalize them again
    // for an optional hint; enforcement owns its logical/resolved protections.
    guarded: profile.readOnly,
    readOnlyFolder: workspace ? [] : [profile.writableRoot],
  };
}

/** One finished command, as its launch and its output describe it. */
export type FinishedCommand = Readonly<{
  cwd: string;
  /** Shell text; absent for a direct executable. */
  shell: string | undefined;
  failed: boolean;
  /** Error output alone. */
  stderr: string;
  /** Output that may also hold ordinary text, such as a background log. */
  mixed: string;
}>;

/** Only the classification may leave this detector, never diagnostic text. */
export type SandboxRefusal = Readonly<{ kind: "possible-write-refusal" }>;

// How bwrap's read-only mounts (EROFS, EBUSY) and Seatbelt (EPERM) refuse a
// write. EACCES is neither: that is an ordinary file permission.
const refusalWords =
  /\b(?:EROFS|EPERM|EBUSY|read-only file system|operation not permitted|device or resource busy)\b/iu;
const quotedText = /'[^']+'|"[^"]+"|`[^`]+`|‘[^‘’]+’/gu;
// Hint-only ceilings, not permission policy. Text work has fixed counts, not a
// timer: 16 KiB per stream, 16 reasons per stream, three preceding lines each,
// 32 distinct raw names across both streams, then at most two filesystem tries.
const tailBytes = 16 * 1_024;
const maximumNames = 32;

/**
 * Find a possible refused write. Program output is not proof of a denial:
 * an error must name a path that this launch did not let the command write,
 * and that the person could write without the sandbox.
 */
export async function findSandboxRefusal(
  writes: SandboxWrites,
  command: FinishedCommand,
): Promise<SandboxRefusal | undefined> {
  const bases = [...new Set([command.cwd, writes.folder])];
  // Finish the shared raw-name budget before any path work. Then compare
  // folders before starting the at-most-two filesystem tries.
  const paths = refusalNames(command)
    .filter(inspectablePath)
    .flatMap((name) => bases.map((base) => resolve(base, name)))
    .filter(
      (path) =>
        inspectablePath(path) && possiblyRefused(writes, path, command.failed),
    )
    .slice(0, 2);
  for (const path of paths)
    if (await writableByPerson(path)) return { kind: "possible-write-refusal" };
  return undefined;
}

const duplicateOutput = z.object({ op: z.literal(">&") });

/** Whether shell text sends error output to standard output. */
export function mergesErrorOutput(shell: string): boolean {
  const tokens = shellTokens(shell);
  return tokens.some(
    (token, index) =>
      duplicateOutput.safeParse(token).success &&
      tokens[index - 1] === "2" &&
      tokens[index + 1] === "1",
  );
}

function shellTokens(shell: string): ReturnType<typeof parse> {
  return Result.getOrElse(
    Result.try(() => parse(shell, {})),
    () => [],
  );
}

/** Decode only a bounded suffix; a cut first line has no diagnostic meaning. */
function tailLines(text: string): string[] {
  const bytes = Buffer.from(text.slice(-tailBytes));
  const cut = text.length > tailBytes || bytes.length > tailBytes;
  const lines = bytes.subarray(-tailBytes).toString("utf8").split("\n");
  if (cut) lines.shift();
  return lines;
}

/** Latest reasons first. No resolve, comparison or I/O precedes the name cap. */
function refusalNames(command: FinishedCommand): string[] {
  const seen = new Set<string>();
  const runsGit =
    command.mixed !== "" &&
    command.shell !== undefined &&
    shellTokens(command.shell).includes("git");
  const streams = [
    { text: command.stderr, eligible: () => true },
    {
      text: command.mixed,
      eligible: (line: string) =>
        command.failed || (runsGit && /^(?:fatal|error): /u.test(line)),
    },
  ];
  for (const { text, eligible } of streams)
    for (const name of namesIn(text, eligible, seen)) {
      if (seen.has(name)) continue;
      if (seen.size === maximumNames) return [];
      seen.add(name);
    }
  return [...seen];
}

/** Overlapping three-line contexts are parsed only once. */
function* namesIn(
  text: string,
  eligible: (line: string) => boolean,
  seen: ReadonlySet<string>,
): Generator<string> {
  const lines = tailLines(text);
  const visited = new Set<string>();
  let reasons = 0;
  for (let index = lines.length - 1; index >= 0 && reasons < 16; index -= 1) {
    const line = lines[index] ?? "";
    if (!refusalWords.test(line)) continue;
    reasons += 1;
    if (!eligible(line)) continue;
    for (const context of lines
      .slice(Math.max(0, index - 3), index + 1)
      .reverse()) {
      if (visited.has(context)) continue;
      visited.add(context);
      yield* namedPaths(context, seen, refusalWords.exec(context)?.index);
    }
  }
}

/**
 * Everything in one error line that could be the path it is about. An earlier
 * line, without the reason itself, must quote the path or write it with a "/".
 */
function* namedPaths(
  line: string,
  seen: ReadonlySet<string>,
  reasonAt?: number,
): Generator<string> {
  for (const [text] of line.matchAll(quotedText)) {
    const name = text.slice(1, -1);
    if (!seen.has(name)) yield name;
  }
  for (const [text] of line.matchAll(/\S+/gu)) {
    const word = trimPathPunctuation(text);
    if (word.includes("/")) yield word;
  }
  if (reasonAt === undefined) return;
  // "sh: 1: cannot create notes.txt: Read-only file system"
  const subject = /\s([^\s:]+):\s*$/u.exec(line.slice(0, reasonAt))?.[1];
  if (subject !== undefined) yield trimPathPunctuation(subject);
}

/** Scan each end once; an unanchored suffix regex retries at every dot. */
function trimPathPunctuation(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && "('\"`[".includes(word.charAt(start))) start += 1;
  while (end > start && ")'\"`],;:.".includes(word.charAt(end - 1))) end -= 1;
  return word.slice(start, end);
}

function possiblyRefused(
  writes: SandboxWrites,
  path: string,
  failed: boolean,
): boolean {
  const guard = deepest(writes.guarded, path);
  const closed = Math.max(guard, deepest(writes.readOnlyFolder, path));
  if (closed < deepest(writes.granted, path)) return false;
  // A command that went on to succeed did not need its caches or logs.
  // Git's folders are different: a later command hides their refusal.
  return failed || guard !== -1 || path.split(sep).includes(".git");
}

/** Length of the most specific root holding the path; -1 when none does. */
function deepest(roots: readonly string[], path: string): number {
  let length = -1;
  for (const root of roots)
    if (
      path === root ||
      path.startsWith(root.endsWith(sep) ? root : root + sep)
    )
      length = Math.max(length, root.length);
  return length;
}

/** Bound the raw name too: resolve() must not erase thousands of a/../ pairs. */
function inspectablePath(path: string): boolean {
  return (
    !path.includes("\0") &&
    Buffer.byteLength(path) <= 1_024 &&
    path.split(sep).length <= 32
  );
}

// One physical probe at a time; identical concurrent refusals share it.
// Keep the slot until actual I/O settles, even if its public answer timed out.
let pending: { path: string; result: Promise<boolean> } | undefined;

async function writableByPerson(path: string): Promise<boolean> {
  if (pending !== undefined)
    return pending.path === path ? pending.result : false;
  const controller = new AbortController();
  const work = (async () => {
    try {
      const entry = await lstat(path).catch((cause: unknown) => {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ENOENT"
        )
          return undefined;
        throw cause;
      });
      controller.signal.throwIfAborted();
      if (entry?.isSymbolicLink()) return false;
      const parent = dirname(path);
      const folder = await lstat(parent);
      controller.signal.throwIfAborted();
      if (!folder.isDirectory()) return false;
      await access(parent, constants.W_OK);
      return !controller.signal.aborted;
    } catch {
      return false;
    }
  })();
  // Only I/O has a deadline: 50 ms per try, at most 100 ms per result.
  // No ancestor search or cache: three requests per try, six per result.
  let timer: ReturnType<typeof setTimeout>;
  const result = Promise.race([
    work,
    new Promise<boolean>((finish) => {
      timer = setTimeout(() => {
        controller.abort();
        finish(false);
      }, 50);
    }),
  ]);
  pending = { path, result };
  void work.finally(() => {
    clearTimeout(timer);
    pending = undefined;
  });
  return result;
}

/** Advice, not attestation: even an existing path can be program-controlled. */
export function sandboxRefusalHint(): string {
  return "The sandbox may have blocked a write. If the task requires that write, ask the person for approval: call exec again with only the required command and escape: {justification}, explaining why it needs to run outside the sandbox.";
}
