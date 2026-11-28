import type { MerchantDescriptor } from '@rw/core';

// Vendor card platform (brief: transaction lookup limited to 10 requests a second). The model never
// calls it. Lookups happen only on a warehouse-snapshot miss and pass through a rate-limited queue.

export interface CardPlatform {
  lookup(transactionId: string, cardToken: string): Promise<(MerchantDescriptor & { cardToken: string; customerRef: string }) | null>;
}

/** Token-bucket queue that never exceeds `maxRps` calls in any one-second window. */
export function rateLimited(inner: CardPlatform, maxRps: number, now: () => number = Date.now, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): CardPlatform & { pending(): number } {
  const stamps: number[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  const slot = async () => {
    for (;;) {
      const t = now();
      while (stamps.length && t - stamps[0]! >= 1000) stamps.shift();
      if (stamps.length < maxRps) { stamps.push(t); return; }
      await sleep(1000 - (t - stamps[0]!) + 1);
    }
  };
  return {
    pending: () => waiting,
    lookup(transactionId, cardToken) {
      waiting++;
      const p = chain.then(slot).then(() => inner.lookup(transactionId, cardToken)).finally(() => waiting--);
      chain = p.catch(() => undefined);
      return p;
    },
  };
}

/** Simulated vendor platform for local development, backed by synthetic fixtures. */
export function simulatedCardPlatform(rows: (MerchantDescriptor & { cardToken: string; customerRef: string })[]): CardPlatform & { calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    async lookup(transactionId, cardToken) {
      calls.push(Date.now());
      return rows.find((r) => r.transactionId === transactionId && r.cardToken === cardToken) ?? null;
    },
  };
}
