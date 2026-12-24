import {
  signalProcess,
  signalProcessGroup,
} from "../../../tooling/proof-runner/process-group.mjs";
import { expect, test } from "bun:test";
import { spawn } from "bun";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readServiceRecord } from "../src/private-local-service-discovery.js";

const fixture = new URL("./fixtures/crash-service.ts", import.meta.url)
  .pathname;

function alive(pid: number): boolean {
  try {
    signalProcess(pid, 0);
    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ESRCH")
      return false;
    throw cause;
  }
}

/** Exactly what macOS answers: its pkill and pgrep know no `-s`. */
const macTool = `#!/bin/sh
echo "pkill: illegal option -- s" >&2
exit 2
`;

async function openArea() {
  const area = await mkdtemp(join(tmpdir(), "fungi-service-crash-"));
  const home = join(area, "home");
  const directory = join(area, "service");
  const project = join(area, "project");
  const tools = join(area, "tools");
  for (const path of [home, project, tools]) await mkdir(path);
  await mkdir(directory, { mode: 0o700 });
  for (const tool of ["pkill", "pgrep"]) {
    await writeFile(join(tools, tool), macTool);
    await chmod(join(tools, tool), 0o755);
  }
  const children: ReturnType<typeof run>[] = [];
  const run = (step: string, environment: NodeJS.ProcessEnv = {}) =>
    spawn([process.execPath, fixture, directory, project], {
      env: {
        ...process.env,
        PATH: `${tools}:${process.env.PATH ?? ""}`,
        HOME: home,
        FIXTURE_STEP: step,
        ...environment,
      },
      stdout: "ignore",
      stderr: "ignore",
    });
  const start = async (step: string, environment?: NodeJS.ProcessEnv) => {
    const child = run(step, environment);
    children.push(child);
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const record = await readServiceRecord(directory);
      if (record?.pid === child.pid) {
        const url = `${record.baseUrl}/service/${record.serviceId}`;
        return {
          child,
          trigger: () => fetch(`${url}/models`).then((reply) => reply.status),
          answers: async () => {
            const reply = await fetch(`${url}/status`);
            await reply.body?.cancel();
            return reply.status;
          },
        };
      }
      if (child.exitCode !== null)
        throw new Error(
          `The service did not start (${String(child.exitCode)})`,
        );
      await Bun.sleep(25);
    }
    throw new Error("The service did not become ready");
  };
  return {
    home,
    directory,
    run,
    start,
    groups: join(home, ".fungi", "process-groups"),
    close: async () => {
      for (const child of children)
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      await rm(area, { recursive: true, force: true });
    },
  };
}

test.each(["finish", "stop"])(
  "the service stays up when a background command's cleanup tool refuses (%s)",
  async (step) => {
    const area = await openArea();
    try {
      // A command that ends before the service has read its start time gets no
      // record, so this one ends only once it sees its own.
      const service = await area.start(
        step,
        step === "finish"
          ? {
              FIXTURE_COMMAND: `until ls '${area.groups}'/*.json; do sleep 0.02; done`,
            }
          : {},
      );
      expect(await service.trigger()).toBe(200);
      // The cleanup of a finished command is not awaited by anyone; the
      // record it drops last shows that it is over.
      for (
        let attempt = 0;
        attempt < 100 && (await readdir(area.groups)).length > 0;
        attempt += 1
      )
        await Bun.sleep(20);
      await Bun.sleep(250);
      expect(service.child.exitCode).toBeNull();
      expect(await service.answers()).toBe(200);
      service.child.kill("SIGTERM");
      expect(await service.child.exited).toBe(0);
    } finally {
      await area.close();
    }
  },
  30_000,
);

test("a record a crash left behind, with its command gone, cannot block the next start", async () => {
  const area = await openArea();
  try {
    await mkdir(area.groups, { recursive: true });
    const gone = spawn(["true"]);
    await gone.exited;
    const record = join(area.groups, "local_process_leftover.json");
    await writeFile(
      record,
      JSON.stringify({
        groupId: gone.pid,
        leaderStart: "darwin:Thu Dec 24 04:16:30 2026",
        ownerPid: gone.pid,
        ownerStart: "darwin:Thu Dec 24 04:11:30 2026",
      }),
    );
    // One that cannot even be read must not keep the others from being handled.
    await mkdir(join(area.groups, "local_process_broken.json"));
    const service = await area.start("finish");
    expect(await service.answers()).toBe(200);
    expect(await readdir(area.groups)).toEqual([]);
  } finally {
    await area.close();
  }
}, 30_000);

test("a command that outlived a killed service is ended by the next start", async () => {
  const area = await openArea();
  let groupId = 0;
  try {
    const first = await area.start("leave");
    expect(await first.trigger()).toBe(200);
    const [name] = await readdir(area.groups);
    groupId = z
      .looseObject({ groupId: z.number().int().gt(1) })
      .parse(
        JSON.parse(await readFile(join(area.groups, name ?? ""), "utf8")),
      ).groupId;
    first.child.kill("SIGKILL");
    await first.child.exited;
    expect(alive(groupId)).toBe(true);
    const second = await area.start("finish");
    expect(await second.answers()).toBe(200);
    for (let attempt = 0; attempt < 100 && alive(groupId); attempt += 1)
      await Bun.sleep(20);
    expect(alive(groupId)).toBe(false);
    expect(await readdir(area.groups)).toEqual([]);
  } finally {
    if (groupId > 1 && alive(groupId)) signalProcessGroup(groupId, "SIGKILL");
    await area.close();
  }
}, 30_000);

const lastRecord = async (directory: string) => {
  const text = await readFile(join(directory, "service.jsonl"), "utf8");
  return z
    .object({
      event: z.literal("worker-died"),
      failure: z.looseObject({ failureTag: z.string() }),
      frames: z.array(z.string()).min(1),
    })
    .parse(JSON.parse(text.trimEnd().split("\n").at(-1) ?? ""));
};

test("a crash of the service leaves its reason in service.jsonl, without its text", async () => {
  const area = await openArea();
  try {
    const service = await area.start("crash");
    // The reply is lost when the service ends first; its exit is what counts.
    await Promise.allSettled([service.trigger()]);
    expect(await service.child.exited).not.toBe(0);
    const record = await lastRecord(area.directory);
    expect(record.failure.failureTag).toBe("TypeError");
    expect(record.frames[0]).toContain("crash-service.ts:");
    expect(
      await readFile(join(area.directory, "service.jsonl"), "utf8"),
    ).not.toContain("private words");
  } finally {
    await area.close();
  }
}, 30_000);

test("a service that cannot start says why, in its log and to the client that started it", async () => {
  const area = await openArea();
  try {
    // A directory where the owner lease belongs: startup fails before "starting".
    await mkdir(join(area.directory, "owner.sqlite"));
    const marker = join(area.home, "refusal");
    const child = area.run("finish", { FUNGI_NATIVE_STARTUP_REFUSAL: marker });
    expect(await child.exited).not.toBe(0);
    await lastRecord(area.directory);
    const refusal = z
      .strictObject({ message: z.string() })
      .parse(JSON.parse(await readFile(marker, "utf8")));
    expect(refusal.message).toStartWith(
      "The service stopped while it was starting: ",
    );
    expect(refusal.message).toContain("service.jsonl");
  } finally {
    await area.close();
  }
}, 30_000);
