import { FungiMessageMetaSchema } from "@fungi.computer/agar/agents";
import { createWorkMembers } from "@fungi.computer/shiitake/fleet";
import type { Json } from "@fungi.computer/session-wire/extensions";
import { z } from "zod";

/**
 * Whoever types at this computer. A folder has no member ids, so mail between
 * its Agents says this; the link to a Team puts the linking member in its place.
 */
export const personHere = "person-at-this-computer";

/**
 * Who asked for a Session's work. Mail says so itself, and a Session that mail
 * wrote in keeps that. Every other Session was started here. Null when nobody
 * can say.
 */
export function readLocalWorkMembers(
  storage: Parameters<typeof createWorkMembers>[0],
  sessionId: string,
  workMeta: Json | undefined,
): readonly string[] | null {
  const stated = createWorkMembers(storage).ofMail(sessionId);
  if (stated !== undefined) return stated;
  // Work that came by mail before its statement was kept is not from here.
  const path = FungiMessageMetaSchema.safeParse(workMeta ?? {}).data
    ?.delegation;
  return path !== undefined && path.ancestors.length > 0 ? null : [personHere];
}

/** Name the linking member to the Team; without one the statement is empty. */
export function nameLinkingMember(
  meta: Json | undefined,
  memberId: string | undefined,
): Json | undefined {
  const fields = z
    .object({ workMembers: z.array(z.string()) })
    .catchall(z.json())
    .safeParse(meta);
  if (!fields.success) return meta;
  const members = new Set(
    fields.data.workMembers.map((member) =>
      member === personHere ? memberId : member,
    ),
  );
  return {
    ...fields.data,
    workMembers:
      [...members].flatMap((member) => member ?? []).length === members.size
        ? [...members].flatMap((member) => member ?? [])
        : null,
  };
}
