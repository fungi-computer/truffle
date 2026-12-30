import type { AuthInteraction } from "@earendil-works/pi-ai";
import type { PrivateLocalAuthRequest } from "./private-local-auth-rpc.js";
import type { LocalAuthResult } from "./auth-cli.js";
import type {
  SessionSnapshot,
  SessionAgent,
  Session,
} from "@fungi.computer/session-wire";
import type { PrivateLocalModelCatalog } from "./local-models.js";
import type { PrivateLocalLinks } from "./private-local-mesh-control.js";
import type { PrivateLocalEffectiveModel } from "./private-local-effective-model.js";
import type { AgentStopAllResult as StopAllResult } from "@fungi.computer/agar/agents";
import type { ServiceDiagnosticsStatus } from "./private-local-service-log.js";
import type { LocalSandboxStatus } from "./private-local-sandbox.js";
import type { LocalPermissionMode } from "./private-local-permission-mode.js";
import type { LocalUiAttachmentLifetime } from "./private-local-ui-attachment.js";
import type { PrivateLocalScheduleCapability } from "./private-local-schedule-client.js";

/** Live health, not the on-disk identity record or a cached connection snapshot. */
export type PrivateLocalServiceStatus = Readonly<{
  /** The client-service wire contract this service speaks. */
  protocol: number;
  /** The build: the packed CLI's content hash, or `source`. */
  version: string;
  serviceId: string;
  pid: number;
  baseUrl: string;
  diagnostics: ServiceDiagnosticsStatus;
}>;

export type PrivateLocalServiceStopResult =
  /**
   * `killed`: it did not exit within five seconds of SIGTERM. `endedCommands`
   * counts leftover Agent commands the stop itself had to end; a graceful drain
   * ends its commands itself and reports none.
   */
  | Readonly<{ kind: "stopped" | "killed"; endedCommands: number }>
  | Readonly<{ kind: "not-running"; recordCleaned: boolean }>
  | Readonly<{ kind: "replaced" }>;

/** Selection addresses an existing Agent store; Session identity is not a new store. */
export type PrivateLocalServiceSelection = Readonly<{
  invocationRoot: string;
  /** TUI/form watches own their attachment; ACP retains it until connection close. */
  uiAttachmentLifetime?: LocalUiAttachmentLifetime | undefined;
  clientPath?: string | undefined;
  /** Person-selected Agent mode, not an approval setting. */
  mode?: LocalPermissionMode | undefined;
  databasePath?: string | undefined;
  sessionId?: string | undefined;
}>;

export type PrivateLocalSessionCreation = Readonly<{
  invocationRoot: string;
  uiAttachmentLifetime?: LocalUiAttachmentLifetime | undefined;
  clientPath?: string | undefined;
  mode?: LocalPermissionMode | undefined;
  databasePath: string;
  requestId: string;
}>;

export type PrivateLocalServiceRequestOptions = Readonly<{
  signal?: AbortSignal | undefined;
}>;

/** Discovery lists the Agents in use; `archived` lists only the archived ones. */
export type PrivateLocalDiscoveryOptions = PrivateLocalServiceRequestOptions &
  Readonly<{
    archived?: boolean | undefined;
    /** False observes only a running service; it never wakes one for discovery. */
    startIfMissing?: boolean | undefined;
  }>;

/** One human request to archive or restore an Agent of this folder. */
export type PrivateLocalArchiveRequest = Readonly<{
  invocationRoot: string;
  agentId: string;
  archived: boolean;
}>;

export type PrivateLocalSessionInspection = Readonly<{
  diagnostics: ServiceDiagnosticsStatus;
  session: Session;
  snapshot: SessionSnapshot;
  close: () => Promise<void>;
}>;

export type PrivateLocalServiceConnection = Readonly<{
  /** The service this connection currently talks to; a rebind replaces it. */
  service: PrivateLocalServiceStatus;
  agentId: string;
  databasePath: string;
  sessionId: string;
  /** This Session's commands keep another client's PATH, not this one's. */
  otherPathKept?: boolean;
  client: SessionAgent;
  session: Session;
  /** Stop this Agent and its made-by descendants without retiring their chats. */
  stopAll: () => Promise<StopAllResult>;
  effectiveModel: (
    options?: PrivateLocalServiceRequestOptions,
  ) => Promise<PrivateLocalEffectiveModel>;
  sandboxStatus: (
    options?: PrivateLocalServiceRequestOptions,
  ) => Promise<LocalSandboxStatus>;
  /**
   * Point this connection at the service now named by service.json, which may
   * have a new port and id after a restart, and select the same Session
   * there. The Session handle stays valid; observations on the old service
   * must be reopened. An explicit restart request starts a missing service through
   * the ordinary startup owner; a living but busy owner is left alone.
   */
  rebind: (
    options?: PrivateLocalServiceRequestOptions & {
      restart?: boolean | undefined;
    },
  ) => Promise<PrivateLocalServiceRebind>;
  /**
   * Close observations and release this client's UI attachment. Other work and
   * service ownership stay alive; unanswered forms lose this UI's authority.
   */
  close: () => Promise<void>;
}>;

/** `unavailable`: service.json names no service that answers. */
export type PrivateLocalServiceRebind =
  | Readonly<{ kind: "rebound"; service: PrivateLocalServiceStatus }>
  | Readonly<{ kind: "unavailable"; alive: boolean }>;

export type PrivateLocalSessionChoice = Readonly<{
  databasePath: string;
  sessionId: string;
  title: string;
  /** Saved user work, including chosen titles; client drafts stay client-owned. */
  hasContent: boolean;
  createdAt: number;
  updatedAt: number;
  /** Reopen this saved store through the persistent service connection. */
  resume: (
    options?: PrivateLocalServiceRequestOptions & {
      mode?: LocalPermissionMode | undefined;
    },
  ) => Promise<PrivateLocalServiceConnection>;
}>;

export type PrivateLocalSessionProblem = Readonly<{
  kind: "corrupt" | "in_use" | "unreadable" | "folder_gone";
  /** For `folder_gone`: the Agent's project-relative folder that was deleted. */
  folder?: string | undefined;
}>;

/** One saved Agent store in the folder, whether or not it has conversations yet. */
export type PrivateLocalAgentChoice = Readonly<{
  agentId: string;
  /** Why this Agent's store cannot be read (it predates the current schema); set, the row shows it. */
  unreadable?: string | undefined;
  /** The Agent's chosen display name; absent while its store is unreadable. */
  name?: string | undefined;
  /** Creating Agent id; null for a human-created Agent, absent if unreadable. */
  createdBy?: string | null | undefined;
  databasePath: string;
  sessionCount: number;
  /** Latest Session activity; absent while the Agent has no readable Session. */
  updatedAt?: number | undefined;
}>;

export type PrivateLocalSessionDiscovery = Readonly<{
  agents: readonly PrivateLocalAgentChoice[];
  sessions: readonly PrivateLocalSessionChoice[];
  problems: readonly PrivateLocalSessionProblem[];
}>;

/** Local process management stays outside the shared Session HTTP contract. */
export type PrivateLocalServiceManager = Readonly<{
  /** Explicit private person-only capability; never provided by a mesh/App grant. */
  /** Refuses unreadable services; checks every hosted Agent, not one window. */
  prepareUpdate: () => Promise<Readonly<{ kind: "idle" | "busy" }>>;
  schedules: (invocationRoot: string) => PrivateLocalScheduleCapability;
  reload: (invocationRoot: string) => Promise<string>;
  /**
   * The Team address each open Agent of a folder uses from its next turn;
   * `apply` first gives them the one in the folder's file.
   */
  folderTeams: (
    invocationRoot: string,
    request: Readonly<{ apply: boolean; signal?: AbortSignal | undefined }>,
  ) => Promise<readonly (string | null)[]>;
  /**
   * This computer's links to Teams. Only a person's command calls these: no
   * Agent tool offers them. Each starts the service, which holds the link.
   */
  links: Readonly<{
    /** The links, and the Agents of this folder that could be linked. */
    read: (
      invocationRoot: string,
      options?: PrivateLocalServiceRequestOptions,
    ) => Promise<PrivateLocalLinks>;
    join: (
      request: Readonly<{
        invocationRoot: string;
        origin: string;
        teamId: string;
        machineLabel: string;
        agents: readonly string[];
        openToTeam?: true;
      }>,
      options?: PrivateLocalServiceRequestOptions,
    ) => Promise<void>;
    remove: (
      request: Readonly<{ origin: string; teamId: string }>,
      options?: PrivateLocalServiceRequestOptions,
    ) => Promise<void>;
  }>;
  /** Throws `LocalServiceUpdated` when a live service speaks another protocol. */
  status: () => Promise<PrivateLocalServiceStatus | undefined>;
  /**
   * Ensure a service of this build: reuse a match, otherwise stop the
   * registered one and start this build's. Once this client has reached a
   * service it keeps any service of its protocol and throws
   * `LocalServiceUpdated` for another protocol. Before that, the installed
   * client replaces a service of another protocol once that service says it
   * is idle. Every request starts here.
   * A diagnostic start with replaceRunning=false preserves live services.
   * A registration whose process is proven gone can be cleared before startup.
   */
  start: (
    options?: PrivateLocalServiceRequestOptions &
      Readonly<{
        /** Doctor may start an absent service, but never replace a live owner. */
        replaceRunning?: boolean;
      }>,
  ) => Promise<PrivateLocalServiceStatus>;
  createSession: (
    creation: PrivateLocalSessionCreation,
    options?: PrivateLocalServiceRequestOptions,
  ) => Promise<PrivateLocalServiceConnection>;
  connect: (
    selection: PrivateLocalServiceSelection,
    options?: PrivateLocalServiceRequestOptions,
  ) => Promise<PrivateLocalServiceConnection>;
  discover: (
    invocationRoot: string,
    options?: PrivateLocalDiscoveryOptions,
  ) => Promise<PrivateLocalSessionDiscovery>;
  /**
   * Archive or restore any Agent of the folder; refused with
   * `AgentArchiveRefused` while it has a running command. Nothing is deleted.
   */
  archive: (
    request: PrivateLocalArchiveRequest,
    options?: PrivateLocalServiceRequestOptions,
  ) => Promise<void>;
  inspect: (
    selection: Omit<
      PrivateLocalServiceSelection,
      "clientPath" | "uiAttachmentLifetime"
    >,
    options?: PrivateLocalServiceRequestOptions &
      Readonly<{ limit?: number | undefined; replaceRunning?: boolean }>,
  ) => Promise<PrivateLocalSessionInspection>;
  auth: (
    request: PrivateLocalAuthRequest,
    interaction: AuthInteraction,
  ) => Promise<LocalAuthResult>;
  models: (
    options?: PrivateLocalServiceRequestOptions,
  ) => Promise<PrivateLocalModelCatalog>;
  /**
   * SIGTERM, then SIGKILL after five seconds; the record and owner lock are
   * cleared either way. An expected identity avoids stopping a replacement
   * started by another client. Implicit upgrades set whenIdle to reserve global
   * idleness before signalling; an explicit operator stop may interrupt work.
   */
  stop: (
    expectedServiceId?: string,
    request?: { whenIdle?: boolean },
  ) => Promise<PrivateLocalServiceStopResult>;
}>;
