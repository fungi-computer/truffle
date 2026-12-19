import { PassThrough } from "node:stream";
import type {
  ApiKeyCredential,
  AuthInteraction,
  Models,
  OAuthCredential,
  Provider,
} from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { localLoginProviders } from "../src/local-login.js";
import { openPrivateModels } from "../src/local-models.js";

import {
  runLocalAuthCli,
  verifyLocalProviderApiKey,
  type LocalAuthCliOptions,
} from "../src/auth-cli.js";

beforeEach(() =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
  ),
);
afterEach(() => vi.unstubAllGlobals());

type AuthModels = Pick<
  Models,
  "checkAuth" | "getAuth" | "getProviders" | "login" | "logout"
>;

function outputHarness() {
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  return { output, text: () => text };
}

function oauthCredential(): OAuthCredential {
  return {
    access: "synthetic-access",
    expires: 0,
    refresh: "synthetic-refresh",
    type: "oauth",
  };
}

function apiKeyCredential(): ApiKeyCredential {
  return { key: "synthetic-api-key", type: "api_key" };
}

const noAuth = () => Promise.resolve(undefined);

function provider(id: string, auth: Provider["auth"], name = id): Provider {
  const faux = fauxProvider({ provider: id });
  return { ...faux.provider, name, auth };
}

function options(
  models: AuthModels,
  interaction?: AuthInteraction,
): LocalAuthCliOptions {
  const harness = outputHarness();
  return interaction === undefined
    ? { models, output: harness.output }
    : { models, output: harness.output, interaction };
}

describe("Local auth CLI", () => {
  describe("API key prompt", () => {
    function keyLogin(answer: string) {
      const stored: ApiKeyCredential[] = [];
      const providerLogin = vi.fn(
        async (auth: AuthInteraction): Promise<ApiKeyCredential> => {
          const key = await auth.prompt({
            type: "secret",
            message: "Enter OpenAI API key",
          });
          return { key, type: "api_key" };
        },
      );
      const login = vi.fn<AuthModels["login"]>(async (_id, _type, auth) => {
        const credential = await providerLogin(auth);
        stored.push(credential);
        return credential;
      });
      const notices: string[] = [];
      const interaction: AuthInteraction = {
        prompt: vi.fn(() => Promise.resolve(answer)),
        notify: vi.fn((event: Parameters<AuthInteraction["notify"]>[0]) => {
          if (event.type === "info") notices.push(event.message);
        }),
      };
      const models: AuthModels = {
        getAuth: () => Promise.resolve(undefined),
        getProviders: () => [
          provider("openai", {
            apiKey: {
              name: "OpenAI API key",
              login: providerLogin,
              resolve: noAuth,
            },
          }),
        ],
        checkAuth: vi.fn(),
        login,
        logout: vi.fn(),
      };
      const run = runLocalAuthCli(
        ["login", "--provider", "openai", "--auth-type", "api_key"],
        options(models, interaction),
      );
      return { run, stored, notices };
    }

    it.each(["", "   ", "\t\n"])(
      "refuses a blank API key (%j) with No key entered and stores nothing",
      async (blank) => {
        const { run, stored, notices } = keyLogin(blank);
        await expect(run).rejects.toThrow("No key entered");
        expect(stored).toEqual([]);
        expect(notices.join("\n")).not.toContain("login complete");
        expect(notices.join("\n")).not.toContain("fungi login");
      },
    );

    it("refuses HTTP 401 before saving and caps re-prompts", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(new Response(null, { status: 401 }))),
      );
      const { run, stored, notices } = keyLogin("synthetic-invalid-key");
      await expect(run).rejects.toThrow("rejected this API key");
      expect(stored).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(notices.join("\n")).toContain(
        "Paste a different key, or press Esc to go back.",
      );
      expect(notices.join("\n")).not.toContain("fungi login");
      expect(notices.join("\n")).not.toContain("synthetic-invalid-key");
      expect(notices.join("\n")).not.toContain("login complete");
    });
    it("saves an HTTP 403 restricted key with one limited-key note and no verification claim", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(new Response(null, { status: 403 }))),
      );
      const { run, stored, notices } = keyLogin("synthetic-limited-key");
      await run;
      expect(stored).toEqual([
        { type: "api_key", key: "synthetic-limited-key" },
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(notices.join("\n")).toContain("Limited key");
      expect(notices.join("\n")).toContain("HTTP 403");
      expect(notices.join("\n")).not.toContain("rejected");
      expect(notices.join("\n")).not.toContain("API key verified");
      expect(notices.join("\n")).not.toContain("synthetic-limited-key");
    });

    it("still completes with a non-empty API key", async () => {
      const { run, stored, notices } = keyLogin("synthetic-api-key");
      await run;
      expect(stored).toEqual([{ key: "synthetic-api-key", type: "api_key" }]);
      expect(notices.join("\n")).toContain("login complete");
    });
  });

  it("selects among actual providers and dispatches API-key login", async () => {
    const providerLogin = vi.fn(() => Promise.resolve(apiKeyCredential()));
    const providers = [
      provider("ambient", {
        apiKey: { name: "Ambient credentials", resolve: noAuth },
      }),
      provider(
        "synthetic",
        {
          apiKey: {
            name: "Synthetic API key",
            login: providerLogin,
            resolve: noAuth,
          },
        },
        "Synthetic",
      ),
    ];
    const prompts: string[] = [];
    const interaction: AuthInteraction = {
      prompt: vi.fn((prompt: Parameters<AuthInteraction["prompt"]>[0]) => {
        prompts.push(prompt.type);
        if (prompt.type !== "select")
          throw new Error("unexpected secret prompt");
        return Promise.resolve(
          prompt.options.find((option) => option.id === "synthetic")?.id ??
            "api_key",
        );
      }),
      notify: vi.fn(),
    };
    const login = vi.fn((...args: Parameters<Models["login"]>) => {
      void args;
      return providerLogin();
    });
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => providers,
      checkAuth: vi.fn(),
      login,
      logout: vi.fn(),
    };

    await runLocalAuthCli(["login"], options(models, interaction));

    expect(prompts).toEqual(["select"]);
    expect(login).toHaveBeenCalledOnce();
    expect(login.mock.calls[0]?.[0]).toBe("synthetic");
    expect(login.mock.calls[0]?.[1]).toBe("api_key");
  });

  it("dispatches an explicitly selected Pi OAuth method and accepts device-code spelling", async () => {
    const providerLogin = vi.fn(
      async (auth: AuthInteraction): Promise<OAuthCredential> => {
        await expect(
          auth.prompt({
            message: "Choose OAuth method",
            options: [
              { id: "browser", label: "Browser" },
              { id: "device_code", label: "Device code" },
            ],
            type: "select",
          }),
        ).resolves.toBe("device_code");
        await expect(
          auth.prompt({
            message: "Choose account",
            options: [{ id: "account-a", label: "Account A" }],
            type: "select",
          }),
        ).resolves.toBe("account-a");
        return oauthCredential();
      },
    );
    const login = vi.fn<AuthModels["login"]>((_id, _type, auth) =>
      providerLogin(auth),
    );
    const interaction: AuthInteraction = {
      prompt: vi.fn((prompt: Parameters<AuthInteraction["prompt"]>[0]) => {
        if (prompt.type !== "select") throw new Error("unexpected text prompt");
        const option = prompt.options[0];
        if (option === undefined) throw new Error("no synthetic prompt choice");
        return Promise.resolve(option.id);
      }),
      notify: vi.fn(),
    };
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("openai", {
          oauth: {
            name: "OpenAI",
            login: providerLogin,
            refresh: vi.fn(),
            toAuth: vi.fn(),
          },
        }),
      ],
      checkAuth: vi.fn(),
      login,
      logout: vi.fn(),
    };

    await runLocalAuthCli(
      [
        "login",
        "--provider",
        "openai",
        "--auth-type",
        "oauth",
        "--method",
        "device-code",
      ],
      options(models, interaction),
    );

    expect(login).toHaveBeenCalledWith(
      "openai",
      "oauth",
      expect.any(Object),
      expect.any(Object),
    );
    expect(login.mock.calls[0]?.[3]?.getDeviceId).toBeTypeOf("function");
    expect(login.mock.calls[0]?.[3]?.agentName).toBe("Shiitake");
  });

  describe("over SSH, where a browser redirect cannot arrive", () => {
    const choices = [
      { id: "browser", label: "Browser login (default)" },
      { id: "copy_code", label: "Copy code login (headless)" },
    ];
    /** One OAuth login whose first choice is `firstChoice`; reports what it was given. */
    async function sshLogin(
      firstChoice: readonly { id: string; label: string }[],
      args: readonly string[],
      answer = "browser",
    ) {
      vi.stubEnv("SSH_CONNECTION", "192.168.5.2 50000 192.168.5.15 22");
      const chosen: string[] = [];
      const asked: unknown[] = [];
      const providerLogin = vi.fn(
        async (auth: AuthInteraction): Promise<OAuthCredential> => {
          chosen.push(
            await auth.prompt({
              message: "Select login method:",
              options: [...firstChoice],
              type: "select",
            }),
          );
          return oauthCredential();
        },
      );
      const models: AuthModels = {
        getAuth: () => Promise.resolve(undefined),
        getProviders: () => [
          provider("fixture", {
            oauth: {
              name: "Fixture",
              login: providerLogin,
              refresh: vi.fn(),
              toAuth: vi.fn(),
            },
          }),
        ],
        checkAuth: vi.fn(),
        login: vi.fn<AuthModels["login"]>((_id, _type, auth) =>
          providerLogin(auth),
        ),
        logout: vi.fn(),
      };
      await runLocalAuthCli(
        ["login", "--provider", "fixture", "--auth-type", "oauth", ...args],
        options(models, {
          prompt: (prompt) => {
            asked.push(prompt);
            return Promise.resolve(answer);
          },
          notify: vi.fn(),
        }),
      );
      return { chosen, asked };
    }
    it("picks copy-code for any provider whose first choice offers it", async () => {
      try {
        const { chosen, asked } = await sshLogin(choices, []);
        expect(chosen).toEqual(["copy_code"]);
        expect(asked).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("lets --method choose a different one", async () => {
      try {
        const { chosen, asked } = await sshLogin(choices, [
          "--method",
          "browser",
        ]);
        expect(chosen).toEqual(["browser"]);
        expect(asked).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("asks as usual when the first choice has no copy-code method", async () => {
      try {
        const { chosen, asked } = await sshLogin(
          [
            { id: "browser", label: "Browser login" },
            { id: "device_code", label: "Device code" },
          ],
          [],
          "device_code",
        );
        expect(chosen).toEqual(["device_code"]);
        expect(asked).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("stamps the resolved provider's display name onto an auth_url notice", async () => {
    const notified: unknown[] = [];
    const providerLogin = vi.fn((auth: AuthInteraction) => {
      auth.notify({ type: "auth_url", url: "https://example.com/authorize" });
      return Promise.resolve(oauthCredential());
    });
    const login = vi.fn<AuthModels["login"]>((_id, _type, auth) =>
      providerLogin(auth),
    );
    const interaction: AuthInteraction = {
      prompt: vi.fn(() => Promise.reject(new Error("no prompt expected"))),
      notify: vi.fn((event) => {
        notified.push(event);
      }),
    };
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider(
          "openai",
          {
            oauth: {
              name: "OpenAI (ChatGPT subscription)",
              login: providerLogin,
              refresh: vi.fn(),
              toAuth: vi.fn(),
            },
          },
          "OpenAI",
        ),
      ],
      checkAuth: vi.fn(),
      login,
      logout: vi.fn(),
    };

    await runLocalAuthCli(
      ["login", "--provider", "openai", "--auth-type", "oauth"],
      options(models, interaction),
    );

    // The provider's own oauth.login() only ever hands this one auth_url
    // event to interaction.notify(); `login()` must augment it with the
    // provider's display name before it reaches the caller's interaction.
    expect(notified[0]).toEqual({
      type: "auth_url",
      url: "https://example.com/authorize",
      providerLabel: "ChatGPT for Shiitake",
    });
  });

  it("reports ambient-only API-key providers without attempting a login", async () => {
    const harness = outputHarness();
    const login = vi.fn();
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("ambient", {
          apiKey: { name: "Environment", resolve: noAuth },
        }),
      ],
      checkAuth: vi.fn(),
      login,
      logout: vi.fn(),
    };

    await expect(
      runLocalAuthCli(
        ["login", "--provider", "ambient", "--auth-type", "api_key"],
        { models, output: harness.output },
      ),
    ).rejects.toThrow("No credential was changed");
    expect(login).not.toHaveBeenCalled();
    expect(harness.text()).toContain("ambient credentials");
    expect(harness.text()).toContain("No credential was changed");
  });

  it("enumerates safe checkAuth metadata for every provider", async () => {
    const harness = outputHarness();
    const checkAuth = vi.fn((id: string) =>
      Promise.resolve(
        id === "ready"
          ? { type: "oauth" as const, source: "OAuth" }
          : undefined,
      ),
    );
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("ready", {
          oauth: {
            name: "Ready",
            login: () => Promise.resolve(oauthCredential()),
            refresh: vi.fn(),
            toAuth: vi.fn(),
          },
        }),
        provider("missing", {
          apiKey: { name: "Missing", resolve: noAuth },
        }),
      ],
      checkAuth,
      login: vi.fn(),
      logout: vi.fn(),
    };

    const statuses = await runLocalAuthCli(["status"], {
      models,
      output: harness.output,
    });

    expect(checkAuth).toHaveBeenCalledTimes(2);
    expect(statuses).toEqual({
      kind: "status",
      providers: [
        {
          providerId: "ready",
          providerName: "ready",
          state: "configured",
          type: "oauth",
        },
        {
          providerId: "missing",
          providerName: "missing",
          state: "unconfigured",
        },
      ],
    });
    // Signed-in providers are listed; the rest collapse into one summary.
    expect(harness.text()).toContain("ready: signed in (subscription)");
    expect(harness.text()).toContain("1 other providers available");
    expect(harness.text()).not.toContain("missing");
    expect(harness.text()).not.toContain("OAuth");
  });

  it("logs out only of a signed-in provider, and says so when there is none", async () => {
    const harness = outputHarness();
    const logout = vi.fn(() => Promise.resolve());
    const prompted = vi.fn();
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("first", { apiKey: { name: "First", resolve: noAuth } }),
        provider("second", { apiKey: { name: "Second", resolve: noAuth } }),
      ],
      checkAuth: vi.fn(() => Promise.resolve(undefined)),
      login: vi.fn(),
      logout,
    };
    await runLocalAuthCli(["logout"], {
      models,
      output: harness.output,
      interaction: { prompt: prompted, notify: vi.fn() },
    });
    expect(prompted).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
    const offered: string[] = [];
    await runLocalAuthCli(["logout"], {
      models,
      saved: () => Promise.resolve([{ providerId: "second", type: "api_key" }]),
      output: harness.output,
      interaction: {
        prompt: (prompt) => {
          if (prompt.type === "select")
            offered.push(...prompt.options.map((option) => option.id));
          return Promise.resolve("second");
        },
        notify: vi.fn(),
      },
    });
    expect(offered).toEqual(["second"]);
    expect(logout).toHaveBeenCalledWith("second", expect.any(Object));
  });

  it("names the available providers when --provider is not one of them", async () => {
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("first", { apiKey: { name: "First", resolve: noAuth } }),
        provider("second", { apiKey: { name: "Second", resolve: noAuth } }),
      ],
      checkAuth: vi.fn(() => Promise.resolve(undefined)),
      login: vi.fn(),
      logout: vi.fn(),
    };
    const failure =
      /There is no provider named "nonesuch"\. Choose one of: first, second\./;

    await expect(
      runLocalAuthCli(["login", "--provider", "nonesuch"], options(models)),
    ).rejects.toThrow(failure);
    await expect(
      runLocalAuthCli(["status", "--provider", "nonesuch"], options(models)),
    ).rejects.toThrow(failure);
  });

  it("limits status to an explicitly selected provider", async () => {
    const checkAuth = vi.fn(() => Promise.resolve(undefined));
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("first", {
          apiKey: { name: "First", resolve: noAuth },
        }),
        provider("second", {
          apiKey: { name: "Second", resolve: noAuth },
        }),
      ],
      checkAuth,
      login: vi.fn(),
      logout: vi.fn(),
    };

    await runLocalAuthCli(["status", "--provider", "second"], {
      models,
      output: new PassThrough(),
    });

    expect(checkAuth).toHaveBeenCalledOnce();
    expect(checkAuth).toHaveBeenCalledWith("second", expect.any(Object));
  });

  it("cancels a superseded provider prompt without cancelling the login", async () => {
    const promptController = new AbortController();
    const promptStarted = Promise.withResolvers<undefined>();
    const cancelled = new Error("callback completed");
    const notify = vi.fn();
    const interaction: AuthInteraction = {
      prompt: (prompt) => {
        promptStarted.resolve(undefined);
        return new Promise<string>((_resolve, reject) => {
          const signal = prompt.signal;
          if (signal === undefined) throw new Error("Missing prompt signal");
          if (signal.aborted) reject(cancelled);
          else
            signal.addEventListener(
              "abort",
              () => {
                reject(cancelled);
              },
              {
                once: true,
              },
            );
        });
      },
      notify,
    };
    const login: AuthModels["login"] = async (_provider, _type, supplied) => {
      const pending = supplied.prompt({
        type: "manual_code",
        message: "Paste the callback code",
        signal: promptController.signal,
      });
      const rejected = expect(pending).rejects.toBe(cancelled);
      await promptStarted.promise;
      promptController.abort(cancelled);
      await rejected;
      expect(supplied.signal?.aborted).toBe(false);
      return oauthCredential();
    };
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("synthetic", {
          oauth: {
            name: "Synthetic OAuth",
            login: () => Promise.resolve(oauthCredential()),
            refresh: vi.fn(),
            toAuth: vi.fn(),
          },
        }),
      ],
      checkAuth: vi.fn(),
      login,
      logout: vi.fn(),
    };
    await runLocalAuthCli(
      ["login", "--provider", "synthetic", "--auth-type", "oauth"],
      options(models, interaction),
    );
    expect(notify).toHaveBeenCalledWith({
      type: "info",
      message: "synthetic login complete.",
    });
  });

  it("honors cancellation and removes signal listeners", async () => {
    const cancelled = new Error("cancelled");
    const listeners = new Map<string, () => void>();
    const signals = {
      once: (name: NodeJS.Signals, listener: () => void) =>
        listeners.set(name, listener),
      removeListener: (name: NodeJS.Signals) => listeners.delete(name),
    };
    const interaction: AuthInteraction = {
      prompt: vi.fn(
        (prompt: Parameters<AuthInteraction["prompt"]>[0]) =>
          new Promise<string>((_resolve, reject) => {
            const signal = prompt.signal;
            if (signal?.aborted) {
              reject(cancelled);
              return;
            }
            signal?.addEventListener(
              "abort",
              () => {
                reject(cancelled);
              },
              { once: true },
            );
          }),
      ),
      notify: vi.fn(),
    };
    const models: AuthModels = {
      getAuth: () => Promise.resolve(undefined),
      getProviders: () => [
        provider("synthetic", {
          apiKey: {
            name: "Synthetic",
            login: () => Promise.resolve(apiKeyCredential()),
            resolve: noAuth,
          },
        }),
      ],
      checkAuth: vi.fn(),
      login: vi.fn(),
      logout: vi.fn(),
    };
    const completion = runLocalAuthCli(["login"], {
      ...options(models, interaction),
      signals,
    });
    listeners.get("SIGTERM")?.();
    await expect(completion).rejects.toMatchObject({
      name: "AbortError",
      message: "Sign-in cancelled. Run fungi login to try again.",
      cause: cancelled,
    });
    await expect(completion).rejects.toSatisfy(
      (cause: unknown) => cause instanceof Error && cause.cause === cancelled,
    );
    expect(listeners.size).toBe(0);
  });
});

it("CLI offers OpenAI methods in the same registry order as /login", async () => {
  const providers = (await openPrivateModels())
    .getProviders()
    .filter((one) => one.id === "openai");
  const [entry] = localLoginProviders(providers);
  expect(entry?.methods.map((method) => method.kind)).toEqual([
    "api_key",
    "subscription",
  ]);
  const prompts: unknown[] = [];
  const models: AuthModels = {
    getAuth: () => Promise.resolve(undefined),
    getProviders: () => providers,
    checkAuth: noAuth,
    login: () => Promise.resolve(apiKeyCredential()),
    logout: () => Promise.resolve(),
  };
  await runLocalAuthCli(
    ["login", "--provider", "openai"],
    options(models, {
      prompt: (prompt) => {
        prompts.push(prompt);
        return Promise.resolve("api_key");
      },
      notify: () => undefined,
    }),
  );
  expect(prompts).toEqual([
    expect.objectContaining({
      type: "select",
      options: entry?.methods.map((method) => ({
        id: method.kind === "subscription" ? "oauth" : "api_key",
        label: method.label,
      })),
    }),
  ]);
});

for (const actual of [openaiProvider(), anthropicProvider()]) {
  for (const proxy of [false, true]) {
    it(`verifies ${actual.id} against its maintained catalog path (proxy=${String(proxy)})`, async () => {
      const registered = proxy
        ? { ...actual, baseUrl: `https://gateway.invalid/${actual.id}/` }
        : actual;
      const models: AuthModels = {
        getProviders: () => [registered],
        getAuth: () => Promise.resolve({ auth: { apiKey: "synthetic-key" } }),
        checkAuth: vi.fn(),
        login: vi.fn(),
        logout: vi.fn(),
      };
      await verifyLocalProviderApiKey(models, registered.id);
      const call = vi.mocked(fetch).mock.calls[0];
      const input = call?.[0];
      const url =
        input instanceof Request
          ? input.url
          : input instanceof URL
            ? input.href
            : input;
      expect(url).toBe(
        proxy
          ? `https://gateway.invalid/${actual.id}/${actual.id === "anthropic" ? "v1/" : ""}models`
          : `https://api.${actual.id}.com/v1/models`,
      );
      expect(call?.[1]?.headers).toEqual(
        actual.id === "anthropic"
          ? { "x-api-key": "synthetic-key", "anthropic-version": "2023-06-01" }
          : { Authorization: "Bearer synthetic-key" },
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }
}

it("cancels the saved-key verification when its view closes", async () => {
  const controller = new AbortController(),
    entered = Promise.withResolvers<undefined>();
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null)
        throw new Error("Verification did not forward its signal");
      entered.resolve(undefined);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            const cause: unknown = signal.reason;
            reject(
              cause instanceof Error
                ? cause
                : new Error("Verification aborted"),
            );
          },
          { once: true },
        );
      });
    }),
  );
  const models: AuthModels = {
    getProviders: () => [openaiProvider()],
    getAuth: () => Promise.resolve({ auth: { apiKey: "synthetic-key" } }),
    checkAuth: vi.fn(),
    login: vi.fn(),
    logout: vi.fn(),
  };
  const pending = verifyLocalProviderApiKey(
    models,
    "openai",
    controller.signal,
  );
  await entered.promise;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("status in a TUI pane names /login instead of a shell command", async () => {
  const harness = outputHarness();
  await runLocalAuthCli(["status"], {
    output: harness.output,
    inPane: true,
    models: {
      getProviders: () => [],
      getAuth: noAuth,
      checkAuth: noAuth,
      login: vi.fn(),
      logout: vi.fn(),
    },
  });
  expect(harness.text()).toContain("No model connected. Use /login.");
  expect(harness.text()).not.toContain("fungi login");
});

for (const [key, status, expected] of [
  [undefined, 200, "No OpenAI API key could be resolved."],
  ["  ", 200, "No OpenAI API key could be resolved."],
  ["fixture", 401, "OpenAI rejected this API key (HTTP 401)."],
  ["fixture", 403, "Limited API key"],
  ["fixture", 503, "OpenAI could not check the API key (HTTP 503)."],
  ["fixture", 200, "signed in (API key)"],
] as const) {
  it(`status checks the effective OpenAI key before reporting ${expected} (${String(key?.length)})`, async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }));
    const harness = outputHarness();
    const models: AuthModels = {
      getProviders: () => [openaiProvider()],
      getAuth: () =>
        Promise.resolve(
          key === undefined ? undefined : { auth: { apiKey: key } },
        ),
      checkAuth: () => Promise.resolve({ type: "api_key" }),
      login: vi.fn(),
      logout: vi.fn(),
    };
    const result = await runLocalAuthCli(["status"], {
      models,
      output: harness.output,
    });
    expect(harness.text()).toContain(expected);
    expect(harness.text()).not.toContain("fixture");
    expect(harness.text().includes("signed in (API key)")).toBe(
      Boolean(key?.trim()) && status === 200,
    );
    expect(fetch).toHaveBeenCalledTimes(key?.trim() ? 1 : 0);
    expect(result).toMatchObject({
      providers: [
        key?.trim() && (status === 200 || status === 403)
          ? { state: "configured", verified: status === 200 }
          : { state: "unconfigured" },
      ],
    });
  });
}

it("status keeps other providers visible when a key is refused", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
  const harness = outputHarness();
  const models: AuthModels = {
    getProviders: () => [
      openaiProvider(),
      provider("other", { apiKey: { name: "Other", resolve: noAuth } }),
      provider("empty", { apiKey: { name: "Empty", resolve: noAuth } }),
    ],
    getAuth: (id) =>
      Promise.resolve(
        id === "empty" ? undefined : { auth: { apiKey: "fixture" } },
      ),
    checkAuth: () => Promise.resolve({ type: "api_key" }),
    login: vi.fn(),
    logout: vi.fn(),
  };
  await runLocalAuthCli(["status"], { models, output: harness.output });
  expect(harness.text()).toContain("OpenAI rejected this API key (HTTP 401).");
  expect(harness.text()).toContain("other: API key configured");
  expect(harness.text()).toContain("empty: No API key could be resolved.");
  expect(harness.text()).not.toContain("signed in (API key)");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("offers saved credentials for removal without resolving or verifying them", async () => {
  const harness = outputHarness();
  const models: AuthModels = {
    getProviders: () => [
      openaiProvider(),
      provider("ambient", { apiKey: { name: "Ambient", resolve: noAuth } }),
    ],
    getAuth: vi.fn(),
    checkAuth: vi.fn((id: string) =>
      Promise.resolve(
        id === "ambient" ? { type: "api_key" as const } : undefined,
      ),
    ),
    login: vi.fn(),
    logout: vi.fn(),
  };
  const saved = () =>
    Promise.resolve([
      { providerId: "openai", type: "api_key" },
      { providerId: "removed-extension", type: "oauth" },
    ] as const);
  const offered: string[] = [];
  await runLocalAuthCli(["logout"], {
    models,
    saved,
    output: harness.output,
    interaction: {
      prompt: (request) => {
        if (request.type === "select")
          offered.push(...request.options.map((option) => option.id));
        return Promise.resolve("removed-extension");
      },
      notify: vi.fn(),
    },
  });
  expect(offered).toEqual(["openai", "removed-extension"]);
  expect(models.logout).toHaveBeenCalledWith(
    "removed-extension",
    expect.any(Object),
  );
  expect(models.checkAuth).not.toHaveBeenCalled();
  expect(models.getAuth).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
