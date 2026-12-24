import process from "node:process";
import { z } from "zod";
import { signalProcess } from "./signal-process-group.js";

/** The two facts the macOS kernel is asked for. */
export type MacProcessTable = Readonly<{
  /** Every process id that exists now. */
  processIds: () => readonly number[];
  /** getsid(2): the session of one process, or -1 when it no longer exists. */
  sessionOf: (pid: number) => number;
}>;

export type MacSessions = Readonly<{
  /** Signal every process of one session; false when none could be signalled. */
  signal: (sessionId: number, signal: "SIGTERM" | "SIGKILL") => boolean;
  /** Whether a process of the session that this user may signal still exists. */
  alive: (sessionId: number) => boolean;
}>;

const pidSchema = z.int32().gt(1);

/** False for a process that ended in the meantime or belongs to another user. */
function deliver(pid: number, signal: "SIGTERM" | "SIGKILL" | 0): boolean {
  try {
    signalProcess(pid, signal);
    return true;
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "ESRCH" || cause.code === "EPERM")
    )
      return false;
    throw cause;
  }
}

/**
 * Sessions on macOS. Its pkill and pgrep have no `-s`, and `ps -o sess` prints
 * 0, but getsid(2) answers for any process, also one that left its group or
 * whose parent is gone. Each process is asked for its session again right
 * before its own signal, so a reused id is never signalled on an old listing.
 */
export function createMacSessions(table: MacProcessTable): MacSessions {
  const each = (sessionId: number, signal: "SIGTERM" | "SIGKILL" | 0) => {
    const session = pidSchema.parse(sessionId);
    // A command always has its own session; this one also holds the service.
    if (session === process.pid || table.sessionOf(0) === session)
      throw new RangeError("Refusing to signal the caller's own session");
    let delivered = false;
    for (const pid of table.processIds()) {
      if (pid <= 1 || pid === process.pid) continue;
      if (table.sessionOf(pid) !== session) continue;
      if (deliver(pid, signal)) delivered = true;
    }
    return delivered;
  };
  return {
    signal: (sessionId, signal) => each(sessionId, signal),
    alive: (sessionId) => each(sessionId, 0),
  };
}

/** Room for processes that start between counting them and listing them. */
const spareProcessIds = 256;

/** The real process table, read in this process without starting a tool. */
export async function openMacSessions(): Promise<MacSessions> {
  const { dlopen, FFIType } = await import("bun:ffi");
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    getsid: { args: [FFIType.i32], returns: FFIType.i32 },
    proc_listallpids: {
      args: [FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
  });
  return createMacSessions({
    sessionOf: (pid) => symbols.getsid(pid),
    processIds: () => {
      const expected = symbols.proc_listallpids(null, 0);
      if (expected <= 0) throw new Error("macOS did not count its processes");
      const ids = new Int32Array(expected + spareProcessIds);
      const listed = symbols.proc_listallpids(ids, ids.byteLength);
      if (listed <= 0) throw new Error("macOS did not list its processes");
      return [...ids.subarray(0, listed)];
    },
  });
}
