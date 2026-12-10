import { IoRedisStore } from './ioredis-adapter.ts';
import type { DistributedLock, KeyValueStore } from './kv.ts';
import { InMemoryRedis } from './memory-redis.ts';
import { KvLeaseLock } from './redis-lock.ts';

/** The Redis-role services the engine uses, plus which implementation is active. */
export interface RedisBackend {
  readonly kind: 'ioredis' | 'in-memory';
  readonly kv: KeyValueStore;
  readonly lock: DistributedLock;
  close(): Promise<void>;
}

/** ioredis when `REDIS_URL` is set, otherwise the in-memory implementation of the same interfaces. */
export async function createRedisBackend(env: NodeJS.ProcessEnv = process.env): Promise<RedisBackend> {
  const url = env['REDIS_URL'];
  if (url) {
    const kv = await IoRedisStore.connect(url);
    return { kind: 'ioredis', kv, lock: new KvLeaseLock(kv), close: () => kv.close() };
  }
  const mem = new InMemoryRedis();
  return { kind: 'in-memory', kv: mem, lock: mem, close: () => mem.close() };
}
