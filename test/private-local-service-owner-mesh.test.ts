import { fixtureCapabilities } from "./fixtures/session-capabilities.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { OperationRefused } from "@fungi.computer/mycelium";
import { MachineLinkPostUnavailable } from "@fungi.computer/seam/machine-link-protocol";
import type {
  PostDeliveryResult,
  PostEnvelope,
} from "@fungi.computer/carrier/post";
import type { Session } from "@fungi.computer/session-wire";
import type { BirdDogMail } from "@fungi.computer/bird-dog";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { createLocalMachineEnrollmentAccount } from "../src/private-fungi-account.js";
import { createLocalMeshLinks } from "../src/private-local-mesh-links.js";
import { createLocalServiceOwners } from "../src/private-local-service-owner.js";
import type { PrivateLocalMailRouting } from "../src/private-local-delegation.js";
import type { EnrolledLocalMachine } from "../src/private-local-mesh-links.js";
import type { OpenLocalServiceRuntime } from "../src/private-local-service-owner.js";
import {
  fixtureEffectiveModel,
  fixtureMailControls,
  fixtureModelControls,
} from "./fixtures/effective-model.js";
import { unusedExtensions } from "./fixtures/unused-extensions.js";
import { writeFreshStore } from "./fixtures/fresh-store.js";

it("forwards a mesh Held receipt through the Local service owner's mail route", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-service-owner-held-"));
  const databasePath = join(
    root,
    ".fungi",
    "agents",
    "local_store_parent",
    "agent.sqlite",
  );
  await mkdir(dirname(databasePath), { recursive: true });
  // Its mode is Full access.
  writeFreshStore(databasePath, "Parent");
  const record: EnrolledLocalMachine = {
    state: "enrolled",
    requestId: "enrollment",
    invocationRoot: root,
    machineLabel: "Remote",
    target: { kind: "oyster" },
    scopeId: "team",
    deviceId: "machine",
    publicKey: "A".repeat(44),
    privateKey: "fixture-key",
    agents: [
      { localAgentId: "local_store_parent", databasePath, name: "Parent" },
    ],
    bindings: [{ selection: 0, agentId: "local_store_parent" }],
    authority: { kind: "oyster", origin: "https://oyster.example" },
  };
  const held = {
    status: "held",
    reason: "recipient_offline",
    message: "waiting: recipient offline",
  } as const;
  const meshResult: PostDeliveryResult = {
    status: "accepted",
    receipt: held,
  };
  let delivered: PostEnvelope | undefined;
  const deliveries: PostEnvelope[] = [];
  const createdSessions = new Map<string, string>();
  const acceptedCommands = new Map<string, string>();
  const acceptedMails: BirdDogMail[] = [];
  let receiveMesh:
    | ((
        record: EnrolledLocalMachine,
        envelope: PostEnvelope,
      ) => Promise<PostDeliveryResult>)
    | undefined;
  let routing: PrivateLocalMailRouting | undefined;

  const meshLinksFactory: typeof createLocalMeshLinks = ({ receive }) => {
    receiveMesh = receive;
    return {
      refresh: async () => {
        await receive(record, {
          key: "remote-directory",
          kind: "machineDirectory",
          address: { teamId: record.scopeId, deviceId: record.deviceId },
          event: { agents: [{ agentId: "remote-child", name: "Child" }] },
        });
      },
      isCurrent: () => Promise.resolve(true),
      deliver: (_record, envelope) => {
        delivered = envelope;
        deliveries.push(envelope);
        return Promise.resolve(meshResult);
      },
      close: () => Promise.resolve(),
      signedIn: () => Promise.resolve(),
    };
  };
  const openRuntime: OpenLocalServiceRuntime = (options) => {
    routing = options.mail;
    const agentId = basename(dirname(options.databasePath ?? databasePath));
    return Promise.resolve({
      databasePath: options.databasePath ?? databasePath,
      agentId,
      name: agentId,
      capabilities: fixtureCapabilities,
      listSessions: () => Promise.resolve({ sessions: [], next: undefined }),
      createSession: (requestId) => {
        const sessionId =
          createdSessions.get(requestId) ?? `session-${requestId}`;
        createdSessions.set(requestId, sessionId);
        return Promise.resolve(sessionId);
      },
      deleteSession: () => Promise.resolve(false),
      extensions: unusedExtensions,
      personExtensions: unusedExtensions,
      effectiveModel: fixtureEffectiveModel,
      ...fixtureModelControls,
      ...fixtureMailControls,
      acceptMail: (mail) => {
        const sessionId =
          mail.to.sessionId ??
          createdSessions.get(mail.key) ??
          `session-${mail.key}`;
        createdSessions.set(mail.key, sessionId);
        const addressed = { ...mail, to: { ...mail.to, sessionId } };
        acceptedMails.push(addressed);
        const commandId =
          acceptedCommands.get(mail.key) ?? `command-${mail.key}`;
        acceptedCommands.set(mail.key, commandId);
        return Promise.resolve({ status: "accepted", commandId, sessionId });
      },
      getSession: (sessionId: string) =>
        // SAFETY: The fixture observes only the Session address.
        ({ address: `session:${sessionId}` }) as Session,
      bindSessionPath: () => true,
      close: () => Promise.resolve(),
    });
  };

  const owners = createLocalServiceOwners(
    openRuntime,
    undefined,
    undefined,
    60_000,
    undefined,
    undefined,
    {
      home: root,
      credentialPath: join(root, "credentials.json"),
      serviceDirectory: join(root, ".fungi", "service"),
      logDirectory: join(root, ".fungi", "logs"),
    },
    meshLinksFactory,
  );
  try {
    await owners.select({
      invocationRoot: root,
      databasePath,
      sessionId: "main",
    });
    await owners.refreshMesh();
    if (routing === undefined)
      throw new Error("Local mail routing was not installed");
    await expect(
      routing.deliver({
        key: "request-key",
        from: {
          kind: "agent",
          agentId: "local_store_parent",
          sessionId: "parent-session",
        },
        to: {
          kind: "agent",
          agentId: "remote-child",
          sessionId: "child-session",
        },
        replyTo: [],
        content: "Work",
        createdAt: 1,
      }),
    ).resolves.toEqual(held);
    expect(delivered).toMatchObject({
      key: "request-key",
      kind: "agentMail",
      address: { scopeId: "team", agentId: "remote-child" },
      event: {
        key: "request-key",
        to: { agentId: "remote-child", sessionId: "child-session" },
      },
    });
    if (receiveMesh === undefined)
      throw new Error("Local mesh receiver was not installed");
    const inbound: BirdDogMail = {
      key: "mail-without-session",
      to: { kind: "agent", agentId: "local_store_parent" },
      from: {
        kind: "agent",
        agentId: "remote-child",
        sessionId: "remote-session",
      },
      replyTo: [
        {
          kind: "agent",
          agentId: "remote-child",
          sessionId: "remote-session",
        },
      ],
      content: "Work",
      createdAt: 2,
      meta: { workOrigin: null },
    };
    const envelope: PostEnvelope = {
      key: inbound.key,
      kind: "agentMail",
      address: { scopeId: "team", agentId: "local_store_parent" },
      event: inbound,
    };
    await expect(receiveMesh(record, envelope)).resolves.toMatchObject({
      status: "accepted",
      receipt: {
        status: "accepted",
        commandId: "command-mail-without-session",
        sessionId: "session-mail-without-session",
      },
    });
    await expect(receiveMesh(record, envelope)).resolves.toMatchObject({
      status: "accepted",
      receipt: {
        status: "accepted",
        commandId: "command-mail-without-session",
        sessionId: "session-mail-without-session",
      },
    });
    expect(createdSessions).toEqual(
      new Map([["mail-without-session", "session-mail-without-session"]]),
    );
    expect(acceptedCommands).toEqual(
      new Map([["mail-without-session", "command-mail-without-session"]]),
    );
    expect(acceptedMails).toHaveLength(2);
    expect(acceptedMails.map(({ to }) => to.sessionId)).toEqual([
      "session-mail-without-session",
      "session-mail-without-session",
    ]);
    expect(deliveries).toHaveLength(1);

    // Whatever the Hub let through, this computer asks its own record again.
    const approvedAs = (
      agent: Partial<EnrolledLocalMachine["agents"][number]>,
    ): EnrolledLocalMachine => ({
      ...record,
      authority: { kind: "oauth", origin: "https://hub.example" },
      agents: record.agents.map((saved) => ({ ...saved, ...agent })),
    });
    const linked = approvedAs({ mode: "full-access" });
    const outside = { kind: "outside", sources: [] };
    for (const [saved, meta, refused] of [
      [{ memberId: "levi" }, { workMembers: ["bob"] }, "another_member"],
      [{ memberId: "levi" }, {}, "unknown"],
      [
        { memberId: "levi" },
        { workMembers: ["levi"], workOrigin: outside },
        "outside",
      ],
      [
        { memberId: "levi", openToTeam: true as const },
        { workMembers: ["bob"], workOrigin: outside },
        "outside",
      ],
      // Saved before links named their member: none can be compared.
      [{}, { workMembers: ["levi"] }, "unknown"],
    ] as const)
      await expect(
        receiveMesh(
          { ...linked, ...saved },
          {
            ...envelope,
            event: { ...inbound, meta: { workOrigin: null, ...meta } },
          },
        ),
      ).resolves.toEqual({ status: "refused", receipt: { refused } });
    const own = { workOrigin: null, workMembers: ["levi"] };
    // A changed device chooses the command id so a report looks like an answer.
    const forgedKey = "earlier-work:report:x:reply:0";
    for (const [meta, refused] of [
      [{}, "unknown"],
      [{ workOrigin: null, workMembers: ["bob"] }, "another_member"],
      [{ workOrigin: outside, workMembers: ["levi"] }, "outside"],
      [own, "wider_mode"],
    ] as const)
      await expect(
        receiveMesh(
          { ...approvedAs({ mode: "read-only" }), memberId: "levi" },
          {
            ...envelope,
            key: forgedKey,
            event: {
              ...inbound,
              key: forgedKey,
              replyTo: [],
              reply: { outcome: "completed", commandId: "x:reply" },
              meta,
            },
          },
        ),
      ).resolves.toEqual({ status: "refused", receipt: { refused } });
    // The Agent may do more now than a person approved, or nobody approved it.
    for (const agent of [{ mode: "workspace" as const }, {}]) {
      const widened = { ...approvedAs(agent), memberId: "levi" };
      await expect(
        receiveMesh(widened, {
          ...envelope,
          event: { ...inbound, meta: own },
        }),
      ).resolves.toEqual({
        status: "refused",
        receipt: { refused: "wider_mode" },
      });
    }
    // Its own notices are named after the key, so a longer one never fits.
    const longKey = "k".repeat(250);
    for (const replyTo of [inbound.replyTo, []])
      await expect(
        receiveMesh(
          { ...linked, memberId: "levi" },
          {
            ...envelope,
            key: longKey,
            event: {
              ...inbound,
              to: { ...inbound.to, sessionId: "parent-session" },
              replyTo,
              key: longKey,
              meta: own,
            },
          },
        ),
      ).resolves.toEqual({
        status: "refused",
        receipt: { refused: "unacceptable" },
      });
    expect(acceptedMails).toHaveLength(2);
    await expect(
      receiveMesh(
        { ...linked, memberId: "levi" },
        {
          ...envelope,
          event: {
            ...inbound,
            meta: own,
          },
        },
      ),
    ).resolves.toMatchObject({ status: "accepted" });
  } finally {
    await owners.close();
    await rm(root, { recursive: true });
  }
});

/** A linked Agent and the messages this computer sends its Team's host. */
async function linkedArea(
  acceptMail: Awaited<
    ReturnType<OpenLocalServiceRuntime>
  >["acceptMail"] = fixtureMailControls.acceptMail,
) {
  const root = await mkdtemp(join(tmpdir(), "local-service-owner-linked-"));
  const databasePath = join(root, ".fungi", "agents", "mine", "agent.sqlite");
  await mkdir(dirname(databasePath), { recursive: true });
  // Its mode is Full access.
  writeFreshStore(databasePath, "Mine");
  const record: EnrolledLocalMachine = {
    state: "enrolled",
    requestId: "enrollment",
    invocationRoot: root,
    machineLabel: "Laptop",
    target: { kind: "oauth", teamId: "team" },
    scopeId: "team",
    deviceId: "machine",
    publicKey: "A".repeat(44),
    privateKey: "fixture-key",
    agents: [
      { localAgentId: "mine", databasePath, name: "Mine", mode: "full-access" },
    ],
    bindings: [{ selection: 0, agentId: "agent_mine" }],
    memberId: "levi",
    authority: { kind: "oauth", origin: "https://hub.example" },
  };
  const sent: PostEnvelope[] = [];
  let answer: PostDeliveryResult | Error = "accepted";
  let receive: Parameters<typeof createLocalMeshLinks>[0]["receive"] = () =>
    Promise.reject(new Error("The link was not made"));
  let opened: Parameters<OpenLocalServiceRuntime>[0] | undefined;
  const owners = createLocalServiceOwners(
    (options) => {
      opened = options;
      return Promise.resolve({
        databasePath,
        agentId: "mine",
        name: "Mine",
        capabilities: fixtureCapabilities,
        listSessions: () => Promise.resolve({ sessions: [], next: undefined }),
        createSession: () => Promise.resolve("unused"),
        deleteSession: () => Promise.resolve(false),
        extensions: unusedExtensions,
        personExtensions: unusedExtensions,
        effectiveModel: fixtureEffectiveModel,
        ...fixtureModelControls,
        ...fixtureMailControls,
        acceptMail,
        assertModeReady: () => undefined,
        setMode: (mode) => {
          const store = new DatabaseSync(databasePath);
          store.prepare("UPDATE private_local_identity SET mode = ?").run(mode);
          store.close();
          return Promise.resolve();
        },
        getSession: (sessionId: string) =>
          // SAFETY: The fixture observes only the Session address.
          ({ address: `session:${sessionId}` }) as Session,
        bindSessionPath: () => true,
        close: () => Promise.resolve(),
      });
    },
    undefined,
    undefined,
    60_000,
    undefined,
    undefined,
    {
      home: root,
      credentialPath: join(root, "credentials.json"),
      serviceDirectory: join(root, ".fungi", "service"),
      logDirectory: join(root, ".fungi", "logs"),
    },
    (options) => {
      ({ receive } = options);
      return {
        refresh: () => Promise.resolve(),
        isCurrent: () => Promise.resolve(true),
        deliver: (_record, envelope) => {
          sent.push(envelope);
          return answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve(answer);
        },
        close: () => Promise.resolve(),
        signedIn: () => Promise.resolve(),
      };
    },
  );
  const select = (mode?: "read-only" | "full-access") =>
    owners.select({
      invocationRoot: root,
      databasePath,
      sessionId: "main",
      mode,
    });
  await select();
  return {
    root,
    work: (envelope: PostEnvelope) => receive(record, envelope),
    sent,
    select,
    routing: () => {
      if (opened?.mail === undefined)
        throw new Error("No mail routing was given");
      return opened.mail;
    },
    /** Who this Agent takes mail from under its Team identity. */
    admitted: () => opened?.meshAdmission?.("mine", "agent_mine"),
    answerWith: (next: PostDeliveryResult | Error) => {
      answer = next;
    },
    /** The host sends its list, as on every connect and before mail. */
    list: (agents: readonly { agentId: string; name: string }[]) =>
      receive(record, {
        key: "directory",
        kind: "machineDirectory",
        address: { teamId: "team", deviceId: "machine" },
        event: { agents },
      }),
    linkState: () => owners.linkState(record),
    modes: () =>
      sent
        .filter(({ kind }) => kind === "machineModes")
        .map(({ event }) => event),
    close: async () => {
      await owners.close();
      await rm(root, { recursive: true });
    },
  };
}

it.each([
  "refused",
  { status: "refused", receipt: { diagnostic: "opaque final receipt" } },
] as const)(
  "preserves a final Post refusal as a permanent mail-routing refusal (%j)",
  async (answer) => {
    const area = await linkedArea();
    try {
      await area.list([
        { agentId: "agent_mine", name: "Mine" },
        { agentId: "far", name: "Far" },
      ]);
      area.answerWith(answer);
      await expect(
        area.routing().deliver({
          key: "finally-refused-letter",
          from: { kind: "agent", agentId: "agent_mine", sessionId: "main" },
          to: { kind: "agent", agentId: "far", sessionId: "far-session" },
          replyTo: [],
          content: "Synthetic report",
          createdAt: 1,
        }),
      ).rejects.toBeInstanceOf(OperationRefused);
      expect(area.sent.filter(({ kind }) => kind === "agentMail")).toHaveLength(
        1,
      );
    } finally {
      await area.close();
    }
  },
);

it("retries a short link drop with the frozen letter, not a new request identity", async () => {
  const area = await linkedArea();
  try {
    await area.list([
      { agentId: "agent_mine", name: "Mine" },
      { agentId: "far", name: "Far" },
    ]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    area.answerWith(new MachineLinkPostUnavailable({ reason: "closed" }));
    const receipt = {
      status: "accepted" as const,
      sessionId: "far-session",
      commandId: "one-command",
    };
    setTimeout(() => {
      area.answerWith({ status: "accepted", receipt });
    }, 10_000);
    const from = {
      kind: "agent",
      agentId: "agent_mine",
      sessionId: "main",
    } as const;
    const letter = {
      key: "frozen-letter",
      from,
      to: { kind: "agent", agentId: "far", sessionId: "far-session" },
      replyTo: [from],
      content: "Work",
      createdAt: 1,
    } as const;
    const result = area.routing().deliver(letter);
    // Attach before advancing the clock, including on the deliberately red run.
    const observed = result.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(15_500);
    expect(await observed).toEqual({ value: receipt });
    const sent = area.sent.filter(({ kind }) => kind === "agentMail");
    expect(sent).toHaveLength(6);
    for (const envelope of sent) expect(envelope).toEqual(sent[0]);
  } finally {
    vi.useRealTimers();
    await area.close();
  }
});

it.each([
  [new MachineLinkPostUnavailable({ reason: "timed_out" }), 6],
  [new Error("authority refused"), 1],
] as const)(
  "bounds retries for %s without claiming uncertain work was never taken",
  async (failure, attempts) => {
    const area = await linkedArea();
    try {
      await area.list([
        { agentId: "agent_mine", name: "Mine" },
        { agentId: "far", name: "Far" },
      ]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      area.answerWith(failure);
      const from = {
        kind: "agent",
        agentId: "agent_mine",
        sessionId: "main",
      } as const;
      const result = area.routing().deliver({
        key: "uncertain-letter",
        from,
        to: { kind: "agent", agentId: "far", sessionId: "far-session" },
        replyTo: [from],
        content: "Work",
        createdAt: 1,
      });
      const observed = result.then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(area.sent.filter(({ kind }) => kind === "agentMail")).toHaveLength(
        attempts,
      );
      const error = await observed;
      if (failure instanceof MachineLinkPostUnavailable)
        expect(error).toHaveProperty(
          "message",
          expect.stringContaining("Could not confirm"),
        );
      else expect(error).toBe(failure);
    } finally {
      vi.useRealTimers();
      await area.close();
    }
  },
);

it("keeps a linked Agent's temporarily missing project store retryable", async () => {
  const area = await linkedArea(() =>
    Promise.resolve({
      status: "accepted",
      sessionId: "main",
      commandId: "received",
    }),
  );
  const store = join(area.root, ".fungi");
  const from = { kind: "agent", agentId: "far", sessionId: "far-session" };
  const work = (key: string): PostEnvelope => ({
    key,
    kind: "agentMail",
    address: { scopeId: "team", agentId: "agent_mine" },
    event: {
      key,
      from,
      to: { kind: "agent", agentId: "agent_mine", sessionId: "main" },
      replyTo: [from],
      content: "Work",
      createdAt: 1,
      meta: { workOrigin: null, workMembers: ["levi"] },
    },
  });
  try {
    await area.list([
      { agentId: "agent_mine", name: "Mine" },
      { agentId: "far", name: "Far" },
    ]);
    await area.work(work("before"));
    await rename(store, `${store}.away`);
    await expect(area.work(work("while-away"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await rename(`${store}.away`, store);
    await area.work(work("after"));
    const database = new DatabaseSync(join(store, "agents/mine/agent.sqlite"));
    database.exec("UPDATE private_local_identity SET archived = 1");
    database.close();
    await expect(area.work(work("archived"))).rejects.toMatchObject({
      reason: "archived",
    });
  } finally {
    await area.close();
    await rm(`${store}.away`, { recursive: true, force: true });
  }
});

it("tells the Team's host each linked Agent's mode, once per change", async () => {
  const area = await linkedArea();
  const has = (mode: string) => ({ agents: [{ agentId: "agent_mine", mode }] });
  try {
    // A host that does not take the report hears it again.
    area.answerWith("refused");
    await area.list([]);
    await expect.poll(area.modes).toEqual([has("full-access")]);
    area.answerWith("accepted");
    await area.list([]);
    await expect
      .poll(area.modes)
      .toEqual([has("full-access"), has("full-access")]);
    await area.linkState();
    expect(area.modes()).toHaveLength(2);
    await area.select("read-only");
    await expect.poll(area.modes).toHaveLength(3);
    expect(area.modes()[2]).toEqual(has("read-only"));
  } finally {
    await area.close();
  }
});

it("treats a full list of the Team as one that may leave Agents out", async () => {
  const area = await linkedArea();
  const listOf = (length: number) =>
    Array.from({ length }, (_, index) => ({
      agentId: `agent_${String(index)}`,
      name: "Agent",
    }));
  const answerTo = (agentId: string) => {
    const from = {
      kind: "agent",
      agentId: "agent_mine",
      sessionId: "main",
    } as const;
    return area.routing().deliver({
      key: `to-${agentId}`,
      from,
      to: { kind: "agent", agentId, sessionId: "far" },
      replyTo: [from],
      content: "Work",
      createdAt: 1,
    });
  };
  const mail = () => area.sent.filter(({ kind }) => kind === "agentMail");
  try {
    await area.list(listOf(255));
    await expect(answerTo("agent_unlisted")).rejects.toThrow(
      "outside this Team",
    );
    expect(mail()).toEqual([]);
    await area.list(listOf(256));
    const admitted = await area.admitted();
    expect(admitted).toHaveLength(257);
    expect(admitted?.[0]).toEqual({ agentId: "agent_mine", name: "Mine" });
    // The same code covers changed membership and changed link permission.
    area.answerWith({ status: "refused", receipt: { refused: "removed" } });
    await expect(answerTo("agent_unlisted")).rejects.toThrow(
      "could not confirm current permission",
    );
    expect(mail()).toHaveLength(1);
  } finally {
    await area.close();
  }
});

it("saves the Agents to resume while a sign-in refresh never returns", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-service-owner-sign-in-"));
  const databasePath = join(root, "agent.sqlite");
  const credentialPath = join(root, "credentials.json");
  const recoveryPath = join(root, "owners.json");
  await writeFile(databasePath, "fixture");
  // A Hub that answers discovery and never answers the token request.
  const asked = Promise.withResolvers<undefined>();
  const hub = createServer((request, response) => {
    if (request.url?.startsWith("/token")) {
      asked.resolve(undefined);
      return;
    }
    const metadata = request.url?.startsWith(
      "/.well-known/oauth-protected-resource",
    )
      ? { resource: `${origin}/api/teams`, authorization_servers: [origin] }
      : {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(metadata));
  });
  await new Promise<void>((resolve) => {
    hub.listen(0, "127.0.0.1", resolve);
  });
  // SAFETY: a server listening on a TCP port reports an AddressInfo.
  const origin = `http://127.0.0.1:${String((hub.address() as AddressInfo).port)}`;
  await createPrivateCredentialStore(credentialPath).modify("fungi", () =>
    Promise.resolve({
      type: "oauth",
      issuer: origin,
      clientId: "fungi-device",
      access: "fixture-access",
      refresh: "fixture-refresh",
      expires: 0,
    }),
  );
  await createLocalMachineEnrollmentAccount(credentialPath).update(
    { kind: "oauth", origin },
    () => [
      {
        state: "enrolled",
        requestId: "sign-in",
        target: { kind: "oauth", teamId: "team" },
        scopeId: "team",
        deviceId: "machine",
        publicKey: "A".repeat(44),
        privateKey: "A".repeat(64),
        invocationRoot: root,
        machineLabel: "Sign in",
        agents: [],
        bindings: [],
      },
    ],
  );
  const openRuntime: OpenLocalServiceRuntime = () =>
    Promise.resolve({
      databasePath,
      agentId: "busy",
      name: "busy",
      capabilities: fixtureCapabilities,
      listSessions: () => Promise.resolve({ sessions: [], next: undefined }),
      createSession: () => Promise.resolve("unused"),
      deleteSession: () => Promise.resolve(false),
      extensions: unusedExtensions,
      personExtensions: unusedExtensions,
      effectiveModel: fixtureEffectiveModel,
      ...fixtureModelControls,
      ...fixtureMailControls,
      idle: () => Promise.resolve({ idle: false, wakeAt: null }),
      getSession: (sessionId: string) =>
        // SAFETY: The fixture observes only the Session address.
        ({ address: `session:${sessionId}` }) as Session,
      bindSessionPath: () => true,
      close: () => Promise.resolve(),
    });
  let signedIn: (() => Promise<void>) | undefined;
  const owners = createLocalServiceOwners(
    openRuntime,
    root,
    undefined,
    60_000,
    undefined,
    undefined,
    {
      home: root,
      credentialPath,
      serviceDirectory: join(root, ".fungi", "service"),
      logDirectory: join(root, ".fungi", "logs"),
    },
    (options) => {
      const links = createLocalMeshLinks(options);
      signedIn = links.signedIn;
      return links;
    },
  );
  try {
    await owners.restore();
    await owners.select({
      invocationRoot: root,
      databasePath,
      sessionId: "main",
    });
    await owners.refreshMesh();
    await asked.promise;
    const closing = Date.now();
    await owners.close();
    // Inside the service's 4 s drain budget, long before the request times out.
    expect(Date.now() - closing).toBeLessThan(4_000);
    expect(JSON.parse(await readFile(recoveryPath, "utf8"))).toEqual([
      { invocationRoot: root, databasePath },
    ]);
    let done = false;
    const waiting = signedIn?.().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    hub.closeAllConnections();
    await waiting;
  } finally {
    hub.closeAllConnections();
    hub.close();
    await owners.close();
    await rm(root, { recursive: true });
  }
});
