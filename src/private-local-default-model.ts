import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import type {
  Api,
  AuthCheck,
  Model,
  Models,
  Provider,
} from "@earendil-works/pi-ai";
import { type ModelPreference } from "@fungi.computer/session-wire/model-preference";
import { createLocalFailureLogger } from "./log-event.js";

/** Pi's source name for a key the person saved, against one found in the environment. */
export const savedCredentialSource = "stored credential";

/** One model offered by a signed-in or configured provider, as a provider/model address. */
export type OfferedLocalModel = Readonly<{ address: string; name: string }>;

/** What a provider would sign its requests with, or undefined when it cannot. */
async function offeredAuth(
  models: Models,
  providerId: string,
  signal: AbortSignal,
  configRoot: PrivateLocalConfigRoot,
): Promise<AuthCheck | undefined> {
  const logEvent = createLocalFailureLogger(configRoot);
  signal.throwIfAborted();
  try {
    return await models.checkAuth(providerId, { signal });
  } catch (cause) {
    // A provider whose login cannot be resolved offers no models here.
    // Explicit selections report their own safe, provider-specific refusal.
    signal.throwIfAborted();
    logEvent("model-default.check-auth", cause);
    return undefined;
  }
}

/** An admitted provider's models, fetched when its catalog is still empty. */
async function offeredCatalog(
  models: Models,
  providerId: string,
  signal: AbortSignal,
): Promise<readonly Model<Api>[]> {
  if (models.getModels(providerId).length === 0) {
    const refreshed = await models.refresh({
      providers: [providerId],
      signal,
    });
    signal.throwIfAborted();
    if (refreshed.aborted || refreshed.errors.has(providerId)) return [];
  }
  return models.getModels(providerId);
}

/**
 * A provider that names no default gets its mid-tier model: the roomiest, then
 * newest, catalog entry at the median of the distinct output prices, never the
 * first or the dearest.
 */
function midTierModel(catalog: readonly Model<Api>[]): Model<Api> | undefined {
  const prices = [...new Set(catalog.map((entry) => entry.cost.output))].sort(
    (a, b) => a - b,
  );
  const median = prices[Math.floor((prices.length - 1) / 2)];
  return catalog
    .filter((entry) => entry.cost.output === median)
    .reduce<Model<Api> | undefined>(
      (best, entry) =>
        best === undefined || entry.contextWindow >= best.contextWindow
          ? entry
          : best,
      undefined,
    );
}

/**
 * A fresh Agent starts on Fungi's own default model (the Hub catalog marks
 * Luna) when the member is signed in to Fungi. Without a Fungi account it
 * uses Sol for ChatGPT subscriptions and Opus for Claude subscriptions. API
 * keys and other providers keep their catalog default, else their mid-tier model.
 *
 * What the person signed in to here pays before a key that only happens to be
 * in the shell: a subscription, then a key saved with /login, then the rest.
 */
export async function defaultLocalModel(
  models: Models,
  signal: AbortSignal,
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): Promise<ModelPreference | null> {
  const admitted: { provider: Provider; auth: AuthCheck }[] = [];
  for (const provider of models.getProviders()) {
    const auth = await offeredAuth(models, provider.id, signal, configRoot);
    if (auth !== undefined) admitted.push({ provider, auth });
  }
  const rank = ({ provider, auth }: (typeof admitted)[number]) => {
    if (provider.id === "fungi") return 0;
    if (auth.type === "oauth") return 1;
    return auth.source === savedCredentialSource ? 2 : 3;
  };
  for (const { provider, auth } of admitted.sort((a, b) => rank(a) - rank(b))) {
    const catalog = await offeredCatalog(models, provider.id, signal);
    const subscriptionDefault =
      auth.type !== "oauth"
        ? undefined
        : provider.id === "openai"
          ? "gpt-6.2-sol"
          : provider.id === "anthropic"
            ? "claude-opus-5-6"
            : undefined;
    const model =
      catalog.find((entry) => entry.id === subscriptionDefault) ??
      catalog.find((entry) => "default" in entry && entry.default === true) ??
      midTierModel(catalog);
    if (model !== undefined)
      return { providerId: provider.id, modelId: model.id };
  }
  return null;
}

/** List models from signed-in or configured providers only, in registry order. */
export async function listOfferedLocalModels(
  models: Models,
  signal: AbortSignal,
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): Promise<readonly OfferedLocalModel[]> {
  const offered: OfferedLocalModel[] = [];
  for (const provider of models.getProviders()) {
    if (
      (await offeredAuth(models, provider.id, signal, configRoot)) === undefined
    )
      continue;
    for (const model of await offeredCatalog(models, provider.id, signal))
      offered.push({ address: `${provider.id}/${model.id}`, name: model.name });
  }
  return offered;
}
