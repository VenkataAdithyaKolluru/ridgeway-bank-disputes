// Temporal workflow definitions (spec 6.2 Orchestration, 6.6). Deterministic: no I/O here.
// Durable timers drive deadline escalation, gate timeouts and the daily cut-off; updates carry
// human decisions. All state changes run in activities through the pure gate machine.
import { condition, defineQuery, defineSignal, defineUpdate, proxyActivities, setHandler, sleep } from '@temporalio/workflow';
import type { Actor, DisputeCommand, Network } from '@rw/core/machine';
import type * as acts from './activities.ts';

type Activities = ReturnType<typeof acts.createActivities>;
type R = { ok: boolean; code?: string; message?: string; value?: unknown };

const a = proxyActivities<Activities>({ startToCloseTimeout: '2 minutes', retry: { maximumAttempts: 3, initialInterval: '2s', backoffCoefficient: 2 } });

export const commandUpdate = defineUpdate<R, [{ cmd: DisputeCommand; actor: Actor }]>('command');
export const createdUpdate = defineUpdate<R, []>('awaitCreated');
export const caseIdQuery = defineQuery<string>('caseId');

export async function disputeWorkflow(input: { caseId: string; raw: unknown; actor: Actor }): Promise<string> {
  let created: R | null = null;
  let changed = false;
  setHandler(caseIdQuery, () => input.caseId);
  setHandler(createdUpdate, async () => { await condition(() => created !== null); return created!; });
  setHandler(commandUpdate, async ({ cmd, actor }) => {
    const r = await a.applyCommand(input.caseId, cmd, actor);
    changed = true;
    return r;
  });
  created = await a.createCase(input.raw, input.actor, input.caseId);
  if (!created.ok) return 'rejected';
  for (;;) {
    const t = await a.timers(input.caseId);
    if (t.terminal) return 'completed';
    changed = false;
    const waitMs = t.nextAt ? Math.max(1000, Date.parse(t.nextAt) - Date.now()) : 24 * 3600_000;
    const woke = await condition(() => changed, waitMs);
    if (!woke) await a.sweepCase(input.caseId); // timer fired: escalate or time out the gate
  }
}

export const noopSignal = defineSignal('noop');
export const batchUpdate = defineUpdate<R, [{ op: 'propose' | 'decide' | 'submit'; network?: Network; decision?: unknown; actor: Actor }]>('batch');

/** One workflow per network per business day. Auto-submits approved items 15 minutes before cut-off. */
export async function batchWorkflow(input: { batchId: string; cutoffAt: string }): Promise<string> {
  let submitted = false;
  setHandler(noopSignal, () => {});
  setHandler(batchUpdate, async ({ op, network, decision, actor }) => {
    if (op === 'propose') return a.proposeBatch(network!, actor);
    if (op === 'decide') return a.decideBatch(input.batchId, decision as never, actor);
    const r = await a.submitBatchAsApprover(input.batchId, actor);
    if (r.ok) submitted = true;
    return r;
  });
  const until = Date.parse(input.cutoffAt) - 15 * 60_000 - Date.now();
  if (until > 0) await condition(() => submitted, until);
  if (!submitted) await a.submitBatch(input.batchId);
  await sleep(60_000);
  return 'done';
}
