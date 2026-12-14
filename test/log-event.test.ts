import { z } from "zod";
import { capturePrivateLocalConfigRoot } from "../src/private-local-config-root.js";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ShiitakeError } from "@fungi.computer/session-wire";
import {
  createLocalFailureLogger,
  localFailureMetadata,
  logEvent,
} from "../src/log-event.js";
import {
  createServiceLogLifecycle,
  encodeServiceLogRecord,
} from "../src/private-local-service-log.js";

afterEach(() => vi.restoreAllMocks());

const marker = "synthetic-private-cause-marker";
const nested = new Error(`Nested I/O failure ${marker}`);
const failure = new Error(`Operation failed ${marker}`, { cause: nested });

it.each([failure, marker])(
  "Local diagnostics stay private and never print to stderr (case %#)",
  (cause) => {
    const root = mkdtempSync(join(tmpdir(), "local-log-"));
    const path = join(root, "logs", "local.jsonl");
    const report = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      expect(logEvent("fixture.read", cause, path)).toBe(true);
      expect(report).not.toHaveBeenCalled();
      const line = readFileSync(path, "utf8");
      expect(JSON.parse(line)).toMatchObject({ operation: "fixture.read" });
      expect(line).not.toContain(marker);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("logs a recorder failure's typed cause, not its session content", () => {
  const privateText = "private session content";
  const native = Object.assign(new Error(privateText), {
    code: "ERR_SQLITE_ERROR",
    errcode: 5,
  });
  const store = new ShiitakeError(
    "store",
    "rejected",
    "Native Session store operation failed",
    undefined,
    native,
  );
  const rejected = new ShiitakeError(
    "runtime",
    "rejected",
    "Mule rejected the durable command run",
    undefined,
    {
      _tag: "MuleError",
      phase: "listener",
      message: privateText,
      cause: store,
    },
  );
  const metadata = localFailureMetadata("service.request", rejected);
  expect(metadata).toMatchObject({
    failureKind: "Error",
    recorderCause: "store:rejected",
    sqliteCause: "busy",
  });
  expect(JSON.stringify(metadata)).not.toContain(privateText);
  const line = encodeServiceLogRecord({
    source: "local-service",
    timestamp: "2026-10-30T19:07:11.000Z",
    pid: 42,
    version: "test",
    event: "failure",
    failure: metadata,
  });
  expect(JSON.parse(line)).toMatchObject({
    event: "failure",
    failure: { recorderCause: "store:rejected", sqliteCause: "busy" },
  });
  expect(line).not.toContain(privateText);

  const conflict = new ShiitakeError("store", "conflict", privateText);
  const retry = new ShiitakeError(
    "runtime",
    "rejected",
    "Mule rejected the durable command run",
    undefined,
    {
      _tag: "MuleError",
      phase: "listener",
      message: privateText,
      cause: conflict,
    },
  );
  expect(localFailureMetadata("service.request", retry)).toMatchObject({
    recorderCause: "store:conflict",
  });
  expect(
    JSON.stringify(localFailureMetadata("service.request", retry)),
  ).not.toContain(privateText);
});

it("names the failure by tag or code and never by its message", () => {
  const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
  const refused = Object.assign(new Error(`connect failed with ${secret}`), {
    code: "ECONNRESET",
  });
  class ProviderTimeout extends Error {
    public override readonly name = "ProviderTimeout";
  }
  const hostile = Object.assign(new Error("x"), { code: `bad ${secret}` });
  const store = new ShiitakeError("store", "rejected", `text ${secret}`);

  expect(localFailureMetadata("service.request", refused)).toMatchObject({
    failureKind: "Error",
    failureTag: "ECONNRESET",
  });
  expect(
    localFailureMetadata("service.request", new ProviderTimeout(secret)),
  ).toMatchObject({ failureTag: "ProviderTimeout" });
  expect(localFailureMetadata("service.request", store)).toMatchObject({
    failureTag: "store:rejected",
  });
  // A plain Error, a non-Error and a code outside the closed charset carry no
  // tag at all, so no message text can reach the record.
  for (const cause of [new Error(secret), secret, hostile])
    expect(localFailureMetadata("service.request", cause)).not.toHaveProperty(
      "failureTag",
    );
  for (const cause of [refused, store, hostile]) {
    expect(JSON.stringify(localFailureMetadata("op", cause))).not.toContain(
      secret,
    );
    const line = encodeServiceLogRecord({
      source: "local-service",
      timestamp: "2026-11-19T10:00:00.000Z",
      pid: 1,
      version: "test",
      event: "failure",
      failure: localFailureMetadata("op", cause),
    });
    expect(line).not.toContain(secret);
  }
});

it("binds diagnostics to captured config A, not later ambient HOME B", () => {
  const temporary = mkdtempSync(join(tmpdir(), "local-log-config-"));
  const previous = process.env.HOME;
  try {
    const captured = capturePrivateLocalConfigRoot(join(temporary, "a"));
    const config = Object.freeze({
      ...captured,
      logDirectory: join(captured.home, "operator-logs"),
    });
    const record = createLocalFailureLogger(config);
    process.env.HOME = join(temporary, "b");
    expect(
      record("fixture.config-root", new Error("synthetic-private-key")),
    ).toBe(true);
    const lifecycle = createServiceLogLifecycle({
      directory: config.serviceDirectory,
      pid: process.pid,
      version: "fixture",
      reportFailure: record,
      openWriter: () => {
        throw new Error("synthetic-private-log-sink");
      },
      readMemory: () => {
        throw new Error("A failed sink must not read memory");
      },
    });
    expect(lifecycle.getStatus()).toMatchObject({
      state: "failed",
      code: "sink-open-failed",
    });
    lifecycle.close();
    const text = readFileSync(join(config.logDirectory, "local.jsonl"), "utf8");
    const schema = z.object({ operation: z.string() });
    const records = text
      .trim()
      .split("\n")
      .map((line) => schema.parse(JSON.parse(line)));
    expect(records.map((record) => record.operation)).toEqual([
      "fixture.config-root",
      "service-log.open",
    ]);
    expect(text).not.toContain("synthetic-private-log-sink");
    expect(text).not.toContain("synthetic-private-key");
    expect(() =>
      readFileSync(join(captured.logDirectory, "local.jsonl")),
    ).toThrow();
    expect(() =>
      readFileSync(join(temporary, "b/.fungi/logs/local.jsonl")),
    ).toThrow();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    rmSync(temporary, { recursive: true, force: true });
  }
});
