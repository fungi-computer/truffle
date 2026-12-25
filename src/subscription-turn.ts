import {
  createModels,
  type Credential,
  type CredentialStore,
  type FetchFunction,
  type Models,
  type OAuthCredential,
} from "@earendil-works/pi-ai";
import { z } from "zod";
import { ShiitakeError } from "@fungi.computer/session-wire";
import { inactiveSubscriptionNotice } from "./local-login.js";
import { readOpenAIPerson } from "./private-openai-claims.js";
import type { ProviderAllowanceWindow } from "./provider-allowance.js";
import {
  subscriptionRefreshFailure,
  SubscriptionRefreshFailure,
} from "./subscription-failure.js";
import { anthropicGrantIdentity } from "./subscription-identity.js";

// Associate only Local-owned collections with their actual credential owner.
// Caller-supplied Models retain their own auth contract; never guess a file path.
const owners = new WeakMap<
  object,
  {
    store: CredentialStore;
    report: ((failure: SubscriptionRefreshFailure) => void) | undefined;
  }
>();
export function registerSubscriptionTurnOwner(
  models: Models,
  store: CredentialStore,
  report?: (failure: SubscriptionRefreshFailure) => void,
): void {
  owners.set(models, { store, report });
}

const refusedCredential = z.object({
  type: z.literal("oauth"),
  fungiSubscriptionRefused: z.literal(true),
});

/** Secret-free status for the exact saved sign-in; never guess a credential path. */
export async function subscriptionNeedsSignIn(
  models: Pick<Models, "checkAuth">,
  providerId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const owner = owners.get(models);
  if (owner === undefined) return false;
  return refusedCredential.safeParse(
    await owner.store.read(
      providerId,
      signal === undefined ? undefined : { signal },
    ),
  ).success;
}

class SubscriptionTurnError extends Error {
  readonly category = "account-switched-during-turn";
  constructor() {
    super("Account switched during this turn: retry.");
    this.name = "SubscriptionTurnError";
  }
}

const accountSchema = z.object({ accountId: z.string().min(1).max(256) });
type Identity = Readonly<{ person: string }>;
function identity(
  provider: string,
  credential: OAuthCredential,
): Identity | undefined {
  if (provider === "anthropic") {
    const account = accountSchema.safeParse(credential);
    return {
      person: account.success
        ? `account:${account.data.accountId}`
        : `grant:${anthropicGrantIdentity(credential)}`,
    };
  }
  // Only the access token's issuer and subject identify an OpenAI person.
  try {
    const claims = readOpenAIPerson(credential.access);
    return claims.kind === "unproven"
      ? undefined
      : {
          person: JSON.stringify([claims.iss, claims.sub]),
        };
  } catch {
    // Never expose decoder diagnostics or accept an unprovable JWT identity.
    throw new SubscriptionTurnError();
  }
}
function sameAccount(
  provider: string,
  current: Credential | undefined,
  pin: OAuthCredential,
): current is OAuthCredential {
  if (current?.type !== "oauth") return false;
  const pinned = identity(provider, pin);
  const now = identity(provider, current);
  // OpenAI always needs a proven person. An opaque Anthropic grant instead
  // carries continuity from the refresh that exchanged it, across processes.
  if (pinned === undefined || now === undefined) return false;
  return pinned.person === now.person;
}

/** What a subscription's last answer said about its limits, and when. */
export type SubscriptionAllowance = Readonly<{
  asOf: number;
  windows: readonly ProviderAllowanceWindow[];
}>;
// Kept for as long as this process runs. The person beside it decides who may
// see it: a different sign-in for the same provider finds nothing here.
const allowances = new Map<
  string,
  Readonly<{ person: string; allowance: SubscriptionAllowance }>
>();

/** The saved sign-in's own limits as last reported, without asking for them. */
export async function subscriptionAllowance(
  models: Pick<Models, "checkAuth">,
  providerId: string,
  signal?: AbortSignal,
): Promise<SubscriptionAllowance | undefined> {
  const known = allowances.get(providerId);
  const owner = owners.get(models);
  if (known === undefined || owner === undefined) return undefined;
  const saved = await owner.store.read(
    providerId,
    signal === undefined ? undefined : { signal },
  );
  if (saved?.type !== "oauth") return undefined;
  return identity(providerId, saved)?.person === known.person
    ? known.allowance
    : undefined;
}

/** One accepted user turn owns one in-memory credential view, never a new vault. */
export async function acquireSubscriptionTurn(
  models: Models,
  providerId: string,
  signal: AbortSignal,
) {
  const registration = owners.get(models);
  if (
    registration === undefined ||
    (providerId !== "anthropic" && providerId !== "openai")
  )
    return {
      models,
      refusal: () => undefined,
      reportAllowance: () => undefined,
      release: () => Promise.resolve(),
    };
  const owner = registration.store;
  const provider = models.getProvider(providerId);
  if (provider === undefined)
    throw new ShiitakeError(
      "model",
      "rejected",
      "Turn provider is not registered; pick another model with /model.",
    );
  const readSavedCredential: CredentialStore["read"] = async (id, options) => {
    try {
      return await owner.read(id, options);
    } catch (cause) {
      options?.signal?.throwIfAborted();
      throw new ShiitakeError(
        "model",
        "rejected",
        "Couldn't read your saved sign-in; retry, or run fungi doctor.",
        undefined,
        cause,
      );
    }
  };
  let pin = await readSavedCredential(providerId, { signal });
  let refreshFailure: SubscriptionRefreshFailure | undefined;
  if (refusedCredential.safeParse(pin).success)
    throw new SubscriptionRefreshFailure(providerId, "refused");
  let released = false;
  let refusal: SubscriptionTurnError | undefined;
  const fail = (): never => {
    refusal ??= new SubscriptionTurnError();
    throw refusal;
  };
  const assertOpen = () => {
    if (released) throw new Error("Model turn already released");
    if (refusal !== undefined) throw refusal;
    if (refreshFailure !== undefined) throw refreshFailure;
  };
  const adopt = (current: Credential | undefined) => {
    assertOpen();
    if (pin?.type !== "oauth") return pin;
    if (sameAccount(providerId, current, pin)) {
      if (refusedCredential.safeParse(current).success) {
        refreshFailure = new SubscriptionRefreshFailure(providerId, "refused");
        throw refreshFailure;
      }
      pin = current;
    } else if (pin.expires <= Date.now()) fail();
    return pin;
  };
  // The token exchange runs under the existing owner lock. Persist only the
  // current grant's known refusal, then throw after the owner commits it.
  const retainRefusal = async (
    current: OAuthCredential,
    refresh: () => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> => {
    try {
      return await refresh();
    } catch (cause) {
      if (refreshFailure?.reason !== "refused") throw cause;
      return { ...current, fungiSubscriptionRefused: true };
    }
  };
  const view: CredentialStore = {
    async read(id, options) {
      assertOpen();
      if (id !== providerId) throw new Error("Turn provider changed");
      options?.signal?.throwIfAborted();
      if (pin?.type !== "oauth") return pin;
      return adopt(await readSavedCredential(id, options));
    },
    list: () =>
      Promise.resolve(
        pin === undefined ? [] : [{ providerId, type: pin.type }],
      ),
    async modify(id, callback, options) {
      let resolved: Credential | undefined;
      await owner.modify(
        id,
        async (current) => {
          assertOpen();
          if (id !== providerId || pin?.type !== "oauth")
            throw new Error("Turn OAuth credential unavailable");
          if (!sameAccount(providerId, current, pin)) {
            // Pi may request a proactive refresh while the retired token is still
            // valid. Serve it without invoking refresh or modifying the active B.
            if (pin.expires <= Date.now()) fail();
            resolved = pin;
            return undefined;
          }
          const next = await retainRefusal(current, () => callback(current));
          resolved = next ?? current;
          return next;
        },
        options,
      );
      // Validate adoption only after the owner commits: cancellation or an
      // unprovable/switched refresh must never discard a rotated refresh token.
      // A released turn must not regain a pin.
      return released ? resolved : adopt(resolved);
    },
    delete: () =>
      Promise.reject(new Error("Turn credentials cannot be deleted")),
  };
  const scoped = createModels({ credentials: view });
  const offeredOAuth = provider.auth.oauth;
  const oauth =
    offeredOAuth === undefined
      ? undefined
      : {
          ...offeredOAuth,
          async refresh(
            credential: OAuthCredential,
            refreshSignal: AbortSignal,
          ) {
            try {
              const { withOAuthTokenFailure } =
                await import("./oauth-token-request.js");
              return await withOAuthTokenFailure(providerId, () =>
                offeredOAuth.refresh(credential, refreshSignal),
              );
            } catch (cause) {
              refreshFailure = subscriptionRefreshFailure(providerId, cause);
              registration.report?.(refreshFailure);
              throw refreshFailure;
            }
          },
        };
  const refreshRejected = async (
    rejected: OAuthCredential,
    requestSignal: AbortSignal,
  ) => {
    // Recheck under Pi's cross-process lock. A peer's committed rotation wins;
    // once refresh starts, cancellation must not discard its rotated token.
    const current = await owner.modify(providerId, async (saved) => {
      assertOpen();
      requestSignal.throwIfAborted();
      if (!sameAccount(providerId, saved, rejected)) return fail();
      if (saved.access !== rejected.access) return undefined;
      if (oauth === undefined) throw new Error("Turn OAuth unavailable");
      return retainRefusal(saved, () =>
        oauth.refresh(saved, AbortSignal.timeout(15_000)),
      );
    });
    requestSignal.throwIfAborted();
    const next = adopt(current);
    if (next?.type !== "oauth") return fail();
    return next.access;
  };
  // Retry at the HTTP boundary: a 401 has produced no model output. Never
  // replay an SSE stream, a tool call, an API key or caller-owned headers.
  const recoveringFetch = (
    upstream: FetchFunction = globalThis.fetch,
  ): FetchFunction => {
    const rejected = pin;
    if (rejected?.type !== "oauth") return upstream;
    let retried = false;
    const transport = async (
      input: Parameters<FetchFunction>[0],
      init?: Parameters<FetchFunction>[1],
    ) => {
      if (init === undefined) return upstream(input);
      const headers = new Headers(init.headers);
      const replayBody = z.string().safeParse(init.body);
      if (
        retried ||
        // Pi's Anthropic SDK sends a URL and a JSON string. Do not attempt
        // to replay a consumed Request or an arbitrary streaming body.
        input instanceof Request ||
        !replayBody.success ||
        headers.get("authorization") !== `Bearer ${rejected.access}`
      )
        return upstream(input, init);
      const response = await upstream(input, init);
      if (response.status !== 401) return response;
      retried = true;
      await response.body?.cancel();
      const access = await refreshRejected(rejected, init.signal ?? signal);
      headers.set("authorization", `Bearer ${access}`);
      return upstream(input, { ...init, body: replayBody.data, headers });
    };
    return Object.assign(transport, { preconnect: upstream.preconnect });
  };
  scoped.setProvider(
    providerId === "anthropic" && oauth !== undefined
      ? {
          ...provider,
          auth: { ...provider.auth, oauth },
          stream: (model, context, options) =>
            provider.stream(
              model,
              context,
              Object.assign({}, options, {
                fetch: recoveringFetch(options?.fetch),
              }),
            ),
          streamSimple: (model, context, options) =>
            provider.streamSimple(model, context, {
              ...options,
              fetch: recoveringFetch(options?.fetch),
            }),
        }
      : oauth === undefined
        ? provider
        : { ...provider, auth: { ...provider.auth, oauth } },
  );
  try {
    // Pin/refresh at acquisition, not at the first tool iteration.
    if ((await scoped.getAuth(providerId, { signal })) === undefined)
      throw new ShiitakeError(
        "model",
        "rejected",
        pin?.type === "oauth" && provider.auth.oauth === undefined
          ? `${provider.name}: ${inactiveSubscriptionNotice} Choose another model with /model.`
          : "Turn provider is not signed in. Run /login or choose another model with /model.",
      );
  } catch (error) {
    pin = undefined;
    if (refusal !== undefined) throw refusal;
    if (refreshFailure !== undefined) throw refreshFailure;
    throw error;
  }
  return {
    models: scoped,
    refusal: () => refusal ?? refreshFailure,
    /** Remember what this person's answer said about their limits. */
    reportAllowance: (windows: readonly ProviderAllowanceWindow[]) => {
      if (windows.length === 0 || pin?.type !== "oauth") return;
      const person = identity(providerId, pin)?.person;
      if (person !== undefined)
        allowances.set(providerId, {
          person,
          allowance: { asOf: Date.now(), windows },
        });
    },
    release: () => {
      released = true;
      pin = undefined;
      return Promise.resolve();
    },
  };
}
