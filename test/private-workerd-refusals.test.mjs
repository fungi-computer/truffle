import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { Knapsack } from "@fungi.computer/knapsack";
import { Mycelium, OperationRefused } from "@fungi.computer/mycelium";
import {
  createPrivateInvocationComputer,
  createPrivateWorkerdSandbox,
} from "../dist/index.js";
import { createPrivateLocalComputerProcesses } from "../dist/private-local-computer-processes.js";
import {
  closeRuntime,
  execute,
  openRuntime,
  WORKERD_TEST_TIMEOUT_MS,
} from "./fixtures/private-workerd.fixture.mjs";

const roots = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** Run one program against `modules` and `sources` in the sandbox a local Agent uses. */
async function run(modules, code, sources = []) {
  const runtime = await openRuntime({
    modules,
    sources,
    sandbox: createPrivateWorkerdSandbox(),
  });
  const lease = await runtime.acquire();
  try {
    return await execute(lease, code);
  } finally {
    await closeRuntime(runtime, lease);
  }
}

function kiln(call) {
  return Mycelium.module({
    id: "test.kiln",
    name: "kiln",
    description: "One kiln.",
    operations: {
      fire: Mycelium.operation({
        replay: "unsafe",
        description: "Fire the kiln.",
        input: z.strictObject({}),
        output: z.strictObject({
          name: z.string(),
          model: z.string().exactOptional(),
        }),
        execute: call,
      }),
    },
  });
}

describe(
  "what a local program reads back",
  { timeout: WORKERD_TEST_TIMEOUT_MS },
  () => {
    it("shows an owner's refusal and keeps any other error private", async () => {
      await expect(
        run(
          [
            kiln(() =>
              Promise.reject(new OperationRefused("The kiln is still hot.")),
            ),
          ],
          "return await kiln.fire({});",
        ),
      ).rejects.toThrow(/^The kiln is still hot\. \(ref /u);
      const hidden = await run(
        [kiln(() => Promise.reject(new Error("private marker")))],
        "return await kiln.fire({});",
      ).catch((cause) => cause.message);
      expect(hidden).toMatch(
        /^The sandbox failed for an unrecognized reason \(ref /u,
      );
    });

    it("names a background process the service no longer knows", async () => {
      const root = await mkdtemp(join(tmpdir(), "fungi-refusals-"));
      roots.push(root);
      const processes = createPrivateLocalComputerProcesses(root);
      try {
        const computer = await createPrivateInvocationComputer(
          root,
          undefined,
          processes.scope("session"),
        );
        const wait = (id) =>
          run(
            [],
            `return await computer.exec({ operation: "wait", id: "${id}" });`,
            [
              Knapsack.computer({
                id: "local-computer",
                name: "computer",
                computer,
              }),
            ],
          );
        const started = await computer.call(
          "exec",
          { operation: "start", command: "true" },
          { signal: new globalThis.AbortController().signal },
        );
        // The same id shape another run of the service gave out.
        const before = started.process.id.replace(/.$/u, (last) =>
          last === "a" ? "b" : "a",
        );
        for (const id of [before, "no-such-process"])
          await expect(wait(id)).rejects.toThrow(
            new RegExp(
              `^Computer process not found: ${id}\\. .*service restarts`,
              "u",
            ),
          );
      } finally {
        await processes.close();
      }
    });

    it("says how long a command may run, and returns one a signal ended", async () => {
      const root = await mkdtemp(join(tmpdir(), "fungi-refusals-"));
      roots.push(root);
      const processes = createPrivateLocalComputerProcesses(root);
      try {
        const source = Knapsack.computer({
          id: "local-computer",
          name: "computer",
          computer: await createPrivateInvocationComputer(
            root,
            undefined,
            processes.scope("session"),
          ),
        });
        const answer = (input) =>
          run([], `return await computer.exec(${JSON.stringify(input)});`, [
            source,
          ]);
        for (const launch of [
          { command: "true" },
          { executable: "true", args: [] },
        ])
          await expect(
            answer({ ...launch, timeoutMs: 900_000 }),
          ).rejects.toThrow(
            /The longest a command may run is 780000 ms \(13 minutes\)\. No command was started\. Start longer work as a background process/u,
          );
        await expect(
          answer({ command: "printf early; kill -TERM $$" }),
        ).resolves.toMatchObject({
          status: "stopped",
          signal: "SIGTERM",
          stdout: "early",
        });
      } finally {
        await processes.close();
      }
    });

    it("drops an undefined field as JSON does", async () => {
      await expect(
        run(
          [kiln(() => Promise.resolve({ name: "north" }))],
          "const one = await kiln.fire({}); return { name: one.name, model: one.model, list: [one.model] };",
        ),
      ).resolves.toEqual({ name: "north", list: [null] });
    });

    it.each([
      ["new Error('late')", "an Error at result\\.reason"],
      ["new Map([[1, 2]])", "a class instance at result\\.reason"],
      ["5n", "bigint at result\\.reason"],
      ["NaN", "NaN at result\\.reason"],
    ])(
      "says that %s cannot be returned, and that the calls ran",
      async (value, found) => {
        let calls = 0;
        await expect(
          run(
            [
              kiln(() => {
                calls += 1;
                return Promise.resolve({ name: "north" });
              }),
            ],
            `await kiln.fire({}); return { result: { reason: ${value} } };`,
          ),
        ).rejects.toThrow(
          new RegExp(
            `^Sandbox returned non-JSON data: ${found}\\. The program finished and its calls took effect`,
            "u",
          ),
        );
        expect(calls).toBe(1);
      },
    );
  },
);
