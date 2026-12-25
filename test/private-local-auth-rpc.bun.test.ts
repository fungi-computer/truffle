import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";
import {
  createModels,
  createProvider,
  type AuthInteraction,
  type OAuthCredential,
} from "@earendil-works/pi-ai";
import {
  stream,
  streamSimple,
} from "@earendil-works/pi-ai/api/openai-completions";
import {
  createFungiAccountOAuth,
  createFungiAccountCredentialStore,
} from "../src/private-fungi-account.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "bun:test";
import { sleep } from "bun";
import { UnsecuredJWT } from "jose";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import {
  runPrivateLocalService,
  stopPrivateLocalService,
} from "../src/private-local-service-listener.js";
import { runLocalAuthCli, type LocalAuthModels } from "../src/auth-cli.js";
import { openPrivateModels } from "../src/local-models.js";
import { createPrivateLocalServiceManager } from "../src/private-local-service.js";
import { authInteractionFor, localAccountOwner } from "../src/local-login.js";
import { createWhistleInteractionHost } from "@fungi.computer/whistle/interaction";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { capturePrivateLocalConfigRoot } from "../src/private-local-config-root.js";
import {
  serviceDirectory,
  readServiceRecord,
} from "../src/private-local-service-discovery.js";
import { openAIAccessToken } from "./openai-fixtures.js";
import { fixtureChatGPTProvider } from "./fixture-chatgpt-provider.js";
import { OAuthTokenRequestFailure } from "../src/oauth-token-failure.js";
import {
  fixtureProvider,
  loginExtensionEntry,
  piClaudeLoginsEntry,
  seedLoginExtension,
} from "./login-extension-fixture.js";

async function withService(
  runAuth: typeof runLocalAuthCli,
  body: (
    manager: ReturnType<typeof createPrivateLocalServiceManager>,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "fungi-auth-rpc-"));
  const directory = await serviceDirectory(root);
  const manager = createPrivateLocalServiceManager({ directory });
  const running = runPrivateLocalService(
    directory,
    () => {
      throw new Error("Auth must not open a Session owner");
    },
    () => Promise.resolve({ models: [], failures: [] }),
    runAuth,
  );
  const settled = Promise.allSettled([running]);
  const behaviour = await Promise.allSettled([
    (async () => {
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await readServiceRecord(directory)) {
          ready = true;
          break;
        }
        await sleep(10);
      }
      assert.equal(ready, true);
      await body(manager);
    })(),
  ]);
  // `fungi stop` SIGTERMs the service; this listener shares the test process.
  stopPrivateLocalService(directory);
  const service = await settled;
  const removed = await Promise.allSettled([
    rm(root, { recursive: true, force: true }),
  ]);
  const failures: unknown[] = [];
  for (const result of [...behaviour, ...service, ...removed]) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      "Local auth proof or service teardown failed",
    );
}

test("native service auth carries Pi prompts without opening or stopping Session owners", async () => {
  const notifications: string[] = [];
  await withService(
    async (args, options) => {
      assert.deepEqual(args, ["login", "--provider", "synthetic"]);
      const interaction = options?.interaction;
      assert.ok(interaction);
      const answer = await interaction.prompt({
        type: "secret",
        message: "Fixture secret",
      });
      assert.equal(answer, "synthetic-only");
      interaction.notify({ type: "info", message: "Completed" });
      return { kind: "completed" as const };
    },
    async (manager) => {
      const before = await manager.status();
      await manager.auth(
        { command: "login", provider: "synthetic" },
        {
          prompt: (request) => {
            assert.equal(request.type, "secret");
            return Promise.resolve("synthetic-only");
          },
          notify: (event) => {
            if (event.type === "info") notifications.push(event.message);
          },
        },
      );
      assert.deepEqual(await manager.status(), before);
      assert.deepEqual(notifications, ["Completed"]);
    },
  );
});

test("a blank API key answered through the real runner arrives as plain 'No key entered'", async () => {
  // Pi's own OpenAI key prompt, the real runner and interactionFor; only the
  // credential store is stubbed, and it must never be reached.
  const openai = (await openPrivateModels())
    .getProviders()
    .find((provider) => provider.id === "openai");
  const apiKey = openai?.auth.apiKey;
  assert.ok(openai);
  const stored: string[] = [];
  const models: LocalAuthModels = {
    getAuth: () => Promise.resolve(undefined),
    getProviders: () => [openai],
    checkAuth: () => Promise.resolve(undefined),
    login: async (_id, _type, interaction) => {
      if (apiKey?.login === undefined) throw new Error("No OpenAI key login");
      const credential = await apiKey.login({
        ...interaction,
        signal: interaction.signal ?? new AbortController().signal,
      });
      stored.push("reached");
      return credential;
    },
    logout: () => Promise.reject(new Error("Unexpected logout")),
  };
  await withService(
    (args, options) => runLocalAuthCli(args, { ...options, models }),
    async (manager) => {
      await assert.rejects(
        manager.auth(
          { command: "login", provider: "openai", authType: "api_key" },
          { prompt: () => Promise.resolve("  "), notify: () => undefined },
        ),
        (cause: unknown) =>
          cause instanceof Error && cause.message === "No key entered",
      );
      assert.deepEqual(stored, []);
    },
  );
});

test("sign-out reads saved metadata through the service without checking provider access", async () => {
  await withService(
    (args, options) =>
      runLocalAuthCli(args, {
        ...options,
        saved: () =>
          Promise.resolve([{ providerId: "anthropic", type: "api_key" }]),
        models: {
          getProviders: () => builtinProviders(),
          checkAuth: () =>
            Promise.reject(new Error("Must not check access for sign-out")),
          getAuth: () =>
            Promise.reject(new Error("Must not resolve a key for sign-out")),
          login: () => Promise.reject(new Error("unexpected login")),
          logout: () => Promise.reject(new Error("unexpected logout")),
        },
      }),
    async (manager) => {
      const owner = localAccountOwner(manager, () => []);
      assert.deepEqual(
        await owner.access(new AbortController().signal, "saved"),
        [
          {
            providerId: "anthropic",
            providerName: "Anthropic",
            type: "api_key",
            state: "saved",
          },
        ],
      );
    },
  );
});

test("native auth status crosses the service as typed provider state", async () => {
  await withService(
    (args) => {
      assert.deepEqual(args, ["status"]);
      return Promise.resolve({
        kind: "status" as const,
        providers: [
          {
            providerId: "openai",
            providerName: "OpenAI",
            state: "unconfigured" as const,
          },
          {
            providerId: "anthropic",
            providerName: "Anthropic",
            state: "configured" as const,
            type: "api_key" as const,
          },
        ],
      });
    },
    async (manager) => {
      const statuses = await manager.auth(
        { command: "status" },
        { prompt: () => Promise.resolve(""), notify: () => undefined },
      );
      assert.deepEqual(statuses, {
        kind: "status",
        providers: [
          {
            providerId: "openai",
            providerName: "OpenAI",
            state: "unconfigured",
          },
          {
            providerId: "anthropic",
            providerName: "Anthropic",
            state: "configured",
            type: "api_key",
          },
        ],
      });
    },
  );
});

test("cancelling an auth dialog aborts its remote operation and leaves the service alive", async () => {
  const started = Promise.withResolvers<undefined>();
  let providerAborted = false;
  await withService(
    async (_args, options) => {
      const interaction = options?.interaction;
      assert.ok(interaction);
      try {
        await interaction.prompt({ type: "manual_code", message: "Waiting" });
      } finally {
        providerAborted = interaction.signal?.aborted === true;
      }
      return { kind: "completed" as const };
    },
    async (manager) => {
      const abort = new AbortController();
      const operation = manager.auth(
        { command: "login" },
        {
          signal: abort.signal,
          prompt: (request) =>
            new Promise<string>((_resolve, reject) => {
              assert.ok(request.signal);
              request.signal.addEventListener(
                "abort",
                () => {
                  reject(new Error("Cancelled fixture prompt"));
                },
                { once: true },
              );
              started.resolve(undefined);
            }),
          notify: () => undefined,
        },
      );
      const rejected = assert.rejects(operation, /Authentication cancelled/u);
      await started.promise;
      abort.abort();
      await rejected;
      assert.equal(providerAborted, true);
      assert.ok(await manager.status());
    },
  );
});

/**
 * The TUI's in-app /login: the real service runs the real runLocalAuthCli on
 * openPrivateModels with a fixture OAuth provider. No callback listener or
 * provider network transport runs; credential paths are explicitly isolated.
 */
async function inAppOpenAILogin(
  access = openAIAccessToken("fixture-openai-person"),
  failure?: Error,
  tokenRequest?: () => Promise<OAuthCredential>,
) {
  // Never rely on HOME (Bun keeps homedir() fixed): inject explicit paths,
  // and fail if the real default credential or device-id file changes.
  const selected = capturePrivateLocalConfigRoot();
  const home = await mkdtemp(join(tmpdir(), "fungi-in-app-login-"));
  const path = join(home, ".config/fungi/credentials.json");
  const realFiles = [
    selected.credentialPath,
    selected.credentialPath + ".device-id",
  ];
  const before = await Promise.all(realFiles.map(metadata));
  let outcome:
    | Readonly<{ completed: true }>
    | Readonly<{ completed: false; cause: unknown }>
    | undefined;
  try {
    const provider = fixtureChatGPTProvider(access, failure);
    if (tokenRequest !== undefined) {
      assert.ok(provider.auth.oauth);
      provider.auth.oauth = {
        ...provider.auth.oauth,
        async login() {
          await tokenRequest();
          throw new Error("Fixture token request unexpectedly succeeded");
        },
      };
    }
    const runAuth: typeof runLocalAuthCli = async (args, options) =>
      runLocalAuthCli(args, {
        ...options,
        models: await openPrivateModels(path, {
          providers: [provider],
        }),
        getDeviceId: () => createPrivateCredentialStore(path).getDeviceId(),
      });
    await withService(runAuth, async (manager) => {
      outcome = await manager
        .auth(
          { command: "login", provider: "openai", authType: "oauth" },
          {
            prompt: () => Promise.reject(new Error("Fixture must not prompt")),
            notify: () => undefined,
          },
        )
        .then(
          () => ({ completed: true as const }),
          (cause: unknown) => ({ completed: false as const, cause }),
        );
    });
    const stored = await createPrivateCredentialStore(path).read("openai");
    const text = await readIfPresent(path);
    return { outcome, stored, text };
  } finally {
    await rm(home, { recursive: true, force: true });
    // Guard, metadata only: the real files must be exactly as found.
    assert.deepEqual(await Promise.all(realFiles.map(metadata)), before);
  }
}

/** The owned temp credential text, or empty when no login stored one. */
async function readIfPresent(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return "";
    throw cause;
  }
}

/** Size and mtime only; never reads a credential's contents. */
async function metadata(file: string) {
  try {
    const { size, mtimeMs } = await stat(file);
    return { size, mtimeMs };
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return "absent";
    throw cause;
  }
}

test("in-app OpenAI login through the real service stores only the person grant", async () => {
  const { outcome, stored } = await inAppOpenAILogin();
  assert.deepEqual(outcome, { completed: true });
  assert.equal(Object.hasOwn(stored ?? {}, "accountId"), false);
});

test("in-app login with a real grant's claims (no workspace account) is saved by person identity", async () => {
  const { outcome, stored } = await inAppOpenAILogin();
  assert.deepEqual(outcome, { completed: true });
  assert.ok(stored?.type === "oauth");
  assert.equal(Object.hasOwn(stored, "accountId"), false);
});

test("an access token without a subject reaches the dialog as identity-unavailable with claim names only", async () => {
  const values = {
    iss: "https://fixture-issuer.example.test",
    email: "fixture-person@example.test",
    elsewhere: "fixture-account-elsewhere",
    salt: "fixture-user-salt-value",
  };
  const access = new UnsecuredJWT({
    iss: values.iss,
    email: values.email,
    chatgpt_account_id: values.elsewhere,
    "https://api.openai.com/auth": { per_user_salt: values.salt },
  }).encode();
  const { outcome, stored } = await inAppOpenAILogin(access);
  assert.ok(outcome?.completed === false);
  const cause = outcome.cause;
  assert.ok(cause instanceof Error);
  assert.equal(
    cause.message,
    "OpenAI sign-in did not identify the person (identity-unavailable: access_token.sub absent; claims: iss, email, chatgpt_account_id, https://api.openai.com/auth; auth claims: per_user_salt). Nothing was saved.",
  );
  const serialized = JSON.stringify(cause, Object.getOwnPropertyNames(cause));
  for (const value of [...Object.values(values), access])
    assert.equal(serialized.includes(value), false, "a claim value crossed");
  assert.equal(stored, undefined);
});

test("a provider callback-port refusal reaches the dialog without binding a port", async () => {
  const { outcome, stored } = await inAppOpenAILogin(
    openAIAccessToken("fixture-openai-person"),
    new Error("Port 1455 is in use"),
  );
  assert.ok(outcome?.completed === false);
  assert.ok(outcome.cause instanceof Error);
  assert.equal(
    outcome.cause.message,
    "The sign-in callback port is in use, probably by another sign-in or the Codex CLI. Close it and try again.",
  );
  assert.equal(stored, undefined);
});

/** Fake only the provider exchange; the real service keeps its loopback HTTP. */
function fakeOpenAITokenTransport(
  nativeFetch: typeof fetch,
  exchange: (init: Parameters<typeof fetch>[1]) => Promise<Response>,
): typeof fetch {
  return Object.assign(
    (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === "https://auth.openai.com/api/accounts/oauth/token")
        return exchange(init);
      const local = new URL(url);
      assert.equal(local.protocol, "http:");
      assert.equal(local.hostname, "127.0.0.1");
      return nativeFetch(input, init);
    },
    nativeFetch,
  );
}

test("Pi's real token-request refusal crosses auth RPC as status only", async () => {
  registerBunOAuthFlows();
  const oauth = builtinProviders().find((provider) => provider.id === "openai")
    ?.auth.oauth;
  assert.ok(oauth);
  const marker = "fixture-token-response-body-must-not-cross";
  const nativeFetch = globalThis.fetch;
  let requests = 0;
  try {
    globalThis.fetch = fakeOpenAITokenTransport(nativeFetch, (init) => {
      assert.ok(init?.body instanceof URLSearchParams);
      assert.equal(init.body.get("grant_type"), "refresh_token");
      requests++;
      return Promise.resolve(new Response(marker, { status: 403 }));
    });
    // Reach Pi's real token transport inside Local's sign-in execution scope.
    const { outcome, stored } = await inAppOpenAILogin(
      openAIAccessToken("fixture-openai-person"),
      undefined,
      () =>
        oauth.refresh(
          {
            type: "oauth",
            access: openAIAccessToken("fixture-openai-person"),
            refresh: "fixture-refresh",
            expires: 0,
            clientId: "oaiapp_synthetic",
          },
          AbortSignal.timeout(hangLimitMs),
        ),
    );
    assert.ok(outcome?.completed === false);
    const cause = outcome.cause;
    assert.ok(cause instanceof Error && "failure" in cause);
    const serialized = JSON.stringify({
      failure: cause.failure,
      message: cause.message,
      stack: cause.stack,
    });
    assert.equal(serialized.includes(marker), false);
    assert.equal(serialized.includes('"status":403'), true);
    assert.deepEqual(cause.failure, {
      category: "token-exchange-rejected",
      status: 403,
    });
    assert.equal(
      cause.message,
      "The provider refused the sign-in token exchange (HTTP 403).",
    );
    assert.equal(stored, undefined);
    assert.equal(requests, 1);
  } finally {
    globalThis.fetch = nativeFetch;
  }
});

test("an embedded Pi token-error prefix remains unknown and does not expose its suffix", async () => {
  const marker = "fixture-embedded-error-body";
  const { outcome } = await inAppOpenAILogin(
    openAIAccessToken("fixture-openai-person"),
    new Error(
      `Other provider: OpenAI OAuth token request failed (403): ${marker}`,
    ),
  );
  assert.ok(outcome?.completed === false);
  const cause = outcome.cause;
  assert.ok(cause instanceof Error && "failure" in cause);
  assert.deepEqual(cause.failure, {
    category: "unknown",
    errorName: "Error",
  });
  assert.equal(
    cause.message,
    "Local authentication failed (unknown: Error). Nothing was saved.",
  );
  assert.equal(
    JSON.stringify({
      failure: cause.failure,
      message: cause.message,
      stack: cause.stack,
    }).includes(marker),
    false,
  );
});

test("an unreadable successful token answer reaches in-app sign-in as unreadable, not refused", async () => {
  const { outcome, stored } = await inAppOpenAILogin(
    undefined,
    new OAuthTokenRequestFailure("openai", {
      kind: "oauth_http",
      status: 200,
      error: "invalid_response",
    }),
  );
  assert.ok(outcome?.completed === false);
  assert.ok(outcome.cause instanceof Error && "failure" in outcome.cause);
  assert.deepEqual(outcome.cause.failure, {
    category: "token-exchange-invalid-response",
  });
  assert.equal(
    outcome.cause.message,
    "The provider's sign-in answer could not be read. Try signing in again.",
  );
  assert.equal(stored, undefined);
});

test("Pi's Anthropic browser sign-in opens the paste dialog through the service, and a blank paste is a typed failure", async () => {
  // Regression (spore 0.4.0): Pi 1.3's 86-character paste prompt broke the
  // Whistle 60-character title contract, the dialog refused it, and the
  // person saw only "Local authentication failed" with nowhere to paste.
  const credentials = await mkdtemp(join(tmpdir(), "fungi-anthropic-auth-"));
  const host = createWhistleInteractionHost({ title: "Sign in" });
  const session = host.begin();
  const asked: string[] = [];
  const unsubscribe = host.subscribe(() => {
    const pending = host.snapshot().prompt;
    if (pending === undefined || asked.length > pending.sequence) return;
    asked.push(pending.request.message);
    const request = pending.request;
    queueMicrotask(() => {
      host.answer(
        pending.sequence,
        request.type === "choice" ? (request.options[0]?.value ?? "") : "",
      );
    });
  });
  try {
    // Fungi includes no Claude sign-in of its own; Pi's real flow arrives the
    // way a person gets it, through an installed extension.
    await seedLoginExtension(credentials, {
      id: "pi-claude",
      entry: piClaudeLoginsEntry,
      logins: [{ providerId: "anthropic", method: "subscription" }],
    });
    await withService(
      (args, options) =>
        runLocalAuthCli(args, {
          ...options,
          credentialPath: join(credentials, ".config/fungi/credentials.json"),
        }),
      async (manager) => {
        await assert.rejects(
          manager.auth(
            { command: "login", provider: "anthropic", authType: "oauth" },
            authInteractionFor(session.interaction),
          ),
          (cause: unknown) =>
            cause instanceof Error &&
            "failure" in cause &&
            JSON.stringify(cause.failure) ===
              JSON.stringify({ category: "missing-authorization-code" }) &&
            cause.message ===
              "No authorization code was found in what was pasted. Paste the code or the full redirect URL.",
        );
      },
    );
  } finally {
    unsubscribe();
    await rm(credentials, { recursive: true, force: true });
  }
  assert.equal(asked.length, 2);
  assert.equal(asked[1], "Paste the sign-in code or redirect URL");
  assert.ok(host.snapshot().handoff?.url.startsWith("https://claude.ai/"));
});

test("a provider question the person's dialog cannot show is a typed prompt failure", async () => {
  await withService(
    async (_args, options) => {
      const interaction = options?.interaction;
      assert.ok(interaction);
      await interaction.prompt({ type: "text", message: "Fixture question" });
      return { kind: "completed" as const };
    },
    async (manager) => {
      await assert.rejects(
        manager.auth(
          { command: "login", provider: "synthetic" },
          {
            prompt: () =>
              Promise.reject(new Error("fixture-presenter-secret-marker")),
            notify: () => undefined,
          },
        ),
        (cause: unknown) =>
          cause instanceof Error &&
          "failure" in cause &&
          JSON.stringify(cause.failure) ===
            JSON.stringify({ category: "prompt-failed" }) &&
          !cause.message.includes("fixture-presenter-secret-marker"),
      );
    },
  );
});

test("the TUI's /login through the real service sees and signs in an extension's login", async () => {
  const home = await mkdtemp(join(tmpdir(), "fungi-extension-login-rpc-"));
  const path = join(home, ".config/fungi/credentials.json");
  try {
    await seedLoginExtension(home, {
      id: "login-fixture",
      entry: loginExtensionEntry,
      logins: [{ providerId: "fixture", method: "subscription" }],
    });
    const open = () =>
      openPrivateModels(path, { providers: [fixtureProvider()] });
    const runAuth: typeof runLocalAuthCli = async (args, options) =>
      runLocalAuthCli(args, { ...options, models: await open() });
    await withService(runAuth, async (manager) => {
      // The registry the in-app /login lists, then the service signs in.
      const owner = localAccountOwner(manager, async () =>
        (await open()).getProviders(),
      );
      const fixture = (await owner.providers()).find(
        (provider) => provider.id === "fixture",
      );
      assert.deepEqual(
        fixture?.methods.map((method) => `${method.kind}: ${method.label}`),
        [
          "api_key: Fixture API key",
          "subscription: Fixture subscription · from login-fixture",
        ],
      );
      const interaction = {
        prompt: () => Promise.resolve("browser"),
        notify: () => undefined,
      };
      await manager.auth(
        { command: "login", provider: "fixture", authType: "oauth" },
        interaction,
      );
      const status = await manager.auth(
        { command: "status", provider: "fixture" },
        interaction,
      );
      assert.equal(status.kind, "status");
      assert.deepEqual(
        status.providers.map(({ providerId, state }) => [providerId, state]),
        [["fixture", "configured"]],
      );
    });
    const stored = await createPrivateCredentialStore(path).read("fixture");
    assert.ok(stored?.type === "oauth");
    assert.equal(stored.access, "fixture-access");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each([401, 403])(
  "API-key HTTP %i is either refused safely or saved as limited",
  async (status) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status }),
    });
    const original = (await openPrivateModels())
      .getProviders()
      .find((one) => one.id === "openai");
    if (original?.auth.apiKey?.login === undefined)
      throw new Error("Missing fixture key login");
    const provider = {
      ...original,
      baseUrl: server.url.href.replace(/\/$/u, ""),
    };
    const home = await mkdtemp(join(tmpdir(), "fungi-key-permission-"));
    const credentialPath = join(home, "credentials.json");
    const models = await openPrivateModels(credentialPath);
    models.setProvider(provider);
    try {
      await withService(
        (args, options) =>
          runLocalAuthCli(args, { ...options, credentialPath, models }),
        async (manager) => {
          const notices: string[] = [];
          const login = manager.auth(
            { command: "login", provider: "openai", authType: "api_key" },
            {
              prompt: () => Promise.resolve("synthetic-key"),
              notify: (event) => {
                if (event.type === "info") notices.push(event.message);
              },
            },
          );
          if (status === 401) {
            await assert.rejects(
              login,
              /OpenAI rejected this API key \(HTTP 401\)/,
            );
            assert.equal(
              await createPrivateCredentialStore(credentialPath).read("openai"),
              undefined,
            );
          } else {
            await login;
            assert.deepEqual(
              await createPrivateCredentialStore(credentialPath).read("openai"),
              { type: "api_key", key: "synthetic-key" },
            );
            assert.ok(
              notices.some(
                (note) =>
                  note.includes("Limited key") && note.includes("HTTP 403"),
              ),
            );
            assert.equal(notices.join("\n").includes("synthetic-key"), false);
          }
        },
      );
    } finally {
      await server.stop(true);
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.each(["approved", "expired"])(
  "TUI Fungi login carries a real device flow through Pi and the auth RPC (%s)",
  async (outcome) => {
    const home = await mkdtemp(join(tmpdir(), "fungi-tui-device-")),
      credentialPath = join(home, "credentials.json"),
      issuer = "https://hub.test";
    await createPrivateCredentialStore(credentialPath).modify("fungi", () =>
      Promise.resolve({
        type: "oauth",
        access: "",
        refresh: "",
        expires: 0,
        issuer,
        clientId: "fungi-cli",
      }),
    );
    const token = new UnsecuredJWT({
      sub: "user-1",
      "https://fungi.computer/oauth/login": "login-1",
    }).encode();
    const calls: string[] = [];
    const fetch = async (input: string | URL, init?: RequestInit) => {
      const path = new URL(input).pathname;
      calls.push(path);
      const body = new URLSearchParams(await new Response(init?.body).text());
      if (path === "/api/auth/device/code")
        assert.equal(body.get("client_id"), "fungi-device");
      if (path === "/api/auth/oauth2/token")
        assert.equal(
          body.get("grant_type"),
          "urn:ietf:params:oauth:grant-type:device_code",
        );
      if (init?.method === "HEAD") return new Response(null, { status: 200 });
      if (path === "/api/auth/device/code")
        return Response.json({
          device_code: "synthetic-device-secret",
          user_code: "BCDFGHJK",
          verification_uri: issuer + "/device",
          verification_uri_complete: issuer + "/device?user_code=BCDFGHJK",
          expires_in: 600,
          interval: 1,
        });
      if (path === "/api/auth/oauth2/token" && outcome === "expired")
        return Response.json({ error: "expired_token" }, { status: 400 });
      if (path === "/api/auth/oauth2/token")
        return Response.json({
          access_token: token,
          refresh_token: "synthetic-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      if (path === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer,
          authorization_endpoint: issuer + "/api/auth/oauth2/authorize",
          token_endpoint: issuer + "/api/auth/oauth2/token",
          revocation_endpoint: issuer + "/api/auth/oauth2/revoke",
          response_types_supported: ["code"],
        });
      if (path === "/api/v1/teams")
        return Response.json({
          kind: "accepted",
          items: [{ teamId: "team-1", handle: "one", name: "One" }],
          nextCursor: null,
        });
      return new Response(null, { status: 404 });
    };
    const config = { credentialPath, fetch };
    const models = createModels({
      credentials: createFungiAccountCredentialStore(config),
    });
    models.setProvider(
      createProvider({
        id: "fungi",
        models: [],
        auth: {
          oauth: createFungiAccountOAuth({
            ...config,
            browserAvailable: () => false,
          }),
        },
        api: { stream, streamSimple },
      }),
    );
    const controller = new AbortController();
    const events: Parameters<AuthInteraction["notify"]>[0][] = [];
    try {
      await withService(
        (args, options) => runLocalAuthCli(args, { ...options, models }),
        async (manager) => {
          const signingIn = manager.auth(
            { command: "login", provider: "fungi", authType: "oauth" },
            {
              signal: controller.signal,
              prompt: () =>
                Promise.reject(new Error("No browser prompt expected")),
              notify: (event) => {
                events.push(event);
                if (event.type === "auth_url") controller.abort();
              },
            },
          );
          if (outcome === "expired")
            await assert.rejects(signingIn, {
              message:
                "The code expired before it was approved. Run /login again.",
            });
          else await signingIn;
        },
      );
      assert.deepEqual(
        events.filter((event) => event.type === "device_code"),
        [
          {
            type: "device_code",
            userCode: "BCDFGHJK",
            verificationUri: issuer + "/device",
            openBrowserOnConfirm: false,
            expiresInSeconds: 600,
          },
        ],
      );
      assert.equal(
        events.some((event) => event.type === "auth_url"),
        false,
      );
      assert.equal(
        calls.some((path) => path.includes("authorize")),
        false,
      );
      const saved =
        await createPrivateCredentialStore(credentialPath).read("fungi");
      assert.ok(saved?.type === "oauth");
      assert.equal(saved.access, outcome === "expired" ? "" : token);
      assert.equal(
        saved.refresh,
        outcome === "expired" ? "" : "synthetic-refresh",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("refused-subscription metadata survives native RPC and account status", async () => {
  const refused = {
    providerId: "openai",
    providerName: "OpenAI",
    state: "configured",
    type: "oauth",
    reauthenticate: true,
  } as const;
  await withService(
    () => Promise.resolve({ kind: "status", providers: [refused] }),
    async (manager) => {
      const owner = localAccountOwner(manager, () => []);
      const signal = new AbortController().signal;
      assert.deepEqual(await owner.access(signal), [refused]);
      assert.equal(await owner.status(signal), "OpenAI: Sign in again");
    },
  );
});

test("a subscription's last known limits survive native RPC", async () => {
  const limited = {
    providerId: "anthropic",
    providerName: "Claude",
    state: "configured",
    type: "oauth",
    allowance: {
      asOf: 1_793_116_800_000,
      windows: [
        { minutes: 300, usedPercent: 42, resetAt: 1_793_120_400_000 },
        { minutes: 10_080, usedPercent: 13 },
      ],
    },
  } as const;
  await withService(
    () => Promise.resolve({ kind: "status", providers: [limited] }),
    async (manager) => {
      const owner = localAccountOwner(manager, () => []);
      assert.deepEqual(await owner.access(new AbortController().signal), [
        limited,
      ]);
    },
  );
});

test.each([
  {
    reason: "network",
    cause: new TypeError("fixture-private-network"),
    message:
      "The sign-in service couldn't be reached. Check your connection and try again.",
  },
  {
    reason: "timeout",
    cause: new DOMException("fixture-private-timeout", "TimeoutError"),
    message: "Sign-in timed out. Try again.",
  },
])(
  "Pi token $reason crosses sign-in RPC as a safe transport reason",
  async ({ reason, cause, message }) => {
    registerBunOAuthFlows();
    const oauth = builtinProviders().find((one) => one.id === "openai")?.auth
      .oauth;
    assert.ok(oauth);
    const nativeFetch = globalThis.fetch;
    let result: Awaited<ReturnType<typeof inAppOpenAILogin>>;
    try {
      globalThis.fetch = fakeOpenAITokenTransport(nativeFetch, () =>
        Promise.reject(cause),
      );
      result = await inAppOpenAILogin(
        openAIAccessToken("fixture-openai-person"),
        undefined,
        () =>
          oauth.refresh(
            {
              type: "oauth",
              access: openAIAccessToken("fixture-openai-person"),
              refresh: "fixture-refresh",
              expires: 0,
              clientId: "oaiapp_synthetic",
            },
            AbortSignal.timeout(hangLimitMs),
          ),
      );
    } finally {
      globalThis.fetch = nativeFetch;
    }
    const { outcome, stored } = result;
    assert.ok(outcome?.completed === false);
    const error = outcome.cause;
    assert.ok(error instanceof Error && "failure" in error);
    assert.deepEqual(error.failure, {
      category: "token-exchange-unreachable",
      reason,
    });
    assert.equal(error.message, message);
    assert.equal(
      JSON.stringify({
        failure: error.failure,
        message: error.message,
        stack: error.stack,
      }).includes("fixture-private-"),
      false,
    );
    assert.equal(stored, undefined);
  },
);
