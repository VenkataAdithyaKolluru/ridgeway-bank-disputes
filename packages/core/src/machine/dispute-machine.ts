import type {
  Actor,
  CategorySuggestion,
  DisputeCase,
  DisputeCategory,
  DisputeStatus,
  EvidenceItem,
  EvidenceSuggestion,
  GateId,
  LetterDraft,
  MissingField,
  Role,
} from './schemas.ts';
import { containsPan } from './pan.ts';

// Dispute state machine with human-in-the-loop gates H1 to H6 (spec 6.6).
// Every state change goes through `applyDisputeCommand`. The workflow engine (Temporal or the
// in-process engine) is the only caller, so an API call cannot skip a gate (spec 8.2).
// Pure and deterministic: no I/O, no clock reads, no randomness.

export type DisputeCommand =
  // system commands, produced by workflow activities
  | { type: 'RecordCategorySuggestion'; suggestion: CategorySuggestion; confidenceThreshold: number }
  | { type: 'RecordEvidenceSuggestion'; suggestion: EvidenceSuggestion }
  | { type: 'AgentUnavailable'; step: 'categorise' | 'evidence'; reason: string }
  | { type: 'FilingSubmitted'; batchId: string }
  | { type: 'FilingItemRejected'; batchId: string; reason: string }
  | { type: 'NetworkOutcome'; outcome: 'won' | 'representment' | 'lost'; newDeadlines?: DisputeCase['deadlines'] }
  | { type: 'LetterDrafted'; draft: LetterDraft; requestedBy: string }
  | { type: 'LetterSent'; letterId: string }
  | { type: 'GateTimeout' }
  | { type: 'DeadlineEscalation' }
  | { type: 'BudgetExceeded'; tokensUsed: number }
  // human commands
  | { type: 'ConfirmCategory'; category: DisputeCategory; reasonCode: string } // H1
  | { type: 'DecideTempCredit'; decision: 'grant' | 'decline' | 'not_applicable'; amountMinor: number; reason: string } // H2
  | { type: 'ConfirmReasonCodeEvidence'; reasonCode: string; items: EvidenceItem[]; newDeadlines: DisputeCase['deadlines'] } // H3
  | { type: 'PreparePosting'; direction: 'credit' | 'debit' | 'none'; amountMinor: number; reason: string } // H6 maker
  | { type: 'ApprovePosting' } // H6 checker
  | { type: 'RejectPosting'; reason: string }
  | { type: 'RequestLetter'; purpose: LetterDraft['purpose']; missingFields?: MissingField[] }
  | { type: 'ApproveLetter'; letterId: string } // H5
  | { type: 'RejectLetter'; letterId: string; reason: string }
  | { type: 'Withdraw'; reason: string }
  | { type: 'Reassign'; queue: string; note?: string }
  | { type: 'RequestCustomerInfo'; missingFields: string[] }
  | { type: 'CustomerInfoReceived' }
  | { type: 'AddNote'; text: string }
  | { type: 'AttachEvidence'; attachment: { id: string; name: string; kind: string }; matchedItems?: EvidenceItem[] };

export type Effect =
  | { type: 'run_categoriser' }
  | { type: 'run_evidence' }
  | { type: 'enqueue_filing' }
  | { type: 'draft_letter'; purpose: LetterDraft['purpose']; requestedBy: string; missingFields?: MissingField[] }
  | { type: 'send_letter'; letterId: string; approvals: string[] }
  | { type: 'notify_channel'; channel: DisputeCase['intake']['channel']; kind: string; status: string; detail?: string }
  | { type: 'notify'; to: 'lead' | 'fraud_risk' | 'conduct'; reason: string }
  | { type: 'crm_summary' };

export interface MachineEvent {
  type: string;
  gate?: GateId;
  actorId: string;
  details: Record<string, unknown>;
}

export type MachineResult =
  | { ok: true; state: DisputeCase; events: MachineEvent[]; effects: Effect[] }
  | { ok: false; code: 'FORBIDDEN' | 'INVALID_STATE' | 'SEGREGATION_OF_DUTIES' | 'VALIDATION'; message: string };

const deny = (code: Extract<MachineResult, { ok: false }>['code'], message: string): MachineResult => ({ ok: false, code, message });
const has = (a: Actor, ...roles: Role[]) => roles.some((r) => a.roles.includes(r));
const inQueue = (a: Actor, c: DisputeCase) => a.queues.includes(c.queue) || has(a, 'lead');

const TERMINAL = new Set(['closed', 'withdrawn', 'handed_off_fraud']);

function gate(state: DisputeCase, g: GateId | null, now: string): DisputeCase {
  return { ...state, pendingGate: g, gateOpenedAt: g ? now : null };
}

function touch(state: DisputeCase, a: Actor): DisputeCase {
  if (a.kind !== 'human' || state.touchedBy.includes(a.userId)) return state;
  return { ...state, touchedBy: [...state.touchedBy, a.userId] };
}

export function applyDisputeCommand(prev: DisputeCase, cmd: DisputeCommand, actor: Actor, now: string): MachineResult {
  if (TERMINAL.has(prev.status) && cmd.type !== 'AddNote') return deny('INVALID_STATE', `Case is ${prev.status}`);
  const isSystem = actor.kind === 'system';
  const systemOnly = (): MachineResult | null => (isSystem ? null : deny('FORBIDDEN', `${cmd.type} is issued by the workflow only`));
  const humanOnly = (): MachineResult | null => (!isSystem ? null : deny('FORBIDDEN', `${cmd.type} requires a person`));
  const events: MachineEvent[] = [];
  const effects: Effect[] = [];
  let s: DisputeCase = { ...prev };
  const ev = (type: string, details: Record<string, unknown> = {}, g?: GateId) =>
    events.push({ type, actorId: actor.userId, details, ...(g ? { gate: g } : {}) });

  switch (cmd.type) {
    case 'RecordCategorySuggestion': {
      const d = systemOnly(); if (d) return d;
      if (s.status !== 'categorising') return deny('INVALID_STATE', 'Not categorising');
      const sug = cmd.suggestion;
      s.categorySuggestion = sug;
      ev('category.suggested', { proposal: sug.proposal, critic: sug.critic.verdict, model: sug.model });
      // H1: person confirms when confidence below threshold, Critic flagged or blocked, or fraud suspected.
      const needsH1 =
        sug.shownConfidence < cmd.confidenceThreshold || sug.critic.verdict !== 'pass' || sug.proposal.category === 'fraud_suspected';
      if (needsH1) {
        s.status = 'awaiting_h1';
        s = gate(s, 'H1', now);
        ev('gate.opened', { reason: sug.critic.verdict !== 'pass' ? `critic:${sug.critic.verdict}` : 'low_confidence_or_fraud' }, 'H1');
      } else {
        // High-confidence, Critic-passed category is recorded as the system's category; the reason
        // code is still confirmed by a person at H3 before any filing.
        s.category = { value: sug.proposal.category, reasonCode: sug.proposal.reasonCode, confirmedBy: 'system:auto-above-threshold', overridden: false };
        s.status = 'awaiting_h2';
        s = gate(s, 'H2', now);
        ev('gate.opened', {}, 'H2');
      }
      break;
    }
    case 'AgentUnavailable': {
      const d = systemOnly(); if (d) return d;
      s.manualReason = cmd.reason;
      ev('agent.unavailable', { step: cmd.step, reason: cmd.reason });
      if (cmd.step === 'categorise' && s.status === 'categorising') {
        s.status = 'awaiting_h1';
        s = gate(s, 'H1', now);
        ev('gate.opened', { reason: 'manual_handling' }, 'H1');
      } else if (cmd.step === 'evidence' && s.status === 'gathering_evidence') {
        s.status = 'awaiting_h3';
        s = gate(s, 'H3', now);
        ev('gate.opened', { reason: 'manual_handling' }, 'H3');
      } else return deny('INVALID_STATE', 'Agent step not active');
      break;
    }
    case 'BudgetExceeded': {
      const d = systemOnly(); if (d) return d;
      s.manualReason = `Token budget exceeded (${cmd.tokensUsed}); paused for review`;
      ev('budget.exceeded', { tokensUsed: cmd.tokensUsed });
      effects.push({ type: 'notify', to: 'lead', reason: 'token budget exceeded' });
      if (s.status === 'categorising') { s.status = 'awaiting_h1'; s = gate(s, 'H1', now); }
      if (s.status === 'gathering_evidence') { s.status = 'awaiting_h3'; s = gate(s, 'H3', now); }
      break;
    }
    case 'ConfirmCategory': {
      const d = humanOnly(); if (d) return d;
      if (s.status !== 'awaiting_h1') return deny('INVALID_STATE', 'Gate H1 is not open');
      if (!has(actor, 'analyst') || !inQueue(actor, s)) return deny('FORBIDDEN', 'Analyst in the assigned queue required (H1)');
      const sug = s.categorySuggestion?.proposal;
      const overridden = !sug || sug.category !== cmd.category || sug.reasonCode !== cmd.reasonCode;
      s.category = { value: cmd.category, reasonCode: cmd.reasonCode, confirmedBy: actor.userId, overridden };
      ev('gate.confirmed', { category: cmd.category, reasonCode: cmd.reasonCode, overridden, suggestion: sug ?? null }, 'H1');
      if (cmd.category === 'fraud_suspected') {
        s.status = 'handed_off_fraud';
        s = gate(s, null, now);
        effects.push({ type: 'notify', to: 'fraud_risk', reason: 'documented fraud handoff' });
        ev('fraud.handoff', { caseId: s.id });
      } else {
        s.status = 'awaiting_h2';
        s = gate(s, 'H2', now);
        ev('gate.opened', {}, 'H2');
      }
      break;
    }
    case 'DecideTempCredit': {
      const d = humanOnly(); if (d) return d;
      if (s.status !== 'awaiting_h2') return deny('INVALID_STATE', 'Gate H2 is not open');
      if (!has(actor, 'approver')) return deny('FORBIDDEN', 'Approver required (H2)');
      if (cmd.decision === 'grant' && (cmd.amountMinor <= 0 || cmd.amountMinor > s.intake.amountMinor))
        return deny('VALIDATION', 'Temporary credit must be positive and not exceed the disputed amount');
      if (cmd.reason.trim().length < 10) return deny('VALIDATION', 'Reason must be at least 10 characters');
      s.tempCredit = { decision: cmd.decision, amountMinor: cmd.decision === 'grant' ? cmd.amountMinor : 0, reason: cmd.reason, decidedBy: actor.userId, decidedAt: now };
      ev('gate.confirmed', { decision: cmd.decision, amountMinor: s.tempCredit.amountMinor, withinRbiWindow: now <= s.deadlines.rbiTempCreditDue }, 'H2');
      s.status = 'gathering_evidence';
      s = gate(s, null, now);
      effects.push({ type: 'run_evidence' }, { type: 'crm_summary' });
      break;
    }
    case 'RecordEvidenceSuggestion': {
      const d = systemOnly(); if (d) return d;
      if (s.status !== 'gathering_evidence') return deny('INVALID_STATE', 'Not gathering evidence');
      s.evidenceSuggestion = cmd.suggestion;
      ev('evidence.suggested', { proposal: cmd.suggestion.proposal, critic: cmd.suggestion.critic.verdict, model: cmd.suggestion.model });
      s.status = 'awaiting_h3';
      s = gate(s, 'H3', now);
      ev('gate.opened', {}, 'H3');
      break;
    }
    case 'ConfirmReasonCodeEvidence': {
      const d = humanOnly(); if (d) return d;
      if (s.status !== 'awaiting_h3') return deny('INVALID_STATE', 'Gate H3 is not open');
      if (!has(actor, 'analyst') || !inQueue(actor, s)) return deny('FORBIDDEN', 'Analyst in the assigned queue required (H3)');
      if (cmd.items.length === 0) return deny('VALIDATION', 'Evidence set is required');
      // Every matched item must point to an attachment on this case, and every required item must be matched (FR-06).
      const attached = new Set(s.attachments.map((a) => a.id));
      const dangling = cmd.items.filter((i) => i.satisfiedBy && !attached.has(i.satisfiedBy)).map((i) => i.label);
      if (dangling.length) return deny('VALIDATION', `Evidence not attached to this case: ${dangling.join('; ')}`);
      const unmet = cmd.items.filter((i) => i.required && !i.satisfiedBy).map((i) => i.label);
      if (unmet.length) return deny('VALIDATION', `Required evidence not satisfied: ${unmet.join('; ')}`);
      if (now > cmd.newDeadlines.networkDeadline) return deny('VALIDATION', 'Network deadline has passed; escalate instead of filing');
      const sug = s.evidenceSuggestion?.proposal;
      const overridden = !sug || sug.reasonCode !== cmd.reasonCode || JSON.stringify(sug.items) !== JSON.stringify(cmd.items);
      s.evidence = { reasonCode: cmd.reasonCode, items: cmd.items, confirmedBy: actor.userId, overridden };
      s.deadlines = cmd.newDeadlines;
      s.filing = { stage: s.filing?.stage ?? 'chargeback', batchId: null, filedAt: null, outcome: null };
      ev('gate.confirmed', { reasonCode: cmd.reasonCode, overridden, items: cmd.items.map((i) => i.id) }, 'H3');
      s.status = 'queued_for_filing';
      s = gate(s, 'H4', now);
      effects.push({ type: 'enqueue_filing' });
      break;
    }
    case 'FilingItemRejected': {
      const d = systemOnly(); if (d) return d;
      if (s.status !== 'queued_for_filing') return deny('INVALID_STATE', 'Not queued');
      s.status = 'awaiting_h3';
      s = gate(s, 'H3', now);
      s.notes = [...s.notes, { by: actor.userId, at: now, text: `Filing item rejected at H4: ${cmd.reason}` }];
      ev('filing.item_rejected', { batchId: cmd.batchId, reason: cmd.reason }, 'H4');
      break;
    }
    case 'FilingSubmitted': {
      const d = systemOnly(); if (d) return d;
      if (s.status !== 'queued_for_filing' || !s.filing) return deny('INVALID_STATE', 'Not queued');
      s.filing = { ...s.filing, batchId: cmd.batchId, filedAt: now };
      s.status = 'filed';
      s = gate(s, null, now);
      ev('filing.submitted', { batchId: cmd.batchId, beforeDeadline: now <= s.deadlines.networkDeadline });
      effects.push({ type: 'crm_summary' });
      break;
    }
    case 'NetworkOutcome': {
      const d = systemOnly(); if (d) return d;
      if (s.status !== 'filed' || !s.filing) return deny('INVALID_STATE', 'Not filed');
      s.filing = { ...s.filing, outcome: cmd.outcome };
      ev('network.outcome', { outcome: cmd.outcome, stage: s.filing.stage });
      if (cmd.outcome === 'representment' && s.filing.stage === 'chargeback') {
        // Loop back to evidence gathering for pre-arbitration (JTBD 3, steps 7 and 8).
        if (!cmd.newDeadlines) return deny('VALIDATION', 'Pre-arbitration deadlines required');
        s.deadlines = cmd.newDeadlines;
        s.filing = { stage: 'pre_arbitration', batchId: null, filedAt: null, outcome: null };
        s.status = 'gathering_evidence';
        s = gate(s, null, now);
        effects.push({ type: 'run_evidence' });
      } else {
        s.status = 'awaiting_h6_maker';
        s = gate(s, 'H6', now);
        ev('gate.opened', {}, 'H6');
      }
      break;
    }
    case 'PreparePosting': {
      const d = humanOnly(); if (d) return d;
      if (s.status !== 'awaiting_h6_maker') return deny('INVALID_STATE', 'Posting is not due');
      if (!has(actor, 'analyst', 'approver', 'lead') || !inQueue(actor, s)) return deny('FORBIDDEN', 'Staff member in the assigned queue required (settlement maker)');
      if (cmd.amountMinor > s.intake.amountMinor) return deny('VALIDATION', 'Amount exceeds disputed amount');
      s.posting = { direction: cmd.direction, amountMinor: cmd.amountMinor, reason: cmd.reason, preparedBy: actor.userId, approvedBy: null };
      s.status = 'awaiting_h6_checker';
      ev('posting.prepared', { direction: cmd.direction, amountMinor: cmd.amountMinor }, 'H6');
      break;
    }
    case 'ApprovePosting':
    case 'RejectPosting': {
      const d = humanOnly(); if (d) return d;
      if (s.status !== 'awaiting_h6_checker' || !s.posting) return deny('INVALID_STATE', 'No posting awaiting check');
      if (!has(actor, 'approver')) return deny('FORBIDDEN', 'Approver required (H6 checker)');
      if (s.posting.preparedBy === actor.userId) return deny('SEGREGATION_OF_DUTIES', 'The maker cannot approve their own posting (H6)');
      if (cmd.type === 'RejectPosting') {
        s.posting = null;
        s.status = 'awaiting_h6_maker';
        ev('gate.rejected', { reason: cmd.reason }, 'H6');
        break;
      }
      const posting = { ...s.posting, approvedBy: actor.userId, approvedAt: now };
      s.posting = posting;
      s.status = 'awaiting_final_letter';
      s = gate(s, 'H5', now);
      ev('gate.confirmed', { direction: posting.direction, amountMinor: posting.amountMinor, maker: posting.preparedBy }, 'H6');
      effects.push({ type: 'draft_letter', purpose: 'final_outcome', requestedBy: actor.userId }, { type: 'crm_summary' });
      break;
    }
    case 'RequestLetter': {
      const d = humanOnly(); if (d) return d;
      if (!has(actor, 'analyst', 'approver', 'contact_agent')) return deny('FORBIDDEN', 'Not permitted to request letters');
      if (cmd.purpose === 'missing_information' && (!cmd.missingFields || cmd.missingFields.length === 0))
        return deny('VALIDATION', 'Select at least one missing field for a missing-information letter');
      effects.push({ type: 'draft_letter', purpose: cmd.purpose, requestedBy: actor.userId, ...(cmd.missingFields ? { missingFields: cmd.missingFields } : {}) });
      ev('letter.requested', { purpose: cmd.purpose, ...(cmd.missingFields ? { missingFields: cmd.missingFields } : {}) });
      break;
    }
    case 'LetterDrafted': {
      const d = systemOnly(); if (d) return d;
      if (containsPan(cmd.draft.content)) return deny('VALIDATION', 'Letter blocked: card number pattern');
      s.letters = [...s.letters, { ...cmd.draft, status: 'awaiting_h5', requestedBy: cmd.requestedBy, approvals: [] }];
      ev('letter.drafted', { letterId: cmd.draft.letterId, template: `${cmd.draft.templateId}@${cmd.draft.templateVersion}`, critic: cmd.draft.critic.verdict }, 'H5');
      break;
    }
    case 'ApproveLetter':
    case 'RejectLetter': {
      const d = humanOnly(); if (d) return d;
      const letter = s.letters.find((l) => l.letterId === cmd.letterId);
      if (!letter || letter.status !== 'awaiting_h5') return deny('INVALID_STATE', 'Letter is not awaiting approval');
      if (!has(actor, 'analyst', 'approver')) return deny('FORBIDDEN', 'Analyst or approver required (H5)');
      if (cmd.type === 'RejectLetter') {
        s.letters = s.letters.map((l) => (l.letterId === cmd.letterId ? { ...l, status: 'rejected' as const } : l));
        ev('gate.rejected', { letterId: cmd.letterId, reason: cmd.reason }, 'H5');
        break;
      }
      if (letter.critic.verdict === 'block') return deny('VALIDATION', 'Letter is blocked by the Critic; redraft required');
      if (letter.approvals.includes(actor.userId)) return deny('SEGREGATION_OF_DUTIES', 'A second, different approver is required (H5)');
      const needed = letter.quotesAmount ? 2 : 1;
      if (letter.quotesAmount && letter.approvals.length === 1 && !has(actor, 'approver'))
        return deny('FORBIDDEN', 'Second approval of an amount letter requires the approver role (H5)');
      const approvals = [...letter.approvals, actor.userId];
      const done = approvals.length >= needed;
      s.letters = s.letters.map((l) => (l.letterId === cmd.letterId ? { ...l, approvals, status: done ? ('approved' as const) : l.status, ...(done ? { approvedAt: now } : {}) } : l));
      ev(done ? 'gate.confirmed' : 'gate.partial', { letterId: cmd.letterId, approvals, needed }, 'H5');
      if (done) effects.push({ type: 'send_letter', letterId: cmd.letterId, approvals });
      break;
    }
    case 'LetterSent': {
      const d = systemOnly(); if (d) return d;
      const letter = s.letters.find((l) => l.letterId === cmd.letterId);
      if (!letter || letter.status !== 'approved') return deny('INVALID_STATE', 'Letter is not approved');
      s.letters = s.letters.map((l) => (l.letterId === cmd.letterId ? { ...l, status: 'sent' as const } : l));
      ev('letter.sent', { letterId: cmd.letterId, template: `${letter.templateId}@${letter.templateVersion}` });
      if (s.status === 'awaiting_final_letter' && letter.purpose === 'final_outcome') {
        s.status = 'closed';
        s = gate(s, null, now);
        ev('case.closed', { touches: s.touchedBy.length });
        effects.push({ type: 'crm_summary' });
      }
      break;
    }
    case 'GateTimeout': {
      const d = systemOnly(); if (d) return d;
      if (!s.pendingGate) return deny('INVALID_STATE', 'No gate open');
      s.escalated = true;
      ev('gate.timeout', { gate: s.pendingGate }, s.pendingGate);
      effects.push({ type: 'notify', to: 'lead', reason: `gate ${s.pendingGate} timed out` });
      break;
    }
    case 'DeadlineEscalation': {
      const d = systemOnly(); if (d) return d;
      if (s.status === 'filed') return deny('INVALID_STATE', 'Already filed');
      s.escalated = true;
      ev('deadline.escalated', { latestSafeFiling: s.deadlines.latestSafeFiling, networkDeadline: s.deadlines.networkDeadline });
      effects.push({ type: 'notify', to: 'lead', reason: 'network deadline at risk' });
      break;
    }
    case 'Withdraw': {
      const d = humanOnly(); if (d) return d;
      if (!has(actor, 'contact_agent', 'analyst')) return deny('FORBIDDEN', 'Not permitted');
      if (['filed', 'awaiting_h6_maker', 'awaiting_h6_checker', 'awaiting_final_letter'].includes(s.status))
        return deny('INVALID_STATE', 'Case cannot be withdrawn after filing');
      s.status = 'withdrawn';
      s = gate(s, null, now);
      ev('case.withdrawn', { reason: cmd.reason });
      break;
    }
    case 'RequestCustomerInfo': {
      const d = humanOnly(); if (d) return d;
      if (!has(actor, 'analyst', 'contact_agent')) return deny('FORBIDDEN', 'Analyst or contact-centre agent required');
      if (!has(actor, 'contact_agent') && !inQueue(actor, s)) return deny('FORBIDDEN', 'Analyst in the assigned queue required');
      const pausable: DisputeStatus[] = ['categorising', 'awaiting_h1', 'awaiting_h2', 'gathering_evidence', 'awaiting_h3'];
      if (!pausable.includes(s.status)) return deny('INVALID_STATE', `Customer information cannot be requested while the case is ${s.status}`);
      if (cmd.missingFields.length === 0) return deny('VALIDATION', 'Name at least one missing item');
      s.resumeStatus = s.status;
      s.customerInfoRequest = { missingFields: cmd.missingFields, requestedAt: now, requestedBy: actor.userId };
      s.status = 'awaiting_customer_info';
      s = gate(s, null, now);
      ev('customer_info.requested', { missingFields: cmd.missingFields });
      break;
    }
    case 'CustomerInfoReceived': {
      const d = humanOnly(); if (d) return d;
      if (!has(actor, 'analyst', 'contact_agent')) return deny('FORBIDDEN', 'Analyst or contact-centre agent required');
      if (s.status !== 'awaiting_customer_info') return deny('INVALID_STATE', 'The case is not waiting for customer information');
      const resume: DisputeStatus = s.resumeStatus ?? 'awaiting_h1';
      // Re-open the gate the case was waiting at, so the same person's step comes back in order.
      const gateFor: Partial<Record<DisputeStatus, GateId>> = { awaiting_h1: 'H1', awaiting_h2: 'H2', awaiting_h3: 'H3' };
      s.status = resume;
      s.resumeStatus = null;
      s.customerInfoRequest = null;
      s = gate(s, gateFor[resume] ?? null, now);
      ev('customer_info.received', { resumedAt: resume });
      break;
    }
    case 'Reassign': {
      const d = humanOnly(); if (d) return d;
      if (!has(actor, 'lead')) return deny('FORBIDDEN', 'Lead required');
      ev('case.reassigned', { from: s.queue, to: cmd.queue, ...(cmd.note ? { note: cmd.note } : {}) });
      // The hand-off note stays on the case, so the receiving analyst has the context.
      if (cmd.note) s.notes = [...s.notes, { by: actor.userId, at: now, text: `Handed to ${cmd.queue}: ${cmd.note}` }];
      s.queue = cmd.queue;
      break;
    }
    case 'AddNote': {
      const d = humanOnly(); if (d) return d;
      if (containsPan(cmd.text)) return deny('VALIDATION', 'Remove the card number from the note');
      s.notes = [...s.notes, { by: actor.userId, at: now, text: cmd.text }];
      ev('note.added', {});
      break;
    }
    case 'AttachEvidence': {
      const d = humanOnly(); if (d) return d;
      if (!has(actor, 'contact_agent', 'analyst')) return deny('FORBIDDEN', 'Contact-centre agent or analyst required');
      if (!has(actor, 'contact_agent') && !inQueue(actor, s)) return deny('FORBIDDEN', 'Analyst in the assigned queue required');
      if (containsPan(cmd.attachment)) return deny('VALIDATION', 'Remove the card number from the attachment metadata');
      if (!s.attachments.some((a) => a.id === cmd.attachment.id)) s.attachments = [...s.attachments, cmd.attachment];
      if (cmd.matchedItems && s.evidenceSuggestion) {
        s.evidenceSuggestion = { ...s.evidenceSuggestion, proposal: { ...s.evidenceSuggestion.proposal, items: cmd.matchedItems } };
      }
      ev('evidence.attached', { attachmentId: cmd.attachment.id, name: cmd.attachment.name, kind: cmd.attachment.kind });
      break;
    }
  }

  s = touch(s, actor);
  s.version = prev.version + 1;
  s.updatedAt = now;
  return { ok: true, state: s, events, effects };
}
