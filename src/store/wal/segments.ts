import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeJson, encodeJson } from '../../state/codec.ts';
import type { StateSnapshot } from '../../state/ledger-state.ts';
import type { FaultInjector } from './faults.ts';

/**
 * On-disk layout of a WAL store directory:
 *   wal-<startCommitSeq>.log      append-only segments (rotated after each snapshot)
 *   snapshot-<lastCommitSeq>.json full-state snapshots (written via tmp + fsync + rename)
 */
const SEG_RE = /^wal-(\d{12})\.log$/;
const SNAP_RE = /^snapshot-(\d{12})\.json$/;
const KEEP_SNAPSHOTS = 2;

const pad = (n: number): string => String(n).padStart(12, '0');

export const segmentName = (startCommitSeq: number): string => `wal-${pad(startCommitSeq)}.log`;

export interface SegmentInfo {
  readonly start: number;
  readonly path: string;
}

/** Segments sorted by starting commit sequence. */
export async function listSegments(dir: string): Promise<readonly SegmentInfo[]> {
  const names = await readdir(dir);
  return names
    .flatMap((n) => {
      const m = SEG_RE.exec(n);
      return m?.[1] ? [{ start: Number(m[1]), path: join(dir, n) }] : [];
    })
    .sort((a, b) => a.start - b.start);
}

/** Snapshot files sorted newest first. */
export async function listSnapshots(dir: string): Promise<readonly { seq: number; path: string }[]> {
  const names = await readdir(dir);
  return names
    .flatMap((n) => {
      const m = SNAP_RE.exec(n);
      return m?.[1] ? [{ seq: Number(m[1]), path: join(dir, n) }] : [];
    })
    .sort((a, b) => b.seq - a.seq);
}

/** fsync a directory so that renames/creates inside it are durable. */
export async function syncDir(dir: string): Promise<void> {
  const fh = await open(dir, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Remove leftover temp files from interrupted snapshot writes. */
export async function cleanupTemp(dir: string): Promise<void> {
  const names = await readdir(dir);
  await Promise.all(names.filter((n) => n.endsWith('.tmp')).map((n) => rm(join(dir, n), { force: true })));
}

/** Ensure the directory exists. */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

/** Atomically write a snapshot: tmp file -> fsync -> rename -> fsync dir; prune old snapshots. */
export async function writeSnapshot(
  dir: string,
  snap: StateSnapshot,
  faults: FaultInjector,
  fsync: boolean,
): Promise<void> {
  const final = join(dir, `snapshot-${pad(snap.lastCommitSeq)}.json`);
  const tmp = `${final}.tmp`;
  await writeFile(tmp, encodeJson(snap));
  if (fsync) {
    const fh = await open(tmp, 'r+');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  }
  faults.hit('snapshotBeforeRename');
  await rename(tmp, final);
  if (fsync) await syncDir(dir);
  faults.hit('snapshotAfterRename');
  const all = await listSnapshots(dir);
  await Promise.all(all.slice(KEEP_SNAPSHOTS).map((s) => rm(s.path, { force: true })));
}

/** Load the newest snapshot that parses; corrupt ones are skipped. */
export async function loadLatestSnapshot(dir: string): Promise<StateSnapshot | undefined> {
  for (const s of await listSnapshots(dir)) {
    try {
      const snap = decodeJson<StateSnapshot>(await readFile(s.path, 'utf8'));
      if (snap.lastCommitSeq === s.seq) return snap;
    } catch {
      // A corrupt snapshot is recoverable: fall back to an older one or to full replay.
      continue;
    }
  }
  return undefined;
}
