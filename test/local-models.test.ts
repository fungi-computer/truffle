import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential, Models } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelScore } from "@fungi.computer/shiitake/model-list";
import { runLocalAuthCli } from "../src/auth-cli.js";
import { fixtureChatGPTProvider } from "./fixture-chatgpt-provider.js";

import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { openPrivateModels, listPrivateModels } from "../src/local-models.js";
import { openAIAccessToken } from "./openai-fixtures.js";

const tokenEndpoint = "https://auth.openai.com/api/accounts/oauth/token";
const nativeFetch = globalThis.fetch;
const temporaryDirectories: string[] = [];

beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), "fungi-model-home-"));
  temporaryDirectories.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  vi.stubEnv("FUNGI_SUBSCRIPTION_KILL", "");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.stubGlobal("fetch", nativeFetch);
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await rm(directory, { recursive: true, force: true });
    }),
  );
});

async function credentialPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fungi-local-openai-"));
  temporaryDirectories.push(directory);
  return join(directory, "credentials.json");
}

function providerId(models: Models): string {
  const provider = models.getProvider("openai");
  if (provider === undefined) throw new Error("OpenAI provider is absent");
  return provider.id;
}

function syntheticAccessToken(): string {
  return openAIAccessToken("synthetic-person");
}

function tokenResponse(): Response {
  return new Response(
    JSON.stringify({
      access_token: syntheticAccessToken(),
      refresh_token: "synthetic-rotated-refresh",
      expires_in: 60 * 60,
      scope: "openid offline_access chatgpt.tokens.use.direct",
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

function syntheticExpiredCredential(): Credential {
  return {
    type: "oauth",
    access: syntheticAccessToken(),
    refresh: "synthetic-expired-refresh",
    expires: 0,
    clientId: "oaiapp_synthetic",
    scopes: ["chatgpt.tokens.use.direct"],
  };
}

describe("private Pi OpenAI composition", () => {
  it("forwards the same owned device ID through login, logout and a new login", async () => {
    const path = await credentialPath();
    const store = createPrivateCredentialStore(path);
    const provider = fixtureChatGPTProvider();
    const oauth = provider.auth.oauth;
    if (oauth === undefined) throw new Error("Fixture OAuth missing");
    const seen: (string | undefined)[] = [];
    const models = await openPrivateModels(path, {
      providers: [
        {
          ...provider,
          auth: {
            oauth: {
              ...oauth,
              login: async (interaction, options) => {
                seen.push(options?.getDeviceId?.());
                return oauth.login(interaction, options);
              },
            },
          },
        },
      ],
    });
    const signIn = () =>
      runLocalAuthCli(
        ["login", "--provider", "openai", "--auth-type", "oauth"],
        {
          models,
          getDeviceId: () => store.getDeviceId(),
          interaction: {
            signal: AbortSignal.timeout(hangLimitMs),
            notify: () => undefined,
            prompt: () => Promise.reject(new Error("Fixture must not prompt")),
          },
        },
      );
    await signIn();
    await runLocalAuthCli(["logout", "--provider", "openai"], { models });
    await signIn();
    expect(seen).toEqual([
      await store.getDeviceId(),
      await store.getDeviceId(),
    ]);
  });
  it("registers Claude Sonnet 5.5 for the Local model picker and execution", async () => {
    const models = await openPrivateModels();
    const selected = models.getModel("anthropic", "claude-sonnet-5-5");
    expect(selected).toMatchObject({
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      api: "anthropic-messages",
      provider: "anthropic",
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      reasoning: true,
    });
    expect(selected?.thinkingLevelMap?.off).toBeNull();
    expect(selected?.compat).toMatchObject({
      forceAdaptiveThinking: true,
      supportsMidConvoEffort: true,
      supportsTemperature: false,
    });
    expect(
      (await listPrivateModels(await credentialPath())).models.find(
        (choice) =>
          choice.providerId === "anthropic" &&
          choice.id === "claude-sonnet-5-5",
      ),
    ).toMatchObject({
      name: "Claude Sonnet 5.5",
      providerName: "Anthropic",
      reasoning: ["low", "medium", "high", "xhigh", "max"],
    });
  });

  it("projects maintained provider identity and auth metadata into choices", async () => {
    const { models: choices } = await listPrivateModels(await credentialPath());
    const releases = choices
      .filter(({ providerId }) => providerId === "openai")
      .map(({ id }) => id);
    expect(releases.slice(0, 4)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
    ]);
    const openai = choices.find(
      ({ providerId, id }) => providerId === "openai" && id === "gpt-5.6-sol",
    );
    expect(openai).toMatchObject({
      providerId: "openai",
      providerName: "OpenAI",
      id: "gpt-5.6-sol",
    });
    expect(openai?.reasoning).not.toContain("off");
    expect(releases).toEqual(
      expect.arrayContaining([
        "gpt-6.3-astra",
        "gpt-6.2-astra",
        "gpt-6.2-sol",
        "gpt-6-astra",
        "gpt-6-sol",
        "gpt-6-luna",
      ]),
    );
    const models = await openPrivateModels();
    expect(models.getProvider("openai")?.auth.oauth).toBeDefined();
    expect(models.getProvider("openai-codex")).toBeUndefined();
    expect(choices.some((choice) => choice.providerId === "openai-codex")).toBe(
      false,
    );
    expect(models.getProvider("openai")?.auth.apiKey).toBeDefined();
  });

  it("offers GPT-6.3 Astra", async () => {
    const found = (await openPrivateModels())
      .getModels("openai")
      .find((entry) => entry.id === "gpt-6.3-astra");
    expect(found?.name).toBe("GPT-6.3 Astra");
  });

  it("offers GPT-6.2 Sol at GPT-6.1 Sol's price and still lists GPT-6.2 Astra", async () => {
    const catalog = (await openPrivateModels()).getModels("openai");
    const model = (id: string) => {
      const found = catalog.find((entry) => entry.id === id);
      if (found === undefined) throw new Error(`Missing ${id}`);
      return found;
    };
    const sol = model("gpt-6.2-sol");
    expect(sol.name).toBe("GPT-6.2 Sol");
    expect(sol.cost).toEqual(model("gpt-6.1-sol").cost);
    expect(sol.contextWindow).toBe(model("gpt-6.1-sol").contextWindow);
    expect(model("gpt-6.2-astra").name).toBe("GPT-6.2 Astra");
  });

  it("offers only the logins Veil's provider policy allows locally", async () => {
    const anthropic = (await openPrivateModels()).getProvider("anthropic");
    // Fungi includes no Claude subscription sign-in: Veil leaves that slot to
    // an installed extension, and the API key stays.
    expect(anthropic?.auth.oauth).toBeUndefined();
    expect(anthropic?.auth.apiKey).toBeDefined();
    expect(anthropic?.getModels().length).toBeGreaterThan(0);
  });

  it("lets Pi refresh an expired credential and persist it for a fresh models instance", async () => {
    const path = await credentialPath();
    const firstModels = await openPrivateModels(path);
    const id = providerId(firstModels);
    await createPrivateCredentialStore(path).modify(id, () =>
      Promise.resolve(syntheticExpiredCredential()),
    );
    let refreshes = 0;
    vi.stubGlobal(
      "fetch",
      (input: string | URL | Request, init: RequestInit | undefined) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url !== tokenEndpoint) {
          return Promise.reject(
            new Error("Unexpected network request in Pi refresh test"),
          );
        }
        refreshes += 1;
        const body = init?.body;
        if (!(body instanceof URLSearchParams)) {
          return Promise.reject(
            new Error("Pi OAuth refresh did not use a form body"),
          );
        }
        expect(body.get("grant_type")).toBe("refresh_token");
        return Promise.resolve(tokenResponse());
      },
    );

    await expect(firstModels.getAuth(id)).resolves.toMatchObject({
      source: "OAuth",
    });
    const restartedModels = await openPrivateModels(path);
    await expect(restartedModels.getAuth(id)).resolves.toMatchObject({
      source: "OAuth",
    });
    expect(refreshes).toBe(1);
  });
});

// These releases have no numeric score on AA Intelligence Index v5.1.1,
// checked 2026-12-24. Older index versions are not comparable with this scale.
const openaiNotIndexed = new Set([
  "chat-latest",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4o",
  "gpt-4o-2024-08-06",
  "gpt-4o-2024-11-20",
  "gpt-4o-mini",
  "gpt-5.1",
  "gpt-5.2",
  "gpt-5.2-pro",
  "gpt-5.3-codex",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.4-pro",
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.6-cyber",
  "gpt-5.6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6.1-sol",
  "gpt-6.2-astra",
  "gpt-daybreak-blue-latest",
  "gpt-daybreak-red-latest",
  // Specialized releases absent from the pinned 2026-12-24 index snapshot;
  // a general model's score does not measure its healthcare/cyber variant.
  "gpt-6-astra-healthcare",
  "gpt-6-cyber",
  "gpt-6.1-sol-healthcare",
  "gpt-6.2-astra-healthcare",
  "gpt-6.2-sol-healthcare",
  "gpt-6-luna-healthcare",
  "gpt-6.1-terra-healthcare",
  "gpt-6.3-astra-healthcare",
]);

it("scores every indexed OpenAI model in the default Local catalog", async () => {
  const choices = (
    await listPrivateModels(await credentialPath())
  ).models.filter((choice) => choice.providerId === "openai");
  expect(choices.length).toBeGreaterThan(0);
  for (const choice of choices) {
    if (openaiNotIndexed.has(choice.id))
      expect(modelScore(choice), choice.id).toBeUndefined();
    else expect(modelScore(choice), choice.id).toBeTypeOf("number");
  }
  expect(
    [...openaiNotIndexed].filter(
      (id) => !choices.some((choice) => choice.id === id),
    ),
  ).toEqual([]);
});

// Public release names, independent of provider aliases and the score table.
const publishedScores = new Map([
  ["Amazon Ergo", 35.1],
  ["Claude Fable 5.2", 61.9],
  ["Claude Haiku 5.5", 34.2],
  ["Claude Opus 5.5", 55.1],
  ["Claude Opus 5.6", 65.2],
  ["Claude Sonnet 5.5", 52.2],
  ["Claude Sonnet 5.6", 59.3],
  ["Command A+", 5.9],
  ["DeepSeek V4.1 Flash 1214", 39.6],
  ["ERNIE 5.5 Flash Preview", 28.9],
  ["Gemini 4 Carbon", 55.3],
  ["Gemini 4 Hydrogen", 50.9],
  ["Gemini 4 Neon", 59.4],
  ["Gemini Helium", 55.3],
  ["GLM-5.3-Flash", 25.9],
  ["GLM-5.4", 37.2],
  ["GPT-6.1 Terra", 47.1],
  ["GPT-6.2 Sol", 53.8],
  ["GPT-6.3 Astra", 61.5],
  ["GPT-6 Luna", 24.4],
  ["Grok 4.7", 34.4],
  ["Inkling 2 Mini", 19.0],
  ["Inkling 2 Small", 27.9],
  ["Kimi K3.1 Pro", 43.2],
  ["Kimi K3.2 Flash", 43.7],
  ["Ling 3.2 Flash", 29.5],
  ["MiMo-V2.6-Pro", 27.5],
  ["MiniMax-M4", 43.4],
  ["Mistral 5 Flash", 36.7],
  ["Mistral 5 Nano", 33.5],
  ["Mistral Large 4", 24.4],
  ["Muse Ember 1.1", 37.4],
  ["Muse Glimmer 1.5", 31.0],
  ["Muse Wonder", 40.3],
  ["Muse Wonder Full", 46.5],
  ["Nemotron 3.5 Super VL", 12.5],
  ["North Mini Code", 3.3],
  ["Qwen4 35B A3B", 24.0],
  ["Qwen4 Max", 39.4],
  ["Beam 1.0", 15.4],
  ["Solar Mini 4.5", 22.8],
  ["Step 5", 36.6],
  ["SubQ Savant 1.5", 37.5],
  ["Tencent Hy4", 32.2],
  ["Tencent Hy4 Flash", 22.3],
]);

it("scores indexed releases across the default Local providers", async () => {
  const { models: choices } = await listPrivateModels(await credentialPath());
  const normalize = (name: string) =>
    name.toLowerCase().replaceAll(/[^a-z0-9+]/gu, "");
  const published = new Map(
    [...publishedScores].map(([name, value]) => [normalize(name), value]),
  );
  let covered = 0;
  for (const choice of choices) {
    const expected = published.get(normalize(choice.name));
    if (expected !== undefined) {
      expect(modelScore(choice), `${choice.providerId}/${choice.id}`).toBe(
        expected,
      );
      covered += 1;
    }
  }
  expect(covered).toBeGreaterThan(0);
});
