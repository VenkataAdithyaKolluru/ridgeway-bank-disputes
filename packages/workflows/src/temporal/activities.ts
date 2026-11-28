import type { Actor, DisputeCommand, Network } from '@rw/core';
import type { DisputeService } from '../service.ts';
import type { BatchDecision } from '../engine.ts';

// Activities registered with the Temporal worker. Thin wrappers over DisputeService.
export function createActivities(svc: DisputeService) {
  return {
    createCase: (raw: unknown, actor: Actor, caseId: string) => svc.createCase(raw, actor, caseId),
    applyCommand: (caseId: string, cmd: DisputeCommand, actor: Actor) => svc.applyCommand(caseId, cmd, actor),
    timers: (caseId: string) => svc.timers(caseId),
    sweepCase: (caseId: string) => svc.sweepCase(caseId),
    proposeBatch: (network: Network, actor: Actor) => svc.proposeBatch(network, actor),
    decideBatch: (batchId: string, cmd: BatchDecision, actor: Actor) => svc.decideBatch(batchId, cmd, actor),
    submitBatch: (batchId: string) => svc.submitBatch(batchId),
    submitBatchAsApprover: async (batchId: string, actor: Actor) =>
      actor.kind === 'human' && actor.roles.includes('approver') ? svc.submitBatch(batchId) : { ok: false as const, code: 'FORBIDDEN', message: 'Approver required (H4)' },
  };
}
