import { expect, it } from "vitest";

import { readProviderAllowance } from "../src/provider-allowance.js";
import { observeLocalProviderStatus } from "../src/private-provider-rejection.js";

// The shape Claude's answers carry; the values are made up.
const claude = {
  "anthropic-ratelimit-unified-status": "allowed",
  "anthropic-ratelimit-unified-5h-utilization": "0.42",
  "anthropic-ratelimit-unified-5h-reset": "1793116800",
  "anthropic-ratelimit-unified-7d-utilization": "0.13",
  "anthropic-ratelimit-unified-7d-reset": "1793548800",
};
// The shape OpenAI's open-source Codex client reads; the values are made up.
const codex = {
  "x-codex-primary-used-percent": "12.5",
  "x-codex-primary-window-minutes": "300",
  "x-codex-primary-reset-at": "1793116800",
  "x-codex-secondary-used-percent": "40",
  "x-codex-secondary-window-minutes": "10080",
  "x-codex-secondary-reset-at": "1793548800",
};

it.each([
  { name: "Claude", headers: claude, used: [42, 13] },
  { name: "Codex", headers: codex, used: [12.5, 40] },
])("reads both limits from a $name answer", ({ headers, used }) => {
  expect(readProviderAllowance(new Headers(headers))).toEqual([
    { minutes: 300, usedPercent: used[0], resetAt: 1_793_116_800_000 },
    { minutes: 10_080, usedPercent: used[1], resetAt: 1_793_548_800_000 },
  ]);
});

it.each([
  ["no headers", {}],
  ["a refusal's status alone", { "anthropic-ratelimit-unified-status": "x" }],
  ["words", { "anthropic-ratelimit-unified-5h-utilization": "most" }],
  ["an empty value", { "anthropic-ratelimit-unified-5h-utilization": "" }],
  // Above 1 it may be a percent instead of a fraction, so it says nothing.
  ["another unit", { "anthropic-ratelimit-unified-5h-utilization": "42" }],
  ["a negative amount", { "x-codex-primary-used-percent": "-1" }],
  ["a limit of unknown length", { "x-codex-primary-used-percent": "12" }],
])("reads nothing from %s", (_name, headers) => {
  expect(readProviderAllowance(new Headers(headers))).toEqual([]);
});

it("keeps the amount when only the reset time is odd", () => {
  expect(
    readProviderAllowance(
      new Headers({
        "anthropic-ratelimit-unified-5h-utilization": "0.5",
        "anthropic-ratelimit-unified-5h-reset": "soon",
      }),
    ),
  ).toEqual([{ minutes: 300, usedPercent: 50 }]);
});

it("keeps the last answer's limits when a later answer has none", async () => {
  const replies = [new Response("{}", { headers: claude }), new Response("{}")];
  const provider = observeLocalProviderStatus({
    fetch: Object.assign(
      () => Promise.resolve(replies.shift() ?? Response.error()),
      { preconnect: globalThis.fetch.preconnect },
    ),
  });
  expect(provider.allowance()).toEqual([]);
  await provider.fetch("https://api.anthropic.com/v1/messages");
  await provider.fetch("https://api.anthropic.com/v1/messages");
  expect(provider.allowance()).toHaveLength(2);
});
