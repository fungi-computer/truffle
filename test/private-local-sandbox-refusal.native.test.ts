import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Schema from "effect/Schema";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { InvocationContext } from "@fungi.computer/mycelium";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { openPrivateLocalRuntimeHost } from "../dist/private-local-runtime-host.js";
import { createLocalUiAttachment } from "../dist/private-local-ui-attachment.js";
import { createPrivateInvocationComputer } from "../src/private-invocation-computer.js";
import { createPrivateLocalComputerProcesses } from "../src/private-local-computer-processes.js";
import { capturePrivateLocalConfigRoot } from "../src/private-local-config-root.js";
import type { LocalPermissionMode } from "../src/private-local-permission-mode.js";
import { createLocalSandboxControls } from "../src/private-local-sandbox.js";
import * as refusal from "../src/private-local-sandbox-refusal.js";
import { mcpFormApprovalContract } from "../src/private-mcp-form-contract.js";
import { refusalWork } from "./fixtures/sandbox-refusal-work.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const path = "/usr/bin:/bin";
const possibleRefusal =
  "The sandbox may have blocked a write. If the task requires that write, ask the person for approval: call exec again with only the required command and escape: {justification}, explaining why it needs to run outside the sandbox.";
const resultSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  sandbox: z.object({
    likelyDenied: z.boolean(),
    ranOutsideSandbox: z.boolean(),
    hint: z.string().optional(),
  }),
});

/** A real linked worktree with one staged file, as every writing lane has. */
function linkedWorktree() {
  // Linux masks host /tmp. A redirect to a fixture home there is ENOENT, not
  // a refusal of a host-home write. Keep this real producer outside that mask.
  const scratch = join(import.meta.dirname, "../../../.botanical/tmp");
  mkdirSync(scratch, { recursive: true });
  const area = realpathSync(mkdtempSync(join(scratch, "fungi-refused-")));
  cleanups.push(() => {
    rmSync(area, { recursive: true, force: true });
  });
  const main = join(area, "main");
  const project = join(area, "linked");
  const home = join(area, "home");
  mkdirSync(main);
  mkdirSync(home);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", [...args], {
      cwd,
      env: { PATH: path, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();
  git(main, "init", "-q");
  git(main, "config", "user.name", "Fixture");
  git(main, "config", "user.email", "fixture@example.invalid");
  git(main, "commit", "-q", "--allow-empty", "-m", "first");
  git(main, "worktree", "add", "-q", project);
  writeFileSync(join(project, "staged.txt"), "staged\n");
  git(project, "add", "staged.txt");
  return {
    home,
    project,
    git,
    lock: join(main, ".git", "worktrees", "linked", "index.lock"),
  };
}

async function sandboxedComputer(mode: LocalPermissionMode = "workspace") {
  const fixture = linkedWorktree();
  const controls = createLocalSandboxControls({
    project: fixture.project,
    folder: ".",
    mode: () => mode,
  });
  cleanups.push(() => {
    controls.close();
  });
  const processes = createPrivateLocalComputerProcesses(
    fixture.project,
    capturePrivateLocalConfigRoot(fixture.home),
  );
  cleanups.push(() => processes.close());
  const computer = await createPrivateInvocationComputer(
    fixture.project,
    path,
    processes.scope("main"),
    fixture.home,
    controls.launch,
    () => mode,
  );
  const context: InvocationContext = {
    executionId: "refusal-proof",
    deadlineAt: null,
    signal: new AbortController().signal,
  };
  return {
    ...fixture,
    call: (input: Parameters<typeof computer.call>[1]) =>
      computer.call("exec", input, context),
  };
}

it("recognises a commit the sandbox refused in a linked worktree, however it is run", async () => {
  const { call, git, lock, project } = await sandboxedComputer();
  for (const input of [
    { executable: "git", args: ["commit", "-m", "x"] },
    { command: "git commit -m x" },
    { command: "git commit -m x; git log --oneline -1" },
    { command: "git commit -m x 2>&1" },
    { command: "git commit -m x 2>&1 | tail -3" },
    { command: "git commit -m x; exit 2" },
  ]) {
    const result = resultSchema.parse(await call(input));
    expect(result.stdout + result.stderr).toContain(lock);
    expect(result.sandbox, JSON.stringify(input)).toMatchObject({
      likelyDenied: true,
      ranOutsideSandbox: false,
    });
    expect(result.sandbox.hint).toBe(possibleRefusal);
  }
  expect(git(project, "log", "--format=%s")).toBe("first");
});

it("recognises the refusal in a background job", async () => {
  const { call } = await sandboxedComputer();
  const started = z
    .object({ process: z.object({ id: z.string() }) })
    .parse(
      await call({ operation: "start", command: "git commit -m x; true" }),
    );
  expect(
    await call({
      operation: "wait",
      id: started.process.id,
      timeoutMs: 30_000,
    }),
  ).toMatchObject({
    process: { exitCode: 0 },
    sandbox: {
      likelyDenied: true,
      hint: possibleRefusal,
    },
  });
});

/** Count the real detector called by exec/wait/poll, not process-launch time. */
async function bounded<T>(
  operation: () => Promise<T>,
  expectedNames: readonly string[] = [],
): Promise<T> {
  const inspect = refusal.findSandboxRefusal;
  const observations: {
    work: Awaited<ReturnType<typeof refusalWork>>;
    roots: number;
  }[] = [];
  const spy = vi
    .spyOn(refusal, "findSandboxRefusal")
    .mockImplementation(async (writes, command) => {
      const work = await refusalWork(writes, () => inspect(writes, command));
      observations.push({
        work,
        roots:
          writes.granted.length +
          writes.guarded.length +
          writes.readOnlyFolder.length,
      });
      return work.result;
    });
  try {
    const result = await operation();
    // A passing result cannot silently bypass inspection or lose its counter.
    expect(observations).toHaveLength(1);
    for (const { work, roots } of observations) {
      expect(Math.max(...work.encodedUnits)).toBe(16_384);
      expect(Math.max(...work.decodedBytes)).toBeLessThanOrEqual(16_384);
      expect(work.grammarLines).toBeLessThanOrEqual(128);
      expect(work.grammarUnits).toBeLessThanOrEqual(65_536);
      expect(work.resolvedNames).toEqual(expectedNames);
      expect(work.folderComparisons).toBe(roots * expectedNames.length);
      expect(work.fileRequests).toBe(0);
      expect(work.synchronousRequests).toBe(0);
    }
    return result;
  } finally {
    spy.mockRestore();
  }
}

it
  .skipIf(process.platform !== "linux")
  .each(["foreground", "background"] as const)(
  "expanding symlink output does no path work for %s results",
  async (operation) => {
    const { call } = await sandboxedComputer();
    // Exactly the reviewer's producer: the sandboxed program creates the link,
    // then prints eight distinct ~3.5 KB paths. No actual write refusal is needed.
    const command =
      `mkdir -p b; ln -sfn "$(perl -e 'print "b/../"x815,"."')" s; ` +
      `perl -e 'for $i (1..8){print STDERR "s/"x39,$i,"/","x/"x1750,"x: EROFS\\n"}'; ` +
      (operation === "foreground" ? "true" : "exit 1");
    if (operation === "foreground") {
      const result = resultSchema.parse(await bounded(() => call({ command })));
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("s/s/s/");
      expect(result.sandbox).toEqual({
        likelyDenied: false,
        ranOutsideSandbox: false,
      });
      return;
    }
    const started = z
      .object({ process: z.object({ id: z.string() }) })
      .parse(await call({ operation: "start", command }));
    const id = started.process.id;
    const waited = await bounded(() =>
      call({ operation: "wait", id, timeoutMs: 30_000, maxBytes: 65_536 }),
    );
    expect(waited).toMatchObject({
      process: { state: "exited", exitCode: 1 },
      sandbox: { likelyDenied: false },
    });
    expect(waited).toHaveProperty("text", expect.stringContaining("s/s/s/"));
    // Rereading the same finished job must not repeat expensive work.
    for (const operation of ["poll", "wait"] as const) {
      const read = await bounded(() =>
        call({ operation, id, offset: 0, maxBytes: 65_536 }),
      );
      expect(read).toMatchObject({
        process: { state: "exited" },
        sandbox: { likelyDenied: false },
      });
      expect(read).toHaveProperty("text", expect.stringContaining("s/s/s/"));
    }
  },
);

it("still recognises Git after forty earlier refusals and a succeeding command", async () => {
  const { call, home } = await sandboxedComputer();
  const result = resultSchema.parse(
    await call({
      command: `seq 1 40 | while read i; do touch '${home}/c'$i; done; git commit -m x; true`,
    }),
  );
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("fatal: Unable to create");
  expect(result.sandbox.hint).toBe(possibleRefusal);
});

it.each(["commit", "redirect", "pipe", "background"] as const)(
  "recognises eight simultaneous %s refusals",
  async (kind) => {
    const { call, home } = await sandboxedComputer();
    const command =
      kind === "redirect"
        ? `echo x > '${home}/outside'`
        : kind === "pipe"
          ? "git commit -m x 2>&1 | tail -3"
          : "git commit -m x";
    const results = await Promise.all(
      Array.from({ length: 8 }, async () => {
        if (kind !== "background") return call({ command });
        const started = z
          .object({ process: z.object({ id: z.string() }) })
          .parse(await call({ operation: "start", command }));
        return call({
          operation: "wait",
          id: started.process.id,
          timeoutMs: 30_000,
        });
      }),
    );
    for (const result of results)
      expect(result).toHaveProperty("sandbox.hint", possibleRefusal);
  },
);

it.each(["foreground", "background"] as const)(
  "short-name text has bounded work for %s results",
  async (operation) => {
    const { call } = await sandboxedComputer();
    const command = `perl -e 'for(1..8){print STDERR "a/ "x2700,"\\nEROFS\\nEROFS\\nEROFS\\n"}'`;
    if (operation === "foreground") {
      expect(await bounded(() => call({ command }), ["a/"])).toMatchObject({
        exitCode: 0,
        sandbox: { likelyDenied: false },
      });
      return;
    }
    const started = z
      .object({ process: z.object({ id: z.string() }) })
      .parse(await call({ operation: "start", command }));
    for (const operation of ["wait", "poll"] as const)
      expect(
        await bounded(() =>
          call({
            operation,
            id: started.process.id,
            offset: 0,
            maxBytes: 65_536,
          }),
        ),
      ).toMatchObject({
        process: { exitCode: 0 },
        sandbox: { likelyDenied: false },
      });
  },
);

it("raises no alarm for ordinary failures or for output that only quotes a refusal", async () => {
  const { call, lock, project } = await sandboxedComputer();
  writeFileSync(
    join(project, "old.log"),
    `fatal: Unable to create '${lock}': Read-only file system\n`,
  );
  writeFileSync(join(project, "private.sh"), "", { mode: 0o600 });
  for (const command of [
    "cat old.log",
    "cat old.log 2>&1 | head -3",
    "cat old.log; exit 1",
    "grep -c missing old.log",
    "echo 'Read-only file system' >&2; exit 1",
    "./private.sh",
    "echo x > /proc/version",
    "git commit --no-such-option",
    "git log -1 && git status --short",
  ]) {
    const result = resultSchema.parse(await call({ command }));
    expect(result.sandbox, `${command}\n${result.stderr}`).toEqual({
      likelyDenied: false,
      ranOutsideSandbox: false,
    });
  }
});

it("an Agent's refused commit asks the person, and approval runs exactly that commit", async () => {
  const { git, home, lock, project } = linkedWorktree();
  const commit = { executable: "git", args: ["commit", "-m", "approved"] };
  const faux = fauxProvider({
    provider: "refused-commit-proof",
    models: [{ id: "probe", name: "Refused commit proof" }],
  });
  const results: string[] = [];
  const runTool = (input: z.output<z.ZodJSONSchema>) =>
    fauxAssistantMessage(
      fauxToolCall("execute", {
        code: `return await env.computers.local.exec(${JSON.stringify(input)});`,
      }),
      { stopReason: "toolUse" },
    );
  faux.setResponses([
    runTool({
      command:
        "printf 'refusal-fixture-marker: .git: EROFS\\n' >&2; git commit -m approved; git status --short",
    }),
    (context) => {
      results.push(JSON.stringify(context.messages.at(-1)));
      return runTool({
        ...commit,
        escape: { justification: "Commit the staged file" },
      });
    },
    (context) => {
      results.push(JSON.stringify(context.messages.at(-1)));
      return fauxAssistantMessage("Done.");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const host = await openPrivateLocalRuntimeHost(
    {
      invocationRoot: project,
      configRoot: capturePrivateLocalConfigRoot(home),
      providerId: "refused-commit-proof",
      modelId: "probe",
      mode: "workspace",
    },
    models,
  );
  cleanups.push(() => host.close());
  const attachment = createLocalUiAttachment("main", "connection");
  const session = host.getSession("main", attachment);
  const watch = await session.watch();
  cleanups.push(async () => {
    await watch.close();
    attachment.close();
  });
  const cards = async () => {
    const slot = (await session.read()).extensions[mcpFormApprovalContract.id];
    if (slot?.status !== "running") throw new Error("Missing approval cards");
    return Schema.decodeUnknownSync(mcpFormApprovalContract.projection.schema)(
      slot.value,
    ).pending;
  };
  await session.send("Commit the staged file.", { requestId: "commit" });
  await vi.waitFor(
    async () => {
      expect(await cards()).toHaveLength(1);
    },
    { timeout: 30_000 },
  );
  // The refusal was recognised, and nothing is committed while the person decides.
  expect(results).toHaveLength(1);
  expect(results[0]).toMatch(/likelyDenied[\\"]+:true/u);
  expect(results[0]).toContain(lock);
  expect(results[0]).toContain("ask the person");
  expect(results[0]).toContain("refusal-fixture-marker");
  expect(git(project, "log", "--format=%s")).toBe("first");
  const [card] = await cards();
  if (card === undefined) throw new Error("Missing card");
  expect(card.review).toMatchObject({
    command: "git commit -m approved",
    argv: ["git", "commit", "-m", "approved"],
    cwd: project,
    form: "direct",
    justification: "Commit the staged file",
  });
  expect(JSON.stringify(card)).not.toContain("refusal-fixture-marker");
  // Inspect the persisted approval input, not just the visible card. Ordinary
  // tool output remains in the transcript, but must not be copied to the ledger.
  const database = new DatabaseSync(host.databasePath, { readOnly: true });
  try {
    const payloads = database
      .prepare("SELECT input_json FROM approval_payloads")
      .all();
    expect(payloads).toHaveLength(1);
    const payload = z
      .object({ input_json: z.string() })
      .parse(payloads[0]).input_json;
    expect(payload).not.toContain("refusal-fixture-marker");
    expect(JSON.parse(payload)).toMatchObject({
      request: commit,
      cwd: project,
      denialLine: null,
    });
  } finally {
    database.close();
  }
  await session.extension(mcpFormApprovalContract.id).call("answer", {
    id: card.id,
    decision: "approve",
    expectedRevision: card.approval.record.revision,
    fingerprint: card.approval.fingerprint ?? null,
  });
  await vi.waitFor(
    () => {
      expect(results).toHaveLength(2);
    },
    { timeout: 30_000 },
  );
  expect(results[1]).toMatch(/ranOutsideSandbox[\\"]+:true/u);
  expect(git(project, "log", "--format=%s")).toBe("approved\nfirst");
  expect(git(project, "show", "--name-only", "--format=")).toBe("staged.txt");
  expect(existsSync(lock)).toBe(false);
});
