import {
  AppFailureCodec,
  databaseUnavailableMessage,
} from "@fungi.computer/agar/failure";
import { startWithoutDatabaseMessage } from "@fungi.computer/agar/computer-contracts";
import { correlationKey } from "@fungi.computer/cairn";
import { setTimeout as delay } from "node:timers/promises";
import type { FetchLike } from "@modelcontextprotocol/client";
import { z } from "zod";
import { capturePrivateLocalConfigRoot } from "./private-local-config-root.js";
import {
  callFungiMcpControl,
  fungiAccountFetch,
  fungiMcpTeamEndpoint,
} from "./private-fungi-account.js";

// The Hub is often newer than this client: fields it does not know are dropped,
// and a state it does not know is "unknown", so one such Computer does not hide
// the others in a list.
const knownStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["running", "starting"]) }),
  z.object({
    state: z.literal("sleeping"),
    reason: z.string().min(1).max(1_024).exactOptional(),
  }),
  z.object({
    state: z.literal("start_failed"),
    reason: z.string().min(1).max(1_024).exactOptional(),
  }),
  z.object({
    state: z.literal("queued"),
    position: z.number().int().positive(),
  }),
]);
const stateSchema = z.union([
  knownStateSchema,
  z
    .object({
      state: z
        .string()
        .refine(
          (state) =>
            !knownStateSchema.options.some(
              (option) => option.shape.state.safeParse(state).success,
            ),
        ),
    })
    .transform(() => ({ state: "unknown" as const })),
]);
/** A terminal start observation must report its cause instead of polling forever. */
function throwStartFailure(state: z.output<typeof stateSchema>): void {
  if (state.state === "start_failed")
    throw new Error(
      state.reason === undefined
        ? "The Computer could not start. Try again."
        : `The Computer didn't start: ${state.reason}. Try again.`,
    );
  if (state.state === "sleeping" && state.reason !== undefined)
    throw new Error(`The Computer stopped: ${state.reason}`);
}

const computerSchema = z.looseObject({
  computerId: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
});
const sizeSchema = z.enum(["small", "default", "large"]);
const stopSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("stopped") }),
  z.object({ kind: z.enum(["denied", "busy", "uncertain"]) }),
]);
const deletionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deleted") }),
  z.object({
    kind: z.enum(["denied", "mismatch", "unsupported", "uncertain"]),
  }),
]);
export type ComputerStop = z.output<typeof stopSchema>;
export type ComputerDeletion = z.output<typeof deletionSchema>;
export type ComputerSize = z.output<typeof sizeSchema>;
export type ComputerCreationInput = {
  env?:
    | Record<
        string,
        | { secret: false; value: string }
        | { secret: true; connectionId: string }
      >
    | undefined;
  files?:
    | { path: string; content: string; encoding?: "utf8" | "base64" }[]
    | undefined;
  setupScript?: string | undefined;
  name?: string | undefined;
  size?: ComputerSize | undefined;
  requestId?: string | undefined;
};
export type ComputerCreation = Readonly<{ requestId: string }> &
  (
    | Readonly<{
        kind: "created";
        computer: { computerId: string; name: string; size: ComputerSize };
      }>
    | Readonly<{ kind: "refused"; message: string }>
    | Readonly<{ kind: "uncertain" | "denied" | "conflict" | "invalid" }>
  );
const pageSchema = z.looseObject({
  computers: z.array(computerSchema).max(100),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type ComputerState = z.output<typeof stateSchema>;
export type Options = Readonly<{
  credentialPath?: string;
  fetch?: FetchLike;
  signal?: AbortSignal;
}>;

async function saysDatabaseUnavailable(response: Response): Promise<boolean> {
  if (
    response.status !== 503 ||
    response.headers.get("Content-Type")?.includes("json") !== true
  )
    return false;
  const body: unknown = await response.clone().json();
  return AppFailureCodec.stated(body)?.reason === "database_unavailable";
}

/** Why a control call got no result, as far as the Hub said. */
type ControlRefusal = { databaseAway: boolean; said?: string };

async function control<T extends z.ZodType>(
  endpoint: URL,
  operation: "list" | "state" | "start" | "stop" | "delete",
  input:
    | Readonly<{ computerId: string }>
    | Readonly<{ computerId: string; confirmHandle: string }>
    | Readonly<{ limit: number; offset: number }>,
  schema: T,
  options: Options,
): Promise<z.output<T>> {
  options.signal?.throwIfAborted();
  const request = options.fetch ?? fetch;
  const refused: ControlRefusal = { databaseAway: false };
  const text = await callFungiMcpControl(
    endpoint,
    operation === "state"
      ? // A Hub from before `reason` refuses the key; ask it plainly instead.
        `try { return await computers.state(${JSON.stringify({ ...input, reason: true })}); } catch { return await computers.state(${JSON.stringify(input)}); }`
      : `return await computers.${operation}(${JSON.stringify(input)});`,
    {
      ...options,
      // The transport drops what a refused request said; keep this one cause.
      fetch: async (input, init) => {
        const response = await request(input, init);
        if (await saysDatabaseUnavailable(response))
          refused.databaseAway = true;
        return response;
      },
      timeoutMs: operation === "start" ? 30 * 60 * 1_000 : 60_000,
      onRefusal: (sentence) => {
        refused.said = sentence;
      },
    },
  );
  options.signal?.throwIfAborted();
  if (text === undefined && refused.databaseAway)
    throw new Error(
      operation === "start"
        ? startWithoutDatabaseMessage
        : databaseUnavailableMessage,
    );
  if (text === undefined)
    throw new Error(
      refused.said === undefined
        ? "The Hub did not complete Computer control. Check your Team login and access, then retry."
        : `The Hub did not complete Computer control: ${refused.said}`,
    );
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error("The Hub returned an invalid Computer response.", {
      cause,
    });
  }
  const result = schema.safeParse(value);
  if (!result.success)
    throw new Error("The Hub returned an invalid Computer response.");
  return result.data;
}

async function directory(endpoint: URL, options: Options) {
  const computers: z.output<typeof computerSchema>[] = [];
  let offset = 0;
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const page = await control(
      endpoint,
      "list",
      { limit: 100, offset },
      pageSchema,
      options,
    );
    computers.push(...page.computers);
    if (page.nextOffset === null) return computers;
    if (page.nextOffset <= offset)
      throw new Error("The Hub returned an invalid Computer page cursor.");
    offset = page.nextOffset;
  }
  throw new Error(
    "This Team has too many Computer pages to list in one command.",
  );
}

/** The one Computer a name or id selects, or the plain reason none does. */
function selectComputer(
  computers: readonly z.output<typeof computerSchema>[],
  name: string,
) {
  const matches = computers.filter(
    (computer) => computer.computerId === name || computer.name === name,
  );
  const computer = matches[0];
  if (computer === undefined || matches.length !== 1)
    throw new Error(
      matches.length === 0
        ? `No Computer named ${name} in this Team.`
        : `Computer ${name} is ambiguous; use its id.`,
    );
  return computer;
}

/** One authenticated Team call: how many Computers the Team has. */
export async function countPrivateTeamComputers(
  rawEndpoint: string,
  input: Options = {},
): Promise<number> {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  return (await directory(fungiMcpTeamEndpoint(rawEndpoint).endpoint, options))
    .length;
}

/** Team directory and real runtime liveness, using Local's existing authenticated MCP transport. */
export async function listPrivateTeamComputers(
  rawEndpoint: string,
  input: Options = {},
) {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  const { endpoint } = fungiMcpTeamEndpoint(rawEndpoint);
  const computers = await directory(endpoint, options);
  const rows = [];
  for (const computer of computers)
    rows.push({
      ...computer,
      ...(await control(
        endpoint,
        "state",
        { computerId: computer.computerId },
        stateSchema,
        options,
      )),
    });
  return rows;
}

/** Await admission while reporting live queue positions. Ctrl-C stops the local wait. */
export async function startPrivateTeamComputer(
  rawEndpoint: string,
  name: string,
  input: Options & Readonly<{ onState: (state: ComputerState) => void }>,
) {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  const { endpoint } = fungiMcpTeamEndpoint(rawEndpoint);
  const computer = selectComputer(await directory(endpoint, options), name);
  options.onState({ state: "starting" });
  const polling = new AbortController();
  const signal =
    options.signal === undefined
      ? polling.signal
      : AbortSignal.any([options.signal, polling.signal]);
  const request = control(
    endpoint,
    "start",
    { computerId: computer.computerId },
    stateSchema,
    { ...options, signal },
  );
  // Observe rejection immediately while the independently authenticated status call is in flight.
  const completion = request.then(
    (state) => ({ state }),
    (error: unknown) => ({ error }),
  );
  // A full host answers the start with its queue place, and a booting one
  // with "starting"; the Hub keeps that start and runs it, so watch the
  // state until it runs.
  let watching = false;
  try {
    for (;;) {
      if (watching) await delay(1_000, undefined, { signal });
      const outcome = watching
        ? undefined
        : await Promise.race([
            completion,
            delay(1_000, undefined, { signal }).then(() => undefined),
          ]);
      if (outcome !== undefined) {
        if ("error" in outcome) throw outcome.error;
        // Start keeps the established strict input; detailed causes are read
        // through the state operation, which already negotiates reason support.
        const state =
          outcome.state.state === "start_failed" ||
          outcome.state.state === "sleeping"
            ? await control(
                endpoint,
                "state",
                { computerId: computer.computerId },
                stateSchema,
                { ...options, signal },
              )
            : outcome.state;
        throwStartFailure(state);
        if (state.state === "running") {
          options.onState(state);
          return computer;
        }
        // "starting": the host admitted it and still boots it.
        if (state.state !== "queued" && state.state !== "starting")
          throw new Error("The Hub did not confirm that the Computer started.");
        watching = true;
        options.onState(state);
        continue;
      }
      const state = await control(
        endpoint,
        "state",
        { computerId: computer.computerId },
        stateSchema,
        { ...options, signal },
      );
      throwStartFailure(state);
      // The start is answered, and nothing here can tell when this state ends.
      if (watching && state.state === "unknown")
        throw new Error("The Hub did not confirm that the Computer started.");
      options.onState(state);
      if (watching && state.state === "running") return computer;
    }
  } finally {
    polling.abort();
  }
}

/** The Computer a name or id selects, with its live runtime state and no wake. */
export async function describePrivateTeamComputer(
  rawEndpoint: string,
  name: string,
  input: Options = {},
) {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  const { endpoint } = fungiMcpTeamEndpoint(rawEndpoint);
  const computer = selectComputer(await directory(endpoint, options), name);
  return {
    ...computer,
    ...(await control(
      endpoint,
      "state",
      { computerId: computer.computerId },
      stateSchema,
      options,
    )),
  };
}

/**
 * Create a Computer. The answer always carries the `requestId` minted before dispatch:
 * to settle an uncertain attempt, pass that `requestId` back with the original
 * input, and the Hub answers it instead of making a second Computer.
 */
export async function createPrivateTeamComputer(
  rawEndpoint: string,
  creation: Readonly<ComputerCreationInput>,
  input: Options = {},
): Promise<ComputerCreation> {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  const { endpoint, teamId } = fungiMcpTeamEndpoint(rawEndpoint);
  const { requestId = correlationKey(), ...body } = creation;
  const url = new URL(
    `/api/teams/${encodeURIComponent(teamId)}/computers`,
    endpoint,
  );
  // Creation can upload a MiB and wait for ten minutes of setup. It must not
  // travel inside MCP executable code or inherit its sandbox deadline.
  const fetch = fungiAccountFetch(endpoint, {
    ...options,
    timeoutMs: 30 * 60 * 1_000,
  });
  options.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": requestId,
      },
      body: JSON.stringify(body),
      signal: options.signal ?? null,
    });
  } catch (cause) {
    options.signal?.throwIfAborted();
    if (
      cause instanceof TypeError ||
      (cause instanceof Error && cause.name === "TimeoutError")
    )
      return { kind: "uncertain", requestId };
    throw cause;
  }
  return computerCreationResponse(response, requestId, options.signal);
}

async function computerCreationResponse(
  response: Response,
  requestId: string,
  signal: AbortSignal | undefined,
): Promise<ComputerCreation> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    signal?.throwIfAborted();
    value = undefined;
  }
  if (response.status === 201) {
    const result = z
      .object({ computer: computerSchema.extend({ size: sizeSchema }) })
      .safeParse(value);
    if (!result.success) return { kind: "uncertain", requestId };
    const { computerId, name, size } = result.data.computer;
    return { kind: "created", requestId, computer: { computerId, name, size } };
  }
  const refusal = z
    .union([
      z.object({
        error: z.enum([
          "computer_environment",
          "computer_initialization",
          "funding_required",
        ]),
        message: z.string().min(1),
      }),
      z
        .object({ error: z.literal("capacity"), reason: z.string().min(1) })
        .transform(({ reason }) => ({ message: reason })),
      z
        .object({
          error: z.enum([
            "Email verification required",
            "Local authorization requires computer:execute",
            "Team suspended",
            "Team authority unavailable",
            "Teams unavailable",
          ]),
        })
        .transform(({ error }) => ({ message: error })),
    ])
    .safeParse(value);
  if (refusal.success)
    return { kind: "refused", requestId, message: refusal.data.message };
  const kind =
    response.status === 400
      ? "invalid"
      : response.status === 401 ||
          response.status === 403 ||
          response.status === 404
        ? "denied"
        : response.status === 409
          ? "conflict"
          : "uncertain";
  return { kind, requestId };
}

/** Stop one Computer now; its files are kept. The Hub answers who may. */
export async function stopPrivateTeamComputer(
  rawEndpoint: string,
  name: string,
  input: Options = {},
): Promise<Readonly<{ computerId: string; name: string }> & ComputerStop> {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  const { endpoint } = fungiMcpTeamEndpoint(rawEndpoint);
  const computer = selectComputer(await directory(endpoint, options), name);
  return {
    computerId: computer.computerId,
    name: computer.name,
    ...(await control(
      endpoint,
      "stop",
      { computerId: computer.computerId },
      stopSchema,
      options,
    )),
  };
}

/**
 * Delete the one Computer the person confirmed, by its id, sending the name they
 * were shown as the Hub's `confirmHandle`. Nothing here reads the directory
 * again: a Computer renamed or replaced after the question was asked fails the
 * Hub's check ("mismatch" or "denied") instead of being deleted in its place.
 */
export async function deletePrivateTeamComputer(
  rawEndpoint: string,
  confirmed: Readonly<{ computerId: string; name: string }>,
  input: Options = {},
): Promise<Readonly<{ computerId: string; name: string }> & ComputerDeletion> {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  const { endpoint } = fungiMcpTeamEndpoint(rawEndpoint);
  return {
    computerId: confirmed.computerId,
    name: confirmed.name,
    ...(await control(
      endpoint,
      "delete",
      { computerId: confirmed.computerId, confirmHandle: confirmed.name },
      deletionSchema,
      options,
    )),
  };
}

const pricesSchema = z.object({
  unitsPerUsd: z.number().int().positive(),
  hourly: z.object({
    small: z.number().int().nonnegative(),
    default: z.number().int().nonnegative(),
    large: z.number().int().nonnegative(),
  }),
});
export type ComputerPrices = z.output<typeof pricesSchema>;

/**
 * What each Computer size costs an hour awake, from the Hub's price book, or
 * undefined when this host has none to give (an Oyster, or an older Hub).
 */
export async function readPrivateComputerPrices(
  rawEndpoint: string,
  input: Options = {},
): Promise<ComputerPrices | undefined> {
  const options = {
    ...input,
    credentialPath:
      input.credentialPath ?? capturePrivateLocalConfigRoot().credentialPath,
  };
  const { endpoint } = fungiMcpTeamEndpoint(rawEndpoint);
  options.signal?.throwIfAborted();
  const text = await callFungiMcpControl(
    endpoint,
    "return await computers.prices({});",
    { ...options, timeoutMs: 30_000 },
  );
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error("The Hub returned an invalid Computer price response.", {
      cause,
    });
  }
  const result = pricesSchema.safeParse(value);
  if (!result.success)
    throw new Error("The Hub returned an invalid Computer price response.");
  return result.data;
}
