import { z } from 'zod';
import {
  CriticResult as CriticResultSchema, DisputeCategory, mergeCritic, redactPans, shownConfidence, localDateOf, wrapUntrusted,
  type CalendarConfig, type CategorySuggestion, type CriticProposal, type CriticResult, type DisputeCase, type EvidenceItem,
  type EvidenceSuggestion, type LetterDraft, type MerchantDescriptor, type MissingField, type ModelMark,
} from '@rw/core';
import { REQUIRED_EMAIL_FIELDS } from '@rw/mcp';
import { AgentRuntime, BudgetExceededError, type AgentSpec } from './runtime.ts';

// Specialist agents (spec 6.4). Each has an allow-list of read or proposal tools only.
// None can call filing.submit_batch or templates.send.

export const CATEGORISER: AgentSpec<{ category: z.infer<typeof DisputeCategory>; confidence: number; reasonCode: string; basis: string }> = {
  name: 'categoriser', capability: 'categoriser', tier: 'full',
  allowedTools: ['merchant.describe', 'rules.reason_codes', 'outcomes.similar', 'classify.propose'],
  output: z.object({ category: DisputeCategory, confidence: z.number().min(0).max(1), reasonCode: z.string().min(1), basis: z.string().min(1).max(240) }),
};
export const EVIDENCE: AgentSpec<{ reasonCode: string; satisfied: Record<string, string | null>; basis: string }> = {
  name: 'evidence', capability: 'evidence', tier: 'routine',
  allowedTools: ['rules.reason_codes', 'rules.evidence_for', 'outcomes.similar', 'evidence.checklist', 'evidence.check_attachment'],
  output: z.object({ reasonCode: z.string().min(1), satisfied: z.record(z.string(), z.string().nullable()), basis: z.string().min(1).max(240) }),
};
export const DRAFTING: AgentSpec<{ templateId: string }> = {
  name: 'drafting', capability: 'drafting', tier: 'full', allowedTools: ['templates.render'], output: z.object({ templateId: z.string() }),
};
export const EMAIL_TRIAGE: AgentSpec<{ suggestedCategory: z.infer<typeof DisputeCategory>; confidence: number; missingFields: string[]; basis: string }> = {
  name: 'email_triage', capability: 'email_triage', tier: 'routine', allowedTools: ['email.classify'],
  output: z.object({ suggestedCategory: DisputeCategory, confidence: z.number().min(0).max(1), missingFields: z.array(z.enum(REQUIRED_EMAIL_FIELDS)), basis: z.string().min(1).max(240) }),
};
export const CRITIC: AgentSpec<{ verdict: CriticResult['verdict']; findings: CriticResult['findings'] }> = {
  name: 'critic', capability: 'critic_model', tier: 'full', allowedTools: ['critic.review', 'rules.reason_codes'],
  output: CriticResultSchema.pick({ verdict: true, findings: true }),
};

export const ALL_AGENTS = [CATEGORISER, EVIDENCE, DRAFTING, EMAIL_TRIAGE, CRITIC];

export class Agents {
  constructor(readonly rt: AgentRuntime, private calendar: CalendarConfig) {}

  private disputeDate(c: DisputeCase) { return localDateOf(c.intake.receivedAt, this.calendar); }

  /**
   * Critic (spec 6.5): an independent model call with its own prompt. It sees the proposal and source
   * facts only (the producing agent's basis text is withheld from the model). The fixed checklist runs
   * as a tool. If the Critic model is unavailable, the checklist result stands and is flagged, which
   * routes the proposal to a person.
   */
  async critic(c: DisputeCase, proposal: CriticProposal): Promise<CriticResult> {
    const tools = this.rt.tools(CRITIC, c.id);
    const { result: checklist, facts } = await tools.call<{ result: CriticResult; facts: Record<string, unknown> & { untrustedTexts?: string[] } }>('critic.review', { caseId: c.id, proposal });
    const { basis: _withheld, ...visible } = proposal as CriticProposal & { basis?: string };
    const { untrustedTexts = [], ...cleanFacts } = facts;
    try {
      const codes = (await tools.call<{ codes: { code: string }[] }>('rules.reason_codes', { network: c.network, date: this.disputeDate(c) })).codes.map((x) => x.code);
      const r = await this.rt.run(CRITIC, { caseId: c.id, queue: c.queue, ruleVersion: c.ruleVersion }, { proposal: visible, ...cleanFacts, ruleCodes: codes, now: this.rt.d.now() }, untrustedTexts);
      return mergeCritic(checklist, { verdict: r.output.verdict, findings: r.output.findings, modelId: r.mark.modelId, modelRole: r.mark.modelRole === 'stub' ? 'primary' : r.mark.modelRole });
    } catch (e) {
      if (e instanceof BudgetExceededError) throw e; // over-budget cases pause for review (spec 12.5)
      return mergeCritic(checklist, { verdict: 'pass_with_flags', findings: [{ ruleId: 'CRITIC_MODEL', severity: 'flag', message: `Critic model unavailable (${(e as Error).name}); checklist only` }], modelId: null, modelRole: null });
    }
  }

  async categorise(c: DisputeCase): Promise<CategorySuggestion> {
    const tools = this.rt.tools(CATEGORISER, c.id);
    const date = this.disputeDate(c);
    const merchant = await tools.call<{ found: boolean; descriptor?: MerchantDescriptor }>('merchant.describe', { transactionId: c.intake.transactionId });
    const codes = await tools.call<{ ruleVersion: string; codes: { code: string; label: string; categories: string[] }[] }>('rules.reason_codes', { network: c.network, date });
    const outcomes = await tools.call<{ sampleSize: number; winRates: { code: string; winRate: number; total: number }[] }>('outcomes.similar', { network: c.network });
    const facts = { channel: c.intake.channel, amountMinor: c.intake.amountMinor, transactionDate: c.intake.transactionDate, merchant: merchant.descriptor ?? null, codes: codes.codes, ...(outcomes.winRates.length ? { historicalWinRates: outcomes.winRates.slice(0, 3) } : {}) };
    const statement = wrapUntrusted('statement', c.intake.customerStatement);
    const r = await this.rt.run(CATEGORISER, { caseId: c.id, queue: c.queue, ruleVersion: codes.ruleVersion }, facts, [statement]);
    const norm = await tools.call<{ proposal: CategorySuggestion['proposal']; ruleVersion: string }>('classify.propose', { network: c.network, disputeDate: date, ...r.output });
    const winHint = outcomes.winRates.find((w) => w.code === norm.proposal.reasonCode);
    const enrichedBasis = winHint && !norm.proposal.basis.includes('%') ? `${norm.proposal.basis} (${winHint.winRate}% historic win, n=${winHint.total})`.slice(0, 240) : norm.proposal.basis;
    const proposal = { ...norm.proposal, basis: enrichedBasis };
    const critic = await this.critic(c, { kind: 'category', category: proposal.category, reasonCode: proposal.reasonCode, basis: proposal.basis });
    return { proposal, ruleVersion: norm.ruleVersion, critic, model: r.mark, shownConfidence: shownConfidence(proposal.confidence, critic) };
  }

  async gatherEvidence(c: DisputeCase): Promise<EvidenceSuggestion> {
    if (!c.category) throw new Error('Category not confirmed');
    const tools = this.rt.tools(EVIDENCE, c.id);
    const date = this.disputeDate(c);
    const codes = await tools.call<{ ruleVersion: string; codes: { code: string; label: string; categories: string[] }[] }>('rules.reason_codes', { network: c.network, date });
    const fitting = codes.codes.filter((x) => x.categories.includes(c.category!.value));
    const candidateCodes = fitting.length ? fitting : codes.codes;
    const enrichedCodes = await Promise.all(
      candidateCodes.map(async (x) => {
        const ev = await tools.call<{ evidence: { id: string; label: string; required: boolean }[] }>('rules.evidence_for', { network: c.network, date, reasonCode: x.code });
        return { ...x, evidence: ev.evidence };
      }),
    );
    const outcomes = await tools.call<{ winRates: { code: string; winRate: number; total: number }[] }>('outcomes.similar', { network: c.network, category: c.category.value });
    const r = await this.rt.run(EVIDENCE, { caseId: c.id, queue: c.queue, ruleVersion: codes.ruleVersion }, {
      category: c.category.value, confirmedReasonCode: c.category.reasonCode, codes: enrichedCodes, attachments: c.attachments, stage: c.filing?.stage ?? 'chargeback', ...(outcomes.winRates.length ? { historicalWinRates: outcomes.winRates.slice(0, 3) } : {}),
    });
    const list = await tools.call<{ ruleVersion: string; items: EvidenceItem[] }>('evidence.checklist', { network: c.network, disputeDate: date, reasonCode: r.output.reasonCode });
    const withModel = list.items.map((i) => ({ ...i, satisfiedBy: c.attachments.some((a) => a.id === r.output.satisfied[i.id]) ? r.output.satisfied[i.id]! : null }));
    const checked = await tools.call<{ items: EvidenceItem[] }>('evidence.check_attachment', { items: withModel, attachments: c.attachments, caseId: c.id, expectedAmountMinor: c.intake.amountMinor, merchantName: c.merchant?.tradingName ?? '' });
    const proposal = { reasonCode: r.output.reasonCode, items: checked.items, basis: r.output.basis };
    const critic = await this.critic(c, { kind: 'evidence', ...proposal });
    return { proposal, ruleVersion: list.ruleVersion, critic, model: r.mark, shownConfidence: shownConfidence(1, critic) };
  }

  async draftLetter(c: DisputeCase, purpose: LetterDraft['purpose'], letterId: string, missingFields?: MissingField[]): Promise<LetterDraft> {
    const tools = this.rt.tools(DRAFTING, c.id);
    const templates = (await this.rt.d.store.templates()).filter((t) => t.status === 'approved' && t.purpose === purpose).map((t) => ({ id: t.id, quotesAmount: t.quotesAmount }));
    if (!templates.length) throw new Error(`No approved template for ${purpose}`);
    let templateId: string;
    try {
      const r = await this.rt.run(DRAFTING, { caseId: c.id, queue: c.queue }, { purpose, templates, posting: c.posting ? { direction: c.posting.direction } : null, tempCredit: c.tempCredit ? { decision: c.tempCredit.decision } : null });
      templateId = r.output.templateId;
    } catch {
      templateId = templates[0]!.id; // deterministic fallback: the person still reviews at H5
    }
    if (!templates.some((t) => t.id === templateId)) templateId = templates[0]!.id;
    const rendered = await tools.call<{ templateId: string; templateVersion: number; content: string; contentHash: string; quotesAmount: boolean; amountMinor: number | null }>(
      'templates.render', { caseId: c.id, templateId, ...(missingFields ? { missingFields } : {}) });
    const critic = await this.critic(c, { kind: 'letter', templateId: rendered.templateId, templateVersion: rendered.templateVersion, content: rendered.content });
    return { letterId, purpose, templateId: rendered.templateId, templateVersion: rendered.templateVersion, content: rendered.content, contentHash: rendered.contentHash, quotesAmount: rendered.quotesAmount, amountMinor: rendered.amountMinor, critic };
  }

  /** FR-09: email is data only. Output is a suggestion with no write path. */
  async triageEmail(email: { id: string; subject: string; body: string; attachments: { id: string; name: string; kind: string; text?: string }[] }) {
    const tools = this.rt.tools(EMAIL_TRIAGE, null);
    const pre = await tools.call<{ panDetected: boolean; injectionMarkers: boolean; extracted: Record<string, string | number>; missingFields: string[]; wrapped: string; attachments: { id: string; name: string; kind: string; panDetected: boolean; wrapped: string | null }[] }>('email.classify', email);
    let suggestion: { suggestedCategory: string; confidence: number; missingFields: string[]; basis: string; model: ModelMark | null } | null = null;
    try {
      const r = await this.rt.run(EMAIL_TRIAGE, { caseId: null, queue: null }, { requiredFields: REQUIRED_EMAIL_FIELDS, extracted: pre.extracted }, [pre.wrapped, ...pre.attachments.map((a) => a.wrapped).filter((x): x is string => Boolean(x))]);
      suggestion = { ...r.output, missingFields: [...new Set([...pre.missingFields, ...r.output.missingFields])], model: r.mark };
    } catch {
      suggestion = null; // model unavailable: deterministic pre-processing still shown to the analyst
    }
    const cleanText = redactPans(`${email.subject}: ${email.body}`).replace(/\s+/g, ' ').trim();
    const prefillDraft = {
      channel: 'email' as const,
      ...(pre.extracted.customerRef ? { customerRef: String(pre.extracted.customerRef) } : {}),
      ...(pre.extracted.cardToken ? { cardToken: String(pre.extracted.cardToken) } : {}),
      ...(pre.extracted.transactionId ? { transactionId: String(pre.extracted.transactionId) } : {}),
      ...(pre.extracted.transactionDate ? { transactionDate: String(pre.extracted.transactionDate) } : {}),
      ...(typeof pre.extracted.amountMinor === 'number' ? { amountMinor: pre.extracted.amountMinor } : {}),
      ...(pre.extracted.matchNote ? { matchNote: String(pre.extracted.matchNote) } : {}),
      customerStatement: cleanText.slice(0, 400),
    };
    return { ...pre, suggestion, prefillDraft };
  }
}
