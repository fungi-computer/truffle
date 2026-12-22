import { afterEach, expect, it, vi } from "vitest";
import { oauthTokenFailure } from "../src/oauth-token-failure.js";
import { withOAuthTokenFailure } from "../src/oauth-token-request.js";

afterEach(() => vi.unstubAllGlobals());
const endpoint = "https://platform.claude.com/v1/oauth/token";

it("retains HTTP facts before an external SDK erases its response", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        {
          error: "invalid_grant",
          error_description: "private fixture provider detail",
        },
        { status: 400 },
      ),
    ),
  );
  const failure = await withOAuthTokenFailure("anthropic", async () => {
    const response = await fetch(endpoint, { method: "POST" });
    await response.text();
    throw new Error("external SDK erased all typed facts");
  }).catch((cause: unknown) => cause);
  expect(oauthTokenFailure(failure)).toEqual({
    kind: "oauth_http",
    status: 400,
    error: "invalid_grant",
  });
  expect(failure).toBeInstanceOf(Error);
  expect(JSON.stringify(failure)).not.toContain("private fixture");
});

it("concurrent scopes keep each provider's HTTP failure separate", async () => {
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let calls = 0;
  vi.stubGlobal("fetch", () => {
    calls++;
    if (calls === 1) {
      entered?.();
      return held.then(() =>
        Response.json({ error: "invalid_grant" }, { status: 400 }),
      );
    }
    return Promise.resolve(
      new Response("private service failure", { status: 503 }),
    );
  });
  const operation = () =>
    withOAuthTokenFailure("anthropic", async () => {
      const response = await fetch(endpoint, { method: "POST" });
      await response.text();
      throw new Error("opaque SDK exception");
    }).catch((cause: unknown) => oauthTokenFailure(cause));
  const first = operation();
  await started;
  expect(await operation()).toEqual({ kind: "oauth_http", status: 503 });
  release?.();
  expect(await first).toEqual({
    kind: "oauth_http",
    status: 400,
    error: "invalid_grant",
  });
});

it("passes through unrelated requests and does not turn a successful retry into failure", async () => {
  const response = new Response("ordinary caller response", { status: 403 });
  const nativeText = response.text;
  vi.stubGlobal("fetch", () => Promise.resolve(response));
  await withOAuthTokenFailure("anthropic", async () => {
    expect(
      await fetch("https://example.invalid/ordinary", { method: "POST" }),
    ).toBe(response);
    expect(response.text).toBe(nativeText);
    return "done";
  });
  let count = 0;
  vi.stubGlobal("fetch", () =>
    Promise.resolve(new Response("{}", { status: ++count === 1 ? 403 : 200 })),
  );
  const semantic = new Error("identity unavailable");
  await expect(
    withOAuthTokenFailure("anthropic", async () => {
      await fetch(endpoint, { method: "POST" });
      await fetch(endpoint, { method: "POST" });
      throw semantic;
    }),
  ).rejects.toBe(semantic);
});

it("retains a body timeout even if the SDK replaces it with an HTTP exception", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(
              new DOMException("private body timeout", "TimeoutError"),
            );
          },
        }),
        { status: 400 },
      ),
    ),
  );
  const failure = await withOAuthTokenFailure("anthropic", async () => {
    const response = await fetch(endpoint, { method: "POST" });
    await response.text().catch((cause: unknown) => {
      throw new Error(`SDK erased: ${String(cause)}`);
    });
  }).catch((cause: unknown) => cause);
  expect(oauthTokenFailure(failure)).toEqual({
    kind: "oauth_transport",
    reason: "timeout",
  });
});

it("honors a timeout signal when fetch rejects with AbortError", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("private timeout reason", "TimeoutError"));
  vi.stubGlobal("fetch", () =>
    Promise.reject(new DOMException("private cancellation", "AbortError")),
  );
  const failure = await withOAuthTokenFailure("anthropic", () =>
    fetch(endpoint, { method: "POST", signal: controller.signal }),
  ).catch((cause: unknown) => cause);
  expect(oauthTokenFailure(failure)).toEqual({
    kind: "oauth_transport",
    reason: "timeout",
  });
});

it("ends observation when the operation settles, including detached async work", async () => {
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const response = new Response("ordinary caller response", { status: 400 });
  const nativeText = response.text;
  vi.stubGlobal("fetch", () => Promise.resolve(response));
  let detached: Promise<Response> | undefined;
  await withOAuthTokenFailure("anthropic", () => {
    detached = held.then(() => fetch(endpoint, { method: "POST" }));
    return Promise.resolve("settled");
  });
  release?.();
  expect(await detached).toBe(response);
  expect(response.text).toBe(nativeText);
});

it("a malformed successful token exchange drops SDK prose and preserves a safe provider reason", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      new Response("fixture-sensitive-token-fragment", { status: 200 }),
    ),
  );
  const failure = await withOAuthTokenFailure("anthropic", async () => {
    const response = await fetch(endpoint, { method: "POST" });
    const body = await response.text();
    throw new Error(`Token exchange returned invalid JSON body=${body}`);
  }).catch((cause: unknown) => cause);
  expect(oauthTokenFailure(failure)).toEqual({
    kind: "oauth_http",
    status: 200,
    error: "invalid_response",
  });
  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) throw new Error("Missing safe failure");
  expect(failure.message).toBe(
    "Anthropic sign-in failed: the token endpoint returned an invalid response (HTTP 200). Try signing in again.",
  );
  expect(failure.message).not.toContain("fixture-sensitive");
});

it("a direct login prints safe provider and HTTP refusal facts", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve(
      Response.json(
        { error: "invalid_grant", error_description: "private login detail" },
        { status: 400 },
      ),
    ),
  );
  const failure = await withOAuthTokenFailure("anthropic", async () => {
    const response = await fetch(endpoint, { method: "POST" });
    await response.text();
    throw new Error("private login detail");
  }).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) throw new Error("Missing safe failure");
  expect(failure.message).toBe(
    "Anthropic sign-in was refused (HTTP 400, invalid_grant). Start sign-in again.",
  );
});
