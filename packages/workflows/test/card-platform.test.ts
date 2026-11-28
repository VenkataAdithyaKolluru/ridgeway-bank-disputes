import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { loadConfig, createLogger } from '@rw/core';
import { Store, connect } from '@rw/db';
import { connectorStatus, createCrmSink, createExternalNotifier, httpCardPlatform, rateLimited, type CardPlatform } from '../src/index.ts';

describe('Card platform rate limit (brief: 10 requests a second, spec 14)', () => {
  it('never exceeds the configured rate in any one-second window and serves every request', async () => {
    let t = 0;
    const calls: number[] = [];
    const inner: CardPlatform = { lookup: async () => { calls.push(t); return null; } };
    const limited = rateLimited(inner, 10, () => t, async (ms) => { t += ms; });
    await Promise.all(Array.from({ length: 35 }, (_, i) => limited.lookup(`txn_${i}`, 'tok_AAAABBBBCCCCDDDD0001')));
    expect(calls).toHaveLength(35);
    for (const start of calls) expect(calls.filter((c) => c >= start && c < start + 1000).length).toBeLessThanOrEqual(10);
    expect(limited.pending()).toBe(0);
  });
});

describe('External HTTP connectors (ADR-024)', () => {
  it('dispatches CRM summaries, card lookups, channel webhooks and portal staging notices without leaking PANs', async () => {
    const received: { path: string; body: Record<string, unknown> }[] = [];
    const srv = createServer((req, res) => {
      if (req.url?.startsWith('/transactions/txn_LIVE1')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          transactionId: 'txn_LIVE1', cardToken: 'tok_AAAABBBBCCCCDDDD0001', customerRef: 'cust_001',
          network: 'NETWORK_A', tradingName: 'Live Merchant', descriptorOnStatement: 'LIVE MERCH',
          location: 'Mumbai', transactionDate: '2026-11-01', amountMinor: 12000, currency: 'INR', mcc: '5411',
        }));
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += String(c); });
      req.on('end', () => { received.push({ path: req.url ?? '/', body: JSON.parse(raw) as Record<string, unknown> }); res.end('{"ok":true}'); });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const cfg = loadConfig({
        APPROVAL_TOKEN_SECRET: 'x'.repeat(32),
        CRM_WEBHOOK_URL: `${base}/crm`,
        CARD_PLATFORM_URL: base,
        TELEPHONY_WEBHOOK_URL: `${base}/telephony`,
        MOBILE_APP_WEBHOOK_URL: `${base}/mobile`,
        NETWORK_PORTAL_WEBHOOK_URL: `${base}/portal`,
      });
      expect(connectorStatus(cfg)).toMatchObject({ crm: 'webhook', cardPlatform: 'http', telephony: 'webhook', mobileApp: 'webhook', networkPortal: 'webhook' });

      const sql = await connect({});
      const store = new Store(sql);
      try {
        const log = createLogger(() => {});
        const now = () => '2026-11-26T10:00:00.000Z';

        const crm = createCrmSink(store, cfg, now, log);
        await crm.pushSummary('D-20261126-K11111', { status: 'awaiting_h2', pendingGate: 'H2' });
        await expect(crm.pushSummary('D-20261126-K11111', { pan: '4111 1111 1111 1111' })).resolves.toBeUndefined(); // blocked cleanly inside sink without throwing

        const cp = httpCardPlatform(base);
        const txn = await cp.lookup('txn_LIVE1', 'tok_AAAABBBBCCCCDDDD0001');
        expect(txn?.tradingName).toBe('Live Merchant');

        const notifier = createExternalNotifier(store, cfg, now, log);
        await notifier.notifyChannel('phone', { kind: 'case.created', caseId: 'D-20261126-K11111', status: 'awaiting_h1' });
        await notifier.notifyChannel('app', { kind: 'letter.sent', caseId: 'D-20261126-K11111', status: 'closed' });
        await notifier.notifyPortalStaged({ batchId: 'NETWORK_A-2026-11-26', fileKey: 'filing/NETWORK_A-2026-11-26.csv', itemCount: 2 });

        expect(received.map((r) => r.path)).toEqual(['/crm', '/telephony', '/mobile', '/portal']);
        expect(received[3]!.body.uploadMode).toBe('manual_portal_upload_required');
      } finally {
        await sql.close();
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
