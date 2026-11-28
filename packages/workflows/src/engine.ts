import { z } from 'zod';
import { DisputeCategory, EvidenceItem, MissingField, localDateOf, type Actor, type CalendarConfig, type DisputeCommand, type FilingBatch, type Network } from '@rw/core';
import { newCaseId, type DisputeService, type Result } from './service.ts';

// Commands a person may send through the API. System commands are not in this schema, and the
// gate machine also rejects them for human actors.
export const HumanCommand = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ConfirmCategory'), category: DisputeCategory, reasonCode: z.string().min(1) }),
  z.object({ type: z.literal('DecideTempCredit'), decision: z.enum(['grant', 'decline', 'not_applicable']), amountMinor: z.number().int().min(0), reason: z.string().min(10).max(500) }),
  z.object({ type: z.literal('ConfirmReasonCodeEvidence'), reasonCode: z.string().min(1), items: z.array(EvidenceItem).min(1) }),
  z.object({ type: z.literal('PreparePosting'), direction: z.enum(['credit', 'debit', 'none']), amountMinor: z.number().int().min(0), reason: z.string().min(3).max(500) }),
  z.object({ type: z.literal('ApprovePosting') }),
  z.object({ type: z.literal('RejectPosting'), reason: z.string().min(3).max(500) }),
  z.object({ type: z.literal('RequestLetter'), purpose: z.enum(['acknowledgement', 'missing_information', 'temporary_credit', 'withdrawal']), missingFields: z.array(MissingField).optional() }),
  z.object({ type: z.literal('ApproveLetter'), letterId: z.string() }),
  z.object({ type: z.literal('RejectLetter'), letterId: z.string(), reason: z.string().min(3).max(500) }),
  z.object({ type: z.literal('Withdraw'), reason: z.string().min(3).max(500) }),
  z.object({ type: z.literal('Reassign'), queue: z.string().min(1), note: z.string().max(500).optional() }),
  z.object({ type: z.literal('RequestCustomerInfo'), missingFields: z.array(z.string().min(1).max(120)).min(1).max(10) }),
  z.object({ type: z.literal('CustomerInfoReceived') }),
  z.object({ type: z.literal('AddNote'), text: z.string().min(1).max(2000) }),
  z.object({ type: z.literal('AttachEvidence'), attachment: z.object({ id: z.string().min(1), name: z.string().min(1).max(200), kind: z.string().min(1).max(100) }) }),
]);
export type HumanCommand = z.infer<typeof HumanCommand>;

export type BatchDecision = { type: 'DecideItem'; caseId: string; decision: 'approved' | 'rejected' } | { type: 'ApproveAllPassed' };

/** The workflow engine boundary used by the API. Implemented by Temporal and by an in-process engine. */
export interface Engine {
  readonly kind: 'temporal' | 'in-process';
  intake(raw: unknown, actor: Actor): Promise<Result>;
  command(caseId: string, cmd: HumanCommand, actor: Actor): Promise<Result>;
  proposeBatch(network: Network, actor: Actor): Promise<Result<FilingBatch>>;
  decideBatch(batchId: string, cmd: BatchDecision, actor: Actor): Promise<Result<FilingBatch>>;
  submitBatch(batchId: string, actor: Actor): Promise<Result<FilingBatch>>;
  ingestResponse(csv: string, actor: Actor): Promise<Result<{ applied: number; rejected: string[] }>>;
  sweep(): Promise<unknown>;
}

const approverOnly = (a: Actor) => a.kind === 'human' && a.roles.includes('approver');

/** Local development and tests. Same activities and gate machine as the Temporal workflows. */
export class InProcessEngine implements Engine {
  readonly kind = 'in-process' as const;
  constructor(private svc: DisputeService, private calendar: CalendarConfig) {}
  intake(raw: unknown, actor: Actor) {
    const receivedAt = (raw as { receivedAt?: string })?.receivedAt;
    return this.svc.createCase(raw, actor, newCaseId(localDateOf(receivedAt && !Number.isNaN(Date.parse(receivedAt)) ? receivedAt : new Date().toISOString(), this.calendar)));
  }
  command(caseId: string, cmd: HumanCommand, actor: Actor) {
    return this.svc.applyCommand(caseId, cmd as DisputeCommand, actor);
  }
  proposeBatch(network: Network, actor: Actor) { return this.svc.proposeBatch(network, actor); }
  decideBatch(batchId: string, cmd: BatchDecision, actor: Actor) { return this.svc.decideBatch(batchId, cmd, actor); }
  async submitBatch(batchId: string, actor: Actor): Promise<Result<FilingBatch>> {
    if (!approverOnly(actor)) return { ok: false, code: 'FORBIDDEN', message: 'Approver required (H4)' };
    return this.svc.submitBatch(batchId);
  }
  ingestResponse(csv: string, actor: Actor) { return this.svc.ingestNetworkResponse(csv, actor); }
  sweep() { return this.svc.sweep(); }
}
