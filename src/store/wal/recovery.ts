import { readFile, truncate } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { CorruptStateError } from '../../domain/errors.ts';
import type { CommitRecord } from '../../state/commit.ts';
import { LedgerState, type StateSnapshot } from '../../state/ledger-state.ts';
import { listSegments, loadLatestSnapshot, type SegmentInfo } from './segments.ts';
import { scanFrames } from './wal-format.ts';

/** Outcome of reading a WAL directory back into memory. */
export interface RecoveryResult {
  readonly state: LedgerState;
  readonly snapshotCommitSeq: number;
  readonly recordsReplayed: number;
  readonly framesSkipped: number;
  readonly tornBytes: number;
  readonly lastSegment: SegmentInfo | undefined;
  readonly lastSegmentBytes: number;
  readonly elapsedMs: number;
}

export interface RecoveryOptions {
  /** Start from the newest valid snapshot (default true). False = full replay from the log. */
  readonly useSnapshot?: boolean;
  /** Physically truncate a torn tail (only the live store should do this). */
  readonly repair?: boolean;
}

/** Segments that may contain commits after `afterSeq`. */
function relevantSegments(segs: readonly SegmentInfo[], afterSeq: number): readonly SegmentInfo[] {
  return segs.filter((_s, i) => {
    const next = segs[i + 1];
    return next === undefined || next.start > afterSeq + 1;
  });
}

/**
 * Rebuild state from disk: newest snapshot (optional) + replay of later WAL frames.
 * A torn tail is tolerated only in the last segment; corruption elsewhere is fatal.
 */
export async function recover(dir: string, opts: RecoveryOptions = {}): Promise<RecoveryResult> {
  const t0 = performance.now();
  const snapshot: StateSnapshot | undefined = opts.useSnapshot === false ? undefined : await loadLatestSnapshot(dir);
  const base = snapshot?.lastCommitSeq ?? 0;
  const segs = await listSegments(dir);
  const toRead = relevantSegments(segs, base);
  const state = LedgerState.from(snapshot);
  let replayed = 0;
  let skipped = 0;
  let tornBytes = 0;
  let lastBytes = 0;
  for (const [i, seg] of toRead.entries()) {
    const buf = await readFile(seg.path);
    const scan = scanFrames(buf, base);
    const isLast = i === toRead.length - 1;
    if (scan.validBytes !== scan.totalBytes) {
      if (!isLast) throw new CorruptStateError(`corrupt frame inside non-final segment ${seg.path}`);
      tornBytes = scan.totalBytes - scan.validBytes;
      if (opts.repair) await truncate(seg.path, scan.validBytes);
    }
    lastBytes = scan.validBytes;
    scan.records.forEach((r: CommitRecord) => state.applyRecord(r));
    replayed += scan.records.length;
    skipped += scan.skipped;
  }
  return {
    state,
    snapshotCommitSeq: base,
    recordsReplayed: replayed,
    framesSkipped: skipped,
    tornBytes,
    lastSegment: segs[segs.length - 1],
    lastSegmentBytes: segs.length && toRead.length ? lastBytes : 0,
    elapsedMs: performance.now() - t0,
  };
}

/** Read every commit record in the log (no snapshot), for audits and replay checks. */
export async function readAllCommits(dir: string): Promise<readonly CommitRecord[]> {
  const segs = await listSegments(dir);
  const out: CommitRecord[] = [];
  for (const seg of segs) out.push(...scanFrames(await readFile(seg.path)).records);
  return out;
}
