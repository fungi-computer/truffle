import { basename, dirname } from "node:path";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { readHeldDelegationCount } from "@fungi.computer/shiitake/fleet";
import type { PrivateLocalConfigRoot } from "./private-local-config-root.js";
import { privateSqliteFailureCode } from "./private-sqlite-failure.js";
import {
  createLocalMachineEnrollmentAccount,
  fungiAccountFetch,
} from "./private-fungi-account.js";
import {
  enrollPrivateLocalMesh,
  joinPendingMachine,
  MachineJoinRefused,
} from "./private-local-mesh-enrollment.js";
import type { EnrolledLocalMachine } from "./private-local-mesh-links.js";
import {
  withinApprovedMode,
  type LocalMachineEnrollment,
} from "./private-local-mesh-record.js";
import { localPermissionModeSchema } from "./private-local-permission-mode.js";
import {
  listPrivateLocalAgentStores,
  LocalStoreSchemaError,
  readPrivateLocalAgentProfile,
} from "./private-local-session-discovery.js";
import {
  createPrivateSqliteOwner,
  openPrivateReadOnlySqliteDatabase,
} from "./private-sqlite-owner.js";

const id = z.string().min(1).max(256);
const folder = z.string().min(1).max(4096);

export const linkReadRequestSchema = z.strictObject({ invocationRoot: folder });
export const linkJoinRequestSchema = z.strictObject({
  invocationRoot: folder,
  origin: z.url(),
  teamId: id,
  machineLabel: z.string().trim().min(1).max(256),
  /** Folder Agent ids, chosen by the person; never empty. */
  agents: z.array(id).min(1).max(256),
  /** Any member's work, not only their own; said on purpose, never implied. */
  openToTeam: z.literal(true).exactOptional(),
});
export const linkRemoveRequestSchema = z.strictObject({
  origin: z.url(),
  teamId: id,
});

/** This computer's links, as `fungi link status` shows them. */
export const localLinksSchema = z.strictObject({
  /** The Agents of the folder asked about, which a person may link. */
  agents: z.array(
    z.strictObject({
      agentId: id,
      name: id,
      mode: localPermissionModeSchema,
    }),
  ),
  links: z.array(
    z.strictObject({
      origin: z.string(),
      teamId: id,
      invocationRoot: folder,
      machineLabel: id,
      /** Whether any member's work may arrive, or only the linking member's. */
      openToTeam: z.boolean(),
      /** False until the Hub has confirmed the join. */
      joined: z.boolean(),
      connected: z.boolean(),
      /**
       * The linked Agents, by the name the Team knows them by. A paused one
       * takes no work: its mode is wider now than a person approved.
       */
      agents: z.array(
        z.strictObject({ agentId: id, name: id, paused: z.boolean() }),
      ),
      /** Work these Agents sent that still waits for a computer that is off. */
      waiting: z.number().int().nonnegative(),
      /** The other Agents of the Team they can send work to. */
      reachable: z.array(z.strictObject({ agentId: id, name: z.string() })),
    }),
  ),
});
export type PrivateLocalLinks = z.output<typeof localLinksSchema>;
export type PrivateLocalLink = PrivateLocalLinks["links"][number];

/** An Agent this Fungi cannot open takes no work either. */
function paused(agent: LocalMachineEnrollment["agents"][number]): boolean {
  try {
    return !withinApprovedMode(
      agent,
      readPrivateLocalAgentProfile(agent.databasePath).mode,
    );
  } catch (cause) {
    if (cause instanceof LocalStoreSchemaError) return true;
    throw cause;
  }
}

function waitingMail(databasePath: string): number {
  const database = openPrivateReadOnlySqliteDatabase(databasePath);
  try {
    return readHeldDelegationCount(createPrivateSqliteOwner(database));
  } catch (cause) {
    // Its tables are made at its first opening: before that it sent nothing.
    if (privateSqliteFailureCode(cause) === "read_only") return 0;
    throw cause;
  } finally {
    database.close();
  }
}

/** Read, make and end this computer's links for the person at it. */
export function createLocalLinkControl(options: {
  configRoot: PrivateLocalConfigRoot;
  owners: Readonly<{
    refreshMesh: () => Promise<void>;
    linkState: (record: EnrolledLocalMachine) => Promise<{
      connected: boolean;
      agents: readonly { agentId: string; name: string }[];
    }>;
  }>;
}) {
  const { configRoot, owners } = options;
  const { credentialPath } = configRoot;
  const account = createLocalMachineEnrollmentAccount(credentialPath);

  async function linkable(invocationRoot: string) {
    const stores = await listPrivateLocalAgentStores(
      await realpath(invocationRoot),
      "active",
      configRoot,
    );
    return stores.flatMap((databasePath) => {
      try {
        const agentId = basename(dirname(databasePath));
        const { name, mode } = readPrivateLocalAgentProfile(databasePath);
        return [{ agentId, name: name ?? agentId, mode }];
      } catch (cause) {
        // An Agent this Fungi cannot open cannot do work for a Team either.
        if (cause instanceof LocalStoreSchemaError) return [];
        throw cause;
      }
    });
  }

  async function describe(
    origin: string,
    saved: LocalMachineEnrollment,
  ): Promise<PrivateLocalLink[]> {
    if (saved.target.kind !== "oauth") return [];
    const state =
      saved.state === "enrolled"
        ? await owners.linkState({
            ...saved,
            authority: { kind: "oauth", origin },
          })
        : { connected: false, agents: [] };
    return [
      {
        origin,
        teamId: saved.target.teamId,
        invocationRoot: saved.invocationRoot,
        machineLabel: saved.machineLabel,
        openToTeam: saved.openToTeam === true,
        joined: saved.state === "enrolled",
        connected: state.connected,
        agents: saved.agents.map((agent) => ({
          agentId: agent.localAgentId,
          name: agent.name,
          paused: paused(agent),
        })),
        waiting: saved.agents.reduce(
          (total, { databasePath }) => total + waitingMail(databasePath),
          0,
        ),
        reachable: state.agents.map(({ agentId, name }) => ({ agentId, name })),
      },
    ];
  }

  return {
    read: async (
      request: z.output<typeof linkReadRequestSchema>,
    ): Promise<PrivateLocalLinks> => ({
      agents: await linkable(request.invocationRoot),
      links: (
        await Promise.all(
          (await account.read()).flatMap(({ kind, origin, enrollments }) =>
            kind === "oauth"
              ? enrollments.map((saved) => describe(origin, saved))
              : [],
          ),
        )
      ).flat(),
    }),
    join: async (
      request: z.output<typeof linkJoinRequestSchema>,
      signal: AbortSignal,
    ): Promise<void> => {
      await enrollPrivateLocalMesh(
        { kind: "oauth", ...request },
        { configRoot, credentialPath, signal, account },
      );
      await owners.refreshMesh();
    },
    /**
     * End one Team's link: the Hub refuses this computer first, then its key
     * and record are forgotten here. A Hub that does not answer keeps the
     * record, so the person can ask again.
     */
    remove: async (
      request: z.output<typeof linkRemoveRequestSchema>,
      signal: AbortSignal,
    ): Promise<void> => {
      const { origin, teamId } = request;
      const saved = (await account.read())
        .find((source) => source.kind === "oauth" && source.origin === origin)
        ?.enrollments.find(
          ({ target }) => target.kind === "oauth" && target.teamId === teamId,
        );
      if (saved === undefined)
        throw new Error("This computer is not linked to that Team.");
      const call = fungiAccountFetch(origin, {
        configRoot,
        credentialPath,
        signal,
      });
      let deviceId: string | undefined;
      if (saved.state === "enrolled") ({ deviceId } = saved);
      else
        try {
          // The first answer was lost: the same request names the device, if any.
          deviceId = await joinPendingMachine(saved, origin, call);
        } catch (cause) {
          if (!(cause instanceof MachineJoinRefused)) throw cause;
        }
      if (deviceId !== undefined) {
        const response = await call(
          new URL(
            `/api/teams/${encodeURIComponent(teamId)}/local/mesh/${encodeURIComponent(deviceId)}/revoke`,
            origin,
          ),
          { method: "POST", redirect: "error" },
        );
        await response.body?.cancel();
        // 404: the Team no longer has this computer, which is what was asked.
        if (!response.ok && response.status !== 404)
          throw new Error(
            `Fungi did not remove this computer (HTTP ${String(response.status)}). It is still linked.`,
          );
      }
      await account.update({ kind: "oauth", origin }, (current) =>
        current.filter(({ requestId }) => requestId !== saved.requestId),
      );
      await owners.refreshMesh();
    },
  };
}
