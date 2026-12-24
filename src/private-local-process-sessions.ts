import {
  signalSessionProcesses,
  signalSessionProcessesNow,
} from "./signal-process-group.js";
import { z } from "zod";
import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import { execFile } from "node:child_process";
import process from "node:process";
import { promisify } from "node:util";
import { createLocalFailureLogger } from "./log-event.js";
import { openMacSessions, type MacSessions } from "./mac-session-processes.js";

const execFileAsync = promisify(execFile);

/**
 * A command the Computer starts is its own session leader, and its session id
 * is its pid. A process may leave the leader's process group (timeout(1) calls
 * setpgid) but not its session, so the session is what still holds every
 * process the command started. Linux signals it with procps `pkill -s`; macOS
 * has no such option, so its kernel is asked directly.
 *
 * This is cleanup after a command, on top of the group signal. A host where it
 * cannot work has that failure logged and reads as "nothing matched": it never
 * fails a Stop and never ends the service.
 */
const sessionPid = z.int32().gt(1);

function hasCode(cause: unknown, code: number | string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

function unavailable(
  cause: unknown,
  configRoot: PrivateLocalConfigRoot,
): false {
  createLocalFailureLogger(configRoot)("process-sessions.tool", cause);
  return false;
}

let macSessions: MacSessions | undefined;

/** Ready what a later synchronous signal needs; call before starting a command. */
export async function prepareSessionSignals(
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): Promise<void> {
  if (process.platform !== "darwin" || macSessions !== undefined) return;
  const logEvent = createLocalFailureLogger(configRoot);
  try {
    macSessions = await openMacSessions();
  } catch (cause) {
    logEvent("process-sessions.open", cause);
    macSessions = { signal: () => false, alive: () => false };
  }
}

/** Signal every process of one session; false when none could be matched. */
export async function signalSession(
  sessionId: number,
  signal: "TERM" | "KILL",
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): Promise<boolean> {
  try {
    await prepareSessionSignals(configRoot);
    if (macSessions !== undefined)
      return macSessions.signal(sessionId, `SIG${signal}`);
    await signalSessionProcesses(sessionId, signal);
    return true;
  } catch (cause) {
    // pkill and pgrep exit 1 when no process matched.
    return hasCode(cause, 1) ? false : unavailable(cause, configRoot);
  }
}

/** Synchronous form for a host that is itself exiting. */
export function signalSessionNow(
  sessionId: number,
  signal: "TERM" | "KILL",
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): boolean {
  try {
    if (macSessions !== undefined)
      return macSessions.signal(sessionId, `SIG${signal}`);
    const result = signalSessionProcessesNow(sessionId, signal);
    if (result.error !== undefined) throw result.error;
    if (result.status === 0) return true;
    if (result.status === 1) return false;
    throw new Error(`pkill exited with ${String(result.status)}`);
  } catch (cause) {
    return unavailable(cause, configRoot);
  }
}

/** Whether any process of the session still exists. */
export async function sessionAlive(
  sessionId: number,
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): Promise<boolean> {
  try {
    await prepareSessionSignals(configRoot);
    if (macSessions !== undefined) return macSessions.alive(sessionId);
    await execFileAsync("pgrep", ["-s", String(sessionPid.parse(sessionId))], {
      timeout: 5_000,
    });
    return true;
  } catch (cause) {
    return hasCode(cause, 1) ? false : unavailable(cause, configRoot);
  }
}
