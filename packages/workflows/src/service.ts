import { randomUUID } from 'node:crypto';
import {
  IntakeInput, SYSTEM_ACTOR, applyBatchCommand, applyDisputeCommand, approvedItems, computeDeadlines, containsPan, issueApprovalToken,
  localDateOf, reasonCode, ruleTableFor, summarizeFraudHandoff, type Actor, type AppConfig, type BatchItem, type CalendarConfig, type DisputeCase,
  type DisputeCommand, type Effect, type FilingBatch, type MachineEvent, type Network,
} from '@rw/core';
import type { AuditInput, Store } from '@rw/db';
import { BudgetExceededError, type Agents } from '@rw/agents';
import type { McpHub } from '@rw/mcp';
import type { CardPlatform } from './card-platform.ts';
import type { ExternalNotifier } from './connectors.ts';

export type Result<T = DisputeCase> = { ok: true; value: T } | { ok: false; code: string; message: string; issues?: string[] };

export interface CrmSink { pushSummary(caseId: string, fields: Record<string, string | null>, idempotencyKey?: string): Promise<void> }

export interface ServiceDeps {
  store: Store;
  hub: McpHub;
  agents: Agents;
  config: AppConfig;
  calendar: CalendarConfig;
  cardPlatform: CardPlatform;
  crm: CrmSink;
  notifier?: ExternalNotifier;
  now: () => string;
}

// A letter always separates the date from the random part, so an id can never form a card-number-like digit run.
export const newCaseId = (ymd: string) => `D-${ymd.replace(/-/g, '')}-K${randomUUID().replace(/-/g, '').slice(0, 5).toUpperCase()}`;
export const OPEN_STATUSES = ['categorising', 'awaiting_h1', 'awaiting_h2', 'gathering_evidence', 'awaiting_h3', 'awaiting_customer_info', 'queued_for_filing', 'filed', 'awaiting_h6_maker', 'awaiting_h6_checker', 'awaiting_final_letter'];
const WF: { kind: 'workflow' } = { kind: 'workflow' };

/**
 * Workflow activities. Every case change goes through the pure gate machine here, so the gates are
 * enforced by the workflow engine and cannot be skipped by an API call (spec 6.6, 8.2).
 */
export class DisputeService {
  private locks = new Map<string, Promise<unknown>>();
  constructor(readonly d: ServiceDeps) {}

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(key, next.catch(() => undefined));
    return next;
  }

  private toAudit(c: { id: string; ruleVersion: string } | null, e: MachineEvent, actor: Actor, extra: Partial<AuditInput> = {}): AuditInput {
    const model = (e.details.model ?? null) as { modelId?: string; modelRole?: string; promptVersion?: string } | null;
    return {
      caseId: c?.id ?? null, actorId: e.actorId, actorKind: actor.kind, type: e.type, gate: e.gate ?? null, ruleVersion: c?.ruleVersion ?? null,
      modelId: model?.modelId ?? null, modelRole: model?.modelRole ?? null, promptVersion: model?.promptVersion ?? null, payload: e.details, at: this.d.now(), ...extra,
    };
  }

  // ------------------------------------------------------------------ intake (FR-01)
  async createCase(raw: unknown, actor: Actor, caseId?: string): Promise<Result> {
    if (actor.kind !== 'human' || !actor.roles.some((r) => ['contact_agent', 'analyst', 'customer'].includes(r))) return { ok: false, code: 'FORBIDDEN', message: 'Contact-centre agent, analyst or customer required' };
    if (containsPan(raw)) return { ok: false, code: 'VALIDATION', message: 'Remove the card number. Card numbers must not be entered.', issues: ['card number pattern detected'] };
    const p = IntakeInput.safeParse(raw);
    if (!p.success) return { ok: false, code: 'INCOMPLETE', message: 'The minimum data set is incomplete', issues: p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
    const intake = p.data;
    // One open dispute per transaction. A closed or withdrawn case does not block a new one.
    const open = await this.d.store.listCases('system', { statuses: OPEN_STATUSES, limit: 5000 });
    const existing = open.find((c) => c.intake.transactionId === intake.transactionId);
    if (existing) return { ok: false, code: 'DUPLICATE', message: `An open dispute already exists for this transaction (${existing.id}). Open that case instead.` };
    let txn = await this.d.hub.call<{ found: boolean; dataVersion?: string; transaction?: DisputeCase['merchant'] & { cardToken: string; customerRef: string } }>(
      'txn.get_by_token', { cardToken: intake.cardToken, transactionId: intake.transactionId }, WF);
    let dataVersion = txn.dataVersion ?? null;
    if (!txn.found) {
      const live = await this.d.cardPlatform.lookup(intake.transactionId, intake.cardToken); // rate-limited queue
      if (live) { txn = { found: true, transaction: live }; dataVersion = 'card-platform-live'; await this.d.store.upsertTxns([live], 'card-platform-live', this.d.now()); }
    }
    if (!txn.found || !txn.transaction) return { ok: false, code: 'INCOMPLETE', message: 'This card token and transaction reference do not match a transaction on the card platform. Check both values against the card platform.', issues: ['transactionId'] };
    const t = txn.transaction;
    if (t.customerRef !== intake.customerRef) return { ok: false, code: 'INCOMPLETE', message: 'Customer reference does not match the transaction', issues: ['customerRef'] };
    if (intake.amountMinor > t.amountMinor) return { ok: false, code: 'INCOMPLETE', message: 'Disputed amount exceeds the transaction amount', issues: ['amountMinor'] };
    const disputeDate = localDateOf(intake.receivedAt, this.d.calendar);
    const table = ruleTableFor(await this.d.store.ruleTables(), disputeDate);
    const now = this.d.now();
    const { cardToken: _ct, customerRef: _cr, ...merchant } = t;
    const c: DisputeCase = {
      id: caseId ?? newCaseId(disputeDate),
      version: 1, status: 'categorising', queue: t.network === 'NETWORK_A' ? 'disputes-a' : 'disputes-b', network: t.network, intake,
      merchant, ruleVersion: table.version,
      deadlines: computeDeadlines({ transactionDate: intake.transactionDate, receivedAt: intake.receivedAt, network: t.network, reasonCode: null, stage: 'chargeback' }, table, this.d.calendar),
      pendingGate: null, gateOpenedAt: null, categorySuggestion: null, category: null, tempCredit: null, evidenceSuggestion: null, evidence: null,
      filing: null, posting: null, letters: [], manualReason: null, escalated: false, touchedBy: [actor.userId], attachments: [], notes: [], createdAt: now, updatedAt: now,
    };
    await this.d.store.insertCaseAndAudit(c, [{ caseId: c.id, actorId: actor.userId, actorKind: 'human', type: 'case.created', ruleVersion: table.version, dataVersion, payload: { channel: intake.channel, provisionalDeadlines: c.deadlines }, at: now }], [
      { type: 'run_categoriser' },
      { type: 'notify_channel', channel: intake.channel, kind: 'case.created', status: c.status },
    ]);
    await this.runEffects(c.id);
    return { ok: true, value: (await this.d.store.getCase(c.id))! };
  }

  // ------------------------------------------------------------------ commands
  async applyCommand(caseId: string, cmd: DisputeCommand, actor: Actor): Promise<Result> {
    const r = await this.serial(caseId, async () => {
      const prev = await this.d.store.getCase(caseId, actor.kind === 'system' ? 'system' : actor);
      if (!prev) return { res: { ok: false as const, code: 'NOT_FOUND', message: 'Case not found or not in your queues' }, effects: [] as Effect[] };
      const enriched = await this.enrich(prev, cmd);
      if ('error' in enriched) return { res: { ok: false as const, code: 'VALIDATION', message: enriched.error }, effects: [] as Effect[] };
      const m = applyDisputeCommand(prev, enriched.cmd, actor, this.d.now());
      if (!m.ok) {
        await this.d.store.appendAudit([{ caseId, actorId: actor.userId, actorKind: actor.kind, type: 'command.rejected', payload: { command: cmd.type, code: m.code, message: m.message }, at: this.d.now() }]);
        return { res: { ok: false as const, code: m.code, message: m.message }, effects: [] as Effect[] };
      }
      const audit = m.events.map((e) => this.toAudit(m.state, e, actor));
      if (m.state.status === 'handed_off_fraud' && prev.status !== 'handed_off_fraud') {
        audit.push({ caseId, actorId: 'system:fraud-handoff', actorKind: 'system', type: 'fraud.handoff_packet', payload: { ...summarizeFraudHandoff(m.state, this.d.now()) }, at: this.d.now() });
      }
      await this.d.store.saveCaseAndAudit(m.state, prev.version, audit, m.effects);
      return { res: { ok: true as const, value: m.state }, effects: m.effects };
    });
    if (r.effects.length) await this.runEffects(caseId);
    if (!r.res.ok) return r.res;
    return { ok: true, value: (await this.d.store.getCase(caseId)) ?? r.res.value };
  }

  /** Server-side enrichment: deadlines are recomputed from the rule table, never taken from the client. */
  private async enrich(c: DisputeCase, cmd: DisputeCommand): Promise<{ cmd: DisputeCommand } | { error: string }> {
    if (cmd.type === 'AttachEvidence' && c.evidenceSuggestion) {
      const nextAtts = c.attachments.some((a) => a.id === cmd.attachment.id) ? c.attachments : [...c.attachments, cmd.attachment];
      const checked = await this.d.hub.call<{ items: DisputeCase['evidence'] extends infer _ ? NonNullable<DisputeCase['evidence']>['items'] : never }>(
        'evidence.check_attachment', { items: c.evidenceSuggestion.proposal.items, attachments: nextAtts, caseId: c.id, expectedAmountMinor: c.intake.amountMinor, merchantName: c.merchant?.tradingName ?? '' }, WF);
      return { cmd: { ...cmd, matchedItems: checked.items } };
    }
    if (cmd.type === 'ConfirmCategory') {
      // Fraud suspicion routes to Fraud Risk and has no network reason code to validate.
      if (cmd.category === 'fraud_suspected') return { cmd };
      try {
        const table = ruleTableFor(await this.d.store.ruleTables(), localDateOf(c.intake.receivedAt, this.d.calendar));
        const rule = reasonCode(table, c.network, cmd.reasonCode);
        if (!rule) return { error: `Reason code ${cmd.reasonCode} is not in the ${c.network} rule table` };
        if (!rule.categories.includes(cmd.category)) return { error: `Reason code ${cmd.reasonCode} does not apply to category ${cmd.category}` };
      } catch (e) {
        return { error: (e as Error).message };
      }
      return { cmd };
    }
    if (cmd.type !== 'ConfirmReasonCodeEvidence') return { cmd };
    try {
      const table = ruleTableFor(await this.d.store.ruleTables(), localDateOf(c.intake.receivedAt, this.d.calendar));
      const representmentAt = c.filing?.stage === 'pre_arbitration' ? (await this.d.store.listAudit({ caseId: c.id, types: ['network.outcome'] })).at(-1)?.at : undefined;
      const newDeadlines = computeDeadlines({
        transactionDate: c.intake.transactionDate, receivedAt: c.intake.receivedAt, network: c.network, reasonCode: cmd.reasonCode,
        stage: c.filing?.stage ?? 'chargeback', ...(representmentAt ? { stageStartedAt: representmentAt } : {}),
      }, table, this.d.calendar);
      return { cmd: { ...cmd, newDeadlines } };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  private isShadow(capability: string): boolean {
    return this.d.config.SHADOW_CAPABILITIES.split(',').map((s) => s.trim()).filter(Boolean).includes(capability);
  }

  private sys(caseId: string, cmd: DisputeCommand) { return this.applyCommand(caseId, cmd, SYSTEM_ACTOR); }

  // ------------------------------------------------------------------ effects
  async runEffects(caseId?: string): Promise<void> {
    for (;;) {
      const row = await this.d.store.claimWorkflowEffect(this.d.now(), caseId);
      if (!row) return;
      const { id: effectId, caseId: effectCaseId, effect: e } = row;
      const c = await this.d.store.getCase(effectCaseId);
      if (!c) { await this.d.store.completeWorkflowEffect(effectId, this.d.now()); continue; }
      try {
        switch (e.type) {
          case 'run_categoriser': {
            try {
              const suggestion = await this.d.agents.categorise(c);
              if (this.isShadow('categoriser')) {
                await this.d.store.appendAudit([{ caseId: effectCaseId, actorId: 'system:shadow', actorKind: 'system', type: 'category.shadow_suggested', ruleVersion: suggestion.ruleVersion, modelId: suggestion.model?.modelId ?? null, modelRole: suggestion.model?.modelRole ?? null, promptVersion: suggestion.model?.promptVersion ?? null, payload: { proposal: suggestion.proposal, critic: suggestion.critic.verdict, shownConfidence: suggestion.shownConfidence }, at: this.d.now() }]);
                await this.sys(effectCaseId, { type: 'AgentUnavailable', step: 'categorise', reason: 'Shadow mode: suggestion logged, not shown (spec 10.3)' });
              } else {
                await this.sys(effectCaseId, { type: 'RecordCategorySuggestion', suggestion, confidenceThreshold: this.d.config.CONFIDENCE_THRESHOLD });
              }
            } catch (err) {
              await this.agentFailed(effectCaseId, 'categorise', err);
            }
            break;
          }
          case 'run_evidence': {
            try {
              if ((await this.d.store.killSwitches()).filing_suggestions === false) throw new Error('Capability filing_suggestions is switched off');
              const suggestion = await this.d.agents.gatherEvidence(c);
              if (this.isShadow('evidence') || this.isShadow('filing_suggestions')) {
                await this.d.store.appendAudit([{ caseId: effectCaseId, actorId: 'system:shadow', actorKind: 'system', type: 'evidence.shadow_suggested', ruleVersion: suggestion.ruleVersion, modelId: suggestion.model?.modelId ?? null, modelRole: suggestion.model?.modelRole ?? null, promptVersion: suggestion.model?.promptVersion ?? null, payload: { proposal: suggestion.proposal, critic: suggestion.critic.verdict }, at: this.d.now() }]);
                await this.sys(effectCaseId, { type: 'AgentUnavailable', step: 'evidence', reason: 'Shadow mode: suggestion logged, not shown (spec 10.3)' });
              } else {
                await this.sys(effectCaseId, { type: 'RecordEvidenceSuggestion', suggestion });
              }
            } catch (err) {
              await this.agentFailed(effectCaseId, 'evidence', err);
            }
            break;
          }
          case 'draft_letter': {
            const stableLetterId = `L-${effectId.replace(/[^A-Za-z0-9]/g, '').slice(-12)}`;
            if (!c.letters.some((letter) => letter.letterId === stableLetterId)) {
              const draft = await this.d.agents.draftLetter(c, e.purpose, stableLetterId, e.missingFields);
              await this.sys(effectCaseId, { type: 'LetterDrafted', draft, requestedBy: e.requestedBy });
            }
            break;
          }
          case 'send_letter': {
            const letter = c.letters.find((l) => l.letterId === e.letterId);
            if (!letter) break;
            if (letter.status !== 'sent') {
              const token = issueApprovalToken({ kind: 'letter', subject: letter.letterId, items: [effectCaseId], approvers: e.approvals, contentHash: letter.contentHash }, this.d.config.APPROVAL_TOKEN_SECRET, this.d.config.APPROVAL_TOKEN_TTL_SECONDS);
              await this.d.hub.call('templates.send', { caseId: effectCaseId, letterId: letter.letterId, approvalToken: token }, WF);
              await this.sys(effectCaseId, { type: 'LetterSent', letterId: letter.letterId });
            }
            await this.d.notifier?.notifyChannel(c.intake.channel, { kind: 'letter.sent', caseId: effectCaseId, status: c.status, detail: letter.purpose, idempotencyKey: effectId });
            break;
          }
          case 'notify_channel':
            await this.d.notifier?.notifyChannel(e.channel, { kind: e.kind, caseId: effectCaseId, status: e.status, detail: e.detail, idempotencyKey: effectId });
            break;
          case 'notify':
            await this.d.store.notify(e.to, e.reason, effectCaseId, this.d.now(), effectId);
            break;
          case 'crm_summary': {
            // Small agreed summary field set only (JTBD 6, CRM).
            const fields = { caseId: c.id, status: c.status, pendingGate: c.pendingGate, latestSafeFiling: c.deadlines.latestSafeFiling, rbiTempCreditDue: c.deadlines.rbiTempCreditDue };
            await this.d.crm.pushSummary(c.id, fields, effectId);
            break;
          }
          case 'enqueue_filing':
            break; // picked up by the next batch proposal
        }
        await this.d.store.completeWorkflowEffect(effectId, this.d.now());
      } catch (err) {
        const message = (err as Error).message;
        const backoffMs = Math.min(5 * 60_000, 1000 * 2 ** Math.min(row.attempts - 1, 8));
        const failedAt = this.d.now();
        await this.d.store.retryWorkflowEffect(effectId, message, new Date(Date.parse(failedAt) + backoffMs).toISOString(), failedAt);
        await this.d.store.appendAudit([{ caseId: effectCaseId, actorId: 'system:workflow', actorKind: 'system', type: 'effect.failed', payload: { effect: e.type, attempt: row.attempts, error: message.slice(0, 300), retryInMs: backoffMs }, at: failedAt }]);
        await this.d.store.notify('lead', `effect ${e.type} failed; retry scheduled: ${message.slice(0, 300)}`, effectCaseId, failedAt, `${effectId}:failure:${row.attempts}`);
        return;
      }
    }
  }

  /** Retry durable follow-up work after a transient error or process restart. */
  async retryPendingEffects(): Promise<void> { await this.runEffects(); }

  private async agentFailed(caseId: string, step: 'categorise' | 'evidence', err: unknown) {
    if (err instanceof BudgetExceededError) {
      await this.sys(caseId, { type: 'BudgetExceeded', tokensUsed: err.used });
      return;
    }
    await this.sys(caseId, { type: 'AgentUnavailable', step, reason: `${(err as Error).name}: ${(err as Error).message}`.slice(0, 200) });
  }

  // ------------------------------------------------------------------ filing batches (H4)
  async proposeBatch(network: Network, actor: Actor): Promise<Result<FilingBatch>> {
    const proposal = await this.d.hub.call<{ id: string; network: Network; businessDate: string; cutoffAt: string; items: Omit<BatchItem, 'decision' | 'decidedBy'>[] }>('filing.propose_batch', { network }, WF);
    return this.serial(`batch:${proposal.id}`, async () => {
      const prev = await this.d.store.getBatch(proposal.id);
      const r = applyBatchCommand(prev, { type: 'ProposeBatch', ...proposal }, actor, this.d.now());
      if (!r.ok) return { ok: false, code: r.code, message: r.message };
      await this.d.store.saveBatchAndAudit(r.state, this.d.now(), r.events.map((e) => ({ batchId: r.state.id, actorId: e.actorId, actorKind: actor.kind, type: e.type, payload: e.details, at: this.d.now() })));
      return { ok: true, value: r.state };
    });
  }

  async decideBatch(batchId: string, cmd: { type: 'DecideItem'; caseId: string; decision: 'approved' | 'rejected' } | { type: 'ApproveAllPassed' }, actor: Actor): Promise<Result<FilingBatch>> {
    return this.serial(`batch:${batchId}`, async () => {
      const prev = await this.d.store.getBatch(batchId);
      const r = applyBatchCommand(prev, cmd, actor, this.d.now());
      if (!r.ok) {
        await this.d.store.appendAudit([{ batchId, actorId: actor.userId, actorKind: actor.kind, type: 'command.rejected', gate: 'H4', payload: { code: r.code, message: r.message }, at: this.d.now() }]);
        return { ok: false, code: r.code, message: r.message };
      }
      await this.d.store.saveBatchAndAudit(r.state, this.d.now(), r.events.map((e) => ({ batchId, caseId: (e.details.caseId as string) ?? null, actorId: e.actorId, actorKind: actor.kind, type: e.type, gate: 'H4', payload: e.details, at: this.d.now() })));
      return { ok: true, value: r.state };
    });
  }

  /** Submit approved items only. Rejected items return to H3; pending items roll to the next batch. */
  async submitBatch(batchId: string): Promise<Result<FilingBatch>> {
    const out = await this.serial(`batch:${batchId}`, async () => {
      const b = await this.d.store.getBatch(batchId);
      if (!b || b.status !== 'proposed') return { res: { ok: false as const, code: 'INVALID_STATE', message: 'No proposed batch' }, b: null };
      const approved = approvedItems(b);
      if (!approved.length) return { res: { ok: false as const, code: 'VALIDATION', message: 'No approved items to submit' }, b: null };
      const approvers = [...new Set(approved.map((i) => i.decidedBy!))];
      const token = issueApprovalToken({ kind: 'filing', subject: b.id, items: approved.map((i) => i.caseId), approvers, contentHash: null }, this.d.config.APPROVAL_TOKEN_SECRET, this.d.config.APPROVAL_TOKEN_TTL_SECONDS);
      const sub = await this.d.hub.call<{ fileKey: string }>('filing.submit_batch', { batchId: b.id, approvalToken: token }, WF);
      const r = applyBatchCommand(b, { type: 'MarkSubmitted', fileKey: sub.fileKey }, SYSTEM_ACTOR, this.d.now());
      if (!r.ok) return { res: { ok: false as const, code: r.code, message: r.message }, b: null };
      await this.d.store.saveBatchAndAudit(r.state, this.d.now(), r.events.map((e) => ({ batchId: b.id, actorId: e.actorId, actorKind: 'system' as const, type: e.type, payload: { ...e.details, fileKey: sub.fileKey, approvers }, at: this.d.now() })));
      await this.d.notifier?.notifyPortalStaged({ batchId: b.id, fileKey: sub.fileKey, itemCount: approved.length });
      return { res: { ok: true as const, value: r.state }, b: r.state };
    });
    if (out.b) {
      for (const i of out.b.items) {
        if (i.decision === 'approved') await this.sys(i.caseId, { type: 'FilingSubmitted', batchId: out.b.id });
        if (i.decision === 'rejected') await this.sys(i.caseId, { type: 'FilingItemRejected', batchId: out.b.id, reason: `rejected by ${i.decidedBy}` });
      }
    }
    return out.res;
  }

  /** Read back the network response file (JTBD 6). Format: case_ref,outcome[,rebuttal_note] per line. */
  async ingestNetworkResponse(csv: string, actor: Actor): Promise<Result<{ applied: number; rejected: string[] }>> {
    if (!actor.roles.includes('approver')) return { ok: false, code: 'FORBIDDEN', message: 'Approver required' };
    if (containsPan(csv)) return { ok: false, code: 'VALIDATION', message: 'Response file contains a card number pattern' };
    let applied = 0;
    const rejected: string[] = [];
    for (const line of csv.split(/\r?\n/).slice(1).filter(Boolean)) {
      const [caseId, outcome, ...rest] = line.split(',').map((s) => s.trim());
      const rebuttalNote = rest.join(', ').slice(0, 400);
      if (!caseId || !['won', 'representment', 'lost'].includes(outcome ?? '')) { rejected.push(line); continue; }
      const c = await this.d.store.getCase(caseId);
      let newDeadlines: DisputeCase['deadlines'] | undefined;
      if (c && outcome === 'representment') {
        const table = ruleTableFor(await this.d.store.ruleTables(), localDateOf(c.intake.receivedAt, this.d.calendar));
        newDeadlines = computeDeadlines({ transactionDate: c.intake.transactionDate, receivedAt: c.intake.receivedAt, network: c.network, reasonCode: c.evidence?.reasonCode ?? null, stage: 'pre_arbitration', stageStartedAt: this.d.now() }, table, this.d.calendar);
      }
      const r = await this.sys(caseId, { type: 'NetworkOutcome', outcome: outcome as 'won', ...(newDeadlines ? { newDeadlines } : {}) });
      if (r.ok) {
        applied++;
        if (rebuttalNote) await this.d.store.appendAudit([{ caseId, actorId: actor.userId, actorKind: 'human', type: 'network.rebuttal', payload: { outcome, note: rebuttalNote }, at: this.d.now() }]);
      } else rejected.push(`${line} (${r.message})`);
    }
    return { ok: true, value: { applied, rejected } };
  }

  // ------------------------------------------------------------------ scheduled sweep (no model calls, spec 13)
  async sweep(): Promise<{ escalated: string[]; timedOut: string[]; submitted: string[] }> {
    const now = this.d.now();
    const escalated: string[] = [];
    const timedOut: string[] = [];
    const submitted: string[] = [];
    for (const c of await this.d.store.listCases('system', { statuses: OPEN_STATUSES })) {
      const r = await this.sweepCase(c.id);
      if (r === 'escalated') escalated.push(c.id);
      if (r === 'timed_out') timedOut.push(c.id);
    }
    for (const b of await this.d.store.listBatches(10)) {
      if (b.status === 'proposed' && Date.parse(b.cutoffAt) - Date.parse(now) <= 15 * 60_000 && now < b.cutoffAt && approvedItems(b).length) {
        if ((await this.submitBatch(b.id)).ok) submitted.push(b.id);
      }
    }
    return { escalated, timedOut, submitted };
  }

  /** Deadline escalation and gate timeout for one case. Deterministic, no model call. */
  async sweepCase(caseId: string): Promise<'escalated' | 'timed_out' | null> {
    const c = await this.d.store.getCase(caseId);
    if (!c || c.escalated || !OPEN_STATUSES.includes(c.status)) return null;
    const now = this.d.now();
    if (c.status !== 'filed' && !c.filing?.filedAt && now >= c.deadlines.escalateAt)
      return (await this.sys(c.id, { type: 'DeadlineEscalation' })).ok ? 'escalated' : null;
    if (c.pendingGate && c.gateOpenedAt && Date.parse(now) - Date.parse(c.gateOpenedAt) >= this.d.config.GATE_TIMEOUT_HOURS * 3600_000)
      return (await this.sys(c.id, { type: 'GateTimeout' })).ok ? 'timed_out' : null;
    return null;
  }

  /** Timer targets for the Temporal workflow (next escalation or gate timeout). */
  async timers(caseId: string): Promise<{ terminal: boolean; nextAt: string | null }> {
    const c = await this.d.store.getCase(caseId);
    if (!c || !OPEN_STATUSES.includes(c.status)) return { terminal: true, nextAt: null };
    const cands = [c.escalated || c.filing?.filedAt ? null : c.deadlines.escalateAt, c.pendingGate && c.gateOpenedAt && !c.escalated ? new Date(Date.parse(c.gateOpenedAt) + this.d.config.GATE_TIMEOUT_HOURS * 3600_000).toISOString() : null].filter((x): x is string => Boolean(x));
    return { terminal: false, nextAt: cands.sort()[0] ?? null };
  }
}
