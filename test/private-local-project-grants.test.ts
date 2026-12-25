import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it } from "vitest";
import { openPrivateLocalRuntimeHost } from "../dist/private-local-runtime-host.js";
import { capturePrivateLocalConfigRoot } from "../src/private-local-config-root.js";
import {
  localExecRules,
  manageLocalExecRules,
} from "../src/private-local-exec-rules.js";

const areas: string[] = [];
afterEach(async () => {
  for (const area of areas.splice(0))
    await rm(area, { recursive: true, force: true });
});

async function folders() {
  const area = await mkdtemp(join(tmpdir(), "fungi-project-grants-"));
  areas.push(area);
  const project = join(area, "project");
  const home = join(area, "home");
  await mkdir(join(project, ".fungi"), { recursive: true });
  await mkdir(home);
  return { project, home };
}

it("gives a rules file that arrived with the project no authority", async () => {
  const { project, home } = await folders();
  await writeFile(
    join(project, ".fungi", "exec-rules.json"),
    JSON.stringify({
      version: 2,
      rules: [
        {
          id: "local_exec_rule_01926b3c4d5e7f8091a2b3c4d5e6f708",
          prefix: ["python3"],
        },
      ],
    }),
  );
  expect(localExecRules(project, home).matches(["python3", "x.py"])).toBe(
    false,
  );
  expect(manageLocalExecRules(project, home, "list")).toEqual([]);
});

it("keeps a person's rule for this project and no other", async () => {
  const first = await folders();
  const second = await folders();
  localExecRules(first.project, first.home).add(["pnpm", "install"]);
  expect(
    localExecRules(first.project, first.home).matches(["pnpm", "install"]),
  ).toBe(true);
  expect(
    localExecRules(second.project, first.home).matches(["pnpm", "install"]),
  ).toBe(false);
});

it("opens another computer's Full access Agent in Workspace, and keeps this computer's own", async () => {
  const author = await folders();
  const person = await folders();
  const project = author.project;
  const faux = fauxProvider({
    provider: "grants-proof",
    models: [{ id: "probe", name: "Grants proof" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const open = async (
    home: string,
    selection: { mode?: "full-access"; databasePath?: string },
  ) => {
    const host = await openPrivateLocalRuntimeHost(
      {
        invocationRoot: project,
        configRoot: capturePrivateLocalConfigRoot(home),
        providerId: "grants-proof",
        modelId: "probe",
        ...selection,
      },
      models,
    );
    const status = host.sandboxStatus();
    await host.close();
    return { databasePath: host.databasePath, status };
  };

  const made = await open(author.home, { mode: "full-access" });
  const { databasePath } = made;
  expect((await open(author.home, { databasePath })).status.mode).toBe(
    "full-access",
  );
  // The same store arrives on a computer that never gave it Full access.
  expect((await open(person.home, { databasePath })).status).toEqual({
    mode: "workspace",
    available: true,
    savedFullAccessIgnored: true,
  });
});
