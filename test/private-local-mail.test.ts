import { fauxModel } from "@fungi.computer/mule/testing";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { BirdDog, type BirdDogMail } from "@fungi.computer/bird-dog";
import { BirdDogError } from "@fungi.computer/bird-dog/effect";
import { makeHost, type RuntimeHost } from "@fungi.computer/shiitake";
import * as Effect from "effect/Effect";
import { afterEach, expect, it, vi } from "vitest";
import {
  Watchdog,
  type ConcurrentWatchdogRuntime,
  type WatchdogExecutor,
} from "@fungi.computer/watchdog";

import {
  createPrivateLocalMailRoom,
  hasPrivateLocalPendingMail,
} from "../src/private-local-mail.js";
import { createPrivateSqliteOwner } from "../src/private-sqlite-owner.js";
import { createPrivateLocalDelegation } from "../src/private-local-delegation.js";
import { MachineLinkPostUnavailable } from "@fungi.computer/seam/machine-link-protocol";
import { OperationRefused } from "@fungi.computer/mycelium";
import { ShiitakeError } from "@fungi.computer/session-wire";

afterEach(() => vi.restoreAllMocks());

/** Exercise Local's real Post executor through the same native Watchdog owner. */
async function openMail(
  database: DatabaseSync,
  options: Parameters<typeof createPrivateLocalMailRoom>[1],
) {
  const owner = createPrivateSqliteOwner(database);
  const mail = createPrivateLocalMailRoom(owner, options);
  const watchdog: ConcurrentWatchdogRuntime = await Watchdog.make({
    owner,
    concurrentLane: "post",
    execute: (...args: Parameters<WatchdogExecutor>) =>
      executor.execute(...args),
    retryPolicy: (job) => executor.retryPolicy(job),
    isAlive: () => Promise.resolve(false),
    wake: { recompute: () => Promise.resolve() },
  });
  const executor = mail.hostJobs.open({
    transactional: watchdog.transactional,
    readJob: watchdog.read,
    tickConcurrent: watchdog.tickConcurrent,
  });
  const postMail = mail.room.postMail;
  if (postMail === undefined)
    throw new Error("Local's Post room must stage mail");
  return {
    ...mail.room,
    postMail,
    tick: watchdog.tickConcurrent,
    wakeState: watchdog.wakeState,
  };
}

const parent = {
  kind: "agent",
  agentId: "parent-agent",
  sessionId: "main",
} as const;
const child = {
  kind: "agent",
  agentId: "child-agent",
  sessionId: "main",
} as const;

it.each([
  [
    "authority refusal",
    () => new OperationRefused("Agent is outside this project"),
  ],
  [
    "closed addressed Session",
    () =>
      new ShiitakeError("contract", "closed", "Session target is unavailable"),
  ],
] as const)(
  "ends a permanent %s and releases the next unchanged letter",
  async (_name, failure) => {
    const database = new DatabaseSync(":memory:");
    const attempted: string[] = [];
    const room = await openMail(database, {
      now: () => 100,
      deliver: (mail) => {
        attempted.push(mail.key);
        if (mail.key === "old:report:command:0")
          return Promise.reject(failure());
        return Promise.resolve({
          status: "accepted",
          commandId: "fresh-command",
        });
      },
    });
    try {
      for (const key of ["old:report:command:0", "fresh:reply:0"])
        await Effect.runPromise(
          room.postMail({
            key,
            from: child,
            to: parent,
            replyTo: [],
            content: "Synthetic answer",
            createdAt: 1,
          }),
        );
      await room.tick();
      await room.tick();
      expect(attempted).toEqual(["old:report:command:0", "fresh:reply:0"]);
      expect(
        database
          .prepare(
            "SELECT json_extract(value,'$.state') AS state,json_extract(value,'$.reason') AS reason FROM carrier_post_rows WHERE key=?",
          )
          .get("post:old:report:command:0"),
      ).toMatchObject({
        state: "dead",
        reason: "refused",
      });
      expect(await hasPrivateLocalPendingMail(database)).toBe(false);
    } finally {
      database.close();
    }
  },
);

it.each([
  [
    "reconnect refusal",
    () =>
      new OperationRefused("Reconnect is not confirmed", {
        cause: new MachineLinkPostUnavailable({ reason: "closed" }),
      }),
  ],
  [
    "runtime closure",
    () => new ShiitakeError("runtime", "closed", "Service is stopping"),
  ],
  ["unclassified failure", () => new Error("Unclassified receiver failure")],
] as const)(
  "retains custody and conversation order during %s",
  async (_name, failure) => {
    vi.spyOn(Date, "now").mockReturnValue(100);
    const database = new DatabaseSync(":memory:");
    const attempted: string[] = [];
    const room = await openMail(database, {
      now: () => 100,
      deliver: (mail) => {
        attempted.push(mail.key);
        return Promise.reject(failure());
      },
    });
    try {
      for (const key of ["old:report:command:0", "fresh:reply:0"])
        await Effect.runPromise(
          room.postMail({
            key,
            from: child,
            to: parent,
            replyTo: [],
            content: "Synthetic answer",
            createdAt: 1,
          }),
        );
      await room.tick();
      await room.tick();
      expect(attempted).toEqual(["old:report:command:0"]);
      expect(await hasPrivateLocalPendingMail(database)).toBe(true);
      expect(await room.wakeState(100)).toEqual({
        pending: false,
        nextWakeAt: 2100,
      });
    } finally {
      database.close();
    }
  },
);

it("admits an addressed one-way ancestor notice as ordinary work, not a reply", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-local-ancestor-notice-"));
  const database = new DatabaseSync(join(root, "agent.sqlite"));
  const accepted: BirdDogMail[] = [];
  const delegation = createPrivateLocalDelegation({
    agentId: parent.agentId,
    storage: createPrivateSqliteOwner(database),
    directory: {
      list: () =>
        Promise.resolve([
          { agentId: parent.agentId, name: "Parent" },
          { agentId: child.agentId, name: "Worker" },
        ]),
      open: () =>
        Promise.reject(new Error("An addressed notice does not open")),
    },
    routing: {
      deliver: () => Promise.reject(new Error("No reply may be mailed")),
      readSettlement: () => Promise.resolve(undefined),
    },
    accept: (mail) => {
      accepted.push(mail);
      return Promise.resolve({
        status: "accepted",
        sessionId: parent.sessionId,
        commandId: "notice-command",
      });
    },
  });
  const notice = {
    key: "worker-to-parent",
    from: child,
    to: parent,
    replyTo: [],
    content: "Status report",
    createdAt: 1,
    meta: {
      delegation: { ancestors: [parent.agentId, child.agentId], maxDepth: 8 },
    },
  } satisfies BirdDogMail;
  try {
    await expect(delegation.receive(notice)).resolves.toMatchObject({
      commandId: "notice-command",
    });
    // The receiver names the sender from its directory.
    expect(accepted).toEqual([
      {
        ...notice,
        meta: {
          ...notice.meta,
          author: { kind: "agent", id: child.agentId, name: "Worker" },
          workOrigin: { kind: "unknown" },
        },
      },
    ]);
    const mailed: BirdDogMail[] = [];
    const room = await openMail(database, {
      deliver: (mail) => {
        mailed.push(mail);
        return Promise.resolve({ status: "accepted", commandId: "reply" });
      },
      now: () => 2,
    });
    const job = BirdDog.agentJob({
      delivery: "followUp",
      work: {
        jobId: "notice-job",
        sessionId: parent.sessionId,
        commandFactId: "notice-command",
      },
      mail: notice,
    });
    await Effect.runPromise(
      room.fanOut({
        job: { ...job, state: "settled", outcome: "completed" },
        content: "Finished the report",
      }),
    );
    await room.tick();
    expect(mailed).toEqual([]);
    await expect(
      delegation.receive({
        ...notice,
        key: "forged-ancestor",
        meta: {
          delegation: { ancestors: ["other", child.agentId], maxDepth: 8 },
        },
      }),
    ).rejects.toThrow("Local reply does not match");
  } finally {
    await delegation.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("clears a reply from the local outbox when the relay holds custody", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-local-mail-held-"));
  const database = new DatabaseSync(join(root, "agent.sqlite"));
  const deliveries: BirdDogMail[] = [];
  const room = await openMail(database, {
    deliver: (mail) => {
      deliveries.push(mail);
      return Promise.resolve({
        status: "held",
        reason: "recipient_offline",
        message: "waiting: recipient offline",
      });
    },
    now: () => 100,
  });
  const queued = BirdDog.agentJob({
    delivery: "followUp",
    work: {
      jobId: "job-local-held",
      sessionId: child.sessionId,
      commandFactId: "entry-local-held",
    },
    mail: {
      key: "delegation-local-held",
      to: child,
      from: parent,
      replyTo: [parent],
      content: "Run the child task",
      createdAt: 42,
    },
  });
  try {
    await Effect.runPromise(
      room.fanOut({
        job: { ...queued, state: "settled", outcome: "completed" },
        content: "Child result",
      }),
    );
    await room.tick();

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.content).toBe("Child result");
    expect(await hasPrivateLocalPendingMail(database)).toBe(false);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("replays sessionless acceptance and its notice after the Local owner reopens", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-local-atomic-acceptance-"));
  const path = join(root, "agent.sqlite");
  let database = new DatabaseSync(path);
  const sent: BirdDogMail[] = [];
  const options = {
    deliver: (mail: BirdDogMail) => {
      sent.push(mail);
      return Promise.resolve({
        status: "accepted" as const,
        commandId: "sender-receipt",
        sessionId: parent.sessionId,
      });
    },
    now: () => 100,
  };
  const room = createPrivateLocalMailRoom(
    createPrivateSqliteOwner(database),
    options,
  );
  const failingRoom = {
    ...room,
    room: {
      ...room.room,
      postMail: () => Effect.fail(new BirdDogError("injected staging failure")),
    },
  };
  const runtime: RuntimeHost = {
    bind: () =>
      Promise.resolve({
        commit: (mutation) => mutation(),
        requestWake: () => Promise.resolve(),
        close: () => Promise.resolve(),
      }),
  };
  const faux = fauxModel([]);
  const openHost = (storeDatabase: DatabaseSync, mailRoom: typeof room) =>
    makeHost(
      {
        store: createPrivateSqliteOwner(storeDatabase),
        hostJobs: mailRoom.hostJobs,
        extensions: { roster: [], grants: [] },
        runtime,
        instructions: {
          load: () =>
            Promise.resolve({ revision: "sessionless", text: "Local agent" }),
        },
        model: {
          acquire: () =>
            Promise.resolve({
              model: faux.model,
              retryable: () => false,
              stream: faux.stream,
              release: () => Promise.resolve(),
            }),
        },
      },
      mailRoom.room,
    );
  const mail: BirdDogMail = {
    key: "sessionless-local-mail",
    from: child,
    to: { kind: "agent", agentId: parent.agentId },
    replyTo: [child],
    content: "Start work",
    createdAt: 50,
  };
  let failedHost: Awaited<ReturnType<typeof openHost>> | undefined;
  let host: Awaited<ReturnType<typeof openHost>> | undefined;

  try {
    failedHost = await openHost(database, failingRoom);
    await expect(failedHost.acceptMail(mail)).rejects.toThrow();
    expect(
      database
        .prepare(
          "SELECT request_id FROM session_creation_receipts WHERE request_id = ?",
        )
        .get(mail.key),
    ).toBeUndefined();
    expect(
      database
        .prepare(
          "SELECT request_id FROM session_command_admissions WHERE request_id = ?",
        )
        .get(mail.key),
    ).toBeUndefined();
    expect(
      database
        .prepare("SELECT key FROM carrier_post_rows WHERE key = ?")
        .get(`post:${mail.key}:accepted`),
    ).toBeUndefined();
    await failedHost.agent.close();
    failedHost = undefined;

    host = await openHost(database, room);
    const receipt = await host.acceptMail(mail);
    expect(await host.acceptMail(mail)).toEqual(receipt);
    expect(receipt.status).toBe("accepted");
    if (receipt.sessionId === undefined)
      throw new Error("Sessionless mail acceptance returned no Session");
    const sessionId = receipt.sessionId;
    expect(
      database
        .prepare(
          "SELECT request_id FROM session_creation_receipts WHERE request_id = ?",
        )
        .all(mail.key),
    ).toEqual([{ request_id: mail.key }]);
    expect(
      database
        .prepare(
          "SELECT request_id FROM session_command_admissions WHERE request_id = ?",
        )
        .all(mail.key),
    ).toEqual([{ request_id: mail.key }]);
    expect(
      database
        .prepare("SELECT key FROM carrier_post_rows WHERE key = ?")
        .get(`post:${mail.key}:accepted`),
    ).toEqual({ key: `post:${mail.key}:accepted` });
    await host.agent.close();
    host = undefined;

    database.close();
    database = new DatabaseSync(path);
    const reopened = createPrivateLocalMailRoom(
      createPrivateSqliteOwner(database),
      options,
    );
    if (reopened.room.postMail === undefined)
      throw new Error("Reopened Local mail room cannot stage mail");
    host = await openHost(database, reopened);
    expect(await host.acceptMail(mail)).toEqual(receipt);
    expect(
      database
        .prepare(
          "SELECT request_id FROM session_creation_receipts WHERE request_id = ?",
        )
        .all(mail.key),
    ).toEqual([{ request_id: mail.key }]);
    expect(
      database
        .prepare(
          "SELECT request_id FROM session_command_admissions WHERE request_id = ?",
        )
        .all(mail.key),
    ).toEqual([{ request_id: mail.key }]);
    expect(
      database
        .prepare("SELECT key FROM carrier_post_rows WHERE key = ?")
        .all(`post:${mail.key}:accepted`),
    ).toEqual([{ key: `post:${mail.key}:accepted` }]);
    await host.agent.close();
    host = undefined;
    const delivery = await openMail(database, options);
    await delivery.tick();
    await delivery.tick();
    expect(sent).toMatchObject([
      {
        key: `${mail.key}:accepted`,
        from: {
          agentId: parent.agentId,
          sessionId,
        },
        to: {
          agentId: child.agentId,
          sessionId: child.sessionId,
        },
        reply: { outcome: "accepted", commandId: receipt.commandId },
      },
    ]);
    expect(sent).toHaveLength(1);
  } finally {
    if (failedHost !== undefined) await failedHost.agent.close();
    if (host !== undefined) await host.agent.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("reopens and forwards a staged acceptance notice from the durable local outbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-local-accepted-post-"));
  const path = join(root, "agent.sqlite");
  const notice: BirdDogMail = {
    key: "delegation:accepted",
    to: parent,
    from: child,
    replyTo: [],
    content: "Work accepted.",
    createdAt: 100,
    reply: {
      outcome: "accepted",
      commandId: "accepted-command",
    },
  };
  const deliveries: BirdDogMail[] = [];
  const options = {
    deliver: (mail: BirdDogMail) => {
      deliveries.push(mail);
      return Promise.resolve({
        status: "accepted" as const,
        commandId: "receipt-command",
      });
    },
    now: () => 100,
  };
  const firstDatabase = new DatabaseSync(path);
  const first = await openMail(firstDatabase, options);
  await Effect.runPromise(first.postMail(notice));
  firstDatabase.close();

  const reopenedDatabase = new DatabaseSync(path);
  const reopened = await openMail(reopenedDatabase, options);
  try {
    await Effect.runPromise(reopened.postMail({ ...notice, createdAt: 200 }));
    await reopened.tick();
    await reopened.tick();
    expect(deliveries).toEqual([notice]);
    expect(await hasPrivateLocalPendingMail(reopenedDatabase)).toBe(false);
  } finally {
    reopenedDatabase.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("reopens persisted retries and delivers once even when acceptance loses its acknowledgment", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-local-mail-"));
  const childPath = join(root, "child.sqlite");
  const parentDatabase = new DatabaseSync(join(root, "parent.sqlite"));
  const wakeTimes: number[] = [];
  let now = 100;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let recipientAvailable = false;
  let parentCommandId: string | undefined;
  const commandIds: string[] = [];
  let loseAcknowledgment = true;
  let parentReconcile: (() => Promise<void>) | undefined;
  const runtime: RuntimeHost = {
    bind: ({ reconcile, reconcileHost }) => {
      parentReconcile = async () => {
        await Promise.all([reconcile(), reconcileHost?.()]);
      };
      return Promise.resolve({
        commit: (mutation) => mutation(),
        requestWake: () => Promise.resolve(),
        close: () => Promise.resolve(),
      });
    },
  };
  const faux = fauxModel([]);
  faux.setResponses([fauxAssistantMessage("Reply received")]);
  const parentRoom = createPrivateLocalMailRoom(
    createPrivateSqliteOwner(parentDatabase),
    {
      deliver: () => Promise.reject(new Error("The parent owes no replies")),
    },
  );
  const parentHost = await makeHost(
    {
      store: createPrivateSqliteOwner(parentDatabase),
      hostJobs: parentRoom.hostJobs,
      extensions: { roster: [], grants: [] },
      runtime,
      instructions: {
        load: () =>
          Promise.resolve({ revision: "local-mail-v1", text: "Parent agent" }),
      },
      model: {
        acquire: () =>
          Promise.resolve({
            model: faux.model,
            retryable: () => false,
            stream: faux.stream,
            release: () => Promise.resolve(),
          }),
      },
    },
    parentRoom.room,
  );
  const options = {
    deliver: async (mail: BirdDogMail) => {
      if (!recipientAvailable) throw new Error("Parent is unavailable");
      const accepted = await parentHost.acceptMail(mail);
      parentCommandId = accepted.commandId;
      commandIds.push(accepted.commandId);
      if (loseAcknowledgment) {
        loseAcknowledgment = false;
        throw new MachineLinkPostUnavailable({ reason: "timed_out" });
      }
      return accepted;
    },
    scheduleWake: (at: number) => {
      wakeTimes.push(at);
    },
    now: () => now,
  };
  const queued = BirdDog.agentJob({
    delivery: "followUp",
    work: {
      jobId: "job-local-retry",
      sessionId: child.sessionId,
      commandFactId: "entry-local-retry",
    },
    mail: {
      key: "delegation-local-retry",
      to: child,
      from: parent,
      replyTo: [parent],
      content: "Run the child task",
      createdAt: 42,
    },
  });

  try {
    const firstDatabase = new DatabaseSync(childPath);
    const first = await openMail(firstDatabase, options);
    await Effect.runPromise(
      first.fanOut({
        job: { ...queued, state: "settled", outcome: "completed" },
        content: "Child result",
      }),
    );
    await first.tick();
    expect(wakeTimes).toContain(100);
    expect(await first.wakeState(now)).toEqual({
      pending: false,
      nextWakeAt: 2_100,
    });
    firstDatabase.close();

    now = 101;
    wakeTimes.length = 0;
    const reopenedDatabase = new DatabaseSync(childPath);
    const reopened = await openMail(reopenedDatabase, options);
    await reopened.tick();
    expect(await reopened.wakeState(now)).toEqual({
      pending: false,
      nextWakeAt: 2_100,
    });
    expect(
      (await parentHost.agent.session(parent.sessionId).read()).messages,
    ).toEqual([]);

    now = 2_100;
    recipientAvailable = true;
    await reopened.tick();
    expect(commandIds).toHaveLength(1);
    const retry = await reopened.wakeState(now);
    if (retry.nextWakeAt === null)
      throw new Error("Lost acknowledgment needs a retry");
    reopenedDatabase.close();
    // The sender also restarts after the recipient accepted: neither process
    // memory nor a transport acknowledgment is the recipient's deduplication.
    now = retry.nextWakeAt;
    const afterLostAckDatabase = new DatabaseSync(childPath);
    try {
      const afterLostAck = await openMail(afterLostAckDatabase, options);
      await afterLostAck.tick();
      await afterLostAck.tick();
      expect(commandIds).toHaveLength(2);
      expect(new Set(commandIds).size).toBe(1);
    } finally {
      afterLostAckDatabase.close();
    }

    const session = parentHost.agent.session(parent.sessionId);
    expect((await session.read()).messages).toEqual([]);
    if (parentReconcile === undefined)
      throw new Error("Missing parent reconciliation");
    await parentReconcile();
    await parentReconcile();
    const messages = (await session.read()).messages.filter(
      (message) => message.value.role === "user",
    );
    expect(messages).toHaveLength(1);
    expect(parentCommandId).toEqual(expect.any(String));
    expect(messages[0]?.commandId).toBe(parentCommandId);
    expect(JSON.stringify(messages[0]?.value)).toContain("Child result");
  } finally {
    await parentHost.agent.close();
    parentDatabase.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ["fan-out", "completed"],
  ["completion", "completed"],
  ["fan-out", "cancelled"],
  ["completion", "cancelled"],
] as const)(
  "recovers %s persistence failure and keeps %s delivery across both owners reopening",
  async (failureBoundary, outcome) => {
    let clock = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const root = await mkdtemp(join(tmpdir(), "fungi-local-settlement-"));
    const parentPath = join(root, "parent.sqlite");
    let parentDatabase = new DatabaseSync(parentPath);
    const childPath = join(root, "child.sqlite");
    let parentReconcile: (() => Promise<void>) | undefined;
    const parentRuntime: RuntimeHost = {
      bind: ({ reconcile, reconcileHost }) => {
        parentReconcile = async () => {
          await Promise.all([reconcile(), reconcileHost?.()]);
        };
        return Promise.resolve({
          commit: (mutation) => mutation(),
          requestWake: () => Promise.resolve(),
          close: () => Promise.resolve(),
        });
      },
    };
    const faux = fauxModel([]);
    faux.setResponses(
      outcome === "cancelled"
        ? [fauxAssistantMessage("Reply received")]
        : [
            fauxAssistantMessage("Child result"),
            fauxAssistantMessage("Reply received"),
          ],
    );
    const openParent = (database: DatabaseSync) => {
      const mail = createPrivateLocalMailRoom(
        createPrivateSqliteOwner(database),
        {
          deliver: () =>
            Promise.reject(new Error("The parent owes no replies")),
        },
      );
      return makeHost(
        {
          store: createPrivateSqliteOwner(database),
          hostJobs: mail.hostJobs,
          extensions: { roster: [], grants: [] },
          runtime: parentRuntime,
          instructions: {
            load: () => Promise.resolve({ revision: "parent", text: "Parent" }),
          },
          model: {
            acquire: () =>
              Promise.resolve({
                model: faux.model,
                retryable: () => false,
                stream: faux.stream,
                release: () => Promise.resolve(),
              }),
          },
        },
        mail.room,
      );
    };
    let parentHost = await openParent(parentDatabase);
    let childReconcile: (() => Promise<void>) | undefined;
    let parentCommandId: string | undefined;
    let posts = 0;
    const openChild = async (database: DatabaseSync) => {
      const room = createPrivateLocalMailRoom(
        createPrivateSqliteOwner(database),
        {
          deliver: async (mail) => {
            expect(mail.to).toEqual(parent);
            posts += 1;
            const accepted = await parentHost.acceptMail(mail);
            parentCommandId = accepted.commandId;
            return accepted;
          },
        },
      );
      const host = await makeHost(
        {
          store: createPrivateSqliteOwner(database),
          hostJobs: room.hostJobs,
          extensions: { roster: [], grants: [] },
          runtime: {
            bind: (input) => {
              childReconcile = async () => {
                await input.reconcile();
                await input.reconcileHost?.();
              };
              return Promise.resolve({
                commit: (mutation) => mutation(),
                requestWake: () => Promise.resolve(),
                close: () => Promise.resolve(),
              });
            },
          },
          instructions: {
            load: () => Promise.resolve({ revision: "child", text: "Child" }),
          },
          model: {
            acquire: () =>
              Promise.resolve({
                model: faux.model,
                retryable: () => false,
                stream: faux.stream,
                release: () => Promise.resolve(),
              }),
          },
        },
        room.room,
      );
      return host;
    };
    let childDatabase = new DatabaseSync(childPath);
    let childHost = await openChild(childDatabase);
    const behaviour = await Promise.allSettled([
      (async () => {
        const failureMessage =
          failureBoundary === "fan-out"
            ? "Agent reply fan-out is unavailable"
            : "Agent reply delivery is unavailable";
        childDatabase.exec(
          failureBoundary === "fan-out"
            ? "CREATE TRIGGER fail_mail_write BEFORE INSERT ON carrier_post_rows BEGIN SELECT RAISE(ABORT, 'interrupted'); END"
            : "CREATE TRIGGER fail_mail_write BEFORE UPDATE ON carrier_post_rows WHEN json_extract(NEW.value, '$.state') = 'delivered' BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
        );
        await childHost.acceptMail({
          key: "file-settlement",
          to: child,
          from: parent,
          replyTo: [parent],
          content: "Run child",
          createdAt: 1,
        });
        if (outcome === "cancelled") {
          await childHost.agent
            .withMeta({
              author: { kind: "member", id: "member-ada", name: "Ada" },
            })
            .session(child.sessionId)
            .abort();
          await childHost.agent
            .withMeta({
              author: { kind: "member", id: "member-grace", name: "Grace" },
            })
            .session(child.sessionId)
            .abort();
        }
        if (childReconcile === undefined)
          throw new Error("missing child reconciliation");
        if (failureBoundary === "fan-out")
          await expect(childReconcile()).rejects.toThrow(failureMessage);
        else {
          await childReconcile();
          expect(await hasPrivateLocalPendingMail(childDatabase)).toBe(true);
        }
        expect(
          childDatabase
            .prepare(
              "SELECT state, outcome FROM watchdog_jobs WHERE state = 'settled'",
            )
            .all(),
        ).toHaveLength(1);
        if (failureBoundary === "fan-out")
          await expect(childHost.agent.close()).rejects.toThrow(failureMessage);
        else await childHost.agent.close();
        childDatabase.close();

        childDatabase = new DatabaseSync(childPath);
        childDatabase.exec("DROP TRIGGER fail_mail_write");
        clock += 2_000;
        childHost = await openChild(childDatabase);
        await childReconcile();
        await childReconcile();
        expect(
          (await parentHost.agent.session(parent.sessionId).read()).messages,
        ).toEqual([]);
        if (parentReconcile === undefined)
          throw new Error("Missing parent reconciliation");
        await parentReconcile();
        await childReconcile();
        await parentReconcile();
        const messages = (
          await parentHost.agent.session(parent.sessionId).read()
        ).messages.filter((message) => message.value.role === "user");
        expect(messages).toHaveLength(1);
        expect(parentCommandId).toEqual(expect.any(String));
        expect(messages[0]?.commandId).toBe(parentCommandId);
        expect(JSON.stringify(messages[0]?.value)).toContain(
          outcome === "cancelled" ? "Work cancelled by Ada." : "Child result",
        );
        expect(posts).toBe(failureBoundary === "fan-out" ? 1 : 2);
        expect(faux.state.callCount).toBe(outcome === "cancelled" ? 1 : 2);
        const completedPosts = posts;
        await childHost.agent.close();
        childDatabase.close();
        await parentHost.agent.close();
        parentDatabase.close();

        parentDatabase = new DatabaseSync(parentPath);
        parentHost = await openParent(parentDatabase);
        childDatabase = new DatabaseSync(childPath);
        childHost = await openChild(childDatabase);
        await childReconcile();
        await parentReconcile();
        await childReconcile();
        expect(posts).toBe(completedPosts);
        expect(faux.state.callCount).toBe(outcome === "cancelled" ? 1 : 2);
        const reopenedMessages = (
          await parentHost.agent.session(parent.sessionId).read()
        ).messages.filter((message) => message.value.role === "user");
        expect(reopenedMessages).toEqual(messages);
      })(),
    ]);
    const cleanup = await Promise.allSettled([
      (async () => {
        if (childDatabase.isOpen) {
          try {
            await childHost.agent.close();
          } finally {
            childDatabase.close();
          }
        }
      })(),
      (async () => {
        if (parentDatabase.isOpen) {
          try {
            await parentHost.agent.close();
          } finally {
            parentDatabase.close();
          }
        }
      })(),
    ]);
    const removed = await Promise.allSettled([
      rm(root, { recursive: true, force: true }),
    ]);
    const failures: unknown[] = [];
    for (const result of [...behaviour, ...cleanup, ...removed]) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Local mail proof or owner teardown failed",
      );
  },
);
