import type { BirdDogMail } from "@fungi.computer/bird-dog";
import {
  BirdDogError,
  BirdDogMailSchema,
  make as makeBirdDog,
  settlementReplies,
  type BirdDogEffect,
} from "@fungi.computer/bird-dog/effect";
import {
  deliveryCanHeal,
  ReceiverUnavailable,
} from "./private-local-delivery-failure.js";
import { OperationRefused } from "@fungi.computer/mycelium";
import { ShiitakeError } from "@fungi.computer/session-wire";
import { createPost, definePostRoute } from "@fungi.computer/carrier/post";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { PrivateSqliteDatabase } from "./private-sqlite-owner.js";
import type { DelegationReceipt } from "@fungi.computer/session-wire";
import type { ShiitakeOptions, SqliteOwner } from "@fungi.computer/shiitake";
import { delegationReplyWorkMeta } from "@fungi.computer/shiitake/fleet";
import { readLocalWorkMembers } from "./private-local-work-members.js";
import { messageAuthor } from "@fungi.computer/agar/agents";
import { z } from "zod";

export type PrivateLocalMailOptions = Readonly<{
  /** Admit one reply; final refusals end it, while outages retain custody. */
  deliver: (mail: BirdDogMail) => Promise<DelegationReceipt>;
  scheduleWake?: (at: number) => void;
  now?: () => number;
}>;

/** Pending mail is existing Watchdog work, including retained future retries. */
export function hasPrivateLocalPendingMail(
  database: PrivateSqliteDatabase,
): Promise<boolean> {
  const row = z
    .object({ pending: z.union([z.literal(0), z.literal(1)]) })
    .parse(
      database
        .prepare(
          "SELECT EXISTS(SELECT 1 FROM watchdog_jobs WHERE lane='post' AND state IN ('queued','running','completing')) AS pending",
        )
        .get(),
    );
  return Promise.resolve(row.pending === 1);
}

/** Local uses Carrier's native Post rows and Shiitake's one delivery lane. */
export function createPrivateLocalMailRoom(
  owner: SqliteOwner,
  options: PrivateLocalMailOptions,
) {
  const now = options.now ?? Date.now;
  const routes = {
    mail: definePostRoute({
      addressKind: "local-agent",
      address: Schema.Struct({ agentId: Schema.String }),
      event: BirdDogMailSchema,
      name: ({ agentId }) => agentId,
      namespace: {
        getByName: (agentId) => ({
          deliver: async (envelope) => {
            const mail = Schema.decodeUnknownSync(BirdDogMailSchema)(
              envelope.event,
            );
            if (mail.to.agentId !== agentId)
              throw new BirdDogError(
                "Local mail recipient does not match its address",
              );
            try {
              await options.deliver(mail);
            } catch (cause) {
              // Preserve a final domain refusal at the Post boundary. A
              // reconnect diagnostic can wrap a transport outage in the same
              // exception class, so that one must retain custody and retry.
              if (
                (cause instanceof OperationRefused &&
                  !deliveryCanHeal(cause)) ||
                (cause instanceof ShiitakeError &&
                  cause.boundary === "contract" &&
                  cause.cause === "closed")
              )
                return "refused";
              throw cause;
            }
            return "accepted";
          },
        }),
      },
    }),
  };
  let post: ReturnType<typeof createPost<typeof routes>> | undefined;
  const runtime = () => {
    if (post === undefined)
      throw new ReceiverUnavailable("Local Post is not open");
    return post;
  };
  const stage = (mail: readonly BirdDogMail[]) =>
    Effect.try({
      try: () => {
        owner.transactionSync(() => {
          for (const event of mail) {
            // The first staged letter retains its stable key and createdAt
            // when a settlement is replayed before its cursor advances.
            if (runtime().read(event.key) === undefined)
              runtime().send({
                key: event.key,
                kind: "mail",
                address: { agentId: event.to.agentId },
                event,
              });
          }
        });
        if (mail.length > 0) options.scheduleWake?.(now());
      },
      catch: (cause) =>
        new BirdDogError("Local mail staging is unavailable", { cause }),
    });
  const mailRoom = Effect.runSync(makeBirdDog({ now, stage }));
  /** An answer says what caused the settled work, as the Hub's own answers do. */
  const fanOut: BirdDogEffect["fanOut"] = (settlement) =>
    Effect.try({
      try: () =>
        settlementReplies(settlement, now()).map((mail) => {
          if (mail.from.kind !== "agent") return mail;
          const members = readLocalWorkMembers(
            owner,
            mail.from.sessionId,
            settlement.meta,
          );
          return {
            ...mail,
            meta: delegationReplyWorkMeta(settlement.meta, members),
          };
        }),
      catch: (cause) =>
        new BirdDogError("invalid agent job payload", { cause }),
    }).pipe(Effect.flatMap(stage));
  return {
    room: {
      ...mailRoom,
      fanOut: (settlement) => {
        if (settlement.job.outcome !== "cancelled") return fanOut(settlement);
        const author = messageAuthor(settlement.meta);
        return fanOut({
          ...settlement,
          content:
            author === undefined
              ? "Work cancelled."
              : `Work cancelled by ${author.name}.`,
        });
      },
    },
    hostJobs: {
      lane: "post",
      open: (watchdog) => {
        post = createPost({
          owner,
          routes,
          transactional: watchdog.transactional,
          now,
          scheduleWake: (at) => {
            options.scheduleWake?.(at);
            return Promise.resolve();
          },
        });
        return {
          retryPolicy: (job) => runtime().retryPolicy(job),
          execute: (job, signal, attempt) =>
            runtime().execute(job, attempt, signal),
        };
      },
    },
  } satisfies Readonly<{
    room: BirdDogEffect;
    hostJobs: NonNullable<ShiitakeOptions["hostJobs"]>;
  }>;
}
