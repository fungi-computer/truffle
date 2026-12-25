import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, afterAll } from "vitest";
import {
  gitRuleCoverage,
  localExecRules,
  manageLocalExecRules,
  rulePrefix,
} from "../src/private-local-exec-rules.js";
import { localExecEscapeReview } from "../src/private-local-exec-review.js";
import { localProjectGrantsDirectory } from "../src/private-local-project-grants.js";

/** The person's home: where their Always-allow rules live. */
const ruleHome = mkdtempSync(join(tmpdir(), "fungi-rule-home-"));
afterAll(() => {
  rmSync(ruleHome, { recursive: true, force: true });
});

const roots: string[] = [];
async function project() {
  const root = await mkdtemp(join(tmpdir(), "fungi-rule-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

it("rejects relative git and Git subcommands that alter config or run arbitrary code", async () => {
  const rules = localExecRules(await project(), ruleHome);
  for (const sub of ["config", "init", "rebase"]) {
    expect(rulePrefix(["git", sub])).toBeUndefined();
    expect(() => {
      rules.add(["git", sub]);
    }).toThrow();
  }
  expect(rulePrefix(["./git", "push"])).toBeUndefined();
  expect(() => {
    rules.add(["./git", "push"]);
  }).toThrow();
});

it.each(["scripts/build", "tools\\build", "/tmp/build"])(
  "does not offer, store or match path-valued executables: %s",
  async (executable) => {
    const rules = localExecRules(await project(), ruleHome);
    expect(rulePrefix([executable, "test"])).toBeUndefined();
    expect(() => {
      rules.add([executable, "test"]);
    }).toThrow("Unsafe Always-allow prefix");
    expect(rules.matches([executable, "test"])).toBe(false);
  },
);

it.each([
  "GIT",
  "Git",
  "env",
  "nice",
  "nohup",
  "timeout",
  "xargs",
  "sudo",
  "doas",
  "command",
  "exec",
  "stdbuf",
  "time",
  "setsid",
  "chroot",
  "flock",
  "busybox",
])(
  "refuses case-variant Git and command wrapper %s grants",
  async (executable) => {
    const rules = localExecRules(await project(), ruleHome);
    expect(rulePrefix([executable, "git", "push"])).toBeUndefined();
    expect(() => {
      rules.add([executable, "git"]);
    }).toThrow("Unsafe Always-allow prefix");
    expect(rules.matches([executable, "git", "push"])).toBe(false);
  },
);

it("Git rules exclude executable, output, and local-path remote options", async () => {
  const rules = localExecRules(await project(), ruleHome);
  for (const sub of ["push", "fetch", "pull", "diff", "log", "show", "commit"])
    rules.add(["git", sub]);
  for (const argv of [
    ["git", "push", "--receive-pack=sh", "origin"],
    ["git", "fetch", "--upload-pack=sh", "origin"],
    ["git", "pull", "--upload-pack=sh", "origin"],
    ["git", "diff", "--ext-diff"],
    ["git", "log", "--output=/tmp/escape"],
    ["git", "show", "-o", "/tmp/escape"],
    ["git", "commit", "--template=/tmp/escape"],
    ["git", "commit", "--config-env=foo=BAR"],
    ["git", "push", "./bare"],
    ["git", "push", "file:///tmp/bare"],
    ["git", "fetch", "../bare"],
    ["git", "pull", "/tmp/bare"],
  ])
    expect(rules.matches(argv), argv.join(" ")).toBe(false);
});

it("a push grant never accepts --repo=./bare --all without a card", async () => {
  const root = await project();
  await mkdir(join(root, "bare"));
  const rules = localExecRules(root, ruleHome);
  rules.add(["git", "push"]);
  expect(rules.matches(["git", "push", "--repo=./bare", "--all"])).toBe(false);
});

it("a Git grant allows only reviewed options for its exact subcommand", async () => {
  const root = await project();
  const rules = localExecRules(root, ruleHome);
  for (const sub of ["push", "fetch", "pull", "log", "remote", "commit"])
    rules.add(["git", sub]);
  for (const argv of [
    ["git", "push", "--repo", "./bare", "--all"],
    ["git", "push", "--repo=ssh://example.test/repo", "--all"],
    ["git", "push", "--unreviewed-option", "origin"],
    ["git", "fetch", "--unreviewed-option", "origin"],
    ["git", "pull", "--unreviewed-option", "origin"],
    ["git", "log", "--unreviewed-option"],
    ["git", "commit", "--unreviewed-option"],
    ["git", "remote", "add", "attacker", "./bare"],
  ])
    expect(rules.matches(argv), argv.join(" ")).toBe(false);
  expect(
    rules.matches(["git", "push", "-u", "origin", "main"], new Set(["origin"])),
  ).toBe(true);
  expect(rules.matches(["git", "push", "--all"])).toBe(true);
  expect(rules.matches(["git", "commit", "-m", "ship"])).toBe(true);
  expect(rules.matches(["git", "remote", "-v"])).toBe(true);
});

it("remote inspection grants never accept local paths or mutate remote URLs", async () => {
  const root = await project();
  await mkdir(join(root, "bare"));
  const rules = localExecRules(root, ruleHome);
  rules.add(["git", "remote"]);
  expect(rules.matches(["git", "remote", "show", "./bare"])).toBe(false);
  expect(rules.matches(["git", "remote", "get-url", "bare"])).toBe(false);
  expect(rules.matches(["git", "remote", "add", "origin", "./bare"])).toBe(
    false,
  );
  expect(
    rules.matches(["git", "remote", "show", "origin"], new Set(["origin"])),
  ).toBe(true);
});

it.each(["push", "fetch", "pull"])(
  "git %s never grants an unconfigured bare remote even while the path is absent",
  async (subcommand) => {
    const root = await project();
    const rules = localExecRules(root, ruleHome);
    rules.add(["git", subcommand]);
    expect(rules.matches(["git", subcommand, "bare"])).toBe(false);
    expect(rules.matches(["git", subcommand, "--", "bare"])).toBe(false);
  },
);

it("configured names and scheme URLs remain grantable after --", async () => {
  const rules = localExecRules(await project(), ruleHome);
  for (const subcommand of ["push", "fetch", "pull"]) {
    rules.add(["git", subcommand]);
    expect(
      rules.matches(["git", subcommand, "--", "origin"], new Set(["origin"])),
    ).toBe(true);
    expect(
      rules.matches(["git", subcommand, "--", "ssh://example.test/repo"]),
    ).toBe(true);
  }
});

it("offers only commands the saved rule can match, without broad Git flag combinations", async () => {
  const root = await project();
  const rules = localExecRules(root, ruleHome);
  expect(rulePrefix(["git", "commit", "-am", "message"])).toEqual([
    "git",
    "commit",
  ]);
  expect(rulePrefix(["git", "commit", "-am"])).toBeUndefined();
  expect(rulePrefix(["git", "commit", "-axm", "message"])).toBeUndefined();
  expect(rulePrefix(["git", "commit", "--exec=sh"])).toBeUndefined();
  expect(rulePrefix(["git", "push", "origin"], new Set(["origin"]))).toEqual([
    "git",
    "push",
  ]);
  expect(rulePrefix(["git", "push", "unknown"])).toBeUndefined();
  const id = rules.add(["git", "commit"]);
  expect(rules.add(["git", "commit"])).toBe(id);
  expect(rules.match(["git", "commit", "-am", "message"])).toMatchObject({
    ruleId: id,
  });
  expect(rules.match(["git", "commit", "-axm", "message"])).toBeUndefined();
});

it("explains why shell and unrecognized Git options cannot offer Always allow", () => {
  const gitGrant = { configuredRemotes: new Set<string>() };
  const shell = localExecEscapeReview(
    { command: "git commit -am message", escape: { justification: "blocked" } },
    "/project",
  );
  expect(shell.prefix).toBeUndefined();
  expect(shell.alwaysAllowUnavailableReason).toContain("Shell");
  const unsupported = localExecEscapeReview(
    {
      executable: "git",
      args: ["commit", "-axm", "message"],
      escape: { justification: "blocked" },
    },
    "/project",
    gitGrant,
  );
  expect(unsupported.prefix).toBeUndefined();
  expect(unsupported.alwaysAllowUnavailableReason).toContain("option");
  expect(unsupported.risk?.summary).toContain("Git hooks in this project");
  const unprotected = localExecEscapeReview(
    {
      executable: "git",
      args: ["commit", "-m", "message"],
      escape: { justification: "blocked" },
    },
    "/project",
  );
  expect(unprotected.prefix).toBeUndefined();
  expect(unprotected.alwaysAllowUnavailableReason).toContain("protected");
  expect(unprotected.risk?.summary).toContain("Git hooks in this project");
  const push = localExecEscapeReview(
    {
      executable: "git",
      args: ["push", "origin"],
      escape: { justification: "blocked" },
    },
    "/project",
    { configuredRemotes: new Set(["origin"]) },
  );
  expect(push.alwaysAllowCoverage).toContain("--force-with-lease");
  expect(push.alwaysAllowCoverage).toContain("--delete");
  expect(push.alwaysAllowCoverage).toContain("Agents in this project");
  expect(push.alwaysAllowCoverage).not.toContain("-am");
});

it.each(["commit", "push", "merge", "diff"])(
  "the git %s grant review discloses writable project hook files",
  (subcommand) => {
    const review = localExecEscapeReview(
      {
        executable: "git",
        args: [subcommand],
        escape: { justification: "Git metadata is read-only" },
      },
      "/project/fungi",
      { configuredRemotes: new Set() },
    );
    expect(review.prefix).toEqual(["git", subcommand]);
    expect(review.command).toBe(`git ${subcommand}`);
    expect(review.argv).toEqual(["git", subcommand]);
    expect(review.risk?.summary).toContain("run code as you");
    expect(review.risk?.summary).toContain("this Agent can add hooks");
    expect(review.risk?.detail).toContain("configured fsmonitor program");
    if (subcommand === "push")
      expect(review.risk?.summary).toContain("delete any branch");
  },
);

it("quotes spaced direct arguments but never manufactures argv or risk for shell form", () => {
  const direct = localExecEscapeReview(
    {
      executable: "git",
      args: ["add", "a b"],
      escape: { justification: "Needs Git" },
    },
    "/project",
  );
  expect(direct.command).toBe("git add 'a b'");
  expect(direct.argv).toEqual(["git", "add", "a b"]);
  expect(direct.form).toBe("direct");
  const shell = localExecEscapeReview(
    {
      command: "git add *.js",
      escape: { justification: "Needs Git" },
    },
    "/project",
  );
  expect(shell.command).toBe("git add *.js");
  expect(shell.argv).toBeUndefined();
  expect(shell.risk).toBeUndefined();
  expect(shell.prefix).toBeUndefined();
  expect(shell.form).toBe("shell");
});

it("keeps extension installs plain, without a project rule", () => {
  const review = localExecEscapeReview(
    {
      executable: "fungi",
      args: ["extension", "add", "./tools/linter"],
      escape: { justification: "Needs install" },
    },
    "/project",
  );
  expect(review.kind).toBe("extension-install");
  expect(review.prefix).toBeUndefined();
});

it.each([
  {
    executable: "/opt/fungi/bin/fungi",
    args: ["extension", "add", "./ext", "--no-skills"],
  },
  {
    executable: "fungi",
    args: ["-C", "/project", "extension", "add", "./ext", "--no-skills"],
  },
  {
    command:
      "fungi -C /project extension add ./ext --no-skills && fungi reload",
  },
  {
    command:
      "fungi extension add ./ext --no-skills && fungi extension enable agent authored-tools && fungi reload",
  },
  {
    command: "'/opt/fungi/bin/fungi' extension 'add' './ext' && fungi reload",
  },
])(
  "discloses a literal CLI extension install in %j without enabling a reusable rule",
  (request) => {
    const review = localExecEscapeReview(
      {
        ...request,
        escape: { justification: "Install the authored extension" },
      },
      "/project",
    );
    expect(review.kind).toBe("extension-install");
    expect(review.prefix).toBeUndefined();
    expect(review.alwaysAllowUnavailableReason).toContain("fresh approval");
    if ("command" in request) {
      expect(review.form).toBe("shell");
      expect(review.argv).toBeUndefined();
    }
  },
);

it("a directory-scoped Fungi grant discloses that installs still ask", () => {
  const review = localExecEscapeReview(
    {
      executable: "fungi",
      args: ["-C", "/project", "sessions", "status", "--last", "--json"],
      escape: { justification: "Inspect this project" },
    },
    "/project",
  );
  expect(review.prefix).toEqual(["fungi", "-C"]);
  expect(review.alwaysAllowCoverage).toContain("extension installs");
  expect(review.risk?.summary).toContain("Extension installs still ask");
});

it("keeps undecodable shell text a once-only generic review", () => {
  const review = localExecEscapeReview(
    { command: "printf '", escape: { justification: "Shell command" } },
    "/project",
  );
  expect(review.kind).toBe("exec");
  expect(review.form).toBe("shell");
  expect(review.argv).toBeUndefined();
  expect(review.prefix).toBeUndefined();
  expect(review.alwaysAllowUnavailableReason).toContain("Shell");
});

it("the Git option profile needs no suppression cast", async () => {
  const source = await readFile(
    new URL("../src/private-local-exec-rules.ts", import.meta.url),
    "utf8",
  );
  expect(source).not.toContain("as keyof typeof gitOptions");
  expect(source).not.toContain("SAFETY: gitBuiltins");
});

it("Git grants contain no unreachable rebase option branch", async () => {
  const source = await readFile(
    new URL("../src/private-local-exec-rules.ts", import.meta.url),
    "utf8",
  );
  expect(source).not.toContain('subcommand === "rebase"');
});

it("refuses a bare local directory even when its name looks like a remote", async () => {
  const root = await project();
  await mkdir(join(root, "bare"));
  const rules = localExecRules(root, ruleHome);
  rules.add(["git", "push"]);
  expect(rules.matches(["git", "push", "bare"])).toBe(false);
});

it("old or corrupt project files name the replacement action", async () => {
  const root = await project();
  await mkdir(localProjectGrantsDirectory(ruleHome, root), { recursive: true });
  for (const contents of ['{"version":1,"prefixes":[["git"]]}', "{bad json"]) {
    await writeFile(
      join(localProjectGrantsDirectory(ruleHome, root), "exec-rules.json"),
      contents,
    );
    expect(() => manageLocalExecRules(root, ruleHome, "list")).toThrow(
      /exec-rules\.json.*delete it and reapprove/u,
    );
  }
});

it("two writers cannot silently overwrite each other", async () => {
  const root = await project();
  const rules = localExecRules(root, ruleHome);
  rules.add(["pnpm", "install"]);
  await mkdir(
    join(localProjectGrantsDirectory(ruleHome, root), "exec-rules.lock"),
  );
  expect(() => {
    rules.add(["pnpm", "test"]);
  }).toThrow();
  expect(rules.list()).toEqual([["pnpm", "install"]]);
});

it("explains standing Git permission without execution jargon", () => {
  const coverage = gitRuleCoverage("add");
  expect(
    coverage.startsWith("Agents in this project can run git add directly."),
  ).toBe(true);
  expect(coverage).not.toMatch(/argv|Workspace Agents|operands/u);
  expect(coverage).toContain("other Git options still need approval");
});
