import { createHash } from 'node:crypto';
import type { Command } from '../domain/commands.ts';
import { encodeJson } from './codec.ts';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** Stable SHA-256 of a command, used to detect idempotency-key reuse with a different payload. */
export function requestHash(cmd: Command): string {
  return createHash('sha256').update(encodeJson(canonical(cmd))).digest('hex').slice(0, 32);
}
