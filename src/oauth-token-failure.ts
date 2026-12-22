import { z } from "zod";

const httpFailure = z.object({
  kind: z.literal("oauth_http"),
  status: z.number().int().min(100).max(599),
  error: z
    .enum([
      "invalid_grant",
      "invalid_token",
      "refresh_token_expired",
      "refresh_token_reused",
      "refresh_token_invalidated",
      "invalid_response",
    ])
    .optional(),
});
const transportFailure = z.object({
  kind: z.literal("oauth_transport"),
  reason: z.enum(["network", "timeout"]),
});
const networkCode = z.object({
  code: z.enum([
    "ECONNRESET",
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
    "UND_ERR_SOCKET",
  ]),
});

const tokenFailure = z.discriminatedUnion("kind", [
  httpFailure,
  transportFailure,
]);

const timeoutCodes = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** A closed transport diagnostic, deliberately retaining no provider exception. */
export class OAuthTokenRequestFailure extends Error {
  constructor(
    providerId: "anthropic" | "openai",
    readonly failure: z.infer<typeof tokenFailure>,
  ) {
    const provider = providerId === "anthropic" ? "Anthropic" : "OpenAI";
    super(
      failure.kind === "oauth_transport"
        ? failure.reason === "timeout"
          ? `${provider} sign-in timed out. Try again.`
          : `Couldn't reach ${provider} to sign in. Check your connection and try again.`
        : failure.error === "invalid_response"
          ? `${provider} sign-in failed: the token endpoint returned an invalid response (HTTP ${String(failure.status)}). Try signing in again.`
          : failure.error === undefined
            ? `${provider} sign-in failed: the token endpoint returned HTTP ${String(failure.status)}. Try again.`
            : `${provider} sign-in was refused (HTTP ${String(failure.status)}, ${failure.error}). Start sign-in again.`,
    );
    this.name = "OAuthTokenRequestFailure";
  }
}

/** Decode only transport facts; no provider prose or credential material escapes. */
export function oauthTokenFailure(
  cause: unknown,
): z.infer<typeof tokenFailure> | undefined {
  let current = cause;
  for (let depth = 0; depth < 5; depth++) {
    if (current instanceof OAuthTokenRequestFailure) return current.failure;
    const parsed = tokenFailure.safeParse(current);
    if (parsed.success) return parsed.data;
    if (current instanceof DOMException && current.name === "TimeoutError")
      return { kind: "oauth_transport", reason: "timeout" };
    const network = networkCode.safeParse(current);
    if (network.success)
      return {
        kind: "oauth_transport",
        reason: timeoutCodes.has(network.data.code) ? "timeout" : "network",
      };
    if (!(current instanceof Error)) break;
    current = current.cause;
  }
  return undefined;
}
