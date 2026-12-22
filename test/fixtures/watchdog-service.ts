import { capturePrivateLocalConfigRoot } from "../../src/private-local-config-root.js";
import { Worker, isMainThread } from "node:worker_threads";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { runPrivateLocalService } from "../../src/private-local-service-listener.js";
import { runPrivateLocalServiceProcess } from "../../src/private-local-service-supervisor.js";
import { runLocalServiceWorker } from "../../src/private-local-service-worker-host.js";
import { cutEvidenceWrite } from "./watchdog-cut-write.js";
import { createPrivateLocalModelSource } from "../../src/private-local-runtime-host.js";

const directory = process.argv[2];
if (directory === undefined) throw new Error("Missing fixture directory");
if (isMainThread) {
  // Tests of what the evidence says hold the capture deadline, so a slow disk
  // cannot decide their result. The real deadline has its own tests.
  if (process.env.FIXTURE_HOLD_CAPTURE_DEADLINE !== undefined) {
    const schedule = globalThis.setTimeout;
    Object.assign(globalThis, {
      setTimeout: (handler: () => void, ms: number) =>
        schedule(ms === 200 ? () => undefined : handler, ms),
    });
  }
  if (process.env.FIXTURE_CUT_TEXT !== undefined)
    await cutEvidenceWrite(directory, process.env.FIXTURE_CUT_TEXT);
  const heartbeat = new SharedArrayBuffer(24);
  const worker = new Worker(new URL(import.meta.url), {
    argv: [directory],
    workerData: {
      directory,
      configRoot: capturePrivateLocalConfigRoot(),
      heartbeat,
      heartbeatIntervalMs: 25,
    },
  });
  await runPrivateLocalServiceProcess(directory, {
    worker,
    heartbeat,
    stallMs: 200,
    startupMs: 10_000,
    // Set only by the runaway-memory test; the stall tests keep the default.
    rssLimitBytes: Number(
      process.env.FIXTURE_RSS_LIMIT_BYTES ?? Number.MAX_SAFE_INTEGER,
    ),
    rssSustainMs: 400,
  });
} else {
  await runLocalServiceWorker((directory, observe, ready) => {
    const models = createModels();
    const faux = fauxProvider({
      provider: "watchdog-fixture",
      models: [{ id: "probe" }],
    });
    faux.setResponses([
      async (_context, options, _state, model) => {
        await options?.onProviderStreamEvent?.(
          { type: "response.output_text.delta", delta: "raw-fixture-marker" },
          model,
        );
        return fauxAssistantMessage("fixture-stream-marker");
      },
    ]);
    models.setProvider(faux.provider);
    const source = createPrivateLocalModelSource(
      models,
      "watchdog-fixture",
      "probe",
      "watchdog-fixture",
      undefined,
      undefined,
      observe,
    );
    return runPrivateLocalService(
      directory,
      undefined,
      async () => {
        const lease = await source.acquire({
          sessionId: "fixture",
          preference: null,
          signal: new AbortController().signal,
        });
        if (lease.stream === undefined)
          throw new Error("Missing fixture provider stream");
        const stream = await lease.stream(lease.model, {
          messages: [{ role: "user", content: "fixture prompt", timestamp: 1 }],
        });
        for await (const event of stream) {
          // Local paces provider events, so the consumer sees an event only
          // after Local recorded it. Stall once the text is complete.
          if (event.type === "text_end") {
            // Deliberately endless. Nothing on this event loop can arrange exit.
            for (;;) Math.sqrt(2);
          }
        }
        throw new Error("The fixture did not produce its text");
      },
      undefined,
      undefined,
      undefined,
      undefined,
      observe,
      ready,
    );
  });
}
