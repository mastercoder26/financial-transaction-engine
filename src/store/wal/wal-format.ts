import { crc32 } from 'node:zlib';
import { CorruptStateError } from '../../domain/errors.ts';
import { decodeJson, encodeJson } from '../../state/codec.ts';
import type { CommitRecord } from '../../state/commit.ts';

/**
 * WAL frame: [u32 payloadLen][u32 crc32(commitSeq||payload)][f64 commitSeq][payload JSON].
 * The CRC detects torn/partial writes; recovery truncates at the first bad frame.
 */
export const HEADER_BYTES = 16;
const MAX_PAYLOAD = 64 * 1024 * 1024;

/** Encode one commit record as a WAL frame. */
export function encodeFrame(record: CommitRecord): Buffer {
  const payload = Buffer.from(encodeJson(record), 'utf8');
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  frame.writeDoubleLE(record.commitSeq, 8);
  payload.copy(frame, HEADER_BYTES);
  frame.writeUInt32LE(crc32(frame.subarray(8)), 4);
  return frame;
}

/** Result of scanning a segment. */
export interface SegmentScan {
  readonly records: readonly CommitRecord[];
  /** Bytes forming complete, checksum-valid frames. */
  readonly validBytes: number;
  readonly totalBytes: number;
  /** Frames skipped without JSON decoding because commitSeq <= skipThrough. */
  readonly skipped: number;
}

/**
 * Scan frames from a buffer. Stops at the first incomplete or checksum-invalid frame
 * (torn tail). Frames with commitSeq <= `skipThrough` are verified but not decoded.
 */
export function scanFrames(buf: Buffer, skipThrough = 0): SegmentScan {
  const records: CommitRecord[] = [];
  let off = 0;
  let skipped = 0;
  while (off + HEADER_BYTES <= buf.length) {
    const len = buf.readUInt32LE(off);
    if (len > MAX_PAYLOAD || off + HEADER_BYTES + len > buf.length) break;
    const crc = buf.readUInt32LE(off + 4);
    if (crc32(buf.subarray(off + 8, off + HEADER_BYTES + len)) !== crc) break;
    const commitSeq = buf.readDoubleLE(off + 8);
    if (commitSeq <= skipThrough) {
      skipped += 1;
    } else {
      const rec = decodeJson<CommitRecord>(buf.toString('utf8', off + HEADER_BYTES, off + HEADER_BYTES + len));
      if (rec.commitSeq !== commitSeq) throw new CorruptStateError(`frame header/payload commitSeq mismatch at ${off}`);
      records.push(rec);
    }
    off += HEADER_BYTES + len;
  }
  return { records, validBytes: off, totalBytes: buf.length, skipped };
}
