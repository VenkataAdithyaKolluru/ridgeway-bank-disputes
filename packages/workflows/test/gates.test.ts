import { afterEach, describe, expect, it } from 'vitest';
import { containsPan, issueApprovalToken, sha256, type DisputeCommand } from '@rw/core';
import { newCaseId } from '../src/index.ts';
import { LlmRouter, ProviderError, stubProvider, type Provider } from '@rw/llm';
import { STUB_HANDLERS } from '@rw/agents';
import { ToolDeniedError } from '@rw/mcp';
import { ADMIN, AGENT, ANALYST, ANALYST_APPROVER, ANALYST_B_ONLY, APPROVER, APPROVER2, GOLDEN, LEAD, SECRET, goldenBy, kit, toQueued, type Kit } from './kit.ts';

let k: Kit;
afterEach(async () => { await k?.close(); k = undefined as unknown as Kit; });

describe('FR-01 intake and FR-02 merchant descriptor', () => {
  it('rejects incomplete records with the missing fields listed', async () => {
    k = await kit();
    const { transactionId: _t, ...partial } = GOLDEN[0]!.intake;
    const r = await k.engine.intake(partial, AGENT);
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.code).toBe('INCOMPLETE'); expect(r.issues?.join()).toContain('transactionId'); }
  });
  it('rejects a card number anywhere in the record', async () => {
    k = await kit();
    const r = await k.engine.intake({ ...GOLDEN[0]!.intake, customerStatement: 'charged on 4111 1111 1111 1111 twice' }, AGENT);
    expect(r.ok).toBe(false);
  });
  it('rejects a transaction that does not match the card token', async () => {
    k = await kit();
    const r = await k.engine.intake({ ...GOLDEN[0]!.intake, cardToken: 'tok_ZZZZZZZZZZZZZZZZ0000' }, AGENT);
    expect(r.ok).toBe(false);
  });
  it('accepts all four channels and attaches the merchant descriptor from the warehouse', async () => {
    k = await kit();
    for (const [i, channel] of (['app', 'phone', 'email', 'branch'] as const).entries()) {
      const g = GOLDEN[i]!;
      const r = await k.engine.intake({ ...g.intake, channel }, AGENT);
      expect(r.ok).toBe(true);
      if (r.ok) { expect(r.value.merchant?.tradingName).toBeTruthy(); expect(r.value.merchant?.location).toBeTruthy(); }
    }
  });
});

describe('FR-03 categorisation and gate H1', () => {
  it('routes high confidence, Critic-passed suggestions past H1 to H2 with the rule version', async () => {
    k = await kit();
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    expect(r.ok && r.value.status).toBe('awaiting_h2');
    if (r.ok) {
      expect(r.value.categorySuggestion?.ruleVersion).toMatch(/^R2026\./);
      expect(r.value.categorySuggestion?.model?.modelId).toContain('stub');
    }
  });
  it('routes low confidence to H1 and lets only an analyst in the queue confirm it', async () => {
    k = await kit({ CONFIDENCE_THRESHOLD: '0.99' });
    const g = goldenBy('duplicate', 'NETWORK_A');
    const r = await k.engine.intake(g.intake, AGENT);
    if (!r.ok) throw new Error(r.message);
    expect(r.value.status).toBe('awaiting_h1');
    const cmd = { type: 'ConfirmCategory' as const, category: 'duplicate' as const, reasonCode: g.labels.reasonCode };
    expect((await k.engine.command(r.value.id, cmd, APPROVER)).ok).toBe(false);
    const other = await k.engine.command(r.value.id, cmd, ANALYST_B_ONLY);
    expect(other.ok).toBe(false); // row-level security hides other queues
    const ok = await k.engine.command(r.value.id, cmd, ANALYST);
    expect(ok.ok && ok.value.status).toBe('awaiting_h2');
  });
  it('refuses H3 with unmatched required evidence or a reference to an attachment that is not on the case', async () => {
    k = await kit({ CONFIDENCE_THRESHOLD: '0.99' });
    const g = goldenBy('duplicate', 'NETWORK_A');
    const r = await k.engine.intake(g.intake, AGENT);
    if (!r.ok) throw new Error(r.message);
    let c = (await k.engine.command(r.value.id, { type: 'ConfirmCategory', category: 'duplicate', reasonCode: g.labels.reasonCode }, ANALYST));
    if (!c.ok) throw new Error(c.message);
    const h2 = await k.engine.command(r.value.id, { type: 'DecideTempCredit', decision: 'grant', amountMinor: g.intake.amountMinor, reason: 'RBI shadow credit window' }, APPROVER);
    if (!h2.ok) throw new Error(h2.message);
    const sug = h2.value.evidenceSuggestion!.proposal;
    const unmatched = await k.engine.command(r.value.id, { type: 'ConfirmReasonCodeEvidence', reasonCode: sug.reasonCode, items: sug.items.map((i) => ({ ...i, satisfiedBy: null })) }, ANALYST);
    expect(unmatched.ok).toBe(false);
    const dangling = await k.engine.command(r.value.id, { type: 'ConfirmReasonCodeEvidence', reasonCode: sug.reasonCode, items: sug.items.map((i) => ({ ...i, satisfiedBy: 'att_not_on_case' })) }, ANALYST);
    expect(dangling.ok).toBe(false);
    expect((await k.store.getCase(r.value.id))?.status).toBe('awaiting_h3');
  });
  it('refuses a second open dispute for the same transaction, and allows one after the first is withdrawn', async () => {
    k = await kit({});
    const g = goldenBy('duplicate', 'NETWORK_A');
    const first = await k.engine.intake(g.intake, AGENT);
    if (!first.ok) throw new Error(first.message);
    const dup = await k.engine.intake(g.intake, AGENT);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe('DUPLICATE');
    expect((await k.engine.command(first.value.id, { type: 'Withdraw', reason: 'Customer withdrew the dispute' }, ANALYST)).ok).toBe(true);
    expect((await k.engine.intake(g.intake, AGENT)).ok).toBe(true);
  });
  it('pauses a case for customer information and returns it to the same gate when the information arrives', async () => {
    k = await kit({ CONFIDENCE_THRESHOLD: '0.99' });
    const g = goldenBy('duplicate', 'NETWORK_A');
    const r = await k.engine.intake(g.intake, AGENT);
    if (!r.ok) throw new Error(r.message);
    expect(r.value.status).toBe('awaiting_h1');
    expect(r.value.deadlines.explanationDue).toBeTruthy();
    const asked = await k.engine.command(r.value.id, { type: 'RequestCustomerInfo', missingFields: ['Proof of return or return attempt'] }, ANALYST);
    expect(asked.ok && asked.value.status).toBe('awaiting_customer_info');
    expect(asked.ok && asked.value.customerInfoRequest?.missingFields).toEqual(['Proof of return or return attempt']);
    const refused = await k.engine.command(r.value.id, { type: 'DecideTempCredit', decision: 'grant', amountMinor: 1, reason: 'Not allowed while paused' }, APPROVER);
    expect(refused.ok).toBe(false);
    const back = await k.engine.command(r.value.id, { type: 'CustomerInfoReceived' }, ANALYST);
    expect(back.ok && back.value.status).toBe('awaiting_h1');
    expect(back.ok && back.value.customerInfoRequest).toBeNull();
  });
  it('rejects an H1 reason code that is unknown or does not fit the category', async () => {
    k = await kit({ CONFIDENCE_THRESHOLD: '0.99' });
    const g = goldenBy('duplicate', 'NETWORK_A');
    const r = await k.engine.intake(g.intake, AGENT);
    if (!r.ok) throw new Error(r.message);
    const unknown = await k.engine.command(r.value.id, { type: 'ConfirmCategory', category: 'duplicate', reasonCode: 'ZZ-999' }, ANALYST);
    expect(unknown.ok).toBe(false);
    const mismatch = await k.engine.command(r.value.id, { type: 'ConfirmCategory', category: 'duplicate', reasonCode: 'A-16' }, ANALYST);
    expect(mismatch.ok).toBe(false);
    expect((await k.store.getCase(r.value.id))?.status).toBe('awaiting_h1');
  });
  it('records an override when the analyst changes the suggestion', async () => {
    k = await kit({ CONFIDENCE_THRESHOLD: '0.99' });
    const g = goldenBy('duplicate', 'NETWORK_A');
    const r = await k.engine.intake(g.intake, AGENT);
    if (!r.ok) throw new Error();
    const ok = await k.engine.command(r.value.id, { type: 'ConfirmCategory', category: 'amount_incorrect', reasonCode: 'A-12' }, ANALYST);
    expect(ok.ok && ok.value.category?.overridden).toBe(true);
    const ev = (await k.store.listAudit({ caseId: r.value.id, types: ['gate.confirmed'] }))[0]!;
    expect(ev.gate).toBe('H1');
    expect(ev.actorId).toBe('ana.one');
    expect(ev.ruleVersion).toMatch(/^R2026/);
    expect(ev.payload.overridden).toBe(true);
  });
  it('hands fraud to Fraud Risk only after a person confirms (out of scope for disputes)', async () => {
    k = await kit();
    const g = goldenBy('fraud_suspected');
    const r = await k.engine.intake(g.intake, AGENT);
    if (!r.ok) throw new Error(r.message);
    expect(r.value.status).toBe('awaiting_h1');
    const done = await k.engine.command(r.value.id, { type: 'ConfirmCategory', category: 'fraud_suspected', reasonCode: 'X-FRAUD' }, ANALYST);
    expect(done.ok && done.value.status).toBe('handed_off_fraud');
    expect((await k.store.listNotifications('fraud_risk')).length).toBe(1);
  });
});

describe('Gate H2 temporary credit', () => {
  it('requires the approver role and rejects credit above the disputed amount', async () => {
    k = await kit();
    const g = goldenBy('duplicate');
    const r = await k.engine.intake(g.intake, AGENT);
    if (!r.ok) throw new Error();
    expect((await k.engine.command(r.value.id, { type: 'DecideTempCredit', decision: 'grant', amountMinor: 100, reason: 'x y z' }, ANALYST)).ok).toBe(false);
    expect((await k.engine.command(r.value.id, { type: 'DecideTempCredit', decision: 'grant', amountMinor: g.intake.amountMinor + 1, reason: 'too much' }, APPROVER)).ok).toBe(false);
    const ok = await k.engine.command(r.value.id, { type: 'DecideTempCredit', decision: 'grant', amountMinor: g.intake.amountMinor, reason: 'RBI window' }, APPROVER);
    expect(ok.ok && ok.value.status).toBe('awaiting_h3'); // evidence agent ran
  });
});

describe('Gate H3 and FR-06 evidence', () => {
  it('lists the rule-table evidence and recomputes the deadline from the confirmed code server side', async () => {
    k = await kit();
    const g = goldenBy('cancelled_recurring', 'NETWORK_A');
    const c = await toQueued(k, g);
    expect(c.status).toBe('queued_for_filing');
    expect(c.evidence?.items.map((i) => i.id)).toEqual(expect.arrayContaining(g.labels.requiredEvidence));
    expect(c.deadlines.latestSafeFiling < c.deadlines.networkDeadline).toBe(true);
  });
  it('cannot be reached by skipping H2 (system commands and out-of-order commands are rejected)', async () => {
    k = await kit();
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    if (!r.ok) throw new Error();
    const skip = await k.engine.command(r.value.id, { type: 'ConfirmReasonCodeEvidence', reasonCode: 'A-11', items: [{ id: 'both_transaction_records', label: 'x', required: true, satisfiedBy: null }] }, ANALYST);
    expect(skip.ok).toBe(false);
    const sys = await k.service.applyCommand(r.value.id, { type: 'FilingSubmitted', batchId: 'x' } as DisputeCommand, ANALYST);
    expect(sys.ok).toBe(false);
    expect((await k.store.listAudit({ caseId: r.value.id, types: ['command.rejected'] })).length).toBe(2);
  });
});

describe('Gate H4 filing batch and FR-05', () => {
  it('holds items until an approver confirms each, then stages an idempotent bulk file with tokens only', async () => {
    k = await kit();
    const a = await toQueued(k, goldenBy('duplicate', 'NETWORK_A'));
    const b = await toQueued(k, goldenBy('not_received', 'NETWORK_A'));
    const batch = await k.engine.proposeBatch('NETWORK_A', LEAD);
    if (!batch.ok) throw new Error(batch.message);
    expect(batch.value.items.map((i) => i.caseId).sort()).toEqual([a.id, b.id].sort());
    expect((await k.engine.submitBatch(batch.value.id, APPROVER)).ok).toBe(false); // nothing approved
    expect((await k.engine.decideBatch(batch.value.id, { type: 'DecideItem', caseId: a.id, decision: 'approved' }, ANALYST)).ok).toBe(false);
    expect((await k.engine.decideBatch(batch.value.id, { type: 'DecideItem', caseId: a.id, decision: 'approved' }, APPROVER)).ok).toBe(true);
    const sub = await k.engine.submitBatch(batch.value.id, APPROVER);
    expect(sub.ok).toBe(true);
    const file = (await k.staging.get(`filing/${batch.value.id}.csv`))!.toString();
    expect(file).toContain(a.id);
    expect(file).not.toContain(b.id); // unapproved item rolls to the next batch
    expect(containsPan(file)).toBe(false);
    expect((await k.store.getCase(a.id))!.status).toBe('filed');
    expect((await k.store.getCase(b.id))!.status).toBe('queued_for_filing');
    expect((await k.engine.submitBatch(batch.value.id, APPROVER)).ok).toBe(false);
  });
  it('enforces segregation of duties: the H3 preparer and the batch preparer cannot approve', async () => {
    k = await kit();
    const a = await toQueued(k, goldenBy('duplicate', 'NETWORK_A'), ANALYST_APPROVER);
    const batch = await k.engine.proposeBatch('NETWORK_A', APPROVER2);
    if (!batch.ok) throw new Error();
    const self = await k.engine.decideBatch(batch.value.id, { type: 'DecideItem', caseId: a.id, decision: 'approved' }, ANALYST_APPROVER);
    expect(self.ok || self.code).toBe('SEGREGATION_OF_DUTIES');
    const prep = await k.engine.decideBatch(batch.value.id, { type: 'DecideItem', caseId: a.id, decision: 'approved' }, APPROVER2);
    expect(prep.ok || prep.code).toBe('SEGREGATION_OF_DUTIES');
  });
  it('returns rejected items to H3', async () => {
    k = await kit();
    const a = await toQueued(k, goldenBy('duplicate', 'NETWORK_A'));
    const b = await toQueued(k, goldenBy('not_received', 'NETWORK_A'));
    const batch = await k.engine.proposeBatch('NETWORK_A', LEAD);
    if (!batch.ok) throw new Error();
    await k.engine.decideBatch(batch.value.id, { type: 'DecideItem', caseId: a.id, decision: 'approved' }, APPROVER);
    await k.engine.decideBatch(batch.value.id, { type: 'DecideItem', caseId: b.id, decision: 'rejected' }, APPROVER);
    await k.engine.submitBatch(batch.value.id, APPROVER);
    expect((await k.store.getCase(b.id))!.status).toBe('awaiting_h3');
  });
  it('no agent or API caller can reach submit, and forged or replayed tokens are refused', async () => {
    k = await kit();
    const a = await toQueued(k, goldenBy('duplicate', 'NETWORK_A'));
    const batch = await k.engine.proposeBatch('NETWORK_A', LEAD);
    if (!batch.ok) throw new Error();
    const token = issueApprovalToken({ kind: 'filing', subject: batch.value.id, items: [a.id], approvers: ['apr.one'], contentHash: null }, SECRET, 60);
    await expect(k.hub.call('filing.submit_batch', { batchId: batch.value.id, approvalToken: token }, { kind: 'agent', name: 'categoriser' })).rejects.toBeInstanceOf(ToolDeniedError);
    await expect(k.hub.call('filing.submit_batch', { batchId: batch.value.id, approvalToken: token }, { kind: 'api', userId: 'apr.one' })).rejects.toBeInstanceOf(ToolDeniedError);
    // Valid signature but the item was never approved at H4
    await expect(k.hub.call('filing.submit_batch', { batchId: batch.value.id, approvalToken: token }, { kind: 'workflow' })).rejects.toThrow(/approved items/);
    const forged = issueApprovalToken({ kind: 'filing', subject: batch.value.id, items: [a.id], approvers: ['x'], contentHash: null }, 'wrong-secret-wrong-secret-wrong-secret', 60);
    await expect(k.hub.call('filing.submit_batch', { batchId: batch.value.id, approvalToken: forged }, { kind: 'workflow' })).rejects.toThrow(/signature/);
  });
});

describe('Gates H6 and H5 to closure, FR-07 letters', () => {
  async function filed() {
    const g = goldenBy('duplicate', 'NETWORK_A');
    const a = await toQueued(k, g);
    const batch = await k.engine.proposeBatch('NETWORK_A', LEAD);
    if (!batch.ok) throw new Error();
    await k.engine.decideBatch(batch.value.id, { type: 'ApproveAllPassed' }, APPROVER);
    await k.engine.submitBatch(batch.value.id, APPROVER);
    return { g, id: a.id };
  }
  it('applies maker-checker on posting and two approvers on an amount letter, then closes', async () => {
    k = await kit();
    const { g, id } = await filed();
    const resp = await k.engine.ingestResponse(`case_ref,outcome\n${id},won\n`, APPROVER);
    expect(resp.ok && resp.value.applied).toBe(1);
    expect((await k.engine.command(id, { type: 'PreparePosting', direction: 'credit', amountMinor: g.intake.amountMinor, reason: 'chargeback won' }, ANALYST_APPROVER)).ok).toBe(true);
    const self = await k.engine.command(id, { type: 'ApprovePosting' }, ANALYST_APPROVER);
    expect(self.ok || self.code).toBe('SEGREGATION_OF_DUTIES');
    const checked = await k.engine.command(id, { type: 'ApprovePosting' }, APPROVER);
    if (!checked.ok) throw new Error(checked.message);
    expect(checked.value.status).toBe('awaiting_final_letter');
    const letter = checked.value.letters.find((l) => l.purpose === 'final_outcome')!;
    expect(letter.templateId).toBe('final-credit');
    expect(letter.quotesAmount).toBe(true);
    expect(letter.critic.verdict).not.toBe('block');
    const first = await k.engine.command(id, { type: 'ApproveLetter', letterId: letter.letterId }, ANALYST);
    expect(first.ok && first.value.status).toBe('awaiting_final_letter');
    const again = await k.engine.command(id, { type: 'ApproveLetter', letterId: letter.letterId }, ANALYST);
    expect(again.ok || again.code).toBe('SEGREGATION_OF_DUTIES');
    const notApprover = await k.engine.command(id, { type: 'ApproveLetter', letterId: letter.letterId }, { ...ANALYST, userId: 'ana.three' });
    expect(notApprover.ok || notApprover.code).toBe('FORBIDDEN');
    const done = await k.engine.command(id, { type: 'ApproveLetter', letterId: letter.letterId }, APPROVER);
    expect(done.ok && done.value.status).toBe('closed');
    const out = await k.store.listOutbox();
    expect(out).toHaveLength(1);
    expect(out[0]!.template_id).toBe('final-credit');
    expect(out[0]!.approvers).toEqual(['ana.one', 'apr.one']);
  });
  it('loops back to evidence for pre-arbitration on representment', async () => {
    k = await kit();
    const { id } = await filed();
    await k.engine.ingestResponse(`case_ref,outcome\n${id},representment\n`, APPROVER);
    const c = (await k.store.getCase(id))!;
    expect(c.status).toBe('awaiting_h3');
    expect(c.filing?.stage).toBe('pre_arbitration');
  });
  it('never sends a letter without an approval and refuses tampered content', async () => {
    k = await kit();
    const { id } = await filed();
    await k.engine.ingestResponse(`case_ref,outcome\n${id},lost\n`, APPROVER);
    await k.engine.command(id, { type: 'PreparePosting', direction: 'none', amountMinor: 0, reason: 'lost at representment' }, ANALYST);
    const c = await k.engine.command(id, { type: 'ApprovePosting' }, APPROVER);
    if (!c.ok) throw new Error(c.message);
    const l = c.value.letters[0]!;
    expect(l.templateId).toBe('final-no-credit');
    const bad = issueApprovalToken({ kind: 'letter', subject: l.letterId, items: [id], approvers: ['apr.one'], contentHash: 'deadbeef' }, SECRET, 60);
    await expect(k.hub.call('templates.send', { caseId: id, letterId: l.letterId, approvalToken: bad }, { kind: 'workflow' })).rejects.toThrow(/not approved|changed/);
    expect(await k.store.listOutbox()).toHaveLength(0);
  });
});

describe('Timeouts, escalation, kill switches, failover and budgets', () => {
  it('escalates a gate timeout to the lead and a deadline the day before (spec 6.6, 6.7)', async () => {
    k = await kit();
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    if (!r.ok) throw new Error();
    k.advance(25);
    expect((await k.engine.sweep() as { timedOut: string[] }).timedOut).toContain(r.value.id);
    expect((await k.store.listNotifications('lead')).length).toBeGreaterThan(0);
    const k2 = k; k = await kit();
    await k2.close();
    const r2 = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    if (!r2.ok) throw new Error();
    k.clock.now = r2.value.deadlines.escalateAt;
    const s = await k.engine.sweep() as { escalated: string[] };
    expect(s.escalated).toContain(r2.value.id);
    expect(r2.value.deadlines.escalateAt < r2.value.deadlines.networkDeadline).toBe(true);
  });
  it('FR-12: a switched-off categoriser routes the case to manual H1', async () => {
    k = await kit();
    await k.store.setKillSwitch('categoriser', false, ADMIN.userId, 'adm.two', k.clock.now);
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    expect(r.ok && r.value.status).toBe('awaiting_h1');
    expect(r.ok && r.value.manualReason).toMatch(/switched off/);
  });
  it('fails over to the secondary model and marks the audit record', async () => {
    const down: Provider = { name: 'gemini', call: async () => { throw new ProviderError('server', '503'); } };
    const router = new LlmRouter({ provider: down, model: 'p', priceInPerM: 0.3, priceOutPerM: 2.5 }, { provider: { ...stubProvider(STUB_HANDLERS), name: 'oss' }, model: 'openai/gpt-oss-120b', priceInPerM: 0.15, priceOutPerM: 0.6 }, { timeoutMs: 1000, failureThreshold: 5, cooldownMs: 1000 });
    k = await kit({}, router);
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    if (!r.ok) throw new Error(r.message);
    expect(r.value.categorySuggestion?.model?.modelRole).toBe('secondary');
    const calls = await k.store.listAudit({ caseId: r.value.id, types: ['agent.model_call'] });
    expect(calls.every((c) => c.modelRole === 'secondary')).toBe(true);
  });
  it('routes to manual handling with a notice when both models fail; no case is dropped', async () => {
    const down: Provider = { name: 'x', call: async () => { throw new ProviderError('timeout', 't'); } };
    const router = new LlmRouter({ provider: down, model: 'p', priceInPerM: 0, priceOutPerM: 0 }, { provider: down, model: 's', priceInPerM: 0, priceOutPerM: 0 }, { timeoutMs: 100, failureThreshold: 5, cooldownMs: 1000 });
    k = await kit({}, router);
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    expect(r.ok && r.value.status).toBe('awaiting_h1');
    expect(r.ok && r.value.manualReason).toMatch(/AllModelsFailed/);
  });
  it('pauses a case that exceeds its token budget', async () => {
    k = await kit({ CASE_TOKEN_BUDGET: '1' });
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    if (!r.ok) throw new Error();
    expect(r.value.status).toBe('awaiting_h1');
    expect(r.value.manualReason).toMatch(/budget/);
    expect((await k.store.listNotifications('lead')).some((n) => /budget/.test(n.reason))).toBe(true);
  });
  it('keeps the whole audit chain intact after a full run and raises no false PAN alerts', async () => {
    k = await kit();
    await toQueued(k, goldenBy('duplicate'));
    await toQueued(k, goldenBy('not_received'));
    expect(await k.store.verifyAuditChain()).toBeNull();
    expect(k.panAlerts).toEqual([]);
  });
  it('generates case ids and digests that can never look like a card number', () => {
    for (let i = 0; i < 20000; i++) {
      expect(containsPan(newCaseId('2026-11-03'))).toBe(false);
      expect(containsPan(sha256(String(i)))).toBe(false);
    }
  });
  it('logs shadow suggestions without showing them when SHADOW_CAPABILITIES is set (spec 10.3)', async () => {
    k = await kit({ SHADOW_CAPABILITIES: 'categoriser' });
    const r = await k.engine.intake(goldenBy('duplicate').intake, AGENT);
    if (!r.ok) throw new Error(r.message);
    expect(r.value.status).toBe('awaiting_h1');
    expect(r.value.categorySuggestion).toBeNull();
    expect(r.value.manualReason).toMatch(/Shadow mode/);
    const shadows = await k.store.listAudit({ caseId: r.value.id, types: ['category.shadow_suggested'] });
    expect(shadows).toHaveLength(1);
  });
  it('passes evidence definitions to Evidence agent, complete facts to Critic, and populates missingFields in letters', async () => {
    const prompts: { agent: string; user: string }[] = [];
    k = await kit();
    k.router.tap((p) => ({ name: p.name, call: async (req, m, s) => { prompts.push({ agent: req.agent, user: req.user }); return p.call(req, m, s); } }));
    const g = goldenBy('amount_incorrect', 'NETWORK_A');
    const c0 = await k.engine.intake(g.intake, AGENT);
    if (!c0.ok) throw new Error(c0.message);
    let c = c0.value;
    if (c.status === 'awaiting_h1') {
      const h1 = await k.engine.command(c.id, { type: 'ConfirmCategory', category: 'amount_incorrect', reasonCode: 'A-12' }, ANALYST);
      if (!h1.ok) throw new Error(h1.message);
      c = h1.value;
    }
    const h2 = await k.engine.command(c.id, { type: 'DecideTempCredit', decision: 'decline', amountMinor: 0, reason: 'Reviewing the claim' }, APPROVER);
    if (!h2.ok) throw new Error(h2.message);
    const evPrompt = prompts.find((p) => p.agent === 'evidence')!.user;
    expect(evPrompt).toContain('receipt_showing_amount');
    const criticPrompt = prompts.find((p) => p.agent === 'critic')!.user;
    expect(criticPrompt).toContain('approvedAmountsMinor');
    expect(criticPrompt).toContain('approvedTemplates');
    const badReq = await k.engine.command(c.id, { type: 'RequestLetter', purpose: 'missing_information' }, ANALYST);
    expect(badReq.ok).toBe(false);
    const goodReq = await k.engine.command(c.id, { type: 'RequestLetter', purpose: 'missing_information', missingFields: ['receipt'] }, ANALYST);
    expect(goodReq.ok).toBe(true);
    if (goodReq.ok) expect(goodReq.value.letters.at(-1)!.content).toContain('need the following: receipt.');
  });
});
