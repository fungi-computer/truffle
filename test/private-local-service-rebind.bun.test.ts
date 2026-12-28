import { signalProcess } from "../../../tooling/proof-runner/process-group.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { serve, sleep } from "bun";

import {
  createPrivateLocalServiceManager,
  LocalServiceRestartFailed,
} from "../src/private-local-service.js";
import {
  readServiceRegistration,
  serviceOwnerIsLive,
} from "../src/private-local-service-discovery.js";

// A real Local service in a throwaway directory, stopped and started again:
// the second one has a new id and port, as it does after `fungi stop`.
async function withProject(
  run: (
    project: string,
    manager: ReturnType<typeof createPrivateLocalServiceManager>,
    directory: string,
    options: { directory: string; executable?: string },
  ) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fungi-rebind-")));
  const project = join(root, "project");
  await mkdir(project);
  const options = { directory: join(root, "service") };
  const manager = createPrivateLocalServiceManager(options);
  try {
    await run(project, manager, join(root, "service"), options);
  } finally {
    try {
      await manager.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

describe("a Local service connection across a service restart", () => {
  it("names a stalled status probe busy while the SQLite lease still owns a living process", async () => {
    await withProject(async (project, manager, directory) => {
      const connection = await manager.connect({ invocationRoot: project });
      const registration = await readServiceRegistration(directory);
      if (registration?.kind !== "current")
        throw new Error("Fixture service registration missing");
      const proxy = serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(null, { status: 503 }),
      });
      try {
        await writeFile(
          join(directory, "service.json"),
          JSON.stringify({ ...registration.record, baseUrl: proxy.url.origin }),
        );
        expect(await connection.rebind()).toEqual({
          kind: "unavailable",
          alive: true,
        });
      } finally {
        await writeFile(
          join(directory, "service.json"),
          JSON.stringify(registration.record),
        );
        await proxy.stop(true);
        await connection.close();
      }
    });
  });

  it("times out a hung selection after a healthy probe and permits the next attempt", async () => {
    await withProject(async (project, manager, directory) => {
      const connection = await manager.connect({ invocationRoot: project });
      const original = connection.service;
      const registration = await readServiceRegistration(directory);
      if (registration?.kind !== "current")
        throw new Error(
          "Fixture service did not publish a current registration",
        );
      let hangSelection = true;
      let selections = 0;
      const lifetime = new AbortController();
      const hung = Promise.withResolvers<Response>();
      const proxy = serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request): Response | Promise<Response> {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/status"))
            return Response.json({ ...original, baseUrl: proxy.url.origin });
          if (path.endsWith("/select")) {
            selections += 1;
            if (hangSelection) return hung.promise;
          }
          return fetch(new URL(path, original.baseUrl), request);
        },
      });
      try {
        await writeFile(
          join(directory, "service.json"),
          JSON.stringify({
            ...registration.record,
            baseUrl: proxy.url.origin,
          }),
        );
        const began = Date.now();
        await assert.rejects(
          connection.rebind({ signal: lifetime.signal }),
          /timeout|aborted/iu,
        );
        expect(Date.now() - began).toBeLessThan(10_000);
        expect(lifetime.signal.aborted).toBe(false);
        expect(selections).toBe(1);
        hangSelection = false;
        expect(
          (await connection.rebind({ signal: lifetime.signal })).kind,
        ).toBe("rebound");
        expect(selections).toBe(2);
        await connection.session.read();
      } finally {
        hung.resolve(new Response(null, { status: 503 }));
        await writeFile(
          join(directory, "service.json"),
          JSON.stringify(registration.record),
        );
        await connection.close();
        await proxy.stop(true);
      }
    });
  });

  it("keeps the same Session handle working on the restarted service", async () => {
    await withProject(async (project, manager) => {
      const connection = await manager.connect({ invocationRoot: project });
      const firstService = connection.service;
      const before = await connection.session.read();
      await manager.stop();
      await assert.rejects(connection.session.read());
      const second = await manager.start();
      expect(second.serviceId).not.toBe(firstService.serviceId);

      const outcome = await connection.rebind();

      expect(outcome).toEqual({ kind: "rebound", service: second });
      expect(connection.service).toEqual(second);
      expect(connection.service.baseUrl).not.toBe(firstService.baseUrl);
      expect(await connection.session.read()).toEqual(before);
      const watch = await connection.session.watch();
      try {
        expect(watch.snapshot.messages).toEqual(before.messages);
      } finally {
        await watch.close();
      }
      await connection.close();
    });
  });

  it("keeps an intentional stop until the connection requests a restart", async () => {
    await withProject(async (project, manager) => {
      const connection = await manager.connect({ invocationRoot: project });
      await manager.stop();

      expect(await connection.rebind()).toEqual({
        kind: "unavailable",
        alive: false,
      });
      expect(await manager.status()).toBeUndefined();
      const session = connection.session;
      await assert.rejects(
        connection.rebind({
          restart: true,
          signal: AbortSignal.abort(
            new DOMException("Cancelled", "AbortError"),
          ),
        }),
        { name: "AbortError" },
      );
      expect(await manager.status()).toBeUndefined();
      expect((await connection.rebind({ restart: true })).kind).toBe("rebound");
      expect(connection.session).toBe(session);
      await session.read();
      await connection.close();
    });
  });
  it("recovers two connections after a real SIGKILL with one replacement owner", async () => {
    await withProject(async (project, manager, directory) => {
      const first = await manager.connect({ invocationRoot: project });
      const second = await manager.connect({
        invocationRoot: project,
        databasePath: first.databasePath,
        sessionId: first.sessionId,
      });
      try {
        const before = await first.session.read();
        const killed = first.service;
        signalProcess(killed.pid, "SIGKILL");
        for (
          let attempt = 0;
          attempt < 200 && (await serviceOwnerIsLive(directory));
          attempt++
        )
          await sleep(25);
        expect(await serviceOwnerIsLive(directory)).toBe(false);
        const outcomes = await Promise.all([
          first.rebind({ restart: true }),
          second.rebind({ restart: true }),
        ]);
        expect(outcomes.map((outcome) => outcome.kind)).toEqual([
          "rebound",
          "rebound",
        ]);
        expect(first.service.serviceId).not.toBe(killed.serviceId);
        expect(second.service.serviceId).toBe(first.service.serviceId);
        expect(await first.session.read()).toMatchObject({
          messages: before.messages,
          terminals: before.terminals,
        });
        expect(await second.session.read()).toMatchObject({
          messages: before.messages,
          terminals: before.terminals,
        });
      } finally {
        await first.close();
        await second.close();
      }
    });
  });
  // A loaded machine starts a service slower than a selection may take.
  it("restarts a service that is slow to start, whose startup has its own bound", async () => {
    await withProject(async (project, manager, _directory, options) => {
      const connection = await manager.connect({ invocationRoot: project });
      try {
        await manager.stop();
        options.executable = join(project, "slow-bun");
        await writeFile(
          options.executable,
          `#!/bin/sh\nsleep 6\nexec "${process.execPath}" --config=/dev/null --no-env-file "$@"\n`,
          { mode: 0o700 },
        );
        expect((await connection.rebind({ restart: true })).kind).toBe(
          "rebound",
        );
      } finally {
        await connection.close();
      }
    });
  });

  it("preserves the real spawn failure as the typed restart error cause", async () => {
    await withProject(async (project, manager, _directory, options) => {
      const connection = await manager.connect({ invocationRoot: project });
      try {
        await manager.stop();
        options.executable = join(project, "missing-service-executable");
        await assert.rejects(
          connection.rebind({ restart: true }),
          (cause: unknown) => {
            expect(cause).toBeInstanceOf(LocalServiceRestartFailed);
            if (!(cause instanceof LocalServiceRestartFailed)) return false;
            expect(cause.code).toBe("local_service_restart_failed");
            expect(cause.cause).toBeInstanceOf(Error);
            expect(cause.cause).toMatchObject({ code: "ENOENT" });
            expect(cause.message).toContain("service executable is missing");
            return true;
          },
        );
        expect(await manager.status()).toBeUndefined();
      } finally {
        await connection.close();
      }
    });
  });
  it("read-only history discovery never restarts a stopped service", async () => {
    await withProject(async (project, manager) => {
      const connection = await manager.connect({ invocationRoot: project });
      try {
        await manager.stop();
        await assert.rejects(
          manager.discover(project, { startIfMissing: false }),
          {
            name: "LocalServiceUnavailable",
            code: "local_service_unavailable",
          },
        );
        await assert.rejects(
          manager.inspect(
            { invocationRoot: project, sessionId: connection.sessionId },
            { replaceRunning: false },
          ),
          {
            name: "LocalServiceUnavailable",
            code: "local_service_unavailable",
          },
        );
        expect(await manager.status()).toBeUndefined();
      } finally {
        await connection.close();
      }
    });
  });
});
