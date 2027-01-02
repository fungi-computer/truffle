import { OperationRefused } from "@fungi.computer/mycelium";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { parseDelegationReceipt } from "@fungi.computer/session-wire";
import type {
  Accepted,
  AbortCommand,
  BranchCommand,
  CancelCommand,
  SendNowCommand,
  CancelResult,
  CompactCommand,
  ForkCommand,
  ForkedSession,
  OperatorCommand,
  PromptCommand,
  SessionCommand,
  Session,
  TitleCommand,
} from "@fungi.computer/session-wire";
import type { InputSource } from "@fungi.computer/shiitake";
import { asFailure, joinedFailure } from "./local-failure.js";
import { createLocalFailureLogger } from "./log-event.js";
import { modeWithinCeiling } from "./private-local-permission-mode.js";
import { resolveAgentFolder } from "./private-local-sandbox-policy.js";
import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import type { ServiceLogLifecycle } from "./private-local-service-log.js";
import type { AgentStopAllResult as StopAllResult } from "@fungi.computer/agar/agents";
import { pauseSchedulesTogether } from "./private-local-stop-all.js";
import { AdmissionGate } from "./private-local-admission-gate.js";
import {
  readFungiMcpSelection,
  readProjectFungiMcpSelection,
} from "./private-fungi-mcp-selection.js";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AgentCreateRefused,
  AgentArchiveRefused,
  type AgentControlAgent,
  type AgentControlAnswerOutput,
  type AgentControlEscalateOutput,
} from "@fungi.computer/shiitake/agent-control";
import { type Json } from "@fungi.computer/session-wire/extensions";
import {
  localExtensions,
  LocalExtensionError,
  type LocalExtensions,
} from "./local-extensions.js";
import { deferExtensionArchiveNotices } from "./private-local-extension-archive-notice.js";
import type {
  LocalAgentControlAgent,
  LocalAgentControlDirectory,
  LocalArchiveRequest,
  LocalLinkedTeam,
  LocalLinkedTeams,
} from "./private-local-agent-control.js";
import { access, readFile, realpath } from "node:fs/promises";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import * as Schema from "effect/Schema";
import { selectionSchema } from "./private-local-service-discovery.js";
import { createSessionHttpRoutes } from "@fungi.computer/session-wire/http";
import { questionContract } from "@fungi.computer/shiitake-extensions/question";
import { goalContract } from "@fungi.computer/shiitake-extensions/goal";
import {
  listPrivateLocalAgentStores,
  LocalStoreSchemaError,
  readPrivateLocalAgentProfile,
  readPrivateLocalSessionSummaries,
  isArchivedStore,
  type LocalStoreVisibility,
} from "./private-local-session-discovery.js";
import type {
  PrivateLocalServiceSelection,
  PrivateLocalSessionCreation,
} from "./private-local-service-contract.js";
import {
  createPrivateLocalSessionRequestId,
  openPrivateLocalRuntimeHost,
  resolvePrivateLocalCreateStore,
  type PrivateLocalRuntimeHost,
} from "./private-local-runtime-host.js";
import { parsePrivateLocalExecPath } from "./private-local-exec-path.js";
import type { PrivateLocalMailRouting } from "./private-local-delegation.js";
import type { LocalUiAttachment } from "./private-local-ui-attachment.js";
import {
  createLocalMeshLinks,
  localMeshLinkKey,
  type EnrolledLocalMachine,
} from "./private-local-mesh-links.js";
import { withinApprovedMode } from "./private-local-mesh-record.js";
import {
  agentMailAddressSchema,
  machineAgentRequestSchema,
  machineDirectoryLimit,
  machineDirectorySchema,
  MachineLinkPostUnavailable,
  machineAnswersOwnWork,
  machineWorkRefusal,
  machineWorkRefusalReceipt,
  machineWorkRefusalText,
  type MachineDirectoryAgent,
  type MachineModes,
  type MachineWorkFrom,
} from "@fungi.computer/seam/machine-link-protocol";
import { correlationKey } from "@fungi.computer/cairn";
import { nameLinkingMember } from "./private-local-work-members.js";
import { ReceiverUnavailable } from "./private-local-delivery-failure.js";
import { settlementReadableBy } from "@fungi.computer/shiitake/fleet";
import { commandSettlementSchema } from "@fungi.computer/session-wire/client-wire";
import {
  birdDogKeyLeavesRoom,
  BirdDogMailSchema,
} from "@fungi.computer/bird-dog/effect";
import { controlAgentScheduleWithContent } from "@fungi.computer/shiitake-extensions/schedules/client";
import {
  localScheduleControlInputSchema,
  localScheduleListInputSchema,
  pauseAgentSchedules,
  readLocalSchedulePage,
} from "./private-local-schedules.js";

export type LocalServiceRuntime = Pick<
  PrivateLocalRuntimeHost,
  | "databasePath"
  | "agentId"
  | "name"
  | "getSession"
  | "personExtensions"
  | "effectiveModel"
  | "setModel"
  | "setArchived"
  | "setMode"
  | "assertModeReady"
  | "sandboxStatus"
  | "pendingDelegation"
  | "assertModelReady"
  | "capabilities"
  | "listSessions"
  | "createSession"
  | "deleteSession"
  | "extensions"
  | "prepareReload"
  | "bindSessionPath"
  | "acceptMail"
  | "readSettlement"
  | "idle"
  | "close"
>;

/**
 * A folder holds several Agent stores and the request chose none of them.
 * The service never picks one for the caller; --agent, --db or the
 * landing screen does.
 */
export class LocalAgentSelectionAmbiguous extends Error {
  override readonly name = "LocalAgentSelectionAmbiguous";
  readonly agentIds: readonly string[];
  constructor(agentIds: readonly string[]) {
    super(
      `Several Agents in this folder (${agentIds.join(", ")}); choose one with --agent <id> or --db <path>`,
    );
    this.agentIds = agentIds;
  }
}
export type OpenLocalServiceRuntime = (
  /** Selected by the service, never by a client selection or Agent Files root. */
  options: Parameters<typeof openPrivateLocalRuntimeHost>[0] &
    Readonly<{ configRoot: PrivateLocalConfigRoot }>,
) => Promise<LocalServiceRuntime>;

type LocalServiceOwner = Readonly<{
  runtime: LocalServiceRuntime;
}>;

/** An open Agent runtime and the release of this one use of it. */
type HeldRuntime = Readonly<{
  owner: LocalServiceRuntime;
  release: () => void;
}>;

/** Whose work this link takes, as its person chose; none when it cannot say. */
function workFrom(record: EnrolledLocalMachine): MachineWorkFrom | undefined {
  if (record.authority.kind === "oyster") return { kind: "owner" };
  if (record.openToTeam === true) return { kind: "team" };
  return record.memberId === undefined
    ? undefined
    : { kind: "member", memberId: record.memberId };
}

/** Pages one recipient read walks before keeping the named Session. */
const maximumRecipientPages = 256;

/**
 * A reply or report belongs to the Agent that sent the work, not one of its
 * Sessions: once the named Session is gone it reaches that Agent's newest
 * Session. Original work keeps its exact address; an unreadable list keeps
 * the named Session.
 */
async function liveReplyRecipient(
  owner: Pick<LocalServiceRuntime, "listSessions">,
  mail: Parameters<LocalServiceRuntime["acceptMail"]>[0],
): Promise<Parameters<LocalServiceRuntime["acceptMail"]>[0]> {
  const named = mail.to.sessionId;
  if (mail.reply === undefined || named === undefined) return mail;
  let newest: Readonly<{ sessionId: string; createdAt: number }> | undefined;
  let after: string | undefined;
  for (let page = 0; page < maximumRecipientPages; page += 1) {
    const result = await owner.listSessions(after);
    for (const row of result.sessions) {
      if (row.sessionId === named) return mail;
      if (
        row.state !== "unavailable" &&
        (newest === undefined || row.createdAt > newest.createdAt)
      )
        newest = row;
    }
    if (result.next === undefined)
      return newest === undefined
        ? mail
        : { ...mail, to: { ...mail.to, sessionId: newest.sessionId } };
    after = result.next;
  }
  return mail;
}

// Reopen inputs only. Credentials remain with Local's account custodian.
/**
 * A hint for restart, not a contract with a client: fields this build does not
 * know, such as an older record's Team address, are dropped, never applied.
 */
const recoveryOwnerSchema = z.object(
  selectionSchema
    .omit({ clientPath: true, sessionId: true, uiAttachmentLifetime: true })
    .extend({
      databasePath: z.string().min(1),
      wakeAt: z.number().optional(),
    }).shape,
);
const decodeRecoveryFile = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);

class LocalRecoveryPersistenceDisabled extends Error {
  override readonly name = "LocalRecoveryPersistenceDisabled";
  constructor(
    readonly reason: "read" | "decode",
    cause: unknown,
  ) {
    super(
      "Recovery persistence is disabled: the manifest could not be loaded",
      {
        cause,
      },
    );
  }
}

type RecoveryLoad =
  | Readonly<{
      kind: "loaded";
      references: readonly z.infer<typeof recoveryOwnerSchema>[];
    }>
  | Readonly<{
      kind: "disabled";
      error: LocalRecoveryPersistenceDisabled;
    }>;

/** The folder's Team file is broken; the Agent it belongs to is not. */
class FolderTeamUnreadable extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "FolderTeamUnreadable";
  }
}

/** One service owns each store, independently of how many clients select it. */
export function createLocalServiceOwners(
  openRuntime: OpenLocalServiceRuntime = (input) =>
    openPrivateLocalRuntimeHost(input),
  recoveryDirectory?: string,
  /** The installed-extension owner that decides what each Agent holds. */
  suppliedExtensions?: Pick<
    LocalExtensions,
    "assertHeldByAgent" | "enableAgent"
  >,
  /** How often idle Agents are checked; one is released on its second idle check. */
  idleSweepMs = 60_000,
  /** Read the recovery manifest; tests can hold this I/O independently of opens. */
  readRecoveryManifest: (path: string) => Promise<string> = (path) =>
    readFile(path, "utf8"),
  /** Report only the classification, never the manifest or exception text. */
  onRecoveryDisabled: ServiceLogLifecycle["recoveryDisabled"] = () => undefined,
  configRoot: PrivateLocalConfigRoot = capturePrivateLocalConfigRoot(),
  meshLinksFactory: typeof createLocalMeshLinks = createLocalMeshLinks,
  onExecRuleMatch: NonNullable<
    Parameters<typeof openPrivateLocalRuntimeHost>[0]["onExecRuleMatch"]
  > = () => undefined,
  /** Supplied by the listener after startup; individual Agents never close it. */
  serviceNative?: () => NonNullable<
    Parameters<typeof openPrivateLocalRuntimeHost>[0]["native"]
  >,
  onExecApprovalDecision: NonNullable<
    Parameters<typeof openPrivateLocalRuntimeHost>[0]["onExecApprovalDecision"]
  > = () => undefined,
  onModelStreamRecord?: Parameters<
    typeof openPrivateLocalRuntimeHost
  >[0]["onModelStreamRecord"],
  onSandboxFailure: NonNullable<
    Parameters<typeof openPrivateLocalRuntimeHost>[0]["onSandboxFailure"]
  > = () => undefined,
) {
  deferExtensionArchiveNotices(configRoot.home);
  const logEvent = createLocalFailureLogger(configRoot);
  const extensions =
    suppliedExtensions ??
    localExtensions({
      home: configRoot.home,
    });
  const recoveryPath =
    recoveryDirectory === undefined
      ? undefined
      : resolve(recoveryDirectory, "owners.json");
  const recovery = new Map<string, z.infer<typeof recoveryOwnerSchema>>();
  const wakes = new Map<string, z.infer<typeof recoveryOwnerSchema>>();
  let wakeTimer: NodeJS.Timeout | undefined;
  function scheduleWakes() {
    if (wakeTimer !== undefined) clearTimeout(wakeTimer);
    wakeTimer = undefined;
    if (stopping || wakes.size === 0) return;
    let earliest = Infinity;
    for (const entry of wakes.values())
      earliest = Math.min(earliest, entry.wakeAt ?? Infinity);
    wakeTimer = setTimeout(
      () => {
        wakeTimer = undefined;
        if (stopping) return;
        const due = [...wakes.values()].filter(
          (entry) => entry.wakeAt !== undefined && entry.wakeAt <= Date.now(),
        );
        for (const entry of due) {
          wakes.delete(entry.databasePath);
          void ownerFor(entry).catch((cause: unknown) => {
            logEvent("service-owner.wake", cause);
            retryWhenRepaired(entry, cause);
          });
        }
        scheduleWakes();
      },
      Math.min(2_147_483_647, Math.max(0, earliest - Date.now())),
    );
    wakeTimer.unref();
  }
  /** A broken folder file is repairable: try its due Agent again later. */
  function retryWhenRepaired(
    entry: z.infer<typeof recoveryOwnerSchema>,
    cause: unknown,
  ) {
    if (!(cause instanceof FolderTeamUnreadable)) return;
    wakes.set(entry.databasePath, {
      ...entry,
      wakeAt: Date.now() + idleSweepMs,
    });
    scheduleWakes();
  }
  let loadingRecovery: Promise<RecoveryLoad> | undefined;
  let saving = Promise.resolve();
  const emptySessions = new Map<string, Promise<string>>();
  const owners = new Map<string, Promise<LocalServiceOwner>>();
  const roots = new Map<string, string>();
  const meshDirectories = new Map<
    string,
    {
      record: EnrolledLocalMachine;
      agents: readonly { agentId: string; name: string }[];
    }
  >();
  /** A full list may have been cut; the link's own Agents are on its record. */
  function rememberTeamAgents(
    record: EnrolledLocalMachine,
    listed: readonly MachineDirectoryAgent[],
  ): void {
    const own =
      listed.length < machineDirectoryLimit
        ? []
        : record.bindings.flatMap(({ agentId, selection }) => {
            const name = record.agents[selection]?.name;
            return name === undefined ||
              listed.some((agent) => agent.agentId === agentId)
              ? []
              : [{ agentId, name }];
          });
    meshDirectories.set(localMeshLinkKey(record), {
      record,
      agents: [...own, ...listed],
    });
  }
  /** The mode each linked Agent has now; one that cannot be opened has none. */
  function currentModes(record: EnrolledLocalMachine): MachineModes["agents"] {
    return record.bindings.flatMap(({ agentId, selection }) => {
      const saved = record.agents[selection];
      if (saved === undefined) return [];
      try {
        const { mode } = readPrivateLocalAgentProfile(saved.databasePath);
        return [{ agentId, mode }];
      } catch {
        // Archived, gone or from another version: it takes no work here either.
        return [];
      }
    });
  }
  const modeReports = new Map<
    string,
    { stated: string | undefined; last: Promise<void> }
  >();
  /**
   * Tell the Team's host the permission mode each linked Agent has now, when it
   * is not what the host last took. This only informs: work is checked against
   * the approved mode here too. A report that fails is made again on the next
   * list from the host, mode change or `fungi link status`.
   */
  function reportModes(record: EnrolledLocalMachine): Promise<void> {
    if (record.authority.kind !== "oauth") return Promise.resolve();
    const key = localMeshLinkKey(record);
    const report = modeReports.get(key) ?? {
      stated: undefined,
      last: Promise.resolve(),
    };
    modeReports.set(key, report);
    // One at a time, each reading the mode afresh, so the last one is current.
    report.last = report.last.then(async () => {
      try {
        const agents = currentModes(record);
        const stated = JSON.stringify(agents);
        if (report.stated === stated) return;
        const answer = await mesh.deliver(record, {
          key: `modes:${correlationKey()}`,
          kind: "machineModes",
          address: { teamId: record.scopeId, deviceId: record.deviceId },
          event: { agents },
        });
        if (answer === "accepted") report.stated = stated;
      } catch (cause) {
        if (!(cause instanceof MachineLinkPostUnavailable))
          logEvent("mesh-link.modes", cause);
      }
    });
    return report.last;
  }
  async function meshAdmission(localAgentId: string, recipientAgentId: string) {
    for (const { record, agents } of meshDirectories.values()) {
      const binding = record.bindings.find(
        (candidate) => candidate.agentId === recipientAgentId,
      );
      if (
        binding !== undefined &&
        record.agents[binding.selection]?.localAgentId === localAgentId &&
        (await mesh.isCurrent(record))
      )
        return agents;
    }
    return undefined;
  }
  /**
   * Ask the Team for its Agents again; false when this link is not connected.
   * The Hub sends the list on connect and before work, so an Agent that joined
   * in between is known only by asking. A Hub that cannot answer refuses, and
   * the last list stands.
   */
  async function readTeamAgents(
    record: EnrolledLocalMachine,
  ): Promise<boolean> {
    let answer: Awaited<ReturnType<typeof mesh.deliver>>;
    try {
      answer = await mesh.deliver(record, {
        key: `directory:${correlationKey()}`,
        kind: "machineDirectory",
        address: { teamId: record.scopeId, deviceId: record.deviceId },
        event: {},
      });
    } catch (cause) {
      if (cause instanceof MachineLinkPostUnavailable) return false;
      throw cause;
    }
    if (
      answer !== "accepted" &&
      answer !== "duplicate" &&
      answer !== "refused" &&
      answer.status === "accepted" &&
      "receipt" in answer
    )
      rememberTeamAgents(
        record,
        Schema.decodeUnknownSync(machineDirectorySchema, {
          onExcessProperty: "error",
        })(answer.receipt).agents,
      );
    return true;
  }
  /** The Teams one linked Agent of a folder may address, from the last lists. */
  async function linkedTeams(
    invocationRoot: string,
    localAgentId: string,
    refresh: boolean,
  ): Promise<LocalLinkedTeam[]> {
    const teams: LocalLinkedTeam[] = [];
    for (const [key, { record }] of meshDirectories) {
      const binding = record.bindings.find(
        ({ selection }) =>
          record.agents[selection]?.localAgentId === localAgentId,
      );
      if (
        record.invocationRoot !== invocationRoot ||
        binding === undefined ||
        !(await mesh.isCurrent(record))
      )
        continue;
      if (refresh) await readTeamAgents(record);
      const agents = meshDirectories.get(key)?.agents ?? [];
      const self = agents.find(({ agentId }) => agentId === binding.agentId);
      if (self === undefined) continue;
      teams.push({
        self,
        // This folder's own linked Agents are already listed by their folder id.
        agents: agents.filter(
          ({ agentId }) =>
            !record.bindings.some((own) => own.agentId === agentId),
        ),
      });
    }
    return teams;
  }
  /** What the person sees of one saved link. */
  async function linkState(record: EnrolledLocalMachine) {
    const connected = await readTeamAgents(record);
    if (connected) await reportModes(record);
    return {
      connected,
      agents: (
        meshDirectories.get(localMeshLinkKey(record))?.agents ?? []
      ).filter(
        ({ agentId }) =>
          !record.bindings.some((own) => own.agentId === agentId),
      ),
    };
  }
  const mesh = meshLinksFactory({
    configRoot,
    credentialPath: configRoot.credentialPath,
    receive: async (record, envelope) => {
      if (envelope.kind === "machineDirectory") {
        const address = z
          .strictObject({ teamId: z.string(), deviceId: z.string() })
          .parse(envelope.address);
        if (
          address.teamId !== record.scopeId ||
          address.deviceId !== record.deviceId
        )
          return "refused";
        const projection = Schema.decodeUnknownSync(machineDirectorySchema, {
          onExcessProperty: "error",
        })(envelope.event);
        rememberTeamAgents(record, projection.agents);
        // The host sends its list on every connect. The report waits for its
        // own receipt on this link, so this answer cannot wait for the report.
        void reportModes(record);
        return "accepted";
      }
      const address = Schema.decodeUnknownSync(agentMailAddressSchema, {
        onExcessProperty: "error",
      })(envelope.address);
      const binding = record.bindings.find(
        (candidate) => candidate.agentId === address.agentId,
      );
      const selected =
        binding === undefined ? undefined : record.agents[binding.selection];
      if (address.scopeId !== record.scopeId || selected === undefined)
        return "refused";
      const { owner, release } = await directory(record.invocationRoot)
        .owner(selected.localAgentId, new AbortController().signal)
        .catch(async (cause: unknown) => {
          // A missing enrolled store is an outage, not a confirmed removal.
          await access(selected.databasePath);
          // An archived or removed Agent is refused, not waited for.
          if (
            cause instanceof OperationRefused ||
            (cause instanceof AgentArchiveRefused &&
              cause.reason === "archived")
          )
            throw cause;
          throw new ReceiverUnavailable("The receiving Agent did not open", {
            cause,
          });
        });
      try {
        if (owner.databasePath !== selected.databasePath) return "refused";
        if (envelope.kind === "machineAgent") {
          const { actorAgentId, operation } = Schema.decodeUnknownSync(
            machineAgentRequestSchema,
            {
              onExcessProperty: "error",
            },
          )(envelope.event);
          if (operation.type === "createSession") {
            const sessionId = await admitted(owner, () =>
              owner.createSession(operation.requestId),
            );
            return { status: "accepted", receipt: { sessionId } };
          }
          const facts = await admitted(owner, () =>
            owner.readSettlement(operation.sessionId, operation.commandId),
          );
          if (facts !== undefined && !settlementReadableBy(facts, actorAgentId))
            return "refused";
          return {
            status: "accepted",
            receipt: {
              settlement:
                facts === undefined
                  ? null
                  : Schema.encodeSync(
                      Schema.fromJsonString(commandSettlementSchema),
                    )(facts),
            },
          };
        }
        const mail = Schema.decodeUnknownSync(BirdDogMailSchema, {
          onExcessProperty: "error",
        })(envelope.event);
        if (
          envelope.kind !== "agentMail" ||
          envelope.key !== mail.key ||
          mail.to.agentId !== address.agentId
        )
          return "refused";
        if (
          mail.from.kind === "system" &&
          !(
            mail.reply?.outcome === "undeliverable" &&
            mail.reply.reason === "recipient_offline"
          )
        )
          return "refused";
        // A member writing through their own channel. What counts is who made
        // this link, not whom it is open to: a link its person opened to the
        // Team still belongs to them. A record that cannot name its linking
        // member refuses: nothing is inferred. The Team must be this link's
        // own Team too, so no other Team's channel can reach this computer.
        if (
          mail.from.kind === "channel-member" &&
          (record.memberId === undefined ||
            record.memberId !== mail.from.memberId ||
            mail.from.teamId !== record.scopeId ||
            mail.reply !== undefined ||
            mail.replyTo.length > 0)
        )
          return "refused";
        // The Hub asked this already. This computer decides for itself too, by
        // the choice its person saved here.
        // The notices this computer writes are named after the letter's key.
        const refusal =
          machineWorkRefusal(mail, workFrom(record)) ??
          (birdDogKeyLeavesRoom(mail) ? undefined : "unacceptable");
        if (refusal !== undefined)
          return {
            status: "refused",
            receipt: machineWorkRefusalReceipt(refusal),
          };
        // A person approved this Agent's mode with the link, and a wider one
        // needs a person again. Answers to work it sent itself still arrive.
        if (
          record.authority.kind === "oauth" &&
          !machineAnswersOwnWork(mail) &&
          !withinApprovedMode(
            selected,
            readPrivateLocalAgentProfile(selected.databasePath).mode,
          )
        )
          return {
            status: "refused",
            receipt: machineWorkRefusalReceipt("wider_mode"),
          };
        // Only select the physical store here. Never bypass that runtime's
        // recipient/sender admission; request keys make acceptance replay-safe.
        const addressed = await liveReplyRecipient(owner, mail);
        const command = await admitted(owner, () =>
          owner.acceptMail(addressed),
        );
        return { status: "accepted", receipt: command };
      } finally {
        release();
      }
    },
  });
  type Configuration = Readonly<{
    load: Awaited<ReturnType<LocalExtensions["captureAgent"]>>;
    clientPath: string;
  }>;
  let configuration: Configuration | undefined;
  let reloading: Promise<void> | undefined;
  const pendingReload = () => reloading;

  /** The folder's file is the only source of an Agent's Team, read per open. */
  async function folderTeam(invocationRoot: string) {
    try {
      const selected = await readProjectFungiMcpSelection(invocationRoot);
      return selected === undefined
        ? undefined
        : readFungiMcpSelection(selected, {
            configRoot,
            credentialPath: configRoot.credentialPath,
          });
    } catch (cause) {
      throw new FolderTeamUnreadable(cause);
    }
  }

  async function loadConfiguration(
    captured: Configuration,
    invocationRoot: string,
    storeDirectory: string,
  ) {
    const installed = await captured.load(storeDirectory, invocationRoot);
    if (installed.diagnostics.length > 0)
      throw new Error(
        installed.diagnostics
          .map(({ extensionId, error }) => `${extensionId}: ${error.message}`)
          .join("\n"),
      );
    return {
      installed,
      fungiMcp: await folderTeam(invocationRoot),
      clientPath: captured.clientPath,
    };
  }

  type Staged = Awaited<ReturnType<LocalServiceRuntime["prepareReload"]>>;

  /** One configuration change at a time: every Agent accepts it, or none does. */
  function changeConfiguration(
    stage: (
      runtime: LocalServiceRuntime,
      root: string,
    ) => Promise<Staged> | undefined,
    accept: () => void,
    prepare: () => Promise<void>,
  ) {
    if (reloading !== undefined)
      return Promise.reject(
        new Error("A configuration reload is already in progress"),
      );
    const operation = (async () => {
      ensureRunning();
      await Promise.all(pendingOpenings);
      await prepare();
      const prepared: Staged[] = [];
      const releases: (() => void)[] = [];
      try {
        for (const pending of new Set(owners.values())) {
          const { runtime } = await pending;
          releases.push(await gateFor(runtime.databasePath).lease());
          const root = roots.get(runtime.databasePath);
          if (root === undefined)
            throw new Error("Agent configuration root is unavailable");
          const staged = stage(runtime, root);
          if (staged !== undefined) prepared.push(await staged);
        }
        ensureRunning();
        for (const staged of prepared) staged.commit();
        accept();
      } catch (cause) {
        const discarded = await Promise.allSettled(
          prepared.map((staged) => staged.discard()),
        );
        const failures: Error[] = [];
        for (const result of discarded)
          if (result.status === "rejected")
            failures.push(
              asFailure(result.reason, "Configuration cleanup failed"),
            );
        if (failures.length > 0)
          throw joinedFailure(
            [asFailure(cause, "Configuration reload failed"), ...failures],
            "Configuration reload failed; candidate cleanup also failed",
          );
        throw cause;
      } finally {
        for (const release of releases) release();
        // A reload's leases end here; an unused gate must not pin its Agent.
        for (const databasePath of gates.keys()) pruneGate(databasePath);
      }
    })();
    reloading = operation;
    return operation.finally(() => {
      reloading = undefined;
    });
  }

  async function stageChange(
    runtime: LocalServiceRuntime,
    change: Parameters<LocalServiceRuntime["prepareReload"]>[0],
  ): Promise<Staged> {
    const staged = await runtime.prepareReload(change);
    return {
      discard: staged.discard,
      commit: () => {
        staged.commit();
        teams.set(runtime, change.fungiMcp?.endpoint.href);
      },
    };
  }

  async function reload(invocationRoot: string, clientPath: string) {
    let candidate: Configuration | undefined;
    await changeConfiguration(
      (runtime, root) =>
        candidate === undefined
          ? undefined
          : loadConfiguration(
              candidate,
              root,
              dirname(runtime.databasePath),
            ).then((next) => stageChange(runtime, next)),
      () => {
        configuration = candidate;
      },
      async () => {
        const path = parsePrivateLocalExecPath(clientPath);
        // Refuse an unreadable file even when no Agent of this folder is open.
        await folderTeam(await realpath(invocationRoot));
        candidate = {
          load: await localExtensions({
            home: configRoot.home,
          }).captureAgent(),
          clientPath: path,
        };
      },
    );
  }

  /**
   * Give one folder's open Agents the Team in its file, from their next turn.
   * Extensions, PATH and every other folder's Agents stay as they are.
   */
  async function applyTeam(invocationRoot: string) {
    const folder = await realpath(invocationRoot);
    let fungiMcp: Awaited<ReturnType<typeof folderTeam>>;
    // Another folder switching at the same moment is waited for, not refused.
    // Past the bound, the change below is refused as a reload is.
    const deadline = Date.now() + 20_000;
    while (reloading !== undefined && Date.now() < deadline)
      await Promise.race([
        Promise.allSettled([reloading]),
        delay(deadline - Date.now(), undefined, { ref: false }),
      ]);
    await changeConfiguration(
      (runtime, root) =>
        root === folder ? stageChange(runtime, { fungiMcp }) : undefined,
      () => undefined,
      async () => {
        fungiMcp = await folderTeam(folder);
      },
    );
  }

  /** The Team each open Agent of one folder uses from its next turn. */
  async function openTeams(invocationRoot: string) {
    const folder = await realpath(invocationRoot);
    await Promise.allSettled(pendingOpenings);
    const used: (string | null)[] = [];
    for (const pending of new Set(owners.values())) {
      const { runtime } = await pending;
      if (roots.get(runtime.databasePath) === folder)
        used.push(teams.get(runtime) ?? null);
    }
    return used;
  }
  /** The Team address each open Agent uses from its next turn. */
  const teams = new WeakMap<LocalServiceRuntime, string | undefined>();
  const gates = new Map<string, AdmissionGate>();
  const opening = new Map<Promise<LocalServiceOwner>, string>();
  const pendingOpenings = new Set<Promise<LocalServiceOwner>>();
  let stopping = false;
  let admissionVersion = 0;
  let closing: Promise<void> | undefined;
  let restoring: Promise<void> | undefined;
  /** Requests, streams and operations currently using each open store. */
  const uses = new Map<string, number>();
  /** Live event responses are observers, not work that survives orderly stop. */
  const eventResponses = new Set<() => Promise<void>>();
  /** Stores found idle by the previous sweep. */
  const idleCandidates = new Set<string>();
  /** Evicted stores keep their close, including failure, ahead of any reopen. */
  const releasing = new Map<string, Promise<void>>();
  const released = new WeakSet<LocalServiceRuntime>();
  const openedByStore = new Map<string, Promise<LocalServiceOwner>>();
  const routesByRuntime = new WeakMap<
    LocalServiceRuntime,
    ReturnType<typeof createSessionHttpRoutes>
  >();
  let sweeping: Promise<void> | undefined;
  const sweepTimer = setInterval(() => {
    void sweepIdle().catch((cause: unknown) => {
      logEvent("service-owner.sweep-idle", cause);
    });
  }, idleSweepMs);
  sweepTimer.unref();

  function saveRecovery(): Promise<void> {
    if (recoveryPath === undefined) return Promise.resolve();
    const path = recoveryPath;
    const next = saving.then(async () => {
      // A ready listener may admit a new Agent during the initial read. Merge
      // saved references before capturing any replacement list.
      const loaded = await loadRecovery();
      if (loaded.kind === "disabled") {
        logEvent("service-owner.save-recovery-disabled", loaded.error);
        return;
      }
      await writeFileAtomic(path, JSON.stringify([...recovery.values()]), {
        mode: 0o600,
      });
    });
    // A recovery hint write must not hide a live owner or poison later saves.
    saving = next.catch((cause: unknown) => {
      logEvent("service-owner.save-recovery", cause);
    });
    return saving;
  }

  function trackOpening(
    pending: Promise<LocalServiceOwner>,
    invocationRoot: string,
    key: string,
  ) {
    const opened = pending;
    // Runtime ownership survives a failed recovery-reference write. Shutdown
    // must still drain it before the service can release its owner lock.
    opening.set(opened, key);
    void opened.then(
      (owner) => {
        opening.set(opened, owner.runtime.agentId);
        openedByStore.set(owner.runtime.databasePath, opened);
      },
      (cause: unknown) => {
        opening.delete(opened);
        logEvent("service-owner.open-runtime", cause);
      },
    );
    pending = pending.then(async (owner) => {
      roots.set(owner.runtime.databasePath, invocationRoot);
      if (wakes.delete(owner.runtime.databasePath)) scheduleWakes();
      if (recoveryPath !== undefined) {
        const reference: z.infer<typeof recoveryOwnerSchema> = {
          invocationRoot,
          databasePath: owner.runtime.databasePath,
        };
        recovery.set(owner.runtime.databasePath, reference);
        await saveRecovery();
      }
      return owner;
    });
    owners.set(key, pending);
    pendingOpenings.add(pending);
    void pending.then(
      (owner) => {
        owners.set(`store:${owner.runtime.databasePath}`, pending);
        const projectKey = `project:${invocationRoot}`;
        if (!owners.has(projectKey)) owners.set(projectKey, pending);
        pendingOpenings.delete(pending);
      },
      () => {
        if (owners.get(key) === pending) owners.delete(key);
        pendingOpenings.delete(pending);
      },
    );
    return pending;
  }

  function gateFor(databasePath: string) {
    let gate = gates.get(databasePath);
    if (gate === undefined) {
      gate = new AdmissionGate();
      gates.set(databasePath, gate);
    }
    return gate;
  }

  /** Admit one piece of work to an Agent, refusing it if the Agent is archived by then. */
  async function admitted<Value>(
    owner: LocalServiceRuntime,
    admit: () => Promise<Value>,
  ): Promise<Value> {
    const release = await gateFor(owner.databasePath).lease();
    try {
      ensureRunning();
      admissionVersion++;
      if (isArchivedStore(owner.databasePath, configRoot))
        throw new AgentArchiveRefused(
          "archived",
          `Agent ${owner.agentId} is archived; unarchive it to work with it`,
        );
      return await admit();
    } finally {
      release();
      pruneGate(owner.databasePath);
    }
  }

  /** The gate of an Agent whose last admission just ended is forgotten. */
  function pruneGate(databasePath: string) {
    if (gates.get(databasePath)?.idle === true) gates.delete(databasePath);
  }

  /**
   * One Session as a client may use it: work starts (a prompt, a compaction, a
   * send) only through an admission that finds the Agent in use.
   */
  function gatedSession(
    owner: LocalServiceRuntime,
    sessionId: string,
    attachment?: LocalUiAttachment,
    inputSource: InputSource = "host",
  ): Session {
    const session = owner.getSession(sessionId, attachment, inputSource);
    function command(input: PromptCommand | CompactCommand): Promise<Accepted>;
    function command(
      input: CancelCommand | SendNowCommand,
    ): Promise<CancelResult>;
    function command(
      input: AbortCommand | BranchCommand | OperatorCommand | TitleCommand,
    ): Promise<undefined>;
    function command(input: ForkCommand): Promise<ForkedSession>;
    function command(
      input: SessionCommand,
    ): Promise<Accepted | CancelResult | ForkedSession | undefined>;
    function command(input: SessionCommand) {
      return input.type === "prompt" || input.type === "compact"
        ? admitted(owner, () => session.command(input))
        : session.command(input);
    }
    return {
      ...session,
      command,
      send: (...args) => admitted(owner, () => session.send(...args)),
    };
  }

  function ensureRunning() {
    if (stopping) throw new ReceiverUnavailable("Local service is stopping");
  }

  /** Count one use of an open store until its release; any use resets idleness. */
  function hold(databasePath: string) {
    uses.set(databasePath, (uses.get(databasePath) ?? 0) + 1);
    idleCandidates.delete(databasePath);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const remaining = (uses.get(databasePath) ?? 1) - 1;
      if (remaining > 0) uses.set(databasePath, remaining);
      else uses.delete(databasePath);
    };
  }

  /** An open runtime held for one use; a store released meanwhile is reopened. */
  async function acquire(selection: PrivateLocalServiceSelection) {
    for (;;) {
      const { runtime, openingHere } = await ownerFor(selection);
      if (!released.has(runtime))
        return { runtime, openingHere, release: hold(runtime.databasePath) };
    }
  }

  function routesFor(
    owner: LocalServiceRuntime,
    attachment?: LocalUiAttachment,
  ) {
    const createRoutes = () =>
      createSessionHttpRoutes(
        (id) => gatedSession(owner, id, attachment, "person"),
        owner.listSessions,
        (requestId) => admitted(owner, () => owner.createSession(requestId)),
        owner.deleteSession,
        () => owner.personExtensions,
        () => owner.capabilities(),
      );
    if (attachment !== undefined) return createRoutes();
    let routes = routesByRuntime.get(owner);
    if (routes === undefined) {
      routes = createRoutes();
      routesByRuntime.set(owner, routes);
    }
    return routes;
  }

  /**
   * Serve one client request on an Agent's mounted route, reopening a released
   * Agent. A streamed body (a Session watch) keeps the Agent in use until it
   * ends or the client disconnects.
   */
  async function serve(
    selection: Pick<
      PrivateLocalServiceSelection,
      "invocationRoot" | "databasePath"
    >,
    request: Request,
    attachment?: LocalUiAttachment,
  ): Promise<Response> {
    const { runtime, release } = await acquire(selection);
    const streamAbort = new AbortController();
    let response: Response;
    try {
      response = await routesFor(runtime, attachment).fetch(
        new Request(request, {
          signal: AbortSignal.any([request.signal, streamAbort.signal]),
        }),
      );
    } catch (cause) {
      release();
      throw cause;
    }
    const body = response.body;
    if (body === null) {
      release();
      return response;
    }
    const reader = body.getReader();
    let finish = release;
    let cancelling: Promise<void> | undefined;
    const cancelBody: typeof reader.cancel = (reason) => {
      cancelling ??= reader.cancel(reason).finally(() => {
        finish();
      });
      return cancelling;
    };
    if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
      const stop = (): Promise<void> => {
        streamAbort.abort();
        // Hono on current Bun observes response cancellation, not just the
        // Request signal. Join cancellation before releasing this stream's use.
        return cancelBody(streamAbort.signal.reason);
      };
      finish = () => {
        eventResponses.delete(stop);
        release();
      };
      eventResponses.add(stop);
      // An already-admitted route may finish opening its response during stop.
      if (stopping) await stop();
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) {
              finish();
              controller.close();
            } else if (chunk.value instanceof Uint8Array)
              controller.enqueue(chunk.value);
            else throw new TypeError("A Local route streamed a non-byte chunk");
          } catch (cause) {
            finish();
            controller.error(cause);
          }
        },
        cancel(reason) {
          return cancelBody(reason);
        },
      }),
      response,
    );
  }

  async function effectiveModel(
    selection: Pick<
      PrivateLocalServiceSelection,
      "invocationRoot" | "databasePath"
    >,
    sessionId: string,
    signal: AbortSignal,
  ) {
    const { runtime, release } = await acquire(selection);
    try {
      return await runtime.effectiveModel(sessionId, signal);
    } finally {
      release();
    }
  }

  async function sandboxStatus(
    selection: Pick<
      PrivateLocalServiceSelection,
      "invocationRoot" | "databasePath"
    >,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const { runtime, release } = await acquire(selection);
    try {
      signal.throwIfAborted();
      return runtime.sandboxStatus();
    } finally {
      release();
    }
  }

  /**
   * Close Agents nothing uses that hold no work a reopen could not resume,
   * on their second consecutive idle check, and forget them for restart.
   */
  function sweepIdle(): Promise<void> {
    sweeping ??= (async () => {
      const closed: Promise<void>[] = [];
      const stores = new Map<string, Promise<LocalServiceOwner>>();
      for (const [key, pending] of owners)
        if (key.startsWith("store:")) stores.set(key.slice(6), pending);
      for (const databasePath of idleCandidates)
        if (!stores.has(databasePath)) idleCandidates.delete(databasePath);
      for (const [databasePath, pending] of stores) {
        // A configuration reload holds every open Agent it snapshotted until
        // it commits; releasing one beneath it would strand that reload.
        const busy = () =>
          stopping ||
          reloading !== undefined ||
          uses.has(databasePath) ||
          gates.has(databasePath) ||
          owners.get(`store:${databasePath}`) !== pending;
        if (busy()) {
          idleCandidates.delete(databasePath);
          continue;
        }
        let runtime: LocalServiceRuntime;
        let idle: boolean;
        let wakeAt: number | null;
        try {
          ({ runtime } = await pending);
          const state = await runtime.idle();
          idle = state.idle;
          wakeAt = state.wakeAt;
        } catch (cause) {
          // One unreadable Agent stays open; the sweep still checks the rest.
          logEvent("service-owner.read-idle", cause);
          idleCandidates.delete(databasePath);
          continue;
        }
        // Anything that started while idleness was read keeps the Agent open.
        if (!idle || busy()) {
          idleCandidates.delete(databasePath);
          continue;
        }
        if (!idleCandidates.has(databasePath)) {
          idleCandidates.add(databasePath);
          continue;
        }
        closed.push(releaseStore(databasePath, pending, runtime, wakeAt));
      }
      await Promise.all(closed);
    })().finally(() => {
      sweeping = undefined;
    });
    return sweeping;
  }

  /** Forget empty Agents; retain a future wake for the next service owner. */
  function rememberIdleWake(databasePath: string, wakeAt: number | null) {
    const reference = recovery.get(databasePath);
    if (wakeAt === null || reference === undefined) {
      recovery.delete(databasePath);
      return undefined;
    }
    const scheduled = { ...reference, wakeAt };
    recovery.set(databasePath, scheduled);
    return scheduled;
  }

  function releaseStore(
    databasePath: string,
    pending: Promise<LocalServiceOwner>,
    runtime: LocalServiceRuntime,
    wakeAt: number | null,
  ) {
    idleCandidates.delete(databasePath);
    released.add(runtime);
    for (const [key, value] of owners)
      if (value === pending) owners.delete(key);
    emptySessions.delete(databasePath);
    roots.delete(databasePath);
    const scheduled = rememberIdleWake(databasePath, wakeAt);
    const opened = openedByStore.get(databasePath);
    const closed = (async () => {
      // A failed drain still owns resources: shutdown must observe its failure.
      await runtime.close();
      openedByStore.delete(databasePath);
      if (opened !== undefined) opening.delete(opened);
      if (scheduled !== undefined && !stopping) {
        wakes.set(databasePath, scheduled);
        scheduleWakes();
      }
      await saveRecovery();
    })();
    releasing.set(databasePath, closed);
    return closed.then(() => {
      if (releasing.get(databasePath) === closed)
        releasing.delete(databasePath);
    });
  }

  /** Settle every pending release of this store, then continue synchronously. */
  async function releasedClosed(databasePath: string) {
    for (
      let closed = releasing.get(databasePath);
      closed !== undefined;
      closed = releasing.get(databasePath)
    ) {
      await closed;
      ensureRunning();
    }
  }

  function selected(
    owner: LocalServiceRuntime,
    sessionId: string,
    invocationRoot: string,
    release: () => void,
  ) {
    return {
      agentId: owner.agentId,
      databasePath: owner.databasePath,
      invocationRoot,
      sessionId,
      session: gatedSession(owner, sessionId),
      /** End this selection's use; the mounted route reopens the Agent later. */
      release,
    };
  }

  async function createSession(creation: PrivateLocalSessionCreation) {
    return select(creation, creation.requestId);
  }

  function belongsToProject(invocationRoot: string, databasePath: string) {
    const within = relative(invocationRoot, databasePath);
    return !isAbsolute(within) && within !== ".." && !within.startsWith("../");
  }

  async function selectedDatabasePath(
    invocationRoot: string,
    requested: string | undefined,
  ) {
    const databasePath =
      requested === undefined
        ? undefined
        : await realpath(resolve(invocationRoot, requested));
    if (databasePath !== undefined) return databasePath;
    // Name the project's open Agent by its store, so a reopen after an idle
    // release waits for that close like any other store selection.
    const projectOwner = owners.get(`project:${invocationRoot}`);
    if (projectOwner !== undefined)
      return (await projectOwner).runtime.databasePath;
    const stores = (
      await listPrivateLocalAgentStores(invocationRoot, "active", configRoot)
    ).filter((path) => {
      try {
        readPrivateLocalAgentProfile(path);
        return true;
      } catch (cause) {
        if (!(cause instanceof LocalStoreSchemaError)) throw cause;
        return false;
      }
    });
    ensureRunning();
    if (stores.length > 1)
      throw new LocalAgentSelectionAmbiguous(
        stores.map((store) => basename(dirname(store))),
      );
    return stores[0];
  }

  /** After a reload the captured configuration reads the folder's Team itself. */
  async function openAgent(
    invocationRoot: string,
    options: Parameters<OpenLocalServiceRuntime>[0],
  ) {
    const captured = configuration;
    let team: string | undefined;
    let runtime: LocalServiceRuntime;
    if (captured !== undefined) {
      // Refuse here, where the cause keeps its kind.
      await folderTeam(invocationRoot);
      runtime = await openRuntime({
        ...options,
        configuration: async (store) => {
          const loaded = await loadConfiguration(
            captured,
            invocationRoot,
            store,
          );
          team = loaded.fungiMcp?.endpoint.href;
          return loaded;
        },
      });
    } else {
      const fungiMcp = await folderTeam(invocationRoot);
      team = fungiMcp?.endpoint.href;
      runtime = await openRuntime(
        fungiMcp === undefined ? options : { ...options, fungiMcp },
      );
    }
    teams.set(runtime, team);
    return { runtime };
  }

  async function ownerFor(selection: PrivateLocalServiceSelection) {
    while (pendingReload() !== undefined) await pendingReload();
    ensureRunning();
    const invocationRoot = await realpath(selection.invocationRoot);
    const databasePath = await selectedDatabasePath(
      invocationRoot,
      selection.databasePath,
    );
    ensureRunning();
    if (selection.mode !== undefined && databasePath !== undefined) {
      const child = readPrivateLocalAgentProfile(databasePath);
      if (child.createdBy !== null) {
        const stores = await listPrivateLocalAgentStores(
          invocationRoot,
          "active",
          configRoot,
        );
        const creatorPath = stores.find(
          (path) => basename(dirname(path)) === child.createdBy,
        );
        if (
          creatorPath === undefined ||
          !modeWithinCeiling(
            selection.mode,
            readPrivateLocalAgentProfile(creatorPath).mode,
          )
        )
          throw new AgentCreateRefused(
            "exceeds_creator",
            "a created Agent cannot exceed its creator's permission mode",
          );
      }
    }
    // A new project selection shares its in-flight owner; explicit resume keys the store.
    const key =
      databasePath === undefined
        ? `project:${invocationRoot}`
        : `store:${databasePath}`;
    while (pendingReload() !== undefined) await pendingReload();
    ensureRunning();
    // One process owns a store once: a reopen waits for its released close.
    if (databasePath !== undefined) await releasedClosed(databasePath);
    let pending = owners.get(key);
    if (pending === undefined && pendingOpenings.size > 0) {
      // A fresh project does not reveal its canonical store path until opening.
      // Let current openings install both project and store aliases, then recheck.
      await Promise.allSettled(pendingOpenings);
      while (pendingReload() !== undefined) await pendingReload();
      ensureRunning();
      pending = owners.get(key);
    }
    const openingHere = pending === undefined;
    if (pending === undefined) {
      const projectControl =
        databasePath === undefined ||
        belongsToProject(invocationRoot, databasePath);
      let options: Parameters<OpenLocalServiceRuntime>[0] = {
        configRoot,
        invocationRoot,
        databasePath,
        // The host must persist/admit this BEFORE Shiitake can recover work.
        mode: selection.mode,
        agentControl: projectControl ? directory(invocationRoot) : undefined,
        mail: projectControl ? mailRouting(invocationRoot) : undefined,
        meshAdmission,
        onExecRuleMatch,
        onExecApprovalDecision,
        onSandboxFailure,
      };
      if (onModelStreamRecord !== undefined)
        options = { ...options, onModelStreamRecord };
      if (serviceNative !== undefined)
        options = { ...options, native: serviceNative() };
      pending = trackOpening(
        openAgent(invocationRoot, options),
        invocationRoot,
        key,
      );
    }
    const owner = await pending;
    ensureRunning();
    return { runtime: owner.runtime, openingHere };
  }

  async function select(
    selection: PrivateLocalServiceSelection,
    createRequestId?: string,
  ) {
    const { runtime: owner, openingHere, release } = await acquire(selection);
    try {
      // Refuse a mode before a Session exists that nobody would use. An Agent
      // this selection opened already has its mode.
      const mode = openingHere ? undefined : selection.mode;
      if (mode !== undefined) owner.assertModeReady(mode);
      const { sessionId, otherPathKept } = await selectedSession(
        owner,
        selection,
        createRequestId,
      );
      // Only a request that got its Session may change the Agent's mode.
      if (mode !== undefined) await owner.setMode(mode);
      if (selection.mode !== undefined)
        for (const { record } of meshDirectories.values())
          if (
            record.agents.some(
              ({ databasePath }) => databasePath === owner.databasePath,
            )
          )
            void reportModes(record);
      return {
        ...selected(
          owner,
          sessionId,
          await realpath(selection.invocationRoot),
          release,
        ),
        otherPathKept,
      };
    } catch (cause) {
      release();
      throw cause;
    }
  }

  async function selectedSession(
    owner: LocalServiceRuntime,
    selection: PrivateLocalServiceSelection,
    createRequestId: string | undefined,
  ) {
    let sessionId = selection.sessionId;
    if (createRequestId !== undefined) {
      sessionId = await owner.createSession(createRequestId);
      ensureRunning();
    } else if (sessionId === undefined) {
      const summaries = await readPrivateLocalSessionSummaries(
        owner.databasePath,
      );
      sessionId = summaries.find((summary) => summary.hasContent)?.sessionId;
      if (sessionId === undefined) {
        let empty = emptySessions.get(owner.databasePath);
        if (empty === undefined) {
          empty = owner.createSession(createPrivateLocalSessionRequestId());
          emptySessions.set(owner.databasePath, empty);
        }
        sessionId = await empty;
      }
      ensureRunning();
    }
    const otherPathKept =
      selection.clientPath !== undefined &&
      !owner.bindSessionPath(sessionId, selection.clientPath);
    return { sessionId, otherPathKept };
  }

  /**
   * Project mail routing for every Agent this service owns in one project.
   * Delivery opens an idle addressed Agent, so its admitted mail wakes it; the
   * recipient's own ingress decides what it accepts.
   */
  function mailRouting(invocationRoot: string): PrivateLocalMailRouting {
    const control = directory(invocationRoot);
    return {
      deliver: async (mail) => {
        const senderAgentId =
          mail.from.kind === "agent" ? mail.from.agentId : undefined;
        const remote = [...meshDirectories.values()].find(
          ({ record }) =>
            record.invocationRoot === invocationRoot &&
            record.bindings.some(
              (binding) => binding.agentId === senderAgentId,
            ),
        );
        if (remote !== undefined) {
          // The host decides about an Agent that a full list may leave out.
          if (
            remote.agents.length < machineDirectoryLimit &&
            !remote.agents.some((agent) => agent.agentId === mail.to.agentId)
          )
            throw new Error("Mesh mail recipient is outside this Team");
          const { meta: stated, ...unsigned } = mail;
          const meta = nameLinkingMember(stated, remote.record.memberId);
          // Fleet froze this letter before transport. Redial may take ten
          // seconds; repeat that same key (including after a lost receipt),
          // never invent a second letter or turn a short drop into a refusal.
          const envelope = {
            key: mail.key,
            kind: "agentMail",
            address: {
              scopeId: remote.record.scopeId,
              agentId: mail.to.agentId,
            },
            event: meta === undefined ? unsigned : { ...unsigned, meta },
          };
          const result = await Effect.runPromise(
            Effect.retry(
              Effect.tryPromise({
                try: () => mesh.deliver(remote.record, envelope, senderAgentId),
                catch: (cause) => cause,
              }),
              {
                schedule: Schedule.exponential("500 millis"),
                times: 5,
                while: (cause) => cause instanceof MachineLinkPostUnavailable,
              },
            ),
          ).catch((cause: unknown) => {
            throw cause instanceof MachineLinkPostUnavailable
              ? new OperationRefused(
                  "Could not confirm your Team received this work after reconnecting. Check fungi link status; if you send it again, use the same requestId so it cannot run twice.",
                  { cause },
                )
              : cause;
          });
          // A transport acknowledgement is not an Agent's admission receipt.
          if (result === "accepted" || result === "duplicate")
            throw new Error("Mesh recipient did not return command acceptance");
          if (result === "refused" || result.status === "refused") {
            const refusal =
              result === "refused" || !("receipt" in result)
                ? undefined
                : machineWorkRefusalText(result.receipt);
            throw new OperationRefused(
              refusal ?? "The Agent refused this mail",
            );
          }
          if (!("receipt" in result))
            throw new Error("Mesh recipient did not return command acceptance");
          return parseDelegationReceipt(JSON.stringify(result.receipt));
        }
        const { owner, release } = await control.owner(
          mail.to.agentId,
          new AbortController().signal,
        );
        try {
          const addressed = await liveReplyRecipient(owner, mail);
          const receipt = await admitted(owner, () =>
            owner.acceptMail(addressed),
          );
          if (
            mail.to.sessionId === undefined &&
            receipt.sessionId === undefined
          )
            throw new Error("Sessionless mail acceptance returned no Session");
          return receipt;
        } finally {
          release();
        }
      },
      // A settled command stays readable once its Agent is archived.
      readSettlement: async (agentId, sessionId, commandId) => {
        const { owner, release } = await control.owner(
          agentId,
          new AbortController().signal,
          true,
        );
        try {
          return await owner.readSettlement(sessionId, commandId);
        } finally {
          release();
        }
      },
    };
  }

  function directory(invocationRoot: string): LocalAgentControlDirectory &
    Readonly<{
      targets: (
        signal: AbortSignal,
        visibility?: LocalStoreVisibility,
      ) => Promise<ReadonlyMap<string, string>>;
      owner: (
        agentId: string,
        signal: AbortSignal,
        /** Retained reads and future-only schedule controls may borrow archived owners. */
        includeArchived?: boolean,
      ) => Promise<HeldRuntime>;
    }> {
    async function targets(
      signal: AbortSignal,
      visibility: LocalStoreVisibility = "active",
    ) {
      ensureRunning();
      signal.throwIfAborted();
      const paths = await listPrivateLocalAgentStores(
        invocationRoot,
        visibility,
        configRoot,
      );
      signal.throwIfAborted();
      const result = new Map<string, string>();
      for (const databasePath of paths) {
        // Discovery can follow symlinks for human resume; model control cannot
        // cross the canonical project boundary through one of those links.
        if (!belongsToProject(invocationRoot, databasePath)) continue;
        const agentId = basename(dirname(databasePath));
        if (result.has(agentId))
          throw new Error("Local Agent identity is ambiguous");
        result.set(agentId, databasePath);
      }
      return result;
    }
    async function admittedOwner(
      agentId: string,
      signal: AbortSignal,
      includeArchived = false,
    ) {
      const visibility = includeArchived ? "all" : "active";
      const databasePath = (await targets(signal, visibility)).get(agentId);
      if (databasePath === undefined) return outsideOrArchived(agentId, signal);
      const { runtime, release } = await acquire({
        invocationRoot,
        databasePath,
      });
      try {
        // Archived while the owner opened: the Agent is no longer in use.
        if ((await targets(signal, visibility)).get(agentId) !== databasePath)
          return await outsideOrArchived(agentId, signal);
        signal.throwIfAborted();
        ensureRunning();
        return { owner: runtime, release };
      } catch (cause) {
        release();
        throw cause;
      }
    }
    async function outsideOrArchived(
      agentId: string,
      signal: AbortSignal,
    ): Promise<never> {
      if ((await targets(signal, "archived")).has(agentId))
        throw new AgentArchiveRefused(
          "archived",
          `Agent ${agentId} is archived; unarchive it to work with it`,
        );
      throw new OperationRefused("Agent is outside this Local project");
    }
    /**
     * Run a sender-authenticated question/goal command on an active child.
     * Archive still owns admission: unarchive before answering, escalating or
     * controlling its goal. The extension owns authority; this door names the caller.
     */
    async function callChildAs<Output>(
      target: Readonly<{ agentId: string; sessionId: string }>,
      senderAgentId: string,
      senderSessionId: string,
      extensionId: string,
      command: string,
      commandInput: Json,
      output: Schema.Decoder<Output>,
      signal: AbortSignal,
    ): Promise<Output> {
      ensureRunning();
      signal.throwIfAborted();
      const databasePath = (await targets(signal, "active")).get(
        target.agentId,
      );
      if (databasePath === undefined)
        return outsideOrArchived(target.agentId, signal);
      const { owner, release } = await admittedOwner(target.agentId, signal);
      try {
        return await admitted(owner, async () =>
          Schema.decodeUnknownSync(output)(
            await owner
              .getSession(target.sessionId)
              .extension(extensionId)
              .call(command, commandInput, {
                agentId: senderAgentId,
                sessionId: senderSessionId,
              }),
          ),
        );
      } finally {
        release();
      }
    }
    async function answerAsSender(
      input: Parameters<NonNullable<LocalAgentControlDirectory["answer"]>>[0],
      senderAgentId: string,
      senderSessionId: string,
      signal: AbortSignal,
    ): Promise<AgentControlAnswerOutput> {
      const decoded = await callChildAs(
        input,
        senderAgentId,
        senderSessionId,
        questionContract.id,
        "answerAgent",
        {
          askId: input.askId,
          requestId: input.requestId,
          answers: input.answers,
        },
        questionContract.commands.answerAgent.output,
        signal,
      );
      const { result } = decoded;
      if (result.result === "accepted")
        return result.commandId === undefined
          ? { status: "answered", via: result.via }
          : {
              status: "answered",
              via: result.via,
              commandId: result.commandId,
            };
      if (result.result === "closed")
        return { status: "closed", reason: result.status };
      if (result.result === "refused")
        return { status: "refused", reason: result.reason };
      return { status: "not_found" };
    }
    async function escalateAsSender(
      input: Parameters<NonNullable<LocalAgentControlDirectory["escalate"]>>[0],
      senderAgentId: string,
      senderSessionId: string,
      signal: AbortSignal,
    ): Promise<AgentControlEscalateOutput> {
      const commandInput: Json = { askId: input.itemId };
      if (input.note !== undefined)
        Object.assign(commandInput, { note: input.note });
      const decoded = await callChildAs(
        input,
        senderAgentId,
        senderSessionId,
        questionContract.id,
        "escalateAgent",
        commandInput,
        questionContract.commands.escalateAgent.output,
        signal,
      );
      if (decoded.result === "escalated") {
        if (decoded.to === "person")
          return { status: "escalated", to: "person" };
        const { owner, release } = await admittedOwner(
          decoded.waitingOn.agentId,
          signal,
        );
        try {
          // The next parent is not the child's original delegator, so its
          // ordinary rest report cannot notify them. Admit the handoff here.
          await admitted(owner, () =>
            owner
              .getSession(decoded.waitingOn.sessionId)
              .send(
                `${senderAgentId} escalated a question to you: child ${input.agentId}, Session ${input.sessionId}, item ${input.itemId}.${input.note === undefined ? "" : ` Note: ${input.note}`} Read it with agents.read; answer with agents.answer or bubble it up with agents.escalate.`,
                {
                  requestId: `escalate:${input.itemId}:${senderAgentId}:${senderSessionId}`,
                  delivery: "followUp",
                },
              ),
          );
        } finally {
          release();
        }
        return {
          status: "escalated",
          to: "agent",
          waitingOn: decoded.waitingOn,
        };
      }
      if (decoded.result === "closed")
        return { status: "closed", reason: decoded.status };
      if (decoded.result === "refused")
        return { status: "refused", reason: decoded.reason };
      return { status: "not_found" };
    }
    async function goalAsDelegator(
      input: Parameters<NonNullable<LocalAgentControlDirectory["goal"]>>[0],
      senderAgentId: string,
      senderSessionId: string,
      signal: AbortSignal,
    ): ReturnType<NonNullable<LocalAgentControlDirectory["goal"]>> {
      const decoded = await callChildAs(
        input,
        senderAgentId,
        senderSessionId,
        goalContract.id,
        "controlAgent",
        { action: input.action, reason: input.reason },
        goalContract.commands.controlAgent.output,
        signal,
      );
      if (decoded.result === "refused")
        return { status: "refused", reason: decoded.reason };
      return { status: decoded.result };
    }
    /**
     * The first command still queued or running on any of an Agent's Sessions,
     * so an archive can name it rather than cancel it.
     */
    async function runningCommand(owner: LocalServiceRuntime) {
      let after: string | undefined;
      do {
        const page = await owner.listSessions(after);
        for (const row of page.sessions) {
          if (row.state !== "running" && row.state !== "needs_you") continue;
          const { activity } = await owner
            .getSession(row.sessionId)
            .read({ limit: 1 });
          if ("commandId" in activity.queue)
            return {
              sessionId: row.sessionId,
              commandId: activity.queue.commandId,
            };
        }
        after = page.next;
      } while (after !== undefined);
      return undefined;
    }
    /**
     * Archive or restore one Agent by flipping the flag its store owns. A
     * person may do it to any Agent; an Agent only to one it created, never
     * itself. Archiving never cancels work, so it refuses while a command runs.
     */
    async function setArchived(
      { agentId, by }: LocalArchiveRequest,
      archived: boolean,
      signal: AbortSignal,
    ) {
      const databasePath = (await targets(signal, "all")).get(agentId);
      if (databasePath === undefined)
        throw new OperationRefused("Agent is outside this Local project");
      let createdBy: string | null;
      try {
        ({ createdBy } = readPrivateLocalAgentProfile(databasePath));
      } catch (error) {
        if (!(error instanceof LocalStoreSchemaError)) throw error;
        throw new AgentArchiveRefused("unreadable", error.message);
      }
      if (by.kind === "agent") {
        if (by.agentId === agentId)
          throw new AgentArchiveRefused(
            "self",
            "an Agent cannot archive or restore itself",
          );
        if (createdBy !== by.agentId)
          throw new AgentArchiveRefused(
            "not_creator",
            "an Agent can archive or restore only an Agent it created",
          );
      }
      const { runtime: owner, release } = await acquire({
        invocationRoot,
        databasePath,
      });
      // Alone with the Agent: no work is admitted between the checks and the flag.
      try {
        await gateFor(databasePath).exclusive(async () => {
          if (archived) {
            const running = await runningCommand(owner);
            if (running !== undefined)
              throw new AgentArchiveRefused(
                "running",
                `command ${running.commandId} is running in Session ${running.sessionId}; cancel it first`,
              );
            const waiting = await owner.pendingDelegation();
            if (waiting !== undefined)
              throw new AgentArchiveRefused(
                "pending",
                waiting.unreadable === undefined
                  ? `it still waits for command ${waiting.commandId} it delegated to Agent ${waiting.agentId} (Session ${waiting.sessionId}); wait for it or cancel it first`
                  : `it delegated command ${waiting.commandId} to Agent ${waiting.agentId} (Session ${waiting.sessionId}) and that work cannot be read (${waiting.unreadable}); wait for it or cancel it first`,
              );
          }
          signal.throwIfAborted();
          owner.setArchived(archived);
        });
      } finally {
        release();
        pruneGate(databasePath);
      }
    }
    const linked: LocalLinkedTeams = {
      all: (localAgentId, signal) => {
        signal.throwIfAborted();
        return linkedTeams(invocationRoot, localAgentId, true);
      },
      reaching: async (localAgentId, agentId, signal) => {
        signal.throwIfAborted();
        const holds = ({ agents }: LocalLinkedTeam) =>
          agents.some((agent) => agent.agentId === agentId);
        const known = await linkedTeams(invocationRoot, localAgentId, false);
        const team = known.find(holds);
        // Ask again only for an Agent neither the last list nor the folder has.
        if (
          team !== undefined ||
          known.length === 0 ||
          (await targets(signal, "all")).has(agentId)
        )
          return team;
        return (await linkedTeams(invocationRoot, localAgentId, true)).find(
          holds,
        );
      },
    };
    return {
      linked,
      targets,
      owner: admittedOwner,
      answer: answerAsSender,
      escalate: escalateAsSender,
      goal: goalAsDelegator,
      archive: (request, signal) => setArchived(request, true, signal),
      unarchive: (request, signal) => setArchived(request, false, signal),
      list: async (signal, options) => {
        const stores = await targets(
          signal,
          options?.archived === true ? "archived" : "active",
        );
        return [...stores].map(([agentId, databasePath]) => {
          let profile: ReturnType<typeof readPrivateLocalAgentProfile>;
          try {
            profile = readPrivateLocalAgentProfile(databasePath);
          } catch (error) {
            // One store written before the current schema fails its own row,
            // loudly; the other Agents still list.
            if (!(error instanceof LocalStoreSchemaError)) throw error;
            logEvent("list-agent-store", error);
            return {
              agentId,
              name: agentId,
              workingDirectory: invocationRoot,
              unreadable: error.message,
            } satisfies LocalAgentControlAgent;
          }
          const { name, model, createdBy } = profile;
          let agent: LocalAgentControlAgent = {
            agentId,
            name: name ?? agentId,
            workingDirectory: invocationRoot,
          };
          agent = { ...agent, createdBy };
          return model === null ? agent : { ...agent, model };
        });
      },
      create: async (
        {
          requestId,
          name,
          model,
          folder,
          extensions: requested = [],
          createdBy,
          createdBySessionId,
        },
        signal,
      ) => {
        ensureRunning();
        signal.throwIfAborted();
        z.string().min(1).max(256).parse(createdBySessionId);
        // An Agent creating an Agent cannot give it more than it holds. Refuse
        // before anything exists; never trim the request.
        const creatorDatabase = (await targets(signal)).get(createdBy);
        if (creatorDatabase === undefined)
          throw new AgentCreateRefused(
            "no_creator",
            "the creating Agent is not in this Local project",
          );
        const creatorStore = dirname(creatorDatabase);
        const creatorProfile = readPrivateLocalAgentProfile(creatorDatabase);
        const refusedFolder = (cause: unknown, subject: string) =>
          new AgentCreateRefused(
            "exceeds_creator",
            cause instanceof z.ZodError
              ? `${subject} must be a project-relative path without '..'`
              : cause instanceof Error &&
                  "code" in cause &&
                  (cause.code === "ENOENT" || cause.code === "ENOTDIR")
                ? `${subject} must be an existing directory`
                : cause instanceof Error
                  ? cause.message
                  : `${subject} must be an existing project directory`,
          );
        let creatorFolder: ReturnType<typeof resolveAgentFolder>;
        try {
          creatorFolder = resolveAgentFolder(
            invocationRoot,
            creatorProfile.folder,
          );
        } catch (cause) {
          throw refusedFolder(cause, "The creating Agent's folder");
        }
        let childFolder: ReturnType<typeof resolveAgentFolder>;
        try {
          childFolder = resolveAgentFolder(
            invocationRoot,
            folder ?? creatorProfile.folder,
          );
        } catch (cause) {
          throw refusedFolder(cause, "Agent folder");
        }
        if (!belongsToProject(creatorFolder.absolute, childFolder.absolute))
          throw new AgentCreateRefused(
            "exceeds_creator",
            "Agent folder resolves outside the creator's folder",
          );
        try {
          await extensions.assertHeldByAgent(creatorStore, requested);
        } catch (error) {
          if (
            error instanceof LocalExtensionError &&
            error.reason === "not-held"
          )
            throw new AgentCreateRefused("exceeds_creator", error.message);
          throw error;
        }
        const key = `create:${JSON.stringify([invocationRoot, requestId])}`;
        const creator = { agentId: createdBy, sessionId: createdBySessionId };
        const createStore = await resolvePrivateLocalCreateStore(
          invocationRoot,
          requestId,
          creator,
        );
        signal.throwIfAborted();
        ensureRunning();
        const databasePath = createStore.databasePath;
        for (const id of requested)
          await extensions.enableAgent(dirname(databasePath), id, {
            agentStoreDirectory: creatorStore,
          });
        signal.throwIfAborted();
        while (pendingReload() !== undefined) await pendingReload();
        ensureRunning();
        await releasedClosed(databasePath);
        ensureRunning();
        let pending = owners.get(key);
        if (pending === undefined) {
          pending = owners.get(`store:${databasePath}`);
          if (pending === undefined) {
            let options: Parameters<OpenLocalServiceRuntime>[0] = {
              configRoot,
              invocationRoot,
              createRequestId: requestId,
              name,
              createdBy,
              createdBySessionId,
              mode: creatorProfile.mode,
              folder: childFolder.folder,
              agentControl: directory(invocationRoot),
              mail: mailRouting(invocationRoot),
              meshAdmission,
              onExecRuleMatch,
              onExecApprovalDecision,
              onSandboxFailure,
            };
            if (onModelStreamRecord !== undefined)
              options = { ...options, onModelStreamRecord };
            if (serviceNative !== undefined)
              options = { ...options, native: serviceNative() };
            if (model !== undefined)
              options = {
                ...options,
                providerId: model.providerId,
                modelId: model.modelId,
                reasoning: model.reasoning,
              };
            pending = trackOpening(
              openAgent(invocationRoot, options),
              invocationRoot,
              key,
            );
          }
        }
        const owner = await pending;
        signal.throwIfAborted();
        ensureRunning();
        if (owner.runtime.databasePath !== databasePath)
          throw new Error(
            "Local Agent create identity does not match its store",
          );
        if (
          readPrivateLocalAgentProfile(databasePath).folder !==
          childFolder.folder
        )
          throw new AgentCreateRefused(
            "request_conflict",
            "the create request already belongs to an Agent with another folder",
          );
        owners.set(key, pending);
        const release = hold(databasePath);
        try {
          await owner.runtime.assertModelReady("main", signal);
        } finally {
          release();
        }
        const agentId = createStore.agentId;
        const created: AgentControlAgent = {
          agentId,
          name: owner.runtime.name,
          createdBy,
          workingDirectory: childFolder.absolute,
        };
        return Object.freeze(
          model === undefined ? created : { ...created, model },
        );
      },
      setModel: async ({ agentId, model }, signal) => {
        const { owner, release } = await admittedOwner(agentId, signal);
        try {
          await owner.setModel(model, signal);
        } finally {
          release();
        }
      },
      checkModel: async ({ agentId, sessionId }, signal) => {
        const { owner, release } = await admittedOwner(agentId, signal);
        try {
          if (sessionId !== undefined)
            await owner.assertModelReady(sessionId, signal);
        } finally {
          release();
        }
      },
      open: async (agentId, signal) => {
        const held = await admittedOwner(agentId, signal);
        const owner = held.owner;
        // The service retains runtime ownership; an operation holds a use of it.
        const release = () => {
          held.release();
          return Promise.resolve();
        };
        return {
          agent: {
            // Work starts only through an admission that finds the Agent in use.
            session: (sessionId) => gatedSession(owner, sessionId),
            capabilities: owner.capabilities,
            listSessions: owner.listSessions,
            createSession: (requestId) =>
              admitted(owner, () => owner.createSession(requestId)),
            deleteSession: owner.deleteSession,
            extensions: owner.extensions,
            close: release,
          },
          release,
        };
      },
    };
  }

  function close(): Promise<void> {
    stopping = true;
    clearInterval(sweepTimer);
    if (wakeTimer !== undefined) clearTimeout(wakeTimer);
    closing ??= (async () => {
      const meshResults = await Promise.allSettled([mesh.close()]);
      // End our observers before deciding which Agents have work to resume.
      // Their client disconnect may not have reached the server yet.
      await Promise.all([...eventResponses].map((stop) => stop()));
      // Restoration may still be reading references or opening one Agent.
      // It stops scheduling at shutdown; join it before saving or closing.
      await restoring;
      // Reload owns staged activation scopes until it publishes or discards.
      // Its caller receives validation failures; shutdown waits for cleanup.
      await Promise.allSettled(reloading === undefined ? [] : [reloading]);
      await Promise.allSettled(pendingOpenings);
      await Promise.allSettled([
        ...(sweeping === undefined ? [] : [sweeping]),
        ...releasing.values(),
      ]);
      // Close up to four independent stores concurrently within the listener's
      // single overall budget. One hung close must not block every other Agent.
      const settled = await Promise.allSettled(
        [...opening.keys()].map(async (pending) => ({
          pending,
          owner: await pending,
        })),
      );
      const failures: unknown[] = [];
      for (const result of meshResults)
        if (result.status === "rejected") failures.push(result.reason);
      // The next service reopens only Agents with work to resume. Decide and
      // save that list before closing anything: if the listener's overall
      // drain budget ends a slow close, the saved list is already right.
      await Effect.runPromise(
        Effect.forEach(
          settled,
          (result) =>
            Effect.promise(async () => {
              if (result.status !== "fulfilled") return;
              const { owner } = result.value;
              // A request still draining may yet commit work, so an Agent in
              // use or admitting work keeps its entry, before or after the read.
              const databasePath = owner.runtime.databasePath;
              const unused = () =>
                !uses.has(databasePath) && !gates.has(databasePath);
              try {
                if (unused()) {
                  const state = await owner.runtime.idle();
                  if (state.idle && unused())
                    rememberIdleWake(databasePath, state.wakeAt);
                }
              } catch (cause) {
                logEvent("service-owner.read-idle", cause);
              }
            }),
          { concurrency: 4, discard: true },
        ),
      );
      await saveRecovery();
      await Effect.runPromise(
        Effect.forEach(
          settled,
          (result) =>
            Effect.promise(async () => {
              if (result.status !== "fulfilled") return;
              const { pending, owner } = result.value;
              try {
                await owner.runtime.close();
                opening.delete(pending);
              } catch (cause) {
                logEvent("service-owner.close-runtime", cause);
                failures.push(cause);
              }
            }),
          { concurrency: 4, discard: true },
        ),
      );
      owners.clear();
      pendingOpenings.clear();
      if (failures.length > 0)
        throw new AggregateError(
          failures,
          "Local service owners failed to close",
        );
    })();
    return closing;
  }
  function restore(): Promise<void> {
    restoring ??= restoreSaved();
    return restoring;
  }

  function loadRecovery() {
    loadingRecovery ??= readRecovery();
    return loadingRecovery;
  }

  function disableRecovery(
    reason: LocalRecoveryPersistenceDisabled["reason"],
    cause: unknown,
  ): RecoveryLoad {
    const error = new LocalRecoveryPersistenceDisabled(reason, cause);
    onRecoveryDisabled(reason === "read" ? "read-failed" : "decode-failed");
    logEvent(`service-owner.recovery-disabled.${error.reason}`, error);
    return { kind: "disabled", error };
  }

  async function readRecovery(): Promise<RecoveryLoad> {
    if (recoveryPath === undefined) return { kind: "loaded", references: [] };
    let content: string;
    try {
      content = await readRecoveryManifest(recoveryPath);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        return { kind: "loaded", references: [] };
      // Unknown contents are not an empty manifest. Keep the file untouched
      // for this service lifetime while still admitting on-demand Agents.
      return disableRecovery("read", cause);
    }
    const decoded = decodeRecoveryFile(content);
    if (decoded._tag === "Failure") {
      return disableRecovery("decode", decoded.failure);
    }
    const saved: z.infer<typeof recoveryOwnerSchema>[] = [];
    for (const entry of decoded.success) {
      const selection = recoveryOwnerSchema.safeParse(entry);
      if (!selection.success) {
        logEvent("service-owner.decode-recovery-entry", selection.error);
        continue;
      }
      saved.push(selection.data);
      // A concurrent client may already have installed the current reference.
      if (!recovery.has(selection.data.databasePath))
        recovery.set(selection.data.databasePath, selection.data);
    }
    return { kind: "loaded", references: saved };
  }

  async function restoreSaved() {
    const loaded = await loadRecovery();
    if (loaded.kind === "disabled") return;
    // Preload valid references before opening, then isolate and prune each
    // failed owner so an unavailable project cannot prevent service startup.
    for (const selection of loaded.references) {
      if (stopping) break;
      if (selection.wakeAt !== undefined && selection.wakeAt > Date.now()) {
        // A client may already have opened this store while the manifest was
        // loading. Its runtime now owns the wake; do not arm a second one.
        await Promise.allSettled(pendingOpenings);
        if (!owners.has(`store:${selection.databasePath}`))
          wakes.set(selection.databasePath, selection);
        continue;
      }
      try {
        await ownerFor(selection);
      } catch (cause) {
        // A completed open remains owned and is drained by close(). Keep its
        // recovery reference, and all not-yet-opened references, for next time.
        if (closing !== undefined) break;
        logEvent("service-owner.restore-entry", cause);
        // A good owner may already have replaced another stale reference to
        // this store. Prune only the failing reference, never that live owner.
        // A broken folder file is repairable: its Agent's queued work is not.
        retryWhenRepaired(selection, cause);
        if (
          !(cause instanceof FolderTeamUnreadable) &&
          recovery.get(selection.databasePath) === selection
        )
          recovery.delete(selection.databasePath);
      }
    }
    scheduleWakes();
    await saveRecovery();
  }
  /** Private person-only schedule discovery, never the Agent or mesh directory. */
  async function schedules(
    request: z.input<typeof localScheduleListInputSchema>,
    signal: AbortSignal,
  ) {
    ensureRunning();
    signal.throwIfAborted();
    const input = localScheduleListInputSchema.parse(request);
    const root = await realpath(input.invocationRoot);
    const control = directory(root);
    const agents = [...(await control.targets(signal, "all")).keys()];
    return readLocalSchedulePage(
      agents,
      (agentId, requestSignal) => control.owner(agentId, requestSignal, true),
      input,
      signal,
      configRoot,
    );
  }

  async function controlSchedule(
    request: z.input<typeof localScheduleControlInputSchema>,
    action: "pause" | "delete",
    signal: AbortSignal,
  ) {
    ensureRunning();
    signal.throwIfAborted();
    const input = localScheduleControlInputSchema.parse(request);
    const root = await realpath(input.invocationRoot);
    const { owner, release } = await directory(root).owner(
      input.target.agentId,
      signal,
      true,
    );
    try {
      return await controlAgentScheduleWithContent(owner, input.target, action);
    } finally {
      release();
    }
  }

  /** A person archives or restores any Agent of one project folder. */
  async function archive(
    request: Readonly<{
      invocationRoot: string;
      agentId: string;
      archived: boolean;
    }>,
    signal: AbortSignal,
  ) {
    const control = directory(await realpath(request.invocationRoot));
    const target: LocalArchiveRequest = {
      agentId: request.agentId,
      by: { kind: "human" },
    };
    await (request.archived
      ? control.archive(target, signal)
      : control.unarchive(target, signal));
  }
  /**
   * This is Agent lifetime ancestry, not turn ancestry: a stopped parent still
   * owns its helpers. Snapshot once, visit descendants before their creator,
   * and never delete or archive their conversations.
   */
  async function stopAll(
    request: Readonly<{ invocationRoot: string; agentId: string }>,
  ): Promise<StopAllResult> {
    ensureRunning();
    const invocationRoot = await realpath(request.invocationRoot);
    const paths = await listPrivateLocalAgentStores(
      invocationRoot,
      "all",
      configRoot,
    );
    if (paths.length > 4_096)
      throw new Error(
        "Too many Agent stores to stop safely in one request; no cascade was started",
      );
    const result: StopAllResult = {
      rootAgentId: request.agentId,
      agents: [],
      schedules: [],
      discoveryFailures: [],
      // The Local owner may stop every Agent in its project.
      notPermitted: 0,
    };
    const agents = new Map<
      string,
      { databasePath: string; name: string; createdBy: string | null }
    >();
    for (const databasePath of paths) {
      const agentId = basename(dirname(databasePath));
      try {
        if (!belongsToProject(invocationRoot, databasePath))
          throw new Error(
            "Agent is outside this Local project; it was not stopped",
          );
        const profile = readPrivateLocalAgentProfile(databasePath);
        agents.set(agentId, {
          databasePath,
          name: profile.name ?? agentId,
          createdBy: profile.createdBy,
        });
      } catch (cause) {
        result.discoveryFailures.push({
          agentId,
          reason: cause instanceof Error ? cause.message : String(cause),
        });
      }
    }
    if (!agents.has(request.agentId))
      throw new Error(
        "The selected Agent could not be read; no cascade was started",
      );
    // Iterative postorder is bounded by the discovered stores, including cycles.
    const seen = new Set<string>();
    const stack = [{ agentId: request.agentId, visited: false }];
    const ordered: string[] = [];
    while (stack.length > 0) {
      const entry = stack.pop();
      if (entry === undefined) break;
      if (entry.visited) {
        ordered.push(entry.agentId);
        continue;
      }
      if (seen.has(entry.agentId)) continue;
      seen.add(entry.agentId);
      stack.push({ ...entry, visited: true });
      const children = [...agents].filter(
        ([, agent]) => agent.createdBy === entry.agentId,
      );
      for (const [agentId] of children.reverse())
        stack.push({ agentId, visited: false });
    }
    // Pause the whole subtree's schedules before any Session is stopped, so a
    // schedule firing mid-cascade cannot start work after its Agent stopped.
    // The Agents are paused together under one 5-second budget, so a tree of
    // hung Agents costs the budget once. Cancellation wins: pausing is durable
    // and survives a restart.
    result.schedules.push(
      ...(await pauseSchedulesTogether({
        agentIds: ordered.filter((agentId) => agents.has(agentId)),
        pause: async (agentId, signal) => {
          const agent = agents.get(agentId);
          if (agent === undefined) return [];
          const { runtime: owner, release } = await acquire({
            invocationRoot,
            databasePath: agent.databasePath,
          });
          try {
            return await pauseAgentSchedules(agentId, owner, signal);
          } finally {
            release();
          }
        },
        budgetMs: 5_000,
      })),
    );
    for (const agentId of ordered) {
      const agent = agents.get(agentId);
      if (agent === undefined) continue;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new AbortController();
      try {
        const stopped = await Promise.race([
          (async () => {
            const { runtime: owner, release } = await acquire({
              invocationRoot,
              databasePath: agent.databasePath,
            });
            try {
              deadline.signal.throwIfAborted();
              let after: string | undefined;
              let stopped = false;
              do {
                const page = await owner.listSessions(after);
                deadline.signal.throwIfAborted();
                for (const row of page.sessions) {
                  const session = owner.getSession(row.sessionId);
                  const snapshot = await session.read({ limit: 1 });
                  deadline.signal.throwIfAborted();
                  if (
                    snapshot.activity.queue.state !== "running" &&
                    snapshot.pending.total === 0
                  )
                    continue;
                  if (
                    !snapshot.activity.cancellationRequested ||
                    snapshot.pending.total > 0
                  )
                    await session.abort();
                  // An accepted cancellation is not a completed stop. In particular,
                  // first Esc may already have requested cancellation of this turn.
                  // Keep the existing per-Agent deadline while awaiting durable idle.
                  let settled = await session.read({ limit: 1 });
                  while (
                    settled.activity.queue.state === "running" ||
                    settled.pending.total > 0
                  ) {
                    await delay(20, undefined, { signal: deadline.signal });
                    settled = await session.read({ limit: 1 });
                  }
                  deadline.signal.throwIfAborted();
                  stopped = true;
                }
                after = page.next;
              } while (after !== undefined);
              return stopped;
            } finally {
              release();
            }
          })(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              const error = new Error("it didn't answer within 5 seconds");
              deadline.abort(error);
              reject(error);
            }, 5_000);
          }),
        ]);
        result.agents.push({
          agentId,
          name: agent.name,
          outcome: stopped ? "stopped" : "idle",
        });
      } catch (cause) {
        result.agents.push({
          agentId,
          name: agent.name,
          outcome: "failed",
          reason: cause instanceof Error ? cause.message : String(cause),
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return result;
  }
  async function prepareUpdate(
    reserve: boolean,
  ): Promise<{ kind: "idle" | "busy" }> {
    if (pendingOpenings.size > 0 || reloading !== undefined || gates.size > 0)
      return { kind: "busy" };
    const beforeAdmissions = admissionVersion;
    const entries = [...opening.keys()];
    const runtimes = await Promise.all(entries);
    for (const { runtime } of runtimes)
      if (!(await runtime.idle()).idle) return { kind: "busy" };
    // Admissions and opens may have started while the async reads were pending.
    if (
      pendingOpenings.size > 0 ||
      gates.size > 0 ||
      admissionVersion !== beforeAdmissions ||
      entries.length !== opening.size ||
      entries.some((entry) => !opening.has(entry))
    )
      return { kind: "busy" };
    if (reserve) {
      stopping = true;
      if (wakeTimer !== undefined) clearTimeout(wakeTimer);
      // This is the stop commit point, after the cancellable wait. Keep
      // admissions sealed until shutdown: a delayed or successor updater must
      // never stop a new turn admitted by an elapsed reservation.
    }
    return { kind: "idle" };
  }
  return {
    prepareUpdate,
    refreshMesh: mesh.refresh,
    linkState,
    signedIn: mesh.signedIn,
    createSession,
    select,
    serve,
    effectiveModel,
    sandboxStatus,
    sweepIdle,
    schedules,
    pauseSchedule: (
      request: z.input<typeof localScheduleControlInputSchema>,
      signal: AbortSignal,
    ) => controlSchedule(request, "pause", signal),
    deleteSchedule: (
      request: z.input<typeof localScheduleControlInputSchema>,
      signal: AbortSignal,
    ) => controlSchedule(request, "delete", signal),
    archive,
    stopAll,
    restore,
    close,
    reload,
    applyTeam,
    openTeams,
    unfinishedOwners: () => [
      ...(reloading === undefined ? [] : ["configuration reload"]),
      ...opening.values(),
    ],
  };
}
