import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { LocalPermissionMode } from "./private-local-permission-mode.js";

/**
 * What a person allowed on this computer for one project. It lives in their
 * home, keyed by the project folder, because a project folder can arrive with
 * someone else's repository and must not grant itself authority. Sandboxed
 * commands cannot read this folder.
 */
export function localProjectGrantsDirectory(
  home: string,
  project: string,
): string {
  const key = createHash("sha256").update(realpathSync(project)).digest("hex");
  return join(resolve(home), ".config", "fungi", "projects", key);
}

/** Which of a project's Agents were given Full access on this computer. */
export function localFullAccessGrants(home: string, project: string) {
  const directory = join(
    localProjectGrantsDirectory(home, project),
    "full-access",
  );
  return {
    has: (agentId: string) => existsSync(join(directory, agentId)),
    /** Call with every mode this computer gives an Agent. */
    record: (agentId: string, mode: LocalPermissionMode) => {
      const marker = join(directory, agentId);
      if (mode !== "full-access") {
        rmSync(marker, { force: true });
        return;
      }
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(marker, "", { mode: 0o600 });
    },
  };
}
