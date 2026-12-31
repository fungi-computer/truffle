import { asFailure } from "./local-failure.js";
import { assertLocalWorkingFolder } from "./private-local-working-folder.js";
import {
  constants,
  type BigIntStats,
  type Dir,
  type Dirent,
  type Stats,
} from "node:fs";
import {
  lstat,
  open,
  opendir,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";
import { correlationKey } from "@fungi.computer/cairn";
import {
  FilesEditError,
  maximumSkippedPaths,
  type FilesPort,
} from "@fungi.computer/knapsack";
import { SearchVisibility } from "@fungi.computer/knapsack/files-search";
import {
  imageReadResult,
  imageSniffBytes,
  imageTooLargeMessage,
  sniffImageMimeType,
} from "@fungi.computer/knapsack/files-read";
import type { InvocationContext } from "@fungi.computer/mycelium";
import type { LocalPermissionMode } from "./private-local-permission-mode.js";
import { setImmediate } from "node:timers/promises";
import { RE2JS } from "re2js";
import { createPrivateFilesPatch } from "./private-files-patch.js";
import {
  fitLocalImage,
  maximumLocalImageInputBytes,
} from "./local-image-fit.js";
import type { LocalSandboxLaunch } from "./private-invocation-computer.js";

/** Same live authority as exec; the policy module owns protected-path checks. */
export type LocalSandboxWrites = Readonly<{
  assertWrite(paths: readonly string[]): void;
  /** Paths the live mode hides from commands (none in Full access); Files
   * reads, listings and searches treat them as absent. */
  hiddenRecords(): readonly string[];
  launch: LocalSandboxLaunch;
}>;

const readOnlyFilesMessage = "Read-only mode: switch to Workspace to edit";

/** An expected Files refusal, not a proposal for an approval. */
class ReadOnlyFilesRefusal extends FilesEditError {
  constructor(path: string) {
    super("read-only", path, readOnlyFilesMessage);
    this.name = "ReadOnlyFilesRefusal";
    this.message = readOnlyFilesMessage;
  }
}

/**
 * The largest text file an edit changes and a search reads whole. An edit of
 * 8 MiB holds the service for about a third of a second.
 */
const maximumFileBytes = 8 * 1_024 * 1_024;
/** A NUL byte in this first part marks a binary file, as git and grep judge. */
const binarySniffBytes = 8_192;
/** Search lets other chats go on after this much text. */
const searchTurnCharacters = 1_024 * 1_024;

/**
 * Hidden scan work for one glob or grep: directory entries admitted to the
 * walk (gitignored and `.git` entries are never admitted) and file bytes read.
 * The result limit counts returned results; these bound the work behind them.
 */
export type ScanBounds = Readonly<{ candidates: number; bytes: number }>;
const defaultScanBounds: ScanBounds = {
  candidates: 50_000,
  bytes: 64 * 1_024 * 1_024,
};
const utf8 = new TextEncoder();

type RootedPath = Readonly<{
  requested: string;
  resolved: string;
}>;

type WalkEntry = Readonly<{
  relativePath: string;
  resolvedPath: string;
  isDirectory: boolean;
  isFile: boolean;
  size: number;
}>;

type LineMatcher = (line: string) => boolean;
type ListInput = Parameters<FilesPort["list"]>[0];
type GlobInput = Parameters<FilesPort["glob"]>[0];
type GrepInput = Parameters<FilesPort["grep"]>[0];
type SearchOutput = Awaited<ReturnType<FilesPort["list"]>>;
type Found = SearchOutput["results"][number];
type TreeSearch =
  | Readonly<{ kind: "glob"; input: GlobInput }>
  | Readonly<{ kind: "grep"; input: GrepInput }>;
type Search = TreeSearch | Readonly<{ kind: "list"; input: ListInput }>;
type OpenFile = Readonly<{
  handle: Awaited<ReturnType<typeof open>>;
  size: number;
}>;

/** Safe Files path failures surfaced across the workerd binding boundary. */
export class FilesPathError extends Error {
  readonly code: "ENOENT" | undefined;

  constructor(
    readonly reason: "outside-root" | "not-found" | "not-file",
    requested: string,
  ) {
    const description = {
      "outside-root": "Files path resolves outside the invocation root",
      "not-found": "Files path does not exist",
      "not-file": "Files path is not a file",
    }[reason];
    super(`${description}: ${requested}`);
    this.name = "FilesPathError";
    // Optional instruction and skill reads retain Node's missing-file signal.
    this.code = reason === "not-found" ? "ENOENT" : undefined;
  }
}

function missingPath(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}

/**
 * Bun's realpath on macOS opens what it names, so a unix socket (EOPNOTSUPP;
 * ENXIO on Linux) or a file without read permission (EACCES, EPERM) fails here
 * instead of where the type is checked or the file is read.
 */
const unopenableCodes = new Set(["EOPNOTSUPP", "ENXIO", "EACCES", "EPERM"]);

/**
 * `realpath`, or for an entry it cannot open, its folder's canonical pathname
 * plus its own name. A symlink needs the open to be followed, so it stays
 * refused.
 */
export async function canonicalPathname(
  candidate: string,
  resolvePath: (path: string) => Promise<string> = realpath,
): Promise<string> {
  try {
    return await resolvePath(candidate);
  } catch (cause) {
    if (
      !(cause instanceof Error && "code" in cause) ||
      !unopenableCodes.has(String(cause.code)) ||
      (await lstat(candidate)).isSymbolicLink()
    )
      throw cause;
    return join(await resolvePath(dirname(candidate)), basename(candidate));
  }
}

async function existingRealpath(
  candidate: string,
  requested: string,
  root?: string,
): Promise<string> {
  try {
    return await canonicalPathname(candidate);
  } catch (cause) {
    if (missingPath(cause)) {
      if (root !== undefined) await assertLocalWorkingFolder(root);
      throw new FilesPathError("not-found", requested);
    }
    throw cause;
  }
}

/** One explicit bound on walked entries and one on bytes read. */
class ScanBudget {
  private bytes = 0;
  private candidates = 0;
  exhausted = false;

  constructor(private readonly bounds: ScanBounds) {}

  admitCandidate(): boolean {
    if (this.candidates === this.bounds.candidates) {
      this.exhausted = true;
      return false;
    }
    this.candidates += 1;
    return true;
  }

  admitBytes(bytes: number): boolean {
    if (bytes > this.bounds.bytes - this.bytes) {
      this.exhausted = true;
      return false;
    }
    this.bytes += bytes;
    return true;
  }
}

function checkCancellation(context: InvocationContext): void {
  context.signal.throwIfAborted();
}

// Grep skips unsupported text; filesystem failures are reported separately.
class FilesTextError extends Error {
  override readonly name = "FilesTextError";
}

/** Notes only load ordinary files, never a link or a special file. */
class FilesLinkedError extends Error {
  readonly code = "ELOOP";

  constructor(path: string) {
    super(`Files path is not an ordinary file: ${path}`);
    this.name = "FilesLinkedError";
  }
}

function decodeUtf8(data: Uint8Array, path: string, moreBytesRemain = false) {
  try {
    const content = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(data, { stream: moreBytesRemain });
    const bytes = utf8.encode(content).byteLength;
    if (bytes === 0 && data.byteLength > 0) {
      throw new Error(`Files read cannot advance a UTF-8 page: ${path}`);
    }
    return { content, bytes };
  } catch (cause) {
    throw new FilesTextError(`Files path is not valid UTF-8: ${path}`, {
      cause,
    });
  }
}

function entryType(
  metadata: Stats | Dirent,
  path: string,
): "file" | "directory" | "symlink" {
  if (metadata.isSymbolicLink()) return "symlink";
  if (metadata.isFile()) return "file";
  if (metadata.isDirectory()) return "directory";
  throw new Error(`Files path has an unsupported filesystem type: ${path}`);
}

/** Whether the directory entry carries its own type; some filesystems report none. */
function typed(entry: Dirent): boolean {
  return (
    entry.isFile() ||
    entry.isDirectory() ||
    entry.isSymbolicLink() ||
    entry.isSocket() ||
    entry.isFIFO() ||
    entry.isBlockDevice() ||
    entry.isCharacterDevice()
  );
}

function outputPath(parent: string, child: string): string {
  if (isAbsolute(parent)) return resolve(parent, child);
  return parent === "." ? child : normalize(join(parent, child));
}

function lineMatcher(
  pattern: string,
  regex: boolean,
  ignoreCase: boolean,
): LineMatcher {
  if (regex) {
    let compiled: RE2JS;
    try {
      compiled = RE2JS.compile(
        pattern,
        ignoreCase ? RE2JS.CASE_INSENSITIVE : 0,
      );
    } catch (cause) {
      throw new Error("Files grep pattern is not supported by RE2", { cause });
    }
    return (line) => compiled.test(line);
  }
  if (!ignoreCase) return (line) => line.includes(pattern);
  const foldedPattern = pattern.toLowerCase();
  return (line) => line.toLowerCase().includes(foldedPattern);
}

async function appendMatchingLines(
  matches: Found[],
  path: string,
  content: string,
  matchesLine: LineMatcher,
  limit: number,
  context: InvocationContext,
): Promise<boolean> {
  let unbroken = 0;
  const lines = content.split(/\r\n|\n|\r/u);
  if (content.endsWith("\n") || content.endsWith("\r")) lines.pop();

  for (const [index, line] of lines.entries()) {
    checkCancellation(context);
    unbroken += line.length;
    if (unbroken >= searchTurnCharacters) {
      unbroken = 0;
      await setImmediate();
    }
    if (!matchesLine(line)) continue;
    if (matches.length === limit) return true;
    matches.push({ path, line: index + 1, text: line });
  }
  return false;
}

type FileHandle = Awaited<ReturnType<typeof open>>;

/** The checked pathname must still resolve to itself and name this object. */
async function assertStillNamed(
  path: RootedPath,
  held: Stats,
  operation: "read" | "list" | "replace",
): Promise<void> {
  const current = await existingRealpath(path.resolved, path.requested);
  const named = current === path.resolved ? await stat(current) : undefined;
  if (named?.dev !== held.dev || named.ino !== held.ino)
    throw new Error(
      `Files path changed during ${operation}: ${path.requested}`,
    );
}

/**
 * Open a checked pathname and bind the descriptor to that check. A
 * sandboxed child can swap a selected-folder entry (or one of its folders)
 * for a symlink between the containment check and open, so the pathname is
 * re-resolved after open and must still name the object just opened. A file's
 * later reads go through this descriptor, never the pathname; a directory's
 * entries are reached as `heldAddress` says.
 */
async function openChecked(
  path: RootedPath,
  operation: "read" | "list" | "replace",
  context: InvocationContext,
): Promise<Readonly<{ handle: FileHandle; metadata: Stats }>> {
  checkCancellation(context);
  let handle: FileHandle;
  try {
    // O_NONBLOCK prevents a swapped-in pipe waiting forever for a writer.
    // The descriptor type and checked pathname are still verified below.
    handle = await open(
      path.resolved,
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
  } catch (cause) {
    if (missingPath(cause))
      throw new FilesPathError("not-found", path.requested);
    throw cause;
  }
  try {
    checkCancellation(context);
    const metadata = await handle.stat();
    await assertStillNamed(path, metadata, operation);
    return { handle, metadata };
  } catch (cause) {
    await handle.close();
    throw cause;
  }
}

async function openRegularFile(
  path: RootedPath,
  context: InvocationContext,
): Promise<OpenFile> {
  const { handle, metadata } = await openChecked(path, "read", context);
  if (!metadata.isFile()) {
    await handle.close();
    throw new FilesPathError("not-file", path.requested);
  }
  return { handle, size: metadata.size };
}

/**
 * macOS volfs names an object by volume and file number, so a lookup finds it
 * wherever it has been moved. The kernel does that by turning the name back into
 * the object's current pathname (see `heldAddress`). macOS cannot list a
 * directory through /dev/fd.
 */
export function darwinObjectPath(
  object: Pick<BigIntStats, "dev" | "ino">,
): string {
  return `/.vol/${String(object.dev)}/${String(object.ino)}`;
}

/** Whether this volume answers for the held directory under /.vol. */
async function volumeNames(path: string, held: BigIntStats): Promise<boolean> {
  try {
    const named = await stat(`${path}/.`, { bigint: true });
    return named.dev === held.dev && named.ino === held.ino;
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "ENOENT" ||
        cause.code === "ENOTSUP" ||
        cause.code === "ENOTDIR")
    )
      return false;
    throw cause;
  }
}

/** Where the entries of one checked, still-open directory are reached. */
type HeldAddress = Readonly<{
  path: string;
  /** Whether `path` follows the open object itself rather than its name. */
  followsObject: boolean;
  /** Refuses once a by-name `path` no longer names the open directory. */
  assertHeld: () => Promise<void>;
}>;

const followingObject = (path: string): HeldAddress => ({
  path,
  followsObject: true,
  assertHeld: () => Promise.resolve(),
});

/**
 * Address one directory that `openChecked` bound, for listing, reading and
 * writing its entries while a sandboxed child may swap its pathname. The handle
 * must stay open while the address is used: that keeps its file number from
 * being given to another object.
 *
 * Linux reaches the open object itself, so a swapped pathname cannot redirect
 * the work.
 *
 * macOS /.vol closes the deterministic swap only: a folder moved or replaced
 * before a system call is followed to the held object. XNU (vfs_lookup.c,
 * `vfs_getrealpath`) turns `/.vol/dev/ino/name` into a path string and then
 * looks it up by name, so a swap inside that one call can be followed, and
 * `assertHeld` does nothing on this route. `rename(temporary, leaf)` could
 * then land on a same-named file outside the root. Tracked in
 * issues/local-files-containment/01-macos-within-syscall-swap.md.
 *
 * A volume without /.vol is weaker still: it uses the checked pathname and
 * re-checks it before and after each operation, so a swap there and back between
 * two checks could slip through.
 */
async function heldAddress(
  handle: FileHandle,
  metadata: Stats,
  directory: RootedPath,
  operation: "list" | "replace",
): Promise<HeldAddress> {
  if (process.platform === "linux")
    return followingObject(`/proc/self/fd/${String(handle.fd)}`);
  if (process.platform === "darwin") {
    // Exact numbers: a file number can exceed what a double holds.
    const held = await handle.stat({ bigint: true });
    const path = darwinObjectPath(held);
    if (await volumeNames(path, held)) return followingObject(path);
  }
  return {
    path: directory.resolved,
    followsObject: false,
    assertHeld: () => assertStillNamed(directory, metadata, operation),
  };
}

/** One checked directory, read through the address bound to that check. */
type CheckedDirectory = Readonly<{
  entries: Dir | readonly Dirent[];
  /** The type and size of one entry, without following a symlink. */
  entryMetadata: (name: string) => Promise<Stats>;
  close: () => Promise<void>;
}>;

async function openCheckedDirectory(
  directory: RootedPath,
  context: InvocationContext,
): Promise<CheckedDirectory> {
  const { handle, metadata } = await openChecked(directory, "list", context);
  try {
    const held = await heldAddress(handle, metadata, directory, "list");
    let entries: CheckedDirectory["entries"];
    if (held.followsObject) entries = await opendir(held.path);
    else {
      // All names at once, so none is used before the second check.
      await held.assertHeld();
      entries = await readdir(held.path, { withFileTypes: true });
      await held.assertHeld();
    }
    return {
      entries,
      entryMetadata: async (name) => {
        const entry = await lstat(join(held.path, name));
        await held.assertHeld();
        return entry;
      },
      // Iterating to the end closes the Dir; the descriptor is closed here.
      close: () => handle.close(),
    };
  } catch (cause) {
    await handle.close();
    throw cause;
  }
}

/** Bytes per replacement write; cancellation is checked between them. */
const replaceChunkBytes = 16 * 1_024;

/**
 * Replace one checked file atomically, inside the folder it was checked in.
 * The folder is held by a descriptor bound to that check, and the leaf is never
 * followed as a symlink. On Linux a sandboxed child swapping the folder cannot
 * redirect the read or the write; macOS still has a race within one system call
 * (see `heldAddress`). The new bytes go to a fresh temporary file in that held
 * folder, are synced, and are renamed over the leaf only while the leaf is still the
 * file that was read; any interruption before the rename leaves it whole.
 */
async function replaceChecked(
  path: RootedPath,
  input: Readonly<{ path: string; expectedContent: string; content: string }>,
  context: InvocationContext,
  admitWrite: () => void,
): Promise<number> {
  const { handle: folder, metadata: folderMetadata } = await openChecked(
    { requested: path.requested, resolved: dirname(path.resolved) },
    "replace",
    context,
  );
  try {
    if (!folderMetadata.isDirectory())
      throw new Error(`Files path changed during replace: ${path.requested}`);
    const held = await heldAddress(
      folder,
      folderMetadata,
      { requested: path.requested, resolved: dirname(path.resolved) },
      "replace",
    );
    const leaf = join(held.path, basename(path.resolved));
    const original = await readHeldLeaf(leaf, path, context);
    await held.assertHeld();
    if (original.content !== input.expectedContent)
      throw changedSinceRead(input.path);
    const content = utf8.encode(input.content);
    if (content.byteLength > maximumFileBytes) {
      throw new FilesEditError(
        "file-too-large",
        input.path,
        `Result exceeds ${String(maximumFileBytes)} bytes; change it with a command instead`,
      );
    }
    checkCancellation(context);
    admitWrite();
    await held.assertHeld();
    const temporary = join(
      held.path,
      `.${basename(path.resolved)}.${correlationKey()}.fungi-replace`,
    );
    const staged = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      try {
        await held.assertHeld();
        await staged.chmod(original.metadata.mode & 0o7777);
        let written = 0;
        while (written < content.byteLength) {
          const next = await staged.write(
            content,
            written,
            Math.min(replaceChunkBytes, content.byteLength - written),
            written,
          );
          written += next.bytesWritten;
          checkCancellation(context);
        }
        await staged.sync();
      } finally {
        await staged.close();
      }
      checkCancellation(context);
      const current = await lstat(leaf);
      if (
        current.dev !== original.metadata.dev ||
        current.ino !== original.metadata.ino
      )
        throw new Error(`Files path changed during replace: ${path.requested}`);
      // Another program wrote to the same file since this edit read it.
      if (
        current.size !== original.metadata.size ||
        current.mtimeMs !== original.metadata.mtimeMs
      )
        throw changedSinceRead(input.path);
      await held.assertHeld();
      await rename(temporary, leaf);
      await held.assertHeld();
    } catch (cause) {
      await discardStaged(temporary, cause);
    }
    await folder.sync();
    return content.byteLength;
  } finally {
    await folder.close();
  }
}

const changedSinceRead = (path: string) =>
  new FilesEditError(
    "conflict",
    path,
    "File changed since it was read; read it again before editing",
  );

/** The held folder's leaf, opened without following a symlink, and its whole text. */
async function readHeldLeaf(
  leaf: string,
  path: RootedPath,
  context: InvocationContext,
): Promise<Readonly<{ content: string; metadata: Stats }>> {
  checkCancellation(context);
  let handle: FileHandle;
  try {
    handle = await open(leaf, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (cause) {
    if (missingPath(cause))
      throw new FilesPathError("not-found", path.requested);
    // The checked leaf is a regular file; a symlink here was swapped in.
    if (cause instanceof Error && "code" in cause && cause.code === "ELOOP")
      throw new Error(`Files path changed during replace: ${path.requested}`, {
        cause,
      });
    throw cause;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile())
      throw new FilesPathError("not-file", path.requested);
    return {
      content: await readOpenText(
        { handle, size: metadata.size },
        path,
        context,
      ),
      metadata,
    };
  } finally {
    await handle.close();
  }
}

/** Why the replacement stopped, and that its temporary file is still there. */
function leftoverFailure(stopped: Error, cleanup: Error) {
  return new AggregateError(
    [stopped, cleanup],
    `${stopped.message.replace(/\.$/u, "")}. Its temporary file remains.`,
    { cause: stopped },
  );
}

/** Remove an unrenamed temporary file, then report why the replacement stopped. */
async function discardStaged(
  temporary: string,
  cause: unknown,
): Promise<never> {
  try {
    await unlink(temporary);
  } catch (cleanup) {
    if (!missingPath(cleanup))
      throw leftoverFailure(
        asFailure(cause, "Files replace stopped"),
        asFailure(cleanup, "Temporary file removal failed"),
      );
  }
  throw cause;
}

/**
 * One canonical invocation root and every pathname decision made beneath it.
 *
 * Same-user containment; each opened file is re-bound to its checked path.
 */
class InvocationRoot {
  static async capture(
    path: string,
    hidden: () => readonly string[],
  ): Promise<InvocationRoot> {
    return new InvocationRoot(await realpath(resolve(path)), hidden);
  }

  private constructor(
    readonly canonicalPath: string,
    private readonly hidden: () => readonly string[],
  ) {}

  /** Whether the live mode hides this path from the Agent, as commands see it. */
  hides(path: string): boolean {
    return this.hidden().some((record) => within(record, path));
  }

  async existing(
    requested: string,
    context: InvocationContext,
  ): Promise<RootedPath> {
    checkCancellation(context);
    const candidate = isAbsolute(requested)
      ? resolve(requested)
      : resolve(this.canonicalPath, requested);
    this.assertContained(candidate, requested);
    const resolvedPath = await existingRealpath(
      candidate,
      requested,
      this.canonicalPath,
    );
    this.assertContained(resolvedPath, requested);
    // A hidden record is absent to the Agent, exactly as the child's mask shows it.
    if (this.hides(candidate) || this.hides(resolvedPath))
      throw new FilesPathError("not-found", requested);
    return { requested, resolved: resolvedPath };
  }

  async walked(
    candidate: string,
    requested: string,
    context: InvocationContext,
  ): Promise<string> {
    checkCancellation(context);
    const resolvedPath = await existingRealpath(
      candidate,
      requested,
      this.canonicalPath,
    );
    this.assertContained(resolvedPath, requested);
    return resolvedPath;
  }

  private assertContained(candidate: string, requested: string): void {
    if (within(this.canonicalPath, candidate)) return;
    throw new FilesPathError("outside-root", requested);
  }
}

function within(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return (
    fromRoot === "" ||
    (!fromRoot.startsWith(`..${sep}`) &&
      fromRoot !== ".." &&
      !isAbsolute(fromRoot))
  );
}

async function readBytesAt(
  file: OpenFile,
  path: RootedPath,
  position: number,
  length: number,
  context: InvocationContext,
): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.min(length, file.size - position));
  let bytesRead = 0;
  while (bytesRead < buffer.byteLength) {
    checkCancellation(context);
    const next = await file.handle.read(
      buffer,
      bytesRead,
      buffer.byteLength - bytesRead,
      position + bytesRead,
    );
    if (next.bytesRead === 0)
      throw new Error(`Files path changed during read: ${path.requested}`);
    bytesRead += next.bytesRead;
  }
  return buffer;
}

async function readPage(
  path: RootedPath,
  offset: number,
  limit: number,
  context: InvocationContext,
) {
  const file = await openRegularFile(path, context);
  try {
    if (offset > file.size)
      throw new Error(`Files read offset exceeds file size: ${path.requested}`);
    if (offset === file.size) {
      return {
        path: path.requested,
        content: "",
        offset,
        nextOffset: null,
        truncated: false,
      };
    }
    if (offset === 0) {
      const head = await readBytesAt(file, path, 0, imageSniffBytes, context);
      const mimeType = sniffImageMimeType(head);
      if (mimeType !== undefined) {
        if (file.size > maximumLocalImageInputBytes)
          throw new Error(
            imageTooLargeMessage(
              path.requested,
              file.size,
              maximumLocalImageInputBytes,
            ),
          );
        // Every image is shrunk here, before it becomes an image part.
        const { bytes, shrunk } = await fitLocalImage(
          path.requested,
          await readBytesAt(file, path, 0, file.size, context),
          context.signal,
        );
        return imageReadResult(path.requested, "image/jpeg", bytes, shrunk);
      }
    }
    const requestedBytes = Math.min(limit, file.size - offset);
    const buffer = await readBytesAt(
      file,
      path,
      offset,
      requestedBytes,
      context,
    );
    const bytesRead = buffer.byteLength;
    const page = decodeUtf8(
      buffer,
      path.requested,
      offset + bytesRead < file.size,
    );
    const nextOffset = offset + page.bytes;
    return {
      path: path.requested,
      content: page.content,
      offset,
      nextOffset: nextOffset < file.size ? nextOffset : null,
      truncated: nextOffset < file.size,
    };
  } finally {
    await file.handle.close();
  }
}

async function readBoundedText(
  path: RootedPath,
  context: InvocationContext,
): Promise<string> {
  const file = await openRegularFile(path, context);
  try {
    return await readOpenText(file, path, context);
  } finally {
    await file.handle.close();
  }
}

/** The whole bounded UTF-8 text of one already-bound open file. */
async function readOpenText(
  file: OpenFile,
  path: RootedPath,
  context: InvocationContext,
): Promise<string> {
  if (file.size > maximumFileBytes) {
    throw new FilesTextError(
      `Files path exceeds the ${String(maximumFileBytes)}-byte bound: ${path.requested}`,
    );
  }
  // What is written to a growing log after it was opened is not read.
  const buffer = Buffer.alloc(file.size);
  let bytesRead = 0;
  while (bytesRead < buffer.byteLength) {
    checkCancellation(context);
    const next = await file.handle.read(
      buffer,
      bytesRead,
      buffer.byteLength - bytesRead,
      bytesRead,
    );
    if (next.bytesRead === 0) break;
    bytesRead += next.bytesRead;
  }
  return decodeUtf8(buffer.subarray(0, bytesRead), path.requested).content;
}

/** One file of a search: its text, or why its lines are not searched. */
type Candidate =
  | Readonly<{ kind: "text"; content: string }>
  | Readonly<{ kind: "binary" | "too-large" | "unreadable" | "out-of-scan" }>;

/** Read one search candidate; text that is not valid UTF-8 counts as binary. */
async function readCandidate(
  path: RootedPath,
  context: InvocationContext,
  admitBytes: (bytes: number) => boolean = () => true,
): Promise<Candidate> {
  try {
    const file = await openRegularFile(path, context);
    try {
      const head = await readBytesAt(file, path, 0, binarySniffBytes, context);
      // Pictures, archives and builds must not use up the scan of the text.
      if (head.includes(0)) return { kind: "binary" };
      if (file.size > maximumFileBytes) return { kind: "too-large" };
      if (!admitBytes(file.size)) return { kind: "out-of-scan" };
      return { kind: "text", content: await readOpenText(file, path, context) };
    } finally {
      await file.handle.close();
    }
  } catch (cause) {
    checkCancellation(context);
    if (cause instanceof FilesTextError) return { kind: "binary" };
    console.error("Local file search candidate unavailable", cause);
    return { kind: "unreadable" };
  }
}

function slashed(path: string): string {
  return path.split(sep).join("/");
}

async function readGitignore(
  root: InvocationRoot,
  directory: string,
  context: InvocationContext,
): Promise<string | undefined> {
  const candidate = join(directory, ".gitignore");
  try {
    await lstat(candidate);
  } catch (cause) {
    if (missingPath(cause)) return undefined;
    throw cause;
  }
  let resolved: string;
  try {
    resolved = await root.walked(candidate, candidate, context);
  } catch (cause) {
    if (cause instanceof FilesPathError) return undefined;
    throw cause;
  }
  const file = await readCandidate({ requested: candidate, resolved }, context);
  return file.kind === "text" ? file.content : undefined;
}

function visiblePath(
  root: InvocationRoot,
  visibility: SearchVisibility,
  path: string,
  isDirectory: boolean,
): Promise<boolean> {
  return visibility.visible(
    slashed(relative(root.canonicalPath, path)),
    isDirectory,
  );
}

async function* walkFiles(
  root: InvocationRoot,
  base: RootedPath,
  budget: ScanBudget,
  visibility: SearchVisibility,
  context: InvocationContext,
): AsyncGenerator<WalkEntry> {
  async function* visit(
    directory: string,
    relativeParent: string,
    ancestors: ReadonlySet<string>,
  ): AsyncGenerator<WalkEntry> {
    if (ancestors.has(directory)) return;
    const childAncestors = new Set(ancestors).add(directory);
    checkCancellation(context);
    const checked = await openCheckedDirectory(
      {
        requested:
          relativeParent === ""
            ? base.requested
            : outputPath(base.requested, relativeParent),
        resolved: directory,
      },
      context,
    );
    try {
      for await (const entry of checked.entries) {
        checkCancellation(context);
        const candidate = join(directory, entry.name);
        if (
          root.hides(candidate) ||
          !(await visiblePath(root, visibility, candidate, entry.isDirectory()))
        )
          continue;
        if (!budget.admitCandidate()) return;
        const relativePath =
          relativeParent === "" ? entry.name : join(relativeParent, entry.name);
        const resolvedPath = await root.walked(
          candidate,
          outputPath(base.requested, relativePath),
          context,
        );
        if (root.hides(resolvedPath)) continue;
        checkCancellation(context);
        const metadata = await stat(resolvedPath);
        const walkedEntry = {
          relativePath,
          resolvedPath,
          isDirectory: metadata.isDirectory(),
          isFile: metadata.isFile(),
          size: metadata.size,
        };
        yield walkedEntry;
        if (walkedEntry.isDirectory) {
          yield* visit(resolvedPath, relativePath, childAncestors);
          if (budget.exhausted) return;
        }
      }
    } finally {
      await checked.close();
    }
  }

  yield* visit(base.resolved, "", new Set());
}

async function grepFile(
  target: RootedPath,
  input: GrepInput,
  context: InvocationContext,
): Promise<SearchOutput> {
  const matches: Found[] = [];
  const content = await readBoundedText(target, context);
  const limited = await appendMatchingLines(
    matches,
    input.path,
    content,
    lineMatcher(input.pattern, input.regex, input.ignoreCase),
    input.limit,
    context,
  );
  return {
    path: input.path,
    results: matches,
    truncated: limited ? "limit" : null,
  };
}

/** One directory level; the entries past the limit are only witnessed, not returned. */
async function listLevel(
  root: InvocationRoot,
  directory: RootedPath,
  input: ListInput,
  visibility: SearchVisibility,
  context: InvocationContext,
): Promise<SearchOutput> {
  const { entries, entryMetadata, close } = await openCheckedDirectory(
    directory,
    context,
  );
  try {
    const results: Found[] = [];
    for await (const entry of entries) {
      checkCancellation(context);
      const candidate = join(directory.resolved, entry.name);
      if (
        root.hides(candidate) ||
        !(await visiblePath(root, visibility, candidate, entry.isDirectory()))
      )
        continue;
      if (results.length === input.limit) {
        return { path: input.path, results, truncated: "limit" };
      }
      const path = outputPath(input.path, entry.name);
      results.push({
        path,
        type: entryType(
          typed(entry) ? entry : await entryMetadata(entry.name),
          path,
        ),
      });
    }
    return { path: input.path, results, truncated: null };
  } finally {
    await close();
  }
}

/** One bounded walk for a glob or content search with an optional include glob. */
async function searchTree(
  root: InvocationRoot,
  directory: RootedPath,
  search: TreeSearch,
  bounds: ScanBounds,
  visibility: SearchVisibility,
  context: InvocationContext,
): Promise<SearchOutput> {
  const { input } = search;
  const pathPattern =
    search.kind === "glob" ? search.input.pattern : search.input.include;
  const matchesLine =
    search.kind === "grep"
      ? lineMatcher(
          search.input.pattern,
          search.input.regex,
          search.input.ignoreCase,
        )
      : undefined;
  const results: Found[] = [];
  const skipped: string[] = [];
  const found = (truncated: SearchOutput["truncated"]): SearchOutput => {
    const output = { path: input.path, results, truncated };
    if (skipped.length === 0) return output;
    const paths = skipped.slice(0, maximumSkippedPaths);
    return { ...output, skipped: { count: skipped.length, paths } };
  };
  const budget = new ScanBudget(bounds);
  for await (const entry of walkFiles(
    root,
    directory,
    budget,
    visibility,
    context,
  )) {
    checkCancellation(context);
    if (
      pathPattern !== undefined &&
      !matchesGlob(entry.relativePath, pathPattern)
    )
      continue;
    const path = outputPath(input.path, entry.relativePath);
    if (matchesLine === undefined) {
      if (results.length === input.limit) {
        return { path: input.path, results, truncated: "limit" };
      }
      results.push({
        path,
        type: entry.isDirectory ? "directory" : "file",
      });
      continue;
    }
    // Directories, special files and binary files hold no searchable lines;
    // skipping them is not a cut of the scan. Any other file is named.
    if (!entry.isFile) continue;
    const file = await readCandidate(
      { requested: path, resolved: entry.resolvedPath },
      context,
      (bytes) => budget.admitBytes(bytes),
    );
    if (file.kind === "out-of-scan") break;
    if (file.kind === "too-large" || file.kind === "unreadable")
      skipped.push(path);
    if (file.kind !== "text") continue;
    if (
      await appendMatchingLines(
        results,
        path,
        file.content,
        matchesLine,
        input.limit,
        context,
      )
    )
      return found("limit");
  }
  return found(budget.exhausted ? "scan" : null);
}

async function searchPath(
  root: InvocationRoot,
  search: Search,
  bounds: ScanBounds,
  context: InvocationContext,
): Promise<SearchOutput> {
  const { input } = search;
  const target = await root.existing(input.path, context);
  checkCancellation(context);
  const metadata = await stat(target.resolved);
  const visibility = new SearchVisibility((directory) =>
    readGitignore(root, join(root.canonicalPath, directory), context),
  );
  if (
    !(await visiblePath(
      root,
      visibility,
      target.resolved,
      metadata.isDirectory(),
    ))
  )
    return { path: input.path, results: [], truncated: null };
  if (metadata.isFile()) {
    if (search.kind === "glob")
      throw new Error(
        `Files glob needs a directory path, not a file: ${input.path}`,
      );
    if (search.kind === "grep") {
      if (search.input.include !== undefined)
        throw new Error(
          `Files grep include needs a directory path, not a file: ${input.path}`,
        );
      return await grepFile(target, search.input, context);
    }
    return {
      path: input.path,
      results: [{ path: input.path, type: "file" }],
      truncated: null,
    };
  }
  if (!metadata.isDirectory())
    throw new Error(`Files path is not a file or directory: ${input.path}`);
  if (search.kind === "list")
    return await listLevel(root, target, input, visibility, context);
  return await searchTree(root, target, search, bounds, visibility, context);
}

function createWriteQueue() {
  let tail = Promise.resolve();
  return async <Value>(operation: () => Promise<Value>): Promise<Value> => {
    const previous = tail;
    const gate = Promise.withResolvers<undefined>();
    tail = previous.then(() => gate.promise);
    await previous;
    try {
      return await operation();
    } finally {
      gate.resolve(undefined);
    }
  };
}

/**
 * Construct the private local Files port for one captured invocation root.
 *
 * Resolved paths stay under the captured canonical root, including admitted
 * in-root symlinks. Each opened file is re-bound to its checked path, and the
 * live mode's hidden records stay absent, so a sandboxed child cannot steer a
 * host read past either decision. Full access trusts the same-user host.
 */
export async function createPrivateInvocationFilesPort(
  path: string,
  scanBounds: ScanBounds = defaultScanBounds,
  sandbox?: LocalSandboxWrites,
  mode: () => LocalPermissionMode = () => "full-access",
): Promise<FilesPort> {
  const root = await InvocationRoot.capture(
    path,
    () => sandbox?.hiddenRecords() ?? [],
  );
  const write = createWriteQueue();
  const port: FilesPort = {
    maximumEditBytes: maximumFileBytes,
    assertEditable(requested) {
      if (mode() === "read-only") throw new ReadOnlyFilesRefusal(requested);
    },
    async read(input, context) {
      return await readPage(
        await root.existing(input.path, context),
        input.offset,
        input.limit,
        context,
      );
    },

    async readUnlinked(input, context) {
      try {
        const path = await root.existing(input.path, context);
        if (path.resolved !== resolve(root.canonicalPath, input.path))
          throw new FilesLinkedError(input.path);
        return await readPage(path, input.offset, input.limit, context);
      } catch (cause) {
        if (
          cause instanceof FilesPathError &&
          (cause.reason === "outside-root" || cause.reason === "not-file")
        )
          throw new FilesLinkedError(input.path);
        throw cause;
      }
    },

    async list(input, context) {
      return await searchPath(
        root,
        { kind: "list", input },
        scanBounds,
        context,
      );
    },
    async glob(input, context) {
      return await searchPath(
        root,
        { kind: "glob", input },
        scanBounds,
        context,
      );
    },
    async grep(input, context) {
      return await searchPath(
        root,
        { kind: "grep", input },
        scanBounds,
        context,
      );
    },

    async replace(input, context) {
      return await write(async () => {
        checkCancellation(context);
        port.assertEditable?.(input.path);
        const path = await root.existing(input.path, context);
        const bytes = await replaceChecked(path, input, context, () =>
          sandbox?.assertWrite([path.resolved]),
        );
        return { path: input.path, bytes };
      });
    },
  };
  // The native parser/patch engine still owns patch grammar. Its adapter must
  // accept the launch callback too; never parse patch headers here.
  const patch = await createPrivateFilesPatch(
    root.canonicalPath,
    port.read,
    sandbox?.launch,
  );
  if (patch === undefined) return Object.freeze(port);
  return Object.freeze({
    ...port,
    patch: (
      input: Parameters<NonNullable<FilesPort["patch"]>>[0],
      context: InvocationContext,
    ) =>
      write(async () => {
        checkCancellation(context);
        if (mode() === "read-only")
          throw new ReadOnlyFilesRefusal(root.canonicalPath);
        await assertLocalWorkingFolder(root.canonicalPath);
        return patch(input, context);
      }),
  });
}
