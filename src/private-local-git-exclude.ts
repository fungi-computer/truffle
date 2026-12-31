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
    ignoring("EEXIST"),
  );
}

/**
 * Create the Agent folder's `.fungi/memory`, ignored by Git like the rest of
 * `.fungi`. Only the host makes it, and never through a `.fungi` that is a
 * link or a file. Whatever else already holds the name `memory` is left for
 * the sandbox policy to refuse.
 */
export async function ensurePrivateLocalMemoryFolder(
  agentFolder: string,
): Promise<void> {
  const directory = join(agentFolder, ".fungi");
  const existing = await lstat(directory).catch(ignoring("ENOENT"));
  if (existing !== undefined && !existing.isDirectory()) return;
  await ensurePrivateLocalGitExclude(agentFolder);
  await mkdir(join(directory, "memory")).catch(ignoring("EEXIST"));
}

function ignoring(code: string) {
  return (cause: unknown): undefined => {
    if (cause instanceof Error && "code" in cause && cause.code === code)
      return undefined;
    throw cause;
  };
}
