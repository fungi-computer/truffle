#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { Cli } from "@fungi.computer/lantern";
import { linearAuthInteraction } from "./linear-auth.js";
export { linearAuthInteraction } from "./linear-auth.js";
import { parseArgs } from "node:util";
import type {
  AuthInteraction,
  AuthType,
  LoginOptions,
  Models,
  Provider,
} from "@earendil-works/pi-ai";
import {
  inactiveSubscriptionNotice,
  inactiveSubscriptions,
  localLoginProviders,
  type SavedCredential,
} from "./local-login.js";
import { openPrivateModels } from "./local-models.js";
import {
  subscriptionAllowance,
  subscriptionNeedsSignIn,
  type SubscriptionAllowance,
} from "./subscription-turn.js";
export { subscriptionNeedsSignIn };
import { modelCredentialPermission } from "@fungi.computer/veil/model-credentials";
import { createPrivateCredentialStore } from "./private-file-credential-store.js";
import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
export { maximumCredentialStringLength as localAuthInputLimit } from "./private-file-credential-store.js";

export type LocalAuthModels = Pick<
  Models,
  "checkAuth" | "getAuth" | "getProviders" | "login" | "logout"
>;

/** Typed provider configuration returned to local status callers. */
export type LocalAuthStatus =
  | Readonly<{
      providerId: string;
      providerName: string;
      state: "unconfigured";
    }>
  | Readonly<{
      providerId: string;
      providerName: string;
      state: "configured" | "saved";
      verified?: boolean | undefined;
      /** The saved subscription was refused; a person must sign in again. */
      reauthenticate?: boolean | undefined;
      /** The subscription's limits as its last answer here reported them. */
      allowance?: SubscriptionAllowance | undefined;
      type: AuthType;
    }>
  | Readonly<{
      /** A saved subscription sign-in that no provider slot serves now. */
      providerId: string;
      providerName: string;
      state: "inactive";
    }>;
export type LocalAuthResult =
  | Readonly<{ kind: "completed" }>
  | Readonly<{
      kind: "status";
      providers: readonly LocalAuthStatus[];
    }>;
/**
 * A blank API key was entered. Its message is fixed by the type, never
 * provider output or credential material, so it is safe to show verbatim
 * wherever the login surfaces (including across the Local service).
 */
export class LocalAuthRefusal extends Error {
  constructor() {
    super("No key entered");
    this.name = "LocalAuthRefusal";
  }
}

export type SignalProcess = {
  once(signal: NodeJS.Signals, listener: () => void): void;
  removeListener(signal: NodeJS.Signals, listener: () => void): void;
};

export type LocalAuthCliOptions = {
  configRoot?: PrivateLocalConfigRoot;
  /** Credential/device custody selected by the host before presenting auth. */
  credentialPath?: string;
  models?: LocalAuthModels;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  signals?: SignalProcess;
  interaction?: AuthInteraction;
  /** Read removable credential metadata without resolving or verifying a key. */
  savedOnly?: boolean;
  /** Render instructions for an admitted TUI pane rather than a CLI invocation. */
  inPane?: boolean;
  /**
   * The credential inventory for sign-out and inactive subscriptions.
   * Defaults to the store of the collection Local opens itself, and to none
   * for a collection the caller supplies.
   */
  saved?: () => Promise<readonly SavedCredential[]>;
  /** Stable host identity for Pi's ChatGPT sign-in. Defaults to the local store's. */
  getDeviceId?: () => Promise<string>;
};

type Command =
  | { type: "help" }
  | { type: "login"; provider?: string; authType?: AuthType; method?: string }
  | { type: "status"; provider?: string }
  | { type: "logout"; provider?: string };
type AuthMethodOption = { id: AuthType; label: string };
/** What a login needs from its host: the stable device ID. */
type LoginHost = Readonly<{
  getDeviceId: () => Promise<string>;
}>;

function usage(): string {
  return "Usage: fungi <login|status|logout> [--provider <id>] [--auth-type oauth|api_key] [--method <id>]";
}

function parseAuthType(value: string | undefined): AuthType | undefined {
  if (value === undefined) return undefined;
  if (value === "oauth" || value === "api_key") return value;
  throw new Error("--auth-type must be oauth or api_key");
}

function writeMessage(
  output: NodeJS.WritableStream,
  interaction: AuthInteraction | undefined,
  message: string,
): void {
  if (interaction !== undefined) interaction.notify({ type: "info", message });
  else output.write(`${message}\n`);
}

type ProviderIdentity = Pick<Provider, "id" | "name">;

function providerLabel(provider: ProviderIdentity): string {
  return provider.name === provider.id
    ? provider.name
    : `${provider.name} (${provider.id})`;
}

/**
 * Interactive login methods for one provider, from the same registry the
 * Whistle/TUI picker uses (`localLoginProviders`), so Pi's labels and which
 * methods count as interactive are decided in exactly one place.
 */
function authMethodOptions(provider: Provider): readonly AuthMethodOption[] {
  const [entry] = localLoginProviders([provider]);
  if (entry === undefined) return [];
  return entry.methods.map((method) => ({
    id:
      method.kind === "subscription"
        ? ("oauth" as const)
        : ("api_key" as const),
    label: method.label,
  }));
}

/** Whether `provider` declares `requested` at all, interactive or not. */
function declaresAuthType(provider: Provider, requested: AuthType): boolean {
  return requested === "oauth"
    ? provider.auth.oauth !== undefined
    : provider.auth.apiKey !== undefined;
}

function terminalInteraction(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): AuthInteraction {
  const cli = new Cli({
    brand: "fungi",
    input: input instanceof Readable ? input : Readable.from(input),
    output:
      output instanceof Writable
        ? output
        : new Writable({
            write(chunk: string | Uint8Array, _encoding, callback) {
              output.write(chunk);
              callback();
            },
          }),
  });
  return linearAuthInteraction(cli.interactive, cli);
}

function interactionFor(
  signal: AbortSignal,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  supplied?: AuthInteraction,
  method?: string,
  // Known once `login()` resolves the provider, before Pi's own login()
  // runs; stamped onto a forwarded `auth_url` event so linear-auth.ts can
  // head it "Sign in to <provider>" instead of a bare "Sign in".
  providerLabel?: string,
  // Taken from the flow's first choice when it offers it; otherwise the person
  // is asked. Unlike `method`, never a refusal.
  preferredMethod?: string,
  verifyKey?: (key: string) => Promise<LocalApiKeyVerification>,
): AuthInteraction {
  let methodOverride = method;
  let preferred = preferredMethod;
  return {
    signal,
    prompt: async (prompt) => {
      if (prompt.type === "select" && preferred !== undefined) {
        const offered = prompt.options.find(
          (option) => option.id === preferred,
        );
        preferred = undefined;
        if (offered !== undefined) return offered.id;
      }
      if (prompt.type === "select" && methodOverride !== undefined) {
        const selected = prompt.options.find(
          (option) => option.id === methodOverride,
        );
        if (selected === undefined)
          throw new Error(`Pi auth did not offer method ${methodOverride}`);
        methodOverride = undefined;
        return selected.id;
      }
      signal.throwIfAborted();
      const promptSignal =
        prompt.signal === undefined
          ? signal
          : AbortSignal.any([signal, prompt.signal]);
      const interaction = supplied ?? terminalInteraction(input, output);
      for (let attempt = 0; ; attempt++) {
        const answer = await interaction.prompt({
          ...prompt,
          signal: promptSignal,
        });
        if (prompt.type === "secret" && answer.trim() === "")
          throw new LocalAuthRefusal();
        try {
          if (prompt.type === "secret" && verifyKey !== undefined) {
            const verification = await verifyKey(answer);
            if (verification === "limited")
              interaction.notify({
                type: "info",
                message:
                  "Limited key: Models read access was denied (HTTP 403). Other granted permissions may work.",
              });
          }
          return answer;
        } catch (cause) {
          if (!(cause instanceof LocalApiKeyRefusal) || attempt === 2)
            throw cause;
          const retry =
            cause.reason === "rejected" || cause.reason === "missing"
              ? "Paste a different key, or press Esc to go back."
              : "Try again, or press Esc to go back.";
          interaction.notify({
            type: "info",
            message: `${cause.message} ${retry}`,
          });
        }
      }
    },
    notify: (event) => {
      const augmented =
        providerLabel === undefined || event.type !== "auth_url"
          ? event
          : { ...event, providerLabel };
      if (supplied === undefined)
        terminalInteraction(input, output).notify(augmented);
      else supplied.notify(augmented);
    },
  };
}

/** An unknown --provider names the typo and the ids that would have worked. */
function unknownProvider(
  requested: string,
  providers: readonly ProviderIdentity[],
): Error {
  return new Error(
    `There is no provider named "${requested}". Choose one of: ${providers.map((provider) => provider.id).join(", ")}.`,
  );
}

async function chooseProvider<T extends ProviderIdentity>(
  providers: readonly T[],
  requested: string | undefined,
  signal: AbortSignal,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  supplied?: AuthInteraction,
  message = "Choose a provider",
): Promise<T> {
  if (requested !== undefined) {
    const provider = providers.find((candidate) => candidate.id === requested);
    if (provider === undefined) throw unknownProvider(requested, providers);
    return provider;
  }
  const id = await interactionFor(signal, input, output, supplied).prompt({
    type: "select",
    message,
    options: providers.map((provider) => ({
      id: provider.id,
      label: providerLabel(provider),
    })),
  });
  const provider = providers.find((candidate) => candidate.id === id);
  if (provider === undefined) throw new Error(`Unknown provider: ${id}`);
  return provider;
}

async function chooseAuthType(
  provider: Provider,
  requested: AuthType | undefined,
  signal: AbortSignal,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  supplied?: AuthInteraction,
): Promise<AuthType> {
  if (requested !== undefined) {
    if (!declaresAuthType(provider, requested)) {
      const permission = modelCredentialPermission(
        provider.id,
        requested === "oauth" ? "subscription" : "api_key",
        "local",
      );
      // A slot only an extension may fill: say so, instead of "does not offer".
      throw new Error(
        permission.status === "extension"
          ? `${providerLabel(provider)}: ${permission.reason}. Enable one with fungi extension enable logins <id>.`
          : `${providerLabel(provider)} does not offer ${requested} login`,
      );
    }
    return requested;
  }
  const options = authMethodOptions(provider);
  if (options.length === 0) {
    // No interactive method (e.g. an ambient-only API key): fall through to
    // api_key so login() can explain why, the same as an explicit request.
    if (provider.auth.apiKey !== undefined) return "api_key";
    throw new Error(`${providerLabel(provider)} has no login method`);
  }
  if (options.length === 1) {
    const only = options[0];
    if (only === undefined) throw new Error("No login method is available");
    return only.id;
  }
  const id = await interactionFor(signal, input, output, supplied).prompt({
    type: "select",
    message: `Choose login method for ${providerLabel(provider)}`,
    options,
  });
  const selected = options.find((option) => option.id === id);
  if (selected === undefined) throw new Error(`Unknown login method: ${id}`);
  return selected.id;
}

async function login(
  models: LocalAuthModels,
  command: Extract<Command, { type: "login" }>,
  signal: AbortSignal,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  host: LoginHost,
  supplied?: AuthInteraction,
): Promise<void> {
  const provider = await chooseProvider(
    models.getProviders(),
    command.provider,
    signal,
    input,
    output,
    supplied,
  );
  const authType = await chooseAuthType(
    provider,
    command.authType,
    signal,
    input,
    output,
    supplied,
  );
  if (authType === "api_key" && provider.auth.apiKey?.login === undefined) {
    const message = `${providerLabel(provider)} uses ambient credentials; configure its environment or provider settings. No credential was changed.`;
    writeMessage(output, supplied, message);
    throw new Error(message);
  }
  const signInLabel =
    authType === "oauth" && provider.id === "openai"
      ? "ChatGPT for Shiitake"
      : provider.name;
  // Over SSH (including fungi vm, which reaches its Lima VM over SSH) a browser
  // redirect to this machine's localhost cannot arrive. A login whose first
  // choice offers a copy-code method works anywhere, so that is the default
  // there for any provider; --method overrides it.
  const sshCopyCode =
    command.method === undefined &&
    authType === "oauth" &&
    process.env.SSH_CONNECTION !== undefined;
  const interaction = interactionFor(
    signal,
    input,
    output,
    supplied,
    command.method,
    signInLabel,
    sshCopyCode ? "copy_code" : undefined,
    authType === "api_key"
      ? (key) => verifyLocalApiKey(provider, key, signal)
      : undefined,
  );
  // Sign in with ChatGPT needs a stable installation UUID in its authorize
  // URL (`ext_agent_host_id`) and shows `agentName` on OpenAI's consent page
  // (Levi, 2026-10-16: Shiitake, Fungi's agent). Pass both at this one call
  // site, the way Pi's own coding-agent does. Pi's device-ID option is
  // synchronous, so resolve our (async, disk-backed) ID first and hand it a
  // closure over the resolved value.
  if (provider.id === "openai" && authType === "oauth") {
    signal.throwIfAborted();
    const deviceId = await host.getDeviceId();
    signal.throwIfAborted();
    const loginOptions: LoginOptions = {
      agentName: "Shiitake",
      getDeviceId: () => deviceId,
    };
    await models.login(provider.id, authType, interaction, loginOptions);
  } else {
    await models.login(provider.id, authType, interaction);
  }
  writeMessage(output, supplied, `${signInLabel} login complete.`);
}

/** Fixed, secret-free validation failure, safe across CLI and service boundaries. */
export class LocalApiKeyRefusal extends Error {
  override readonly name = "LocalApiKeyRefusal";
  constructor(
    readonly reason: "rejected" | "unreachable" | "unavailable" | "missing",
    readonly provider: "OpenAI" | "Anthropic",
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(
      reason === "rejected"
        ? `${provider} rejected this API key (HTTP ${String(status)}).`
        : reason === "unreachable"
          ? `Could not reach ${provider} to check the API key.`
          : reason === "missing"
            ? `No ${provider} API key could be resolved.`
            : `${provider} could not check the API key (HTTP ${String(status)}).`,
      options,
    );
  }
}

export type LocalApiKeyVerification = "verified" | "limited" | "configured";

/** A bounded authenticated catalog request; no model generation or response body. */
async function verifyLocalApiKey(
  provider: Pick<Provider, "id" | "name" | "baseUrl">,
  key: string,
  signal?: AbortSignal,
  request: typeof fetch = globalThis.fetch,
): Promise<LocalApiKeyVerification> {
  // These providers expose a documented, free authenticated models endpoint.
  // Other providers keep their own setup contract; presence must not be called verified.
  if (provider.id !== "openai" && provider.id !== "anthropic")
    return "configured";
  const name = provider.id === "openai" ? "OpenAI" : "Anthropic";
  const deadline = AbortSignal.timeout(5000);
  let response: Response;
  try {
    const base =
      provider.baseUrl ??
      (provider.id === "openai"
        ? "https://api.openai.com/v1"
        : "https://api.anthropic.com");
    response = await request(
      new URL(
        provider.id === "anthropic" ? "v1/models" : "models",
        base.endsWith("/") ? base : `${base}/`,
      ),
      {
        headers:
          provider.id === "anthropic"
            ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
            : { Authorization: `Bearer ${key}` },
        signal:
          signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
        redirect: "error",
      },
    );
  } catch (cause) {
    signal?.throwIfAborted();
    throw new LocalApiKeyRefusal("unreachable", name, undefined, { cause });
  }
  await response.body?.cancel();
  if (response.status === 401)
    throw new LocalApiKeyRefusal("rejected", name, response.status);
  // OpenAI can allow Responses while denying Models read permission.
  if (provider.id === "openai" && response.status === 403) return "limited";
  if (!response.ok)
    throw new LocalApiKeyRefusal("unavailable", name, response.status);
  return "verified";
}

async function effectiveApiKey(
  models: LocalAuthModels,
  providerId: string,
  signal?: AbortSignal,
) {
  const resolved = await models.getAuth(
    providerId,
    signal === undefined ? {} : { signal },
  );
  const key = resolved?.auth.apiKey;
  return key?.trim() ? key : undefined;
}

/** Verify the effective key, including Pi's ambient credential resolution. */
export async function verifyLocalProviderApiKey(
  models: LocalAuthModels,
  providerId: string,
  signal?: AbortSignal,
): Promise<LocalApiKeyVerification> {
  const provider = models.getProviders().find((one) => one.id === providerId);
  const key = await effectiveApiKey(models, providerId, signal);
  if (provider === undefined || key === undefined)
    throw new LocalApiKeyRefusal(
      "missing",
      providerId === "openai" ? "OpenAI" : "Anthropic",
    );
  return verifyLocalApiKey(provider, key, signal);
}

type ProviderStatus = { status: LocalAuthStatus; message?: string };

async function providerStatus(
  models: LocalAuthModels,
  provider: Provider,
  inactive: boolean,
  signal: AbortSignal,
): Promise<ProviderStatus> {
  const identity = { providerId: provider.id, providerName: provider.name };
  const checked = await models.checkAuth(provider.id, { signal });
  const missing = { ...identity, state: "unconfigured" } as const;
  if (checked === undefined)
    return inactive
      ? {
          status: { ...identity, state: "inactive" },
          message: inactiveSubscriptionNotice,
        }
      : { status: missing };
  const status = {
    ...identity,
    state: "configured",
    type: checked.type,
  } as const;
  if (checked.type === "oauth") {
    const reauthenticate = await subscriptionNeedsSignIn(
      models,
      provider.id,
      signal,
    );
    const allowance = await subscriptionAllowance(models, provider.id, signal);
    return reauthenticate
      ? {
          status: { ...status, reauthenticate: true },
          message: "Sign in again (subscription).",
        }
      : {
          status: allowance === undefined ? status : { ...status, allowance },
          message: "signed in (subscription)",
        };
  }
  if (provider.id !== "openai" && provider.id !== "anthropic") {
    const key = await effectiveApiKey(models, provider.id, signal);
    return key === undefined
      ? { status: missing, message: "No API key could be resolved." }
      : { status, message: "API key configured" };
  }
  try {
    const verification = await verifyLocalProviderApiKey(
      models,
      provider.id,
      signal,
    );
    return {
      status: { ...status, verified: verification === "verified" },
      message:
        verification === "verified"
          ? "signed in (API key)"
          : "Limited API key (HTTP 403). Models access was not verified.",
    };
  } catch (cause) {
    if (!(cause instanceof LocalApiKeyRefusal)) throw cause;
    return { status: missing, message: cause.message };
  }
}

async function status(
  models: LocalAuthModels,
  providerId: string | undefined,
  signal: AbortSignal,
  output: NodeJS.WritableStream,
  saved: () => Promise<readonly SavedCredential[]>,
  interaction?: AuthInteraction,
  inPane = false,
): Promise<LocalAuthResult> {
  const providers = models.getProviders();
  const inactive = inactiveSubscriptions(await saved(), providers);
  const selected =
    providerId === undefined
      ? providers
      : providers.filter((provider) => provider.id === providerId);
  if (providerId !== undefined && selected.length === 0)
    throw unknownProvider(providerId, providers);
  const results: ProviderStatus[] = [];
  for (const provider of selected)
    results.push(
      await providerStatus(
        models,
        provider,
        inactive.some((entry) => entry.providerId === provider.id),
        signal,
      ),
    );
  if (providerId === undefined)
    for (const entry of inactive)
      if (!providers.some((provider) => provider.id === entry.providerId))
        results.push({
          status: { ...entry, state: "inactive" },
          message: inactiveSubscriptionNotice,
        });
  const statuses = results.map(({ status }) => status);
  const login = inPane ? "/login" : "fungi login";
  let others = 0;
  for (const { status, message } of results) {
    if (message === undefined && providerId === undefined) {
      others++;
      continue;
    }
    const label =
      status.providerName === status.providerId
        ? status.providerName
        : `${status.providerName} (${status.providerId})`;
    writeMessage(
      output,
      interaction,
      `${label}: ${message ?? "not signed in"}`,
    );
  }
  if (providerId === undefined)
    writeMessage(
      output,
      interaction,
      statuses.some(
        (entry) =>
          entry.state === "configured" && entry.reauthenticate !== true,
      )
        ? `${String(others)} other providers available. Use ${login} to add one.`
        : `No model connected. Use ${login}.`,
    );
  return {
    kind: "status",
    providers: Object.freeze(statuses.map((entry) => Object.freeze(entry))),
  };
}

// A saved key can be expired, offline or unsupported by the verifier.
// A removed extension can leave a credential with no current registry entry.
async function savedProviders(
  models: LocalAuthModels,
  entries: readonly SavedCredential[],
) {
  const names = new Map(
    models.getProviders().map((provider) => [provider.id, provider.name]),
  );
  return Promise.all(
    entries.map(async ({ providerId, type }) => {
      const status: LocalAuthStatus = {
        providerId,
        providerName: names.get(providerId) ?? providerId,
        type,
        state: "saved",
      };
      if (
        type === "oauth" &&
        (await subscriptionNeedsSignIn(models, providerId))
      )
        return { ...status, reauthenticate: true };
      return status;
    }),
  );
}

async function runCommand(
  command: Exclude<Command, { type: "help" }>,
  models: LocalAuthModels,
  signal: AbortSignal,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  host: LoginHost,
  saved: () => Promise<readonly SavedCredential[]>,
  interaction?: AuthInteraction,
  inPane = false,
): Promise<LocalAuthResult> {
  if (command.type === "status")
    return status(
      models,
      command.provider,
      signal,
      output,
      saved,
      interaction,
      inPane,
    );
  if (command.type === "login") {
    await login(models, command, signal, input, output, host, interaction);
    return { kind: "completed" };
  }
  const stored = (await savedProviders(models, await saved())).map(
    ({ providerId, providerName }) => ({ id: providerId, name: providerName }),
  );
  const candidates =
    command.provider === undefined ||
    stored.some((item) => item.id === command.provider)
      ? stored
      : models.getProviders();
  if (candidates.length === 0) {
    writeMessage(
      output,
      interaction,
      "You're not signed in to any model provider. Nothing to log out of.",
    );
    return { kind: "completed" };
  }
  const provider = await chooseProvider(
    candidates,
    command.provider,
    signal,
    input,
    output,
    interaction,
    "Log out of which provider?",
  );
  await models.logout(provider.id, { signal });
  writeMessage(
    output,
    interaction,
    `${providerLabel(provider)} logout complete.`,
  );
  return { kind: "completed" };
}

function parseCommand(argv: readonly string[]): Command {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: "boolean", short: "h" },
      provider: { type: "string" },
      "auth-type": { type: "string" },
      method: { type: "string" },
    },
  });
  const command = parsed.positionals[0] ?? "help";
  if (parsed.values.help === true || command === "help")
    return { type: "help" };
  if (parsed.positionals.length !== 1) throw new Error(usage());
  const provider = parsed.values.provider;
  const method = parsed.values.method;
  const authType = parseAuthType(parsed.values["auth-type"]);
  if (command === "login") {
    const result: Extract<Command, { type: "login" }> = { type: "login" };
    if (provider !== undefined) result.provider = provider;
    if (authType !== undefined) result.authType = authType;
    if (method !== undefined)
      result.method = method === "device-code" ? "device_code" : method;
    return result;
  }
  if (method !== undefined || authType !== undefined)
    throw new Error("--auth-type and --method apply only to login");
  if (command === "status" || command === "logout") {
    const result: Extract<Command, { type: "status" | "logout" }> = {
      type: command,
    };
    if (provider !== undefined) result.provider = provider;
    return result;
  }
  throw new Error(usage());
}

export async function runLocalAuthCli(
  argv: readonly string[],
  options: LocalAuthCliOptions = {},
): Promise<LocalAuthResult> {
  const output = options.output ?? process.stdout;
  const command = parseCommand(argv);
  if (command.type === "help") {
    output.write(`${usage()}\n`);
    return { kind: "completed" };
  }
  const configRoot = options.configRoot ?? capturePrivateLocalConfigRoot();
  const credentialPath = options.credentialPath ?? configRoot.credentialPath;
  const controller = new AbortController();
  const signals = options.signals ?? process;
  const abort = () => {
    controller.abort();
  };
  signals.once("SIGINT", abort);
  signals.once("SIGTERM", abort);
  const getDeviceId =
    options.getDeviceId ??
    (() => createPrivateCredentialStore(credentialPath).getDeviceId());
  try {
    const saved =
      options.saved ??
      (options.models === undefined
        ? () => createPrivateCredentialStore(credentialPath).list()
        : () => Promise.resolve([]));
    const models =
      options.models ??
      (await openPrivateModels(credentialPath, { configRoot }));
    if (command.type === "status" && options.savedOnly)
      return {
        kind: "status",
        providers: await savedProviders(models, await saved()),
      };
    return await runCommand(
      command,
      models,
      options.interaction?.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, options.interaction.signal]),
      options.input ?? process.stdin,
      output,
      { getDeviceId },
      saved,
      options.interaction,
      options.inPane,
    );
  } catch (cause) {
    if (command.type === "login" && controller.signal.aborted)
      throw Object.assign(
        new Error("Sign-in cancelled. Run fungi login to try again.", {
          cause,
        }),
        { name: "AbortError" },
      );
    throw cause;
  } finally {
    signals.removeListener("SIGINT", abort);
    signals.removeListener("SIGTERM", abort);
  }
}
