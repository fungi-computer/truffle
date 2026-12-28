import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "bun:test";
import { sleep, spawn, type Subprocess } from "bun";
import { z } from "zod";
import { createPrivateLocalServiceManager } from "../src/private-local-service.js";
import {
  formatLocalUpgradeNotice,
  upgradeLocalHome,
} from "../src/local-upgrade.js";
import { acquireServiceOwnerLease } from "../src/private-local-service-lease.js";
import {
  assertNoUntrackedServiceOwner,
  privateLocalServiceVersion,
  privateLocalServiceProtocol,
  readServiceRegistration,
  serviceDirectory,
} from "../src/private-local-service-discovery.js";

const fixture = join(import.meta.dir, "fixtures", "other-protocol-service.ts");
const children: Subprocess[] = [];
let home: string | undefined;
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  if (home !== undefined) await rm(home, { recursive: true, force: true });
  home = undefined;
});

it("refuses an unprobeable live lease until the operator explicitly stops it", async () => {
  home = await mkdtemp(join(tmpdir(), "fungi-upgrade-stop-"));
  const directory = await serviceDirectory(join(home, ".fungi", "service"));
  const child = spawn([process.execPath, fixture, directory], {
    env: { ...process.env, HOME: home },
    stdout: "ignore",
    stderr: "ignore",
  });
  children.push(child);
  let registration;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    registration = await readServiceRegistration(directory);
    if (registration !== undefined) break;
    await sleep(25);
  }
  expect(registration?.kind).toBe("other-protocol");
  const recordPath = join(directory, "service.json");
  const record = z
    .looseObject({ protocol: z.number(), version: z.string() })
    .parse(JSON.parse(await readFile(recordPath, "utf8")));
  record.protocol = 3;
  record.version = "9".repeat(64);
  await writeFile(recordPath, JSON.stringify(record));
  const upgradeHome = home;
  const newsPath = join(home, "whats-new.json");
  await writeFile(newsPath, JSON.stringify({ release: "0.4.1", lines: [] }));

  await assert.rejects(
    () =>
      upgradeLocalHome({
        home: upgradeHome,
        newsPath,
        spore: "0.3.1",
        installedClientBuildId: () => Promise.resolve("a".repeat(64)),
      }),
    /Restart this window/u,
  );
  expect(child.exitCode).toBeNull();
  await assert.rejects(
    upgradeLocalHome({
      home,
      newsPath,
      spore: "0.3.1",
      installedClientBuildId: () =>
        Promise.resolve(privateLocalServiceVersion()),
    }),
    /run fungi stop/u,
  );
  expect(child.exitCode).toBeNull();
  await createPrivateLocalServiceManager({ home, directory }).stop();
  const outcome = await upgradeLocalHome({
    home,
    newsPath,
    spore: "0.3.1",
    installedClientBuildId: () => Promise.resolve(privateLocalServiceVersion()),
  });
  expect(outcome.kind).toBe("upgraded");
  if (outcome.kind !== "upgraded") throw new Error("upgrade did not complete");
  expect(outcome.report.from).toEqual({
    kind: "protocol",
    protocol: 3,
    build: "9".repeat(64),
  });
  expect(outcome.report.service).toBe("absent");
  expect(outcome.report.archive).toBeUndefined();
  await child.exited;
  expect(await readServiceRegistration(directory)).toBeUndefined();
});

it("archives nothing when a service starts just after the older-owner check", async () => {
  home = await mkdtemp(join(tmpdir(), "fungi-upgrade-starting-"));
  await serviceDirectory(join(home, ".fungi", "service"));
  const activations = join(home, ".fungi", "extensions", "activations.json");
  await mkdir(join(home, ".fungi", "extensions"), { recursive: true });
  await writeFile(activations, "{");
  const newsPath = join(home, "whats-new.json");
  await writeFile(newsPath, JSON.stringify({ release: "0.4.1", lines: [] }));
  let release: (() => void) | undefined;
  try {
    await assert.rejects(
      upgradeLocalHome({
        home,
        newsPath,
        spore: "0.3.1",
        untrackedOwnerGuard: async (checked) => {
          await assertNoUntrackedServiceOwner(checked);
          // A service takes its lease and makes its lock, not yet marked.
          release = await acquireServiceOwnerLease(checked);
          await mkdir(join(checked, "owner.lock"));
        },
      }),
      /still owns .*; no files were archived/u,
    );
    expect(await readFile(activations, "utf8")).toBe("{");
  } finally {
    release?.();
  }
});

it("does not stop the current service on every invocation of a markerless home", async () => {
  home = await mkdtemp(join(tmpdir(), "fungi-upgrade-current-"));
  const directory = await serviceDirectory(join(home, ".fungi", "service"));
  const child = spawn([process.execPath, fixture, directory], {
    env: { ...process.env, HOME: home },
    stdout: "ignore",
    stderr: "ignore",
  });
  children.push(child);
  let registration;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    registration = await readServiceRegistration(directory);
    if (registration !== undefined) break;
    await sleep(25);
  }
  expect(registration?.kind).toBe("other-protocol");
  const recordPath = join(directory, "service.json");
  const record = z
    .looseObject({
      protocol: z.number(),
      version: z.string(),
    })
    .parse(JSON.parse(await readFile(recordPath, "utf8")));
  record.protocol = privateLocalServiceProtocol;
  record.version = privateLocalServiceVersion();
  record.baseUrl = "http://127.0.0.1:12345/";
  delete record.endpoint;
  await writeFile(recordPath, JSON.stringify(record));
  expect(
    await upgradeLocalHome({
      home,
      newsPath: join(home, "absent-news.json"),
      spore: "0.3.1",
    }),
  ).toEqual({ kind: "current" });
  expect(child.exitCode).toBeNull();
  expect((await readServiceRegistration(directory))?.kind).toBe("current");
});

it("starts the replacement for a service it stopped, so open windows are not stranded", async () => {
  home = await mkdtemp(join(tmpdir(), "fungi-upgrade-start-"));
  const directory = await serviceDirectory(join(home, ".fungi", "service"));
  const record = join(directory, "service.json");
  await writeFile(
    record,
    JSON.stringify({
      protocol: privateLocalServiceProtocol - 1,
      version: "9".repeat(64),
      serviceId: "a".repeat(32),
      pid: 999_999,
      baseUrl: "http://127.0.0.1:1",
      startedAt: new Date().toISOString(),
    }),
  );
  const newsPath = join(home, "whats-new.json");
  await writeFile(newsPath, JSON.stringify({ release: "0.4.1", lines: [] }));
  const calls: string[] = [];

  const outcome = await upgradeLocalHome({
    home,
    newsPath,
    spore: "0.3.1",
    installedClientBuildId: () => Promise.resolve(privateLocalServiceVersion()),
    untrackedOwnerGuard: () => Promise.resolve(),
    stopService: async () => {
      calls.push("stop");
      await rm(record);
      return { kind: "stopped", endedCommands: 0 };
    },
    startService: () => {
      calls.push("start");
      return Promise.resolve();
    },
  });

  expect(calls).toEqual(["stop", "start"]);
  if (outcome.kind !== "upgraded") throw new Error("upgrade did not complete");
  expect(formatLocalUpgradeNotice(outcome.report)).toContain(
    "Started the new one. Restart any open Fungi window.",
  );
});
