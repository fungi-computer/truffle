import { readdir, stat } from "node:fs/promises";
import { dirname } from "node:path";

/** A sandboxed Agent reached for a folder that its sandbox hides. */
export class SandboxHidden extends Error {
  constructor(options?: ErrorOptions) {
    super(
      "The sandbox hides your sign-in from Agents. Run this in your own terminal.",
      options,
    );
    this.name = "SandboxHidden";
  }
}

/**
 * What a refused read or write of a Fungi folder means. Inside a sandbox the
 * folder is hidden on purpose; outside one the refusal is a fault to name.
 * Undefined when the cause is not a refusal.
 */
export function folderRefusal(path: string, cause: unknown): Error | undefined {
  if (!(cause instanceof Error) || !("code" in cause)) return undefined;
  const { code } = cause;
  if (code !== "EPERM" && code !== "EACCES" && code !== "EROFS")
    return undefined;
  // Both sandboxes set this for the commands they run.
  if (process.env.FUNGI_SANDBOX !== undefined)
    return new SandboxHidden({ cause });
  return new Error(
    `Fungi cannot use ${path}: ${code === "EROFS" ? "read-only file system" : "permission denied"} (${code}). Make it readable and writable by your user, then try again.`,
    { cause },
  );
}

/** Linux mounts an empty folder over a hidden one, which would read as new. */
export async function assertFolderNotCovered(path: string): Promise<void> {
  if (process.env.FUNGI_SANDBOX === undefined) return;
  const covered = await Promise.all([
    stat(path),
    stat(dirname(path)),
    readdir(path),
  ]).then(
    ([own, parent, names]) => own.dev !== parent.dev && names.length === 0,
    () => false,
  );
  if (covered) throw new SandboxHidden();
}
