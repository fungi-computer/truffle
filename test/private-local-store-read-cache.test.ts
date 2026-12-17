import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  createStoreReadCache,
  settledAfterMs,
  type FileStamp,
} from "../src/private-local-store-read-cache.js";

const areas: string[] = [];
afterEach(async () => {
  await Promise.all(
    areas.splice(0).map((area) => rm(area, { recursive: true, force: true })),
  );
});

async function store() {
  const area = await mkdtemp(join(tmpdir(), "fungi-store-read-cache-"));
  areas.push(area);
  const path = join(area, "agent.sqlite");
  const database = new DatabaseSync(path);
  database.exec(
    "CREATE TABLE flag (archived INTEGER NOT NULL); INSERT INTO flag VALUES (0)",
  );
  return { path, database };
}

/** A real SQLite read that counts how many times the store was opened. */
function archivedReader() {
  const reader = {
    opens: 0,
    read(path: string) {
      reader.opens += 1;
      const database = new DatabaseSync(path, { readOnly: true });
      try {
        return database.prepare("SELECT archived FROM flag").get()?.archived;
      } finally {
        database.close();
      }
    },
  };
  return reader;
}

const nowMs = 1_800_000_000_000;

/** A filesystem whose timestamps are too coarse to tell two commits apart. */
function frozenStamp(writtenAtMs: number) {
  const mtimeNs = BigInt(writtenAtMs) * 1_000_000n;
  const stamp: FileStamp = {
    dev: 1n,
    ino: 2n,
    size: 4096n,
    mtimeNs,
    ctimeNs: mtimeNs,
  };
  return (file: string) => (file.endsWith("-wal") ? undefined : stamp);
}

describe("store read cache", () => {
  it("rereads a commit that lands in the same timestamp tick as the one read", async () => {
    const { path, database } = await store();
    try {
      const reader = archivedReader();
      const cache = createStoreReadCache({
        capacity: 4,
        read: (file) => reader.read(file),
        stat: frozenStamp(nowMs - 5),
        now: () => nowMs,
      });
      expect(cache.read(path)).toBe(0);
      database.exec("UPDATE flag SET archived = 1");
      // Same size, mtime and ctime as before the commit: only the age tells.
      expect(cache.read(path)).toBe(1);
      database.exec("UPDATE flag SET archived = 0");
      expect(cache.read(path)).toBe(0);
    } finally {
      database.close();
    }
  });

  it("does not reopen SQLite for a store unchanged for longer than the margin", async () => {
    const { path, database } = await store();
    try {
      const reader = archivedReader();
      const cache = createStoreReadCache({
        capacity: 4,
        read: (file) => reader.read(file),
        stat: frozenStamp(nowMs - settledAfterMs - 1),
        now: () => nowMs,
      });
      expect(cache.read(path)).toBe(0);
      expect(cache.read(path)).toBe(0);
      expect(cache.read(path)).toBe(0);
      expect(reader.opens).toBe(1);
    } finally {
      database.close();
    }
  });

  it("rereads a store written just inside the margin, and caches it once it ages out", async () => {
    const { path, database } = await store();
    try {
      const reader = archivedReader();
      let now = nowMs;
      const cache = createStoreReadCache({
        capacity: 4,
        read: (file) => reader.read(file),
        stat: frozenStamp(nowMs - settledAfterMs + 1),
        now: () => now,
      });
      cache.read(path);
      cache.read(path);
      expect(reader.opens).toBe(2);
      now += 10;
      cache.read(path);
      cache.read(path);
      expect(reader.opens).toBe(3);
    } finally {
      database.close();
    }
  });

  it("treats a WAL written a moment ago as unsettled even when the main file is old", async () => {
    const { path, database } = await store();
    try {
      const reader = archivedReader();
      const old = frozenStamp(nowMs - 60_000)(path);
      const fresh = frozenStamp(nowMs - 5)(path);
      const cache = createStoreReadCache({
        capacity: 4,
        read: (file) => reader.read(file),
        stat: (file) => (file.endsWith("-wal") ? fresh : old),
        now: () => nowMs,
      });
      cache.read(path);
      cache.read(path);
      expect(reader.opens).toBe(2);
    } finally {
      database.close();
    }
  });

  it("keeps no more stores than its capacity", async () => {
    const first = await store();
    const second = await store();
    try {
      const reader = archivedReader();
      const cache = createStoreReadCache({
        capacity: 1,
        read: (file) => reader.read(file),
        stat: frozenStamp(nowMs - 60_000),
        now: () => nowMs,
      });
      cache.read(first.path);
      cache.read(second.path);
      cache.read(first.path);
      expect(reader.opens).toBe(3);
    } finally {
      first.database.close();
      second.database.close();
    }
  });
});
