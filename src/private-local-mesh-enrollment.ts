import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import { Buffer } from "node:buffer";
import { generateKeyPairSync } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, relative, isAbsolute, resolve } from "node:path";
import { defineIdFamily } from "@fungi.computer/cairn/id";
import {
  teamAgentName,
  teamAgentNameAttempts,
} from "@fungi.computer/seam/machine-link-protocol";
import { z } from "zod";
import { readBoundedResponse } from "./private-bounded-response.js";
import { fungiAccountFetch } from "./private-fungi-account.js";
import { parseFungiMcpEndpoint } from "./private-fungi-mcp-endpoint.js";
import {
  listPrivateLocalAgentStores,
  readPrivateLocalAgentProfile,
} from "./private-local-session-discovery.js";
import {
  machineBindingSchema,
  localMachineEnrollmentSchema,
  type LocalMachineEnrollment,
  type LocalMachineEnrollmentAccount,
} from "./private-local-mesh-record.js";

const id = z.string().min(1).max(256);
const joinCommon = z.strictObject({
  origin: z.url(),
  invocationRoot: z.string().min(1).max(4096),
  machineLabel: z.string().trim().min(1).max(256),
  agents: z
    .array(id)
    .max(256)
    .refine((agents) => new Set(agents).size === agents.length),
  openToTeam: z.literal(true).exactOptional(),
});
export const localMeshJoinSchema = z.discriminatedUnion("kind", [
  joinCommon.extend({ kind: z.literal("oauth"), teamId: id }),
  joinCommon.extend({
    kind: z.literal("oyster-key"),
    key: z.string().startsWith("oyk_").min(5).max(4096),
  }),
]);
const responseSchema = z.strictObject({
  kind: z.literal("joined"),
  deviceId: id,
  agents: z.array(machineBindingSchema).max(256),
  memberId: id,
  openToTeam: z.boolean(),
});
const oysterResponseSchema = responseSchema.extend({ scopeId: id });
const requests = defineIdFamily({
  family: "local-machine-enrollment",
  version: 1,
  kinds: { join: { prefix: "machine_join" } },
});

function deviceKey() {
  const pair = generateKeyPairSync("ed25519");
  const jwk = z
    .object({ x: z.string() })
    .parse(pair.publicKey.export({ format: "jwk" }));
  return {
    publicKey: Buffer.from(jwk.x, "base64url").toString("base64"),
    privateKey: pair.privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64"),
  };
}

/** Why the Hub will not move an enrolled machine to the saved sign-in. */
export class MachineRebindRefused extends Error {
  override readonly name = "MachineRebindRefused";
  constructor(readonly reason: "another_member" | "no_access" | "removed") {
    super(`Hub refused to move this machine to the new sign-in: ${reason}`);
  }
}

const rebindRefusalSchema = z.looseObject({
  error: z.enum(["request_conflict", "device_revoked"]),
});

const joinRefusalSchema = z.looseObject({ error: z.string() });

/** The Hub refused this join; it saved nothing, and nothing is linked. */
export class MachineJoinRefused extends Error {
  override readonly name = "MachineJoinRefused";
  constructor(
    readonly status: number,
    /** The Hub's own code, such as `name_taken`, when it gave one. */
    readonly reason: string | undefined,
  ) {
    super(
      reason === "capacity"
        ? "This Team cannot take another linked computer."
        : reason === "approval_required"
          ? "Fungi needs you to approve this link on its own page. Run fungi link again and approve the code it shows."
          : status === 403
            ? "Your sign-in cannot link Agents to this Team. Ask an owner or admin of the Team."
            : `Machine enrollment refused with HTTP ${String(status)}`,
    );
  }
}

async function joinRefusal(answer: Response): Promise<MachineJoinRefused> {
  if (answer.status !== 409) {
    await answer.body?.cancel();
    return new MachineJoinRefused(answer.status, undefined);
  }
  const { error } = joinRefusalSchema.parse(
    JSON.parse(
      await readBoundedResponse(answer, 64 * 1024, "Machine enrollment"),
    ),
  );
  return new MachineJoinRefused(answer.status, error);
}

const joinUrl = (teamId: string, origin: string) =>
  new URL(`/api/teams/${encodeURIComponent(teamId)}/local/mesh/join`, origin);

/** One selection, whatever its Agents are called now or in the Team. */
const sameAgents = (
  left: LocalMachineEnrollment["agents"],
  right: LocalMachineEnrollment["agents"],
) =>
  left.length === right.length &&
  left.every(
    (agent, index) =>
      agent.localAgentId === right[index]?.localAgentId &&
      agent.databasePath === right[index].databasePath,
  );

/** The Hub knows a device by this exact body; a replay must repeat it. */
const joinBody = (record: LocalMachineEnrollment) => {
  const body = {
    requestId: record.requestId,
    machineLabel: record.machineLabel,
    publicKey: record.publicKey,
    // Local directory selectors and database paths remain private. Only a Hub
    // has a person approve each mode; an Oyster's key is its owner's approval.
    agents: record.agents.map(({ name, mode }) =>
      mode === undefined || record.target.kind === "oyster"
        ? { name }
        : { name, mode },
    ),
  };
  return JSON.stringify(
    record.openToTeam === true ? { ...body, openToTeam: true } : body,
  );
};

/**
 * Replay an acknowledged OAuth enrollment with the current sign-in, so the Hub
 * moves the same device to it. Nothing saved on this machine changes. The Hub
 * refuses another person, a removed member and a revoked machine.
 */
export async function rebindPrivateLocalMesh(
  record: Extract<LocalMachineEnrollment, { state: "enrolled" }>,
  options: {
    origin: string;
    configRoot: PrivateLocalConfigRoot;
    credentialPath: string;
    /** Ends this request only, never a token refresh the Hub may have served. */
    signal?: AbortSignal | undefined;
  },
): Promise<void> {
  const { origin, credentialPath, configRoot } = options;
  const response = await fungiAccountFetch(origin, {
    credentialPath,
    configRoot,
  })(joinUrl(record.scopeId, origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    body: joinBody(record),
    signal: options.signal ?? null,
  });
  if (response.status === 409) {
    const { error } = rebindRefusalSchema.parse(
      JSON.parse(
        await readBoundedResponse(response, 64 * 1024, "Machine enrollment"),
      ),
    );
    throw new MachineRebindRefused(
      error === "device_revoked" ? "removed" : "another_member",
    );
  }
  await response.body?.cancel();
  if (response.status === 403 || response.status === 404)
    throw new MachineRebindRefused("no_access");
  if (!response.ok)
    throw new Error(
      `Hub could not move this machine to the new sign-in (HTTP ${String(response.status)})`,
    );
}

/** Repeat a join whose answer was lost, to learn the device it made. */
export async function joinPendingMachine(
  record: LocalMachineEnrollment,
  origin: string,
  request: typeof globalThis.fetch,
): Promise<string> {
  if (record.target.kind !== "oauth")
    throw new Error("Only a Fungi Team link can be repeated");
  const response = await request(joinUrl(record.target.teamId, origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    body: joinBody(record),
  });
  if (!response.ok) throw await joinRefusal(response);
  return responseSchema.parse(
    JSON.parse(
      await readBoundedResponse(response, 64 * 1024, "Machine enrollment"),
    ),
  ).deviceId;
}

/**
 * Persist the device pin before authenticated enrollment I/O. This is enrollment
 * only: it does not report a socket, command Accepted or connected mesh.
 */
export async function enrollPrivateLocalMesh(
  raw: z.infer<typeof localMeshJoinSchema>,
  options: {
    account: LocalMachineEnrollmentAccount;
    configRoot?: PrivateLocalConfigRoot;
    credentialPath: string;
    fetch?: typeof globalThis.fetch;
    signal?: AbortSignal;
  },
) {
  const configRoot = options.configRoot ?? capturePrivateLocalConfigRoot();
  options = { ...options, configRoot };
  const input = localMeshJoinSchema.parse(raw);
  const endpoint = parseFungiMcpEndpoint(input.origin);
  if (endpoint.pathname !== "/")
    throw new Error("Mesh enrollment needs an origin");
  const origin = endpoint.origin;
  const authority = {
    kind: input.kind === "oauth" ? ("oauth" as const) : ("oyster" as const),
    origin,
  };
  if (input.kind === "oauth") {
    const saved = await options.account.read();
    if (
      !saved.some(
        (record) => record.kind === "oauth" && record.origin === origin,
      )
    )
      throw new Error("Sign in to this Fungi issuer before joining a machine");
  }
  const invocationRoot = await realpath(resolve(input.invocationRoot));
  const stores = await listPrivateLocalAgentStores(
    invocationRoot,
    "active",
    configRoot,
  );
  const selected = input.agents.map((localAgentId) => {
    const databasePath = stores.find(
      (path) => basename(dirname(path)) === localAgentId,
    );
    if (databasePath === undefined)
      throw new Error("The selected Agent is not active in this project");
    const within = relative(invocationRoot, databasePath);
    if (isAbsolute(within) || within === ".." || within.startsWith("../"))
      throw new Error("The selected Agent is outside this project");
    const profile = readPrivateLocalAgentProfile(databasePath);
    return {
      localAgentId,
      databasePath,
      name: profile.name ?? localAgentId,
      mode: profile.mode,
    };
  });
  const proposed: LocalMachineEnrollment = {
    state: "pending",
    requestId: requests.join.generate(),
    target:
      input.kind === "oauth"
        ? { kind: "oauth", teamId: input.teamId }
        : { kind: "oyster" },
    invocationRoot,
    machineLabel: input.machineLabel,
    ...deviceKey(),
    agents: selected,
  };
  if (input.openToTeam === true) proposed.openToTeam = true;
  let chosen: LocalMachineEnrollment | undefined;
  await options.account.update(authority, (current) => {
    const prior = current.find(
      (record) =>
        JSON.stringify(record.target) === JSON.stringify(proposed.target),
    );
    if (prior !== undefined) {
      if (
        prior.invocationRoot !== invocationRoot ||
        prior.machineLabel !== input.machineLabel ||
        prior.openToTeam !== input.openToTeam ||
        !sameAgents(prior.agents, selected)
      )
        throw new Error(
          `This computer is already linked to this Team from ${prior.invocationRoot}. Run fungi link remove there first.`,
        );
      chosen = prior;
      return [...current];
    }
    chosen = proposed;
    return [...current, proposed];
  });
  if (chosen === undefined)
    throw new Error("The credential owner did not persist an enrollment");
  let record = chosen;
  if (record.state === "enrolled")
    return {
      state: "enrolled",
      deviceId: record.deviceId,
      agents: record.bindings,
    };
  const url =
    input.kind === "oauth"
      ? joinUrl(input.teamId, origin)
      : new URL("/local/mesh/join", origin);
  // Only OAuth owns refresh/retry. An Oyster key is ephemeral enrollment
  // authority; neither the credential owner nor later Seam dials receive it.
  const request =
    input.kind === "oauth"
      ? fungiAccountFetch(origin, options)
      : (options.fetch ?? globalThis.fetch);
  const headers = new Headers({ "content-type": "application/json" });
  if (input.kind === "oyster-key")
    headers.set("Authorization", `Bearer ${input.key}`);
  const join = async (offered: LocalMachineEnrollment) => {
    const init: RequestInit = {
      method: "POST",
      headers,
      redirect: "error",
      body: joinBody(offered),
    };
    if (options.signal !== undefined) init.signal = options.signal;
    const answer = await request(url, init);
    if (!answer.ok) throw await joinRefusal(answer);
    return answer;
  };
  /** Save what is about to be offered, so a lost answer replays it exactly. */
  const saveOffer = async (
    edit: (saved: LocalMachineEnrollment) => LocalMachineEnrollment[],
  ) => {
    await options.account.update(authority, (current) =>
      current.flatMap((saved) =>
        saved.requestId === record.requestId && saved.state === "pending"
          ? edit(saved)
          : [saved],
      ),
    );
  };
  let response: Response;
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        response = await join(record);
        break;
      } catch (cause) {
        if (!(cause instanceof MachineJoinRefused)) throw cause;
        if (cause.reason === "name_taken" && attempt <= teamAgentNameAttempts) {
          const offer: LocalMachineEnrollment = {
            ...record,
            // The Hub takes these names for the approved ones, and no others.
            agents: selected.map((agent) => ({
              ...agent,
              name: teamAgentName(agent.name, input.machineLabel, attempt),
            })),
          };
          await saveOffer(() => [offer]);
          record = offer;
          continue;
        }
        // Only the Hub's own answer drops the choice; an outage keeps it.
        if (input.kind === "oauth" && [400, 403, 409].includes(cause.status))
          await saveOffer(() => []);
        throw cause;
      }
    }
  } finally {
    if (input.kind === "oyster-key") {
      // Release Local-owned references before decoding/storing the response.
      // This cannot erase immutable string bytes or caller/fetch-owned copies.
      headers.delete("Authorization");
      input.key = "";
    }
  }
  const payload: unknown = JSON.parse(
    await readBoundedResponse(response, 64 * 1024, "Machine enrollment"),
  );
  const result =
    input.kind === "oauth"
      ? { ...responseSchema.parse(payload), scopeId: input.teamId }
      : oysterResponseSchema.parse(payload);
  if (
    result.agents.length !== record.agents.length ||
    result.agents.some((binding, index) => binding.selection !== index) ||
    new Set(result.agents.map((binding) => binding.agentId)).size !==
      result.agents.length
  )
    throw new Error("Machine enrollment does not match the selected Agent set");
  if (result.openToTeam !== (record.openToTeam === true))
    throw new Error("Machine enrollment does not match who may send it work");
  const { requestId } = record;
  const enrolled = localMachineEnrollmentSchema.parse({
    ...record,
    state: "enrolled",
    deviceId: result.deviceId,
    scopeId: result.scopeId,
    bindings: result.agents,
    memberId: result.memberId,
  });
  await options.account.update(authority, (current) => {
    const matching = current.find(
      (candidate) => candidate.requestId === requestId,
    );
    if (matching === undefined)
      throw new Error("Machine enrollment was removed before acknowledgment");
    if (
      matching.state === "enrolled" &&
      (matching.deviceId !== result.deviceId ||
        matching.scopeId !== result.scopeId ||
        JSON.stringify(matching.bindings) !== JSON.stringify(result.agents))
    )
      throw new Error("Home changed an acknowledged machine enrollment");
    return current.map((candidate) =>
      candidate.requestId === requestId ? enrolled : candidate,
    );
  });
  return {
    state: "enrolled",
    deviceId: result.deviceId,
    agents: result.agents,
  };
}
