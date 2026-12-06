import type { KeyValueStore } from './kv.ts';

const COMPARE_AND_DELETE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

interface RedisClient {
  get(key: string): Promise<string | null>;
  set(...args: (string | number)[]): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
}

/** `KeyValueStore` backed by a real Redis server via ioredis (loaded lazily; only used when REDIS_URL is set). */
export class IoRedisStore implements KeyValueStore {
  private constructor(private readonly client: RedisClient) {}

  static async connect(url: string): Promise<IoRedisStore> {
    const mod = await import('ioredis');
    const client = new mod.Redis(url, { lazyConnect: false, maxRetriesPerRequest: 2 }) as unknown as RedisClient;
    return new IoRedisStore(client);
  }

  get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    await (ttlMs === undefined ? this.client.set(key, value) : this.client.set(key, value, 'PX', ttlMs));
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    return (await this.client.set(key, value, 'PX', ttlMs, 'NX')) === 'OK';
  }

  async deleteIfEquals(key: string, value: string): Promise<boolean> {
    return Number(await this.client.eval(COMPARE_AND_DELETE, 1, key, value)) === 1;
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}
