import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { z } from "zod";
import type { ChangeEntry } from "./private-local-computer-backend.js";

/**
 * Keeps a folder's own version of a file when the Computer's version is about to
 * replace or delete it.
 *
 * The Computer wins, so its version takes the file's name. That is only silent
 * when nobody changed the folder's file: when it is still the version both sides
 * last had (`agreed`), or already the same. Every other file is first copied to
 * Fungi's own folder and, once the Computer's files are in place, put beside the
 * original under a name that says what it is.
 *
 * What both sides had is kept on this machine across restarts. Losing it, or
 * being behind, only makes a copy too many.
 */
const heldSchema = z.strictObject({
  /** Where the file was, below the folder. */
  path: z.string(),
  version: z.string(),
  /** Its name in the `held` folder. */
  file: z.string(),
});
type Held = z.output<typeof heldSchema>;
const stateSchema = z.strictObject({
  agreed: z.array(z.tuple([z.string(), z.string()])),
  held: z.array(heldSchema),
});
type State = z.output<typeof stateSchema>;

export type ReadEntry = (path: string) => Promise<ChangeEntry | null>;

export class FolderCopies {
  readonly #root: string;
  readonly #home: string;
  readonly #agreed: Map<string, string>;
  #held: Held[];
  /** What the Computer read from this folder and has not confirmed yet. */
  readonly #offered = new Map<string, { rev: number; version: string }>();
  #changed = false;
  #saving: Promise<void> = Promise.resolve();

  private constructor(root: string, home: string, state: State) {
    this.#root = root;
    this.#home = home;
    this.#agreed = new Map(state.agreed);
    this.#held = state.held;
  }

  /** `home` is this attachment's own folder, outside the shared one. */
  static async open(root: string, home: string): Promise<FolderCopies> {
    await mkdir(join(home, "held"), { recursive: true, mode: 0o700 });
    let state: State = { agreed: [], held: [] };
    try {
      state = stateSchema.parse(
        JSON.parse(await readFile(join(home, "folder.json"), "utf8")),
      );
    } catch (error) {
      if (!hasCode(error, "ENOENT"))
        console.error("Could not read what an attached folder last had", error);
    }
    return new FolderCopies(root, home, state);
  }

  /** The Computer has read all of these entries of the folder. */
  offered(entries: readonly ChangeEntry[]): void {
    for (const entry of entries)
      this.#offered.set(this.#key(entry.path), {
        rev: entry.rev,
        version: versionOf(entry),
      });
  }

  /** The Computer has everything it read up to `rev`. */
  async confirmed(rev: number): Promise<void> {
    for (const [key, offer] of this.#offered)
      if (offer.rev <= rev) {
        this.#agree(key, offer.version);
        this.#offered.delete(key);
      }
    await this.#save();
  }

  /** The connection ended: what was read last may not have been saved. */
  disconnected(): void {
    this.#offered.clear();
  }

  /** Copy each file away that `incoming` would replace or delete unseen. */
  async hold(
    incoming: readonly ChangeEntry[],
    current: ReadEntry,
  ): Promise<void> {
    // A deleted folder and the files in it can name the same file.
    const seen = new Set<string>();
    const holdOnce = async (path: string, version?: string) => {
      if (seen.has(path)) return;
      seen.add(path);
      await this.#holdOne(path, version, current);
    };
    const holdEntry = async (entry: ChangeEntry) => {
      if (entry.kind !== "dir")
        for (const path of await filesBelow(entry.path)) await holdOnce(path);
      await holdOnce(entry.path, versionOf(entry));
    };
    try {
      for (let from = 0; from < incoming.length; from += 64)
        await Promise.all(incoming.slice(from, from + 64).map(holdEntry));
    } finally {
      await this.#save();
    }
  }

  async #holdOne(
    path: string,
    incoming: string | undefined,
    current: ReadEntry,
  ): Promise<void> {
    const there = await current(path);
    if (there === null || there.kind === "delete" || there.kind === "dir")
      return;
    const key = this.#key(path);
    const version = versionOf(there);
    if (
      version === incoming ||
      version === this.#agreed.get(key) ||
      version === this.#offered.get(key)?.version ||
      this.#held.some((held) => held.path === key && held.version === version)
    )
      return;
    const file = createHash("sha256")
      .update(`${key}\0${version}`)
      .digest("base64url");
    const to = join(this.#home, "held", file);
    // Left by a run that ended before it could write down that it had it.
    await rm(to, { force: true });
    await copyEntry(path, to);
    this.#held.push({ path: key, version, file });
    this.#changed = true;
  }

  /**
   * The Computer's files are in place. Put what was held beside them and return
   * the new names, below the folder.
   */
  async applied(incoming: readonly ChangeEntry[]): Promise<string[]> {
    for (const entry of incoming)
      this.#agree(this.#key(entry.path), versionOf(entry));
    const placed: string[] = [];
    const left: Held[] = [];
    for (const held of this.#held) {
      try {
        placed.push(
          await this.#place(join(this.#home, "held", held.file), held.path),
        );
      } catch (error) {
        // It stays in Fungi's folder and is tried again after the next push.
        console.error("Could not put a kept file in its folder", error);
        left.push(held);
      }
    }
    const done = this.#held.filter((held) => !left.includes(held));
    this.#held = left;
    if (done.length > 0) this.#changed = true;
    await this.#save();
    for (const held of done)
      await rm(join(this.#home, "held", held.file), { force: true });
    return placed;
  }

  async #place(from: string, key: string): Promise<string> {
    const folder = await this.#openFolder(dirname(key));
    await mkdir(join(this.#root, folder), { recursive: true });
    const extension = extname(key);
    const name = basename(key, extension);
    const day = new Date().toISOString().slice(0, 10);
    for (let count = 1; ; count++) {
      const label = count === 1 ? day : `${day} ${String(count)}`;
      const to = join(folder, `${name} (folder version ${label})${extension}`);
      try {
        await copyEntry(from, join(this.#root, to));
        return to;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
    }
  }

  /** `folder`, or another name for it where a file or link has taken its place. */
  async #openFolder(folder: string): Promise<string> {
    if (folder === ".") return folder;
    const parent = await this.#openFolder(dirname(folder));
    for (let count = 0; ; count++) {
      const label =
        count === 0
          ? ""
          : ` (folder version${count === 1 ? "" : ` ${String(count)}`})`;
      const path = join(parent, `${basename(folder)}${label}`);
      const kind = await kindOf(join(this.#root, path));
      if (kind === undefined || kind === "dir") return path;
    }
  }

  #key(path: string): string {
    return relative(this.#root, path);
  }

  #agree(key: string, version: string): void {
    const gone = version === "delete" || version === "dir";
    if (this.#agreed.get(key) === (gone ? undefined : version)) return;
    if (gone) this.#agreed.delete(key);
    else this.#agreed.set(key, version);
    this.#changed = true;
  }

  /** One at a time, so an older state never replaces a newer one. */
  #save(): Promise<void> {
    const write = () => this.#write();
    // A failed write reaches its own caller; the next one still runs.
    this.#saving = this.#saving.then(write, write);
    return this.#saving;
  }

  async #write(): Promise<void> {
    if (!this.#changed) return;
    this.#changed = false;
    const next = join(this.#home, "folder.next.json");
    try {
      await writeFile(
        next,
        JSON.stringify({ agreed: [...this.#agreed], held: this.#held }),
        { mode: 0o600, flush: true },
      );
      await rename(next, join(this.#home, "folder.json"));
    } catch (error) {
      this.#changed = true;
      throw error;
    }
  }
}

/** Forget a detached folder, but never a file that could not be put back in it. */
export async function forgetFolder(home: string): Promise<void> {
  await rm(join(home, "folder.json"), { force: true });
  for (const folder of [join(home, "held"), home])
    try {
      await rmdir(folder);
    } catch (error) {
      if (hasCode(error, "ENOENT") || hasCode(error, "ENOTEMPTY")) continue;
      throw error;
    }
}

/** What a file holds, without its times, mode or place. */
function versionOf(entry: ChangeEntry): string {
  if (entry.kind === "delete" || entry.kind === "dir") return entry.kind;
  const hash = createHash("sha256").update(entry.kind);
  if (entry.kind === "symlink") hash.update(entry.target);
  else for (const chunk of entry.chunks) hash.update(chunk.hash);
  return hash.digest("base64url");
}

/** Every file and link below `path`, when that is a real folder. */
async function filesBelow(path: string): Promise<string[]> {
  if ((await kindOf(path)) !== "dir") return [];
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name));
}

async function kindOf(
  path: string,
): Promise<"dir" | "link" | "other" | undefined> {
  try {
    const found = await lstat(path);
    if (found.isSymbolicLink()) return "link";
    return found.isDirectory() ? "dir" : "other";
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

/** Copy one file or link to a name that must be free. */
async function copyEntry(from: string, to: string): Promise<void> {
  if ((await kindOf(from)) === "link") await symlink(await readlink(from), to);
  else
    await copyFile(
      from,
      to,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
    );
}

function hasCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}
