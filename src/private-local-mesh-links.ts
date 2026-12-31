import {
  capturePrivateLocalConfigRoot,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import { setTimeout as delay } from "node:timers/promises";
import { OperationRefused } from "@fungi.computer/mycelium";
import { AgentArchiveRefused } from "@fungi.computer/shiitake/agent-control";
import { z } from "zod";
import type {
  PostEnvelope,
  PostDeliveryResult,
} from "@fungi.computer/carrier/post";
import {
  createMachineLinkPostChannel,
  MachineLinkPostUnavailable,
  machineLinkAudience,
  machineLinkDialUrl,
  machineWorkRefusalReceipt,
} from "@fungi.computer/seam/machine-link-protocol";
import {
  importSeamSigner,
  signSeamRequest,
  seamHeader,
  unsignedPayload,
} from "@fungi.computer/seam";
import { createLocalMachineEnrollmentAccount } from "./private-fungi-account.js";
import {
  localMachineEnrollmentSchema,
  type LocalMachineEnrollment,
  type MachineEnrollmentAuthority,
} from "./private-local-mesh-record.js";
import { createLocalFailureLogger } from "./log-event.js";
import { deliveryCanHeal } from "./private-local-delivery-failure.js";
import { createMachineSignIn } from "./private-local-mesh-sign-in.js";

export type EnrolledLocalMachine = Extract<
  LocalMachineEnrollment,
  { state: "enrolled" }
> & { authority: MachineEnrollmentAuthority };
export const localMeshLinkKey = (record: EnrolledLocalMachine) =>
  JSON.stringify([
    record.authority.kind,
    record.authority.origin,
    record.scopeId,
    record.deviceId,
  ]);
const renewEveryMs = 12 * 60 * 60_000;
const renewRetryMs = 5 * 60_000;

/** A receiver outage leaves custody at its sender, not a broken connection. */
class PostNotCarried extends Error {
  override readonly name = "PostNotCarried";
}

type Channel = ReturnType<typeof createMachineLinkPostChannel>;
type ServiceLink = {
  record: EnrolledLocalMachine;
  stop: AbortController;
  done: Promise<"stopped">;
  channel: Channel | undefined;
};

/**
 * Service-owned native I/O only. The account owns pins, Carrier owns retry
 * custody, and the addressed runtime owns acceptance. No mail is queued here.
 */
export function createLocalMeshLinks(
  options: {
    credentialPath: string;
    configRoot?: PrivateLocalConfigRoot;
    receive: (
      record: EnrolledLocalMachine,
      envelope: PostEnvelope,
    ) => Promise<PostDeliveryResult>;
  },
  timing: Readonly<{
    wait: (ms: number, signal: AbortSignal) => Promise<void>;
    random: () => number;
  }> = {
    wait: (ms, signal) => delay(ms, undefined, { signal }),
    random: Math.random,
  },
) {
  const logEvent = createLocalFailureLogger(
    options.configRoot ?? capturePrivateLocalConfigRoot(),
  );
  const account = createLocalMachineEnrollmentAccount(options.credentialPath);
  const signIn = createMachineSignIn({
    credentialPath: options.credentialPath,
    configRoot: options.configRoot ?? capturePrivateLocalConfigRoot(),
  });
  let signInNotice: string | undefined;
  const signIns = new Set<Promise<unknown>>();
  /**
   * A stopped link leaves sign-in work running: cutting a token refresh off can
   * end the whole login. The service waits on `signedIn` once everything else
   * is saved.
   */
  async function unlessStopped<T>(
    work: Promise<T>,
    signal: AbortSignal,
  ): Promise<T | undefined> {
    signIns.add(work);
    const done = new AbortController();
    try {
      return await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          if (signal.aborted) resolve(undefined);
          signal.addEventListener(
            "abort",
            () => {
              resolve(undefined);
            },
            { once: true, signal: done.signal },
          );
        }),
      ]);
    } finally {
      done.abort();
      // Still in flight only when the stop won the race.
      const forget = () => signIns.delete(work);
      void work.then(forget, forget);
    }
  }
  /** Say each cause once; the link keeps retrying. */
  const sayEnded = (notice: string | undefined) => {
    if (notice !== undefined && notice !== signInNotice) console.error(notice);
    signInNotice = notice;
  };
  const links = new Map<string, ServiceLink>();
  let stopping = false;
  let refreshing: Promise<void> | undefined;
  const isStopping = () => stopping;

  async function current(record: EnrolledLocalMachine) {
    const saved = await account.read();
    const { authority, ...pin } = record;
    const stated = JSON.stringify(localMachineEnrollmentSchema.parse(pin));
    return saved.some(
      (source) =>
        source.kind === authority.kind &&
        source.origin === authority.origin &&
        source.enrollments.some(
          (candidate) =>
            JSON.stringify(localMachineEnrollmentSchema.parse(candidate)) ===
            stated,
        ),
    );
  }

  /** Metadata can refresh; only the device and the sending Agent's binding own finality. */
  async function retainsIdentity(
    record: EnrolledLocalMachine,
    senderAgentId: string | undefined,
  ): Promise<boolean> {
    const binding = record.bindings.find(
      ({ agentId }) => agentId === senderAgentId,
    );
    const localAgentId =
      binding === undefined
        ? undefined
        : record.agents[binding.selection]?.localAgentId;
    if (senderAgentId !== undefined && localAgentId === undefined) return false;
    const saved = await account.read();
    return saved.some(
      (source) =>
        source.kind === record.authority.kind &&
        source.origin === record.authority.origin &&
        source.enrollments.some(
          (candidate) =>
            candidate.state === "enrolled" &&
            candidate.scopeId === record.scopeId &&
            candidate.deviceId === record.deviceId &&
            candidate.publicKey === record.publicKey &&
            (senderAgentId === undefined ||
              candidate.bindings.some(
                (current) =>
                  current.agentId === senderAgentId &&
                  candidate.agents[current.selection]?.localAgentId ===
                    localAgentId,
              )),
        ),
    );
  }

  async function isCurrent(record: EnrolledLocalMachine): Promise<boolean> {
    const link = links.get(localMeshLinkKey(record));
    return (
      link !== undefined && !link.stop.signal.aborted && (await current(record))
    );
  }

  // A connected link signs nothing with the person's login, so without this
  // the Hub's retention sweep ends that login 30 days after its last refresh.
  async function renewNow(record: EnrolledLocalMachine): Promise<boolean> {
    if (record.authority.kind !== "oauth" || !(await current(record)))
      return true;
    try {
      sayEnded(await signIn.renew(record.authority.origin));
      return true;
    } catch (cause) {
      logEvent("mesh-link.renew", cause);
      return false;
    }
  }

  const renew = async (record: EnrolledLocalMachine, signal: AbortSignal) =>
    (await unlessStopped(renewNow(record), signal)) ?? false;

  /** A day of failed renewals still leaves weeks before the login ends. */
  async function keepSignedIn(
    record: EnrolledLocalMachine,
    signal: AbortSignal,
  ): Promise<void> {
    if (record.authority.kind !== "oauth") return;
    // A call, not a property read, so each check observes the live signal.
    const stopped = () => signal.aborted;
    let renewed = true;
    while (!stopped()) {
      try {
        await timing.wait(renewed ? renewEveryMs : renewRetryMs, signal);
      } catch (cause) {
        if (stopped()) return;
        throw cause;
      }
      if (!stopped()) renewed = await renew(record, signal);
    }
  }

  // WebSocket's error event does not expose the HTTP upgrade response. A
  // freshly signed plain GET can surface the receiver's hint. The response is
  // NOT signed: this is diagnostic only, never authority to stop.
  async function advertised(
    record: EnrolledLocalMachine,
    signal: AbortSignal,
  ): Promise<"upgrade fungi" | "login_not_current" | undefined> {
    try {
      const url = machineLinkDialUrl(
        record.authority.origin,
        record.scopeId,
        record.deviceId,
      );
      const signer = await importSeamSigner(
        `${record.deviceId}:${record.privateKey}`,
      );
      const signature = await signSeamRequest(
        signer,
        machineLinkAudience(record.scopeId, record.deviceId),
        "GET",
        url.href,
        unsignedPayload,
      );
      const response = await fetch(url, {
        headers: { [seamHeader]: signature },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      await response.body?.cancel();
      const action = response.headers.get("x-fungi-machine-link-action");
      if (response.status === 426 && action === "upgrade fungi") return action;
      if (response.status === 403 && action === "login_not_current")
        return action;
      return undefined;
    } catch (cause) {
      logEvent("mesh-link.probe", cause);
      return undefined;
    }
  }

  /** The Hub holds an earlier sign-in for this device: move it to this one. */
  async function signInAgain(record: EnrolledLocalMachine): Promise<void> {
    const { authority, ...pin } = record;
    if (authority.kind !== "oauth") return;
    try {
      sayEnded(await signIn.rebind(authority.origin, pin));
    } catch (cause) {
      logEvent("mesh-link.rebind", cause);
    }
  }

  /** Equal jitter avoids synchronized immediate retries even at the 15 s cap. */
  const retryMs = (failures: number, random: number) => {
    const ceiling = Math.min(15_000, 500 * 2 ** Math.min(failures, 5));
    return Math.floor((ceiling * (1 + random)) / 2);
  };

  async function connection(
    record: EnrolledLocalMachine,
    signal: AbortSignal,
    publish: (channel: Channel | undefined) => void,
  ): Promise<void> {
    const url = machineLinkDialUrl(
      record.authority.origin,
      record.scopeId,
      record.deviceId,
    );
    const signer = await importSeamSigner(
      `${record.deviceId}:${record.privateKey}`,
    );
    const signature = await signSeamRequest(
      signer,
      machineLinkAudience(record.scopeId, record.deviceId),
      "GET",
      url.href,
      unsignedPayload,
    );
    signal.throwIfAborted();
    if (!(await current(record)))
      throw new MachineLinkPostUnavailable({ reason: "closed" });
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url, {
      headers: {
        [seamHeader]: signature,
      },
    });
    const channel = createMachineLinkPostChannel({
      limits: {
        maxInFlight: 32,
        maxFrameBytes: 512 * 1024,
        acknowledgmentMs: 10_000,
      },
      send: (frame) => {
        socket.send(frame);
      },
      receive: async (envelope) => {
        if (!(await current(record))) return "refused";
        try {
          return await options.receive(record, envelope);
        } catch (cause) {
          // Domain refusals terminate this post, not its authenticated link.
          const removed =
            cause instanceof OperationRefused ||
            (cause instanceof AgentArchiveRefused &&
              cause.reason === "archived");
          // Mail is held in order, so a letter that can never be accepted is
          // refused. Do not turn an outage of this computer into loss.
          if (
            removed ||
            (envelope.kind === "agentMail" && !deliveryCanHeal(cause))
          ) {
            logEvent("mesh-link.refused", cause);
            return {
              status: "refused",
              receipt: machineWorkRefusalReceipt(
                removed ? "removed" : "unacceptable",
              ),
            };
          }
          throw new PostNotCarried("Machine link post not carried", { cause });
        }
      },
    });
    let ping: ReturnType<typeof setInterval> | undefined;
    let pong: ReturnType<typeof setTimeout> | undefined;
    let opening: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      socket.close(1000, "service stopping");
    };
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (cause: unknown) => {
          reject(
            cause instanceof Error
              ? cause
              : new Error("Machine link failed", { cause }),
          );
        };
        opening = setTimeout(() => {
          fail(new Error("Machine link upgrade timed out"));
        }, 10_000);
        signal.addEventListener("abort", abort, { once: true });
        socket.addEventListener("error", () => {
          fail(new Error("Machine link native socket failed"));
        });
        socket.addEventListener(
          "close",
          () => {
            resolve();
          },
          { once: true },
        );
        socket.addEventListener(
          "open",
          () => {
            clearTimeout(opening);
            publish(channel);
            ping = setInterval(() => {
              void current(record).then((allowed) => {
                if (!allowed) {
                  fail(new MachineLinkPostUnavailable({ reason: "closed" }));
                  return;
                }
                try {
                  socket.send("ping");
                } catch (cause) {
                  reject(new Error("Machine link ping failed", { cause }));
                  return;
                }
                pong = setTimeout(() => {
                  fail(new Error("Machine link pong timed out"));
                }, 10_000);
              }, fail);
            }, 30_000);
          },
          { once: true },
        );
        socket.addEventListener("message", (event) => {
          if (event.data === "pong") {
            clearTimeout(pong);
            return;
          }
          const text = z.string().safeParse(event.data);
          if (!text.success) {
            fail(new Error("Machine link requires text frames"));
            return;
          }
          // EventTarget cannot await. Only framing or authority failures end
          // the link; an unacknowledged receiver outage keeps sender custody.
          void channel.receive(text.data).then(
            () => undefined,
            (cause: unknown) => {
              if (cause instanceof PostNotCarried)
                logEvent("mesh-link.receive", cause.cause);
              else fail(cause);
            },
          );
        });
      });
    } finally {
      publish(undefined);
      signal.removeEventListener("abort", abort);
      clearTimeout(opening);
      clearInterval(ping);
      clearTimeout(pong);
      channel.close();
      socket.close(1000, "connection ended");
    }
  }

  async function refresh(): Promise<void> {
    if (refreshing !== undefined) {
      await refreshing;
      await refresh();
      return;
    }
    const task = (async () => {
      if (isStopping()) return;
      const saved = await account.read();
      const enrolled = saved.flatMap(({ kind, origin, enrollments }) =>
        enrollments.flatMap((record): EnrolledLocalMachine[] =>
          record.state === "enrolled"
            ? [{ ...record, authority: { kind, origin } }]
            : [],
        ),
      );
      for (const [key, link] of links)
        if (
          !enrolled.some(
            (record) =>
              localMeshLinkKey(record) === key &&
              JSON.stringify(record) === JSON.stringify(link.record),
          )
        ) {
          link.stop.abort();
          await link.done;
          links.delete(key);
        }
      if (isStopping()) return;
      for (const record of enrolled) {
        const key = localMeshLinkKey(record);
        if (links.has(key)) continue;
        const stop = new AbortController();
        const stopped = () => stop.signal.aborted;
        const link: ServiceLink = {
          record,
          stop,
          channel: undefined,
          done: Promise.resolve("stopped"),
        };
        const dialing = async () => {
          let failures = 0;
          let upgradeNotified = false;
          while (!stopped()) {
            try {
              // Signed out: dial nothing, and resume on the next sign-in.
              if (await current(record)) {
                await renew(record, stop.signal);
                await connection(record, stop.signal, (channel) => {
                  link.channel = channel;
                  if (channel !== undefined) {
                    failures = 0;
                    upgradeNotified = false;
                    signInNotice = undefined;
                  }
                });
              }
            } catch (cause) {
              if (stopped()) return;
              logEvent("mesh-link.connection", cause);
              const action = await advertised(record, stop.signal);
              if (stopped()) return;
              if (action === "login_not_current")
                await unlessStopped(signInAgain(record), stop.signal);
              if (action === "upgrade fungi") {
                // A forged refusal can delay a link, not permanently kill it.
                // Emit once per outage and retry at the bounded cap.
                if (!upgradeNotified) console.error("upgrade fungi");
                upgradeNotified = true;
                failures = 5;
              }
            }
            try {
              await timing.wait(
                retryMs(failures, timing.random()),
                stop.signal,
              );
              failures = Math.min(failures + 1, 5);
            } catch (cause) {
              if (stopped()) return;
              throw cause;
            }
          }
        };
        link.done = Promise.all([
          dialing(),
          keepSignedIn(record, stop.signal),
        ]).then((): "stopped" => "stopped");
        links.set(key, link);
      }
    })();
    refreshing = task;
    try {
      await task;
    } finally {
      refreshing = undefined;
    }
  }

  return {
    refresh,
    isCurrent,
    /** Agent mail supplies its frozen sender; control posts are device-owned. */
    deliver: async (
      record: EnrolledLocalMachine,
      envelope: PostEnvelope,
      senderAgentId?: string,
    ) => {
      if (!(await current(record))) {
        if (!(await retainsIdentity(record, senderAgentId)))
          throw new OperationRefused(
            "This machine link was removed or replaced",
          );
        // Refresh must re-pin metadata before this letter tries again; it must
        // not borrow a channel pinned to a different mode, member or Agent list.
        throw new MachineLinkPostUnavailable({ reason: "closed" });
      }
      const link = links.get(localMeshLinkKey(record));
      const channel = link?.channel;
      if (
        link === undefined ||
        channel === undefined ||
        link.stop.signal.aborted
      ) {
        // An unavailable send is Carrier's retry, not authority to retire a
        // service-owned link while its redial is waiting.
        throw new MachineLinkPostUnavailable({ reason: "closed" });
      }
      return await channel.deliver(envelope);
    },
    /** Resolves once no sign-in work is left in flight. */
    signedIn: async () => {
      await Promise.allSettled(signIns);
    },
    close: async () => {
      stopping = true;
      try {
        await refreshing;
      } finally {
        for (const link of links.values()) link.stop.abort();
        try {
          await Promise.all([...links.values()].map((link) => link.done));
        } finally {
          links.clear();
        }
      }
    },
  };
}
