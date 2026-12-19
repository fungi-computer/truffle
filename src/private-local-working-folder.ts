import { stat } from "node:fs/promises";
import { ShiitakeError } from "@fungi.computer/session-wire";

/** A missing conversation root is recoverable; its Session observation stays open. */
export class LocalFolderDeleted extends ShiitakeError {
  constructor(folder: string) {
    super(
      "runtime",
      "unavailable",
      `This conversation's folder was deleted: ${folder}. Your conversation is saved; open fungi in an existing folder to continue.`,
    );
    this.name = "LocalFolderDeleted";
  }
}

/** Check the captured root, never mistake a missing file inside it for deletion. */
export async function assertLocalWorkingFolder(folder: string): Promise<void> {
  try {
    await stat(folder);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      throw new LocalFolderDeleted(folder);
    throw cause;
  }
}
