import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { nanoid } from "@fungi.computer/cairn";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createSessionClient } from "@fungi.computer/session-wire";
import { questionContract } from "@fungi.computer/shiitake-extensions/question";
import { capturePrivateLocalConfigRoot } from "../src/private-local-config-root.js";
import { createLocalServiceOwners } from "../src/private-local-service-owner.js";
import {
  openPrivateLocalShiitakeHost,
  openPrivateLocalShiitakeWorkerBatch,
  type PrivateLocalShiitakeServerOpener,
} from "../src/private-local-shiitake-host.js";
import { initFreshStore } from "./fixtures/fresh-store.js";

it.each(["host", "worker", "service"] as const)(
  "a typed reply through the Local %s HTTP route releases a live question within one poll",
  async (door) => {
    const root = await mkdtemp(join(tmpdir(), "local-question-input-"));
    const configRoot = capturePrivateLocalConfigRoot(join(root, "home"));
    await mkdir(configRoot.serviceDirectory, { recursive: true });
    const databasePath = join(root, "agent.sqlite");
    const database = new DatabaseSync(databasePath);
    initFreshStore(database, `local_store_${nanoid()}`, "Question Agent");
    database.close();
    const models = createModels();
    const faux = fauxProvider({
      provider: "faux-question",
      models: [{ id: "offline", name: "Offline" }],
    });
    const questions = [
      {
        id: "storage",
        header: "Storage",
        question: "Where should notes go?",
        options: [
          { label: "SQLite", description: "Use a database." },
          { label: "Files", description: "Use a plain file." },
        ],
      },
    ];
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("execute", {
          code: `async () => await question.ask(${JSON.stringify({ questions })})`,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Continuing."),
      fauxAssistantMessage("Using a plain file."),
      fauxAssistantMessage("Your reply was received."),
    ]);
    models.setProvider(faux.provider);
    const { openPrivateLocalRuntimeHost } =
      await import("../dist/private-local-runtime-host.js");
    let openedRuntime:
      Awaited<ReturnType<typeof openPrivateLocalRuntimeHost>> | undefined;
    const openHost: typeof openPrivateLocalRuntimeHost = async (options) => {
      openedRuntime = await openPrivateLocalRuntimeHost(
        {
          ...options,
          configRoot,
          providerId: "faux-question",
          modelId: "offline",
        },
        models,
      );
      return openedRuntime;
    };
    const input = { invocationRoot: root, databasePath, configRoot };
    let dispatch: (request: Request) => Response | Promise<Response> = () =>
      Promise.reject(new Error("Server has not opened"));
    const openServer: PrivateLocalShiitakeServerOpener = (fetch) => {
      dispatch = fetch;
      return { baseUrl: "http://local.test", close: () => Promise.resolve() };
    };
    let close: () => Promise<void>;
    const baseUrl =
      door === "worker"
        ? "http://local.test/workers/worker"
        : "http://local.test";
    if (door === "host") {
      const host = await openPrivateLocalShiitakeHost(
        input,
        openServer,
        openHost,
      );
      close = host.close;
    } else if (door === "worker") {
      const batch = await openPrivateLocalShiitakeWorkerBatch(
        [{ name: "worker", owner: input }],
        openServer,
        openHost,
      );
      close = batch.close;
    } else {
      const owners = createLocalServiceOwners(
        openHost,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        configRoot,
      );
      dispatch = (request) => owners.serve(input, request);
      close = owners.close;
    }
    const client = createSessionClient({
      baseUrl,
      fetch: Object.assign(
        (
          input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          const request =
            input instanceof Request
              ? new Request(input, init)
              : new Request(input.toString(), init);
          return Promise.resolve(dispatch(request));
        },
        {
          preconnect: () => {
            throw new Error("This in-process transport does not preconnect");
          },
        },
      ),
    });
    const session = client.session("main");
    try {
      await session.send("Ask about storage", {
        requestId: "ask",
        delivery: "followUp",
      });
      await expect
        .poll(
          async () =>
            (await session.read()).attention.some(
              (item) => item.kind === "question",
            ),
          { timeout: 5_000 },
        )
        .toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (door === "service") {
        if (openedRuntime === undefined)
          throw new Error("Runtime has not opened");
        const automaticSession = openedRuntime.getSession("main");
        await automaticSession.send("Automatic notice", {
          requestId: "automatic",
          delivery: "followUp",
        });
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        const slot = (await session.read()).extensions[questionContract.id];
        if (slot?.status !== "running")
          throw new Error("Question projection is missing");
        expect(
          Schema.decodeUnknownSync(questionContract.projection.schema)(
            slot.value,
          ).asks[0]?.status,
        ).toBe("live");
      }
      const reply = await session.send("Use a plain file instead.", {
        requestId: "typed-reply",
        delivery: "followUp",
      });
      await expect
        .poll(
          async () => {
            const slot = (await session.read()).extensions[questionContract.id];
            return slot?.status === "running"
              ? Schema.decodeUnknownSync(questionContract.projection.schema)(
                  slot.value,
                ).asks[0]?.status
              : undefined;
          },
          { timeout: 1_200, interval: 10 },
        )
        .toBe("parked");
      await expect
        .poll(
          async () =>
            (await session.read()).terminals.some(
              (item) =>
                item.commandId === reply.commandId &&
                item.outcome === "completed",
            ),
          { timeout: 10_000, interval: 25 },
        )
        .toBe(true);
    } finally {
      await session.abort();
      await client.close();
      await close();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);
