import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import { z } from "zod";
import type { BirdDogMail } from "@fungi.computer/bird-dog";
import { Mycelium } from "@fungi.computer/mycelium";
import { directSandbox } from "@fungi.computer/mycelium/testing";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { createNativeSqliteOwnerFixture } from "../../../packages/shiitake/test/fixtures/native-sqlite-owner.fixture.js";
import {
  createPrivateLocalAgentControl,
  type LocalAgentControlDirectory,
  type LocalLinkedTeams,
} from "../src/private-local-agent-control.js";
import { capturePrivateLocalConfigRoot } from "../src/private-local-config-root.js";
import { createPrivateLocalDelegation } from "../src/private-local-delegation.js";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { createLocalMachineEnrollmentAccount } from "../src/private-fungi-account.js";
import { createLocalLinkControl } from "../src/private-local-mesh-control.js";
import {
  createLocalServiceOwners,
  type OpenLocalServiceRuntime,
} from "../src/private-local-service-owner.js";
import { writeFreshStore } from "./fixtures/fresh-store.js";

const team = {
  self: { agentId: "agent_me", name: "Reviewer" },
  agents: [{ agentId: "agent_far", name: "Foreman" }],
};
/** Only `local_me` was linked by a person. */
const linked: LocalLinkedTeams = {
  all: (agentId) => Promise.resolve(agentId === "local_me" ? [team] : []),
  reaching: (agentId, target) =>
    Promise.resolve(
      agentId === "local_me" && target === "agent_far" ? team : undefined,
    ),
};
const folder = [
  { agentId: "local_me", name: "Reviewer" },
  { agentId: "local_other", name: "Other" },
];

function delegationOf(agentId: string) {
  const fixture = createNativeSqliteOwnerFixture();
  const sent: BirdDogMail[] = [];
  const accepted: BirdDogMail[] = [];
  const delegation = createPrivateLocalDelegation({
    agentId,
    storage: fixture.owner,
    directory: {
      linked,
      list: () => Promise.resolve(folder),
      open: () => Promise.reject(new Error("A Team Agent must not be opened")),
    },
    routing: {
      deliver: (mail) => {
        sent.push(mail);
        return Promise.resolve({
          status: "accepted",
          commandId: "far-work",
          sessionId: "far-session",
        });
      },
      readSettlement: () =>
        Promise.reject(new Error("Agent is outside this Local project")),
    },
    meshAdmission: (recipient) =>
      Promise.resolve(
        recipient === team.self.agentId
          ? [team.self, ...team.agents]
          : undefined,
      ),
    accept: (mail) => {
      accepted.push(mail);
      return Promise.resolve({ status: "accepted", commandId: "carrying" });
    },
  });
  const send = () =>
    delegation.send(
      {
        agentId: "agent_far",
        requestId: "review",
        delivery: "followUp",
        text: "Review this",
      },
      "main",
      new AbortController().signal,
      { toolCallId: "tool", sendIndex: 0 },
    );
  return { fixture, sent, accepted, delegation, send };
}

it("sends Team work under the linked identity, takes its answer and stops waiting", async () => {
  const { fixture, sent, accepted, delegation, send } =
    delegationOf("local_me");
  try {
    await send();
    const [mail] = sent;
    if (mail === undefined) throw new Error("Nothing was sent");
    const self = { kind: "agent", agentId: "agent_me", sessionId: "main" };
    expect(mail.from).toEqual(self);
    expect(mail.replyTo).toEqual([self]);
    // The folder's own id never leaves this computer.
    expect(JSON.stringify(mail)).not.toContain("local_me");
    expect(await delegation.outstanding()).toMatchObject({
      commandId: "far-work",
    });
    await delegation.receive({
      key: `${mail.key}:reply:0`,
      from: {
        kind: "agent",
        agentId: "agent_far",
        sessionId: "far-session",
      },
      to: { kind: "agent", agentId: "agent_me", sessionId: "main" },
      replyTo: [],
      content: "Reviewed",
      createdAt: Date.now(),
      reply: { commandId: "far-work", outcome: "completed" },
    });
    expect(accepted.map(({ content }) => content)).toEqual(["Reviewed"]);
    expect(await delegation.outstanding()).toBeUndefined();
  } finally {
    await delegation.close();
    fixture.close();
  }
});

it("refuses Team work from an Agent nobody linked", async () => {
  const { fixture, sent, delegation, send } = delegationOf("local_other");
  try {
    await expect(send()).rejects.toThrow("Agent is outside this Local project");
    expect(sent).toEqual([]);
  } finally {
    await delegation.close();
    fixture.close();
  }
});

/** What one Agent's own tools show and accept. */
async function throughTools(agentId: string) {
  const fixture = createNativeSqliteOwnerFixture();
  const unused = () => Promise.reject(new Error("unused"));
  const directory: LocalAgentControlDirectory = {
    linked,
    list: () => Promise.resolve(folder),
    send: () =>
      Promise.resolve({
        status: "accepted",
        commandId: "far-work",
        sessionId: "far-session",
      }),
    checkModel: () => Promise.reject(new Error("Agent is outside this folder")),
    open: () => Promise.reject(new Error("Agent is outside this folder")),
    create: unused,
    answer: unused,
    escalate: unused,
    archive: unused,
    unarchive: unused,
  };
  const tools = z.object({
    listed: z.array(z.object({ agentId: z.string() })),
    sent: z.string(),
    read: z.string(),
  });
  let seen: z.output<typeof tools> | undefined;
  const runtime = await Mycelium.make({
    sources: [
      createPrivateLocalAgentControl({
        agentId,
        directory,
        storage: fixture.owner,
      }).control,
    ],
    sandbox: directSandbox(async ({ agents }) => {
      if (
        agents?.list === undefined ||
        agents.send === undefined ||
        agents.sessions === undefined
      )
        throw new Error("Agent tools are unavailable");
      const outcome = (work: Promise<unknown>) =>
        work.then(
          (value) => JSON.stringify(value),
          (cause: unknown) => String(cause),
        );
      seen = tools.parse({
        listed: await agents.list({}),
        sent: await outcome(
          agents.send({
            agentId: "agent_far",
            requestId: "review",
            delivery: "followUp",
            text: "Review this",
          }),
        ),
        read: await outcome(agents.sessions({ agentId: "agent_far" })),
      });
      return null;
    }),
    session: { sessionId: "main" },
  });
  const lease = await runtime.acquire();
  try {
    const prepared = await Effect.runPromise(
      lease.executeTool.prepare({
        type: "toolCall",
        id: "tools",
        name: "execute",
        arguments: { code: "return null" },
      }),
    );
    await Effect.runPromise(Stream.runCollect(prepared.execute()));
  } finally {
    await lease.release();
    await runtime.close();
    fixture.close();
  }
  if (seen === undefined) throw new Error("The tools did not run");
  return { ...seen, listed: seen.listed.map((agent) => agent.agentId) };
}

it("shows and accepts Team Agents only in a linked Agent's own tools", async () => {
  const mine = await throughTools("local_me");
  expect(mine.listed).toEqual(["local_me", "local_other", "agent_far"]);
  expect(JSON.parse(mine.sent)).toEqual({
    status: "accepted",
    commandId: "far-work",
  });
  expect(mine.read).toContain("in your Team, not in this folder");

  const other = await throughTools("local_other");
  expect(other.listed).toEqual(["local_me", "local_other"]);
  expect(other.sent).toContain("Agent is outside this folder");
});

it("lets an Agent made in this service run take linked mail without a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-linked-create-"));
  const parent = join(
    root,
    ".fungi",
    "agents",
    "local_store_parent",
    "agent.sqlite",
  );
  await mkdir(dirname(parent), { recursive: true });
  writeFreshStore(parent, "Parent");
  const opened: Parameters<OpenLocalServiceRuntime>[0][] = [];
  const owners = createLocalServiceOwners(
    (options) => {
      opened.push(options);
      return Promise.reject(new Error("The opening is all this test reads"));
    },
    undefined,
    undefined,
    60_000,
    undefined,
    undefined,
    capturePrivateLocalConfigRoot(root),
  );
  try {
    await expect(
      owners.select({ invocationRoot: root, databasePath: parent }),
    ).rejects.toThrow("The opening is all this test reads");
    const control = opened[0]?.agentControl;
    if (control === undefined) throw new Error("No folder directory was given");
    await expect(
      control.create(
        {
          requestId: "child",
          createdBy: "local_store_parent",
          createdBySessionId: "main",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("The opening is all this test reads");
    expect(opened[1]).toMatchObject({ createRequestId: "child" });
    expect(opened[1]?.meshAdmission).toBeDefined();
  } finally {
    await owners.close();
    await rm(root, { recursive: true, force: true });
  }
});

type Join = Readonly<{
  requestId: string;
  agents: { name: string; mode: string }[];
}>;

/** A Hub that answers each request from a script, and one linkable Agent. */
async function linkArea(
  answer: (path: string, join: Join | undefined) => [number, unknown],
) {
  const home = await mkdtemp(join(tmpdir(), "fungi-link-control-"));
  const root = join(home, "project");
  const agentId = "local_store_reviewer";
  const databasePath = join(root, ".fungi", "agents", agentId, "agent.sqlite");
  await mkdir(dirname(databasePath), { recursive: true });
  writeFreshStore(databasePath, "Reviewer");
  const joins: Join[] = [];
  const paths: string[] = [];
  const hub: Server = createServer((request, response) => {
    void text(request).then((body) => {
      const path = request.url ?? "";
      paths.push(path.slice(path.lastIndexOf("/") + 1));
      const joining = path.endsWith("/join")
        ? z
            .object({
              requestId: z.string(),
              agents: z.array(z.object({ name: z.string(), mode: z.string() })),
            })
            .parse(JSON.parse(body))
        : undefined;
      if (joining !== undefined) joins.push(joining);
      const [status, value] = answer(path, joining);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    });
  });
  await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
  const { port } = z.object({ port: z.number() }).parse(hub.address());
  const origin = `http://127.0.0.1:${String(port)}`;
  const configRoot = capturePrivateLocalConfigRoot(home);
  const { credentialPath } = configRoot;
  await createPrivateCredentialStore(credentialPath).modify("fungi", () =>
    Promise.resolve({
      type: "oauth",
      access: "fixture-access",
      refresh: "fixture-refresh",
      expires: Date.now() + 3_600_000,
      issuer: origin,
    }),
  );
  let refreshed = 0;
  const control = createLocalLinkControl({
    configRoot,
    owners: {
      refreshMesh: () => {
        refreshed += 1;
        return Promise.resolve();
      },
      linkState: () => Promise.resolve({ connected: true, agents: [] }),
    },
  });
  const { signal } = new AbortController();
  const target = { origin, teamId: "team" };
  return {
    joins,
    paths,
    /** The person changes the Agent's permission mode in the terminal. */
    setMode: (mode: string) => {
      const store = new DatabaseSync(databasePath);
      store.prepare("UPDATE private_local_identity SET mode = ?").run(mode);
      store.close();
    },
    refreshed: () => refreshed,
    link: () =>
      control.join(
        {
          ...target,
          invocationRoot: root,
          machineLabel: "laptop",
          agents: [agentId],
        },
        signal,
      ),
    remove: () => control.remove(target, signal),
    read: () => control.read({ invocationRoot: root }),
    saved: async () =>
      (
        await createLocalMachineEnrollmentAccount(credentialPath).read()
      ).flatMap(({ enrollments }) => enrollments.map(({ state }) => state)),
    close: async () => {
      hub.closeAllConnections();
      await new Promise((resolve) => hub.close(resolve));
      await rm(home, { recursive: true, force: true });
    },
  };
}

const joined = {
  kind: "joined",
  deviceId: "device",
  agents: [{ selection: 0, agentId: "agent_me" }],
  memberId: "levi",
  openToTeam: false,
};

it("links under the computer's label when the Team already uses the name", async () => {
  const area = await linkArea((_path, join) =>
    join?.agents[0]?.name === "Reviewer"
      ? [409, { error: "name_taken" }]
      : [200, joined],
  );
  try {
    await area.link();
    expect(area.joins.map(({ agents }) => agents[0]?.name)).toEqual([
      "Reviewer",
      "Reviewer (laptop)",
    ]);
    expect(await area.read()).toMatchObject({
      agents: [{ agentId: "local_store_reviewer", name: "Reviewer" }],
      links: [
        {
          joined: true,
          connected: true,
          waiting: 0,
          agents: [{ name: "Reviewer (laptop)" }],
        },
      ],
    });
    // The same choice again is the same link, not a second one.
    await area.link();
    expect(area.joins).toHaveLength(2);
  } finally {
    await area.close();
  }
});

it("states the Agent's mode when it joins, and pauses it once the mode is wider", async () => {
  const area = await linkArea(() => [200, joined]);
  const paused = async () =>
    (await area.read()).links[0]?.agents.map((agent) => agent.paused);
  try {
    area.setMode("workspace");
    await area.link();
    expect(area.joins[0]?.agents).toEqual([
      { name: "Reviewer", mode: "workspace" },
    ]);
    expect(await paused()).toEqual([false]);
    area.setMode("full-access");
    expect(await paused()).toEqual([true]);
    // Narrower than approved needs nobody.
    area.setMode("read-only");
    expect(await paused()).toEqual([false]);
  } finally {
    await area.close();
  }
});

it("keeps nothing after a refusal, and the same request after an outage", async () => {
  let status = 403;
  const area = await linkArea(() =>
    status === 200 ? [200, joined] : [status, {}],
  );
  try {
    await expect(area.link()).rejects.toThrow(
      "cannot link Agents to this Team",
    );
    expect(await area.saved()).toEqual([]);
    status = 503;
    await expect(area.link()).rejects.toThrow("HTTP 503");
    expect(await area.saved()).toEqual(["pending"]);
    status = 200;
    await area.link();
    expect(await area.saved()).toEqual(["enrolled"]);
    expect(area.joins[2]?.requestId).toBe(area.joins[1]?.requestId);
  } finally {
    await area.close();
  }
});

it("removes a link on the Hub first, and keeps it here when the Hub fails", async () => {
  let revoke = 500;
  const area = await linkArea((path) =>
    path.endsWith("/revoke") ? [revoke, {}] : [200, joined],
  );
  try {
    await area.link();
    await expect(area.remove()).rejects.toThrow("It is still linked");
    expect(await area.saved()).toEqual(["enrolled"]);
    revoke = 202;
    const before = area.refreshed();
    await area.remove();
    expect(await area.saved()).toEqual([]);
    expect(area.refreshed()).toBe(before + 1);
    await expect(area.remove()).rejects.toThrow("not linked to that Team");
  } finally {
    await area.close();
  }
});

it("removes a join whose answer was lost by asking which device it made", async () => {
  let lost = true;
  const area = await linkArea((path) =>
    path.endsWith("/revoke") ? [200, {}] : lost ? [502, {}] : [200, joined],
  );
  try {
    await expect(area.link()).rejects.toThrow("HTTP 502");
    lost = false;
    await area.remove();
    expect(area.paths).toEqual(["join", "join", "revoke"]);
    expect(await area.saved()).toEqual([]);
  } finally {
    await area.close();
  }
});
