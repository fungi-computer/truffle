import {
  privateLocalConfigRootSchema,
  type PrivateLocalConfigRoot,
} from "./private-local-config-root.js";
import { parentPort, workerData } from "node:worker_threads";
import { z } from "zod";
import {
  runPrivateLocalService,
  stopPrivateLocalService,
} from "./private-local-service-listener.js";
import { serviceDirectory } from "./private-local-service-discovery.js";
import { createServiceStreamCapture } from "./private-local-service-log.js";
import type { LocalModelStreamObserver } from "./private-local-service-trace.js";

const workerInputSchema = z.strictObject({
  directory: z.string().min(1),
  configRoot: privateLocalConfigRootSchema,
  heartbeat: z
    .instanceof(SharedArrayBuffer)
    .refine((value) => value.byteLength === 24),
  heartbeatIntervalMs: z.number().int().positive().max(1000),
});

/** The listener remains the service owner. This adapter owns only thread IPC. */
export async function runLocalServiceWorker(
  serve: (
    directory: string,
    observe: LocalModelStreamObserver,
    ready: () => void,
    configRoot: PrivateLocalConfigRoot,
  ) => Promise<void> = (directory, observe, ready, configRoot) =>
    runPrivateLocalService(
      directory,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      configRoot,
      observe,
      ready,
    ),
): Promise<void> {
  const input = workerInputSchema.parse(workerData);
  const port = parentPort;
  if (port === null)
    throw new Error("Local service worker needs its process owner");
  // Shared slots: heartbeat sequence, capture failure, listener readiness.
  const heartbeat = new BigInt64Array(input.heartbeat);
  const capture = createServiceStreamCapture(input.directory, input.configRoot);
  if (capture.failed()) Atomics.store(heartbeat, 1, 1n);
  // The supervisor relays the process's signal. The listener is stopped through
  // its own handle: emitting the signal here would also reach Miniflare's exit
  // hook, which ends the worker with 143 while a sandboxed command runs and
  // skips the drain.
  const service = await serviceDirectory(input.directory);
  const onMessage = (message: unknown) => {
    stopPrivateLocalService(
      service,
      z.enum(["SIGTERM", "SIGINT"]).parse(message),
    );
  };
  port.on("message", onMessage);
  const beat = () => Atomics.add(heartbeat, 0, 1n);
  beat();
  const timer = setInterval(beat, input.heartbeatIntervalMs);
  timer.unref();
  try {
    await serve(
      service,
      (record) => {
        capture.record(record);
        if (capture.failed()) Atomics.store(heartbeat, 1, 1n);
      },
      () => {
        beat();
        Atomics.store(heartbeat, 2, 1n);
      },
      input.configRoot,
    );
  } finally {
    clearInterval(timer);
    capture.close();
    port.off("message", onMessage);
    port.close();
  }
}
