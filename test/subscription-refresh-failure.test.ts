import { mkdtemp, readFile, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { runLocalAuthCli } from "../src/auth-cli.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { normalizeContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { ShiitakeError } from "@fungi.computer/session-wire";
import { openPrivateModels } from "../src/local-models.js";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { createPrivateLocalModelSource } from "../src/private-local-runtime-host.js";
import { localLoginProviders } from "../src/local-login.js";
import {
  seedLoginExtension,
  piClaudeLoginsEntry,
} from "./login-extension-fixture.js";
import { openAIAccessToken } from "./openai-fixtures.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

async function subscriptionFixture(
  providerId: "openai" | "anthropic" = "openai",
  expires = 0,
) {
  const root = await mkdtemp(join(tmpdir(), "fungi-refused-subscription-"));
  roots.push(root);
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CONFIG_HOME", join(root, ".config"));
  vi.stubEnv("FUNGI_SUBSCRIPTION_KILL", "");
  const path = join(root, ".config/fungi/credentials.json");
  if (providerId === "anthropic")
    await seedLoginExtension(root, {
      id: "pi-claude",
      entry: piClaudeLoginsEntry,
      logins: [{ providerId: "anthropic", method: "subscription" }],
    });
  const provider = builtinProviders().find((one) => one.id === providerId);
  if (!provider) throw new Error("Missing fixture provider");
  const fake = fauxProvider({
    provider: providerId,
    models: [{ id: "refresh-test" }],
  });
  const models = await openPrivateModels(path, {
    providers: [{ ...fake.provider, name: provider.name, auth: provider.auth }],
  });
  const store = createPrivateCredentialStore(path);
  await store.modify(providerId, () =>
    Promise.resolve({
      type: "oauth",
      access:
        providerId === "openai"
          ? openAIAccessToken("fixture-person")
          : "fixture-anthropic-access",
      refresh: "fixture-expired-refresh",
      expires,
      clientId: "oaiapp_fixture",
    }),
  );
  const source = createPrivateLocalModelSource(
    models,
    providerId,
    "refresh-test",
    "fixture-refresh",
  );
  return { root, models, store, source, fake };
}

it("a refused subscription refresh preserves a safe sign-in recovery through model acquisition", async () => {
  const { root, models, store, source } = await subscriptionFixture();
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url !== "https://auth.openai.com/api/accounts/oauth/token")
      return Promise.reject(
        new Error("Unexpected request outside the fake refresh endpoint"),
      );
    return Promise.resolve(
      Response.json(
        {
          error: "invalid_grant",
          error_description: "fixture private provider detail",
        },
        { status: 400 },
      ),
    );
  });
  await expect(
    source.acquire({
      sessionId: "fixture-session",
      preference: null,
      signal: new AbortController().signal,
    }),
  ).rejects.toSatisfy(
    (cause: unknown) =>
      cause instanceof ShiitakeError &&
      cause.message ===
        "Your OpenAI sign-in has expired. Run /login to sign in again.",
  );
  const output = new PassThrough();
  let printed = "";
  output.on("data", (chunk: Buffer) => {
    printed += chunk.toString();
  });
  const status = await runLocalAuthCli(["status", "--provider", "openai"], {
    models,
    output,
    saved: () => store.list(),
  });
  expect(status).toMatchObject({
    kind: "status",
    providers: [
      {
        providerId: "openai",
        state: "configured",
        type: "oauth",
        reauthenticate: true,
      },
    ],
  });
  expect(printed).toContain("Sign in again");
  expect(printed).not.toContain("signed in (subscription)");
  const lines = (await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8"))
    .trim()
    .split("\n");
  expect(lines).toHaveLength(1);
  const logged: unknown = JSON.parse(lines[0] ?? "");
  expect(logged).toMatchObject({
    operation: "subscription.refresh",
    subscriptionProvider: "openai",
    subscriptionReason: "refused",
    subscriptionHttpStatus: 400,
  });
  expect(lines.join("\n")).not.toContain("fixture private provider detail");
  expect(lines.join("\n")).not.toContain("fixture-expired-refresh");
});

it("a transport failure says the connection failed without expiring the saved subscription", async () => {
  const { root, models, store, source } = await subscriptionFixture();
  vi.stubGlobal("fetch", () =>
    Promise.reject(
      new TypeError("fixture transport detail with sensitive data"),
    ),
  );
  await expect(
    source.acquire({
      sessionId: "fixture-network",
      preference: null,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    message:
      "Couldn't reach OpenAI to refresh your sign-in. Check your connection and try again.",
  });
  const output = new PassThrough();
  const status = await runLocalAuthCli(["status", "--provider", "openai"], {
    models,
    output,
    saved: () => store.list(),
  });
  expect(status).toMatchObject({
    kind: "status",
    providers: [
      {
        providerId: "openai",
        state: "configured",
        type: "oauth",
      },
    ],
  });
  if (status.kind !== "status") throw new Error("Missing status result");
  expect(status.providers[0]).not.toHaveProperty("reauthenticate", true);
  const log = await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8");
  expect(JSON.parse(log.trim())).toMatchObject({
    subscriptionReason: "network",
  });
  expect(log).not.toContain("fixture transport detail");
});

it.each([
  { status: 503, error: "invalid_grant", reason: "unavailable" },
  { status: 429, error: "invalid_grant", reason: "unavailable" },
  { status: 408, error: "invalid_grant", reason: "timeout" },
  { status: 400, error: "invalid_client", reason: "unavailable" },
  { status: 400, error: "invalid_token", reason: "refused" },
  { status: 401, error: "unknown", reason: "unavailable" },
  { status: 403, error: "unknown", reason: "unavailable" },
])(
  "HTTP $status/$error marks sign-in expired only for an authentication refusal",
  async ({ status, error, reason }) => {
    const { models, store, source } = await subscriptionFixture();
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json(
          { error, error_description: "fixture private refusal body" },
          { status },
        ),
      ),
    );
    await expect(
      source.acquire({
        sessionId: "fixture-http",
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      providerId: "openai",
      reason,
      httpStatus: status,
    });
    const result = await runLocalAuthCli(["status", "--provider", "openai"], {
      models,
      output: new PassThrough(),
      saved: () => store.list(),
    });
    if (result.kind !== "status") throw new Error("Missing status result");
    expect(result.providers[0]).toMatchObject({ type: "oauth" });
    if (reason === "refused")
      expect(result.providers[0]).toHaveProperty("reauthenticate", true);
    else expect(result.providers[0]).not.toHaveProperty("reauthenticate", true);
  },
);

it("the enabled Claude extension preserves its subscription method and safe refusal", async () => {
  const { root, models, source } = await subscriptionFixture("anthropic");
  vi.stubGlobal("fetch", (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url !== "https://platform.claude.com/v1/oauth/token")
      return Promise.reject(
        new Error("Unexpected request outside the fake refresh endpoint"),
      );
    return Promise.resolve(
      Response.json(
        {
          error: "invalid_grant",
          error_description: "fixture private Claude detail",
        },
        { status: 400 },
      ),
    );
  });
  await expect(
    source.acquire({
      sessionId: "fixture-claude",
      preference: null,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    message: "Your Anthropic sign-in has expired. Run /login to sign in again.",
  });
  const method = localLoginProviders(models.getProviders())
    .find((one) => one.id === "anthropic")
    ?.methods.find((one) => one.kind === "subscription");
  expect(method).toMatchObject({ kind: "subscription", source: "extension" });
  expect(method?.label).toContain("pi-claude");
  const log = await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8");
  expect(JSON.parse(log.trim())).toMatchObject({
    subscriptionProvider: "anthropic",
    subscriptionReason: "refused",
  });
  expect(log).not.toContain("fixture private Claude detail");
});

it("a refused grant is not retried and a replacement sign-in clears only that refusal", async () => {
  const { root, models, store, source } = await subscriptionFixture();
  const request = vi.fn(() =>
    Promise.resolve(Response.json({ error: "invalid_grant" }, { status: 400 })),
  );
  vi.stubGlobal("fetch", request);
  for (const sessionId of ["refused-once", "refused-again"]) {
    await expect(
      source.acquire({
        sessionId,
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      message: "Your OpenAI sign-in has expired. Run /login to sign in again.",
    });
  }
  expect(request).toHaveBeenCalledOnce();
  await store.modify("openai", () =>
    Promise.resolve({
      type: "oauth",
      access: openAIAccessToken("fixture-person"),
      refresh: "fixture-replacement-refresh",
      expires: Date.now() + 3_600_000,
      clientId: "oaiapp_fixture",
    }),
  );
  const acquired = await source.acquire({
    sessionId: "signed-in-again",
    preference: null,
    signal: new AbortController().signal,
  });
  await acquired.release();
  const status = await runLocalAuthCli(["status", "--provider", "openai"], {
    models,
    output: new PassThrough(),
    saved: () => store.list(),
  });
  if (status.kind !== "status") throw new Error("Missing status result");
  expect(status.providers[0]).not.toHaveProperty("reauthenticate", true);
  expect(request).toHaveBeenCalledOnce();
  expect(
    (await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8"))
      .trim()
      .split("\n"),
  ).toHaveLength(1);
});

it("a token transport timeout stays recoverable without expiring the sign-in", async () => {
  const { root, models, store, source } = await subscriptionFixture();
  vi.stubGlobal("fetch", () =>
    Promise.reject(
      new DOMException("fixture private timeout detail", "TimeoutError"),
    ),
  );
  await expect(
    source.acquire({
      sessionId: "fixture-timeout",
      preference: null,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    message: "OpenAI sign-in refresh timed out. Try again.",
    reason: "timeout",
  });
  const status = await runLocalAuthCli(["status", "--provider", "openai"], {
    models,
    output: new PassThrough(),
    saved: () => store.list(),
  });
  if (status.kind !== "status") throw new Error("Missing status result");
  expect(status.providers[0]).not.toHaveProperty("reauthenticate", true);
  const log = await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8");
  expect(JSON.parse(log.trim())).toMatchObject({
    subscriptionReason: "timeout",
  });
  expect(log).not.toContain("fixture private timeout detail");
});

it("a timeout while reading the token response keeps its timeout cause", async () => {
  const { root, source } = await subscriptionFixture();
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(
              new DOMException(
                "fixture private response timeout",
                "TimeoutError",
              ),
            );
          },
        }),
        { status: 400 },
      ),
    ),
  );
  await expect(
    source.acquire({
      sessionId: "fixture-response-timeout",
      preference: null,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    message: "OpenAI sign-in refresh timed out. Try again.",
    reason: "timeout",
  });
  const log = await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8");
  expect(JSON.parse(log.trim())).toMatchObject({
    subscriptionReason: "timeout",
  });
  expect(log).not.toContain("fixture private response timeout");
});

// An external SDK can erase HTTP/transport facts before returning its exception.
// Exercise actual token requests; classification must not depend on its prose.
const externalTokenEndpoint = "https://platform.claude.com/v1/oauth/token";
it.each([
  { status: 400, error: "invalid_grant", reason: "refused" },
  { status: 400, error: "invalid_client", reason: "unavailable" },
  { status: 503, error: "invalid_grant", reason: "unavailable" },
])(
  "an extension SDK's HTTP $status/$error is projected without its response prose",
  async ({ status, error, reason }) => {
    const { root, models, source } = await subscriptionFixture("anthropic");
    const provider = models.getProvider("anthropic");
    if (!provider?.auth.oauth) throw new Error("Missing fixture subscription");
    const body = JSON.stringify({
      error,
      error_description: "fixture private extension body; stack=invalid_grant",
    });
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(body, { status })),
    );
    models.setProvider({
      ...provider,
      auth: {
        ...provider.auth,
        oauth: {
          ...provider.auth.oauth,
          async refresh() {
            const response = await fetch(externalTokenEndpoint, {
              method: "POST",
            });
            await response.text();
            throw new Error("external SDK discarded HTTP facts; fixture stack");
          },
        },
      },
    });
    await expect(
      source.acquire({
        sessionId: "fixture-external-http",
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      providerId: "anthropic",
      reason,
      httpStatus: status,
    });
    const log = await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8");
    expect(log).not.toContain("fixture private extension body");
    expect(log).not.toContain("fixture stack");
  },
);

it.each([
  {
    cause: new TypeError("fixture DNS failure", {
      cause: Object.assign(new Error("fixture DNS error"), {
        code: "ENOTFOUND",
      }),
    }),
    reason: "network",
  },
  {
    cause: new DOMException("fixture private timeout", "TimeoutError"),
    reason: "timeout",
  },
])(
  "an extension SDK's $reason failure keeps its safe reason",
  async ({ cause, reason }) => {
    const { models, source } = await subscriptionFixture("anthropic");
    vi.stubGlobal("fetch", () => Promise.reject(cause));
    const provider = models.getProvider("anthropic");
    if (!provider?.auth.oauth) throw new Error("Missing fixture subscription");
    models.setProvider({
      ...provider,
      auth: {
        ...provider.auth,
        oauth: {
          ...provider.auth.oauth,
          async refresh() {
            await fetch(externalTokenEndpoint, { method: "POST" }).catch(
              (failure: unknown) => {
                throw new Error(
                  `external SDK discarded transport: ${String(failure)}`,
                );
              },
            );
            throw new Error("fixture token endpoint unexpectedly succeeded");
          },
        },
      },
    });
    await expect(
      source.acquire({
        sessionId: "fixture-external-transport",
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ providerId: "anthropic", reason });
  },
);

it("a native connection timeout carried by fetch is still a timeout", async () => {
  const { source } = await subscriptionFixture();
  vi.stubGlobal("fetch", () =>
    Promise.reject(
      new TypeError("fixture transport timeout", {
        cause: Object.assign(new Error("fixture connect deadline"), {
          code: "ETIMEDOUT",
        }),
      }),
    ),
  );
  await expect(
    source.acquire({
      sessionId: "fixture-native-timeout",
      preference: null,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({
    reason: "timeout",
    message: "OpenAI sign-in refresh timed out. Try again.",
  });
});

it.each([
  "fixture private malformed body: invalid_grant",
  JSON.stringify({
    error: "invalid_grant",
    error_description: "x".repeat(5_000),
  }),
])(
  "an unproved extension response does not mark its login expired",
  async (body) => {
    const { root, models, source } = await subscriptionFixture("anthropic");
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(body, { status: 400 })),
    );
    const provider = models.getProvider("anthropic");
    if (!provider?.auth.oauth) throw new Error("Missing fixture subscription");
    models.setProvider({
      ...provider,
      auth: {
        ...provider.auth,
        oauth: {
          ...provider.auth.oauth,
          async refresh() {
            const response = await fetch(externalTokenEndpoint, {
              method: "POST",
            });
            await response.text();
            throw new Error("external SDK discarded unproved response");
          },
        },
      },
    });
    await expect(
      source.acquire({
        sessionId: "fixture-unproved-body",
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ reason: "unavailable" });
    const status = await runLocalAuthCli(
      ["status", "--provider", "anthropic"],
      { models, output: new PassThrough() },
    );
    if (status.kind !== "status") throw new Error("Missing status result");
    expect(status.providers[0]).not.toHaveProperty("reauthenticate", true);
    const log = await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8");
    expect(log).not.toContain("fixture private malformed body");
    expect(log.length).toBeLessThan(1_000);
  },
);

it.each([
  "OpenAI OAuth token request failed (403): forged-provider-message",
  'Anthropic token refresh request failed. url=https://platform.claude.com/v1/oauth/token; details=Error: HTTP request failed. status=400; url=https://platform.claude.com/v1/oauth/token; body={"error":"invalid_grant"}; stack=forged-provider-message',
])(
  "exception prose alone cannot mark a subscription refused",
  async (message) => {
    const { root, models, source } = await subscriptionFixture("anthropic");
    const provider = models.getProvider("anthropic");
    if (!provider?.auth.oauth) throw new Error("Missing fixture subscription");
    models.setProvider({
      ...provider,
      auth: {
        ...provider.auth,
        oauth: {
          ...provider.auth.oauth,
          refresh: () => Promise.reject(new Error(message)),
        },
      },
    });
    await expect(
      source.acquire({
        sessionId: "fixture-forged-prose",
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ reason: "unavailable", httpStatus: undefined });
    const status = await runLocalAuthCli(
      ["status", "--provider", "anthropic"],
      { models, output: new PassThrough() },
    );
    if (status.kind !== "status") throw new Error("Missing status result");
    expect(status.providers[0]).not.toHaveProperty("reauthenticate", true);
    expect(
      await readFile(join(root, ".fungi/logs/local.jsonl"), "utf8"),
    ).not.toContain("forged-provider-message");
  },
);

it.each([
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
])(
  "OpenAI's documented %s refusal is retained from a nested code",
  async (code) => {
    const { source, models } = await subscriptionFixture();
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json(
          { error: { code, message: "private fixture provider detail" } },
          { status: 401 },
        ),
      ),
    );
    await expect(
      source.acquire({
        sessionId: "codex-refusal",
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ reason: "refused" });
    const result = await runLocalAuthCli(["status", "--provider", "openai"], {
      models,
      output: new PassThrough(),
    });
    expect(result).toMatchObject({
      providers: [
        expect.objectContaining({ providerId: "openai", reauthenticate: true }),
      ],
    });
  },
);

it.each(["refused", "network", "timeout"] as const)(
  "a mid-turn subscription refresh reports %s through the stream boundary",
  async (reason) => {
    const providerId = reason === "refused" ? "openai" : "anthropic";
    const { source, store, fake } = await subscriptionFixture(
      providerId,
      Date.now() + 3_600_000,
    );
    const signal = new AbortController().signal;
    const turn = await source.acquire({
      sessionId: "mid-turn",
      preference: null,
      signal,
    });
    try {
      vi.stubGlobal("fetch", (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url === "https://api.anthropic.com/v1/messages")
          return Promise.resolve(
            Response.json(
              { error: { type: "authentication_error" } },
              { status: 401 },
            ),
          );
        if (reason === "refused")
          return Promise.resolve(
            Response.json({ error: "invalid_grant" }, { status: 400 }),
          );
        return Promise.reject(
          reason === "timeout"
            ? new DOMException("fixture private timeout", "TimeoutError")
            : new TypeError("fixture private DNS failure"),
        );
      });
      if (reason === "refused")
        await store.modify(providerId, (current) =>
          Promise.resolve(
            current?.type === "oauth" ? { ...current, expires: 0 } : undefined,
          ),
        );
      else
        fake.setResponses([
          async (_context, options) => {
            if (options?.fetch === undefined)
              throw new Error("Missing fixture fetch");
            await options.fetch("https://api.anthropic.com/v1/messages", {
              method: "POST",
              body: "{}",
              headers: { authorization: "Bearer fixture-anthropic-access" },
            });
            return fauxAssistantMessage("should not finish");
          },
        ]);
      if (turn.stream === undefined) throw new Error("Missing stream");
      const events = await turn.stream(
        turn.model,
        normalizeContext({ messages: [] }),
        { signal },
      );
      const result = await events.result();
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toBe(
        reason === "refused"
          ? "Your OpenAI sign-in has expired. Run /login to sign in again."
          : reason === "network"
            ? "Couldn't reach Anthropic to refresh your sign-in. Check your connection and try again."
            : "Anthropic sign-in refresh timed out. Try again.",
      );
      expect(result.errorMessage).not.toContain("fixture private");
    } finally {
      await turn.release();
    }
  },
);

it("the effective model and saved account expose the same known refusal", async () => {
  const { models, store, source } = await subscriptionFixture();
  await store.modify("openai", (current) =>
    Promise.resolve(
      current?.type === "oauth"
        ? { ...current, fungiSubscriptionRefused: true }
        : undefined,
    ),
  );
  expect(
    await source.effective(null, new AbortController().signal),
  ).toMatchObject({ credential: { kind: "missing", source: "Sign in again" } });
  const result = await runLocalAuthCli(["status"], {
    models,
    savedOnly: true,
    saved: () => store.list(),
    output: new PassThrough(),
  });
  expect(result).toMatchObject({
    providers: [
      expect.objectContaining({ providerId: "openai", reauthenticate: true }),
    ],
  });
});

it.each([400, 200])(
  "direct Claude CLI sign-in safely reports the real token-exchange failure (HTTP %s)",
  async (status) => {
    const { models, store } = await subscriptionFixture("anthropic");
    await store.delete("anthropic");
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        status === 200
          ? new Response("fixture-sensitive-token-fragment", { status })
          : Response.json(
              {
                error: "invalid_grant",
                error_description: "fixture-sensitive-token-fragment",
              },
              { status },
            ),
      ),
    );
    const output = new PassThrough();
    const failure = await runLocalAuthCli(
      ["login", "--provider", "anthropic", "--auth-type", "oauth"],
      {
        models,
        output,
        interaction: {
          prompt: (request) =>
            Promise.resolve(
              request.type === "select"
                ? (request.options.find((one) =>
                    one.label.includes("Copy code"),
                  )?.id ?? "copy-code")
                : "fixture-code",
            ),
          notify: () => undefined,
        },
      },
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error("Missing sign-in failure");
    expect(failure.message).toBe(
      status === 200
        ? "Anthropic sign-in failed: the token endpoint returned an invalid response (HTTP 200). Try signing in again."
        : "Anthropic sign-in was refused (HTTP 400, invalid_grant). Start sign-in again.",
    );
    expect(failure.message).not.toContain("fixture-sensitive");
    expect(await store.read("anthropic")).toBeUndefined();
  },
);

it.each([401, 403])(
  "a bare HTTP %s preserves the grant and can recover without a new login",
  async (status) => {
    const { source, store } = await subscriptionFixture();
    let requests = 0;
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        ++requests === 1
          ? new Response("fixture edge rejection", { status })
          : Response.json({
              access_token: openAIAccessToken("fixture-person", 2),
              refresh_token: "fixture-next-refresh",
              expires_in: 3600,
              scope: "openid offline_access chatgpt.tokens.use.direct",
            }),
      ),
    );
    await expect(
      source.acquire({
        sessionId: "edge",
        preference: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      reason: "unavailable",
      message: `Couldn't refresh your OpenAI sign-in: the token endpoint returned HTTP ${String(status)}. Try again.`,
    });
    expect(await store.read("openai")).not.toHaveProperty(
      "fungiSubscriptionRefused",
      true,
    );
    const turn = await source.acquire({
      sessionId: "edge-retry",
      preference: null,
      signal: new AbortController().signal,
    });
    await turn.release();
    expect(requests).toBe(2);
  },
);

it("an OpenAI-specific refresh code cannot expire an Anthropic login", async () => {
  const { source, store } = await subscriptionFixture("anthropic");
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        { error: { code: "refresh_token_invalidated" } },
        { status: 401 },
      ),
    ),
  );
  await expect(
    source.acquire({
      sessionId: "other-code",
      preference: null,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ reason: "unavailable" });
  expect(await store.read("anthropic")).not.toHaveProperty(
    "fungiSubscriptionRefused",
    true,
  );
});

it("a valid pinned turn is not expired by switching to a different refused account", async () => {
  const { source, store, fake } = await subscriptionFixture(
    "openai",
    Date.now() + 3_600_000,
  );
  fake.setResponses([() => fauxAssistantMessage("pinned account continued")]);
  const signal = new AbortController().signal;
  const turn = await source.acquire({
    sessionId: "pinned",
    preference: null,
    signal,
  });
  try {
    await store.modify("openai", (current) =>
      Promise.resolve(
        current?.type === "oauth"
          ? {
              ...current,
              access: openAIAccessToken("different-fixture-person"),
              fungiSubscriptionRefused: true,
            }
          : undefined,
      ),
    );
    if (!turn.stream) throw new Error("Missing fixture stream");
    const events = await turn.stream(
      turn.model,
      normalizeContext({ messages: [] }),
      { signal },
    );
    expect((await events.result()).stopReason).toBe("stop");
    expect(await store.read("openai")).toHaveProperty(
      "fungiSubscriptionRefused",
      true,
    );
  } finally {
    await turn.release();
  }
});
