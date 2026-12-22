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
  /** The Hub's own sentence for a failed call that cost credit, or may have. */
  cost?: string | undefined;
}>;

/** The Hub's typed answer to a failed call that is not to be sent again unasked. */
const decodeFailedCallCost = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literals(["usage_unknown", "failed_and_charged"]),
        message: Schema.String,
      }),
    }),
  ),
);
async function failedCallCost(response: Response): Promise<string | undefined> {
  if (response.status !== 424) return undefined;
  const decoded = decodeFailedCallCost(await response.clone().text());
  return Option.isSome(decoded) ? decoded.value.error.message : undefined;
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
): string {
  const name = providerDisplayNames.get(provider) ?? provider;
  if (failure.refusal !== undefined)
    return failure.refusal instanceof ShiitakeError
      ? failure.refusal.message
      : `${failure.refusal.category}: ${failure.refusal.message}`;
  if (failure.cost !== undefined) return failure.cost;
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
      resetAt === undefined
        ? ""
        : `; resets at ${new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(resetAt)}`;
    return `${name} usage limit reached${subscription}${reset}.`;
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

/** Retain only system network codes before Mule discards transport exceptions. */
export function observeLocalProviderStatus(
  options?: Parameters<typeof observeProviderStatus>[0],
) {
  let network: ModelFailureInput["network"];
  let cost: ModelFailureInput["cost"];
  const upstream = options?.fetch ?? globalThis.fetch;
  const request = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    network = undefined;
    cost = undefined;
    try {
      const response = await upstream(input, init);
      cost = await failedCallCost(response);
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
  return {
    ...observeProviderStatus({
      ...options,
      fetch: Object.assign(request, upstream),
    }),
    networkFailure: () => network,
    callCost: () => cost,
  };
}
