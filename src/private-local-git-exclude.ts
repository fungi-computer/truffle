import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Create the project's `.fungi` folder so Git ignores everything in it. The
 * folder carries its own ignore file, so this holds from a subfolder of a
 * repository, in a linked worktree and in a submodule, and no file of the
 * person's changes. A file that is already there is left as it is.
 */
export async function ensurePrivateLocalGitExclude(
  projectRoot: string,
): Promise<void> {
  const directory = join(projectRoot, ".fungi");
  await mkdir(directory, { recursive: true });
  // Never write through a `.fungi` that leads somewhere else.
  if (!(await lstat(directory)).isDirectory()) return;
  await writeFile(join(directory, ".gitignore"), "*\n", { flag: "wx" }).catch(
    (cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "EEXIST")
        return;
      throw cause;
    },
  );
}
