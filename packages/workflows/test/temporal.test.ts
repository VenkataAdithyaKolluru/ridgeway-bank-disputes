import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { createActivities } from '../src/index.ts';
import { AGENT, ANALYST, APPROVER, goldenBy, kit, type Kit } from './kit.ts';

// Runs the real Temporal workflows against the Temporal time-skipping test server. The server binary
// is downloaded on first use; if it cannot be obtained the tests are skipped and reported as such.
let env: TestWorkflowEnvironment | null = null;
let k: Kit;
let unavailable = '';

beforeAll(async () => {
  k = await kit();
  try {
    env = await TestWorkflowEnvironment.createTimeSkipping();
  } catch (e) {
    unavailable = (e as Error).message;
  }
}, 300_000);
afterAll(async () => { await env?.teardown(); await k?.close(); });

async function withWorker<T>(fn: () => Promise<T>): Promise<T> {
  const worker = await Worker.create({
    connection: env!.nativeConnection,
    taskQueue: 'test',
    workflowsPath: fileURLToPath(new URL('../src/temporal/workflows.ts', import.meta.url)),
    activities: createActivities(k.service),
  });
  return worker.runUntil(fn());
}

describe('Temporal dispute workflow (spec 6.2, 6.6)', () => {
  it('creates a case and enforces gates through workflow updates', async (ctx) => {
    if (!env) { console.warn(`Temporal test server unavailable: ${unavailable}`); ctx.skip(); return; }
    const g = goldenBy('duplicate');
    await withWorker(async () => {
      const h = await env!.client.workflow.start('disputeWorkflow', { taskQueue: 'test', workflowId: 'dispute-D-TEMPORAL-1', args: [{ caseId: 'D-TEMPORAL-1', raw: g.intake, actor: AGENT }] });
      const created = (await h.executeUpdate('awaitCreated')) as { ok: boolean; value: { status: string } };
      expect(created.ok).toBe(true);
      expect(created.value.status).toBe('awaiting_h2');
      const wrongRole = (await h.executeUpdate('command', { args: [{ cmd: { type: 'DecideTempCredit', decision: 'grant', amountMinor: 100, reason: 'xyz' }, actor: ANALYST }] })) as { ok: boolean };
      expect(wrongRole.ok).toBe(false);
      const skip = (await h.executeUpdate('command', { args: [{ cmd: { type: 'FilingSubmitted', batchId: 'x' }, actor: APPROVER }] })) as { ok: boolean };
      expect(skip.ok).toBe(false);
      const ok = (await h.executeUpdate('command', { args: [{ cmd: { type: 'DecideTempCredit', decision: 'grant', amountMinor: g.intake.amountMinor, reason: 'RBI window' }, actor: APPROVER }] })) as { ok: boolean; value: { status: string } };
      expect(ok.ok && ok.value.status).toBe('awaiting_h3');
    });
  }, 300_000);
});
