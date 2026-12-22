import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import {
  oauthTokenFailure,
  OAuthTokenRequestFailure,
} from "./oauth-token-failure.js";

const refusalCode = z.enum([
  "invalid_grant",
  "invalid_token",
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
]);
const tokenCode = z.object({
  error: z.union([
    refusalCode,
    z.object({ code: refusalCode }).transform((value) => value.code),
  ]),
});
const authenticationResponse = (status: number) =>
  status === 400 || status === 401 || status === 403;
type Fact = NonNullable<ReturnType<typeof oauthTokenFailure>>;
type RequestScope = {
  endpoint: string;
  active: boolean;
  failure?: Fact;
  successfulReadStatus?: number;
};
const requests = new AsyncLocalStorage<RequestScope>();
const installed = new WeakSet<typeof fetch>();
const endpoints = {
  anthropic: "https://platform.claude.com/v1/oauth/token",
  openai: "https://auth.openai.com/api/accounts/oauth/token",
};

function record(scope: RequestScope, failure: Fact): void {
  if (scope.active) scope.failure = failure;
}

function transport(
  scope: RequestScope,
  cause: unknown,
  signal?: AbortSignal | null,
): void {
  const failure =
    oauthTokenFailure(cause) ??
    (signal?.aborted ? oauthTokenFailure(signal.reason) : undefined);
  if (failure !== undefined) record(scope, failure);
  else if (cause instanceof TypeError)
    record(scope, { kind: "oauth_transport", reason: "network" });
}

function responseCode(
  scope: RequestScope,
  status: number,
  body: unknown,
): void {
  const parsed = tokenCode.safeParse(body);
  if (parsed.success)
    record(scope, { kind: "oauth_http", status, error: parsed.data.error });
}

/** Observe only bodies the SDK itself reads; never clone or start another read. */
function observeResponse(
  scope: RequestScope,
  response: Response,
  signal?: AbortSignal | null,
): Response {
  if (scope.active) delete scope.successfulReadStatus;
  if (!response.ok)
    record(scope, { kind: "oauth_http", status: response.status });
  else if (scope.active) delete scope.failure;
  const text = response.text.bind(response);
  const json = response.json.bind(response);
  Object.defineProperties(response, {
    text: {
      configurable: true,
      async value() {
        let body: string;
        try {
          body = await text();
        } catch (cause) {
          transport(scope, cause, signal);
          throw cause;
        }
        if (authenticationResponse(response.status) && body.length <= 4_096) {
          let decoded: unknown;
          try {
            decoded = JSON.parse(body);
          } catch (cause) {
            if (!(cause instanceof SyntaxError)) throw cause;
          }
          responseCode(scope, response.status, decoded);
        }
        if (response.ok && scope.active)
          scope.successfulReadStatus = response.status;
        return body;
      },
    },
    json: {
      configurable: true,
      async value() {
        let body: unknown;
        try {
          body = await json();
        } catch (cause) {
          if (cause instanceof SyntaxError && response.ok)
            record(scope, {
              kind: "oauth_http",
              status: response.status,
              error: "invalid_response",
            });
          else transport(scope, cause, signal);
          throw cause;
        }
        if (authenticationResponse(response.status))
          responseCode(scope, response.status, body);
        if (response.ok && scope.active)
          scope.successfulReadStatus = response.status;
        return body;
      },
    },
  });
  return response;
}

/** One transparent fetch facade; async context isolates overlapping logins. */
function observeTransport(): void {
  const target = globalThis.fetch;
  if (installed.has(target)) return;
  const observed = new Proxy(target, {
    apply(nativeFetch, _receiver, [input, init]: Parameters<typeof fetch>) {
      const scope = requests.getStore();
      if (!scope?.active) return nativeFetch(input, init);
      const url = input instanceof Request ? input.url : input.toString();
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url !== scope.endpoint || method.toUpperCase() !== "POST")
        return nativeFetch(input, init);
      const signal =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const result = nativeFetch(input, init);
      return result.then(
        (response) => observeResponse(scope, response, signal),
        (cause: unknown) => {
          transport(scope, cause, signal);
          throw cause;
        },
      );
    },
  });
  installed.add(observed);
  globalThis.fetch = observed;
}

/** Retain closed facts before a supported OAuth SDK replaces them with prose. */
export async function withOAuthTokenFailure<T>(
  providerId: "anthropic" | "openai",
  operation: () => Promise<T>,
): Promise<T> {
  observeTransport();
  const scope: RequestScope = { endpoint: endpoints[providerId], active: true };
  return requests.run(scope, async () => {
    try {
      return await operation();
    } catch (cause) {
      if (scope.failure !== undefined)
        throw new OAuthTokenRequestFailure(providerId, scope.failure);
      if (scope.successfulReadStatus !== undefined)
        throw new OAuthTokenRequestFailure(providerId, {
          kind: "oauth_http",
          status: scope.successfulReadStatus,
          error: "invalid_response",
        });
      throw cause;
    } finally {
      scope.active = false;
      delete scope.failure;
    }
  });
}
