import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { canonicalPathname } from "../src/private-invocation-files.js";

/** Linux resolves without opening, so the macOS refusal is raised by hand. */
const refusing = (name: string, code: string) => async (path: string) => {
  if (basename(path) === name)
    throw Object.assign(new Error(`${code}: realpath '${path}'`), { code });
  return await realpath(path);
};

describe("an entry realpath cannot open", () => {
  let root = "";

  beforeEach(async () => {
    root = await realpath(
      await mkdtemp(join(tmpdir(), "fungi-files-unopenable-")),
    );
    await writeFile(join(root, "closed.txt"), "a needle\n");
    // Neither a file nor a directory; a FIFO stands in for the socket.
    execFileSync("mkfifo", [join(root, "special")]);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["special", "EOPNOTSUPP"],
    ["special", "ENXIO"],
    ["closed.txt", "EACCES"],
    ["closed.txt", "EPERM"],
  ])("is named through its folder: %s, %s", async (name, code) => {
    await expect(
      canonicalPathname(join(root, name), refusing(name, code)),
    ).resolves.toBe(join(root, name));
  });

  it("stays refused when it is a symlink, or the failure is another one", async () => {
    await symlink("closed.txt", join(root, "link.txt"));
    await expect(
      canonicalPathname(join(root, "link.txt"), refusing("link.txt", "EACCES")),
    ).rejects.toMatchObject({ code: "EACCES" });
    await expect(
      canonicalPathname(
        join(root, "closed.txt"),
        refusing("closed.txt", "EIO"),
      ),
    ).rejects.toMatchObject({ code: "EIO" });
  });
});
