import { ShiitakeError } from "@fungi.computer/session-wire";
import { oauthTokenFailure } from "./oauth-token-failure.js";

export type SubscriptionProvider = "anthropic" | "openai";
export type SubscriptionFailureReason =
  "refused" | "network" | "timeout" | "unavailable";

/** A closed refresh diagnostic; never retain an SDK exception, body or credential. */
export class SubscriptionRefreshFailure extends ShiitakeError {
  constructor(
    readonly providerId: SubscriptionProvider,
    readonly reason: SubscriptionFailureReason,
    readonly httpStatus?: number,
  ) {
    const provider = providerId === "anthropic" ? "Anthropic" : "OpenAI";
    const message =
      reason === "refused"
        ? `Your ${provider} sign-in has expired. Run /login to sign in again.`
        : reason === "network"
          ? `Couldn't reach ${provider} to refresh your sign-in. Check your connection and try again.`
          : reason === "timeout"
            ? `${provider} sign-in refresh timed out. Try again.`
            : httpStatus === undefined
              ? `Couldn't refresh your ${provider} sign-in. Try again.`
              : `Couldn't refresh your ${provider} sign-in: the token endpoint returned HTTP ${String(httpStatus)}. Try again.`;
    super("model", "rejected", message, undefined, {
      providerId,
      reason,
      httpStatus,
    });
    this.name = "SubscriptionRefreshFailure";
  }
}

/** HTTP evidence comes from Pi's token request, never from matching exception prose. */
export function subscriptionRefreshFailure(
  providerId: SubscriptionProvider,
  cause: unknown,
): SubscriptionRefreshFailure {
  const failure = oauthTokenFailure(cause);
  if (failure === undefined)
    return new SubscriptionRefreshFailure(providerId, "unavailable");
  if (failure.kind === "oauth_transport")
    return new SubscriptionRefreshFailure(providerId, failure.reason);
  const { status, error } = failure;
  const reason =
    (status === 400 || status === 401 || status === 403) &&
    (error === "invalid_grant" ||
      error === "invalid_token" ||
      (providerId === "openai" &&
        (error === "refresh_token_expired" ||
          error === "refresh_token_reused" ||
          error === "refresh_token_invalidated")))
      ? "refused"
      : status === 408 || status === 504
        ? "timeout"
        : "unavailable";
  return new SubscriptionRefreshFailure(providerId, reason, status);
}
