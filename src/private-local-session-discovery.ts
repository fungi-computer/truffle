import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import * as Effect from "effect/Effect";
import { parseModelPreferenceJson } from "@fungi.computer/session-wire/model-preference";
import { z } from "zod";
import { localPermissionModeSchema } from "./private-local-permission-mode.js";
import {
  identityBaselineColumns,
  identityColumnNames,
  selectIdentitySql,
} from "./private-local-identity.js";
import { readAgentDefaultModelJson } from "./private-local-agent-default-model.js";
import {
  localAgentFolderSchema,
  resolveAgentFolder,
} from "./private-local-sandbox-policy.js";
import { createStoreReadCache } from "./private-local-store-read-cache.js";
import { createLocalFailureLogger } from "./log-event.js";
import {
  readSessionSummaries,
  readWoodstockStoreProtocol,
  type StoredSessionSummary,
} from "@fungi.computer/shiitake/effect";

import type {
  PrivateLocalAgentChoice,
  PrivateLocalServiceManager,
  PrivateLocalDiscoveryOptions,
  PrivateLocalSessionChoice,
  PrivateLocalSessionDiscovery,
  PrivateLocalSessionProblem,
} from "./private-local-service-contract.js";
import {
  createPrivateSqliteOwner,
  openPrivateReadOnlySqliteDatabase,
  type NativeOutput,
  type PrivateSqliteDatabase,
} from "./private-sqlite-owner.js";
import {
  privateSqliteFailureCode,
  type PrivateSqliteFailureCode,
} from "./private-sqlite-failure.js";

export type LocalSummary = StoredSessionSummary &
  Readonly<{ databasePath: string; sessionId: string }>;

type Candidate = Readonly<{ path: string }>;

function compareSummaries(left: LocalSummary, right: LocalSummary): number {
  return (
    right.updatedAt - left.updatedAt ||
    right.createdAt - left.createdAt ||
    left.title.localeCompare(right.title) ||
    left.databasePath.localeCompare(right.databasePath) ||
    left.sessionId.localeCompare(right.sessionId)
  );
}

class LocalSessionDiscoveryError extends Error {
  readonly folder: string | undefined;
  constructor(
    readonly kind: PrivateLocalSessionProblem["kind"],
    options?: ErrorOptions & { folder?: string },
  ) {
    super("Local session store could not be read", options);
    this.folder = options?.folder;
  }
}

function sqliteProblemKind(
  code: PrivateSqliteFailureCode | undefined,
): PrivateLocalSessionProblem["kind"] {
  if (code === "busy" || code === "locked") return "in_use";
  if (code === "corrupt" || code === "not_a_database") return "corrupt";
  return "unreadable";
}

function problemOf(cause: unknown): PrivateLocalSessionProblem {
  if (cause instanceof LocalSessionDiscoveryError)
    return cause.folder === undefined
      ? { kind: cause.kind }
      : { kind: cause.kind, folder: cause.folder };
  return { kind: sqliteProblemKind(privateSqliteFailureCode(cause)) };
}

/** An Agent whose own folder was deleted keeps its store but cannot open. */
function checkedAgentFolder(root: string, folder: string) {
  try {
    return resolveAgentFolder(root, folder);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      throw new LocalSessionDiscoveryError("folder_gone", { cause, folder });
    throw cause;
  }
}

async function immediateStoreCandidates(root: string, relative: string) {
  const directory = resolve(root, relative);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return [];
    throw cause;
  }
  return Promise.all(
    entries
      .filter(
        (entry) =>
          (entry.isDirectory() || entry.isSymbolicLink()) &&
          entry.name.length > 0,
      )
      .map(async (entry): Promise<Candidate | undefined> => {
        const path = join(directory, entry.name, "agent.sqlite");
        try {
          const metadata = await stat(path);
          if (!metadata.isFile()) return undefined;
          return { path };
        } catch (cause) {
          if (
            cause instanceof Error &&
            "code" in cause &&
            cause.code === "ENOENT"
          )
            return undefined;
          throw cause;
        }
      }),
  ).then((values) =>
    values.filter((value): value is Candidate => value !== undefined),
  );
}

/**
 * Which Agent stores a listing returns: the ones in use, only the archived
 * ones (to restore them), or both (to find one by id).
 */
export type LocalStoreVisibility = "active" | "archived" | "all";

/**
 * Whether a store's Agent is archived. A store this cannot read counts as
 * not archived, so discovery still reports it as a problem.
 */
export function isArchivedStore(
  path: string,
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): boolean {
  const logEvent = createLocalFailureLogger(configRoot);
  try {
    return readPrivateLocalAgentProfile(path).archived;
  } catch (cause) {
    if (!(cause instanceof LocalStoreSchemaError))
      logEvent("store-archived", cause);
    return false;
  }
}

export async function listPrivateLocalAgentStores(
  root: string,
  visibility: LocalStoreVisibility = "active",
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
): Promise<readonly string[]> {
  const candidates = await immediateStoreCandidates(root, ".fungi/agents");
  const paths = new Set<string>();
  for (const candidate of candidates) {
    try {
      const path = await realpath(candidate.path);
      if (
        visibility === "all" ||
        isArchivedStore(path, configRoot) === (visibility === "archived")
      )
        paths.add(path);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        continue;
      throw cause;
    }
  }
  return [...paths];
}

/** Entry-preserving survey: a symlink is archived as a link, not its target. */
export async function probePrivateLocalAgentStoreEntries(
  home: string,
  maximum = 512,
): Promise<
  readonly Readonly<{ agentId: string; entry: string; databasePath: string }>[]
> {
  const directory = join(home, ".fungi", "agents");
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return [];
    throw cause;
  }
  const stores = entries.filter(
    (entry) => entry.isDirectory() || entry.isSymbolicLink(),
  );
  if (stores.length > maximum)
    throw new Error(
      `Fungi cannot survey ${String(stores.length)} Agent stores (maximum ${String(maximum)})`,
    );
  const candidates: { agentId: string; entry: string; databasePath: string }[] =
    [];
  for (const store of stores) {
    const entry = join(directory, store.name);
    const databasePath = join(entry, "agent.sqlite");
    try {
      if ((await stat(databasePath)).isFile())
        candidates.push({ agentId: store.name, entry, databasePath });
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        continue;
      throw cause;
    }
  }
  return candidates;
}

const storedProfileSchema = z.strictObject({
  name: z.string().nullable(),
  createdBy: z.string().nullable(),
  archived: z.union([z.literal(0), z.literal(1)]),
  mode: localPermissionModeSchema,
  writableFolders: z.array(z.string()),
  folder: localAgentFolderSchema,
  model: z.string(),
});

/** A store this Fungi cannot open; its files must remain untouched in place. */
export class LocalStoreSchemaError extends Error {
  override readonly name = "LocalStoreSchemaError";
  constructor(
    readonly databasePath: string,
    readonly reason: "newer" | "unreadable" = "unreadable",
    options?: ErrorOptions,
  ) {
    super(
      reason === "newer"
        ? "This Agent was saved by a newer Fungi. Update Fungi to open it. Its files have not been changed."
        : "Fungi cannot read this Agent store. Its files have not been changed.",
      options,
    );
  }
}

/** Check before any Local identity, model, or runtime preparation can write. */
export function assertLocalStoreProtocol(
  database: PrivateSqliteDatabase,
  path: string,
): void {
  const protocol = readWoodstockStoreProtocol(
    createPrivateSqliteOwner(database),
  );
  if (protocol === "newer" || protocol === "unmarked")
    throw new LocalStoreSchemaError(
      path,
      protocol === "newer" ? "newer" : "unreadable",
    );
}

export type PrivateLocalAgentProfile = ReturnType<typeof openAgentProfile>;

/** Profiles held at once; directory listings touch every store each call. */
const cachedProfiles = 1_024;
const profiles = createStoreReadCache({
  capacity: cachedProfiles,
  read: openAgentProfile,
});

/**
 * One Agent store's chosen display name, default model, whether it is
 * archived and the Agent that created it (absent when a human made it), read
 * without opening a host. Directory listings and the sub-agents footer read
 * every store's profile on each call; a store untouched for a few seconds
 * answers from memory instead of reopening SQLite (each Bun open/close also
 * leaks native memory). A recently written store is read every time.
 */
export function readPrivateLocalAgentProfile(
  path: string,
): PrivateLocalAgentProfile {
  return profiles.read(path);
}

function openAgentProfile(path: string) {
  const database = openPrivateReadOnlySqliteDatabase(path);
  try {
    assertLocalStoreProtocol(database, path);
    // An identity from before sandbox modes, folders or the archive flag reads
    // with the values it ran with; only a table that is not an identity is refused.
    const columns = identityColumnNames(database);
    if (
      !identityBaselineColumns.every((required) => columns.includes(required))
    )
      throw new LocalStoreSchemaError(path);
    const identity: Record<string, NativeOutput> =
      database.prepare(selectIdentitySql(columns)).get() ?? {};
    const writableFolders = storedProfileSchema.shape.writableFolders.parse(
      JSON.parse(z.string().parse(identity.writable_folders)),
    );
    const stored = storedProfileSchema.parse({
      name: identity.name,
      createdBy: identity.created_by,
      archived: identity.archived,
      mode: identity.mode,
      writableFolders,
      folder: identity.folder,
      model: readAgentDefaultModelJson(database),
    });
    return Object.freeze({
      name: stored.name ?? undefined,
      createdBy: stored.createdBy,
      archived: stored.archived === 1,
      mode: stored.mode,
      writableFolders: Object.freeze(stored.writableFolders),
      folder: stored.folder,
      model: parseModelPreferenceJson(stored.model),
    });
  } finally {
    database.close();
  }
}

export async function readPrivateLocalSessionSummaries(
  path: string,
): Promise<readonly LocalSummary[]> {
  const database = openPrivateReadOnlySqliteDatabase(path);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    let sqliteFailure: PrivateSqliteFailureCode | undefined;
    const owner = createPrivateSqliteOwner(database, (code) => {
      sqliteFailure = code;
    });
    const summaries: LocalSummary[] = [];
    let after: string | undefined;
    try {
      do {
        const page = await Effect.runPromise(
          readSessionSummaries(owner, after),
        );
        for (const row of page.sessions) {
          // One unreadable Session marks this store corrupt, as before.
          if (row.kind === "unavailable")
            throw new LocalSessionDiscoveryError("corrupt");
          summaries.push({
            sessionId: row.sessionId,
            title: row.title,
            hasContent: row.hasContent,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            databasePath: path,
          });
        }
        after = page.next;
      } while (after !== undefined);
    } catch (cause) {
      if (cause instanceof LocalSessionDiscoveryError) throw cause;
      throw new LocalSessionDiscoveryError(sqliteProblemKind(sqliteFailure), {
        cause,
      });
    }
    return summaries.sort(compareSummaries);
  } finally {
    database.close();
  }
}

/**
 * Discover existing folder sessions without opening or reconciling a host.
 * Archived Agents and their Sessions are left out, so no picker or "newest
 * Session" choice can land on one; `archived` lists only those instead.
 */
export async function readPrivateLocalSessionDiscovery(
  invocationRoot: string,
  request: PrivateLocalDiscoveryOptions = {},
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
) {
  request.signal?.throwIfAborted();
  const root = await realpath(resolve(invocationRoot));
  const paths = await listPrivateLocalAgentStores(
    root,
    request.archived === true ? "archived" : "active",
    configRoot,
  );
  const discovered: LocalSummary[] = [];
  const agents: PrivateLocalAgentChoice[] = [];
  const profiles = new Map<
    string,
    ReturnType<typeof readPrivateLocalAgentProfile>
  >();
  const problems: PrivateLocalSessionProblem[] = [];
  for (const path of paths) {
    request.signal?.throwIfAborted();
    const agentId = basename(dirname(path));
    try {
      let profile: ReturnType<typeof readPrivateLocalAgentProfile> | undefined;
      let unreadable: string | undefined;
      try {
        profile = readPrivateLocalAgentProfile(path);
        checkedAgentFolder(root, profile.folder);
        profiles.set(agentId, profile);
      } catch (cause) {
        // Listing and opening retain the same reason without moving the store.
        if (!(cause instanceof LocalStoreSchemaError)) throw cause;
        unreadable = cause.message;
      }
      // Never decode obsolete Session rows just to display the refused Agent.
      const summaries =
        unreadable === undefined
          ? await readPrivateLocalSessionSummaries(path)
          : [];
      discovered.push(...summaries);
      const conversations = summaries.filter((summary) => summary.hasContent);
      agents.push({
        agentId,
        name: profile?.name,
        unreadable,
        databasePath: path,
        sessionCount: conversations.length,
        updatedAt: conversations[0]?.updatedAt,
      });
    } catch (cause) {
      problems.push(problemOf(cause));
      agents.push({ agentId, databasePath: path, sessionCount: 0 });
    }
  }
  discovered.sort(compareSummaries);
  // The wire carries identity; clients derive the “made by” label from names.
  const labelled = agents.map((agent) => {
    const createdBy = profiles.get(agent.agentId)?.createdBy;
    if (createdBy === undefined) return agent;
    return {
      ...agent,
      createdBy,
    };
  });
  return { root, agents: labelled, sessions: discovered, problems };
}

/** Project the service-owned discovery into choices that resume through it. */
export function projectPrivateLocalSessionDiscovery(
  discovered: Awaited<ReturnType<typeof readPrivateLocalSessionDiscovery>>,
  connect: PrivateLocalServiceManager["connect"],
): PrivateLocalSessionDiscovery {
  const sessions: PrivateLocalSessionChoice[] = discovered.sessions.map(
    ({ databasePath, sessionId, ...display }) =>
      Object.freeze({
        ...display,
        databasePath,
        sessionId,
        resume: (resumeRequest) =>
          connect(
            {
              invocationRoot: discovered.root,
              databasePath,
              sessionId,
              fungiMcp: resumeRequest?.fungiMcp,
              mode: resumeRequest?.mode,
            },
            resumeRequest,
          ),
      }),
  );
  return Object.freeze({
    agents: Object.freeze(discovered.agents),
    sessions: Object.freeze(sessions),
    problems: Object.freeze(discovered.problems),
  });
}
