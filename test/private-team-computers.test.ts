import { privateFungiAccountOAuthProvider } from "../src/private-fungi-account.js";
import { AppFailureCodec } from "@fungi.computer/agar/failure";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { runInNewContext } from "node:vm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  FetchLike,
  InitializeResult,
  ListToolsResult,
  CallToolResult,
} from "@modelcontextprotocol/client";
import {
  createPrivateTeamComputer,
  deletePrivateTeamComputer,
  describePrivateTeamComputer,
  listPrivateTeamComputers,
  readPrivateComputerPrices,
  startPrivateTeamComputer,
  stopPrivateTeamComputer,
} from "../src/private-team-computers.js";

type FakeComputerReply =
  | Readonly<{
      computers: readonly { computerId: string; name: string }[];
      nextOffset: number | null;
    }>
  | Readonly<{ state: string; position?: number; later?: boolean }>
  | Readonly<{
      kind: string;
      later?: boolean;
      requestId?: string;
      computer?: { computerId: string; name: string; size: string };
    }>
  | Readonly<{
      unitsPerUsd: number | string;
      hourly: Record<string, number>;
      later?: number;
    }>;
const endpoint = "https://hub.test/api/teams/team-1/mcp";
/** The fake Hub answers the tool call with an error result. */
class HubToolError extends Error {}
async function withHub(
  run: (options: { credentialPath: string; fetch: FetchLike }) => Promise<void>,
  execute: (code: string) => FakeComputerReply | Promise<FakeComputerReply>,
  create?: (request: Request) => Response | Promise<Response>,
) {
  const root = await mkdtemp(join(tmpdir(), "team-computers-"));
  const credentialPath = join(root, "credentials.json");
  const provider = privateFungiAccountOAuthProvider({
    endpoint: new URL(endpoint),
    credentialPath,
  });
  await provider.saveClientInformation({
    client_id: "fixture-local",
    redirect_uris: ["http://127.0.0.1/oauth/callback"],
    token_endpoint_auth_method: "none",
  });
  await provider.saveTokens({
    access_token: "fixture-team-access",
    refresh_token: "fixture-team-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  });
  const hubFetch: FetchLike = async (input, init) => {
    const request = new Request(input.toString(), init);
    expect(request.headers.get("Authorization")).toBe(
      "Bearer fixture-team-access",
    );
    if (
      request.url === "https://hub.test/api/teams/team-1/computers" &&
      create !== undefined
    ) {
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      return create(request);
    }
    expect(request.url).toBe(endpoint);
    if (request.method !== "POST") return new Response(null, { status: 202 });
    const message = z
      .object({
        method: z.string(),
        id: z.union([z.string(), z.number()]).optional(),
        params: z.unknown().optional(),
      })
      .parse(await request.json());
    if (message.id === undefined) return new Response(null, { status: 202 });
    let result: InitializeResult | ListToolsResult | CallToolResult;
    if (message.method === "initialize")
      result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-hub", version: "1" },
      };
    else if (message.method === "tools/list")
      result = {
        tools: [
          {
            name: "execute",
            description: "Team control",
            inputSchema: {
              type: "object",
              properties: { code: { type: "string" } },
              required: ["code"],
            },
          },
        ],
      };
    else if (message.method === "tools/call") {
      const call = z
        .object({
          name: z.literal("execute"),
          arguments: z.strictObject({ code: z.string() }),
        })
        .parse(message.params);
      try {
        result = {
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify(await execute(call.arguments.code)),
            },
          ],
        };
      } catch (error) {
        if (!(error instanceof HubToolError)) throw error;
        result = {
          isError: true,
          content: [{ type: "text", text: error.message }],
        };
      }
    } else throw new Error(`Unexpected MCP method: ${message.method}`);
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  };
  try {
    await run({
      credentialPath: join(root, "credentials.json"),
      fetch: hubFetch,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it("follows empty scoped directory pages and reads all four real states without starting", async () => {
  const calls: string[] = [];
  await withHub(
    async (options) => {
      expect(await listPrivateTeamComputers(endpoint, options)).toEqual([
        { computerId: "a", name: "cedar", state: "running" },
        { computerId: "b", name: "birch", state: "sleeping" },
        { computerId: "c", name: "elm", state: "queued", position: 3 },
        { computerId: "d", name: "oak", state: "starting" },
      ]);
      expect(calls.some((code) => code.includes("computers.start"))).toBe(
        false,
      );
    },
    (code) => {
      calls.push(code);
      if (code.includes("computers.list"))
        return code.includes('"offset":0')
          ? { computers: [], nextOffset: 100 }
          : {
              computers: [
                { computerId: "a", name: "cedar" },
                { computerId: "b", name: "birch" },
                { computerId: "c", name: "elm" },
                { computerId: "d", name: "oak" },
              ],
              nextOffset: null,
            };
      if (code.includes('"a"')) return { state: "running" };
      if (code.includes('"b"')) return { state: "sleeping" };
      if (code.includes('"c"')) return { state: "queued", position: 3 };
      return { state: "starting" };
    },
  );
});

it("lists a Computer in a state it does not know as unknown, never as running", async () => {
  let cedar: FakeComputerReply = { state: "hibernating", later: true };
  const hub = (code: string): FakeComputerReply => {
    if (code.includes("computers.list"))
      return {
        computers: [
          { computerId: "a", name: "cedar" },
          { computerId: "b", name: "birch" },
        ],
        nextOffset: null,
      };
    return code.includes('"a"') ? cedar : { state: "sleeping" };
  };
  await withHub(async (options) => {
    expect(await listPrivateTeamComputers(endpoint, options)).toEqual([
      { computerId: "a", name: "cedar", state: "unknown" },
      { computerId: "b", name: "birch", state: "sleeping" },
    ]);
    // It is not taken for a start that worked.
    await expect(
      startPrivateTeamComputer(endpoint, "cedar", {
        ...options,
        onState: () => undefined,
      }),
    ).rejects.toThrow("did not confirm that the Computer started");
    // A state it knows still needs its fields.
    cedar = { state: "queued" };
    await expect(listPrivateTeamComputers(endpoint, options)).rejects.toThrow(
      "invalid Computer response",
    );
  }, hub);
});

it("reports changing queue positions while one start waits, then confirms running", async () => {
  const boot = Promise.withResolvers<FakeComputerReply>();
  const states: Parameters<
    Parameters<typeof startPrivateTeamComputer>[2]["onState"]
  >[0][] = [];
  let polls = 0;
  let starts = 0;
  await withHub(
    async (options) => {
      expect(
        await startPrivateTeamComputer(endpoint, "cedar", {
          ...options,
          onState: (state) => {
            states.push(state);
          },
        }),
      ).toEqual({ computerId: "a", name: "cedar" });
      expect(states).toEqual([
        { state: "starting" },
        { state: "queued", position: 2 },
        { state: "queued", position: 1 },
        { state: "running" },
      ]);
      expect(starts).toBe(1);
    },
    (code) => {
      if (code.includes("computers.list"))
        return {
          computers: [{ computerId: "a", name: "cedar" }],
          nextOffset: null,
        };
      if (code.includes("computers.start")) {
        starts++;
        return boot.promise;
      }
      polls++;
      if (polls === 2) boot.resolve({ state: "running" });
      return { state: "queued", position: polls === 1 ? 2 : 1 };
    },
  );
});

it.each([
  ["running", { state: "running" }, ""],
  [
    "start_failed",
    {
      state: "start_failed",
      reason: "the Computer host refused to start it (HTTP 503)",
    },
    "The Computer didn't start: the Computer host refused to start it (HTTP 503). Try again.",
  ],
  [
    "stopped under pool pressure",
    {
      state: "sleeping",
      reason:
        "Scratch pool full: stopped VM vm-prod-1 with 15032385536 bytes allocated",
    },
    "The Computer stopped: Scratch pool full: stopped VM vm-prod-1 with 15032385536 bytes allocated",
  ],
  // A Hub from before failures carried their reason.
  [
    "start_failed without a reason",
    { state: "start_failed" },
    "The Computer could not start. Try again.",
  ],
] as const)(
  "follows a start the Hub answered as queued until it is %s",
  async (end, last, failure) => {
    const states: Parameters<
      Parameters<typeof startPrivateTeamComputer>[2]["onState"]
    >[0][] = [];
    let polls = 0;
    let starts = 0;
    await withHub(
      async (options) => {
        const started = startPrivateTeamComputer(endpoint, "cedar", {
          ...options,
          onState: (state) => {
            states.push(state);
          },
        });
        if (end === "running")
          expect(await started).toEqual({ computerId: "a", name: "cedar" });
        else await expect(started).rejects.toThrow(failure);
        expect(states).toEqual([
          { state: "starting" },
          { state: "queued", position: 1 },
          { state: "starting" },
          ...(end === "running" ? [last] : []),
        ]);
        expect(starts).toBe(1);
      },
      (code) => {
        if (code.includes("computers.list"))
          return {
            computers: [{ computerId: "a", name: "cedar" }],
            nextOffset: null,
          };
        if (code.includes("computers.start")) {
          expect(code).toBe(
            'return await computers.start({"computerId":"a"});',
          );
          starts++;
          return { state: "queued", position: 1 };
        }
        // The state read asks for a failed start's reason.
        expect(code).toContain('"reason":true');
        polls++;
        return polls === 1 ? { state: "starting" } : last;
      },
    );
  },
);

it("follows a start the Hub answered as still starting until it runs", async () => {
  const states: Parameters<
    Parameters<typeof startPrivateTeamComputer>[2]["onState"]
  >[0][] = [];
  let polls = 0;
  await withHub(
    async (options) => {
      expect(
        await startPrivateTeamComputer(endpoint, "cedar", {
          ...options,
          onState: (state) => {
            states.push(state);
          },
        }),
      ).toEqual({ computerId: "a", name: "cedar" });
      expect(states.at(-1)).toEqual({ state: "running" });
    },
    (code) => {
      if (code.includes("computers.list"))
        return {
          computers: [{ computerId: "a", name: "cedar" }],
          nextOffset: null,
        };
      if (code.includes("computers.start")) return { state: "starting" };
      polls++;
      return polls < 3 ? { state: "starting" } : { state: "running" };
    },
  );
});

it("rejects malformed queue state and non-advancing pagination", async () => {
  await withHub(
    async (options) => {
      await expect(listPrivateTeamComputers(endpoint, options)).rejects.toThrow(
        "invalid Computer response",
      );
    },
    (code) =>
      code.includes("computers.list")
        ? { computers: [{ computerId: "a", name: "cedar" }], nextOffset: null }
        : { state: "queued", position: 0 },
  );
  await withHub(
    async (options) => {
      await expect(listPrivateTeamComputers(endpoint, options)).rejects.toThrow(
        "page cursor",
      );
    },
    () => ({ computers: [], nextOffset: 0 }),
  );
});

it("does not start a missing name or accept a non-running start confirmation", async () => {
  let starts = 0;
  await withHub(
    async (options) => {
      await expect(
        startPrivateTeamComputer(endpoint, "missing", {
          ...options,
          onState: () => undefined,
        }),
      ).rejects.toThrow("No Computer named missing");
      expect(starts).toBe(0);
      await expect(
        startPrivateTeamComputer(endpoint, "a", {
          ...options,
          onState: () => undefined,
        }),
      ).rejects.toThrow("did not confirm");
    },
    (code) => {
      if (code.includes("computers.list"))
        return {
          computers: [{ computerId: "a", name: "cedar" }],
          nextOffset: null,
        };
      starts++;
      return { state: "sleeping" };
    },
  );
});

it("describes one Computer by name or id with its real state and never starts it", async () => {
  const calls: string[] = [];
  await withHub(
    async (options) => {
      expect(
        await describePrivateTeamComputer(endpoint, "cedar", options),
      ).toEqual({
        computerId: "a",
        name: "cedar",
        size: "small",
        state: "sleeping",
      });
      expect(
        await describePrivateTeamComputer(endpoint, "b", options),
      ).toMatchObject({
        name: "birch",
      });
      await expect(
        describePrivateTeamComputer(endpoint, "elm", options),
      ).rejects.toThrow("No Computer named elm in this Team.");
      expect(calls.some((code) => code.includes("computers.start"))).toBe(
        false,
      );
    },
    (code) => {
      calls.push(code);
      if (code.includes("computers.list"))
        return {
          computers: [
            { computerId: "a", name: "cedar", size: "small" },
            { computerId: "b", name: "birch", size: "default" },
          ],
          nextOffset: null,
        };
      // A later Hub says more; this client drops it.
      return { state: "sleeping", later: true };
    },
  );
});

it("creates through authenticated HTTP with identity minted before dispatch", async () => {
  const requests: { requestId: string | null; body: unknown }[] = [];
  await withHub(
    async (options) => {
      expect(
        await createPrivateTeamComputer(
          endpoint,
          { name: "cedar", size: "small", requestId: "req-1" },
          options,
        ),
      ).toEqual({
        kind: "created",
        requestId: "req-1",
        computer: { computerId: "a", name: "cedar", size: "small" },
      });
      const result = await createPrivateTeamComputer(endpoint, {}, options);
      expect(result.requestId).toMatch(/^[a-f0-9-]{36}$/u);
      expect(requests).toEqual([
        { requestId: "req-1", body: { name: "cedar", size: "small" } },
        { requestId: result.requestId, body: {} },
      ]);
      expect(
        await createPrivateTeamComputer(
          endpoint,
          { requestId: "denied" },
          options,
        ),
      ).toEqual({ kind: "denied", requestId: "denied" });
    },
    () => {
      throw new Error("Creation must not use MCP");
    },
    async (request) => {
      const requestId = request.headers.get("x-request-id");
      requests.push({ requestId, body: await request.json() });
      if (requestId === "denied") return new Response(null, { status: 403 });
      return Response.json(
        { computer: { computerId: "a", name: "cedar", size: "small" } },
        { status: 201 },
      );
    },
  );
});

it("stops the Computer a name selects through the control door and returns the Hub's answer as data", async () => {
  const codes: string[] = [];
  await withHub(
    async (options) => {
      expect(await stopPrivateTeamComputer(endpoint, "cedar", options)).toEqual(
        {
          computerId: "a",
          name: "cedar",
          kind: "stopped",
        },
      );
      await expect(
        stopPrivateTeamComputer(endpoint, "elm", options),
      ).rejects.toThrow("No Computer named elm in this Team.");
      expect(codes.filter((code) => code.includes("computers.stop"))).toEqual([
        'return await computers.stop({"computerId":"a"});',
      ]);
    },
    (code) => {
      codes.push(code);
      if (code.includes("computers.list"))
        return {
          computers: [{ computerId: "a", name: "cedar" }],
          nextOffset: null,
        };
      return { kind: "stopped", later: true };
    },
  );
});

it("deletes by the confirmed id with the confirmed name as the handle, without reading the directory again", async () => {
  const codes: string[] = [];
  await withHub(
    async (options) => {
      expect(
        await deletePrivateTeamComputer(
          endpoint,
          { computerId: "a", name: "cedar" },
          options,
        ),
      ).toEqual({ computerId: "a", name: "cedar", kind: "deleted" });
      // A refusal (a rename or a replacement since the question) is data.
      expect(
        await deletePrivateTeamComputer(
          endpoint,
          { computerId: "b", name: "cedar" },
          options,
        ),
      ).toEqual({ computerId: "b", name: "cedar", kind: "mismatch" });
      // Only the delete reached the Hub: no listing could rename the target.
      expect(codes).toEqual([
        'return await computers.delete({"computerId":"a","confirmHandle":"cedar"});',
        'return await computers.delete({"computerId":"b","confirmHandle":"cedar"});',
      ]);
    },
    (code) => {
      codes.push(code);
      return {
        kind: code.includes('"b"') ? "mismatch" : "deleted",
        later: true,
      };
    },
  );
});

it("reads each size's hourly price from the Hub, and nothing from a host without prices", async () => {
  const prices = {
    unitsPerUsd: 100_000,
    hourly: { small: 1_500, default: 3_000, large: 6_000 },
  };
  const codes: string[] = [];
  await withHub(
    async (options) => {
      expect(await readPrivateComputerPrices(endpoint, options)).toEqual(
        prices,
      );
      expect(codes).toEqual(["return await computers.prices({});"]);
    },
    (code) => {
      codes.push(code);
      // A later Hub says more; this client drops it.
      return { ...prices, later: 1, hourly: { ...prices.hourly, huge: 9_000 } };
    },
  );
  // An Oyster or an older Hub has no prices operation: the call fails there.
  await withHub(
    async (options) => {
      expect(
        await readPrivateComputerPrices(endpoint, options),
      ).toBeUndefined();
    },
    () => {
      throw new Error("computers.prices is not a function");
    },
  );
  await withHub(
    async (options) => {
      await expect(
        readPrivateComputerPrices(endpoint, options),
      ).rejects.toThrow("The Hub returned an invalid Computer price response.");
    },
    () => ({ unitsPerUsd: "lots", hourly: {} }),
  );
});

it("uploads the full file allowance outside MCP and allows the setup deadline", async () => {
  const creation = {
    env: {
      TOKEN: { secret: true as const, connectionId: "connection_missing" },
    },
    files: Array.from({ length: 8 }, (_, i) => ({
      path: `/workspace/file-${String(i)}`,
      content: Buffer.alloc(128 * 1024, i).toString("base64"),
      encoding: "base64" as const,
    })),
    setupScript: "sleep 601",
  };
  const deadlines = vi.spyOn(AbortSignal, "timeout");
  try {
    await withHub(
      async (options) => {
        const result = await createPrivateTeamComputer(
          endpoint,
          creation,
          options,
        );
        expect(result).toMatchObject({
          kind: "refused",
          message: "Vault secret connection_missing: does not exist.",
        });
        expect(deadlines).toHaveBeenCalledWith(30 * 60 * 1_000);
      },
      () => {
        throw new Error("Creation must not use MCP");
      },
      async (request) => {
        expect(await request.json()).toEqual(creation);
        expect(request.headers.get("x-request-id")).toMatch(/^[a-f0-9-]{36}$/u);
        return Response.json(
          {
            error: "computer_environment",
            message: "Vault secret connection_missing: does not exist.",
          },
          { status: 404 },
        );
      },
    );
  } finally {
    deadlines.mockRestore();
  }
});

it.each(["network", "timeout"])(
  "retains identity and bytes after %s failure so retry cannot create twice",
  async (failure) => {
    const requests: { requestId: string | null; body: unknown }[] = [];
    const creation = {
      files: [
        { path: "/workspace/a", content: "AAE=", encoding: "base64" as const },
      ],
      setupScript: "echo ready",
    };
    await withHub(
      async (options) => {
        const first = await createPrivateTeamComputer(
          endpoint,
          creation,
          options,
        );
        expect(first.kind).toBe("uncertain");
        const retry = await createPrivateTeamComputer(
          endpoint,
          { ...creation, requestId: first.requestId },
          options,
        );
        expect(retry).toEqual({
          kind: "created",
          requestId: first.requestId,
          computer: { computerId: "a", name: "cedar", size: "small" },
        });
        expect(requests).toHaveLength(2);
        expect(requests[0]).toEqual(requests[1]);
      },
      () => {
        throw new Error("Creation must not use MCP");
      },
      async (request) => {
        requests.push({
          requestId: request.headers.get("x-request-id"),
          body: await request.json(),
        });
        if (requests.length === 1) {
          if (failure === "timeout")
            throw new DOMException("creation deadline expired", "TimeoutError");
          throw new TypeError("connection lost after acceptance");
        }
        return Response.json(
          { computer: { computerId: "a", name: "cedar", size: "small" } },
          { status: 201 },
        );
      },
    );
  },
);

it.each([
  [
    "computer_environment",
    "Vault secret connection_denied: caller cannot use this secret.",
  ],
  ["computer_initialization", "Setup script exited with status 2."],
  [
    "computer_initialization",
    "Setup outcome is unknown; it will not be rerun.",
  ],
])("preserves %s refusal: %s", async (error, message) => {
  await withHub(
    async (options) => {
      expect(
        await createPrivateTeamComputer(
          endpoint,
          { requestId: "request" },
          options,
        ),
      ).toEqual({ kind: "refused", requestId: "request", message });
    },
    () => {
      throw new Error("Creation must not use MCP");
    },
    () => Response.json({ error, message }, { status: 409 }),
  );
});

it("caller cancellation stops the creation wait without retrying", async () => {
  const controller = new AbortController();
  let requests = 0;
  await withHub(
    async (options) => {
      await expect(
        createPrivateTeamComputer(
          endpoint,
          {},
          { ...options, signal: controller.signal },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(requests).toBe(1);
    },
    () => {
      throw new Error("Creation must not use MCP");
    },
    () => {
      requests++;
      const cause = new DOMException("caller cancelled", "AbortError");
      controller.abort(cause);
      throw cause;
    },
  );
});

it.each([
  {
    status: 403,
    body: {
      error: "funding_required",
      resource: "computers",
      message:
        "Add credit to this Team in Billing to create Agents and Computers.",
    },
    message:
      "Add credit to this Team in Billing to create Agents and Computers.",
  },
  {
    status: 429,
    body: {
      error: "capacity",
      reason: "Stop a running Computer or add a payment method.",
    },
    message: "Stop a running Computer or add a payment method.",
  },
  {
    status: 403,
    body: { error: "Email verification required" },
    message: "Email verification required",
  },
  {
    status: 403,
    body: { error: "Local authorization requires computer:execute" },
    message: "Local authorization requires computer:execute",
  },
  { status: 403, body: { error: "Team suspended" }, message: "Team suspended" },
  {
    status: 503,
    body: { error: "Team authority unavailable" },
    message: "Team authority unavailable",
  },
  {
    status: 503,
    body: { error: "Teams unavailable" },
    message: "Teams unavailable",
  },
])(
  "preserves the creation refusal cause at HTTP $status",
  async ({ status, body, message }) => {
    await withHub(
      async (options) => {
        expect(
          await createPrivateTeamComputer(
            endpoint,
            { requestId: "request" },
            options,
          ),
        ).toEqual({ kind: "refused", requestId: "request", message });
      },
      () => {
        throw new Error("Creation must not use MCP");
      },
      () => Response.json(body, { status }),
    );
  },
);

// The Hub at 5ffd4011430bb2ca8a315b79c9249733ee0e48be used this strict
// input for computers.start. Execute the actual emitted code against it.
it.each(["running", "start_failed", "sleeping", "request-error"] as const)(
  "starts once against the previous strict input and handles %s",
  async (result) => {
    const previousStartInput = z.strictObject({
      computerId: z.string().min(1).max(256),
    });
    let starts = 0;
    let stateReads = 0;
    await withHub(
      async (options) => {
        const started = startPrivateTeamComputer(endpoint, "cedar", {
          ...options,
          onState: () => undefined,
        });
        if (result === "running")
          expect(await started).toEqual({ computerId: "a", name: "cedar" });
        else
          await expect(started).rejects.toThrow(
            result === "request-error"
              ? "The Hub did not complete Computer control"
              : "pool full",
          );
        expect(starts).toBe(1);
        expect(stateReads).toBe(
          result === "start_failed" || result === "sleeping" ? 1 : 0,
        );
      },
      (code) => {
        if (code.includes("computers.list"))
          return {
            computers: [{ computerId: "a", name: "cedar" }],
            nextOffset: null,
          };
        // SAFETY: this fixture executes our emitted async code; both supplied
        // operations return the FakeComputerReply shapes defined below.
        return runInNewContext(`(async () => {\n${code}\n})()`, {
          computers: {
            start: (input: unknown) => {
              starts++;
              expect(previousStartInput.parse(input)).toEqual({
                computerId: "a",
              });
              if (result === "request-error")
                throw new Error("start request failed");
              return { state: result };
            },
            state: (input: { computerId: string; reason?: true }) => {
              expect(input).toEqual({ computerId: "a", reason: true });
              stateReads++;
              return { state: result, reason: "pool full" };
            },
          },
        }) as Promise<FakeComputerReply>;
      },
    );
  },
);

it.each([
  [
    "start",
    "We can't reach our database right now, so this Computer can't start. Nothing is lost. Try again in a moment.",
  ],
  ["list", "We can't reach our database right now. Try again in a moment."],
] as const)(
  "says our database is away when the Hub refuses to %s, not to check the login",
  async (operation, words) => {
    let away = operation === "list";
    await withHub(
      async (options) => {
        const hub: FetchLike = async (input, init) => {
          const { method } = new Request(input.toString(), init);
          return away && method === "POST"
            ? AppFailureCodec.toResponse({
                reason: "database_unavailable",
                retryable: true,
              })
            : options.fetch(input, init);
        };
        const asked = { ...options, fetch: hub };
        await expect(
          operation === "list"
            ? listPrivateTeamComputers(endpoint, asked)
            : startPrivateTeamComputer(endpoint, "cedar", {
                ...asked,
                // The directory was read; the database goes away after it.
                onState: () => {
                  away = true;
                },
              }),
        ).rejects.toThrow(words);
      },
      () => ({
        computers: [{ computerId: "a", name: "cedar" }],
        nextOffset: null,
      }),
    );
  },
);

it.each([
  "This Team has no credit to use right now. Billing says why.",
  "Running code is not switched on for this Team yet, so nothing ran.",
])("shows why the Hub ran no Computer control: %s", async (sentence) => {
  await withHub(
    async (options) => {
      await expect(listPrivateTeamComputers(endpoint, options)).rejects.toThrow(
        `The Hub did not complete Computer control: ${sentence}`,
      );
    },
    () => {
      throw new HubToolError(sentence);
    },
  );
});

it("keeps its own advice when an older Hub answers with a bare word", async () => {
  await withHub(
    async (options) => {
      await expect(listPrivateTeamComputers(endpoint, options)).rejects.toThrow(
        "Check your Team login and access, then retry.",
      );
    },
    () => {
      throw new HubToolError("unavailable");
    },
  );
});
