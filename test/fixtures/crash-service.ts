import { Worker, isMainThread } from "node:worker_threads";
import { capturePrivateLocalConfigRoot } from "../../src/private-local-config-root.js";
import { createPrivateLocalComputerProcesses } from "../../src/private-local-computer-processes.js";
import { runPrivateLocalService } from "../../src/private-local-service-listener.js";
import { runPrivateLocalServiceProcess } from "../../src/private-local-service-supervisor.js";
import { runLocalServiceWorker } from "../../src/private-local-service-worker-host.js";

/**
 * The real supervisor, worker and listener, with one route borrowed as a
 * trigger: asking for models runs the background-command steps under test, or
 * fails outside any request, as the crash on a Mac did.
 */
const directory = process.argv[2];
const project = process.argv[3];
if (directory === undefined || project === undefined)
  throw new Error("Missing fixture directories");
if (isMainThread) {
  const heartbeat = new SharedArrayBuffer(24);
  const worker = new Worker(new URL(import.meta.url), {
    argv: [directory, project],
    workerData: {
      directory,
      configRoot: capturePrivateLocalConfigRoot(),
      heartbeat,
      heartbeatIntervalMs: 25,
    },
  });
  await runPrivateLocalServiceProcess(directory, { worker, heartbeat });
} else {
  await runLocalServiceWorker((serviceDirectory, observe, ready, root) => {
    const scope = createPrivateLocalComputerProcesses(project, root).scope("s");
    const start = (command: string) =>
      scope.start(
        { kind: "shell", command },
        project,
        process.env.PATH ?? "/usr/bin:/bin",
      );
    return runPrivateLocalService(
      serviceDirectory,
      undefined,
      async () => {
        const step = process.env.FIXTURE_STEP;
        const command = process.env.FIXTURE_COMMAND;
        if (step === "crash")
          setTimeout(() => {
            throw new TypeError("private words of a person");
          }, 0);
        if (step === "finish") {
          const started = await start(command ?? "true");
          await scope.wait(started.id, 10_000, new AbortController().signal);
        }
        if (step === "stop") {
          const started = await start(command ?? "sleep 300");
          // A command of the test's own first needs to start its processes.
          if (command !== undefined)
            await scope.wait(started.id, 2_000, new AbortController().signal);
          await scope.kill(started.id);
        }
        if (step === "leave") await start(command ?? "sleep 300");
        return { models: [], failures: [] };
      },
      undefined,
      undefined,
      undefined,
      root,
      observe,
      ready,
    );
  });
}
