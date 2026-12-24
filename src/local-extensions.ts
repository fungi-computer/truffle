import { createHash } from "node:crypto";
import {
  access,
  constants,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Mycelium } from "@fungi.computer/mycelium";
import {
  defineExtension,
  type ExtensionGrantV0,
  type RosteredExtensionV0,
} from "@fungi.computer/shiitake/extensions";
import {
  ExtensionId,
  type ExtensionCapabilityV0,
} from "@fungi.computer/session-wire/extension-contract";

import type { ApiKeyAuth, OAuthAuth } from "@earendil-works/pi-ai";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import npa from "npm-package-arg";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import type {
  LocalLoginContributionV1,
  LocalLoginFactoryV1,
} from "./local-login.js";
import {
  describeExtensionSkills,
  type ExtensionSkillFolder,
} from "./local-skill-source.js";
import {
  activationsSchema,
  capabilities,
} from "./private-local-extension-records.js";
import {
  acquireExtensionOwnerLock,
  extensionArchiveNoticesAreDeferred,
  extensionArchiveNameSchema,
  takePendingExtensionArchiveNoticesUnderOwnerLock,
  writeExtensionArchiveNotice,
} from "./private-local-extension-archive-notice.js";

/**
 * Installed Local extensions. One owner holds the package bytes under
 * `~/.fungi/extensions`, and the activations its typed operations write. A
 * project's client part and program launchers, and an Agent's tools, are
 * separate activations keyed by canonical path. Nothing under a project or
 * Agent store authorizes anything: a copied folder starts disabled.
 *
 * A package may also ship a `skills` folder. Its skills are read in place
 * from the installed package (nothing is copied or symlinked) and only while
 * the Agent's activation opts in, so disabling or removing the extension ends
 * them. This covers Local installed extensions only; Hub-hosted extensions
 * are not covered.
 */

const decodeExtensionId = Schema.decodeUnknownSync(ExtensionId);
const identifier = z.string().regex(/^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/u);
const revisionPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;
const providerIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const loginMethodSchema = z.enum(["subscription", "api_key"]);
/** One model login an extension declares, by provider and method. */
const declaredLogin = z.strictObject({
  providerId: providerIdSchema,
  method: loginMethodSchema,
});

const manifestSchema = z.strictObject({
  id: z.string().transform((value) => decodeExtensionId(value)),
  capabilities: z.array(z.enum(capabilities)).max(10).default([]),
  /** Package-relative folder of skills, offered to an Agent that opts in. */
  skills: z.string().startsWith("./").max(1_024).optional(),
  terminals: z
    .array(
      z.strictObject({
        id: identifier.max(64),
        name: z.string().trim().min(1).max(64),
        description: z.string().max(200).default(""),
        /** A shell key that opens this program beside the focused pane. */
        binding: z
          .string()
          .regex(/^<leader>[a-z]$/u)
          .optional(),
        /** Package-relative executable and its arguments. */
        command: z
          .array(z.string().min(1).max(1_024))
          .min(1)
          .max(32)
          .refine((command) => command[0]?.startsWith("./") === true, {
            message: "Terminal commands run a package-relative executable",
          }),
      }),
    )
    .max(8)
    .default([]),
  /**
   * Empty model-provider login slots this extension may fill. A non-empty list
   * requires a `./logins` export.
   */
  logins: z
    .array(declaredLogin)
    .max(8)
    .refine(
      (logins) =>
        new Set(logins.map((login) => `${login.providerId}/${login.method}`))
          .size === logins.length,
      { message: "A login is declared once per provider and method" },
    )
    .default([]),
});
const packageSchema = z.looseObject({
  name: z.string().min(1).max(214),
  version: z.string().min(1).max(64),
  /** Fungi entries are plain subpath exports. */
  exports: z.record(z.string(), z.string()).default({}),
  fungi: manifestSchema,
});
const terminalRecord = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  binding: z.string().optional(),
  command: z.array(z.string()),
});
const revisionRecord = z.strictObject({
  name: z.string(),
  version: z.string(),
  source: z.string(),
  resolution: z.string(),
  commit: z.string().nullable(),
  directory: z.string(),
  capabilities: z.array(z.enum(capabilities)),
  terminals: z.array(terminalRecord),
  host: z.string().nullable(),
  client: z.string().nullable(),
  skills: z.string().nullable(),
  // New fields default, so an installed.json written before them still parses:
  // readInstalled archives any file that fails to, which would drop every
  // installed extension.
  logins: z.array(declaredLogin).default([]),
  loginsEntry: z.string().nullable().default(null),
});
const installedSchema = z.strictObject({
  extensions: z.record(
    z.string(),
    z.strictObject({
      current: z.string(),
      revisions: z.record(z.string(), revisionRecord),
    }),
  ),
});
const extensionNameNoticeSchema = z.object({
  extensions: z.record(
    z.string(),
    z.object({
      current: z.string(),
      revisions: z.record(
        z.string(),
        z.object({
          name: z.unknown().optional(),
        }),
      ),
    }),
  ),
});
const lockSchema = z.looseObject({
  packages: z.record(z.string(), z.array(z.unknown()).min(1)),
});
const hostModuleSchema = z.looseObject({
  default: z.custom<LocalExtensionFactoryV1>(
    (value) => Predicate.isFunction(value),
    { message: "An extension host entry exports a default factory" },
  ),
});
const fn = z.custom((value) => Predicate.isFunction(value));
const loginsModuleSchema = z.looseObject({
  default: z.custom<LocalLoginFactoryV1>(
    (value) => Predicate.isFunction(value),
    { message: "An extension logins entry exports a default factory" },
  ),
});
/** Pi's own auth objects, checked for the members Pi's collection calls. */
const oauthAuthSchema = z.custom<OAuthAuth>(
  (value) =>
    z
      .looseObject({
        name: z.string().min(1),
        login: fn,
        refresh: fn,
        toAuth: fn,
      })
      .safeParse(value).success,
  { message: "A subscription login contributes Pi's OAuth auth object" },
);
const apiKeyAuthSchema = z.custom<ApiKeyAuth>(
  (value) =>
    z
      .looseObject({ name: z.string().min(1), login: fn, resolve: fn })
      .safeParse(value).success,
  { message: "An API key login contributes Pi's API key auth with a login" },
);
const loginContributionsSchema = z.array(
  z.discriminatedUnion("method", [
    z.looseObject({
      providerId: providerIdSchema,
      method: z.literal("subscription"),
      oauth: oauthAuthSchema,
    }),
    z.looseObject({
      providerId: providerIdSchema,
      method: z.literal("api_key"),
      apiKey: apiKeyAuthSchema,
    }),
  ]),
);
const rosteredSchema = z.looseObject({
  manifest: z.looseObject({
    id: z.string(),
    requests: z.array(z.enum(capabilities)),
  }),
});

type InstalledRevision = z.infer<typeof revisionRecord>;
type Installed = z.infer<typeof installedSchema>;
type Activations = z.infer<typeof activationsSchema>;

export type LocalExtensionFailureReason =
  | "install"
  | "manifest"
  | "artifact"
  | "not-installed"
  | "not-enabled"
  | "no-tools"
  | "no-skills"
  | "no-logins"
  | "not-held"
  | "load";

/** A typed refusal from the extension owner; never reported as usable. */
export class LocalExtensionError extends Error {
  override readonly name = "LocalExtensionError";
  readonly reason: LocalExtensionFailureReason;
  constructor(
    reason: LocalExtensionFailureReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.reason = reason;
  }
}

/**
 * An Agent holds an extension when its store has granted tools, covering every
 * capability of the current revision. Opting into only the extension's skills
 * is not holding it: skills carry no authority to hand its tools on.
 */
function assertAgentHolds(
  held: Activations["agents"][string] | undefined,
  installed: Installed,
  ids: readonly string[],
) {
  const missing = ids.filter((id) => {
    const activation = held?.[id];
    if (activation === undefined || activation.capabilities.length === 0)
      return true;
    const entry = installed.extensions[id];
    const needed =
      (entry === undefined ? undefined : entry.revisions[entry.current])
        ?.capabilities ?? [];
    return !needed.every((capability) =>
      activation.capabilities.includes(capability),
    );
  });
  if (missing.length > 0)
    throw new LocalExtensionError(
      "not-held",
      `An Agent cannot give ${missing.join(", ")} to another Agent: it does not hold ${missing.length === 1 ? "it" : "them"} itself`,
    );
}

/**
 * The host port an installed extension's `./host` factory receives: the
 * host's own extension SDK instances and this project's private runtime
 * directory, which its terminal programs also receive.
 */
export type LocalExtensionHostV1 = Readonly<{
  runtimeDirectory: string;
  defineExtension: typeof defineExtension;
  Mycelium: typeof Mycelium;
  z: typeof z;
}>;

/** What an installed package's `./host` entry exports by default. */
export type LocalExtensionFactoryV1 = (
  host: LocalExtensionHostV1,
) => RosteredExtensionV0 | Promise<RosteredExtensionV0>;

/** What `add` reports: the summary plus the names of the skills it ships. */
export type LocalInstalledExtension = LocalExtensionSummary &
  Readonly<{
    skills: readonly string[]; /** Where an older version stays in use after this install. */
    olderUses: readonly OlderExtensionUse[];
  }>;

export type LocalExtensionSummary = Readonly<{
  id: string;
  revision: string;
  version: string;
  source: string;
  commit: string | null;
  capabilities: readonly ExtensionCapabilityV0[];
  terminals: readonly string[];
  /** Model login slots it declares, as `<provider> <method>`. */
  logins: readonly string[];
}>;

/** One program a project-enabled extension may open in a terminal pane. */
export type LocalExtensionTerminal = Readonly<{
  extensionId: string;
  terminalId: string;
  name: string;
  description: string;
  /** A shell key that opens this program beside the focused pane. */
  binding?: string;
  /** Absolute executable followed by its arguments. */
  command: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
}>;

export type LocalProjectExtensions = Readonly<{
  /** Absolute client entries for the ordinary client-extension loader. */
  clients: readonly string[];
  terminals: readonly LocalExtensionTerminal[];
  diagnostics: readonly Error[];
}>;

export type LocalAgentExtensions = Readonly<{
  roster: readonly RosteredExtensionV0[];
  grants: readonly ExtensionGrantV0[];
  /** Skills folders of extensions this Agent opted into, read in place. */
  skills: readonly ExtensionSkillFolder[];
  /** Extensions left out of this Agent's roster, and why. */
  diagnostics: readonly Readonly<{ extensionId: string; error: Error }>[];
}>;

/** One login an enabled extension contributes, before the host merges it. */
export type LocalExtensionLogin = Readonly<{
  extensionId: string;
  contribution: LocalLoginContributionV1;
}>;

export type LocalExtensionLogins = Readonly<{
  contributions: readonly LocalExtensionLogin[];
  /** Enabled extensions that contribute nothing, and why. */
  diagnostics: readonly Readonly<{ extensionId: string; error: Error }>[];
}>;

/**
 * How long one extension's `./logins` entry may take to load and return its
 * contributions. Every model collection waits for it, so a module that never
 * settles must cost a bounded delay, not login, doctor and every Agent start.
 */
export const loginsLoadTimeoutMs = 5_000;

export type LocalExtensionsOptions = Readonly<{
  /** The selected user home that owns `.fungi/extensions`. */
  home: string;
  /** Overrides `loginsLoadTimeoutMs`; tests use a short one. */
  loginsTimeoutMs?: number;
}>;

/** Entries that already ran out of time in this process; they are not awaited again. */
const unsettledLoginEntries = new Set<string>();

/** Settle `work`, or fail with `timeout()` once `ms` have passed. */
async function settleWithin<T>(
  work: Promise<T>,
  ms: number,
  timeout: () => Error,
): Promise<T> {
  const cancel = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { signal: cancel.signal }).then(() => {
        throw timeout();
      }),
    ]);
  } finally {
    cancel.abort();
  }
}

/**
 * What a write puts on disk. The login fields exist only when they hold
 * something, so a file that uses no logins keeps the shape an older Fungi, or a
 * still-running older service, reads with its strict schemas. Those readers
 * archive a registry they cannot parse, which would drop every installed
 * extension. Reading restores the defaults.
 */
type RevisionOnDisk = Omit<InstalledRevision, "logins" | "loginsEntry"> &
  Partial<Pick<InstalledRevision, "logins" | "loginsEntry">>;

function revisionOnDisk({
  logins,
  loginsEntry,
  ...record
}: InstalledRevision): RevisionOnDisk {
  const onDisk: RevisionOnDisk = record;
  if (logins.length > 0) onDisk.logins = logins;
  if (loginsEntry !== null) onDisk.loginsEntry = loginsEntry;
  return onDisk;
}

/** One place that keeps using an older version until a person enables it again. */
export type OlderExtensionUse = Readonly<{
  version: string;
  use:
    | Readonly<{ kind: "project"; folder: string }>
    | Readonly<{ kind: "agent" | "skills"; store: string }>
    | Readonly<{ kind: "logins" }>;
}>;

/** An install moves no activation: a new version may ask for more. */
function usesOfOtherRevisions(
  installed: Installed,
  activations: Activations,
  id: string,
  revision: string,
): readonly OlderExtensionUse[] {
  const older = (
    selected: string | undefined,
    use: OlderExtensionUse["use"],
  ): OlderExtensionUse[] =>
    selected === undefined || selected === revision
      ? []
      : [
          {
            version:
              installed.extensions[id]?.revisions[selected]?.version ??
              selected,
            use,
          },
        ];
  return [
    ...Object.entries(activations.projects).flatMap(([folder, enabled]) =>
      older(enabled[id], { kind: "project", folder }),
    ),
    ...Object.entries(activations.agents).flatMap(([store, enabled]) =>
      older(enabled[id]?.revision, {
        kind: enabled[id]?.capabilities.length === 0 ? "skills" : "agent",
        store,
      }),
    ),
    ...older(activations.logins[id], { kind: "logins" }),
  ];
}

function installedOnDisk(installed: Installed) {
  return {
    extensions: Object.fromEntries(
      Object.entries(installed.extensions).map(([id, entry]) => [
        id,
        {
          ...entry,
          revisions: Object.fromEntries(
            Object.entries(entry.revisions).map(([revision, record]) => [
              revision,
              revisionOnDisk(record),
            ]),
          ),
        },
      ]),
    ),
  };
}

type ActivationsOnDisk = Omit<Activations, "logins"> &
  Partial<Pick<Activations, "logins">>;

function activationsOnDisk({
  logins,
  ...activations
}: Activations): ActivationsOnDisk {
  const onDisk: ActivationsOnDisk = activations;
  if (Object.keys(logins).length > 0) onDisk.logins = logins;
  return onDisk;
}

/** `<provider> <method>` for each login, the form the CLI prints. */
function describeLogins(
  logins: readonly Readonly<{ providerId: string; method: string }>[],
): readonly string[] {
  return logins.map((login) => `${login.providerId} ${login.method}`);
}

function failure(cause: unknown) {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function absent(cause: unknown) {
  return (
    cause instanceof Error &&
    "code" in cause &&
    (cause.code === "ENOENT" || cause.code === "ENOTDIR")
  );
}

/** Open the one extension owner for a user home. */
export function localExtensions(options: LocalExtensionsOptions) {
  const root = join(resolve(options.home), ".fungi", "extensions");
  const installedPath = join(root, "installed.json");
  const activationsPath = join(root, "activations.json");

  async function readJson<T>(
    path: string,
    schema: z.ZodType<T>,
    empty: T,
    remedy: string,
  ): Promise<T> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (cause) {
      if (absent(cause)) return empty;
      throw cause;
    }
    const parsed = schema.safeParse(JSON.parse(text));
    if (!parsed.success)
      throw new LocalExtensionError(
        "install",
        `${path} is from an earlier extension format; ${remedy}`,
        { cause: parsed.error },
      );
    return parsed.data;
  }
  function extensionNamesForNotice(text: string): readonly string[] {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return [];
    }
    const parsed = extensionNameNoticeSchema.safeParse(value);
    if (!parsed.success) return [];
    return [
      ...new Set(
        Object.entries(parsed.data.extensions).flatMap(([id, extension]) => {
          if (!Object.hasOwn(extension.revisions, extension.current)) return [];
          const revision = extension.revisions[extension.current];
          if (revision === undefined) return [];
          const revisionName = extensionArchiveNameSchema.safeParse(
            revision.name,
          );
          const idName = extensionArchiveNameSchema.safeParse(id);
          const name = revisionName.success ? revisionName : idName;
          return name.success ? [name.data] : [];
        }),
      ),
    ];
  }
  async function archiveInstalled(text: string): Promise<Installed> {
    const names = extensionNamesForNotice(text);
    const archiveRoot = join(resolve(options.home), ".fungi", "archive");
    await mkdir(archiveRoot, { recursive: true, mode: 0o700 });
    for (let suffix = 1; suffix <= 9; suffix += 1) {
      const slug = "unversioned";
      const directory = join(archiveRoot, slug, "extensions");
      const filename =
        suffix === 1 ? "installed.json" : `installed-${suffix.toString()}.json`;
      const destination = join(directory, filename);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const reservation = await open(destination, "wx", 0o600).catch(
        (cause: unknown) => {
          if (
            cause instanceof Error &&
            "code" in cause &&
            cause.code === "EEXIST"
          )
            return undefined;
          throw cause;
        },
      );
      if (reservation === undefined) continue;
      try {
        await rename(installedPath, destination);
      } catch (cause) {
        if (absent(cause)) return { extensions: {} };
        throw new LocalExtensionError(
          "install",
          `Could not archive ${installedPath} at ${destination}`,
          { cause },
        );
      } finally {
        await reservation.close();
      }
      await writeExtensionArchiveNotice(options.home, slug, filename, names);
      if (!extensionArchiveNoticesAreDeferred(options.home)) {
        const pending = await takePendingExtensionArchiveNoticesUnderOwnerLock(
          options.home,
        );
        for (const message of pending) process.stderr.write(`${message}\n`);
      }
      return { extensions: {} };
    }
    throw new LocalExtensionError(
      "install",
      `Could not archive ${installedPath}: every unversioned archive destination already exists`,
    );
  }
  async function readInstalled(underOwnerLock = false): Promise<Installed> {
    let text: string;
    try {
      text = await readFile(installedPath, "utf8");
    } catch (cause) {
      if (absent(cause)) return { extensions: {} };
      throw cause;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = undefined;
    }
    const parsed = installedSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    if (!underOwnerLock) {
      const release = await acquireExtensionOwnerLock(root);
      try {
        return await readInstalled(true);
      } finally {
        await release();
      }
    }
    return archiveInstalled(text);
  }
  const readActivations = () =>
    readJson(
      activationsPath,
      activationsSchema,
      { projects: {}, agents: {}, logins: {} },
      "delete it, then re-enable your extensions",
    );

  /** Serialize owner writes across CLI and service processes. */
  async function update<T>(
    change: (installed: Installed, activations: Activations) => T,
  ): Promise<T> {
    const release = await acquireExtensionOwnerLock(root);
    try {
      const installed = await readInstalled(true);
      const activations = await readActivations();
      const result = change(installed, activations);
      const options = { encoding: "utf8", fsync: true, mode: 0o600 } as const;
      await writeFileAtomic(
        installedPath,
        `${JSON.stringify(installedOnDisk(installed), null, 2)}\n`,
        options,
      );
      await writeFileAtomic(
        activationsPath,
        `${JSON.stringify(activationsOnDisk(activations), null, 2)}\n`,
        options,
      );
      return result;
    } finally {
      await release();
    }
  }

  function currentRevision(installed: Installed, id: string) {
    const entry = installed.extensions[id];
    const revision =
      entry === undefined ? undefined : entry.revisions[entry.current];
    if (entry === undefined || revision === undefined)
      throw new LocalExtensionError(
        "not-installed",
        `Extension ${id} is not installed`,
      );
    return { revision: entry.current, record: revision };
  }

  /** A 0700 directory shared by one project's programs and Agent tools. */
  async function runtimeDirectory(projectRoot: string, id: string) {
    const project = createHash("sha256")
      .update(await realpath(projectRoot))
      .digest("hex")
      .slice(0, 16);
    const directory = join(root, "run", project, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  }

  /** A declared `./host`, `./client` or `./logins` export must exist in the installed package. */
  async function declaredEntry(
    directory: string,
    exports: Readonly<Record<string, string>>,
    subpath: "./host" | "./client" | "./logins",
  ) {
    const target = exports[subpath];
    if (target === undefined) return null;
    const path = resolve(directory, target);
    if (!path.startsWith(`${directory}${sep}`))
      throw new LocalExtensionError(
        "manifest",
        `${subpath} must point inside its package`,
      );
    try {
      await access(path, constants.R_OK);
    } catch (cause) {
      throw new LocalExtensionError(
        "artifact",
        `The package declares ${subpath} but ${target} is not built`,
        { cause },
      );
    }
    return path;
  }

  /** A declared skills folder must be a directory inside the package. */
  async function declaredSkills(
    directory: string,
    declared: string | undefined,
  ) {
    if (declared === undefined) return null;
    const path = resolve(directory, declared);
    if (!path.startsWith(`${directory}${sep}`))
      throw new LocalExtensionError(
        "manifest",
        "skills must point inside its package",
      );
    try {
      const real = await realpath(path);
      if (!real.startsWith(`${await realpath(directory)}${sep}`))
        throw new LocalExtensionError(
          "manifest",
          "skills must point inside its package",
        );
      if (!(await stat(real)).isDirectory())
        throw new LocalExtensionError(
          "artifact",
          `The package declares skills but ${declared} is not a directory`,
        );
    } catch (cause) {
      if (cause instanceof LocalExtensionError) throw cause;
      throw new LocalExtensionError(
        "artifact",
        `The package declares skills but ${declared} is not in the installed package`,
        { cause },
      );
    }
    return path;
  }

  return {
    root,

    /**
     * Install a package with the shipped Bun package manager (lifecycle
     * scripts disabled) and record the exact resolved revision. A Git source
     * is pinned to the commit Bun's lockfile resolved; updating is another
     * explicit `add`. Missing declared artifacts are a refusal.
     */
    async add(source: string, cwd: string): Promise<LocalInstalledExtension> {
      if (source.length === 0)
        throw new LocalExtensionError(
          "install",
          "An extension source is required",
        );
      // Bun installs in private staging, not the caller's project. Let the
      // maintained package-spec parser resolve only local sources there first;
      // leave Git and registry specifications to Bun unchanged.
      const parsed = npa(source, cwd);
      const installSource =
        parsed.type === "directory" || parsed.type === "file"
          ? z.string().parse(parsed.fetchSpec)
          : source;
      await mkdir(join(root, "staging"), { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(join(root, "staging", "install-"));
      try {
        const runBun = async (args: readonly string[], directory: string) => {
          const child = Bun.spawn([process.execPath, ...args], {
            cwd: directory,
            // A private cache resolves the named ref afresh instead of a
            // cached checkout of an earlier commit.
            env: {
              ...process.env,
              BUN_BE_BUN: "1",
              BUN_INSTALL_CACHE_DIR: join(staging, ".install-cache"),
            },
            stdout: "ignore",
            stderr: "pipe",
          });
          const [status, stderr] = await Promise.all([
            child.exited,
            new Response(child.stderr).text(),
          ]);
          if (status !== 0)
            throw new LocalExtensionError(
              "install",
              `Could not install ${source}: ${stderr.trim().slice(0, 2_000)}`,
            );
        };
        // Bun links a directory dependency's files back to its source, even
        // with --backend=copyfile. Its ordinary pack operation supplies an
        // isolated package snapshot and the install lock supplies its integrity.
        // Both operations keep lifecycle scripts disabled.
        const archive = join(staging, "source.tgz");
        if (parsed.type === "directory")
          await runBun(
            ["pm", "pack", "--ignore-scripts", "--filename", archive],
            installSource,
          );
        await writeFile(
          join(staging, "package.json"),
          `${JSON.stringify({ private: true })}\n`,
        );
        await runBun(
          [
            "add",
            "--ignore-scripts",
            parsed.type === "directory" ? archive : installSource,
          ],
          staging,
        );
        const lock = lockSchema.parse(
          Bun.JSONC.parse(await readFile(join(staging, "bun.lock"), "utf8")),
        );
        const dependencies = Object.keys(
          z
            .looseObject({ dependencies: z.record(z.string(), z.string()) })
            .parse(
              JSON.parse(await readFile(join(staging, "package.json"), "utf8")),
            ).dependencies,
        );
        const name = dependencies[0];
        if (name === undefined || dependencies.length !== 1)
          throw new LocalExtensionError(
            "install",
            `${source} did not install exactly one package`,
          );
        const directory = join(staging, "node_modules", ...name.split("/"));
        const pkg = packageSchema.safeParse(
          JSON.parse(await readFile(join(directory, "package.json"), "utf8")),
        );
        if (!pkg.success)
          throw new LocalExtensionError(
            "manifest",
            `${source} does not declare a Fungi extension in package.json "fungi"`,
            { cause: pkg.error },
          );
        const selected = { name, directory, pkg: pkg.data };
        const entry = lock.packages[selected.name] ?? [];
        const resolution = z.string().parse(entry[0]);
        const pinned = z.string().safeParse(entry[2]);
        const git = /#([0-9a-f]{40})$/u.exec(resolution);
        const commit = git?.[1] ?? null;
        const manifest = selected.pkg.fungi;
        const host = await declaredEntry(
          selected.directory,
          selected.pkg.exports,
          "./host",
        );
        const client = await declaredEntry(
          selected.directory,
          selected.pkg.exports,
          "./client",
        );
        const loginsEntry = await declaredEntry(
          selected.directory,
          selected.pkg.exports,
          "./logins",
        );
        if (manifest.logins.length > 0 && loginsEntry === null)
          throw new LocalExtensionError(
            "artifact",
            `${manifest.id} declares model logins but its package exports no ./logins entry`,
          );
        const skills = await declaredSkills(
          selected.directory,
          manifest.skills,
        );
        const skillNames =
          skills === null
            ? []
            : (
                await describeExtensionSkills(
                  { extensionId: manifest.id, directory: skills },
                  AbortSignal.timeout(10_000),
                )
              ).skills.map((skill) => skill.name);
        if (skills !== null && skillNames.length === 0)
          throw new LocalExtensionError(
            "artifact",
            `${manifest.id} declares skills but ${manifest.skills ?? ""} contains none`,
          );
        if (manifest.capabilities.length > 0 && host === null)
          throw new LocalExtensionError(
            "artifact",
            `${manifest.id} declares Agent capabilities but its package exports no ./host entry`,
          );
        for (const terminal of manifest.terminals) {
          const executable = resolve(
            selected.directory,
            terminal.command[0] ?? "",
          );
          if (!executable.startsWith(`${selected.directory}${sep}`))
            throw new LocalExtensionError(
              "manifest",
              `Terminal ${terminal.id} must run a file inside its package`,
            );
          try {
            await access(executable, constants.X_OK);
          } catch (cause) {
            throw new LocalExtensionError(
              "artifact",
              `Terminal ${terminal.id} program ${terminal.command[0] ?? ""} is not an executable file in the installed package`,
              { cause },
            );
          }
        }
        const revision =
          commit ??
          (pinned.success
            ? `${selected.pkg.version}-${createHash("sha256").update(pinned.data).digest("hex").slice(0, 12)}`
            : selected.pkg.version);
        if (!revisionPattern.test(revision))
          throw new LocalExtensionError(
            "manifest",
            "Installed revision is not representable",
          );
        const target = join(root, "packages", manifest.id, revision);
        const packageDirectory = join(
          target,
          "node_modules",
          ...selected.name.split("/"),
        );
        const record: InstalledRevision = {
          name: selected.name,
          version: selected.pkg.version,
          source,
          resolution,
          commit,
          directory: packageDirectory,
          capabilities: manifest.capabilities,
          terminals: manifest.terminals,
          host:
            host === null
              ? null
              : join(target, host.slice(staging.length + sep.length)),
          client:
            client === null
              ? null
              : join(target, client.slice(staging.length + sep.length)),
          skills:
            skills === null
              ? null
              : join(target, skills.slice(staging.length + sep.length)),
          logins: manifest.logins,
          loginsEntry:
            loginsEntry === null
              ? null
              : join(target, loginsEntry.slice(staging.length + sep.length)),
        };
        const olderUses = await update((installed, activations) => {
          const existing = installed.extensions[manifest.id];
          installed.extensions[manifest.id] = {
            current: revision,
            revisions: { ...existing?.revisions, [revision]: record },
          };
          return usesOfOtherRevisions(
            installed,
            activations,
            manifest.id,
            revision,
          );
        });
        await mkdir(join(root, "packages", manifest.id), { recursive: true });
        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
        return {
          id: manifest.id,
          revision,
          version: record.version,
          source,
          commit,
          capabilities: record.capabilities,
          terminals: record.terminals.map((terminal) => terminal.id),
          logins: describeLogins(record.logins),
          skills: skillNames,
          olderUses,
        };
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },

    /** Remove the package and every activation that references it. */
    async remove(id: string): Promise<boolean> {
      const removed = await update((installed, activations) => {
        if (installed.extensions[id] === undefined) return false;
        Reflect.deleteProperty(installed.extensions, id);
        for (const project of Object.values(activations.projects))
          Reflect.deleteProperty(project, id);
        for (const agent of Object.values(activations.agents))
          Reflect.deleteProperty(agent, id);
        Reflect.deleteProperty(activations.logins, id);
        return true;
      });
      // Loaded code and running programs keep their open files until their
      // own owners end; new owners can no longer select this package.
      await rm(join(root, "packages", id), { recursive: true, force: true });
      return removed;
    },

    async list(): Promise<readonly LocalExtensionSummary[]> {
      const installed = await readInstalled();
      return Object.entries(installed.extensions).flatMap(([id, entry]) => {
        const record = entry.revisions[entry.current];
        return record === undefined
          ? []
          : [
              {
                id,
                revision: entry.current,
                version: record.version,
                source: record.source,
                commit: record.commit,
                capabilities: record.capabilities,
                terminals: record.terminals.map((terminal) => terminal.id),
                logins: describeLogins(record.logins),
              },
            ];
      });
    },

    /** Enable the current revision's client part and programs for a project. */
    async enableProject(projectRoot: string, id: string) {
      const project = await realpath(projectRoot);
      return update((installed, activations) => {
        const { revision } = currentRevision(installed, id);
        activations.projects[project] = {
          ...activations.projects[project],
          [id]: revision,
        };
        return revision;
      });
    },

    async disableProject(projectRoot: string, id: string) {
      const project = await realpath(projectRoot);
      return update((_installed, activations) => {
        const enabled = activations.projects[project];
        if (enabled?.[id] === undefined) return false;
        Reflect.deleteProperty(enabled, id);
        return true;
      });
    },

    /**
     * Let the current revision fill the empty model login slots it declares.
     * User wide: a credential belongs to one person on this machine, so no
     * project or Agent store scopes it. It applies the next time a model
     * collection opens.
     */
    async enableLogins(id: string) {
      return update((installed, activations) => {
        const { revision, record } = currentRevision(installed, id);
        if (record.loginsEntry === null || record.logins.length === 0)
          throw new LocalExtensionError(
            "no-logins",
            `Extension ${id} declares no model logins`,
          );
        activations.logins[id] = revision;
        return { revision, logins: describeLogins(record.logins) };
      });
    },

    async disableLogins(id: string) {
      return update((_installed, activations) => {
        if (activations.logins[id] === undefined) return false;
        Reflect.deleteProperty(activations.logins, id);
        return true;
      });
    },

    /**
     * What the enabled extensions contribute to model login slots. A module
     * that fails to load, or whose contributions differ from its declaration,
     * contributes nothing and yields a typed diagnostic; it is never a
     * signed-in login. The host decides which contributions it accepts.
     */
    async logins(): Promise<LocalExtensionLogins> {
      const [installed, activations] = await Promise.all([
        readInstalled(),
        readActivations(),
      ]);
      return loadLogins(installed, activations);
    },

    /**
     * The one check that an Agent holds an extension: refuses with
     * `not-held`, naming every id it lacks. Callers needing a whole request
     * judged before any effect call this first; `enableAgent` applies it too.
     */
    async assertHeldByAgent(
      agentStoreDirectory: string,
      ids: readonly string[],
    ) {
      const store = await realpath(agentStoreDirectory);
      const [installed, activations] = await Promise.all([
        readInstalled(),
        readActivations(),
      ]);
      assertAgentHolds(activations.agents[store], installed, ids);
    },

    /**
     * Grant one Agent store the current revision's declared capabilities.
     * Running work keeps its captured roster; the Agent applies this when it
     * next opens. A human (the CLI) names no requester. When an Agent asks, it
     * must hold the extension itself.
     */
    async enableAgent(
      storeDirectory: string,
      id: string,
      requester?: Readonly<{ agentStoreDirectory: string }>,
    ) {
      const store = await realpath(storeDirectory);
      const requesterStore =
        requester === undefined
          ? undefined
          : await realpath(requester.agentStoreDirectory);
      return update((installed, activations) => {
        if (requesterStore !== undefined)
          assertAgentHolds(activations.agents[requesterStore], installed, [id]);
        const { revision, record } = currentRevision(installed, id);
        if (record.host === null || record.capabilities.length === 0)
          throw new LocalExtensionError(
            "no-tools",
            `Extension ${id} declares no Agent capabilities`,
          );
        const skills =
          activations.agents[store]?.[id]?.skills === true &&
          record.skills !== null;
        activations.agents[store] = {
          ...activations.agents[store],
          [id]: { revision, capabilities: record.capabilities, skills },
        };
        return { revision, capabilities: record.capabilities, skills };
      });
    },

    /**
     * Opt one Agent store into the skills the extension ships, without
     * granting any tools. An existing activation keeps its revision and its
     * capabilities; a new one carries none.
     */
    async enableAgentSkills(storeDirectory: string, id: string) {
      const store = await realpath(storeDirectory);
      return update((installed, activations) => {
        const current = currentRevision(installed, id);
        const prior = activations.agents[store]?.[id];
        const revision = prior?.revision ?? current.revision;
        const record = installed.extensions[id]?.revisions[revision];
        if (!record?.skills)
          throw new LocalExtensionError(
            "no-skills",
            `Extension ${id}@${revision} ships no skills`,
          );
        activations.agents[store] = {
          ...activations.agents[store],
          [id]: {
            revision,
            capabilities: prior?.capabilities ?? [],
            skills: true,
          },
        };
        return revision;
      });
    },

    /**
     * Turn only the skills off. Tools stay granted; an activation left with
     * neither is removed.
     */
    async disableAgentSkills(storeDirectory: string, id: string) {
      const store = await realpath(storeDirectory);
      return update((_installed, activations) => {
        const enabled = activations.agents[store];
        const activation = enabled?.[id];
        if (enabled === undefined || activation?.skills !== true) return false;
        if (activation.capabilities.length === 0)
          Reflect.deleteProperty(enabled, id);
        else enabled[id] = { ...activation, skills: false };
        return true;
      });
    },

    async disableAgent(storeDirectory: string, id: string) {
      const store = await realpath(storeDirectory);
      return update((_installed, activations) => {
        const enabled = activations.agents[store];
        if (enabled?.[id] === undefined) return false;
        Reflect.deleteProperty(enabled, id);
        return true;
      });
    },

    /** The project's enabled client entries and program launchers. */
    async project(projectRoot: string): Promise<LocalProjectExtensions> {
      const project = await realpath(projectRoot);
      const [installed, activations] = await Promise.all([
        readInstalled(),
        readActivations(),
      ]);
      const clients: string[] = [];
      const terminals: LocalExtensionTerminal[] = [];
      const diagnostics: Error[] = [];
      for (const [id, revision] of Object.entries(
        activations.projects[project] ?? {},
      )) {
        const record = installed.extensions[id]?.revisions[revision];
        if (record === undefined) {
          diagnostics.push(
            new LocalExtensionError(
              "not-installed",
              `Extension ${id}@${revision} is enabled but not installed`,
            ),
          );
          continue;
        }
        if (record.client !== null) clients.push(record.client);
        const runtime = await runtimeDirectory(project, id);
        for (const terminal of record.terminals) {
          const launcher = {
            extensionId: id,
            terminalId: terminal.id,
            name: terminal.name,
            description: terminal.description,
            command: [
              resolve(record.directory, terminal.command[0] ?? ""),
              ...terminal.command.slice(1),
            ],
            cwd: project,
            env: {
              FUNGI_EXTENSION_ID: id,
              FUNGI_PROJECT_ROOT: project,
              FUNGI_EXTENSION_RUNTIME_DIR: runtime,
            },
          };
          terminals.push(
            terminal.binding === undefined
              ? launcher
              : { ...launcher, binding: terminal.binding },
          );
        }
      }
      return { clients, terminals, diagnostics };
    },

    /** Capture validated records so one reload cannot mix file generations. */
    async captureAgent() {
      const [installed, activations] = await Promise.all([
        readInstalled(),
        readActivations(),
      ]);
      return (storeDirectory: string, projectRoot: string) =>
        loadAgent(installed, activations, storeDirectory, projectRoot);
    },
    async agent(storeDirectory: string, projectRoot: string) {
      return loadAgent(
        await readInstalled(),
        await readActivations(),
        storeDirectory,
        projectRoot,
      );
    },
  };

  async function loadLogins(
    installed: z.infer<typeof installedSchema>,
    activations: z.infer<typeof activationsSchema>,
  ): Promise<LocalExtensionLogins> {
    const contributions: LocalExtensionLogin[] = [];
    const diagnostics: { extensionId: string; error: Error }[] = [];
    const timeoutMs = options.loginsTimeoutMs ?? loginsLoadTimeoutMs;
    for (const [id, revision] of Object.entries(activations.logins).sort(
      ([left], [right]) => left.localeCompare(right),
    )) {
      const record = installed.extensions[id]?.revisions[revision];
      try {
        if (record === undefined)
          throw new LocalExtensionError(
            "not-installed",
            `Extension ${id}@${revision} is enabled for logins but not installed`,
          );
        if (record.loginsEntry === null)
          throw new LocalExtensionError(
            "not-installed",
            `Extension ${id}@${revision} is enabled for logins but its logins entry is not installed`,
          );
        const entry = record.loginsEntry;
        const unsettled = () =>
          new LocalExtensionError(
            "load",
            `Extension ${id} logins did not finish loading within ${String(timeoutMs)} ms and are skipped`,
          );
        // A module that already hung is still pending; waiting again would
        // charge every later collection the same delay.
        if (unsettledLoginEntries.has(entry)) throw unsettled();
        const returned = await settleWithin(
          (async () => {
            const module = loginsModuleSchema.parse(
              await import(pathToFileURL(entry).href),
            );
            return loginContributionsSchema.parse(await module.default({ z }));
          })(),
          timeoutMs,
          () => {
            unsettledLoginEntries.add(entry);
            return unsettled();
          },
        );
        const offered = returned.map(
          (contribution): LocalLoginContributionV1 =>
            contribution.method === "subscription"
              ? {
                  providerId: contribution.providerId,
                  method: contribution.method,
                  oauth: contribution.oauth,
                }
              : {
                  providerId: contribution.providerId,
                  method: contribution.method,
                  apiKey: contribution.apiKey,
                },
        );
        const declared = describeLogins(record.logins);
        const offeredNames = describeLogins(offered);
        if (
          offeredNames.length !== declared.length ||
          !declared.every((name) => offeredNames.includes(name))
        )
          throw new LocalExtensionError(
            "load",
            `Extension ${id} contributes ${offeredNames.join(", ") || "no logins"} but declares ${declared.join(", ")}`,
          );
        for (const contribution of offered)
          contributions.push({ extensionId: id, contribution });
      } catch (cause) {
        diagnostics.push({
          extensionId: id,
          error:
            cause instanceof LocalExtensionError
              ? cause
              : new LocalExtensionError(
                  "load",
                  `Extension ${id} logins could not load`,
                  { cause: failure(cause) },
                ),
        });
      }
    }
    return { contributions, diagnostics };
  }

  async function loadAgent(
    installed: z.infer<typeof installedSchema>,
    activations: z.infer<typeof activationsSchema>,
    storeDirectory: string,
    projectRoot: string,
  ): Promise<LocalAgentExtensions> {
    const store = await realpath(storeDirectory);
    const roster: RosteredExtensionV0[] = [];
    const grants: ExtensionGrantV0[] = [];
    const skills: ExtensionSkillFolder[] = [];
    const diagnostics: { extensionId: string; error: Error }[] = [];
    for (const [id, activation] of Object.entries(
      activations.agents[store] ?? {},
    )) {
      const record = installed.extensions[id]?.revisions[activation.revision];
      try {
        if (record === undefined)
          throw new LocalExtensionError(
            "not-installed",
            `Extension ${id}@${activation.revision} is enabled but not installed`,
          );
        if (activation.skills && record.skills !== null)
          skills.push({ extensionId: id, directory: record.skills });
        // A skills-only activation grants no tools and loads no host code.
        if (activation.capabilities.length === 0) continue;
        if (record.host === null)
          throw new LocalExtensionError(
            "not-installed",
            `Extension ${id}@${activation.revision} is enabled but its host entry is not installed`,
          );
        const module = hostModuleSchema.parse(
          await import(pathToFileURL(record.host).href),
        );
        const extension = await module.default({
          runtimeDirectory: await runtimeDirectory(projectRoot, id),
          defineExtension,
          Mycelium,
          z,
        });
        const parsed = rosteredSchema.parse(extension);
        if (parsed.manifest.id !== id)
          throw new LocalExtensionError(
            "load",
            `Extension ${id} host returned ${parsed.manifest.id}`,
          );
        const requested = new Set(parsed.manifest.requests);
        roster.push(
          z
            .custom<RosteredExtensionV0>(
              (value) => rosteredSchema.safeParse(value).success,
            )
            .parse(extension),
        );
        grants.push({
          id: decodeExtensionId(id),
          capabilities: activation.capabilities.filter((capability) =>
            requested.has(capability),
          ),
        });
      } catch (cause) {
        diagnostics.push({
          extensionId: id,
          error:
            cause instanceof LocalExtensionError
              ? cause
              : new LocalExtensionError(
                  "load",
                  `Extension ${id} could not load`,
                  { cause: failure(cause) },
                ),
        });
      }
    }
    // Same skill name in two extensions: the lower extension id wins, always.
    skills.sort((a, b) => a.extensionId.localeCompare(b.extensionId));
    return { roster, grants, skills, diagnostics };
  }
}

export type LocalExtensions = ReturnType<typeof localExtensions>;
