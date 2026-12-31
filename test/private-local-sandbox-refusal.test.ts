import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  linuxSandboxProfile,
  sandboxPolicy,
} from "../src/private-local-sandbox-policy.js";
import {
  findSandboxRefusal,
  mergesErrorOutput,
  sandboxWrites,
} from "../src/private-local-sandbox-refusal.js";
import {
  expectNoPathWork,
  refusalWork,
} from "./fixtures/sandbox-refusal-work.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** A real linked worktree whose Git administration is outside its folder. */
function worktree(
  platform: "linux" | "darwin",
  mode: "workspace" | "read-only" = "workspace",
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fungi-refusal-")));
  roots.push(root);
  const main = join(root, "main");
  const linked = join(root, "linked");
  const home = join(root, "home");
  const temporary = join(root, "temp");
  for (const path of [main, home, temporary]) mkdirSync(path);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", [...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
      stdio: "ignore",
    });
  git(main, "init", "-q");
  git(main, "commit", "--allow-empty", "-m", "first");
  git(main, "worktree", "add", "-q", linked);
  mkdirSync(join(linked, ".fungi"));
  mkdirSync(join(linked, ".fungi", "memory"));
  const writes = sandboxWrites(
    linuxSandboxProfile(
      sandboxPolicy(linked, linked),
      mode,
      temporary,
      { HOME: home },
      home,
      platform,
    ),
    platform,
  );
  const find = (
    stderr: string,
    options: { failed?: boolean; mixed?: string; shell?: string } = {},
  ) =>
    findSandboxRefusal(writes, {
      cwd: linked,
      shell: options.shell,
      failed: options.failed ?? true,
      stderr,
      mixed: options.mixed ?? "",
    });
  return {
    main,
    linked,
    home,
    temporary,
    writes,
    find,
    lock: join(main, ".git", "worktrees", "linked", "index.lock"),
  };
}

describe.each([
  { platform: "linux", reason: "Read-only file system" },
  { platform: "darwin", reason: "Operation not permitted" },
] as const)("sandbox refusal on $platform", ({ platform, reason }) => {
  it("does not suggest an escape for a failure inside writable memory", async () => {
    const { find, linked } = worktree(platform);
    expect(
      await find(
        `touch: cannot touch '${join(linked, ".fungi", "memory", "MEMORY.md")}': ${reason}`,
      ),
    ).toBeUndefined();
  });

  it("recognises Git's refusal in a linked worktree, also when a later command succeeded", async () => {
    const { find, lock } = worktree(platform);
    const line = `fatal: Unable to create '${lock}': ${reason}`;
    expect(await find(`${line}\n`)).toEqual({ kind: "possible-write-refusal" });
    expect(await find(`${line}\n`, { failed: false })).toEqual({
      kind: "possible-write-refusal",
    });
  });

  it("recognises Git's refusal behind 2>&1 and a pipe, but not a quoted one", async () => {
    const { find, lock } = worktree(platform);
    const line = `fatal: Unable to create '${lock}': ${reason}`;
    const piped = (mixed: string, shell: string) =>
      find("", { failed: false, mixed, shell });
    expect(await piped(line, "git commit -m x 2>&1 | tail -3")).toEqual({
      kind: "possible-write-refusal",
    });
    expect(await piped(line, "cat old.log 2>&1")).toBeUndefined();
    expect(await piped(`    ${line}`, "git log 2>&1 | head")).toBeUndefined();
  });

  it.each([
    [".fungi/rules.json", "sh: 1: cannot create .fungi/rules.json"],
    [".fungi/a b.json", "cp: cannot create '.fungi/a b.json'"],
    [".git", "mv: cannot move '.git' to 'elsewhere'"],
  ])("recognises the refused relative path %s", async (_path, message) => {
    const { find } = worktree(platform);
    expect(await find(`${message}: ${reason}`)).toEqual({
      kind: "possible-write-refusal",
    });
  });

  it("finds the path when the reason follows some lines later", async () => {
    const { find, lock } = worktree(platform);
    expect(
      await find(
        `error: failed to create file \`${lock}\`\n\nCaused by:\n  ${reason} (os error 30)`,
      ),
    ).toEqual({ kind: "possible-write-refusal" });
  });

  it.each([
    "sh: 1: nope: not found",
    "the manual says: Read-only file system, Operation not permitted, EPERM",
    "Read-only file system",
    "sandbox seccomp landlock permission denied",
  ])("ignores words without a refused path: %s", async (stderr) => {
    expect(await worktree(platform).find(stderr)).toBeUndefined();
  });

  it("ignores a path the command could write, and other faults on a protected one", async () => {
    const { find, linked, lock, temporary } = worktree(platform);
    const own = platform === "linux" ? "/tmp" : temporary;
    for (const path of [join(linked, "notes"), join(own, "notes")])
      expect(
        await find(`touch: cannot touch '${path}': ${reason}`),
      ).toBeUndefined();
    for (const fault of ["File exists.", "Permission denied"])
      expect(
        await find(`fatal: Unable to create '${lock}': ${fault}`),
      ).toBeUndefined();
  });

  it("ignores a protected path that is read-only without the sandbox too", async () => {
    const { find, lock, main } = worktree(platform);
    const administration = join(main, ".git", "worktrees", "linked");
    chmodSync(administration, 0o555);
    try {
      expect(
        await find(`fatal: Unable to create '${lock}': ${reason}`),
      ).toBeUndefined();
    } finally {
      chmodSync(administration, 0o755);
    }
    expect(await find(`tee: /proc/version: ${reason}`)).toBeUndefined();
  });

  it("does not call text that is no path a path", async () => {
    const { find } = worktree(platform);
    expect(await find(`x '/${"a".repeat(5_000)}': ${reason}`)).toBeUndefined();
    expect(await find(`x '/home/\0': ${reason}`)).toBeUndefined();
  });

  it("recognises any project write in Read-only mode", async () => {
    const { find } = worktree(platform, "read-only");
    expect(await find(`sh: 1: cannot create notes.txt: ${reason}`)).toEqual({
      kind: "possible-write-refusal",
    });
  });
});

it("a write outside the folder counts only for a command that failed", async () => {
  // The macOS rules: on Linux this fixture lies in the command's own /tmp.
  const { find, home } = worktree("darwin");
  const state = join(home, "state");
  writeFileSync(state, "");
  const line = `tool WARN: cannot write ${state}: Operation not permitted`;
  expect(await find(line)).toEqual({ kind: "possible-write-refusal" });
  expect(await find(line, { failed: false })).toBeUndefined();
  // Except Git's folder, here of a repository that is not the Agent's own.
  const lock = join(home, ".git", "index.lock");
  mkdirSync(join(home, ".git"));
  expect(
    await find(`fatal: Unable to create '${lock}': Operation not permitted`, {
      failed: false,
    }),
  ).toEqual({ kind: "possible-write-refusal" });
});

it("bounds text work on a long run of punctuation before a non-suffix", async () => {
  const { find, writes } = worktree("linux");
  const line = `tool: ${".".repeat(32_000)}x: EROFS`;
  const work = await refusalWork(writes, () => find(line));
  expect(work.result).toBeUndefined();
  expect(work.encodedUnits).toEqual([16_384, 0]);
  expect(work.decodedBytes).toEqual([16_384, 0]);
  expect(work.grammarLines).toBe(0);
  expectNoPathWork(work);
});

it("bounds text work on unmatched opening quotes", async () => {
  const { find, writes } = worktree("linux");
  const work = await refusalWork(writes, () =>
    find(`tool: ${"‘".repeat(32_000)}: EROFS`),
  );
  expect(work.result).toBeUndefined();
  expect(work.encodedUnits).toEqual([16_384, 0]);
  expect(work.decodedBytes).toEqual([16_384, 0]);
  expect(work.grammarLines).toBe(0);
  expectNoPathWork(work);
});

it.each([1, 20, 50])(
  "bounds short-name text before folder comparisons for %i simultaneous results",
  async (count) => {
    const { linked, home, temporary } = worktree("linux");
    for (const cache of [
      ".cache",
      ".npm",
      ".local/share/pnpm/store",
      ".bun/install/cache",
      ".cargo/registry",
      ".cargo/git",
      "go/pkg/mod",
      ".cache/go-build",
    ])
      mkdirSync(join(home, cache), { recursive: true });
    const writes = sandboxWrites(
      linuxSandboxProfile(
        sandboxPolicy(linked, linked),
        "workspace",
        temporary,
        { HOME: home },
        home,
      ),
      "linux",
    );
    const text = `${"a/ ".repeat(2_700)}\nEROFS\nEROFS\nEROFS\n`.repeat(8);
    const work = await refusalWork(writes, () =>
      Promise.all(
        Array.from({ length: count }, () =>
          findSandboxRefusal(writes, {
            cwd: linked,
            shell: "true",
            failed: false,
            stderr: text,
            mixed: "",
          }),
        ),
      ),
    );
    expect(work.result).toEqual(Array(count).fill(undefined));
    expect(work.encodedUnits).toEqual(
      Array.from({ length: count }, () => [16_384, 0]).flat(),
    );
    expect(work.decodedBytes).toEqual(
      Array.from({ length: count }, () => [16_384, 0]).flat(),
    );
    expect(work.grammarLines).toBe(2 * count);
    // Two grammar passes over the one 8,100-character name line and "EROFS".
    expect(work.grammarUnits).toBe(16_210 * count);
    expect(work.resolvedNames).toEqual(Array(count).fill("a/"));
    const roots =
      writes.granted.length +
      writes.guarded.length +
      writes.readOnlyFolder.length;
    expect(work.folderComparisons).toBe(roots * count);
    expect(work.fileRequests).toBe(0);
    expect(work.synchronousRequests).toBe(0);
  },
);

it("counts 32 distinct raw names before even writable-folder comparisons", async () => {
  const { find, lock, writes } = worktree("linux");
  const names = Array.from(
    { length: 32 },
    (_, i) => `'writable-${String(i)}'`,
  ).join(" ");
  for (const [stderr, mixed] of [
    [`${names} '${lock}': EROFS`, ""],
    [`'${lock}' ${names}: EROFS`, ""],
    [`${names}: EROFS`, `'${lock}': EROFS`],
  ] as const) {
    const work = await refusalWork(writes, () => find(stderr, { mixed }));
    expectNoPathWork(work);
    expect(work.result).toBeUndefined();
  }
  expect(await find(`${"'writable' ".repeat(100)}'${lock}': EROFS`)).toEqual({
    kind: "possible-write-refusal",
  });
});

it("recognises eight simultaneous refusals of the same path", async () => {
  const { find, lock } = worktree("linux");
  const results = await Promise.all(
    Array.from({ length: 8 }, () => find(`'${lock}': EROFS`)),
  );
  expect(results).toEqual(
    Array.from({ length: 8 }, () => ({ kind: "possible-write-refusal" })),
  );
});

it.skipIf(process.platform !== "linux")(
  "does not walk the reviewer's expanding symlink diagnostic",
  async () => {
    const { find, linked, writes } = worktree("linux");
    mkdirSync(join(linked, "b"));
    symlinkSync("b/../".repeat(815) + ".", join(linked, "s"));
    const text = Array.from(
      { length: 2 },
      (_, index) =>
        `${"s/".repeat(39)}${String(index)}/${"x/".repeat(1_750)}x: EROFS`,
    ).join("\n");
    const work = await refusalWork(writes, () => find(text));
    expect(work.result).toBeUndefined();
    expectNoPathWork(work);
  },
);

it("omits hints through symlink chains, loops, and an expanding target", async () => {
  const { find, linked, writes } = worktree("linux", "read-only");
  mkdirSync(join(linked, "target"));
  mkdirSync(join(linked, "b"));
  for (let index = 0; index < 8; index += 1)
    symlinkSync(
      index === 7 ? "target" : `chain-${String(index + 1)}`,
      join(linked, `chain-${String(index)}`),
    );
  symlinkSync("loop", join(linked, "loop"));
  symlinkSync("pair-b", join(linked, "pair-a"));
  symlinkSync("pair-a", join(linked, "pair-b"));
  symlinkSync("b/../".repeat(180) + ".", join(linked, "expanding"));
  for (const name of ["chain-0", "loop", "pair-a", "expanding"]) {
    const work = await refusalWork(writes, () =>
      find(`'${name}/missing': EROFS`),
    );
    // At most the entry and its immediate parent; never follow ancestors.
    expect(work.fileRequests).toBeLessThanOrEqual(2);
    expect(work.synchronousRequests).toBe(0);
    expect(work.result).toBeUndefined();
  }
  expect(await find("'target/missing': EROFS")).toEqual({
    kind: "possible-write-refusal",
  });
});

it.each([
  `.fungi/${"x/".repeat(1_000)}missing`,
  `.fungi/${"a".repeat(2_000)}`,
  `.fungi/${"é".repeat(600)}`,
  `.fungi/${"x/../".repeat(100)}missing`,
])(
  "omits an overlong or overdeep path without losing ordinary refusals: %.40s",
  async (path) => {
    const { find, lock, writes } = worktree("linux");
    const work = await refusalWork(writes, () => find(`'${path}': EROFS`));
    expect(work.result).toBeUndefined();
    expectNoPathWork(work);
    expect(await find(`'${path}': EROFS\n'${lock}': EROFS`)).toEqual({
      kind: "possible-write-refusal",
    });
  },
);

it("allows only two filesystem tries across both streams", async () => {
  const { find, linked, lock, writes } = worktree("linux", "read-only");
  const closed = join(linked, "closed");
  mkdirSync(closed, { mode: 0o555 });
  const mixed = `'${lock}': EROFS\n'${closed}/second': EROFS`;
  expect(await find("", { mixed })).toEqual({ kind: "possible-write-refusal" });
  const work = await refusalWork(writes, () =>
    find(`'${closed}/first': EROFS`, { mixed }),
  );
  expect(work.fileRequests).toBe(6);
  expect(work.synchronousRequests).toBe(0);
  expect(work.result).toBeUndefined();
});

it("bounds many distinct refusal lines, not just paths on one line", async () => {
  const { find, linked, lock, writes } = worktree("linux", "read-only");
  const closed = join(linked, "closed");
  mkdirSync(closed, { mode: 0o555 });
  const lines = Array.from(
    { length: 200 },
    (_, index) => `'${closed}/missing-${String(index)}': EROFS`,
  );
  const work = await refusalWork(writes, () =>
    find(`${lines.join("\n")}\n'${lock}': EROFS`),
  );
  expect(Math.max(...work.encodedUnits)).toBeLessThanOrEqual(16_384);
  expect(Math.max(...work.decodedBytes)).toBeLessThanOrEqual(16_384);
  // Sixteen reason lines plus the oldest one's three preceding lines.
  expect(work.grammarLines).toBe(19);
  // The empty second stream contributes one unsuccessful reason check.
  expect(work.reasonChecks).toBe(17);
  expect(work.resolvedNames).toHaveLength(19);
  expect(work.fileRequests).toBe(3);
  expect(work.synchronousRequests).toBe(0);
  expect(work.result).toEqual({
    kind: "possible-write-refusal",
  });
});

it("omits a missing-parent candidate rather than searching ancestors", async () => {
  const { find, lock } = worktree("linux");
  expect(await find("'.fungi/absent/deep/file': EROFS")).toBeUndefined();
  expect(await find(`'${lock}': EROFS`)).toEqual({
    kind: "possible-write-refusal",
  });
});

it("keeps a Git refusal after forty irrelevant refusals and a succeeding command", async () => {
  const { find, home, lock } = worktree("darwin");
  const earlier = Array.from(
    { length: 40 },
    (_, index) =>
      `touch: cannot touch '${home}/c${String(index)}': Operation not permitted`,
  ).join("\n");
  expect(
    await find(
      `${earlier}\nfatal: Unable to create '${lock}': Operation not permitted`,
      {
        failed: false,
      },
    ),
  ).toEqual({ kind: "possible-write-refusal" });
});

it.each(["stderr", "mixed"] as const)(
  "inspects only the last 16 KiB of %s, not an earlier prefix",
  async (stream) => {
    const { find, lock } = worktree("linux");
    const line = `fatal: Unable to create '${lock}': EROFS`;
    const findIn = (text: string) =>
      stream === "stderr" ? find(text) : find("", { mixed: text });
    expect(await findIn(`${"ordinary output\n".repeat(5_000)}${line}`)).toEqual(
      { kind: "possible-write-refusal" },
    );
    expect(
      await findIn(`${line}\n${"ordinary output\n".repeat(2_000)}`),
    ).toBeUndefined();
  },
);

it.each(["x", "é"])(
  "discards the first cut line of a byte-bounded tail (%s)",
  async (fill) => {
    const { find, lock } = worktree("linux");
    expect(
      await find(`${fill.repeat(17_000)}'${lock}': EROFS\n`),
    ).toBeUndefined();
  },
);

it("does not look back more than three lines", async () => {
  const { find, lock, writes } = worktree("linux");
  const work = await refusalWork(writes, () => find(`'${lock}'\n\n\n\nEROFS`));
  expectNoPathWork(work);
  expect(work.result).toBeUndefined();
});

it("selects only the last sixteen refusal lines", async () => {
  const { find, lock } = worktree("linux");
  expect(
    await find(`'${lock}': EROFS\n\n\n\n\n${"EROFS\n".repeat(16)}`),
  ).toBeUndefined();
  expect(await find(`${"EROFS\n".repeat(20)}'${lock}': EROFS`)).toEqual({
    kind: "possible-write-refusal",
  });
});

it("sees error output sent to standard output", () => {
  expect(mergesErrorOutput("git commit -m x 2>&1 | tail")).toBe(true);
  expect(mergesErrorOutput("echo oops >&2")).toBe(false);
  expect(mergesErrorOutput("echo '2>&1'")).toBe(false);
});
