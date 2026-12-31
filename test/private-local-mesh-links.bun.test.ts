import { expect, setSystemTime, test } from "bun:test";
import { OperationRefused } from "@fungi.computer/mycelium";
import { AgentArchiveRefused } from "@fungi.computer/shiitake/agent-control";
import assert from "node:assert/strict";
import { serve, type ServerWebSocket } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  createMachineLinkPostChannel,
  machineLinkAudience,
  MachineLinkPostUnavailable,
  machineWorkRefusalReceipt,
} from "@fungi.computer/seam/machine-link-protocol";
import {
  importSeamVerifiers,
  seamHeader,
  SeamReplayGuard,
  verifySeamRequest,
} from "@fungi.computer/seam";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import {
  createLocalMachineEnrollmentAccount,
  privateFungiAccountOAuthProvider,
  registerFungiAccountOwner,
  signOutOwnedFungiAccount,
} from "../src/private-fungi-account.js";
import {
  createLocalMeshLinks,
  type EnrolledLocalMachine,
} from "../src/private-local-mesh-links.js";
import { readMachineSignInNotice } from "../src/private-local-mesh-sign-in.js";

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error("Native mesh condition timed out");
    await delay(10);
  }
}

function controlledWaits() {
  const waits: { ms: number; advance: () => void }[] = [];
  return {
    waits,
    wait: (ms: number, signal: AbortSignal) => {
      const gate = Promise.withResolvers<undefined>();
      const finish = () => {
        signal.removeEventListener("abort", finish);
        gate.resolve(undefined);
      };
      signal.addEventListener("abort", finish, { once: true });
      waits.push({ ms, advance: finish });
      // A link closed while its socket was open asks to wait afterwards.
      if (signal.aborted) finish();
      return gate.promise;
    },
  };
}

test("redial backs off with bounded jitter under a controlled clock", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-mesh-backoff-"));
  const path = join(root, "credentials.json");
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const deviceId = "backoff-device";
  const scopeId = "backoff-team";
  const publicKey = encode(
    await crypto.subtle.exportKey("raw", keys.publicKey),
  );
  const verifiers = await importSeamVerifiers({ [deviceId]: publicKey });
  const record = {
    state: "enrolled" as const,
    requestId: "backoff",
    target: { kind: "oyster" as const },
    scopeId,
    deviceId,
    publicKey,
    privateKey: encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    invocationRoot: root,
    machineLabel: "Backoff",
    agents: [],
    bindings: [],
  };
  const authority = { kind: "oyster" as const, origin: "" };
  const replay = new SeamReplayGuard();
  let dials = 0;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      await verifySeamRequest(
        verifiers,
        machineLinkAudience(scopeId, deviceId),
        request.method,
        request.url,
        request.headers.get(seamHeader),
        null,
        replay,
      );
      if (request.headers.get("Upgrade") === "websocket") dials += 1;
      // A bare 426 is the ordinary non-WebSocket probe result, not a
      // protocol mismatch. It must not stop the retry loop.
      return new Response(null, { status: 426 });
    },
  });
  authority.origin = server.url.origin;
  const waits: { ms: number; advance: () => void }[] = [];
  let now = 0;
  const random = [0, 1, 0, 1, 0, 1, 0, 1, 0, 1];
  const links = createLocalMeshLinks(
    { credentialPath: path, receive: () => Promise.resolve("refused") },
    {
      random: () => random.shift() ?? 0,
      wait: (ms, signal) => {
        const gate = Promise.withResolvers<undefined>();
        const abort = () => {
          gate.resolve(undefined);
        };
        signal.addEventListener("abort", abort, { once: true });
        waits.push({
          ms,
          advance: () => {
            now += ms;
            signal.removeEventListener("abort", abort);
            gate.resolve(undefined);
          },
        });
        return gate.promise;
      },
    },
  );
  try {
    await createLocalMachineEnrollmentAccount(path).update(authority, () => [
      record,
    ]);
    await links.refresh();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await until(() => waits.length > attempt);
      expect(dials).toBe(attempt + 1);
      expect(waits[attempt]?.ms).toBe(
        Math.floor(
          Math.min(15_000, 500 * 2 ** attempt) * (attempt % 2 === 0 ? 0.5 : 1),
        ),
      );
      if (attempt < 9) waits[attempt]?.advance();
    }
    expect(now).toBeGreaterThan(0);
    expect(waits[9]?.ms).toBe(15_000);
  } finally {
    await links.close();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("a receiver-verified version mismatch says upgrade fungi and keeps redialing", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-mesh-version-"));
  const path = join(root, "credentials.json");
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const deviceId = "version-device";
  const scopeId = "version-team";
  const publicKey = encode(
    await crypto.subtle.exportKey("raw", keys.publicKey),
  );
  const verifiers = await importSeamVerifiers({ [deviceId]: publicKey });
  const record = {
    state: "enrolled" as const,
    requestId: "version",
    target: { kind: "oyster" as const },
    scopeId,
    deviceId,
    publicKey,
    privateKey: encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    invocationRoot: root,
    machineLabel: "Version",
    agents: [],
    bindings: [],
  };
  const authority = { kind: "oyster" as const, origin: "" };
  const replay = new SeamReplayGuard();
  let dials = 0;
  let probes = 0;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      await verifySeamRequest(
        verifiers,
        machineLinkAudience(scopeId, deviceId),
        request.method,
        request.url,
        request.headers.get(seamHeader),
        null,
        replay,
      );
      expect(new URL(request.url).searchParams.get("version")).toBe("1");
      if (request.headers.get("Upgrade") === "websocket") dials += 1;
      else probes += 1;
      return new Response("upgrade fungi", {
        status: 426,
        headers: { "x-fungi-machine-link-action": "upgrade fungi" },
      });
    },
  });
  authority.origin = server.url.origin;
  const messages: string[] = [];
  const originalError = console.error;
  console.error = (message: string) => {
    if (message === "upgrade fungi") messages.push(message);
  };
  const { waits, wait } = controlledWaits();
  const links = createLocalMeshLinks(
    { credentialPath: path, receive: () => Promise.resolve("refused") },
    { random: () => 0, wait },
  );
  try {
    await createLocalMachineEnrollmentAccount(path).update(authority, () => [
      record,
    ]);
    await links.refresh();
    await until(() => messages.includes("upgrade fungi"));
    await until(() => waits.length === 1);
    expect(dials).toBe(1);
    expect(probes).toBe(1);
    expect(waits.map(({ ms }) => ms)).toEqual([7_500]);
    expect(await links.isCurrent({ ...record, authority })).toBe(true);
    await links.refresh();
    expect(dials).toBe(1);
    waits[0]?.advance();
    await until(() => dials === 2 && probes === 2 && waits.length === 2);
    expect(waits[1]?.ms).toBe(7_500);
    expect(messages).toEqual(["upgrade fungi"]);
  } finally {
    console.error = originalError;
    await links.close();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("an unkeyed HTTP 426 cannot permanently stop the saved machine link", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-mesh-forged-426-"));
  const path = join(root, "credentials.json");
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const record = {
    state: "enrolled" as const,
    requestId: "forged-426",
    target: { kind: "oyster" as const },
    scopeId: "team",
    deviceId: "device",
    publicKey: encode(await crypto.subtle.exportKey("raw", keys.publicKey)),
    privateKey: encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    invocationRoot: root,
    machineLabel: "Local",
    agents: [],
    bindings: [],
  };
  let dials = 0;
  let probes = 0;
  // This receiver has NO verifier and does not examine the signed request.
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      if (request.headers.get("Upgrade") === "websocket") dials += 1;
      else probes += 1;
      return new Response("upgrade fungi", {
        status: 426,
        headers: { "x-fungi-machine-link-action": "upgrade fungi" },
      });
    },
  });
  const authority = { kind: "oyster" as const, origin: server.url.origin };
  const messages: string[] = [];
  const originalError = console.error;
  console.error = (message: string) => {
    if (message === "upgrade fungi") messages.push(message);
  };
  const { waits, wait } = controlledWaits();
  const links = createLocalMeshLinks(
    { credentialPath: path, receive: () => Promise.resolve("refused") },
    { random: () => 0, wait },
  );
  try {
    await createLocalMachineEnrollmentAccount(path).update(authority, () => [
      record,
    ]);
    await links.refresh();
    for (let attempt = 0; attempt < 7; attempt += 1) {
      await until(() => waits.length > attempt);
      expect(dials).toBe(attempt + 1);
      expect(probes).toBe(attempt + 1);
      expect(await links.isCurrent({ ...record, authority })).toBe(true);
      if (attempt === 0) {
        // Carrier may try to send while the forged refusal has this link
        // offline; a typed unavailable result must not cancel its redial.
        await assert.rejects(
          links.deliver(
            { ...record, authority },
            { key: "offline", kind: "fixture", address: {}, event: {} },
          ),
          { reason: "closed" },
        );
        expect(await links.isCurrent({ ...record, authority })).toBe(true);
      }
      if (attempt < 6) waits[attempt]?.advance();
    }
    expect(messages).toEqual(["upgrade fungi"]);
    expect(waits[0]?.ms).toBe(7_500);
    expect(waits[6]?.ms).toBe(7_500);
  } finally {
    console.error = originalError;
    await links.close();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed opened socket restarts backoff at its initial delay", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-mesh-open-reset-"));
  const path = join(root, "credentials.json");
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const record = {
    state: "enrolled" as const,
    requestId: "open-reset",
    target: { kind: "oyster" as const },
    scopeId: "team",
    deviceId: "device",
    publicKey: encode(await crypto.subtle.exportKey("raw", keys.publicKey)),
    privateKey: encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    invocationRoot: root,
    machineLabel: "Local",
    agents: [],
    bindings: [],
  };
  let dials = 0;
  let opened = 0;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) => {
      if (request.headers.get("Upgrade") !== "websocket")
        return new Response(null, { status: 426 });
      dials += 1;
      if (dials < 3) return new Response(null, { status: 503 });
      if (server.upgrade(request, { data: undefined })) return;
      return new Response(null, { status: 426 });
    },
    websocket: {
      open: (socket) => {
        opened += 1;
        socket.send("not-a-machine-link-frame");
      },
      message: () => undefined,
    },
  });
  const authority = { kind: "oyster" as const, origin: server.url.origin };
  const { waits, wait } = controlledWaits();
  const links = createLocalMeshLinks(
    { credentialPath: path, receive: () => Promise.resolve("refused") },
    { random: () => 0, wait },
  );
  try {
    await createLocalMachineEnrollmentAccount(path).update(authority, () => [
      record,
    ]);
    await links.refresh();
    await until(() => waits.length === 1);
    expect(waits[0]?.ms).toBe(250);
    waits[0]?.advance();
    await until(() => waits.length === 2);
    expect(waits[1]?.ms).toBe(500);
    waits[1]?.advance();
    await until(() => waits.length === 3);
    expect(dials).toBe(3);
    expect(opened).toBe(1);
    expect(waits[2]?.ms).toBe(250);
  } finally {
    await links.close();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["oauth", "oyster"] as const)(
  "%s service link keeps a receiver outage separate from refusal and redials after disconnect",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "local-mesh-link-"));
    const path = join(root, "credentials.json");
    const keys = await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ]);
    if (!("privateKey" in keys))
      throw new Error("Expected an Ed25519 key pair");
    const encode = (bytes: ArrayBuffer) =>
      btoa(String.fromCharCode(...new Uint8Array(bytes)));
    const publicKey = encode(
      await crypto.subtle.exportKey("raw", keys.publicKey),
    );
    const privateKey = encode(
      await crypto.subtle.exportKey("pkcs8", keys.privateKey),
    );
    const deviceId = "machine-fixture";
    const teamId = "team-fixture";
    const verifiers = await importSeamVerifiers({ [deviceId]: publicKey });
    const replay = new SeamReplayGuard();
    const signatures: string[] = [];
    const channels = new Map<
      ServerWebSocket,
      ReturnType<typeof createMachineLinkPostChannel>
    >();
    const failures: unknown[] = [];
    const server = serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request, server) => {
        expect(request.headers.get("Authorization")).toBeNull();
        expect(new URL(request.url).pathname).toBe(
          "/api/teams/team-fixture/local/mesh/machine-fixture/connect",
        );
        await verifySeamRequest(
          verifiers,
          machineLinkAudience(teamId, deviceId),
          request.method,
          request.url,
          request.headers.get(seamHeader),
          null,
          replay,
        );
        const signature = request.headers.get(seamHeader);
        if (signature === null)
          throw new Error("Expected a signed native dial");
        signatures.push(signature);
        if (server.upgrade(request, { data: undefined })) return;
        return new Response(null, { status: 426 });
      },
      websocket: {
        open: (socket) => {
          channels.set(
            socket,
            createMachineLinkPostChannel({
              limits: {
                maxInFlight: 32,
                maxFrameBytes: 512 * 1024,
                acknowledgmentMs: 1000,
              },
              send: (frame) => {
                socket.send(frame);
              },
              receive: () => Promise.resolve("refused"),
            }),
          );
        },
        message: (socket, message) => {
          const channel = channels.get(socket);
          const text = z.string().safeParse(message);
          if (!text.success || channel === undefined)
            throw new Error("Expected an authenticated text connection");
          void channel.receive(text.data).then(
            () => undefined,
            (cause: unknown) => {
              failures.push(cause);
              socket.close(1011, "fixture frame failure");
            },
          );
        },
        close: (socket) => {
          channels.get(socket)?.close();
          channels.delete(socket);
        },
      },
    });
    const issuer = server.url.origin;
    let received = 0;
    const links = createLocalMeshLinks({
      credentialPath: path,
      receive: (_record, envelope) => {
        if (envelope.key === "archived")
          return Promise.reject(
            new AgentArchiveRefused("archived", "Agent is archived"),
          );
        if (envelope.key === "unmatched")
          return Promise.reject(new OperationRefused("No pending answer"));
        if (envelope.key === "unavailable")
          return Promise.reject(new Error("Receiver temporarily unavailable"));
        received += 1;
        return Promise.resolve("refused");
      },
    });
    const releaseAccountOwner = registerFungiAccountOwner(path, () =>
      links.refresh(),
    );
    try {
      if (kind === "oauth")
        await createPrivateCredentialStore(path).modify("fungi", () =>
          Promise.resolve({
            type: "oauth",
            issuer,
            access: "fixture-access",
            refresh: "fixture-refresh",
            expires: Date.now() + 60_000,
          }),
        );
      const account = createLocalMachineEnrollmentAccount(path);
      await account.update({ kind, origin: issuer }, () => [
        {
          state: "enrolled",
          requestId: "join-fixture",
          invocationRoot: root,
          machineLabel: "Fixture",
          target: kind === "oauth" ? { kind, teamId } : { kind },
          scopeId: teamId,
          deviceId,
          publicKey,
          privateKey,
          agents: [
            {
              localAgentId: "local-sender",
              databasePath: join(root, "sender.sqlite"),
              name: "Sender",
              mode: "workspace",
            },
          ],
          bindings: [{ selection: 0, agentId: "hub-sender" }],
        },
      ]);
      const record = (await account.read())[0]?.enrollments[0];
      if (record?.state !== "enrolled")
        throw new Error("Missing native device pin");
      let pin = { ...record, authority: { kind, origin: issuer } };
      await Promise.all([links.refresh(), links.refresh()]);
      await until(() => channels.size === 1);
      const envelope = {
        key: "opaque-mail",
        kind: "fixture",
        address: {},
        event: {},
      };
      const confirmClientReady = async () => {
        const peer = [...channels.values()][0];
        if (peer === undefined) throw new Error("Expected an open server peer");
        // The server's open callback precedes the client's open callback.
        // A completed round trip proves the client has published its channel,
        // rather than assuming the other side's socket is already usable.
        expect(
          await peer.deliver({
            ...envelope,
            key: `readiness-${String(signatures.length)}`,
          }),
        ).toBe("refused");
      };
      await confirmClientReady();
      const peer = [...channels.values()][0];
      if (peer === undefined) throw new Error("Expected an open server peer");
      for (const key of ["archived", "unmatched"])
        expect(await peer.deliver({ ...envelope, key })).toEqual({
          status: "refused",
          receipt: machineWorkRefusalReceipt("removed"),
        });
      // An outage is not a permanent refusal and must not kill this link.
      // No receipt leaves custody at the sender; ordinary traffic continues.
      await assert.rejects(peer.deliver({ ...envelope, key: "unavailable" }), {
        reason: "timed_out",
      });
      expect(await links.deliver(pin, envelope)).toBe("refused");
      expect(signatures).toHaveLength(1);
      // Identical device, scope and private key do not authorize another
      // issuer. A pin cannot borrow this already-authenticated connection.
      const foreign = {
        ...pin,
        authority: { kind, origin: "https://another-oyster.example" },
      };
      expect(await links.isCurrent(foreign)).toBe(false);
      await assert.rejects(links.deliver(foreign, envelope), {
        name: "OperationRefused",
      });
      const previousEnrollment = { ...pin, requestId: "previous-enrollment" };
      expect(await links.isCurrent(previousEnrollment)).toBe(false);
      await assert.rejects(links.deliver(previousEnrollment, envelope), {
        reason: "closed",
      });
      expect(await links.isCurrent(pin)).toBe(true);
      expect(signatures).toHaveLength(1);
      const letter = {
        key: "unchanged-sender-letter",
        kind: "agentMail",
        address: { scopeId: teamId, agentId: "hub-recipient" },
        event: {
          key: "unchanged-sender-letter",
          from: { kind: "agent", agentId: "hub-sender", sessionId: "main" },
          to: { kind: "agent", agentId: "hub-recipient", sessionId: "target" },
          replyTo: [],
          content: "Synthetic answer",
          createdAt: 1,
        },
      };
      const updates: readonly ((
        pin: EnrolledLocalMachine,
      ) => EnrolledLocalMachine)[] = [
        (pin) => ({
          ...pin,
          agents: pin.agents.map((agent) => ({ ...agent, mode: "read-only" })),
        }),
        (pin) => ({ ...pin, memberId: "rebound-member" }),
        (pin) => ({
          ...pin,
          agents: [
            ...pin.agents,
            {
              localAgentId: "local-added",
              databasePath: join(root, "added.sqlite"),
              name: "Added",
              mode: "workspace",
            },
          ],
          bindings: [...pin.bindings, { selection: 1, agentId: "hub-added" }],
        }),
      ];
      for (const update of updates) {
        const changed = update(pin);
        const { authority, ...saved } = changed;
        const before = signatures.length;
        await account.update(authority, () => [saved]);
        await assert.rejects(
          links.deliver(pin, letter, "hub-sender"),
          (cause: unknown) =>
            cause instanceof MachineLinkPostUnavailable &&
            cause.reason === "closed",
        );
        await links.refresh();
        await until(
          () => signatures.length === before + 1 && channels.size === 1,
        );
        await confirmClientReady();
        // Retry the original envelope, not a recreated letter, using the
        // refreshed pin that the existing mail route will observe.
        expect(await links.deliver(changed, letter, "hub-sender")).toBe(
          "refused",
        );
        pin = changed;
      }
      for (const socket of channels.keys())
        socket.close(1012, "receiver restart");
      await until(() => signatures.length === 5 && channels.size === 1);
      expect(signatures[0]).not.toBe(signatures[1]);
      await confirmClientReady();
      expect(await links.deliver(pin, envelope)).toBe("refused");
      expect(received).toBe(5);
      // Removing the shared credential is the completed logout boundary. The
      // already-open connection must not retain its former authority.
      if (kind === "oauth") {
        await createPrivateCredentialStore(path).remove("fungi", () =>
          Promise.resolve(),
        );
      } else {
        expect(
          (await signOutOwnedFungiAccount(issuer, { credentialPath: path }))
            .kind,
        ).toBe("removed");
      }
      if (kind === "oauth") {
        const peer = [...channels.values()][0];
        if (peer === undefined)
          throw new Error("Expected the existing mesh link");
        expect(
          await peer.deliver({ ...envelope, key: "new-inbound-after-logout" }),
        ).toBe("refused");
      } else {
        await until(() => channels.size === 0);
      }
      expect(received).toBe(5);
      for (const socket of channels.keys())
        socket.close(1012, "restart after logout");
      await until(() => channels.size === 0);
      await delay(1100);
      expect(signatures).toHaveLength(5);
      await assert.rejects(
        links.deliver(pin, {
          ...envelope,
          key: "new-outbound-after-logout",
        }),
        { name: "OperationRefused" },
      );
      await links.close();
      await until(() => channels.size === 0);
      expect(failures).toEqual([]);
    } finally {
      releaseAccountOwner();
      await links.close();
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a server-refused signed device dial never opens a delivery channel", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-refused-device-"));
  const path = join(root, "credentials.json");
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const publicKey = encode(
    await crypto.subtle.exportKey("raw", keys.publicKey),
  );
  const privateKey = encode(
    await crypto.subtle.exportKey("pkcs8", keys.privateKey),
  );
  const deviceId = "revoked-device";
  const scopeId = "agents";
  const verifiers = await importSeamVerifiers({ [deviceId]: publicKey });
  const replay = new SeamReplayGuard();
  let refused = 0;
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      expect(request.headers.get("Authorization")).toBeNull();
      expect(new URL(request.url).pathname).toBe(
        "/api/teams/agents/local/mesh/revoked-device/connect",
      );
      await verifySeamRequest(
        verifiers,
        machineLinkAudience(scopeId, deviceId),
        request.method,
        request.url,
        request.headers.get(seamHeader),
        null,
        replay,
      );
      refused += 1;
      // Models the HTTP refusal the standalone owner produces for a revoked
      // device. B7 owns proof of the actual Oyster revocation decision.
      return new Response(null, { status: 403 });
    },
  });
  const authority = { kind: "oyster" as const, origin: server.url.origin };
  const record = {
    state: "enrolled" as const,
    requestId: "refused-pin",
    target: { kind: "oyster" as const },
    scopeId,
    deviceId,
    publicKey,
    privateKey,
    invocationRoot: root,
    machineLabel: "Local",
    agents: [],
    bindings: [],
  };
  const links = createLocalMeshLinks({
    credentialPath: path,
    receive: () => Promise.resolve("refused"),
  });
  try {
    await createLocalMachineEnrollmentAccount(path).update(authority, () => [
      record,
    ]);
    await links.refresh();
    await until(() => refused > 0);
    await assert.rejects(
      links.deliver(
        { ...record, authority },
        {
          key: "never-admitted",
          kind: "fixture",
          address: {},
          event: {},
        },
      ),
      { reason: "closed" },
    );
  } finally {
    await links.close();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("switching the signed-in issuer never dials one issuer with another issuer's enrollment", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-mesh-issuer-switch-"));
  const path = join(root, "credentials.json");
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const publicKey = encode(
    await crypto.subtle.exportKey("raw", keys.publicKey),
  );
  const privateKey = encode(
    await crypto.subtle.exportKey("pkcs8", keys.privateKey),
  );
  // Each receiving Hub records which Team/device identifiers reached it, then
  // refuses; the dial path alone is the disclosure under test.
  const receiving = () => {
    const dials: string[] = [];
    const server = serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        dials.push(new URL(request.url).pathname);
        return new Response(null, { status: 403 });
      },
    });
    return { dials, server, origin: server.url.origin };
  };
  const a = receiving();
  const b = receiving();
  const dialOf = (teamId: string, deviceId: string) =>
    `/api/teams/${teamId}/local/mesh/${deviceId}/connect`;
  const enrollment = (teamId: string, deviceId: string) => ({
    state: "enrolled" as const,
    requestId: `join-${teamId}`,
    invocationRoot: root,
    machineLabel: "Fixture",
    target: { kind: "oauth" as const, teamId },
    scopeId: teamId,
    deviceId,
    publicKey,
    privateKey,
    agents: [],
    bindings: [],
  });
  // The ordinary OAuth provider path that sign-in drives.
  const signIn = async (issuer: string) => {
    const provider = privateFungiAccountOAuthProvider({
      issuer,
      credentialPath: path,
    });
    await provider.saveClientInformation({ client_id: `client-${issuer}` });
    await provider.saveTokens({
      access_token: `access-${issuer}`,
      refresh_token: `refresh-${issuer}`,
      token_type: "Bearer",
      expires_in: 3600,
    });
  };
  // The issuer refused the saved grant: the client drops tokens and client.
  const loginRefused = async (issuer: string) => {
    const provider = privateFungiAccountOAuthProvider({
      issuer,
      credentialPath: path,
    });
    if (provider.invalidateCredentials === undefined)
      throw new Error("The Fungi provider must invalidate refused grants");
    await provider.invalidateCredentials("tokens");
    await provider.invalidateCredentials("client");
  };
  // One Local service lifetime: open every saved link, observe, stop.
  const serviceRun = async (observed: () => boolean) => {
    const links = createLocalMeshLinks({
      credentialPath: path,
      receive: () => Promise.resolve("refused"),
    });
    try {
      await links.refresh();
      await until(observed);
      // Let any other saved link dial before the assertions below.
      await delay(300);
    } finally {
      await links.close();
    }
  };
  const account = createLocalMachineEnrollmentAccount(path);
  try {
    await signIn(a.origin);
    await account.update({ kind: "oauth", origin: a.origin }, (current) => [
      ...current,
      enrollment("team-a", "device-a"),
    ]);
    await serviceRun(() => a.dials.includes(dialOf("team-a", "device-a")));

    await loginRefused(a.origin);
    await signIn(b.origin);
    await account.update({ kind: "oauth", origin: b.origin }, (current) => [
      ...current,
      enrollment("team-b", "device-b"),
    ]);
    const aDialsBeforeB = a.dials.length;
    await serviceRun(() => b.dials.includes(dialOf("team-b", "device-b")));
    expect(
      b.dials.filter((dial) => dial !== dialOf("team-b", "device-b")),
    ).toEqual([]);
    expect(a.dials).toHaveLength(aDialsBeforeB);

    // Returning to A reuses A's own enrollment, and only A's.
    await loginRefused(b.origin);
    await signIn(a.origin);
    const aDialsBeforeReturn = a.dials.length;
    await serviceRun(() => a.dials.length > aDialsBeforeReturn);
    expect(
      a.dials
        .slice(aDialsBeforeReturn)
        .filter((dial) => dial !== dialOf("team-a", "device-a")),
    ).toEqual([]);
    expect(a.dials.slice(aDialsBeforeReturn)).toContain(
      dialOf("team-a", "device-a"),
    );
  } finally {
    await a.server.stop(true);
    await b.server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

const day = 24 * 60 * 60_000;
const halfDay = 12 * 60 * 60_000;

/**
 * The Hub's sign-in rules an enrolled machine lives under: a refresh rotates a
 * 30-day token, the retention sweep deletes a login with no live token, and a
 * device dials only while the login it is bound to still exists.
 */
async function retainingHub(deviceId: string, teamId: string) {
  type Login = {
    refresh: string;
    access: string;
    refreshEnds: number;
    accessEnds: number;
  };
  const logins = new Map<string, Login>();
  let serial = 0;
  let bound = "";
  /** Logins the Hub attributes to someone other than the enrolling member. */
  const others = new Map<string, number>();
  let sockets = 0;
  const open = new Set<ServerWebSocket>();
  let held: { asked: () => void; answer: Promise<void> } | undefined;
  const issue = (id: string) => {
    serial += 1;
    const login = {
      refresh: `refresh-${id}-${String(serial)}`,
      access: `access-${id}-${String(serial)}`,
      refreshEnds: Date.now() + 30 * day,
      accessEnds: Date.now() + 15 * 60_000,
    };
    logins.set(id, login);
    return login;
  };
  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request, server) => {
      const { pathname, origin } = new URL(request.url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({
          resource: `${origin}/api/teams`,
          authorization_servers: [`${origin}/api/auth`],
        });
      if (pathname.startsWith("/.well-known/"))
        return Response.json({
          issuer: `${origin}/api/auth`,
          authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
          token_endpoint: `${origin}/api/auth/oauth2/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (pathname === "/api/auth/oauth2/token") {
        held?.asked();
        await held?.answer;
        const offered = new URLSearchParams(await request.text()).get(
          "refresh_token",
        );
        const found = [...logins].find(
          ([, login]) =>
            login.refresh === offered && login.refreshEnds > Date.now(),
        );
        if (found === undefined)
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        const next = issue(found[0]);
        return Response.json({
          access_token: next.access,
          refresh_token: next.refresh,
          token_type: "Bearer",
          expires_in: 900,
        });
      }
      if (pathname.endsWith("/local/mesh/join")) {
        const bearer = request.headers.get("Authorization");
        const found = [...logins].find(
          ([, login]) =>
            bearer === `Bearer ${login.access}` &&
            login.accessEnds > Date.now(),
        );
        if (found === undefined) return new Response(null, { status: 401 });
        const refused = others.get(found[0]);
        if (refused === 0) return await new Promise<Response>(() => undefined);
        if (refused === 409)
          return Response.json({ error: "request_conflict" }, { status: 409 });
        if (refused !== undefined)
          return new Response(null, { status: refused });
        bound = found[0];
        return Response.json({
          kind: "joined",
          deviceId,
          agents: [],
          memberId: "member",
          openToTeam: false,
        });
      }
      if (pathname === "/api/v1/teams")
        return Response.json({
          kind: "accepted",
          items: [
            {
              teamId,
              handle: "crew",
              name: "Crew",
              creatorUserId: "owner",
              creatorEmail: "owner@example.test",
              status: "active",
              createdAt: 0,
            },
          ],
          nextCursor: null,
        });
      if (!logins.has(bound))
        return new Response(null, {
          status: 403,
          headers: { "x-fungi-machine-link-action": "login_not_current" },
        });
      if (server.upgrade(request, { data: undefined })) return;
      return new Response(null, { status: 426 });
    },
    websocket: {
      open: (socket) => {
        sockets += 1;
        open.add(socket);
      },
      close: (socket) => {
        open.delete(socket);
      },
      message: () => undefined,
    },
  });
  const root = await mkdtemp(join(tmpdir(), "local-mesh-sign-in-"));
  const path = join(root, "credentials.json");
  const origin = server.url.origin;
  const signIn = async (id: string) => {
    const login = issue(id);
    await createPrivateCredentialStore(path).modify("fungi", () =>
      Promise.resolve({
        type: "oauth" as const,
        issuer: origin,
        clientId: "fungi-device",
        access: login.access,
        refresh: login.refresh,
        expires: login.accessEnds,
      }),
    );
  };
  await signIn("first");
  bound = "first";
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const enrollment = {
    state: "enrolled" as const,
    requestId: "stays",
    target: { kind: "oauth" as const, teamId },
    scopeId: teamId,
    deviceId,
    publicKey: encode(await crypto.subtle.exportKey("raw", keys.publicKey)),
    privateKey: encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    invocationRoot: root,
    machineLabel: "Stays",
    agents: [],
    bindings: [],
  };
  await createLocalMachineEnrollmentAccount(path).update(
    { kind: "oauth", origin },
    () => [enrollment],
  );
  return {
    path,
    pin: { ...enrollment, authority: { kind: "oauth" as const, origin } },
    signIn,
    bound: () => bound,
    /** Token requests from now on wait for `answer`. */
    holdTokens: () => {
      const asked = Promise.withResolvers<undefined>();
      const answer = Promise.withResolvers<undefined>();
      held = {
        asked: () => {
          asked.resolve(undefined);
        },
        answer: answer.promise,
      };
      return {
        asked: asked.promise,
        answer: () => {
          answer.resolve(undefined);
        },
      };
    },
    someoneElse: (id: string, status: number) => {
      others.set(id, status);
    },
    alive: (id: string) => logins.has(id),
    connected: () => open.size > 0,
    sockets: () => sockets,
    /** `collectExpiredAuth`: a login with no live token is deleted. */
    sweep: () => {
      for (const [id, login] of logins)
        if (login.refreshEnds < Date.now() && login.accessEnds < Date.now()) {
          logins.delete(id);
          if (id === bound) for (const socket of open) socket.close(1008);
        }
    },
    close: async () => {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a connected machine keeps its sign-in through 31 days of the retention sweep", async () => {
  const start = Date.parse("2026-12-25T12:00:00Z");
  setSystemTime(new Date(start));
  const hub = await retainingHub("device", "team");
  const { waits, wait } = controlledWaits();
  const links = createLocalMeshLinks(
    { credentialPath: hub.path, receive: () => Promise.resolve("refused") },
    { random: () => 0, wait },
  );
  const renewals = () => waits.filter(({ ms }) => ms === halfDay);
  try {
    await links.refresh();
    await until(() => hub.connected());
    for (let halves = 1; halves <= 62; halves += 1) {
      setSystemTime(new Date(start + halves * halfDay));
      const pending = renewals().at(-1);
      if (pending !== undefined) {
        const count = renewals().length;
        pending.advance();
        await until(() => renewals().length > count);
      }
      hub.sweep();
    }
    expect(hub.alive("first")).toBe(true);
    expect(hub.connected()).toBe(true);
    expect(hub.sockets()).toBe(1);
  } finally {
    setSystemTime();
    await links.close();
    await hub.close();
  }
});

test("an ended sign-in is named once, and the next fungi login takes the device back", async () => {
  const start = Date.parse("2026-12-25T12:00:00Z");
  setSystemTime(new Date(start));
  const hub = await retainingHub("device", "team");
  const messages: string[] = [];
  const originalError = console.error;
  console.error = (message: string) => {
    messages.push(message);
  };
  const { waits, wait } = controlledWaits();
  const links = createLocalMeshLinks(
    { credentialPath: hub.path, receive: () => Promise.resolve("refused") },
    { random: () => 0, wait },
  );
  /** Release the redial backoff, never the renewal timer. */
  const redialUntil = async (check: () => boolean) => {
    const deadline = performance.now() + 3000;
    while (!check()) {
      if (performance.now() >= deadline) throw new Error("Redial timed out");
      for (const gate of waits.splice(0)) if (gate.ms < halfDay) gate.advance();
      await delay(10);
    }
  };
  try {
    await links.refresh();
    await until(() => hub.connected());
    // Asleep past the refresh token's 30 days: no renewal ran.
    setSystemTime(new Date(start + 40 * day));
    hub.sweep();
    await redialUntil(() => messages.length > 0);
    const sentence =
      "This computer's sign-in ended on 2027-01-24. Run fungi login.";
    expect(messages).toEqual([sentence]);
    expect(await readMachineSignInNotice({ credentialPath: hub.path })).toBe(
      sentence,
    );
    expect(hub.connected()).toBe(false);

    await hub.signIn("second");
    await redialUntil(() => hub.connected());
    expect(hub.bound()).toBe("second");
    expect(messages).toEqual([sentence]);
    expect(
      await readMachineSignInNotice({ credentialPath: hub.path }),
    ).toBeUndefined();
  } finally {
    console.error = originalError;
    setSystemTime();
    await links.close();
    await hub.close();
  }
});

test.each([
  [
    409,
    "This computer is linked to another member of Crew. Ask them to run fungi login on it, or run fungi logout to remove their link.",
  ],
  [
    403,
    "This computer is linked to a Team this sign-in cannot use. Run fungi login as the member who linked it, or run fungi logout to remove the link.",
  ],
])(
  "someone else signing in (HTTP %i) is told whose link this is",
  async (status, sentence) => {
    const hub = await retainingHub("device", "team");
    try {
      // The member's own sign-in raises nothing.
      expect(
        await readMachineSignInNotice({ credentialPath: hub.path }),
      ).toBeUndefined();
      hub.someoneElse("theirs", status);
      await hub.signIn("theirs");
      expect(await readMachineSignInNotice({ credentialPath: hub.path })).toBe(
        sentence,
      );
      expect(hub.bound()).toBe("first");
    } finally {
      await hub.close();
    }
  },
);

test("an aborted sign-in check does not wait for a hung Hub", async () => {
  const hub = await retainingHub("device", "team");
  try {
    hub.someoneElse("first", 0);
    expect(
      await readMachineSignInNotice({
        credentialPath: hub.path,
        signal: AbortSignal.timeout(200),
      }),
    ).toBeUndefined();
  } finally {
    await hub.close();
  }
});

test("stopping does not wait for a sign-in renewal, which still saves its token", async () => {
  const hub = await retainingHub("device", "team");
  const tokens = hub.holdTokens();
  const credentials = createPrivateCredentialStore(hub.path);
  const links = createLocalMeshLinks(
    { credentialPath: hub.path, receive: () => Promise.resolve("refused") },
    { random: () => 0, wait: controlledWaits().wait },
  );
  try {
    // An hour on, the access token has lapsed and renewing rotates the login.
    setSystemTime(new Date(Date.now() + 60 * 60_000));
    await links.refresh();
    await tokens.asked;
    await links.close();
    tokens.answer();
    await links.signedIn();
    expect(await credentials.read("fungi")).toMatchObject({
      refresh: "refresh-first-2",
    });
  } finally {
    tokens.answer();
    setSystemTime();
    await links.close();
    await hub.close();
  }
});

test.each([
  "Agent mode changed",
  "Agent mode added",
  "member rebound",
  "Agent added",
  "other Agent removed",
  "binding selection reordered",
  "scope replaced",
  "device replaced",
  "key replaced",
  "sender Hub binding replaced",
  "sender Local binding replaced",
  "sender binding removed",
  "enrollment removed",
] as const)("enrollment update: %s", async (change) => {
  const root = await mkdtemp(join(tmpdir(), "local-mesh-metadata-"));
  const path = join(root, "credentials.json");
  const keys = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in keys)) throw new Error("Expected a device key pair");
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const authority = { kind: "oyster" as const, origin: "https://mesh.example" };
  const record: Omit<EnrolledLocalMachine, "authority"> = {
    state: "enrolled",
    requestId: "same-device",
    target: { kind: "oyster" },
    invocationRoot: root,
    machineLabel: "Synthetic",
    publicKey: encode(await crypto.subtle.exportKey("raw", keys.publicKey)),
    privateKey: encode(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    scopeId: "scope",
    deviceId: "device",
    memberId: "member-before",
    agents: [
      {
        localAgentId: "local-sender",
        databasePath: join(root, "sender.sqlite"),
        name: "Sender",
        mode: "workspace",
      },
      {
        localAgentId: "local-other",
        databasePath: join(root, "other.sqlite"),
        name: "Other",
        mode: "workspace",
      },
    ],
    bindings: [
      { selection: 0, agentId: "hub-sender" },
      { selection: 1, agentId: "hub-other" },
    ],
  };
  const account = createLocalMachineEnrollmentAccount(path);
  const links = createLocalMeshLinks({
    credentialPath: path,
    receive: () => Promise.resolve("refused"),
  });
  try {
    if (change === "Agent mode added")
      for (const agent of record.agents) delete agent.mode;
    await account.update(authority, () => [record]);
    const updated = structuredClone(record);
    let final = false;
    switch (change) {
      case "Agent mode changed":
      case "Agent mode added":
        for (const agent of updated.agents) agent.mode = "read-only";
        break;
      case "member rebound":
        updated.memberId = "member-after";
        break;
      case "Agent added":
        updated.agents.push({
          localAgentId: "local-added",
          databasePath: join(root, "added.sqlite"),
          name: "Added",
          mode: "workspace",
        });
        updated.bindings.push({ selection: 2, agentId: "hub-added" });
        break;
      case "other Agent removed":
        updated.agents = updated.agents.slice(0, 1);
        updated.bindings = updated.bindings.slice(0, 1);
        break;
      case "binding selection reordered":
        updated.agents.reverse();
        updated.bindings = updated.bindings.map((binding) => ({
          ...binding,
          selection: 1 - binding.selection,
        }));
        break;
      case "scope replaced":
        updated.scopeId = "another-scope";
        final = true;
        break;
      case "device replaced":
        updated.deviceId = "another-device";
        final = true;
        break;
      case "key replaced": {
        const replacement = await crypto.subtle.generateKey("Ed25519", true, [
          "sign",
          "verify",
        ]);
        if (!("privateKey" in replacement))
          throw new Error("Expected replacement keys");
        updated.publicKey = encode(
          await crypto.subtle.exportKey("raw", replacement.publicKey),
        );
        updated.privateKey = encode(
          await crypto.subtle.exportKey("pkcs8", replacement.privateKey),
        );
        final = true;
        break;
      }
      case "sender Hub binding replaced":
        updated.bindings = [
          { selection: 0, agentId: "hub-replacement" },
          { selection: 1, agentId: "hub-other" },
        ];
        final = true;
        break;
      case "sender Local binding replaced":
        updated.agents = updated.agents.map((agent) => ({
          ...agent,
          localAgentId: "replacement-" + agent.localAgentId,
        }));
        final = true;
        break;
      case "sender binding removed":
        updated.bindings = updated.bindings.slice(1);
        final = true;
        break;
      case "enrollment removed":
        final = true;
        break;
    }
    await account.update(authority, () =>
      change === "enrollment removed" ? [] : [updated],
    );
    await assert.rejects(
      links.deliver(
        { ...record, authority },
        {
          key: "unchanged-letter",
          kind: "agentMail",
          address: { scopeId: record.scopeId, agentId: "hub-recipient" },
          event: {
            key: "unchanged-letter",
            from: { kind: "agent", agentId: "hub-sender", sessionId: "main" },
            to: {
              kind: "agent",
              agentId: "hub-recipient",
              sessionId: "target",
            },
            replyTo: [],
            content: "Synthetic answer",
            createdAt: 1,
          },
        },
        "hub-sender",
      ),
      (cause: unknown) =>
        final
          ? cause instanceof OperationRefused
          : cause instanceof MachineLinkPostUnavailable &&
            cause.reason === "closed",
    );
  } finally {
    await links.close();
    await rm(root, { recursive: true, force: true });
  }
});
