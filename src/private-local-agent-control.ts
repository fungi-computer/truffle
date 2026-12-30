import {
  OperationRefused,
  type CapabilitySource,
} from "@fungi.computer/mycelium";
import {
  AgentCreateRefused,
  type AgentControlAgent,
  type AgentControlDirectory,
} from "@fungi.computer/shiitake/agent-control";
import { createConversationAgents } from "@fungi.computer/shiitake-extensions/roster/conversation-agents";

/** One Agent creating an Agent, as the project's Agent directory receives it. */
export type LocalCreateRequest = Parameters<
  NonNullable<AgentControlDirectory["create"]>
>[0] &
  Readonly<{
    /** The Agent creating, resolved by the creator's own host, never by the caller. */
    createdBy: string;
    /** The creating Session, captured by the Local Agent-control host. */
    createdBySessionId: string;
  }>;

/**
 * One ordinary Agent as the project's directory lists it. `unreadable` is
 * set when this Agent's own store cannot be read (for
 * example one written before the current schema); only that row is affected.
 */
export type LocalAgentControlAgent = AgentControlAgent &
  Readonly<{ unreadable?: string }>;

/**
 * Who archives or restores an Agent: an Agent, named by its own host and never
 * by the caller, or a person at the CLI or TUI. A person may archive any
 * Agent; an Agent only one it created.
 */
export type LocalArchiver =
  Readonly<{ kind: "agent"; agentId: string }> | Readonly<{ kind: "human" }>;

/** One archive or restore request, as the project's Agent directory receives it. */
export type LocalArchiveRequest = Readonly<{
  agentId: string;
  by: LocalArchiver;
}>;

/**
 * One Team this Agent is linked to: the Agent's identity there, and the other
 * Agents it may send work. Only an Agent a person linked has one.
 */
export type LocalLinkedTeam = Readonly<{
  self: Readonly<{ agentId: string; name: string }>;
  agents: readonly Readonly<{ agentId: string; name: string }>[];
}>;

/** What a linked Agent reaches beyond its folder, read for each use. */
export type LocalLinkedTeams = Readonly<{
  /** Every Team of this Agent, as the Team lists it now. */
  all: (
    localAgentId: string,
    signal: AbortSignal,
  ) => Promise<readonly LocalLinkedTeam[]>;
  /** The Team in which this Agent may address `agentId`; none for a folder Agent. */
  reaching: (
    localAgentId: string,
    agentId: string,
    signal: AbortSignal,
  ) => Promise<LocalLinkedTeam | undefined>;
}>;

/** Reading and control stay in the folder; only work and its answer travel. */
export function refuseBeyondFolder(): never {
  throw new OperationRefused(
    "That Agent is in your Team, not in this folder. Send it work with agents.send; its answer arrives here by itself.",
  );
}

/**
 * The project's Agent directory a Local host receives. Its create names the
 * creating Agent, so the directory owner can hold the created Agent to what
 * the creator holds; its archive names who archives.
 */
export type LocalAgentControlDirectory = Omit<
  AgentControlDirectory,
  "create" | "list" | "archive" | "unarchive" | "answer" | "escalate" | "goal"
> &
  Readonly<{
    list: (
      signal: AbortSignal,
      options?: Readonly<{ archived?: boolean }>,
    ) => Promise<readonly LocalAgentControlAgent[]>;
    linked?: LocalLinkedTeams;
    create: (
      input: LocalCreateRequest,
      signal: AbortSignal,
    ) => Promise<AgentControlAgent>;
    answer: (
      input: Parameters<NonNullable<AgentControlDirectory["answer"]>>[0],
      senderAgentId: string,
      senderSessionId: string,
      signal: AbortSignal,
    ) => ReturnType<NonNullable<AgentControlDirectory["answer"]>>;
    escalate: (
      input: Parameters<NonNullable<AgentControlDirectory["escalate"]>>[0],
      senderAgentId: string,
      senderSessionId: string,
      signal: AbortSignal,
    ) => ReturnType<NonNullable<AgentControlDirectory["escalate"]>>;
    goal?: (
      input: Parameters<NonNullable<AgentControlDirectory["goal"]>>[0],
      senderAgentId: string,
      senderSessionId: string,
      signal: AbortSignal,
    ) => ReturnType<NonNullable<AgentControlDirectory["goal"]>>;
    archive: (input: LocalArchiveRequest, signal: AbortSignal) => Promise<void>;
    unarchive: (
      input: LocalArchiveRequest,
      signal: AbortSignal,
    ) => Promise<void>;
  }>;

type FolderControl = Pick<
  AgentControlDirectory,
  "list" | "send" | "checkModel" | "open"
>;

/**
 * Add the Team Agents a linked Agent may address to its own list and sends.
 * Nothing else reaches past the folder.
 */
function withLinkedTeams(
  agentId: string,
  linked: LocalLinkedTeams,
  folder: FolderControl,
): FolderControl {
  const { send, checkModel } = folder;
  const beyond = async (target: string, signal: AbortSignal) =>
    (await linked.reaching(agentId, target, signal)) !== undefined;
  return {
    list: async (signal, options) => {
      const own = await folder.list(signal, options);
      if (options?.archived === true) return own;
      const teams = await linked.all(agentId, signal);
      return [...own, ...teams.flatMap(({ agents }) => agents)];
    },
    open: async (target, signal) =>
      (await beyond(target, signal))
        ? refuseBeyondFolder()
        : folder.open(target, signal),
    ...(checkModel !== undefined && {
      // The recipient's own host decides which model runs the work.
      checkModel: async (target, signal) => {
        if (!(await beyond(target.agentId, signal)))
          await checkModel(target, signal);
      },
    }),
    ...(send !== undefined && {
      send: async (task, sourceSessionId, signal, invocation) => {
        const elsewhere = await beyond(task.agentId, signal);
        const receipt = await send(task, sourceSessionId, signal, invocation);
        // Its Session is on another host: that host sets the goal, and its
        // answer, not a watch from here, says when the work is done.
        return elsewhere && receipt.status === "accepted"
          ? { status: receipt.status, commandId: receipt.commandId }
          : receipt;
      },
    }),
  };
}

/**
 * Ordinary Agent controls bound to this authenticated creating Agent; each
 * conversation's accepted creates and sends are recorded in this Agent's own
 * store for its footer.
 */
export function createPrivateLocalAgentControl(
  input: Readonly<{
    agentId: string;
    directory: LocalAgentControlDirectory;
    storage: Parameters<typeof createConversationAgents>[0];
  }>,
) {
  const conversations = createConversationAgents(
    input.storage,
    () => input.agentId,
  );
  function bound(parentSessionId: string | undefined): AgentControlDirectory {
    const {
      create,
      archive,
      unarchive,
      answer,
      escalate,
      goal,
      linked,
      ...ordinary
    } = input.directory;
    const reach =
      linked === undefined
        ? ordinary
        : withLinkedTeams(input.agentId, linked, ordinary);
    const by: LocalArchiver = { kind: "agent", agentId: input.agentId };
    const result: AgentControlDirectory = {
      ...ordinary,
      ...reach,
      archive: ({ agentId }, signal) => archive({ agentId, by }, signal),
      unarchive: ({ agentId }, signal) => unarchive({ agentId, by }, signal),
      create: async (request, signal) => {
        if (parentSessionId === undefined)
          throw new AgentCreateRefused(
            "no_creator",
            "creation requires an invoking Session",
          );
        return create(
          {
            ...request,
            createdBy: input.agentId,
            createdBySessionId: parentSessionId,
          },
          signal,
        );
      },
      answer: (request, sourceSessionId, signal) =>
        parentSessionId === undefined
          ? Promise.resolve({ status: "refused", reason: "no_provenance" })
          : sourceSessionId !== parentSessionId
            ? Promise.resolve({ status: "refused", reason: "not_sender" })
            : answer(request, input.agentId, parentSessionId, signal),
      escalate: (request, sourceSessionId, signal) =>
        parentSessionId === undefined
          ? Promise.resolve({ status: "refused", reason: "no_provenance" })
          : sourceSessionId !== parentSessionId
            ? Promise.resolve({ status: "refused", reason: "not_sender" })
            : escalate(request, input.agentId, parentSessionId, signal),
    };
    if (goal !== undefined)
      Object.assign(result, {
        goal: (
          request: Parameters<typeof goal>[0],
          sourceSessionId: string,
          signal: AbortSignal,
        ) =>
          parentSessionId === undefined
            ? Promise.resolve({ status: "refused", reason: "no_provenance" })
            : sourceSessionId !== parentSessionId
              ? Promise.resolve({ status: "refused", reason: "not_sender" })
              : goal(request, input.agentId, parentSessionId, signal),
      });
    return result;
  }
  const control: CapabilitySource = conversations.control(bound);
  return {
    control,
    source: conversations.source(input.directory),
    directory: conversations.recording(bound(undefined)),
  };
}
