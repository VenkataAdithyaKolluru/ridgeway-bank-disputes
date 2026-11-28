import type { Actor, BatchItem, FilingBatch, Network } from './schemas.ts';

// Gate H4: the daily network filing batch (spec 6.6, FR-05, JTBD 6 "Network portals").
// The workflow will not submit an unconfirmed item. Pure and deterministic.

export type BatchCommand =
  | { type: 'ProposeBatch'; id: string; network: Network; businessDate: string; cutoffAt: string; items: Omit<BatchItem, 'decision' | 'decidedBy'>[] }
  | { type: 'DecideItem'; caseId: string; decision: 'approved' | 'rejected' }
  | { type: 'ApproveAllPassed' }
  | { type: 'MarkSubmitted'; fileKey: string };

export type BatchResult =
  | { ok: true; state: FilingBatch; events: { type: string; actorId: string; details: Record<string, unknown> }[] }
  | { ok: false; code: 'FORBIDDEN' | 'INVALID_STATE' | 'SEGREGATION_OF_DUTIES' | 'VALIDATION'; message: string };

export function applyBatchCommand(prev: FilingBatch | null, cmd: BatchCommand, actor: Actor, now: string): BatchResult {
  const isApprover = actor.kind === 'human' && actor.roles.includes('approver');
  switch (cmd.type) {
    case 'ProposeBatch': {
      if (prev && prev.status === 'submitted') return { ok: false, code: 'INVALID_STATE', message: 'Batch already submitted' };
      if (now >= cmd.cutoffAt) return { ok: false, code: 'INVALID_STATE', message: 'Cut-off has passed' };
      // Keep earlier decisions for unchanged items; new items start pending.
      const items: BatchItem[] = cmd.items.map((i) => {
        const old = prev?.items.find((p) => p.caseId === i.caseId && p.reasonCode === i.reasonCode && p.amountMinor === i.amountMinor);
        return { ...i, decision: old?.decision ?? 'pending', decidedBy: old?.decidedBy ?? null };
      });
      const state: FilingBatch = {
        id: cmd.id,
        network: cmd.network,
        businessDate: cmd.businessDate,
        cutoffAt: cmd.cutoffAt,
        revision: (prev?.revision ?? 0) + 1,
        previousItemIds: prev?.items.map((i) => i.caseId) ?? [],
        status: 'proposed',
        preparedBy: actor.userId,
        items,
        submittedAt: null,
        fileKey: null,
      };
      return { ok: true, state, events: [{ type: 'filing.batch_proposed', actorId: actor.userId, details: { id: cmd.id, revision: state.revision, items: items.length } }] };
    }
    case 'DecideItem':
    case 'ApproveAllPassed': {
      if (!prev || prev.status !== 'proposed') return { ok: false, code: 'INVALID_STATE', message: 'No proposed batch' };
      if (!isApprover) return { ok: false, code: 'FORBIDDEN', message: 'Approver required (H4)' };
      if (now >= prev.cutoffAt) return { ok: false, code: 'INVALID_STATE', message: 'Cut-off has passed; items roll to the next batch' };
      if (prev.preparedBy === actor.userId) return { ok: false, code: 'SEGREGATION_OF_DUTIES', message: 'An approver cannot approve a batch they prepared (H4)' };
      const targets =
        cmd.type === 'DecideItem'
          ? prev.items.filter((i) => i.caseId === cmd.caseId)
          : prev.items.filter((i) => i.decision === 'pending' && i.criticVerdict === 'pass' && i.preparedBy !== actor.userId);
      if (cmd.type === 'DecideItem' && targets.length === 0) return { ok: false, code: 'VALIDATION', message: 'Item not in batch' };
      const decision = cmd.type === 'DecideItem' ? cmd.decision : 'approved';
      for (const t of targets) {
        if (t.preparedBy === actor.userId) return { ok: false, code: 'SEGREGATION_OF_DUTIES', message: `You confirmed ${t.caseId} at H3 and cannot approve its filing (H4)` };
        if (decision === 'approved' && t.criticVerdict === 'block') return { ok: false, code: 'VALIDATION', message: `${t.caseId} is blocked by the Critic` };
      }
      const ids = new Set(targets.map((t) => t.caseId));
      const items = prev.items.map((i) => (ids.has(i.caseId) ? { ...i, decision, decidedBy: actor.userId, decidedAt: now } : i));
      return {
        ok: true,
        state: { ...prev, items },
        events: [...ids].map((caseId) => ({ type: decision === 'approved' ? 'gate.confirmed' : 'gate.rejected', actorId: actor.userId, details: { gate: 'H4', batchId: prev.id, caseId } })),
      };
    }
    case 'MarkSubmitted': {
      if (actor.kind !== 'system') return { ok: false, code: 'FORBIDDEN', message: 'Submission is performed by the workflow' };
      if (!prev || prev.status !== 'proposed') return { ok: false, code: 'INVALID_STATE', message: 'No proposed batch' };
      return {
        ok: true,
        state: { ...prev, status: 'submitted', submittedAt: now, fileKey: cmd.fileKey },
        events: [{ type: 'filing.batch_submitted', actorId: actor.userId, details: { id: prev.id, approved: approvedItems(prev).map((i) => i.caseId) } }],
      };
    }
  }
}

export function approvedItems(b: FilingBatch): BatchItem[] {
  return b.items.filter((i) => i.decision === 'approved');
}

export function batchDiff(b: FilingBatch): { added: string[]; removed: string[] } {
  const now = new Set(b.items.map((i) => i.caseId));
  const before = new Set(b.previousItemIds);
  return { added: [...now].filter((x) => !before.has(x)), removed: [...before].filter((x) => !now.has(x)) };
}
