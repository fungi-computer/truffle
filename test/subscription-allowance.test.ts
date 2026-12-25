import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, type Credential } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { openPrivateModels } from "../src/local-models.js";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { createPrivateLocalModelSource } from "../src/private-local-runtime-host.js";
import { subscriptionAllowance } from "../src/subscription-turn.js";
import { openAIAccessToken } from "./openai-fixtures.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const signIn = (person: string, revision: number): Credential => ({
  type: "oauth",
  access: openAIAccessToken(person, revision),
  refresh: `fixture-refresh-${person}`,
  expires: Date.now() + 3_600_000,
  clientId: "oaiapp_fixture",
});

it("remembers an ordinary answer's limits for that person only", async () => {
  const root = await mkdtemp(join(tmpdir(), "fungi-allowance-"));
  cleanup.push(() => rm(root, { recursive: true }));
  vi.stubEnv("HOME", root);
  const credentialPath = join(root, ".config/fungi/credentials.json");
  const store = createPrivateCredentialStore(credentialPath);
  const save = (credential: Credential) =>
    store.modify("openai", () => Promise.resolve(credential));
  await save(signIn("fixture-ada", 1));

  let requests = 0;
  vi.stubGlobal("fetch", () => {
    requests += 1;
    return Promise.resolve(
      new Response(
        'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":0,"total_tokens":1}}}\n\n',
        {
          headers: {
            "content-type": "text/event-stream",
            // The shape OpenAI's open-source Codex client reads.
            "x-codex-primary-used-percent": "12.5",
            "x-codex-primary-window-minutes": "300",
            "x-codex-primary-reset-at": "4102444800",
          },
        },
      ),
    );
  });
  const models = await openPrivateModels(credentialPath);
  const [model] = models.getModels("openai");
  if (model === undefined) throw new Error("Pi must supply an OpenAI model");
  const { signal } = new AbortController();
  const turn = await createPrivateLocalModelSource(
    models,
    "openai",
    model.id,
    "allowance-fixture",
  ).acquire({ sessionId: "main", signal, preference: null });
  cleanup.push(() => turn.release());
  if (turn.stream === undefined) throw new Error("Missing stream");
  // Account status opens its own models over the same saved sign-in.
  const status = await openPrivateModels(credentialPath);
  expect(await subscriptionAllowance(status, "openai")).toBeUndefined();
  const events = await turn.stream(
    turn.model,
    normalizeContext({ messages: [] }),
    { signal },
  );
  await events.result();

  await vi.waitFor(async () => {
    expect(await subscriptionAllowance(status, "openai")).toMatchObject({
      windows: [
        { minutes: 300, usedPercent: 12.5, resetAt: 4_102_444_800_000 },
      ],
    });
  });
  expect(requests).toBe(1);

  // A refreshed token is still the same person.
  await save(signIn("fixture-ada", 2));
  expect(await subscriptionAllowance(status, "openai")).toBeDefined();
  // Someone else's sign-in, or a key, never sees those numbers.
  await save(signIn("fixture-grace", 1));
  expect(await subscriptionAllowance(status, "openai")).toBeUndefined();
  await save({ type: "api_key", key: "sk-fixture" });
  expect(await subscriptionAllowance(status, "openai")).toBeUndefined();
  expect(requests).toBe(1);
});
