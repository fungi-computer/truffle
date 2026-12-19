import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import process from "node:process";
import { z } from "zod";

const pid = z.int32().gt(1);

export function signalProcess(id: number, signal: NodeJS.Signals | 0): void {
  process.kill(pid.parse(id), signal);
}

/** Reject invalid targets before negating, including the caller's own group. */
export function signalProcessGroup(
  groupId: number,
  signal: NodeJS.Signals | 0,
): void {
  const target = pid.safeParse(groupId);
  if (!target.success || target.data === process.pid)
    throw new RangeError(`Refusing to signal process group ${String(groupId)}`);
  process.kill(-target.data, signal);
}

const execFileAsync = promisify(execFile);
function sessionArguments(id: number, signal: "TERM" | "KILL") {
  return [signal === "KILL" ? "-KILL" : "-TERM", "-s", String(pid.parse(id))];
}
export function signalSessionProcesses(id: number, signal: "TERM" | "KILL") {
  return execFileAsync("pkill", sessionArguments(id, signal), {
    timeout: 5000,
  });
}
export function signalSessionProcessesNow(id: number, signal: "TERM" | "KILL") {
  return spawnSync("pkill", sessionArguments(id, signal), { timeout: 5000 });
}
