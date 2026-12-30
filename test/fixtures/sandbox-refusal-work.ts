import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SandboxWrites } from "../../src/private-local-sandbox-refusal.js";

/**
 * Observe real representation/path/filesystem operations, not elapsed time.
 * All spies call through. Hold only the optional I/O deadline so it cannot hide
 * excess requests on a busy host; real filesystem promises still settle.
 */
export async function refusalWork<T>(
  writes: SandboxWrites,
  operation: () => Promise<T>,
) {
  const encoded = vi.spyOn(Buffer, "from");
  const decoded = vi.spyOn(Buffer.prototype, "toString");
  const parsed = vi.spyOn(String.prototype, "matchAll");
  const reasons = vi.spyOn(RegExp.prototype, "test");
  const prefixes = vi.spyOn(String.prototype, "startsWith");
  const resolved = vi.spyOn(path, "resolve");
  const stat = vi.spyOn(fsPromises, "lstat");
  const access = vi.spyOn(fsPromises, "access");
  const synchronous = [
    vi.spyOn(fs, "lstatSync"),
    vi.spyOn(fs, "statSync"),
    vi.spyOn(fs, "realpathSync"),
    vi.spyOn(fs, "accessSync"),
  ];
  const spies = [
    encoded,
    decoded,
    parsed,
    reasons,
    prefixes,
    resolved,
    stat,
    access,
    ...synchronous,
  ];
  const roots = [
    ...writes.granted,
    ...writes.guarded,
    ...writes.readOnlyFolder,
  ];
  const rootPrefixes = new Set(
    roots.map((root) => (root.endsWith(path.sep) ? root : root + path.sep)),
  );
  syncBuiltinESMExports();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const result = await operation();
    const encodingCalls: readonly (readonly unknown[])[] = encoded.mock.calls;
    const grammarLines = parsed.mock.calls.flatMap(([pattern], index) =>
      pattern.source.includes("‘") ? [String(parsed.mock.contexts[index])] : [],
    );
    return {
      result,
      encodedUnits: encodingCalls.map(
        ([value]) => z.string().parse(value).length,
      ),
      decodedBytes: decoded.mock.contexts
        .filter((buffer) => Buffer.isBuffer(buffer))
        .map((buffer) => buffer.length),
      grammarLines: grammarLines.length,
      grammarUnits: parsed.mock.contexts.reduce<number>(
        (sum, line) => sum + String(line).length,
        0,
      ),
      reasonChecks: reasons.mock.contexts.filter(
        (pattern) =>
          pattern instanceof RegExp && pattern.source.includes("EROFS"),
      ).length,
      resolvedNames: resolved.mock.calls.map((args) => args[1]),
      folderComparisons: prefixes.mock.calls.filter(([prefix]) =>
        rootPrefixes.has(prefix),
      ).length,
      fileRequests: stat.mock.calls.length + access.mock.calls.length,
      synchronousRequests: synchronous.reduce(
        (sum, spy) => sum + spy.mock.calls.length,
        0,
      ),
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
    vi.useRealTimers();
  }
}

export function expectNoPathWork(
  work: Awaited<ReturnType<typeof refusalWork>>,
) {
  expect(work.resolvedNames).toEqual([]);
  expect(work.folderComparisons).toBe(0);
  expect(work.fileRequests).toBe(0);
  expect(work.synchronousRequests).toBe(0);
}
