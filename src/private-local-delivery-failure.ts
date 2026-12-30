import { ShiitakeError } from "@fungi.computer/session-wire";
import { MachineLinkPostUnavailable } from "@fungi.computer/seam/machine-link-protocol";
import { z } from "zod";

/**
 * This computer cannot take any letter just now: the receiving Agent is not
 * open yet, or the service is stopping. It says nothing about the letter.
 */
export class ReceiverUnavailable extends Error {
  override readonly name = "ReceiverUnavailable";
}

/** SQLite's busy, locked, memory, read-only, disk, full, open and protocol codes. */
const sqliteOutages = new Set([5, 6, 7, 8, 10, 13, 14, 15]);

const failureFacts = z.looseObject({
  /** node:sqlite names the result code `errcode`, bun:sqlite `errno`. */
  errcode: z.number().optional(),
  errno: z.number().optional(),
  code: z.string().optional(),
  name: z.string().optional(),
  cause: z.unknown().optional(),
});

function outage(cause: unknown): boolean {
  if (
    cause instanceof ReceiverUnavailable ||
    cause instanceof MachineLinkPostUnavailable
  )
    return true;
  if (cause instanceof ShiitakeError)
    // A model is this computer's sign-in and settings, never the letter.
    return (
      cause.boundary === "model" ||
      cause.cause === "closed" ||
      // With something beneath it, that decides: a value that never fits can
      // reach a store as "unavailable" too.
      (cause.cause === "unavailable" && cause.underlying === undefined) ||
      cause.cause === "storage_pressure" ||
      cause.cause === "state_reset_required" ||
      cause.cause === "incompatible"
    );
  const facts = failureFacts.safeParse(cause);
  if (!facts.success) return false;
  const { errcode, errno, code = "", name } = facts.data;
  if (name === "AbortError" || name === "TimeoutError") return true;
  if (code.startsWith("SQLITE_") || code === "ERR_SQLITE_ERROR")
    // Extended result codes keep the primary code in their low byte.
    return sqliteOutages.has((errcode ?? errno ?? 0) & 0xff);
  // An operating system error: a file, a socket or a limit of this computer.
  return /^E[A-Z0-9]+$/u.test(code);
}

/**
 * Whether the same letter could be accepted later without anybody changing it.
 * This list is closed: a failure outside it refuses the letter, because a
 * letter that is retried holds back every later one for that Agent.
 */
export function deliveryCanHeal(cause: unknown, depth = 0): boolean {
  if (outage(cause)) return true;
  // ShiitakeError's `cause` is its category; what was thrown is `underlying`.
  const beneath =
    cause instanceof ShiitakeError
      ? cause.underlying
      : failureFacts.safeParse(cause).data?.cause;
  return (
    depth < 4 && beneath !== undefined && deliveryCanHeal(beneath, depth + 1)
  );
}
