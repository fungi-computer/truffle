import type { PrivateLocalConfigRoot } from "./private-local-config-root.js";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { ShiitakeError } from "@fungi.computer/session-wire";
import { privateSqliteFailureCode } from "./private-sqlite-failure.js";
import { z } from "zod";
import { SubscriptionRefreshFailure } from "./subscription-failure.js";

const tagSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/);
const failureCodeSchema = z.object({ code: tagSchema });
/** What node:child_process reports for a tool that ran and refused. */
const toolExitSchema = z.object({
  cmd: z.string(),
  code: z.number().int().min(1).max(255),
});
const genericFailureNames: ReadonlySet<string> = new Set(["Error", ""]);

/** A content-free label for a caught failure, or undefined when it has none. */
function failureTag(cause: unknown): string | undefined {
  if (cause instanceof ShiitakeError) return `${cause.boundary}:${cause.cause}`;
  if (!(cause instanceof Error)) return undefined;
  const code = failureCodeSchema.safeParse(cause);
  if (code.success) return code.data.code;
  const tool = toolExitSchema.safeParse(cause);
  if (tool.success) return `exit-${String(tool.data.code)}`;
  if (genericFailureNames.has(cause.name)) return undefined;
  const name = tagSchema.safeParse(cause.name);
  return name.success ? name.data : undefined;
}

const listenerFailureSchema = z.object({
  _tag: z.literal("MuleError"),
  phase: z.literal("listener"),
  cause: z.instanceof(ShiitakeError),
});

export type LocalFailureMetadata = Readonly<{
  source: "local-runtime";
  operation: string;
  failureKind: "Error" | "NonErrorThrown";
  /**
   * Which failure this was: a Shiitake `boundary:cause`, a system error code
   * such as `ECONNRESET`, or the error class name. Closed charset and length,
   * never the message, which can hold session or input text.
   */
  failureTag?: string;
  /** Closed, content-free diagnostics for the Mule listener's store failure. */
  recorderCause?: string;
  sqliteCause?: string;
  subscriptionProvider?: SubscriptionRefreshFailure["providerId"];
  subscriptionReason?: SubscriptionRefreshFailure["reason"];
  subscriptionHttpStatus?: number;
}>;

/** The only persistable projection of a caught Local failure. */
export function localFailureMetadata(
  operation: string,
  cause: unknown,
): LocalFailureMetadata {
  const underlying =
    cause instanceof ShiitakeError ? cause.underlying : undefined;
  const base: LocalFailureMetadata = {
    source: "local-runtime",
    operation,
    failureKind: cause instanceof Error ? "Error" : "NonErrorThrown",
  };
  const tag = failureTag(cause);
  const metadata: LocalFailureMetadata =
    tag === undefined ? base : { ...base, failureTag: tag };
  if (cause instanceof SubscriptionRefreshFailure) {
    const subscription = {
      ...metadata,
      subscriptionProvider: cause.providerId,
      subscriptionReason: cause.reason,
    };
    return cause.httpStatus === undefined
      ? subscription
      : { ...subscription, subscriptionHttpStatus: cause.httpStatus };
  }
  const parsed = listenerFailureSchema.safeParse(underlying);
  if (!parsed.success) return metadata;
  const store = parsed.data.cause;
  const recorderCause = `${store.boundary}:${store.cause}`;
  const sqlite = privateSqliteFailureCode(store.underlying);
  if (sqlite === undefined) return { ...metadata, recorderCause };
  return { ...metadata, recorderCause, sqliteCause: sqlite };
}

/** Diagnostics stay in a bounded private file, never in the terminal frame. */
export function logEvent(
  operation: string,
  cause: unknown,
  path: string,
): boolean {
  const directory = dirname(path);
  const line = `${JSON.stringify({ timestamp: new Date().toISOString(), ...localFailureMetadata(operation, cause) })}\n`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const current = statSync(path, { throwIfNoEntry: false });
    if (
      current !== undefined &&
      current.size + Buffer.byteLength(line) > 1024 * 1024
    )
      renameSync(path, `${path}.1`);
    appendFileSync(path, line, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** A host owns this log destination for its lifetime, even after ambient HOME changes. */
export function createLocalFailureLogger(
  root: PrivateLocalConfigRoot,
): (operation: string, cause: unknown) => boolean {
  const path = join(root.logDirectory, "local.jsonl");
  return (operation, cause) => logEvent(operation, cause, path);
}
