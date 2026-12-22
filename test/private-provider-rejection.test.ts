import { normalizeContext } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
  observeProviderStatus,
  type ProviderRejection,
} from "@fungi.computer/mule";
import { expect, it } from "vitest";
import {
  modelFailureMessage,
  modelFailureRetryable,
  observeLocalProviderStatus,
} from "../src/private-provider-rejection.js";
import { openAIAccessToken } from "./openai-fixtures.js";

it.each([
  ["anthropic", "Claude"],
  ["openai", "ChatGPT"],
])(
  "names the %s subscription and local reset time without cross-provider instructions",
  (provider, subscription) => {
    expect(
      modelFailureMessage(provider, {
        rejection: {
          code: "usage-limit-reached",
          resetAt: new Date(2026, 9, 27, 16, 0).getTime(),
        },
      }),
    ).toBe(
      `${provider === "anthropic" ? "Anthropic" : "OpenAI"} usage limit reached on your ${subscription} subscription; resets at 16:00.`,
    );
  },
);

it.each([
  [
    { code: "rate-limit", retryAfterMs: 12000 },
    "Anthropic rate limit reached; try again shortly.",
  ],
  [{ code: "overloaded" }, "Anthropic is overloaded; try again shortly."],
  [
    { code: "usage-limit-reached" },
    "Anthropic usage limit reached on your Claude subscription.",
  ],
  [
    { code: "usage-limit-reached", cause: "quota" },
    "Anthropic usage limit reached.",
  ],
] satisfies [ProviderRejection, string][])(
  "presents typed %j in one plain sentence",
  (rejection, expected) => {
    expect(modelFailureMessage("anthropic", { rejection })).toBe(expected);
  },
);

it("does not infer a provider retry class from assistant error prose", () => {
  expect(
    modelFailureMessage("openai", {
      upstream: fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 service unavailable; retry this request",
      }),
    }),
  ).toBe("OpenAI model request failed; try again.");
});

it("uses typed transport evidence even when Pi did not produce an assistant message", () => {
  expect(
    modelFailureMessage("openai", {
      rejection: { code: "provider_unavailable" },
    }),
  ).toBe("OpenAI is unavailable; try again shortly.");
});

it("keeps the HTTP status in a typed provider unavailability message", () => {
  expect(
    modelFailureMessage("openai", {
      rejection: { code: "provider_unavailable", status: 503 },
    }),
  ).toBe("OpenAI is unavailable (HTTP 503); try again shortly.");
});

const retryCases: {
  rejection: ProviderRejection | undefined;
  expected: boolean;
}[] = [
  { rejection: undefined, expected: false },
  { rejection: { code: "usage-limit-reached" }, expected: false },
  {
    rejection: { code: "usage-limit-reached", cause: "quota" },
    expected: false,
  },
  {
    rejection: { code: "provider_rejected", status: 429 },
    expected: false,
  },
  {
    rejection: { code: "provider_rejected", status: 401 },
    expected: false,
  },
  { rejection: { code: "provider_unavailable" }, expected: true },
  {
    rejection: { code: "provider_unavailable", status: 503 },
    expected: true,
  },
];

it.each(retryCases)(
  "uses typed evidence $rejection for retry=$expected, not the message",
  ({ rejection, expected }) => {
    expect(
      modelFailureRetryable({
        rejection,
        upstream: fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "503 service unavailable; retry this request",
        }),
      }),
    ).toBe(expected);
  },
);

it("keeps cancellation and subscription-turn refusals terminal despite transient transport evidence", () => {
  expect(
    modelFailureRetryable({
      rejection: { code: "provider_unavailable" },
      upstream: fauxAssistantMessage("", { stopReason: "aborted" }),
    }),
  ).toBe(false);
  expect(
    modelFailureRetryable({
      rejection: { code: "provider_unavailable" },
      refusal: { category: "refresh_failed", message: "Sign in again" },
    }),
  ).toBe(false);
});

it.each([401, 403])(
  "a real Pi OpenAI HTTP %i failure reports provider_rejected with its status only",
  async (status) => {
    const observer = observeProviderStatus({
      fetch: Object.assign(
        () =>
          Promise.resolve(
            Response.json(
              { error: { message: "fixture-provider-body-must-not-surface" } },
              { status },
            ),
          ),
        globalThis.fetch,
      ),
    });
    const provider = openaiProvider();
    const model = provider.getModels().find(({ id }) => id === "gpt-6-sol");
    if (model === undefined) throw new Error("Fixture model missing");
    const upstream = await provider
      .streamSimple(
        model,
        normalizeContext({
          messages: [{ role: "user", content: "Fixture only", timestamp: 0 }],
        }),
        {
          apiKey: openAIAccessToken("fixture-openai-person"),
          fetch: observer.fetch,
          transport: "sse",
          maxRetries: 0,
        },
      )
      .result();
    expect(upstream.stopReason).toBe("error");
    const message = modelFailureMessage("openai", {
      upstream,
      rejection: observer.rejection(),
    });
    expect(message).toBe(
      `OpenAI rejected the request (HTTP ${String(status)}); check your sign-in or choose another model.`,
    );
    expect(message.includes("fixture-provider-body")).toBe(false);
  },
);

it("a successful status is not a rejection", async () => {
  const observer = observeProviderStatus({
    fetch: Object.assign(
      () => Promise.resolve(new Response("ok", { status: 200 })),
      globalThis.fetch,
    ),
  });
  await observer.fetch("https://api.openai.com/v1/responses");
  expect(observer.rejection()).toBeUndefined();
});

it.each([
  ["ENOTFOUND", "DNS lookup failed"],
  ["EAI_AGAIN", "DNS lookup failed"],
  ["ENETUNREACH", "this machine has no network route"],
  ["ECONNREFUSED", "the connection was refused"],
  ["ConnectionRefused", "the connection was refused"],
])(
  "a real %s transport failure names its local cause and never retries",
  async (code, reason) => {
    const failure = Object.assign(
      new Error("synthetic secret must not surface"),
      { code },
    );
    const observer = observeLocalProviderStatus({
      fetch: Object.assign(
        () => Promise.reject(new TypeError("fetch failed", { cause: failure })),
        globalThis.fetch,
      ),
    });
    await expect(
      observer.fetch("https://api.openai.com/v1/models"),
    ).rejects.toThrow("fetch failed");
    const evidence = {
      rejection: observer.rejection(),
      network: observer.networkFailure(),
    };
    expect(modelFailureMessage("openai", evidence)).toBe(
      `Could not reach OpenAI: ${reason}. Check this machine's connection settings.`,
    );
    expect(modelFailureRetryable(evidence)).toBe(false);
  },
);

it("shows the Hub's own sentence for a failed call that cost credit, or may have", async () => {
  const answer = (code: string, message: string) => () =>
    Promise.resolve(
      Response.json({ error: { code, message } }, { status: 424 }),
    );
  const read = async (fetch: () => Promise<Response>) => {
    const provider = observeLocalProviderStatus({
      fetch: Object.assign(fetch, globalThis.fetch),
    });
    await provider.fetch("https://hub.test/v1/chat/completions");
    const failure = {
      rejection: provider.rejection(),
      cost: provider.callCost(),
    };
    expect(modelFailureRetryable(failure)).toBe(false);
    return modelFailureMessage("fungi", failure);
  };
  for (const code of ["usage_unknown", "failed_and_charged"])
    expect(await read(answer(code, "The model broke off."))).toBe(
      "The model broke off.",
    );
  expect(await read(answer("other", "Provider words."))).toContain(
    "rejected the request (HTTP 424)",
  );
});
