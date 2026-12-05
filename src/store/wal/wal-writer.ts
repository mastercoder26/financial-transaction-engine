import type { FileHandle } from 'node:fs/promises';
import { SimulatedCrashError, StoreCrashedError } from '../../domain/errors.ts';
import type { CommitRecord } from '../../state/commit.ts';
import type { CrashMode, FaultInjector } from './faults.ts';
import { encodeFrame } from './wal-format.ts';

/** Item queued for group commit; `meta` is opaque data handed back to `onDurable`. */
export interface WalItem<M> {
  readonly record: CommitRecord;
  readonly meta: M;
}

interface Pending<M> extends WalItem<M> {
  readonly frame: Buffer;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

export interface WalWriterOptions<M> {
  readonly fsync: boolean;
  readonly faults: FaultInjector;
  readonly crashMode: CrashMode;
  /** Called synchronously, in order, after a batch is durable and before callers are acknowledged. */
  readonly onDurable: (items: readonly WalItem<M>[]) => void;
  /** Awaited after each batch inside the flush loop (snapshots, segment rotation). */
  readonly afterBatch: () => Promise<void>;
}

/** Counters describing group-commit behaviour. */
export interface WalStats {
  readonly batches: number;
  readonly records: number;
  readonly bytes: number;
}

/**
 * Append-only WAL writer with group commit: while one write+fsync is in flight, new
 * records accumulate and are flushed together by the next iteration (one fsync per batch).
 * Any failure (including a simulated crash) is fail-stop: the writer is dead and every
 * unacknowledged caller is rejected with `StoreCrashedError`.
 */
export class WalWriter<M> {
  private queue: Pending<M>[] = [];
  private inflight: Pending<M>[] = [];
  private flushing: Promise<void> | undefined;
  private deadError: StoreCrashedError | undefined;
  private written: number;
  private durable: number;
  private stats = { batches: 0, records: 0, bytes: 0 };

  constructor(
    private fh: FileHandle,
    offset: number,
    private readonly opts: WalWriterOptions<M>,
  ) {
    this.written = offset;
    this.durable = offset;
  }

  get dead(): StoreCrashedError | undefined {
    return this.deadError;
  }

  get counters(): WalStats {
    return { ...this.stats };
  }

  /** Queue a record; resolves once it is durable and applied. */
  append(record: CommitRecord, meta: M): Promise<void> {
    if (this.deadError) return Promise.reject(this.deadError);
    return new Promise<void>((resolve, reject) => {
      this.queue = [...this.queue, { record, meta, frame: encodeFrame(record), resolve, reject }];
      if (!this.flushing) this.flushing = this.flushLoop();
    });
  }

  /** Replace the active segment file (called from `afterBatch`, so no write is in flight). */
  async switchFile(fh: FileHandle): Promise<void> {
    await this.fh.close();
    this.fh = fh;
    this.written = 0;
    this.durable = 0;
  }

  /** Wait for queued records to flush, then close the file. */
  async close(): Promise<void> {
    if (this.flushing) await this.flushing;
    if (!this.deadError) {
      this.deadError = new StoreCrashedError('wal closed');
      await this.fh.close();
    }
  }

  private async flushLoop(): Promise<void> {
    try {
      while (this.queue.length > 0 && !this.deadError) {
        this.inflight = this.queue;
        this.queue = [];
        await this.flushBatch(this.inflight);
        this.inflight = [];
        await this.opts.afterBatch();
      }
    } catch (err) {
      await this.die(err);
    } finally {
      this.flushing = undefined;
    }
  }

  private async flushBatch(batch: readonly Pending<M>[]): Promise<void> {
    const { faults } = this.opts;
    faults.hit('beforeWalWrite');
    const buf = batch.length === 1 && batch[0] ? batch[0].frame : Buffer.concat(batch.map((p) => p.frame));
    const torn = faults.tornPrefix(buf.length);
    if (torn !== undefined) {
      await this.fh.write(buf, 0, torn, this.written);
      this.written += torn;
      throw new SimulatedCrashError('tornWalWrite');
    }
    await this.fh.write(buf, 0, buf.length, this.written);
    this.written += buf.length;
    faults.hit('afterWalWriteBeforeFsync');
    if (this.opts.fsync) await this.fh.datasync();
    this.durable = this.written;
    faults.hit('afterFsyncBeforeApply');
    this.opts.onDurable(batch);
    this.stats = {
      batches: this.stats.batches + 1,
      records: this.stats.records + batch.length,
      bytes: this.stats.bytes + buf.length,
    };
    batch.forEach((p) => p.resolve());
  }

  private async die(cause: unknown): Promise<void> {
    const message = cause instanceof Error ? cause.message : String(cause);
    this.deadError = new StoreCrashedError(`wal writer stopped: ${message}`);
    const victims = [...this.inflight, ...this.queue];
    this.inflight = [];
    this.queue = [];
    victims.forEach((p) => p.reject(this.deadError as StoreCrashedError));
    if (this.opts.crashMode === 'power' && this.written > this.durable) {
      const keep = this.opts.faults.powerLossKeep(this.written - this.durable);
      await this.fh.truncate(this.durable + keep);
    }
    await this.fh.close();
  }
}
