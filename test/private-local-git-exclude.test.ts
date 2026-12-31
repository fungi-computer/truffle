import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import {
  lstat,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
  ensurePrivateLocalGitExclude,
  ensurePrivateLocalMemoryFolder,
} from "../src/private-local-git-exclude.js";

const execFile = promisify(execFileCallback);

it("keeps a subfolder's Fungi state out of Git, also in a linked worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-git-exclude-"));
  const main = join(root, "main");
  const linked = join(root, "linked");
  try {
    await mkdir(main);
    await execFile("git", ["init", "-q", main]);
    await execFile("git", [
      "-C",
      main,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    ]);
    await execFile("git", [
      "-C",
      main,
      "worktree",
      "add",
      "-qb",
      "linked",
      linked,
    ]);
    for (const checkout of [main, linked]) {
      const project = join(checkout, "packages", "api");
      await mkdir(project, { recursive: true });
      await ensurePrivateLocalGitExclude(project);
      await ensurePrivateLocalGitExclude(project);
      await writeFile(join(project, ".fungi", "agent.sqlite"), "chat");
      await execFile("git", ["-C", checkout, "add", "-A"]);
      expect(
        (await execFile("git", ["-C", checkout, "status", "--short"])).stdout,
      ).toBe("");
      await expect(
        readFile(join(checkout, ".gitignore"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("leaves an ignore file the person already wrote as it is", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-own-ignore-"));
  try {
    await mkdir(join(root, ".fungi"));
    await writeFile(join(root, ".fungi", ".gitignore"), "agents/\n");
    await ensurePrivateLocalGitExclude(root);
    expect(await readFile(join(root, ".fungi", ".gitignore"), "utf8")).toBe(
      "agents/\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("creates a subfolder Agent's memory folder, ignored by Git", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-memory-ignore-"));
  try {
    await execFile("git", ["init", "-q", root]);
    const folder = join(root, "packages", "api");
    await mkdir(folder, { recursive: true });
    await ensurePrivateLocalMemoryFolder(folder);
    await ensurePrivateLocalMemoryFolder(folder);
    await writeFile(join(folder, ".fungi", "memory", "MEMORY.md"), "note");
    expect(
      (await execFile("git", ["-C", root, "status", "--short", "-uall"]))
        .stdout,
    ).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("never creates the memory folder through a link", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-memory-link-"));
  try {
    const outside = join(root, "outside");
    const linkedFungi = join(root, "linked-fungi");
    const linkedMemory = join(root, "linked-memory");
    for (const path of [outside, linkedFungi, join(linkedMemory, ".fungi")])
      await mkdir(path, { recursive: true });
    await symlink(outside, join(linkedFungi, ".fungi"));
    await symlink(
      join(outside, "absent"),
      join(linkedMemory, ".fungi", "memory"),
    );
    await ensurePrivateLocalMemoryFolder(linkedFungi);
    await ensurePrivateLocalMemoryFolder(linkedMemory);
    expect(await readdir(outside)).toEqual([]);
    expect(
      (await lstat(join(linkedMemory, ".fungi", "memory"))).isSymbolicLink(),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
