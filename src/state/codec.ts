/**
 * JSON codec that round-trips `bigint` losslessly as `{"$n":"<digits>"}`.
 * Used for WAL records, snapshots and SQL event payloads.
 */

const BIGINT_TAG = '$n';

function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? { [BIGINT_TAG]: value.toString() } : value;
}

function reviver(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === BIGINT_TAG) {
      const digits = (value as Record<string, unknown>)[BIGINT_TAG];
      if (typeof digits === 'string' && /^-?\d+$/.test(digits)) return BigInt(digits);
    }
  }
  return value;
}

/** Serialize a value (may contain bigint) to JSON text. */
export function encodeJson(value: unknown): string {
  return JSON.stringify(value, replacer);
}

/** Parse JSON text produced by `encodeJson`. */
export function decodeJson<T>(text: string): T {
  return JSON.parse(text, reviver) as T;
}
