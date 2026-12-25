import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChangeEntry } from "../src/private-local-computer-backend.js";
import {
  FolderCopies,
  forgetFolder,
} from "../src/private-local-folder-copies.js";

let work: string;
let root: string;
let home: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "folder-copies-"));
  root = join(work, "project");
  home = join(work, "fungi");
  await mkdir(root);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(work, { recursive: true, force: true });
});

const at = (name: string) => join(root, name);
const file = (name: string, bytes: string | Buffer, rev = 1): ChangeEntry => ({
  kind: "file",
  rev,
  path: at(name),
  mode: 0o644,
  mtime: 0,
  size: bytes.length,
  chunks: [
    { hash: createHash("sha256").update(bytes).digest(), size: bytes.length },
  ],
});
const gone = (name: string): ChangeEntry => ({
  kind: "delete",
  rev: 1,
  path: at(name),
});

/** What the daemon would answer for one path of the folder. */
async function onDisk(path: string): Promise<ChangeEntry | null> {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) return null;
  const base = { rev: 1, path, mode: 0o644, mtime: 0 };
  if (found.isDirectory()) return { kind: "dir", ...base };
  if (found.isSymbolicLink())
    return { kind: "symlink", ...base, target: await readlink(path) };
  return file(path.slice(root.length + 1), await readFile(path));
}

/** The Computer's push, as the daemon applies it to the folder. */
async function push(
  copies: FolderCopies,
  entries: readonly ChangeEntry[],
  contents: Readonly<Record<string, string>> = {},
): Promise<string[]> {
  await copies.hold(entries, onDisk);
  for (const entry of entries) {
    await rm(entry.path, { recursive: true, force: true });
    if (entry.kind === "delete") continue;
    await mkdir(dirname(entry.path), { recursive: true });
    if (entry.kind === "file")
      await writeFile(
        entry.path,
        contents[entry.path.slice(root.length + 1)] ?? "",
      );
  }
  return await copies.applied(entries);
}
const send = async (
  copies: FolderCopies,
  files: Readonly<Record<string, string>>,
) =>
  await push(
    copies,
    Object.entries(files).map(([name, text]) => file(name, text)),
    files,
  );
const day = new Date().toISOString().slice(0, 10);

it("keeps an edit made while Fungi was closed beside the Computer's version", async () => {
  await send(await FolderCopies.open(root, home), { "notes.md": "first" });
  await writeFile(at("notes.md"), "mine");
  const copies = await FolderCopies.open(root, home);
  expect(await send(copies, { "notes.md": "first" })).toEqual([
    `notes (folder version ${day}).md`,
  ]);
  expect(await readFile(at("notes.md"), "utf8")).toBe("first");
  expect(await readFile(at(`notes (folder version ${day}).md`), "utf8")).toBe(
    "mine",
  );
  // Twice in a row: the first copy stays as it is.
  await writeFile(at("notes.md"), "mine again");
  const next = await FolderCopies.open(root, home);
  expect(await send(next, { "notes.md": "theirs" })).toEqual([
    `notes (folder version ${day} 2).md`,
  ]);
  expect((await readdir(root)).length).toBe(3);
  expect(await readdir(join(home, "held"))).toEqual([]);
});

it("makes no copy of a file that is the same or only out of date", async () => {
  const copies = await FolderCopies.open(root, home);
  await writeFile(at("same.txt"), "same");
  expect(await send(copies, { "same.txt": "same", "old.txt": "old" })).toEqual(
    [],
  );
  const later = await FolderCopies.open(root, home);
  expect(await send(later, { "same.txt": "same", "old.txt": "new" })).toEqual(
    [],
  );
  expect(await push(later, [gone("old.txt")])).toEqual([]);
  expect(await readdir(root)).toEqual(["same.txt"]);
});

it("keeps every version that differs when it does not know what both sides had", async () => {
  await writeFile(at("notes.md"), "mine");
  const copies = await FolderCopies.open(root, home);
  expect(await send(copies, { "notes.md": "theirs" })).toHaveLength(1);
});

it("keeps an edited file that the Computer deleted, with its folder", async () => {
  const copies = await FolderCopies.open(root, home);
  await send(copies, { "docs/a.txt": "a", "docs/b.txt": "b" });
  await writeFile(at("docs/a.txt"), "edited a");
  expect(
    await push(copies, [gone("docs/a.txt"), gone("docs/b.txt"), gone("docs")]),
  ).toEqual([`docs/a (folder version ${day}).txt`]);
  expect(await readdir(at("docs"))).toEqual([`a (folder version ${day}).txt`]);
});

it("puts a file back that only the folder deleted, and copies nothing", async () => {
  const copies = await FolderCopies.open(root, home);
  await send(copies, { "a.txt": "a" });
  await rm(at("a.txt"));
  expect(await send(copies, { "a.txt": "edited there" })).toEqual([]);
  expect(await readFile(at("a.txt"), "utf8")).toBe("edited there");
});

it("keeps the files of a folder that a file replaces, and a changed link", async () => {
  const copies = await FolderCopies.open(root, home);
  await mkdir(at("build/deep"), { recursive: true });
  await writeFile(at("build/deep/x.bin"), "x");
  await symlink("somewhere", at("link"));
  const kept = await send(copies, { build: "now a file", link: "a file too" });
  expect(kept.sort()).toEqual([
    `build (folder version)/deep/x (folder version ${day}).bin`,
    `link (folder version ${day})`,
  ]);
  expect(await readlink(at(`link (folder version ${day})`))).toBe("somewhere");
});

it("keeps a large binary file byte for byte", async () => {
  const mine = randomBytes(40_000_000);
  await writeFile(at("movie.bin"), mine);
  const copies = await FolderCopies.open(root, home);
  const [name] = await send(copies, { "movie.bin": "theirs" });
  expect(mine.equals(await readFile(at(name ?? "")))).toBe(true);
});

it("knows what the Computer took from the folder once it has read all of it", async () => {
  const copies = await FolderCopies.open(root, home);
  await writeFile(at("a.txt"), "saved");
  await writeFile(at("b.txt"), "lost on the way");
  copies.offered([file("a.txt", "saved", 3)]);
  await copies.confirmed(3);
  copies.offered([file("b.txt", "lost on the way", 4)]);
  copies.disconnected();
  expect(await send(copies, { "a.txt": "new a", "b.txt": "new b" })).toEqual([
    `b (folder version ${day}).txt`,
  ]);
});

it("replaces nothing when a file cannot be copied away, and places it later", async () => {
  const copies = await FolderCopies.open(root, home);
  await writeFile(at("notes.md"), "mine");
  await rm(join(home, "held"), { recursive: true });
  await expect(send(copies, { "notes.md": "theirs" })).rejects.toThrow();
  expect(await readFile(at("notes.md"), "utf8")).toBe("mine");
  await mkdir(join(home, "held"));
  // Held, and then the daemon fails: the copy waits, also through a restart.
  await copies.hold([file("notes.md", "theirs")], onDisk);
  await copies.hold([file("notes.md", "theirs")], onDisk);
  const next = await FolderCopies.open(root, home);
  expect(await send(next, { "notes.md": "theirs" })).toEqual([
    `notes (folder version ${day}).md`,
  ]);
});

it("forgets a detached folder but not a file it still holds", async () => {
  const copies = await FolderCopies.open(root, home);
  await writeFile(at("notes.md"), "mine");
  await copies.hold([file("notes.md", "theirs")], onDisk);
  await forgetFolder(home);
  expect(await readdir(home)).toEqual(["held"]);
  await rm(join(home, "held"), { recursive: true });
  await forgetFolder(home);
  expect(await readdir(work)).toEqual(["project"]);
});
