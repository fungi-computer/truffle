import { ShiitakeError } from "@fungi.computer/session-wire";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Option, Schema } from "effect";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
  isRetryableProviderRejection,
  observeProviderStatus,
  providerDisplayNames,
  type ProviderRejection,
} from "@fungi.computer/mule";
import { fungiRefusalEvent } from "./private-fungi-model-api.js";
import {
  readProviderAllowance,
  type ProviderAllowanceWindow,
} from "./provider-allowance.js";

const subscriptionNames: ReadonlyMap<string, string> = new Map([
  ["anthropic", "Claude"],
  ["openai", "ChatGPT"],
]);

/** Evidence owned by one Local request, never inferred from assistant prose. */
export type ModelFailureInput = Readonly<{
  refusal?:
    Readonly<{ category: string; message: string }> | ShiitakeError | undefined;
  upstream?: AssistantMessage | undefined;
  rejection?: ProviderRejection | undefined;
  network?: "dns" | "offline" | "refused" | undefined;
  /** Fungi's own sentence for the call it refused or could not finish. */
  fungi?: string | undefined;
}>;

/** The event `private-fungi-model-api` reports beside a refused call. */
const decodeFungiRefusal = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal(fungiRefusalEvent),
    message: Schema.NonEmptyString,
  }),
);

/** A clock time today, with the day when the limit resets on another one. */
function resetTime(resetAt: number, now: number): string {
  const time: Intl.DateTimeFormatOptions = {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  const sameDay =
    new Date(resetAt).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(
    undefined,
    sameDay
      ? time
      : { weekday: "short", day: "numeric", month: "short", ...time },
  ).format(resetAt);
}

/** Local retries only a typed transient, never cancellation or a turn refusal. */
export function modelFailureRetryable(failure: ModelFailureInput): boolean {
  return (
    failure.refusal === undefined &&
    failure.upstream?.stopReason !== "aborted" &&
    failure.network === undefined &&
    isRetryableProviderRejection(failure.rejection)
  );
}

/** The one owned wording for a failed Local model request. */
export function modelFailureMessage(
  provider: string,
  failure: ModelFailureInput,
  now: number = Date.now(),
): string {
  const name = providerDisplayNames.get(provider) ?? provider;
  if (failure.refusal !== undefined)
    return failure.refusal instanceof ShiitakeError
      ? failure.refusal.message
      : `${failure.refusal.category}: ${failure.refusal.message}`;
  if (failure.fungi !== undefined) return failure.fungi;
  if (failure.network !== undefined) {
    const reason = {
      dns: "DNS lookup failed",
      offline: "this machine has no network route",
      refused: "the connection was refused",
    }[failure.network];
    return `Could not reach ${name}: ${reason}. Check this machine's connection settings.`;
  }
  // Typed limit evidence wins over all SDK/provider wording. Account quota
  // exhaustion is not evidence about a Claude or ChatGPT subscription.
  if (failure.rejection?.code === "usage-limit-reached") {
    const account =
      failure.rejection.cause === "quota"
        ? undefined
        : subscriptionNames.get(provider);
    const subscription =
      account === undefined ? "" : ` on your ${account} subscription`;
    const resetAt = failure.rejection.resetAt;
    const reset =
      resetAt === undefined ? "" : `; resets at ${resetTime(resetAt, now)}`;
    const admin =
      failure.rejection.limit === "workspace"
        ? " Your workspace admin set this limit."
        : "";
    return `${name} usage limit reached${subscription}${reset}.${admin}`;
  }
  if (failure.rejection?.code === "rate-limit")
    return `${name} rate limit reached; try again shortly.`;
  if (failure.rejection?.code === "overloaded")
    return `${name} is overloaded; try again shortly.`;
  if (failure.rejection?.code === "provider_unavailable") {
    const status = failure.rejection.status;
    const http = status === undefined ? "" : ` (HTTP ${String(status)})`;
    return `${name} is unavailable${http}; try again shortly.`;
  }
  if (failure.upstream !== undefined) {
    if (isContextOverflow(failure.upstream))
      return `${name} request exceeds the context window; compact the Session or choose another model.`;
  }
  if (failure.rejection?.code === "provider_rejected")
    return `${name} rejected the request (HTTP ${String(failure.rejection.status)}); check your sign-in or choose another model.`;
  return `${name} model request failed; try again.`;
}

/**
 * Keep what this host needs of one call beside Mule's own evidence: system
 * network codes, and the subscription limits an answer's headers carried.
 */
export function observeLocalProviderStatus(
  options?: Parameters<typeof observeProviderStatus>[0],
) {
  let network: ModelFailureInput["network"];
  let fungi: ModelFailureInput["fungi"];
  let allowance: readonly ProviderAllowanceWindow[] = [];
  const upstream = options?.fetch ?? globalThis.fetch;
  const request = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    network = undefined;
    fungi = undefined;
    try {
      const response = await upstream(input, init);
      const reported = readProviderAllowance(response.headers);
      if (reported.length > 0) allowance = reported;
      return response;
    } catch (cause) {
      let current = cause;
      for (let depth = 0; depth < 4 && current instanceof Error; depth++) {
        if ("code" in current) {
          switch (current.code) {
            case "ENOTFOUND":
            case "EAI_AGAIN":
              network = "dns";
              break;
            case "ENETUNREACH":
            case "EHOSTUNREACH":
            case "ENETDOWN":
              network = "offline";
              break;
            case "ECONNREFUSED":
            case "ConnectionRefused":
              network = "refused";
              break;
          }
        }
        current = current.cause;
      }
      throw cause;
    }
  };
  const status = observeProviderStatus({
    ...options,
    fetch: Object.assign(request, upstream),
  });
  return {
    ...status,
    onProviderStreamEvent: (async (data, model) => {
      const refusal = decodeFungiRefusal(data);
      if (Option.isSome(refusal)) fungi = refusal.value.message;
      await status.onProviderStreamEvent(data, model);
    }) satisfies typeof status.onProviderStreamEvent,
    /** Subscription limits from the latest answer that carried any. */
    allowance: () => allowance,
    networkFailure: () => network,
    fungiRefusal: () => fungi,
  };
}
