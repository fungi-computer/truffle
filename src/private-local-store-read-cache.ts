import { statSync } from "node:fs";

/**
 * How long a store's files must have sat unchanged before a read of them may
 * be kept. File timestamps advance once per kernel tick (up to 10 ms at
 * CONFIG_HZ=100) and some filesystems store coarser ones (2 s on FAT, 1 s on
 * ext3 and HFS+), and SQLite reuses a checkpointed WAL without growing it. A
 * commit in the same tick as the one we read can therefore leave the stamp
 * byte-identical. Git's "racily clean" index entries are the same hazard; 3 s
 * clears the coarsest timestamp plus a tick and clock jitter.
 */
export const settledAfterMs = 3_000;

/** What the filesystem says about one file; absent when it does not exist. */
export type FileStamp = Readonly<{
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}>;

function statFile(file: string): FileStamp | undefined {
  return statSync(file, { bigint: true, throwIfNoEntry: false });
}

/**
 * The files' identity stamp, and whether every one was last written long
 * enough before `takenAtMs` that an equal stamp later proves nothing was
 * written since. A store written a moment ago is "racily clean": read it again.
 */
function storeVersion(
  path: string,
  takenAtMs: number,
  stat: (file: string) => FileStamp | undefined,
) {
  const settledBefore = BigInt(takenAtMs - settledAfterMs) * 1_000_000n;
  let settled = true;
  const one = (file: string) => {
    const metadata = stat(file);
    if (metadata === undefined) return "-";
    if (metadata.mtimeNs > settledBefore) settled = false;
    return `${String(metadata.dev)}:${String(metadata.ino)}:${String(metadata.size)}:${String(metadata.mtimeNs)}:${String(metadata.ctimeNs)}`;
  };
  const stamp = `${one(path)}/${one(`${path}-wal`)}`;
  return { stamp, settled };
}

/**
 * Reads of one SQLite store file, kept while the store is provably unchanged
 * (same stamp, and last written at least `settledAfterMs` before it was
 * taken). `stat` and `now` are the only seams; the real ones are the defaults.
 */
export function createStoreReadCache<T>(options: {
  capacity: number;
  read: (path: string) => T;
  stat?: (file: string) => FileStamp | undefined;
  now?: () => number;
}) {
  const stat = options.stat ?? statFile;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Readonly<{ version: string; value: T }>>();
  return {
    read(path: string): T {
      // The stamp is taken before the read, so a write racing it misses next time.
      const { stamp, settled } = storeVersion(path, now(), stat);
      const cached = entries.get(path);
      if (cached?.version === stamp) return cached.value;
      const value = options.read(path);
      entries.delete(path);
      if (!settled) return value;
      entries.set(path, { version: stamp, value });
      if (entries.size > options.capacity) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      return value;
    },
  };
}
