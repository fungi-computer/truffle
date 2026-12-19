// A real service and workerd sandbox, with only reply transport refused during
// the first process. The restarted process has the ordinary working transport.
import { mock, spyOn } from "bun:test";
import { createModels, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { z } from "zod";
import * as mail from "../../dist/private-local-mail.js";

const [directory, parentPath, childId, phase] = z
  .tuple([z.string(), z.string(), z.string(), z.enum(["withhold", "deliver"])])
  .parse(process.argv.slice(2));
const makeMailRoom = mail.createPrivateLocalMailRoom;
/** The first retry delay the withheld reply is persisted with. */
const withheldRetryDelayMs = 15_000;
let refused = false;
let reported = false;
await mock.module("../../dist/private-local-mail.js", () => ({
  ...mail,
  createPrivateLocalMailRoom: (
    database: Parameters<typeof makeMailRoom>[0],
    options: Parameters<typeof makeMailRoom>[1],
  ) => {
    const transact = database.transactionSync.bind(database);
    spyOn(database, "transactionSync").mockImplementation((operation) => {
      const result = transact(operation);
      if (refused && !reported) {
        const row = z
          .object({ pending: z.number() })
          .parse(
            database.sql
              .exec(
                "SELECT EXISTS(SELECT 1 FROM watchdog_jobs WHERE lane='post' AND state='queued' AND attempt_count=1 AND not_before>0) AS pending",
              )
              .one(),
          );
        if (row.pending === 1) {
          reported = true;
          process.send?.("retry-persisted");
        }
      }
      return result;
    });
    const room = makeMailRoom(database, {
      ...options,
      deliver: (message) => {
        if (phase === "deliver") return options.deliver(message);
        refused = true;
        return Promise.reject(new Error("Test-owned parent is unreachable"));
      },
    });
    if (phase === "deliver") return room;
    // Only the first process schedules the refused reply's retry with a long
    // first backoff, so the persisted retry falls due well after the restart
    // even on a loaded box (the real two-second backoff left about one second
    // for the whole restart). The test stops this process once the retry is
    // persisted; the restarted process keeps Post's real policy and must arm
    // the retained timer itself.
    return {
      ...room,
      hostJobs: {
        ...room.hostJobs,
        open: (watchdog: Parameters<typeof room.hostJobs.open>[0]) => {
          const opened = room.hostJobs.open(watchdog);
          return {
            ...opened,
            retryPolicy: async (
              job: Parameters<typeof opened.retryPolicy>[0],
            ) => ({
              ...(await opened.retryPolicy(job)),
              baseMs: withheldRetryDelayMs,
            }),
          };
        },
      },
    };
  },
}));
const { runPrivateLocalService } =
  await import("../../dist/private-local-service-listener.js");
const { openPrivateLocalRuntimeHost } =
  await import("../../dist/private-local-runtime-host.js");
const { serviceDirectory } =
  await import("../../dist/private-local-service-discovery.js");
const models = createModels();
const parent = fauxProvider({
  provider: "faux-parent",
  models: [{ id: "parent-model", name: "Parent" }],
});
const child = fauxProvider({
  provider: "faux-child",
  models: [{ id: "child-model", name: "Child" }],
});
parent.setResponses(
  phase === "withhold"
    ? [
        fauxAssistantMessage(
          fauxToolCall("execute", {
            code: `async () => agents.send({ agentId: ${JSON.stringify(childId)}, sessionId: "main", requestId: "find-answer", text: "Find the answer", delivery: "followUp" })`,
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Delegated; waiting"),
      ]
    : // A turn the first process left unfinished may resume after the restart
      // and call the parent model without the reply. Only a turn whose input
      // carries the child's delivered result proves the retry was delivered.
      Array.from({ length: 4 }, () => (context: TranscriptContext) => {
        if (JSON.stringify(context.messages).includes("Child result")) {
          process.send?.("reply-received");
          return fauxAssistantMessage("Reply received");
        }
        return fauxAssistantMessage("Resumed without the reply");
      }),
);
child.setResponses([fauxAssistantMessage("Child result")]);
models.setProvider(parent.provider);
models.setProvider(child.provider);
await runPrivateLocalService(
  await serviceDirectory(directory),
  (options) => {
    const isParent = options.databasePath === parentPath;
    return openPrivateLocalRuntimeHost(
      {
        ...options,
        providerId: isParent ? "faux-parent" : "faux-child",
        modelId: isParent ? "parent-model" : "child-model",
      },
      models,
    );
  },
  undefined,
  undefined,
  3_600_000,
);
if (process.connected) process.disconnect();
