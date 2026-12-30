import { FungiDeviceSignInRefused } from "../src/private-fungi-auth-error.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";
import { UnsecuredJWT } from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/client";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import {
  privateFungiAccountOAuthProvider,
  createFungiAccountOAuth,
  readFungiAccountStatus,
  readFungiSignIn,
  signInFungiAccountWithDeviceCode,
  type FungiDeviceCode,
} from "../src/private-fungi-account.js";

const hub = "https://hub.test";
let root: string;
let credentialPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fungi-device-login-"));
  credentialPath = join(root, "credentials.json");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(root, { recursive: true, force: true });
});

function accessToken(userId: string, loginId: string) {
  return new UnsecuredJWT({
    sub: userId,
    "https://fungi.computer/oauth/login": loginId,
  }).encode();
}

/** A token endpoint answer: an RFC 6749 error, or the issued tokens. */
type TokenAnswer = {
  status: number;
  headers?: Record<string, string>;
  body:
    | { error: string }
    | {
        access_token: string;
        refresh_token: string;
        token_type: string;
        expires_in: number;
        scope?: string;
      };
};

/** The Hub's device endpoints as the CLI sees them; one answer per poll. */
function deviceHub(
  answers: TokenAnswer[],
  options: {
    verificationOrigin?: string;
    userId?: string;
    interval?: number;
    teams?: () => readonly { teamId: string; handle: string; name: string }[];
    expiresIn?: number;
  } = {},
) {
  const requests: {
    path: string;
    body: URLSearchParams;
    agent: string | null;
  }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (init?.method === "HEAD") return new Response(null, { status: 200 });
    const body = new URLSearchParams(await new Response(init?.body).text());
    requests.push({
      path: url.pathname,
      body,
      agent: new Headers(init?.headers).get("User-Agent"),
    });
    if (url.pathname === "/api/auth/device/code") {
      const page = `${options.verificationOrigin ?? hub}/device`;
      return Response.json({
        device_code: "device-secret",
        user_code: "BCDFGHJK",
        verification_uri: page,
        verification_uri_complete: `${page}?user_code=BCDFGHJK`,
        expires_in: options.expiresIn ?? 600,
        interval: options.interval ?? 1,
      });
    }
    if (url.pathname === "/api/auth/oauth2/token") {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("unexpected poll");
      return Response.json(answer.body, {
        status: answer.status,
        headers: answer.headers ?? {},
      });
    }
    if (url.pathname === "/api/auth/oauth2/revoke")
      return new Response(null, { status: 200 });
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: hub,
        authorization_endpoint: `${hub}/api/auth/oauth2/authorize`,
        token_endpoint: `${hub}/api/auth/oauth2/token`,
        revocation_endpoint: `${hub}/api/auth/oauth2/revoke`,
        response_types_supported: ["code"],
      });
    if (url.pathname === "/api/v1/teams")
      return Response.json({
        kind: "accepted",
        items: options.teams?.() ?? [
          { teamId: "team-1", handle: "one", name: "One" },
        ],
        nextCursor: null,
      });
    return new Response("not found", { status: 404 });
  };
  const approved: TokenAnswer = {
    status: 200,
    body: {
      access_token: accessToken(options.userId ?? "user-1", "login-1"),
      refresh_token: "device-refresh",
      token_type: "Bearer",
      expires_in: 3600,
    },
  };
  return { fetch, requests, approved };
}

const pending: TokenAnswer = {
  status: 400,
  body: { error: "authorization_pending" },
};

it("shows the Hub's page and code, polls until approval and saves the device login", async () => {
  const answers: TokenAnswer[] = [pending];
  const fake = deviceHub(answers);
  answers.push(fake.approved);
  const shown: FungiDeviceCode[] = [];
  await signInFungiAccountWithDeviceCode(hub, {
    credentialPath,
    fetch: fake.fetch,
    showDeviceCode: (code) => shown.push(code),
  });
  expect(shown).toEqual([
    {
      userCode: "BCDFGHJK",
      verificationUri: `${hub}/device`,
      verificationUriComplete: `${hub}/device?user_code=BCDFGHJK`,
      expiresInSeconds: 600,
    },
  ]);
  const [start, ...polls] = fake.requests.filter(({ path }) =>
    path.startsWith("/api/auth/"),
  );
  expect(Object.fromEntries(start?.body ?? [])).toEqual({
    client_id: "fungi-device",
    scope:
      "openid profile email offline_access models:invoke agents:use computer:execute git:tracker billing:read",
    resource: `${hub}/api/teams`,
  });
  expect(start?.agent).toEqual(expect.stringContaining("Fungi CLI"));
  expect(polls.map(({ body }) => Object.fromEntries(body))).toEqual(
    Array(2).fill({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "device-secret",
      client_id: "fungi-device",
      resource: `${hub}/api/teams`,
    }),
  );
  const saved =
    await createPrivateCredentialStore(credentialPath).read("fungi");
  expect(saved).toMatchObject({
    issuer: hub,
    clientId: "fungi-device",
    refresh: "device-refresh",
    team: { teamId: "team-1" },
  });
});

it("asks for a link only when one is given, with every fact the page shows", async () => {
  const answers: TokenAnswer[] = [];
  const fake = deviceHub(answers);
  answers.push(fake.approved);
  const agents = [{ name: "Reviewer", mode: "workspace" as const }];
  const link = { teamId: "team-1", machineLabel: "laptop", openToTeam: true };
  await signInFungiAccountWithDeviceCode(hub, {
    credentialPath,
    fetch: fake.fetch,
    showDeviceCode: () => undefined,
    link: { ...link, agents },
  });
  const asked = fake.requests.find(
    ({ path }) => path === "/api/auth/device/code",
  );
  expect(JSON.parse(asked?.body.get("fungi_link") ?? "")).toEqual({
    ...link,
    agents,
  });
});

it("names a denied or expired approval and saves nothing", async () => {
  for (const [error, message] of [
    ["access_denied", "Device sign-in was denied in the browser."],
    [
      "expired_token",
      "The code expired before it was approved. Run fungi login --device again.",
    ],
  ] as const) {
    const fake = deviceHub([{ status: 400, body: { error } }]);
    await expect(
      signInFungiAccountWithDeviceCode(hub, {
        credentialPath,
        fetch: fake.fetch,
        showDeviceCode: () => undefined,
      }),
    ).rejects.toThrow(message);
    await expect(readFile(credentialPath, "utf8")).rejects.toThrow("ENOENT");
  }
});

it("keeps a saved login when another account approves, and revokes the stray login", async () => {
  const provider = privateFungiAccountOAuthProvider({
    credentialPath,
    issuer: hub,
  });
  await provider.saveClientInformation({
    client_id: "fungi-device",
    redirect_uris: [],
    token_endpoint_auth_method: "none",
  });
  await provider.saveTokens({
    access_token: accessToken("user-1", "login-0"),
    refresh_token: "saved-refresh",
    token_type: "Bearer",
    expires_in: 3600,
  });
  const before = await readFile(credentialPath, "utf8");
  const answers: TokenAnswer[] = [];
  const fake = deviceHub(answers, { userId: "user-2" });
  answers.push(fake.approved);
  await expect(
    signInFungiAccountWithDeviceCode(hub, {
      credentialPath,
      fetch: fake.fetch,
      showDeviceCode: () => undefined,
    }),
  ).rejects.toThrow("approved a different Fungi account");
  expect(await readFile(credentialPath, "utf8")).toBe(before);
  const revoked = fake.requests.find(
    ({ path }) => path === "/api/auth/oauth2/revoke",
  );
  expect(revoked?.body.get("token")).toBe("device-refresh");
});

it("refuses an approval page on another origin before showing a code", async () => {
  const fake = deviceHub([], { verificationOrigin: "https://phish.test" });
  const shown: FungiDeviceCode[] = [];
  await expect(
    signInFungiAccountWithDeviceCode(hub, {
      credentialPath,
      fetch: fake.fetch,
      showDeviceCode: (code) => shown.push(code),
    }),
  ).rejects.toThrow("another origin");
  expect(shown).toEqual([]);
});

/** Advance only the timer I/O boundary; keep the client loop and response parsing real. */
function pollingClock() {
  let now = Date.now();
  const waits: number[] = [];
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(timers, "setTimeout").mockImplementation((delay, value, options) => {
    options?.signal?.throwIfAborted();
    waits.push(delay ?? 0);
    now += delay ?? 0;
    return Promise.resolve(value);
  });
  syncBuiltinESMExports();
  return waits;
}

it("stops polling at the ten-minute deadline before sending a request with an expired code", async () => {
  pollingClock();
  const fake = deviceHub(
    Array.from({ length: 121 }, () => pending),
    { interval: 5 },
  );
  await expect(
    signInFungiAccountWithDeviceCode(hub, {
      credentialPath,
      fetch: fake.fetch,
      showDeviceCode: () => undefined,
    }),
  ).rejects.toThrow(
    "The code expired before it was approved. Run fungi login --device again.",
  );
  expect(
    fake.requests.filter(({ path }) => path === "/api/auth/oauth2/token")
      .length,
  ).toBe(119);
});

it("honors the server interval and retains the five-second slow-down for later polls", async () => {
  const waits = pollingClock();
  const answers: TokenAnswer[] = [
    pending,
    { status: 400, body: { error: "slow_down" } },
    pending,
  ];
  const fake = deviceHub(answers, { interval: 5 });
  answers.push(fake.approved);
  await signInFungiAccountWithDeviceCode(hub, {
    credentialPath,
    fetch: fake.fetch,
    showDeviceCode: () => undefined,
  });
  expect(waits).toEqual([5_000, 5_000, 10_000, 10_000]);
});

it("keeps the same code through a limit, waiting as long as the Hub asks", async () => {
  const waits = pollingClock();
  const limited = { status: 429, body: { error: "too_many_requests" } };
  const answers: TokenAnswer[] = [
    { ...limited, headers: { "Retry-After": "42" } },
    pending,
    limited,
  ];
  const fake = deviceHub(answers, { interval: 5 });
  answers.push(fake.approved);
  await signInFungiAccountWithDeviceCode(hub, {
    credentialPath,
    fetch: fake.fetch,
    showDeviceCode: () => undefined,
  });
  expect(waits).toEqual([5_000, 42_000, 10_000, 15_000]);
  expect(
    fake.requests.filter(({ path }) => path === "/api/auth/device/code"),
  ).toHaveLength(1);
});

it("never waits past the code's expiry as the interval grows", async () => {
  const waits = pollingClock();
  const limited = { status: 429, body: { error: "too_many_requests" } };
  const fake = deviceHub([limited, limited, limited], {
    interval: 5,
    expiresIn: 9,
  });
  await expect(
    signInFungiAccountWithDeviceCode(hub, {
      credentialPath,
      fetch: fake.fetch,
      showDeviceCode: () => undefined,
    }),
  ).rejects.toThrow("The code expired before it was approved.");
  expect(waits.reduce((sum, ms) => sum + ms)).toBe(9_000);
});

it("polls once just before expiry when the Hub asks for longer", async () => {
  const waits = pollingClock();
  const answers: TokenAnswer[] = [
    {
      status: 429,
      body: { error: "too_many_requests" },
      headers: { "Retry-After": "900" },
    },
  ];
  const fake = deviceHub(answers, { interval: 5 });
  answers.push(fake.approved);
  await signInFungiAccountWithDeviceCode(hub, {
    credentialPath,
    fetch: fake.fetch,
    showDeviceCode: () => undefined,
  });
  expect(waits).toEqual([5_000, 594_000]);
});

it.each([false, true])(
  "the TUI Fungi OAuth adapter offers device sign-in even when browserAvailable=%s",
  async (browserAvailable) => {
    pollingClock();
    await createPrivateCredentialStore(credentialPath).modify("fungi", () =>
      Promise.resolve({
        type: "oauth",
        access: "",
        refresh: "",
        expires: 0,
        issuer: hub,
        clientId: "fungi-cli",
      }),
    );
    const answers: TokenAnswer[] = [];
    const fake = deviceHub(answers);
    answers.push(fake.approved);
    const controller = new AbortController();
    const events: import("@earendil-works/pi-ai").AuthEvent[] = [];
    const selected: string[] = [];
    const credential = await createFungiAccountOAuth({
      credentialPath,
      fetch: fake.fetch,
      browserAvailable: () => browserAvailable,
    }).login({
      signal: controller.signal,
      prompt: (prompt) => {
        expect(prompt.type).toBe("select");
        if (prompt.type !== "select") throw new Error("Unexpected auth prompt");
        expect(prompt.options.map((option) => option.id)).toContain(
          "copy_code",
        );
        selected.push("copy_code");
        return Promise.resolve("copy_code");
      },
      notify: (event) => {
        events.push(event);
        if (event.type === "auth_url") controller.abort();
      },
    });
    expect(selected).toHaveLength(browserAvailable ? 1 : 0);
    expect(events.filter((event) => event.type === "device_code")).toEqual([
      {
        type: "device_code",
        verificationUri: hub + "/device",
        userCode: "BCDFGHJK",
        openBrowserOnConfirm: false,
        expiresInSeconds: 600,
      },
    ]);
    expect(events.some((event) => event.type === "auth_url")).toBe(false);
    expect(credential).toMatchObject({ issuer: hub, clientId: "fungi-device" });
  },
);

it("the TUI Fungi adapter defaults to device sign-in over SSH without a display", async () => {
  pollingClock();
  vi.stubEnv("SSH_CONNECTION", "synthetic-ssh");
  vi.stubEnv("DISPLAY", undefined);
  vi.stubEnv("WAYLAND_DISPLAY", undefined);
  await createPrivateCredentialStore(credentialPath).modify("fungi", () =>
    Promise.resolve({
      type: "oauth",
      access: "",
      refresh: "",
      expires: 0,
      issuer: hub,
      clientId: "fungi-cli",
    }),
  );
  const answers: TokenAnswer[] = [];
  const fake = deviceHub(answers);
  answers.push(fake.approved);
  const controller = new AbortController();
  const events: import("@earendil-works/pi-ai").AuthEvent[] = [];
  await createFungiAccountOAuth({ credentialPath, fetch: fake.fetch }).login({
    signal: controller.signal,
    prompt: () =>
      Promise.reject(new Error("No local-browser question expected")),
    notify: (event) => {
      events.push(event);
      if (event.type === "auth_url") controller.abort();
    },
  });
  expect(events.filter((event) => event.type === "device_code")).toHaveLength(
    1,
  );
  expect(events.some((event) => event.type === "auth_url")).toBe(false);
  expect(
    fake.requests.some((request) => request.path === "/api/auth/device/code"),
  ).toBe(true);
});

it("device endpoint refusals keep their status and OAuth cause behind plain wording", async () => {
  for (const [status, body, code, message] of [
    [
      405,
      "Method not allowed",
      "unexpected_response",
      "This address doesn't accept sign-in with a code",
    ],
    [
      429,
      "Too many requests",
      "unexpected_response",
      "Too many device sign-ins",
    ],
    [
      403,
      JSON.stringify({
        error: "access_denied",
        error_description: "Approval refused",
      }),
      "access_denied",
      "Approval refused",
    ],
  ] as const) {
    const failure = await signInFungiAccountWithDeviceCode(hub, {
      credentialPath,
      fetch: (_input, init) =>
        Promise.resolve(
          init?.method === "HEAD"
            ? new Response(null)
            : new Response(body, { status }),
        ),
      showDeviceCode: () => {
        throw new Error("A refusal cannot issue a device code");
      },
    }).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(FungiDeviceSignInRefused);
    expect(failure instanceof FungiDeviceSignInRefused && failure.code).toBe(
      "fungi_device_sign_in_refused",
    );
    expect(failure).toMatchObject({
      status,
      cause: { code },
    });
    expect(failure).toHaveProperty("message", expect.stringContaining(message));
    expect(
      await createPrivateCredentialStore(credentialPath).read("fungi"),
    ).toBeUndefined();
  }
});

it("keeps the saved payer on a new sign-in while you are still its member", async () => {
  const one = { teamId: "team-1", handle: "one", name: "One" };
  const two = { teamId: "team-2", handle: "two", name: "Two" };
  let teams = [one, two];
  let asked = 0;
  const signIn = async (scope: string | undefined) => {
    const answers: TokenAnswer[] = [];
    const fake = deviceHub(answers, { teams: () => teams });
    const { approved } = fake;
    if (scope !== undefined && "access_token" in approved.body)
      approved.body = { ...approved.body, scope };
    answers.push(approved);
    await signInFungiAccountWithDeviceCode(hub, {
      credentialPath,
      fetch: fake.fetch,
      showDeviceCode: () => undefined,
      chooseTeam: (choices) => {
        asked += 1;
        return Promise.resolve(choices.at(-1)?.teamId ?? "");
      },
    });
    return (await readFungiAccountStatus({ credentialPath }))?.team?.teamId;
  };
  expect(await signIn(undefined)).toBe("team-2");
  // A grant that names no scopes is not current: fungi team signs in again.
  expect(await readFungiSignIn({ credentialPath })).toEqual({
    issuer: hub,
    current: false,
    device: true,
  });
  expect(
    await signIn(
      "openid profile email offline_access models:invoke agents:use computer:execute git:tracker billing:read",
    ),
  ).toBe("team-2");
  expect(asked).toBe(1);
  expect(await readFungiSignIn({ credentialPath })).toEqual({
    issuer: hub,
    current: true,
    device: true,
  });
  teams = [one, { teamId: "team-3", handle: "three", name: "Three" }];
  expect(await signIn(undefined)).toBe("team-3");
  expect(asked).toBe(2);
});
