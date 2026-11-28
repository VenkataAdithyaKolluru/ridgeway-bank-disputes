// Short-lived counters and caches (spec 6.2 Redis): rate limits, token budgets, result cache.
export interface KeyValue {
  incrBy(key: string, by: number, ttlSeconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export function memoryKv(now: () => number = Date.now): KeyValue {
  const m = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = m.get(k);
    if (e && e.exp <= now()) { m.delete(k); return undefined; }
    return e;
  };
  return {
    async incrBy(k, by, ttl) {
      const e = live(k);
      const v = Number(e?.v ?? 0) + by;
      m.set(k, { v: String(v), exp: e?.exp ?? now() + ttl * 1000 });
      return v;
    },
    async get(k) { return live(k)?.v ?? null; },
    async set(k, v, ttl) { m.set(k, { v, exp: now() + ttl * 1000 }); },
  };
}

export async function redisKv(url: string): Promise<KeyValue> {
  const { Redis } = await import('ioredis');
  const r = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 2 });
  return {
    async incrBy(k, by, ttl) {
      const res = await r.multi().incrby(k, by).expire(k, ttl, 'NX').exec();
      return Number(res?.[0]?.[1] ?? 0);
    },
    get: (k) => r.get(k),
    async set(k, v, ttl) { await r.set(k, v, 'EX', ttl); },
  };
}
