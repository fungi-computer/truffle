import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { FetchLike } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { privateFungiAccountOAuthProvider } from "../src/private-fungi-account.js";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import {
  mintPrivateComputerSshCertificate,
  pipePrivateComputerSsh,
  type SshSocket,
} from "../src/private-computer-ssh.js";

const endpoint = "https://hub.test/api/teams/team-1/mcp";
const certificateUrl =
  "https://hub.test/api/teams/team-1/computers/computer%201/ssh/certificate";
const sshUrl = "https://hub.test/api/teams/team-1/computers/computer%201/ssh";
// Random per run: a literal key-shaped string would trip the secret scan.
const blob = () => randomBytes(24).toString("base64");
const publicKey = `ssh-ed25519 ${blob()} fungi`;
const answer = {
  certificate: `ssh-ed25519-cert-v01@openssh.com ${blob()} user:u team:t`,
  hostKey: `ssh-ed25519 ${blob()}`,
  hostKeyAlias: "computer1.computer.fungi",
};

async function signedIn() {
  const root = await mkdtemp(join(tmpdir(), "computer-ssh-"));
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
  return {
    credentialPath,
    provider,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

it("requests the first-party Computer scope in Local login metadata", async () => {
  const { provider, cleanup } = await signedIn();
  try {
    expect(provider.clientMetadata.scope?.split(" ")).toContain(
      "computer:execute",
    );
  } finally {
    await cleanup();
  }
});

it("mints a certificate for the public key alone, with the saved login as bearer", async () => {
  const { credentialPath, cleanup } = await signedIn();
  try {
    const requests: {
      url: string;
      method: string;
      auth: string | null;
      body: unknown;
    }[] = [];
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input.toString(), init);
      requests.push({
        url: request.url,
        method: request.method,
        auth: request.headers.get("Authorization"),
        body: await request.json(),
      });
      return Response.json(answer);
    };
    expect(
      await mintPrivateComputerSshCertificate(
        endpoint,
        "computer 1",
        publicKey,
        { credentialPath, fetch },
      ),
    ).toEqual(answer);
    expect(requests).toEqual([
      {
        url: certificateUrl,
        method: "POST",
        auth: "Bearer fixture-team-access",
        body: { publicKey },
      },
    ]);
  } finally {
    await cleanup();
  }
});

it("names the cause of each Hub refusal, and refuses an answer that is not plain lines", async () => {
  const { credentialPath, cleanup } = await signedIn();
  try {
    const refuse =
      (status: number): FetchLike =>
      () =>
        Promise.resolve(new Response(null, { status }));
    const mint = (fetch: FetchLike) =>
      mintPrivateComputerSshCertificate(endpoint, "computer 1", publicKey, {
        credentialPath,
        fetch,
      });
    await expect(
      mint(() =>
        Promise.resolve(
          new Response(null, {
            status: 403,
            headers: {
              "WWW-Authenticate":
                'Bearer error="insufficient_scope", scope="computer:execute"',
            },
          }),
        ),
      ),
    ).rejects.toThrow(
      `This sign-in predates Computer access. Run fungi login --fungi-mcp ${endpoint} and retry.`,
    );
    await expect(
      mint(() =>
        Promise.resolve(
          Response.json(
            { error: "Local authorization requires computer:execute" },
            { status: 403 },
          ),
        ),
      ),
    ).rejects.toThrow(
      `This sign-in predates Computer access. Run fungi login --fungi-mcp ${endpoint} and retry.`,
    );
    await expect(mint(refuse(403))).rejects.toThrow(
      "You can't get an SSH certificate on this Computer. SSH needs a Team member who can run commands on it.",
    );
    await expect(mint(refuse(404))).rejects.toThrow(
      "The Hub has no such Computer in this Team.",
    );
    await expect(mint(refuse(409))).rejects.toThrow(
      "The Computer isn't running. Start it with fungi computers start <name>, then retry.",
    );
    // The Hub's hosted-only refusal is a 409 whose body says so.
    await expect(
      mint(() =>
        Promise.resolve(
          Response.json(
            {
              error:
                "SSH needs a hosted Computer; this one runs only on a member's own machine",
            },
            { status: 409 },
          ),
        ),
      ),
    ).rejects.toThrow(
      "SSH needs a hosted Computer; this one runs only on a member's own machine.",
    );
    await expect(mint(refuse(503))).rejects.toThrow(
      "The Hub can't check your access to this Computer right now. Try again in a moment.",
    );
    await expect(mint(refuse(426))).rejects.toThrow(
      "The Hub answered without opening the SSH connection. Retry.",
    );
    await expect(mint(refuse(502))).rejects.toThrow(
      "The Hub could not get an SSH certificate: HTTP 502.",
    );
    // Whatever the Hub said is what the person reads.
    for (const [status, body, said] of [
      [
        503,
        { error: "SSH is off on this Computer until it restarts" },
        "SSH is off on this Computer until it restarts.",
      ],
      [
        429,
        { error: "Too many SSH certificates; wait a minute, then try again" },
        "Too many SSH certificates; wait a minute, then try again.",
      ],
      [
        402,
        { error: "This Team has no credit to use right now." },
        "This Team has no credit to use right now.",
      ],
      [
        403,
        { error: "This Computer is suspended" },
        "This Computer is suspended.",
      ],
      [
        403,
        { error: "Team suspended", message: "This Team is suspended." },
        "This Team is suspended.",
      ],
      [
        409,
        { error: "The Computer is not running; start it, then try again" },
        "The Computer is not running; start it, then try again.",
      ],
    ] as const)
      await expect(
        mint(() => Promise.resolve(Response.json(body, { status }))),
      ).rejects.toThrow(said);
    // A terminal escape is not printed.
    await expect(
      mint(() =>
        Promise.resolve(
          Response.json({ error: "no \u001B[2J room" }, { status: 503 }),
        ),
      ),
    ).rejects.toThrow("The Hub can't check your access");
    // A newline in the host key would add a known_hosts line of the Hub's choosing.
    await expect(
      mint(() =>
        Promise.resolve(
          Response.json({
            ...answer,
            hostKey: `${answer.hostKey}\nevil ssh-ed25519 ${blob()}`,
          }),
        ),
      ),
    ).rejects.toThrow("invalid SSH certificate response: bad hostKey.");
    await expect(
      mint(() =>
        Promise.resolve(
          Response.json({ ...answer, hostKeyAlias: "-oProxyCommand=x" }),
        ),
      ),
    ).rejects.toThrow("invalid SSH certificate response: bad hostKeyAlias.");
  } finally {
    await cleanup();
  }
});

it("accepts the host alias the Hub answers for a hosted Computer", async () => {
  const { credentialPath, cleanup } = await signedIn();
  // Every hosted Computer id is `computer_` and 21 base36 characters.
  const hostKeyAlias = "computer_0f3k9q2m7x1c5v8b4n6za.computer.fungi";
  const answers = (alias: string) =>
    mintPrivateComputerSshCertificate(endpoint, "computer 1", publicKey, {
      credentialPath,
      fetch: () =>
        Promise.resolve(Response.json({ ...answer, hostKeyAlias: alias })),
    });
  try {
    await expect(answers(hostKeyAlias)).resolves.toMatchObject({
      hostKeyAlias,
    });
    for (const refused of [
      "_computer.computer.fungi",
      "computer_1.computer.fungi,evil",
      "computer_1 evil.computer.fungi",
      "computer_1.computer.fungi\nevil",
      "computer_*.computer.fungi",
      "computer_1%h.computer.fungi",
      "computer_1.example.com",
    ])
      await expect(answers(refused)).rejects.toThrow(
        "invalid SSH certificate response: bad hostKeyAlias.",
      );
  } finally {
    await cleanup();
  }
});

function fakeSocket() {
  const sent: Uint8Array[] = [];
  const created: { url: URL; headers: Readonly<Record<string, string>> }[] = [];
  const open: (() => void)[] = [];
  const message: ((data: Uint8Array) => void)[] = [];
  const close: ((code: number, reason: string) => void)[] = [];
  const error: (() => void)[] = [];
  const socket: SshSocket = {
    send: (data) => {
      sent.push(data);
    },
    close: (code, reason) => {
      for (const listener of close) listener(code, reason);
    },
    onOpen: (listener) => {
      open.push(listener);
    },
    onMessage: (listener) => {
      message.push(listener);
    },
    onClose: (listener) => {
      close.push(listener);
    },
    onError: (listener) => {
      error.push(listener);
    },
  };
  return {
    sent,
    created,
    open: () => {
      for (const listener of open) listener();
    },
    message: (data: Uint8Array) => {
      for (const listener of message) listener(data);
    },
    close: (code = 1006, reason = "") => {
      for (const listener of close) listener(code, reason);
    },
    error: () => {
      for (const listener of error) listener();
    },
    factory: (url: URL, headers: Readonly<Record<string, string>>) => {
      created.push({ url, headers });
      return socket;
    },
  };
}

it("pipes raw bytes between the streams and the Hub's SSH socket, authenticated by the saved login", async () => {
  const { credentialPath, cleanup } = await signedIn();
  try {
    const fake = fakeSocket();
    const input = new PassThrough();
    const output = new PassThrough();
    const received: Buffer[] = [];
    output.on("data", (chunk: Buffer) => received.push(chunk));
    const piped = pipePrivateComputerSsh(
      endpoint,
      "computer 1",
      { input, output },
      { credentialPath, socket: fake.factory },
    );
    await expect.poll(() => fake.created.length).toBe(1);
    expect(fake.created).toEqual([
      {
        url: new URL(sshUrl),
        headers: { Authorization: "Bearer fixture-team-access" },
      },
    ]);
    fake.open();
    input.write(Buffer.from("SSH-2.0-client\r\n"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(Buffer.concat(fake.sent).toString()).toBe("SSH-2.0-client\r\n");
    fake.message(new TextEncoder().encode("SSH-2.0-server\r\n"));
    expect(Buffer.concat(received).toString()).toBe("SSH-2.0-server\r\n");
    // ssh closing its end closes the socket, and the pipe ends cleanly.
    input.end();
    await piped;
  } finally {
    await cleanup();
  }
});

it("says why the Hub ended an open session to make room", async () => {
  const { credentialPath, cleanup } = await signedIn();
  try {
    const fake = fakeSocket();
    const piped = pipePrivateComputerSsh(
      endpoint,
      "computer 1",
      { input: new PassThrough(), output: new PassThrough() },
      { credentialPath, socket: fake.factory },
    );
    await expect.poll(() => fake.created.length).toBe(1);
    fake.open();
    fake.close(
      4409,
      "A paying Team needed the room on this server. Your Workspace is saved.",
    );
    await expect(piped).rejects.toThrow(
      "A paying Team needed the room on this server. Your Workspace is saved.",
    );
  } finally {
    await cleanup();
  }
});

it("says why the Hub refused an SSH connection that never opened", async () => {
  const { credentialPath, cleanup } = await signedIn();
  try {
    const fake = fakeSocket();
    const fetch: FetchLike = (input, init) => {
      const request = new Request(input.toString(), init);
      expect(request.url).toBe(sshUrl);
      expect(request.headers.get("Authorization")).toBe(
        "Bearer fixture-team-access",
      );
      return Promise.resolve(new Response(null, { status: 403 }));
    };
    const piped = pipePrivateComputerSsh(
      endpoint,
      "computer 1",
      { input: new PassThrough(), output: new PassThrough() },
      { credentialPath, socket: fake.factory, fetch },
    );
    await expect.poll(() => fake.created.length).toBe(1);
    fake.error();
    // The socket also closes after a refused handshake; the cause still wins.
    fake.close();
    await expect(piped).rejects.toThrow("You can't open SSH on this Computer.");
  } finally {
    await cleanup();
  }
});

it("lets go of an SSH open cancelled during the sign-in refresh, and still saves the new login", async () => {
  const { credentialPath, cleanup } = await signedIn();
  try {
    const store = createPrivateCredentialStore(credentialPath);
    await store.modify("fungi", (saved) =>
      Promise.resolve(
        saved?.type === "oauth" ? { ...saved, expires: 0 } : undefined,
      ),
    );
    const refreshing = Promise.withResolvers<undefined>();
    const answered = Promise.withResolvers<undefined>();
    const fetch: FetchLike = async (input, init) => {
      const { pathname } = new URL(input);
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({
          resource: "https://hub.test/api/teams",
          authorization_servers: ["https://hub.test/api/auth"],
        });
      if (pathname.startsWith("/.well-known/oauth-authorization-server"))
        return Response.json({
          issuer: "https://hub.test/api/auth",
          authorization_endpoint: "https://hub.test/api/auth/oauth2/authorize",
          token_endpoint: "https://hub.test/api/auth/oauth2/token",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      expect(pathname).toBe("/api/auth/oauth2/token");
      refreshing.resolve(undefined);
      await answered.promise;
      // A real fetch drops an answer its caller's signal already ended.
      init?.signal?.throwIfAborted();
      return Response.json({
        access_token: "rotated-access",
        refresh_token: "rotated-refresh",
        token_type: "Bearer",
        expires_in: 3600,
      });
    };
    const fake = fakeSocket();
    const controller = new AbortController();
    const outcome = pipePrivateComputerSsh(
      endpoint,
      "computer 1",
      { input: new PassThrough(), output: new PassThrough() },
      {
        credentialPath,
        fetch,
        socket: fake.factory,
        signal: controller.signal,
      },
    ).then(
      () => "opened",
      (cause: unknown) => cause,
    );
    await refreshing.promise;
    controller.abort();
    // Released while the Hub has not answered the refresh yet.
    await expect(outcome).resolves.toMatchObject({ name: "AbortError" });
    expect(fake.created).toEqual([]);
    answered.resolve(undefined);
    await expect
      .poll(() => store.read("fungi"))
      .toMatchObject({ refresh: "rotated-refresh" });
  } finally {
    await cleanup();
  }
});

it("opens no socket for an SSH open cancelled while the saved login is read", async () => {
  const { credentialPath, cleanup } = await signedIn();
  try {
    const fake = fakeSocket();
    const controller = new AbortController();
    const piped = pipePrivateComputerSsh(
      endpoint,
      "computer 1",
      { input: new PassThrough(), output: new PassThrough() },
      { credentialPath, socket: fake.factory, signal: controller.signal },
    );
    controller.abort();
    await expect(piped).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.created).toEqual([]);
  } finally {
    await cleanup();
  }
});
