import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Store, connect, type Sql } from '../src/index.ts';
import { analyst, lead, newCase } from '../../core/test/helpers.ts';

let sql: Sql;
let store: Store;
const pans: string[] = [];

beforeAll(async () => {
  sql = await connect({});
  store = new Store(sql, (w) => pans.push(w));
});
afterAll(async () => sql.close());

describe('PostgreSQL store (PGlite)', () => {
  it('enforces queue row-level security for analysts and allows leads (spec 8.2)', async () => {
    await store.insertCase(newCase({ id: 'D-Q1', queue: 'Q1' }));
    await store.insertCase(newCase({ id: 'D-Q2', queue: 'Q2' }));
    const mine = await store.listCases(analyst);
    expect(mine.map((c) => c.id)).toEqual(['D-Q1']);
    expect(await store.getCase('D-Q2', analyst)).toBeNull();
    expect((await store.listCases(lead)).length).toBe(2);
  });

  it('rejects writes from an analyst-scoped session (WITH CHECK)', async () => {
    await expect(
      sql.tx(async (q) => {
        await q.query(`SELECT set_config('app.all_queues','off',true), set_config('app.queues','Q1',true)`);
        await q.exec('SET LOCAL ROLE rw_app');
        await q.query(`UPDATE cases SET status='closed' WHERE id='D-Q1'`);
        const r = await q.query<{ status: string }>(`SELECT status FROM cases WHERE id='D-Q1'`);
        if (r.rows[0]?.status === 'closed') throw new Error('write allowed');
        throw new Error('blocked');
      }),
    ).rejects.toThrow(/blocked|row-level security/);
  });

  it('uses optimistic concurrency on case saves', async () => {
    const c = (await store.getCase('D-Q1'))!;
    await store.saveCase({ ...c, version: 2 }, 1);
    await expect(store.saveCase({ ...c, version: 2 }, 1)).rejects.toThrow(/Concurrent/);
  });

  it('commits case creation and transitions atomically with their audit events', async () => {
    const created = newCase({ id: 'D-ATOMIC' });
    const invalidAudit = { caseId: created.id, actorId: 'system:workflow', actorKind: 'system' as const, type: 'case.created', payload: {}, at: 'not-a-timestamp' };
    await expect(store.insertCaseAndAudit(created, [invalidAudit], [{ type: 'run_categoriser' }])).rejects.toThrow();
    expect(await store.getCase(created.id)).toBeNull();
    expect(await store.claimWorkflowEffect(created.updatedAt, created.id)).toBeNull();

    await store.insertCase(created);
    const changed = { ...created, version: created.version + 1, status: 'closed' as const };
    await expect(store.saveCaseAndAudit(changed, created.version, [invalidAudit], [{ type: 'run_categoriser' }])).rejects.toThrow();
    expect((await store.getCase(created.id))?.version).toBe(created.version);
    expect(await store.claimWorkflowEffect(created.updatedAt, created.id)).toBeNull();
  });

  it('serializes active effects, retries with backoff, and lets independent work proceed', async () => {
    const c = newCase({ id: 'D-EFFECT' });
    await store.insertCaseAndAudit(c, [], [{ type: 'run_categoriser' }, { type: 'crm_summary' }]);
    const first = await store.claimWorkflowEffect(c.updatedAt, c.id);
    expect(first?.effect.type).toBe('run_categoriser');
    expect(await store.claimWorkflowEffect(c.updatedAt, c.id)).toBeNull();
    const retryAt = new Date(Date.parse(c.updatedAt) + 1000).toISOString();
    await store.retryWorkflowEffect(first!.id, 'temporary failure', retryAt, c.updatedAt);
    const independent = await store.claimWorkflowEffect(c.updatedAt, c.id);
    expect(independent?.effect.type).toBe('crm_summary');
    await store.completeWorkflowEffect(independent!.id, c.updatedAt);
    const retried = await store.claimWorkflowEffect(retryAt, c.id);
    expect(retried?.id).toBe(first!.id);
    await store.completeWorkflowEffect(retried!.id, retryAt);
    expect(await store.claimWorkflowEffect(retryAt, c.id)).toBeNull();
  });

  it('rolls back filing batch writes when their audit event cannot be stored', async () => {
    const batch = {
      id: 'NETWORK_A-2026-11-04', network: 'NETWORK_A' as const, businessDate: '2026-11-04', cutoffAt: '2026-11-04T10:30:00.000Z',
      revision: 1, previousItemIds: [], status: 'proposed' as const, preparedBy: 'lead.one', items: [], submittedAt: null, fileKey: null,
    };
    const invalidAudit = { batchId: batch.id, actorId: 'lead.one', actorKind: 'human' as const, type: 'batch.proposed', payload: {}, at: 'not-a-timestamp' };
    await expect(store.saveBatchAndAudit(batch, batch.cutoffAt, [invalidAudit])).rejects.toThrow();
    expect(await store.getBatch(batch.id)).toBeNull();
  });

  it('keeps the audit trail append-only and hash chained (FR-08)', async () => {
    await store.appendAudit([
      { caseId: 'D-Q1', actorId: 'ana.one', actorKind: 'human', type: 'gate.confirmed', gate: 'H1', ruleVersion: 'R2026.2', payload: { a: 1 }, at: '2026-11-02T05:00:00.000Z' },
      { caseId: 'D-Q1', actorId: 'system:workflow', actorKind: 'system', type: 'category.suggested', modelId: 'm', modelRole: 'secondary', payload: { b: 'x' }, at: '2026-11-02T05:00:01.000Z' },
    ]);
    expect(await store.verifyAuditChain()).toBeNull();
    await expect(sql.query(`UPDATE audit_events SET payload='{}'`)).rejects.toThrow(/append-only/);
    await expect(sql.query(`DELETE FROM audit_events`)).rejects.toThrow(/append-only/);
    const rows = await store.listAudit({ caseId: 'D-Q1' });
    expect(rows[1]!.modelRole).toBe('secondary');
  });

  it('returns the newest audit page first and pages back with beforeSeq', async () => {
    const at = (i: number) => `2026-11-03T05:00:0${i}.000Z`;
    await store.appendAudit([0, 1, 2, 3, 4].map((i) => ({ caseId: 'D-PAGE', actorId: 'system:workflow', actorKind: 'system' as const, type: `step.${i}`, payload: { i }, at: at(i) })));
    const newest = await store.listAudit({ caseId: 'D-PAGE', limit: 2 });
    expect(newest.map((e) => e.type)).toEqual(['step.3', 'step.4']);
    const older = await store.listAudit({ caseId: 'D-PAGE', limit: 2, beforeSeq: newest[0]!.seq });
    expect(older.map((e) => e.type)).toEqual(['step.1', 'step.2']);
  });

  it('redacts a PAN that reaches the audit payload and raises an alert', async () => {
    await store.appendAudit([{ caseId: 'D-Q1', actorId: 'x', actorKind: 'system', type: 't', payload: { text: 'card 4111 1111 1111 1111' }, at: '2026-11-02T05:00:02.000Z' }]);
    const last = (await store.listAudit({ caseId: 'D-Q1' })).at(-1)!;
    expect(JSON.stringify(last.payload)).not.toContain('4111');
    expect(pans).toContain('audit');
    expect(await store.verifyAuditChain()).toBeNull();
  });

  it('makes filing files and approval nonces single-use (spec 13 idempotency)', async () => {
    expect(await store.insertFilingFile('NETWORK_A-2026-11-02', 'k', 'h', 1, '2026-11-02T05:00:00.000Z')).toBe(true);
    expect(await store.insertFilingFile('NETWORK_A-2026-11-02', 'k', 'h', 1, '2026-11-02T05:00:00.000Z')).toBe(false);
    expect(await store.useNonce('n1', 'filing', 'b', '2026-11-02T05:00:00.000Z')).toBe(true);
    expect(await store.useNonce('n1', 'filing', 'b', '2026-11-02T05:00:00.000Z')).toBe(false);
  });
});
