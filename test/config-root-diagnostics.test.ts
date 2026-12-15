import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { z } from "zod";
import { capturePrivateLocalConfigRoot } from "../src/private-local-config-root.js";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { fungiAccountFetch } from "../src/private-fungi-account.js";
import { readLocalSchedulePage } from "../src/private-local-schedules.js";
import { createServiceStreamCapture } from "../src/private-local-service-log.js";

it("keeps account, schedule and stream failures in passed config A after HOME changes to B", async () => {
  const directory = await mkdtemp(join(tmpdir(), "local-helper-logs-"));
  const previous = process.env.HOME;
  const configRoot = Object.freeze({
    ...capturePrivateLocalConfigRoot(join(directory, "a")),
    logDirectory: join(directory, "operator-logs"),
  });
  try {
    process.env.HOME = configRoot.home;
    await createPrivateCredentialStore(configRoot.credentialPath).modify(
      "fungi",
      () =>
        Promise.resolve({
          type: "oauth",
          issuer: "https://hub.test",
          clientId: "fungi-device",
          access: "synthetic-expired",
          refresh: "synthetic-refresh",
          expires: 0,
        }),
    );
    const request = fungiAccountFetch("https://hub.test", {
      configRoot,
      credentialPath: configRoot.credentialPath,
      fetch: () => Promise.reject(new Error("synthetic-private-diagnostic")),
    });
    process.env.HOME = join(directory, "b");
    await expect(request("https://hub.test/api/v1/teams")).rejects.toThrow();
    const schedules = await readLocalSchedulePage(
      ["unavailable-agent"],
      () => Promise.reject(new Error("synthetic-private-diagnostic")),
      { invocationRoot: directory, limit: 1 },
      new AbortController().signal,
      configRoot,
    );
    expect(schedules.unavailable).toEqual([
      { agentId: "unavailable-agent", reason: "owner_unavailable" },
    ]);
    const capture = createServiceStreamCapture(
      join(directory, "missing-service"),
      configRoot,
    );
    expect(capture.failed()).toBe(true);
    capture.close();
    const text = await readFile(
      join(configRoot.logDirectory, "local.jsonl"),
      "utf8",
    );
    const schema = z.object({ operation: z.string() });
    expect(
      text
        .trim()
        .split("\n")
        .map((line) => schema.parse(JSON.parse(line)).operation),
    ).toEqual([
      "fungi-account.refresh",
      "schedule-directory.owner-unavailable",
      "service-stream.open",
    ]);
    expect(text).not.toContain("synthetic-private-diagnostic");
    expect(text).not.toContain("synthetic-refresh");
    await expect(
      readFile(join(directory, "b/.fungi/logs/local.jsonl")),
    ).rejects.toThrow();
    await expect(
      readFile(join(configRoot.home, ".fungi/logs/local.jsonl")),
    ).rejects.toThrow();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
