import { SimulatedCrashError } from '../../domain/errors.ts';

/** Places in the WAL commit path where a crash can be injected. */
export type CrashPoint =
  | 'beforeWalWrite'
  | 'tornWalWrite'
  | 'afterWalWriteBeforeFsync'
  | 'afterFsyncBeforeApply'
  | 'midApply'
  | 'snapshotBeforeRename'
  | 'snapshotAfterRename';

export const CRASH_POINTS: readonly CrashPoint[] = [
  'beforeWalWrite',
  'tornWalWrite',
  'afterWalWriteBeforeFsync',
  'afterFsyncBeforeApply',
  'midApply',
  'snapshotBeforeRename',
  'snapshotAfterRename',
];

/**
 * Crash semantics. `process`: bytes already written survive (OS page cache).
 * `power`: only fsynced bytes survive, plus a random torn prefix of the unsynced tail.
 */
export type CrashMode = 'process' | 'power';

/** Fault-injection hook consulted by the WAL writer and store. */
export interface FaultInjector {
  /** Throws `SimulatedCrashError` when the configured crash triggers at `point`. */
  hit(point: CrashPoint): void;
  /** For `tornWalWrite`: number of bytes of a `total`-byte write to persist before crashing, or undefined. */
  tornPrefix(total: number): number | undefined;
  /** Number of unsynced tail bytes to keep on a power-loss crash. */
  powerLossKeep(unsynced: number): number;
}

export const NO_FAULTS: FaultInjector = {
  hit: () => undefined,
  tornPrefix: () => undefined,
  powerLossKeep: () => 0,
};

/** A single planned crash: trigger on the `nth` (1-based) hit of `point`. */
export interface CrashPlan {
  readonly point: CrashPoint;
  readonly nth: number;
}

/** Fault injector that crashes once according to `plan`, using `random` for torn lengths. */
export function plannedCrash(plan: CrashPlan, random: () => number): FaultInjector & { readonly fired: () => boolean } {
  let hits = 0;
  let fired = false;
  const trigger = (): boolean => {
    if (fired) return false;
    hits += 1;
    if (hits < plan.nth) return false;
    fired = true;
    return true;
  };
  return {
    hit(point) {
      if (point === plan.point && point !== 'tornWalWrite' && trigger()) throw new SimulatedCrashError(point);
    },
    tornPrefix(total) {
      if (plan.point !== 'tornWalWrite' || total < 2 || !trigger()) return undefined;
      return 1 + Math.floor(random() * (total - 1));
    },
    powerLossKeep: (unsynced) => Math.floor(random() * (unsynced + 1)),
    fired: () => fired,
  };
}
