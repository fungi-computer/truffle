import { messageWorkOrigin } from "@fungi.computer/agar/agents";
import { OperationRefused } from "@fungi.computer/mycelium";
import {
  createFleetCorrespondence,
  type AgentGrant,
} from "@fungi.computer/shiitake/fleet";
import type { Json } from "@fungi.computer/session-wire/extensions";
import { expect, it, vi } from "vitest";
import type { BirdDogMail } from "@fungi.computer/bird-dog";
import type { CommandSettlement } from "@fungi.computer/session-wire";
import { createNativeSqliteOwnerFixture } from "../../../packages/shiitake/test/fixtures/native-sqlite-owner.fixture.js";
import { createPrivateLocalDelegation } from "../src/private-local-delegation.js";

it("an unmatched answer is an explicit permanent refusal, not a receiver outage", async () => {
  const fixture = createNativeSqliteOwnerFixture();
  const delegation = createPrivateLocalDelegation({
    agentId: "parent",
    storage: fixture.owner,
    directory: {
      list: () =>
        Promise.resolve([
          { agentId: "parent", name: "Parent" },
          { agentId: "child", name: "Child" },
        ]),
      open: () => Promise.reject(new Error("Must not open")),
    },
    routing: {
      deliver: () => Promise.reject(new Error("Must not deliver")),
      readSettlement: () => Promise.resolve(undefined),
    },
    accept: () => Promise.reject(new Error("Must not start a turn")),
  });
  try {
    await expect(
      delegation.receive({
        key: "nobody-sent-this:reply:0",
        from: { kind: "agent", agentId: "child", sessionId: "main" },
        to: { kind: "agent", agentId: "parent", sessionId: "main" },
        replyTo: [],
        content: "An answer nobody requested",
        createdAt: 1,
        reply: { outcome: "completed", commandId: "invented" },
      }),
    ).rejects.toBeInstanceOf(OperationRefused);
  } finally {
    await delegation.close();
    fixture.close();
  }
});

it.each([false, true])(
  "an unanswered child item is reminded at most twice, never escalated (closing during settlement: %s)",
  async (closing) => {
    vi.useFakeTimers();
    const fixture = createNativeSqliteOwnerFixture();
    const sent: BirdDogMail[] = [];
    const reminders: unknown[] = [];
    let finishSettlement: (() => void) | undefined;
    const delegation = createPrivateLocalDelegation({
      agentId: "parent",
      storage: fixture.owner,
      directory: {
        list: () =>
          Promise.resolve([
            { agentId: "parent", name: "Shiitake" },
            { agentId: "child", name: "Sol" },
          ]),
        open: () => Promise.reject(new Error("Must not open")),
      },
      routing: {
        deliver: (mail) => {
          sent.push(mail);
          return Promise.resolve({
            status: "accepted",
            commandId: "child-work",
          });
        },
        readSettlement: () => Promise.resolve(undefined),
      },
      accept: () =>
        Promise.resolve({ status: "accepted", commandId: "carrying-turn" }),
      unattended: {
        readSettlement: (_sessionId, commandId) => {
          const settlement = {
            acceptedSender: null,
            delegator: null,
            terminal: {
              commandId,
              outcome: "completed",
              sequence: 1,
              diagnostic: null,
            },
            content: "Done",
            usage: [],
            toolCalls: 0,
            waitingOnYou: [],
          } satisfies CommandSettlement;
          if (closing)
            return new Promise<CommandSettlement>((resolve) => {
              finishSettlement = () => {
                resolve(settlement);
              };
            });
          return Promise.resolve(settlement);
        },
        remind: (item, receiverSessionId, number) => {
          reminders.push({ item, receiverSessionId, number });
          return Promise.resolve({
            status: "reminded",
            commandId: `reminder-${String(number)}`,
          });
        },
      },
    });
    try {
      await delegation.send(
        {
          agentId: "child",
          sessionId: "child-session",
          requestId: "delegate",
          delivery: "followUp",
          text: "Work",
        },
        "parent-session",
        new AbortController().signal,
        { toolCallId: "tool", sendIndex: 0 },
      );
      const mail = sent[0];
      if (mail === undefined) throw new Error("No delegated mail");
      const reply: BirdDogMail = {
        key: `${mail.key}:reply:0`,
        from: { kind: "agent", agentId: "child", sessionId: "child-session" },
        to: { kind: "agent", agentId: "parent", sessionId: "parent-session" },
        replyTo: [],
        content: "Waiting on you",
        createdAt: Date.now(),
        reply: {
          commandId: "child-work",
          outcome: "completed",
          waitingOnYou: [
            { itemId: "ask", kind: "question", summary: "Which branch?" },
          ],
        },
      };
      await delegation.receive(reply);
      if (closing) {
        await vi.advanceTimersByTimeAsync(5_000);
        if (finishSettlement === undefined)
          throw new Error("No settlement read");
        await delegation.close();
        finishSettlement();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(reminders).toEqual([]);
        return;
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reminders).toEqual([
        {
          item: { agentId: "child", sessionId: "child-session", itemId: "ask" },
          receiverSessionId: "parent-session",
          number: 1,
        },
        {
          item: { agentId: "child", sessionId: "child-session", itemId: "ask" },
          receiverSessionId: "parent-session",
          number: 2,
        },
      ]);
      await delegation.receive(reply);
      await vi.advanceTimersByTimeAsync(5_000);
      await delegation.close();
      expect(reminders).toHaveLength(2);
    } finally {
      await delegation.close();
      fixture.close();
      vi.useRealTimers();
    }
  },
);

it.each(["old", "member", "outside", "unknown"] as const)(
  "keeps Local mail provenance at its admission boundary: %s",
  async (cause) => {
    const receiverStore = createNativeSqliteOwnerFixture();
    const senderStore = createNativeSqliteOwnerFixture();
    let received: Json | undefined;
    let receivedMail: BirdDogMail | undefined;
    const outsideOrigin = {
      kind: "outside",
      sources: [
        {
          sessionId: "visitor-session",
          bindingId: "visitor-binding",
          provider: "web",
        },
      ],
    };
    const receiver = createPrivateLocalDelegation({
      agentId: "recipient",
      storage: receiverStore.owner,
      directory: {
        list: () =>
          Promise.resolve([
            { agentId: "sender", name: "Fixture sender" },
            { agentId: "recipient", name: "Fixture recipient" },
          ]),
        open: () => Promise.reject(new Error("No borrow expected")),
      },
      routing: {
        deliver: () => Promise.reject(new Error("No outgoing mail expected")),
        readSettlement: () => Promise.resolve(undefined),
      },
      accept: (mail, meta) => {
        receivedMail = mail;
        received = meta;
        return Promise.resolve({
          status: "accepted",
          commandId: "recipient-work",
        });
      },
    });
    try {
      if (cause === "old") {
        await receiver.receive({
          key: "old-mail",
          from: {
            kind: "agent",
            agentId: "sender",
            sessionId: "sender-session",
          },
          to: {
            kind: "agent",
            agentId: "recipient",
            sessionId: "recipient-session",
          },
          replyTo: [
            { kind: "agent", agentId: "sender", sessionId: "sender-session" },
          ],
          content: "Controlled older mail",
          createdAt: 1,
        });
      } else {
        const producer = createFleetCorrespondence({
          storage: senderStore.owner,
          open: () => Promise.reject(new Error("Already addressed")),
          deliver: (mail) => receiver.receive(mail),
        });
        let authority: AgentGrant = {
          agents: ["sender", "recipient"],
          actions: ["delegate"],
          expiresAt: Date.now() + 60_000,
          provenance: {
            actor: "sender",
            session: { agentId: "sender", sessionId: "sender-session" },
          },
        };
        if (cause !== "member")
          authority = {
            ...authority,
            meta: {
              workOrigin:
                cause === "outside" ? outsideOrigin : { kind: "unknown" },
            },
          };
        await producer.start(authority, {
          requestId: "current-mail",
          agentId: "recipient",
          sessionId: "recipient-session",
          text: "Controlled current mail",
        });
      }
      expect(messageWorkOrigin(received)).toEqual(
        cause === "member"
          ? undefined
          : cause === "outside"
            ? outsideOrigin
            : { kind: "unknown" },
      );
      // The runtime reads the steer flag from the admitted envelope too.
      expect(receivedMail?.meta).toEqual(received);
    } finally {
      await receiver.close();
      receiverStore.close();
      senderStore.close();
    }
  },
);

it("takes a member’s own channel letter as work they wrote themselves", async () => {
  const fixture = createNativeSqliteOwnerFixture();
  const authored: unknown[] = [];
  const delegation = createPrivateLocalDelegation({
    agentId: "parent",
    storage: fixture.owner,
    directory: {
      list: () =>
        Promise.resolve([
          { agentId: "parent", name: "Parent" },
          { agentId: "child", name: "Child" },
        ]),
      open: () => Promise.reject(new Error("Must not open")),
    },
    routing: {
      deliver: () => Promise.reject(new Error("Must not deliver")),
      readSettlement: () => Promise.resolve(undefined),
    },
    accept: (mail, meta) => {
      authored.push(meta);
      void mail;
      return Promise.resolve({
        status: "accepted" as const,
        commandId: "c1",
        sessionId: "main",
      });
    },
  });
  try {
    // Exactly the mail a Hub channel writes: the member’s own work, with no
    // Agent standing in as its sender.
    const receipt = await delegation.receive({
      key: "hub-channel:work:0",
      from: {
        kind: "channel-member" as const,
        teamId: "team",
        bindingId: "binding",
        memberId: "levi",
        memberName: "Levi",
      },
      to: { kind: "agent", agentId: "parent", sessionId: "main" },
      replyTo: [],
      content: "Levi from Discord",
      createdAt: 1,
      meta: { workOrigin: null, workMembers: ["levi"] },
    });
    expect(receipt).toMatchObject({ sessionId: "main" });
    // The author is the person, never an Agent standing in for them.
    expect(authored.at(0)).toMatchObject({
      author: { kind: "member", id: "levi" },
    });
  } finally {
    await delegation.close();
    fixture.close();
  }
});

/** One receiver over its own store. */
function channelReceiver(
  store: ReturnType<typeof createNativeSqliteOwnerFixture>,
  accept: (
    mail: BirdDogMail,
    meta: Json | undefined,
  ) => Promise<Readonly<{ status: "accepted"; commandId: string }>>,
) {
  return createPrivateLocalDelegation({
    agentId: "recipient",
    storage: store.owner,
    directory: {
      list: () =>
        Promise.resolve([{ agentId: "recipient", name: "Fixture recipient" }]),
      open: () => Promise.reject(new Error("No borrow expected")),
    },
    routing: {
      deliver: () => Promise.reject(new Error("No outgoing mail expected")),
      readSettlement: () => Promise.resolve(undefined),
    },
    accept,
  });
}

/** One member own letter from their own channel, as the Hub states it. */
function channelLetter(
  key: string,
  content: string,
  sessionId?: string,
): BirdDogMail {
  return {
    key,
    from: {
      kind: "channel-member",
      teamId: "team",
      bindingId: "binding",
      memberId: "levi",
      memberName: "Levi",
    },
    to: {
      kind: "agent",
      agentId: "recipient",
      ...(sessionId && { sessionId }),
    },
    replyTo: [],
    content,
    createdAt: 1,
    meta: { workOrigin: null, workMembers: ["levi"] },
  };
}

it("steers a member next letter into the writing turn their own letter opened", async () => {
  const store = createNativeSqliteOwnerFixture();
  const taken: (string | undefined)[] = [];
  const receiver = channelReceiver(store, (mail) => {
    taken.push(mail.to.sessionId);
    return Promise.resolve({ status: "accepted", commandId: mail.key });
  });
  try {
    await receiver.receive(channelLetter("channel:work:1", "First"));
    await receiver.receive(channelLetter("channel:work:2", "Second", "main"));
    // The second goes into the Session it names, not into a second turn.
    expect(taken).toEqual([undefined, "main"]);
  } finally {
    await receiver.close();
    store.close();
  }
});

it("answers a member letter once when the channel reconnects and sends it again", async () => {
  const store = createNativeSqliteOwnerFixture();
  let turns = 0;
  const receiver = channelReceiver(store, () => {
    turns += 1;
    return Promise.resolve({ status: "accepted", commandId: "work" });
  });
  try {
    const letter = channelLetter("channel:work:1", "Only once");
    const first = await receiver.receive(letter);
    const second = await receiver.receive(letter);
    expect(second).toEqual(first);
    expect(turns).toBe(1);
  } finally {
    await receiver.close();
    store.close();
  }
});

it("keeps a member receipt over a restart between taking the letter and answering", async () => {
  const store = createNativeSqliteOwnerFixture();
  const accept = () =>
    Promise.resolve({ status: "accepted" as const, commandId: "work" });
  const before = channelReceiver(store, accept);
  const first = await before.receive(
    channelLetter("channel:work:1", "Survive"),
  );
  await before.close();
  // The machine stopped here; the same store comes back with the same answer.
  const after = channelReceiver(store, () => {
    throw new Error("Must not start a second turn after a restart");
  });
  try {
    const again = await after.receive(
      channelLetter("channel:work:1", "Survive"),
    );
    expect(again).toEqual(first);
  } finally {
    await after.close();
    store.close();
  }
});

it("refuses a channel letter that repeats a key with other words", async () => {
  const store = createNativeSqliteOwnerFixture();
  const receiver = channelReceiver(store, () =>
    Promise.resolve({ status: "accepted", commandId: "work" }),
  );
  try {
    await receiver.receive(channelLetter("channel:work:1", "The true words"));
    await expect(
      receiver.receive(channelLetter("channel:work:1", "Other words")),
    ).rejects.toBeInstanceOf(OperationRefused);
  } finally {
    await receiver.close();
    store.close();
  }
});
