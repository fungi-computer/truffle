import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import * as Schema from "effect/Schema";
import { z } from "zod";
import {
  agentScheduleListInputSchema,
  agentSchedulePageSchema,
  agentScheduleTargetSchema,
} from "@fungi.computer/shiitake-extensions/schedules";
import {
  controlAgentScheduleWithContent,
  readAgentSchedulePage,
} from "@fungi.computer/shiitake-extensions/schedules/client";
import type { SessionAgent } from "@fungi.computer/session-wire";
import { createLocalFailureLogger } from "./log-event.js";

/** Private service ingress, never a Team/member or machine-link request. */
export const localScheduleListInputSchema = z.strictObject({
  invocationRoot: z.string().min(1),
  ...agentScheduleListInputSchema.shape,
});

/** Private person-only mutation, distinct from the finite list request. */
export const localScheduleControlInputSchema = z.strictObject({
  invocationRoot: z.string().min(1),
  target: agentScheduleTargetSchema,
});

/** Local directory pages reuse the schedule owner's decoder and retained state. */
export const localSchedulePageSchema = Schema.Struct({
  items: agentSchedulePageSchema.fields.items,
  unavailable: Schema.Array(
    Schema.Struct({
      agentId: Schema.String,
      reason: Schema.Literal("owner_unavailable"),
    }),
  ).check(Schema.isMaxLength(8)),
  next: agentSchedulePageSchema.fields.next,
});
export type LocalSchedulePage = typeof localSchedulePageSchema.Type;

/** One bounded read, borrowing existing admitted Agent owners one at a time. */
export async function readLocalSchedulePage(
  agentIds: readonly string[],
  open: (
    agentId: string,
    signal: AbortSignal,
  ) => Promise<{
    owner: Pick<SessionAgent, "extensions">;
    release: () => void;
  }>,
  input: z.output<typeof localScheduleListInputSchema>,
  signal: AbortSignal,
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): Promise<LocalSchedulePage> {
  const logEvent = createLocalFailureLogger(configRoot);
  signal.throwIfAborted();
  const candidates = agentIds
    .filter((agentId) =>
      input.after === undefined ? true : agentId >= input.after.agentId,
    )
    .sort();
  const items: LocalSchedulePage["items"][number][] = [];
  const unavailable: LocalSchedulePage["unavailable"][number][] = [];
  // Bound runtime fan-out even when many retained Agents have no schedules.
  const owners = candidates.slice(0, 8);
  for (const agentId of owners) {
    signal.throwIfAborted();
    try {
      const { owner, release } = await open(agentId, signal);
      try {
        const limit = input.limit - items.length;
        const pageInput =
          input.after?.agentId === agentId
            ? { limit, after: input.after }
            : { limit };
        const page = await readAgentSchedulePage(agentId, owner, pageInput);
        signal.throwIfAborted();
        items.push(...page.items);
        if (page.next !== null) return { items, unavailable, next: page.next };
      } finally {
        release();
      }
    } catch (cause) {
      signal.throwIfAborted();
      logEvent("schedule-directory.owner-unavailable", cause);
      unavailable.push({ agentId, reason: "owner_unavailable" });
    }
  }
  const unread = candidates.at(owners.length);
  return {
    items,
    unavailable,
    next: unread === undefined ? null : { agentId: unread, kind: "almanac" },
  };
}

/**
 * Pause every active schedule one admitted Agent owns, paging until none is
 * left. Paused, finished and cancelled schedules are left alone, and nothing is
 * deleted, so a person can resume them. A schedule is paused by its exact
 * listed identity.
 */
export async function pauseAgentSchedules(
  agentId: string,
  owner: Pick<SessionAgent, "extensions">,
  signal: AbortSignal,
) {
  const paused: {
    kind: "almanac" | "loop";
    scheduleId: string;
  }[] = [];
  let after: Parameters<typeof readAgentSchedulePage>[2] = {};
  for (;;) {
    signal.throwIfAborted();
    const page = await readAgentSchedulePage(agentId, owner, after);
    for (const row of page.items) {
      if (row.schedule.state !== "active") continue;
      signal.throwIfAborted();
      if (row.kind === "almanac") {
        await controlAgentScheduleWithContent(
          owner,
          { kind: "almanac", agentId, scheduleId: row.schedule.id },
          "pause",
        );
        paused.push({ kind: "almanac", scheduleId: row.schedule.id });
      } else {
        await controlAgentScheduleWithContent(
          owner,
          {
            kind: "loop",
            agentId,
            sessionId: row.schedule.sessionId,
            loopId: row.schedule.loopId,
          },
          "pause",
        );
        paused.push({ kind: "loop", scheduleId: row.schedule.loopId });
      }
    }
    if (page.next === null) return paused;
    after = { after: page.next };
  }
}
