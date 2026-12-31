import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  establishLocalSandbox,
  LocalSandboxUnavailable,
  type SandboxCommand,
} from "../src/private-local-containment.js";
import { createPrivateInvocationFilesPort } from "../src/private-invocation-files.js";
import type { LocalPermissionMode } from "../src/private-local-permission-mode.js";
import {
  sandboxPolicy,
  linuxSandboxProfile,
} from "../src/private-local-sandbox-policy.js";
import { linuxSandboxCommand } from "../src/private-local-linux-sandbox.js";
import { createLocalSandboxControls } from "../src/private-local-sandbox.js";
import { createPrivateFilesPatch } from "../src/private-files-patch.js";

const fixtures: string[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0))
    rmSync(fixture, { recursive: true });
});

function fixture() {
  const project = mkdtempSync(join(tmpdir(), "fungi-containment-"));
  fixtures.push(project);
  mkdirSync(join(project, "agent"));
  return project;
}

/** Real Git, isolated from the developer's own configuration. */
function gitIn(home: string) {
  return (cwd: string, args: readonly string[]) =>
    execFileSync("git", [...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        HEAVY: "/nonexistent",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
}

function commit(git: ReturnType<typeof gitIn>, cwd: string) {
  git(cwd, [
    "-c",
    "user.name=Sandbox fixture",
    "-c",
    "user.email=sandbox@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  ]);
}

/** Real native launch, with only the maintained filter supplied on fd3. */
function runContained(
  command: SandboxCommand | undefined,
  project: string,
  folder: string,
) {
  if (command?.seccompFilter === undefined)
    throw new Error("Real Linux sandbox launch required, not bare fallback");
  const filter = join(project, "filter.bpf");
  writeFileSync(filter, command.seccompFilter);
  const fd = openSync(filter, "r");
  try {
    return spawnSync(command.executable, command.args, {
      cwd: folder,
      env: { ...command.environment, HEAVY: "/nonexistent" },
      encoding: "utf8",
      timeout: hangLimitMs,
      stdio: ["ignore", "pipe", "pipe", fd],
    });
  } finally {
    closeSync(fd);
  }
}

// Native sandbox qualification: real startup probes and contained processes.
it.runIf(process.platform === "linux")(
  "refuses Workspace when the host's first startup probe fails",
  () => {
    const project = fixture();
    // Linux has no macOS sandbox-exec; the constructed Seatbelt command
    // reaches the real host startup probe, which reports unavailable.
    const open = () =>
      createLocalSandboxControls({
        project,
        folder: "agent",
        mode: () => "workspace",
        platform: "darwin",
      });
    expect(open).toThrow(LocalSandboxUnavailable);
    expect(open).toThrow(/sandbox-exec|startup/u);
  },
);

it.runIf(process.platform === "linux")(
  "refuses Read-only when the macOS profile cannot start, without bare fallback",
  () => {
    const project = fixture();
    const temporaryDirectory = join(project, "private-temp");
    mkdirSync(temporaryDirectory);
    const admission = establishLocalSandbox({
      project,
      folder: join(project, "agent"),
      mode: "read-only",
      platform: "darwin",
      temporaryDirectory,
    });
    expect(admission).toMatchObject({
      state: "unavailable",
      reason: { kind: "startup-refused" },
    });
    if (admission.state === "unavailable")
      expect(admission.reason.message).toMatch(
        /Read-only on this Mac needs a working sandbox-exec/u,
      );
  },
);

it("releases standalone staged native bytes when Files.patch fails", async () => {
  const project = fixture();
  const folder = join(project, "agent");
  const runtime = mkdtempSync(join(tmpdir(), "fungi-failed-patch-"));
  fixtures.push(runtime);
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtime;
  try {
    const patch = await createPrivateFilesPatch(folder, () =>
      Promise.reject(new Error("No diagnostic read expected")),
    );
    if (patch === undefined)
      throw new Error("Fixture helper must be installed");
    const result = await patch(
      { patch: "not a native patch" },
      {
        executionId: "native-failure-cleanup",
        signal: new AbortController().signal,
        deadlineAt: null,
      },
    );
    expect("status" in result && result.status).toBe("failed");
    expect(readdirSync(join(runtime, "fungi"))).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
  }
});

it
  .runIf(process.platform === "linux")
  .each(["repository root", "repository subdirectory", "non-repository"])(
  "does not grant a planted Git pointer access to a victim from a %s",
  (repositoryLocation) => {
    const project = fixture();
    const folder = join(project, "agent");
    // /tmp is masked inside bwrap; keep the victim in the ignored checkout
    // scratchpad so a refusal proves read-only enforcement, not ENOENT.
    const area = fileURLToPath(
      new URL("../../../.botanical/", import.meta.url),
    );
    mkdirSync(area, { recursive: true });
    const victim = mkdtempSync(join(area, "fungi-git-victim-"));
    fixtures.push(victim);
    const git = gitIn(project);
    git(victim, ["init", "-b", "main"]);
    commit(git, victim);
    if (repositoryLocation === "repository root") {
      git(folder, ["init", "-b", "main"]);
      commit(git, folder);
    } else if (repositoryLocation === "repository subdirectory") {
      git(project, ["init", "-b", "main"]);
      commit(git, project);
    }
    const head = readFileSync(
      join(victim, ".git", "refs", "heads", "main"),
      "utf8",
    );
    const controls = createLocalSandboxControls({
      project,
      folder: "agent",
      mode: () => "workspace",
    });
    try {
      // These are two separate ordinary Workspace commands. The first
      // cannot plant the pointer, and the next must never bind victim's C.
      const plant = runContained(
        controls.launch(folder, [
          "/usr/bin/python3",
          "-c",
          [
            "import pathlib",
            ...(repositoryLocation === "repository root"
              ? ["pathlib.Path('.git').rename('.git-decoy')"]
              : []),
            `pathlib.Path('.git').write_text(${JSON.stringify(`gitdir: ${join(victim, ".git")}\n`)})`,
          ].join("\n"),
        ]),
        project,
        folder,
      );
      const write = runContained(
        controls.launch(folder, [
          "/usr/bin/python3",
          "-c",
          [
            "import pathlib",
            `pathlib.Path(${JSON.stringify(join(victim, ".git", "objects", "planted"))}).write_text('planted')`,
            `pathlib.Path(${JSON.stringify(join(victim, ".git", "refs", "heads", "main"))}).write_text('0' * 40 + '\\n')`,
          ].join("\n"),
        ]),
        project,
        folder,
      );
      expect(existsSync(join(victim, ".git", "objects", "planted"))).toBe(
        false,
      );
      expect(
        readFileSync(join(victim, ".git", "refs", "heads", "main"), "utf8"),
      ).toBe(head);
      expect(git(victim, ["status", "--porcelain"])).toBe("");
      if (repositoryLocation === "repository root")
        expect(plant.status, plant.stderr).not.toBe(0);
      else expect(plant.status, plant.stderr).toBe(0);
      expect(write.status, write.stderr).not.toBe(0);
      expect(write.stderr).toMatch(/read-only file system/iu);
    } finally {
      controls.close();
    }
  },
);

it.runIf(process.platform === "linux")(
  "keeps a 601-worktree Git policy and bwrap argv bounded",
  () => {
    const project = fixture();
    const folder = join(project, "agent");
    const git = gitIn(project);
    git(folder, ["init", "-b", "main"]);
    commit(git, folder);
    for (let index = 0; index < 601; index += 1)
      git(folder, [
        "worktree",
        "add",
        "--detach",
        join(project, "lanes", String(index)),
        "HEAD",
      ]);
    const policy = sandboxPolicy(project, folder);
    const command = linuxSandboxCommand(
      linuxSandboxProfile(
        policy,
        "workspace",
        join(project, "agent"),
        process.env,
        userInfo().homedir,
      ),
      {
        executable: "/fixture/fungi-bwrap",
        seccompFilter: new Uint8Array([1]),
      },
      folder,
      ["/usr/bin/true"],
    );
    expect(command.args.length).toBeLessThan(200);
    expect(policy.readOnly).toContain(join(folder, ".git"));
  },
  120_000,
);

it.runIf(process.platform === "linux")(
  "reads Git but refuses all metadata writes in main and linked worktrees",
  () => {
    const project = fixture();
    const main = join(project, "agent");
    const linked = join(project, "linked");
    const git = gitIn(project);
    git(main, ["init", "-b", "main"]);
    commit(git, main);
    git(main, ["worktree", "add", "--detach", linked, "HEAD"]);
    for (const [folder, name] of [
      [main, "agent"],
      [linked, "linked"],
    ]) {
      if (folder === undefined || name === undefined)
        throw new Error("Missing checkout");
      const controls = createLocalSandboxControls({
        project,
        folder: name,
        mode: () => "workspace",
      });
      try {
        for (const args of [["status"], ["log", "-1"], ["diff"]]) {
          const result = runContained(
            controls.launch(folder, ["/usr/bin/git", ...args]),
            project,
            folder,
          );
          expect(result.status, result.stderr).toBe(0);
        }
        const metadata =
          name === "linked"
            ? join(main, ".git", "worktrees", "linked")
            : join(main, ".git");
        for (const args of [
          ["commit", "--allow-empty", "-m", "blocked"],
          ["config", "user.name", "blocked"],
          ["branch", "blocked"],
        ]) {
          const result = runContained(
            controls.launch(folder, ["/usr/bin/git", ...args]),
            project,
            folder,
          );
          expect(result.status, result.stderr).not.toBe(0);
        }
        const common = join(main, ".git");
        const targets = [
          join(common, "objects", "planted"),
          join(common, "refs", "heads", "main"),
          join(common, "index"),
          join(metadata, "HEAD"),
          join(metadata, "index"),
        ];
        const before = targets.map((target) =>
          existsSync(target) ? readFileSync(target) : undefined,
        );
        for (const target of targets) {
          const result = runContained(
            controls.launch(folder, [
              "/usr/bin/python3",
              "-c",
              "import pathlib; pathlib.Path(" +
                JSON.stringify(target) +
                ").write_bytes(b'planted')",
            ]),
            project,
            folder,
          );
          expect(result.status, result.stderr).not.toBe(0);
        }
        for (const [index, target] of targets.entries()) {
          if (before[index] === undefined)
            expect(existsSync(target)).toBe(false);
          else expect(readFileSync(target)).toEqual(before[index]);
        }
      } finally {
        controls.close();
      }
    }
    // Full access skips the sandbox and commits with ordinary host Git.
    const full = createLocalSandboxControls({
      project,
      folder: "agent",
      mode: () => "full-access",
    });
    try {
      expect(
        full.launch(main, [
          "/usr/bin/git",
          "commit",
          "--allow-empty",
          "-m",
          "full",
        ]),
      ).toBeUndefined();
      commit(git, main);
      expect(git(main, ["log", "-1", "--format=%s"]).trim()).toBe("fixture");
    } finally {
      full.close();
    }
  },
  120_000,
);

it.runIf(process.platform === "linux")(
  "an Agent cannot rewrite a protected Always-allow store with a sandboxed command",
  () => {
    const project = fixture();
    const folder = join(project, "agent");
    const store = join(folder, ".fungi");
    mkdirSync(store);
    const rules = join(store, "exec-rules.json");
    writeFileSync(rules, '{"version":1,"prefixes":[]}\n');
    const controls = createLocalSandboxControls({
      project,
      folder: "agent",
      mode: () => "workspace",
    });
    try {
      const result = runContained(
        controls.launch(folder, [
          "/usr/bin/python3",
          "-c",
          "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text('forged')",
          rules,
        ]),
        project,
        folder,
      );
      expect(result.status).not.toBe(0);
      expect(readFileSync(rules, "utf8")).toBe('{"version":1,"prefixes":[]}\n');
    } finally {
      controls.close();
    }
  },
);

it.runIf(process.platform === "linux")(
  "leaves no Git marker when the selected folder has none",
  () => {
    const project = fixture();
    const folder = join(project, "agent");
    const marker = join(folder, ".git");
    expect(sandboxPolicy(project, folder).readOnly).not.toContain(marker);
    const controls = createLocalSandboxControls({
      project,
      folder: "agent",
      mode: () => "workspace",
    });
    try {
      const result = runContained(
        controls.launch(folder, ["/usr/bin/true"]),
        project,
        folder,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      controls.close();
    }
  },
);

// spore-v1-05: an Agent-created Git layout must never make the next command's
// preparation fail. Protection covers the selected folder's own marker only, so
// nested layouts are inert data and the folder's own .git stays read-only.
it.runIf(process.platform === "linux")(
  "runs a sandboxed command although the Agent made a nested .git/hooks file",
  () => {
    const project = fixture();
    const folder = join(project, "agent");
    const controls = createLocalSandboxControls({
      project,
      folder: "agent",
      mode: () => "workspace",
    });
    try {
      // After readiness, as an Agent would: sub/.git/hooks is a regular file.
      mkdirSync(join(folder, "sub", ".git"), { recursive: true });
      writeFileSync(join(folder, "sub", ".git", "hooks"), "agent file\n");
      const result = runContained(
        controls.launch(join(folder, "sub"), ["/usr/bin/true"]),
        project,
        join(folder, "sub"),
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(folder, "sub", ".git", "hooks"), "utf8")).toBe(
        "agent file\n",
      );
    } finally {
      controls.close();
    }
  },
);

// spore-v1-06: a layout of many long-named nested .git directories once pushed
// the startup probe's argv past E2BIG, which an optional launch took as leave
// to run bare. The count is reproduction evidence, not a product limit.
it.runIf(process.platform === "linux")(
  "keeps a newly started sandbox sandboxed under 1,500 long-named nested .git directories",
  () => {
    const project = fixture();
    const folder = join(project, "agent");
    for (let index = 0; index < 1_500; index += 1)
      mkdirSync(
        join(folder, `${"nested-".repeat(14)}${String(index)}`, ".git"),
        { recursive: true },
      );
    const policy = sandboxPolicy(project, folder);
    const command = linuxSandboxCommand(
      linuxSandboxProfile(
        policy,
        "workspace",
        folder,
        process.env,
        userInfo().homedir,
      ),
      {
        executable: "/fixture/fungi-bwrap",
        seccompFilter: new Uint8Array([1]),
      },
      folder,
      ["/usr/bin/true"],
    );
    expect(command.args.length).toBeLessThan(200);
    // Startup before and after a restart with the layout in place: a real
    // sandbox each time, never a refusal-turned-bare launch.
    for (const startup of ["first start", "restart"]) {
      const controls = createLocalSandboxControls({
        project,
        folder: "agent",
        mode: () => "workspace",
      });
      try {
        const result = runContained(
          controls.launch(folder, ["/usr/bin/true"]),
          project,
          folder,
        );
        expect(result.status, `${startup}: ${result.stderr}`).toBe(0);
      } finally {
        controls.close();
      }
    }
  },
  120_000,
);

/**
 * Outside the private /tmp, so a refusal is the read-only mount and never a
 * missing path. The Agent folder sits below the project root.
 */
function memoryFixture() {
  const area = fileURLToPath(new URL("../../../.botanical/", import.meta.url));
  mkdirSync(area, { recursive: true });
  const root = realpathSync(mkdtempSync(join(area, "fungi-memory-")));
  fixtures.push(root);
  const project = join(root, "project");
  const folder = join(project, "agent");
  const outside = join(root, "outside");
  for (const path of [
    join(folder, ".fungi", "memory"),
    join(folder, ".fungi", "agents"),
    join(project, ".fungi", "memory"),
    outside,
  ])
    mkdirSync(path, { recursive: true });
  return { project, folder, outside };
}

async function open(
  project: string,
  folder: string,
  mode: LocalPermissionMode = "workspace",
  agentFolder = "agent",
) {
  const controls = createLocalSandboxControls({
    project,
    folder: agentFolder,
    mode: () => mode,
  });
  const files = await createPrivateInvocationFilesPort(
    folder,
    undefined,
    controls,
    () => mode,
  );
  const context = () => ({
    executionId: "memory-folder",
    signal: new AbortController().signal,
    deadlineAt: null,
  });
  const add = async (path: string) => {
    if (files.patch === undefined) throw new Error("Patch helper required");
    return await files.patch(
      {
        patch: `*** Begin Patch\n*** Add File: ${path}\n+new\n*** End Patch\n`,
      },
      context(),
    );
  };
  const update = async (path: string) => {
    if (files.patch === undefined) throw new Error("Patch helper required");
    return await files.patch(
      {
        patch: `*** Begin Patch\n*** Update File: ${path}\n@@\n-old\n+new\n*** End Patch\n`,
      },
      context(),
    );
  };
  const replace = async (path: string) =>
    await files.replace(
      { path, expectedContent: "old\n", content: "new\n" },
      context(),
    );
  /** A shell command of the same Agent, under the same containment. */
  const shell = (script: string) =>
    runContained(
      controls.launch(folder, ["/bin/sh", "-c", script]),
      join(project, ".."),
      folder,
    );
  return { controls, add, update, replace, shell };
}

/** The write must not land, however the Files call reports the refusal. */
async function refused(write: () => Promise<object | number>, target: string) {
  const before = existsSync(target) ? readFileSync(target, "utf8") : undefined;
  const outcome = await write().then(
    (result) => JSON.stringify(result),
    (cause: unknown) => String(cause),
  );
  expect(outcome).toMatch(
    /failed|protected Local path|Read-only|resolves outside|escape/iu,
  );
  expect(existsSync(target) ? readFileSync(target, "utf8") : undefined).toBe(
    before,
  );
}

describe.runIf(process.platform === "linux")(
  "Local memory folder, real kernel",
  () => {
    it("withholds a memory folder lost after policy capture without failing the launch", () => {
      const { project, folder, outside } = memoryFixture();
      const controls = createLocalSandboxControls({
        project,
        folder: "agent",
        mode: () => "workspace",
      });
      try {
        const admitted = controls.launch(folder, ["/usr/bin/true"]);
        if (admitted?.seccompFilter === undefined)
          throw new Error("Real Linux sandbox payload required");
        const policy = linuxSandboxProfile(
          sandboxPolicy(project, folder),
          "workspace",
          outside,
          {},
          outside,
        );
        const memory = join(folder, ".fungi", "memory");
        expect(policy.memory).toBe(memory);
        rmSync(memory, { recursive: true });
        const command = linuxSandboxCommand(
          policy,
          {
            executable: admitted.executable,
            seccompFilter: admitted.seccompFilter,
          },
          folder,
          ["/bin/sh", "-c", "test ! -e .fungi/memory && ! mkdir .fungi/memory"],
          {},
        );
        const result = runContained(
          { ...admitted, ...command },
          project,
          folder,
        );
        expect(result.status, result.stderr).toBe(0);
        expect(command.args).not.toContain(memory);
        expect(existsSync(memory)).toBe(false);
      } finally {
        controls.close();
      }
    });

    it("takes Workspace patches, edits and commands for the index and topic files", async () => {
      const { project, folder } = memoryFixture();
      const agent = await open(project, folder);
      const memory = join(folder, ".fungi", "memory");
      try {
        expect(await agent.add(".fungi/memory/MEMORY.md")).toMatchObject({
          status: "completed",
        });
        expect(await agent.add(".fungi/memory/topics/colour.md")).toMatchObject(
          {
            status: "completed",
          },
        );
        writeFileSync(join(memory, "MEMORY.md"), "old\n");
        expect(await agent.update(".fungi/memory/MEMORY.md")).toMatchObject({
          status: "completed",
        });
        writeFileSync(join(memory, "topics", "colour.md"), "old\n");
        await agent.replace(".fungi/memory/topics/colour.md");
        expect(agent.shell("echo shell > .fungi/memory/shell.md").status).toBe(
          0,
        );
        expect(readFileSync(join(memory, "MEMORY.md"), "utf8")).toBe("new\n");
        expect(readFileSync(join(memory, "topics", "colour.md"), "utf8")).toBe(
          "new\n",
        );
        expect(readFileSync(join(memory, "shell.md"), "utf8")).toBe("shell\n");
      } finally {
        agent.controls.close();
      }
    });

    it("takes a project-root Agent's memory and no other .fungi write", async () => {
      const { project } = memoryFixture();
      const agent = await open(project, project, "workspace", ".");
      try {
        expect(await agent.add(".fungi/memory/MEMORY.md")).toMatchObject({
          status: "completed",
        });
        await refused(
          () => agent.add(".fungi/exec-rules.json"),
          join(project, ".fungi", "exec-rules.json"),
        );
      } finally {
        agent.controls.close();
      }
    });

    it("keeps every other .fungi path, escape and outside link refused", async () => {
      const { project, folder, outside } = memoryFixture();
      const fungi = join(folder, ".fungi");
      const memory = join(fungi, "memory");
      const victim = join(outside, "victim.md");
      const rules = join(fungi, "exec-rules.json");
      writeFileSync(victim, "old\n");
      writeFileSync(rules, "old\n");
      symlinkSync(victim, join(memory, "linked.md"));
      symlinkSync(outside, join(memory, "linked-folder"));
      symlinkSync(join("..", "exec-rules.json"), join(memory, "rules.md"));
      const agent = await open(project, folder);
      try {
        for (const path of [
          ".fungi/exec-rules.json",
          ".fungi/memory/rules.md",
          ".fungi/memory/linked.md",
        ]) {
          const target = path.endsWith("linked.md") ? victim : rules;
          await refused(() => agent.update(path), target);
          await refused(() => agent.replace(path), target);
        }
        for (const path of [
          ".fungi/agents/planted.md",
          ".fungi/agents/nested/planted.md",
          ".fungi/team-mcp.json",
          ".fungi/memory-other",
          ".fungi/memory/../team-mcp.json",
          ".fungi/memory/linked-folder/planted.md",
          ".fungi/memory/../../../outside/planted.md",
          "../.fungi/memory/planted.md",
          "../.fungi/exec-rules.json",
        ])
          await refused(() => agent.add(path), join(folder, path));
        for (const script of [
          "echo x > .fungi/exec-rules.json",
          "echo x > .fungi/agents/planted.md",
          "echo x > .fungi/team-mcp.json",
          "echo x > .fungi/other",
          "echo x > .fungi/memory/linked.md",
          "echo x > .fungi/memory/rules.md",
          "echo x > .fungi/memory/linked-folder/planted.md",
          "echo x > ../.fungi/memory/planted.md",
          // The folder itself cannot be swapped for a link, nor state linked in.
          "rmdir .fungi/memory",
          "mv .fungi/memory .fungi/moved",
          "ln .fungi/exec-rules.json .fungi/memory/hard.json",
        ])
          expect(agent.shell(script).status, script).not.toBe(0);
        expect(readFileSync(victim, "utf8")).toBe("old\n");
        expect(readFileSync(rules, "utf8")).toBe("old\n");
        expect(existsSync(join(outside, "planted.md"))).toBe(false);
      } finally {
        agent.controls.close();
      }
    });

    it.each([
      ["outside", "outside"],
      ["to another .fungi folder", "agents"],
    ])("grants nothing when memory links %s", async (_case, destination) => {
      const { project, folder, outside } = memoryFixture();
      const fungi = join(folder, ".fungi");
      const target =
        destination === "outside" ? outside : join(fungi, "agents");
      rmSync(join(fungi, "memory"), { recursive: true });
      symlinkSync(relative(fungi, target), join(fungi, "memory"));
      const agent = await open(project, folder);
      try {
        await refused(
          () => agent.add(".fungi/memory/planted.md"),
          join(target, "planted.md"),
        );
        expect(
          agent.shell("echo x > .fungi/memory/planted.md").status,
        ).not.toBe(0);
        expect(existsSync(join(target, "planted.md"))).toBe(false);
      } finally {
        agent.controls.close();
      }
    });

    it("does not start Workspace when .fungi itself is a link", async () => {
      const { project, folder } = memoryFixture();
      const moved = join(project, "moved");
      renameSync(join(folder, ".fungi"), moved);
      symlinkSync(relative(folder, moved), join(folder, ".fungi"));
      await expect(open(project, folder)).rejects.toThrow(
        /Local sandbox unavailable/u,
      );
      expect(existsSync(join(moved, "memory", "planted.md"))).toBe(false);
    });

    it("refuses every memory write in Read-only", async () => {
      const { project, folder } = memoryFixture();
      const index = join(folder, ".fungi", "memory", "MEMORY.md");
      writeFileSync(index, "old\n");
      const agent = await open(project, folder, "read-only");
      try {
        await refused(() => agent.update(".fungi/memory/MEMORY.md"), index);
        await refused(() => agent.replace(".fungi/memory/MEMORY.md"), index);
        expect(() => {
          agent.controls.assertWrite([index]);
        }).toThrow(/protected Local path/u);
        expect(agent.shell("echo x > .fungi/memory/MEMORY.md").status).not.toBe(
          0,
        );
        expect(readFileSync(index, "utf8")).toBe("old\n");
      } finally {
        agent.controls.close();
      }
    });

    it("leaves Full access writing .fungi as before", async () => {
      const { project, folder } = memoryFixture();
      const agent = await open(project, folder, "full-access");
      try {
        expect(await agent.add(".fungi/team-mcp.json")).toMatchObject({
          status: "completed",
        });
        expect(
          agent.controls.launch(folder, ["/usr/bin/true"]),
        ).toBeUndefined();
        expect(() => {
          agent.controls.assertWrite([
            join(folder, ".fungi", "exec-rules.json"),
          ]);
        }).not.toThrow();
      } finally {
        agent.controls.close();
      }
    });
  },
);
