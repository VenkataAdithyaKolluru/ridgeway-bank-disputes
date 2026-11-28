import { extractAmountsMinor } from './machine/critic-checks.ts';
import { computeDeadlines, deadlineRisk, localDateOf, type CalendarConfig } from './machine/deadlines.ts';
import { containsPan, redactPans } from './machine/pan.ts';
import { codesFor, reasonCode, type RuleTable } from './machine/rules.ts';
import type { Actor, DisputeCase, DisputeStatus, EvidenceItem, MerchantDescriptor, Network, Role } from './machine/schemas.ts';

const MCC_LABELS: Record<string, string> = {
  '4722': 'Travel agency / booking service',
  '5411': 'Grocery / supermarket',
  '5732': 'Electronics store',
  '5812': 'Restaurant / dining',
  '5999': 'Retail / general merchandise',
  '6011': 'ATM / cash disbursement',
  '7372': 'Digital subscription / software',
};

export interface DescriptorExplanation {
  headline: string;
  plainSummary: string;
  clues: string[];
}

/** Plain-language explanation of cryptic statement descriptors for pre-intake recognition checks (FR-02). */
export function explainMerchantDescriptor(d: MerchantDescriptor): DescriptorExplanation {
  const mccLabel = MCC_LABELS[d.mcc] ?? `Merchant category ${d.mcc}`;
  const cleanPattern = d.descriptorOnStatement.replace(/[*_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    headline: `${d.tradingName} (${mccLabel})`,
    plainSummary: `Statement line "${d.descriptorOnStatement}" corresponds to ${d.tradingName} in ${d.location} on ${d.transactionDate}.`,
    clues: [
      `Trading name: ${d.tradingName}`,
      `Parsed statement text: ${cleanPattern}`,
      `Category (MCC ${d.mcc}): ${mccLabel}`,
      `Location & date: ${d.location} on ${d.transactionDate}`,
    ],
  };
}

export const CONTENT_SIGNALS: Record<string, RegExp> = {
  receipt_showing_amount: /\b(receipt|invoice|tax\s*bill|total\s*paid|order\s*summary|inr|rs\.?)\b/i,
  both_transaction_records: /\b(duplicate|charged\s*twice|second\s*charge|both\s*entries|statement)\b/i,
  cancellation_confirmation: /\b(cancel+ed|cancellation\s*(?:id|ref|confirmed)|subscription\s*ended)\b/i,
  cancellation_date: /\b(cancel+(?:ed|ation)\s*(?:on|date)?|effective\s*date)\b/i,
  non_receipt_declaration: /\b(never\s*(?:received|arrived|delivered)|non.?receipt|did\s*not\s*receive|declaration)\b/i,
  cardholder_declaration: /\b(declare|declaration|confirm\s*i\s*did\s*not|statement)\b/i,
  merchant_contact_attempt: /\b(contacted\s*merchant|emailed\s*support|ticket\s*#|chat\s*transcript|merchant\s*reply)\b/i,
  return_attempt: /\b(returned|courier|awb|tracking|pickup|shipped\s*back|return\s*receipt)\b/i,
  description_of_issue: /\b(damaged|defective|broken|not\s*as\s*described|wrong\s*item|photo|issue)\b/i,
  credit_voucher_or_refund_promise: /\b(credit\s*(?:note|voucher)|refund\s*(?:approved|promised|initiated)|reversal\s*id)\b/i,
  atm_journal_request: /\b(atm|cash\s*not\s*dispensed|ej\s*log|journal|dispenser\s*error|terminal)\b/i,
  expected_delivery_date: /\b(expected\s*(delivery|arrival)|delivery\s*(date|estimate|due|scheduled)|estimated\s*delivery|dispatched|delivery\s*promise)\b/i,
  merchant_descriptor_review: /\b(descriptor|trading\s*name|merchant\s*(details|record)\s*(shown|reviewed|read|provided|confirmed)|recognition\s*check)\b/i,
  fraud_handoff_note: /\b(fraud\s*(handoff|referral|note)|handed\s*off\s*to\s*fraud|fraud\s*risk)\b/i,
};

/**
 * Words an analyst can put in an attachment's name or text so that the matcher accepts it. Shown next to each
 * evidence item in the case view. Every evidence item in the rule tables must have an entry (see the coverage test).
 */
export const EVIDENCE_HINTS: Record<string, string[]> = {
  non_receipt_declaration: ['declaration', 'non-receipt', 'never received'],
  merchant_contact_attempt: ['contacted merchant', 'emailed support', 'ticket #', 'chat transcript', 'merchant reply'],
  expected_delivery_date: ['expected delivery', 'delivery date', 'dispatched'],
  both_transaction_records: ['duplicate', 'charged twice', 'statement'],
  receipt_showing_amount: ['receipt', 'invoice', 'total paid'],
  cancellation_confirmation: ['cancelled', 'cancellation ID', 'subscription ended'],
  cancellation_date: ['cancellation date', 'effective date'],
  description_of_issue: ['damaged', 'defective', 'not as described', 'photo'],
  return_attempt: ['returned', 'courier', 'tracking', 'return receipt'],
  credit_voucher_or_refund_promise: ['credit note', 'voucher', 'refund approved', 'reversal ID'],
  cardholder_declaration: ['declaration', 'I did not', 'statement'],
  merchant_descriptor_review: ['descriptor', 'trading name', 'recognition check'],
  atm_journal_request: ['ATM', 'journal', 'cash not dispensed', 'dispenser error'],
  fraud_handoff_note: ['fraud handoff', 'fraud risk'],
};

// Every evidence item in the rule tables needs a content and a filename pattern, or it can never be satisfied.
export const FILENAME_HINTS: Record<string, RegExp> = {
  expected_delivery_date: /delivery|tracking|dispatch|shipment/i,
  merchant_descriptor_review: /descriptor|merchant|recognition/i,
  fraud_handoff_note: /fraud|handoff/i,
  receipt_showing_amount: /receipt|invoice|bill/i,
  both_transaction_records: /statement|duplicate|both|records/i,
  cancellation_confirmation: /cancel/i,
  cancellation_date: /cancel/i,
  non_receipt_declaration: /declaration|non.?receipt/i,
  cardholder_declaration: /declaration/i,
  merchant_contact_attempt: /contact|email.?to.?merchant|chat/i,
  return_attempt: /return|courier|shipping/i,
  description_of_issue: /photo|defect|damage|description/i,
  credit_voucher_or_refund_promise: /refund|credit.?note|voucher/i,
  atm_journal_request: /atm|journal/i,
};

export interface EvidenceMatchDetail {
  attachmentId: string;
  matchedBy: 'content' | 'filename';
  extractedAmountsMinor: number[];
  amountMatchesCase: boolean | null;
  merchantMatchesCase: boolean | null;
}

/** Match attachments to rule-table checklist items using document text first, then filename hints. */
export function matchEvidenceAttachments(
  items: EvidenceItem[],
  attachments: { id: string; name: string; kind: string; text?: string | null }[],
  context?: { expectedAmountMinor?: number; merchantName?: string },
): { items: EvidenceItem[]; details: Record<string, EvidenceMatchDetail> } {
  const details: Record<string, EvidenceMatchDetail> = {};
  const merchantTokens = (context?.merchantName ?? '').toLowerCase().split(/\s+/).filter((w) => w.length >= 4);

  const nextItems = items.map((item) => {
    const candidates = item.satisfiedBy
      ? attachments.filter((a) => a.id === item.satisfiedBy)
      : attachments;
    for (const att of candidates) {
      const safeText = att.text && !containsPan(att.text) ? att.text : '';
      const contentHit = safeText ? CONTENT_SIGNALS[item.id]?.test(safeText) ?? false : false;
      const nameHit = FILENAME_HINTS[item.id]?.test(att.name) ?? false;
      if (!item.satisfiedBy && !contentHit && !nameHit) continue;
      const extractedAmountsMinor = safeText ? extractAmountsMinor(safeText) : [];
      const amountMatchesCase =
        context?.expectedAmountMinor !== undefined && extractedAmountsMinor.length > 0
          ? extractedAmountsMinor.includes(context.expectedAmountMinor)
          : null;
      const merchantMatchesCase =
        safeText && merchantTokens.length > 0
          ? merchantTokens.some((tok) => safeText.toLowerCase().includes(tok))
          : null;
      details[item.id] = {
        attachmentId: att.id,
        matchedBy: contentHit ? 'content' : 'filename',
        extractedAmountsMinor,
        amountMatchesCase,
        merchantMatchesCase,
      };
      return item.satisfiedBy ? item : { ...item, satisfiedBy: att.id };
    }
    return item;
  });

  return { items: nextItems, details };
}

export interface FraudHandoffPacket {
  caseId: string;
  network: Network;
  channel: string;
  reasonCode: string;
  transactionId: string;
  cardToken: string;
  customerRef: string;
  transactionDate: string;
  amountMinor: number;
  currency: string;
  merchantName: string;
  confirmedBy: string;
  generatedAt: string;
  redactedNarrative: string;
  summaryLine: string;
}

/** Compile a clean, PAN-scrubbed Fraud Risk handoff packet after human H1 confirmation (spec 3.3). */
export function summarizeFraudHandoff(c: DisputeCase, at: string): FraudHandoffPacket {
  const merchantName = c.merchant?.tradingName ?? c.intake.transactionId;
  const narrative = redactPans(c.intake.customerStatement).slice(0, 400);
  return {
    caseId: c.id,
    network: c.network,
    channel: c.intake.channel,
    reasonCode: c.category?.reasonCode ?? 'X-FRAUD',
    transactionId: c.intake.transactionId,
    cardToken: c.intake.cardToken,
    customerRef: c.intake.customerRef,
    transactionDate: c.intake.transactionDate,
    amountMinor: c.intake.amountMinor,
    currency: c.intake.currency,
    merchantName,
    confirmedBy: c.category?.confirmedBy ?? 'unknown',
    generatedAt: at,
    redactedNarrative: narrative,
    summaryLine: `${c.id} | ${c.network} | ${c.intake.transactionId} (${merchantName}) | ${c.intake.currency} ${(c.intake.amountMinor / 100).toFixed(2)} | confirmed ${c.category?.confirmedBy ?? 'H1'}`,
  };
}

export interface H2ComplianceBrief {
  rbiTempCreditDue: string;
  hoursToRbiDue: number;
  withinRbiWindow: boolean;
  attachmentsCount: number;
  priorCustomerDisputes: number;
  categoryConfirmedBy: string | null;
  note: string;
}

/** Objective H2 SLA & case context briefing. Never recommends a credit decision (spec 6.6, ADR-012). */
export function buildH2Brief(c: DisputeCase, allCases: DisputeCase[], now: string): H2ComplianceBrief {
  const hours = Math.round(((Date.parse(c.deadlines.rbiTempCreditDue) - Date.parse(now)) / 36e5) * 10) / 10;
  const priorCustomerDisputes = allCases.filter((x) => x.id !== c.id && x.intake.customerRef === c.intake.customerRef).length;
  return {
    rbiTempCreditDue: c.deadlines.rbiTempCreditDue,
    hoursToRbiDue: hours,
    withinRbiWindow: hours >= 0,
    attachmentsCount: c.attachments.length,
    priorCustomerDisputes,
    categoryConfirmedBy: c.category?.confirmedBy ?? null,
    note: hours < 0
      ? 'RBI temporary-credit window has elapsed; document reason cleanly.'
      : `Objective context only (system does not propose a money decision). ${priorCustomerDisputes} prior case(s) for this customer reference.`,
  };
}

export interface PreArbStrategy {
  stage: 'pre_arbitration';
  reasonCode: string;
  missingRequiredLabels: string[];
  rebuttalNote: string | null;
  counterPoints: string[];
}

/** Internal-only pre-arbitration counter-argument checklist for analysts at H3 after representment. */
export function buildPreArbStrategy(c: DisputeCase, rebuttalNote?: string | null): PreArbStrategy | null {
  if (c.filing?.stage !== 'pre_arbitration') return null;
  const items = c.evidenceSuggestion?.proposal.items ?? c.evidence?.items ?? [];
  const missing = items.filter((i) => i.required && !i.satisfiedBy).map((i) => i.label);
  const code = c.evidence?.reasonCode ?? c.category?.reasonCode ?? 'UNSET';
  const counterPoints = [
    `Address representment directly under ${c.network} code ${code} before pre-arb cutoff (${c.deadlines.latestSafeFiling.slice(0, 10)}).`,
    missing.length
      ? `Close remaining required evidence gap(s): ${missing.join(', ')}.`
      : 'All required rule-table evidence items are matched; add annotated chronology note referencing each attachment.',
    `Include server-computed timeline showing filing and RBI compliance for ${c.id}.`,
  ];
  return {
    stage: 'pre_arbitration',
    reasonCode: code,
    missingRequiredLabels: missing,
    rebuttalNote: rebuttalNote ?? null,
    counterPoints,
  };
}

export interface QueueRecommendation {
  caseId: string;
  currentQueue: string;
  suggestedQueue: string | null;
  reason: string;
}

/** Suggest queue balancing moves for leads on at-risk cases (human confirms reassignment). */
export function suggestQueueRebalance(cases: DisputeCase[], queues = ['disputes-a', 'disputes-b']): QueueRecommendation[] {
  const open = cases.filter((c) => !['closed', 'withdrawn', 'handed_off_fraud', 'filed'].includes(c.status));
  const counts = Object.fromEntries(queues.map((q) => [q, open.filter((c) => c.queue === q).length]));
  const lightest = [...queues].sort((a, b) => (counts[a] ?? 0) - (counts[b] ?? 0))[0] ?? queues[0]!;
  return open.map((c) => {
    const loadDiff = (counts[c.queue] ?? 0) - (counts[lightest] ?? 0);
    const shouldMove = loadDiff >= 2 && c.queue !== lightest;
    return {
      caseId: c.id,
      currentQueue: c.queue,
      suggestedQueue: shouldMove ? lightest : null,
      reason: shouldMove
        ? `${c.queue} has ${counts[c.queue]} open cases vs ${counts[lightest]} in ${lightest}`
        : `${c.queue} load balanced (${counts[c.queue] ?? 0} open)`,
    };
  });
}

export interface RuleImpactReport {
  regressionIssues: string[];
  openCasesEvaluated: number;
  removedCodesAffectingOpenCases: { caseId: string; code: string; network: Network }[];
  windowChanges: { network: Network; code: string; oldDays: number; newDays: number }[];
  safeToSubmit: boolean;
}

/** Core regression checks (spec 9.2) plus impact simulation against open cases before change-request submission. */
export function validateRuleTableCandidate(t: RuleTable, existing: RuleTable[], cal: CalendarConfig): string[] {
  const issues: string[] = [];
  if (existing.some((e) => e.version === t.version)) issues.push(`Version ${t.version} already exists`);
  if (existing.some((e) => e.effectiveFrom >= t.effectiveFrom)) issues.push('effectiveFrom must be later than all existing versions');
  if (t.approvedBy.length < 2) issues.push('Rule change needs network liaison review and Compliance approval');
  for (const [net, n] of Object.entries(t.networks)) {
    const codes = new Set<string>();
    for (const r of n.reasonCodes) {
      if (codes.has(r.code)) issues.push(`${net} duplicate code ${r.code}`);
      codes.add(r.code);
      if (!r.evidence.some((e) => e.required)) issues.push(`${net} ${r.code} has no required evidence`);
      try {
        const d = computeDeadlines({ transactionDate: t.effectiveFrom, receivedAt: `${t.effectiveFrom}T04:00:00.000Z`, network: net as Network, reasonCode: r.code, stage: 'chargeback' }, t, cal);
        if (!(d.latestSafeFiling < d.networkDeadline)) issues.push(`${net} ${r.code} has no safe filing window`);
      } catch (e) {
        issues.push(`${net} ${r.code}: ${(e as Error).message}`);
      }
    }
  }
  return issues;
}

export function simulateRuleTableImpact(candidate: RuleTable, existing: RuleTable[], allCases: DisputeCase[], cal: CalendarConfig): RuleImpactReport {
  const regressionIssues = validateRuleTableCandidate(candidate, existing, cal);
  const open = allCases.filter((c) => !['closed', 'withdrawn', 'handed_off_fraud'].includes(c.status));
  const removedCodesAffectingOpenCases: RuleImpactReport['removedCodesAffectingOpenCases'] = [];
  for (const c of open) {
    const code = c.evidence?.reasonCode ?? c.category?.reasonCode;
    if (code && code !== 'X-FRAUD' && !reasonCode(candidate, c.network, code)) {
      removedCodesAffectingOpenCases.push({ caseId: c.id, code, network: c.network });
    }
  }
  const latest = existing.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0];
  const windowChanges: RuleImpactReport['windowChanges'] = [];
  if (latest) {
    for (const net of ['NETWORK_A', 'NETWORK_B'] as const) {
      for (const nextCode of codesFor(candidate, net)) {
        const oldCode = reasonCode(latest, net, nextCode.code);
        if (oldCode && oldCode.filingWindowDays !== nextCode.filingWindowDays) {
          windowChanges.push({ network: net, code: nextCode.code, oldDays: oldCode.filingWindowDays, newDays: nextCode.filingWindowDays });
        }
      }
    }
  }
  return {
    regressionIssues,
    openCasesEvaluated: open.length,
    removedCodesAffectingOpenCases,
    windowChanges,
    safeToSubmit: regressionIssues.length === 0 && removedCodesAffectingOpenCases.length === 0,
  };
}

export function atRiskWithRecommendations(cases: DisputeCase[], queues: string[], now: string, windowHours: number) {
  const recs = new Map(suggestQueueRebalance(cases, queues).map((r) => [r.caseId, r]));
  return cases
    .map((c) => ({ ...c, risk: deadlineRisk(c.deadlines, now, windowHours), queueRecommendation: recs.get(c.id) ?? null }))
    .filter((x) => x.risk.level !== 'on_track')
    .sort((a, b) => a.risk.hoursRemaining - b.risk.hoursRemaining);
}

const STAGE_OWNERS: Partial<Record<DisputeStatus, Role[]>> = {
  awaiting_h1: ['analyst'],
  awaiting_h2: ['approver'],
  gathering_evidence: ['analyst'],
  awaiting_h3: ['analyst'],
  queued_for_filing: ['approver', 'lead'],
  filed: ['approver'],
  awaiting_h6_maker: ['analyst'],
  awaiting_h6_checker: ['approver'],
  awaiting_final_letter: ['analyst', 'approver'],
};

export interface StageIsolation {
  isolated: boolean;
  canAct: boolean;
  activeGate: string | null;
  ownerRoles: Role[];
  lockedReason: string | null;
  nextWaitingCaseId: string | null;
}

/**
 * Enforce strict stage isolation per role (A1): non-oversight staff see and interact only with
 * stages assigned to their active role; once handed off, downstream workflows stay isolated.
 */
export function evaluateStageIsolation(c: DisputeCase, actor: Actor, actorCases: DisputeCase[] = []): StageIsolation {
  const owners = STAGE_OWNERS[c.status] ?? [];
  const oversight = actor.roles.some((r) => ['lead', 'auditor', 'conduct', 'admin'].includes(r));
  const actorPending = actorCases.filter((x) => {
    if (x.id === c.id) return false;
    const xOwners = STAGE_OWNERS[x.status] ?? [];
    if (!xOwners.some((r) => actor.roles.includes(r))) return false;
    if (x.status === 'awaiting_h6_checker' && x.posting?.preparedBy === actor.userId) return false;
    if (x.status === 'awaiting_final_letter') {
      const l = x.letters.find((lt) => lt.status === 'awaiting_h5');
      if (!l || l.approvals.includes(actor.userId)) return false;
    }
    return true;
  });
  const nextWaitingCaseId = actorPending[0]?.id ?? null;

  let canAct = owners.some((r) => actor.roles.includes(r));
  let customReason: string | null = null;
  if (c.status === 'awaiting_h6_checker' && c.posting?.preparedBy === actor.userId) {
    canAct = false;
    customReason = 'You prepared this posting as H6 Maker; checking is isolated to a different Approver.';
  }
  if (c.status === 'awaiting_final_letter') {
    const h5 = c.letters.find((l) => l.status === 'awaiting_h5');
    if (h5 && h5.approvals.includes(actor.userId)) {
      canAct = false;
      customReason = 'Your H5 approval is recorded. Final second-approver release is isolated from this view.';
    }
  }
  const isolated = !oversight && owners.length > 0 && !canAct;
  const lockedReason = isolated
    ? (customReason ?? `Stage handed off (${c.pendingGate ?? c.status.replace(/_/g, ' ')}). Downstream work is dedicated and isolated to ${owners.join(' / ')} role(s).`)
    : null;

  return { isolated, canAct, activeGate: c.pendingGate, ownerRoles: owners, lockedReason, nextWaitingCaseId };
}

export interface DedicatedStageAgent {
  stageKey: string;
  agentTitle: string;
  scopeBadge: string;
  checklist: string[];
  coachingTip: string;
}

/** Per-stage sandboxed agent helper that sees strictly its own stage facts (A3). */
export function buildIsolatedStageAgent(c: DisputeCase, isolation: StageIsolation, now: string): DedicatedStageAgent | null {
  if (isolation.isolated || !isolation.canAct) return null;
  const safeHours = Math.max(0, Math.round((Date.parse(c.deadlines.latestSafeFiling) - Date.parse(now)) / 36e5));
  switch (c.status) {
    case 'awaiting_h1': {
      const sug = c.categorySuggestion;
      return {
        stageKey: 'H1',
        agentTitle: 'H1 Reason Coach',
        scopeBadge: 'Isolated to H1 Triage',
        checklist: [
          sug ? `Review ${sug.proposal.category.replace(/_/g, ' ')} -> ${sug.proposal.reasonCode} (${Math.round(sug.shownConfidence * 100)}% shown confidence)` : 'Select category & reason code manually',
          sug?.critic.verdict === 'pass' ? 'Critic passed C1-C8 checks cleanly' : 'Inspect Critic finding before confirming',
          'Check for suspected fraud: X-FRAUD routes directly to Fraud Risk',
        ],
        coachingTip: `${safeHours}h left before safe filing cut-off. Press "c" if suggested values match the statement.`,
      };
    }
    case 'awaiting_h2': {
      const rbiHours = Math.round((Date.parse(c.deadlines.rbiTempCreditDue) - Date.parse(now)) / 36e5);
      return {
        stageKey: 'H2',
        agentTitle: 'H2 Compliance Timer Bot',
        scopeBadge: 'Isolated to H2 Credit Decision',
        checklist: [
          rbiHours >= 0 ? `RBI temporary credit window: ${rbiHours}h remaining` : 'RBI temporary credit window elapsed — document reason',
          `Maximum allowed grant: ${c.intake.currency} ${(c.intake.amountMinor / 100).toFixed(2)}`,
          'System raises this SLA only and never recommends Grant or Decline',
        ],
        coachingTip: 'Record a clear compliance reason, then press "a" to hand cleanly to Evidence (H3).',
      };
    }
    case 'awaiting_h3': {
      const items = c.evidenceSuggestion?.proposal.items ?? [];
      const missingReq = items.filter((i) => i.required && !i.satisfiedBy).length;
      return {
        stageKey: 'H3',
        agentTitle: 'H3 Proof Verifier',
        scopeBadge: c.filing?.stage === 'pre_arbitration' ? 'Isolated to H3 Pre-Arbitration' : 'Isolated to H3 Evidence',
        checklist: [
          missingReq === 0 ? 'All required rule-table evidence items matched' : `${missingReq} required proof item(s) not yet matched`,
          'Content extractor verifies invoice amounts & merchant names post malware/PAN scan',
          'Server will lock exact filing deadline on confirmation',
        ],
        coachingTip: missingReq ? 'Use "Draft missing-info letter" if waiting on customer proof, or confirm once ready.' : 'All required proof is matched — press "c" to queue for H4 bulk filing.',
      };
    }
    case 'queued_for_filing':
    case 'filed':
      return {
        stageKey: 'H4',
        agentTitle: 'H4 Batch Guard',
        scopeBadge: 'Isolated to H4 Filing Desk',
        checklist: [
          'Review batch item diff against prior revision on Filing Batch',
          'Verify Critic is not blocked before approving',
          'Manual upload via network portal after staging bulk CSV',
        ],
        coachingTip: 'Open Filing Batch to approve queued items or apply the network response CSV.',
      };
    case 'awaiting_h6_maker':
      return {
        stageKey: 'H6-maker',
        agentTitle: 'H6 Posting Prep Bot',
        scopeBadge: 'Isolated to H6 Maker',
        checklist: [
          `Network outcome is "${c.filing?.outcome ?? 'pending'}"`,
          `Disputed case amount: ${c.intake.currency} ${(c.intake.amountMinor / 100).toFixed(2)}`,
          'A separate Approver must check this posting before money moves',
        ],
        coachingTip: 'Prepare posting direction matching network outcome and press "c".',
      };
    case 'awaiting_h6_checker':
      return {
        stageKey: 'H6-checker',
        agentTitle: 'H6 Checker Audit Bot',
        scopeBadge: 'Isolated to H6 Checker',
        checklist: [
          `Prepared by ${c.posting?.preparedBy ?? 'maker'} (must differ from you)`,
          `Verify ${c.posting?.direction ?? 'none'} matches network outcome "${c.filing?.outcome ?? '—'}"`,
          'Approving drafts the approved-template customer outcome letter (H5)',
        ],
        coachingTip: 'Confirm maker separation & outcome match, then press "a" to approve.',
      };
    case 'awaiting_final_letter':
      return {
        stageKey: 'H5',
        agentTitle: 'H5 Policy & Template Checker',
        scopeBadge: 'Isolated to H5 Letter Approval',
        checklist: [
          'Letters are rendered strictly from Conduct-approved templates (FR-07)',
          'Amount-quoting letters enforce two independent approvers',
          'Zero-PAN & exact amount parity verified before outbox release',
        ],
        coachingTip: 'Inspect template preview variables and approve to dispatch.',
      };
    default:
      return null;
  }
}

export interface CopilotResponse {
  reply: string;
  suggestedLinks: { label: string; href: string }[];
  isolatedBlocked: boolean;
}

/** Read-only Staff Help & Case Copilot (A2): honours stage isolation and never accepts PANs. */
export function answerStaffCopilot(opts: {
  question: string;
  actor: Actor;
  c: DisputeCase | null;
  isolation: StageIsolation | null;
  now: string;
}): CopilotResponse {
  const q = opts.question.toLowerCase();
  const links: { label: string; href: string }[] = [];
  if (opts.c && opts.isolation) {
    if (opts.isolation.isolated) {
      if (opts.isolation.nextWaitingCaseId) {
        links.push({ label: `Open next waiting case (${opts.isolation.nextWaitingCaseId})`, href: `#/case/${encodeURIComponent(opts.isolation.nextWaitingCaseId)}` });
      }
      links.push({ label: 'Open my work queue', href: opts.actor.roles.includes('approver') ? '#/approvals' : '#/queue' });
      return {
        reply: `${opts.c.id} is currently in an isolated stage (${opts.isolation.activeGate ?? opts.c.status}) assigned to ${opts.isolation.ownerRoles.join(' / ')}. To preserve separation of duties and clean focus, details of that stage are hidden from your role.`,
        suggestedLinks: links,
        isolatedBlocked: true,
      };
    }
    const agent = buildIsolatedStageAgent(opts.c, opts.isolation, opts.now);
    if (q.includes('critic') || q.includes('block') || q.includes('flag')) {
      const f = [...(opts.c.categorySuggestion?.critic.findings ?? []), ...(opts.c.evidenceSuggestion?.critic.findings ?? [])];
      return {
        reply: f.length
          ? `Critic findings on ${opts.c.id}: ${f.map((x) => `${x.ruleId} (${x.severity}): ${x.message}`).join(' | ')}`
          : `No active Critic flags or blocks on ${opts.c.id} at your current stage.`,
        suggestedLinks: links,
        isolatedBlocked: false,
      };
    }
    if (q.includes('deadline') || q.includes('sla') || q.includes('when') || q.includes('time')) {
      return {
        reply: `${opts.c.id}: Safe filing by ${opts.c.deadlines.latestSafeFiling.slice(0, 16).replace('T', ' ')}Z, Network deadline ${opts.c.deadlines.networkDeadline.slice(0, 10)}, RBI temp credit due ${opts.c.deadlines.rbiTempCreditDue.slice(0, 10)}.`,
        suggestedLinks: [{ label: 'View Deadline Risk', href: '#/risk' }],
        isolatedBlocked: false,
      };
    }
    if (q.includes('next') && opts.isolation.nextWaitingCaseId) {
      links.push({ label: `Open ${opts.isolation.nextWaitingCaseId}`, href: `#/case/${encodeURIComponent(opts.isolation.nextWaitingCaseId)}` });
    }
    if (agent) {
      return {
        reply: `[${agent.agentTitle}] Stage ${agent.stageKey}: ${agent.checklist.join(' • ')}. Tip: ${agent.coachingTip}`,
        suggestedLinks: links,
        isolatedBlocked: false,
      };
    }
  }

  // General app help across roles.
  if (q.includes('intake') || q.includes('new dispute') || q.includes('email')) {
    links.push({ label: 'New dispute', href: '#/intake' }, { label: 'Email intake', href: '#/emails' });
    return {
      reply: 'Start on "New dispute" (check merchant descriptor first to catch recognition withdrawals), or use "Email intake" -> "Prefill intake →" to populate structured fields from customer emails safely.',
      suggestedLinks: links,
      isolatedBlocked: false,
    };
  }
  if (q.includes('batch') || q.includes('filing') || q.includes('csv')) {
    links.push({ label: 'Filing batch', href: '#/batch' });
    return {
      reply: 'In "Filing batch" (Gate H4), prepare today\'s network batch, verify diff and Critic status, approve clean items (Shift+A), and write the staged token-only CSV before 16:00 for manual network portal upload.',
      suggestedLinks: links,
      isolatedBlocked: false,
    };
  }
  if (q.includes('audit') || q.includes('letter') || q.includes('template')) {
    links.push({ label: 'Letters & audit', href: '#/audit' });
    return {
      reply: 'All customer letters use Conduct-approved templates (FR-07) with single approval for standard notices and dual approval for money amounts (H5). Conduct & Auditors verify the immutable hash chain under "Letters and audit".',
      suggestedLinks: links,
      isolatedBlocked: false,
    };
  }
  if (q.includes('prompt')) {
    links.push({ label: 'Prompt preferences', href: '#/prompts' });
    return {
      reply: 'Analysts can refine team wording preferences in "Prompt preferences" (FR-10). Every proposal runs safety/accuracy evaluation and requires a different Lead to approve.',
      suggestedLinks: links,
      isolatedBlocked: false,
    };
  }
  return {
    reply: 'I am the Staff Help & Stage Copilot (read-only, zero-PAN). Open any case in your queue for stage-specific coaching, or ask about deadlines, Critic checks, evidence, H4 batches, or templates.',
    suggestedLinks: [
      ...(opts.actor.roles.includes('analyst') ? [{ label: 'My queue', href: '#/queue' }] : []),
      ...(opts.actor.roles.includes('approver') ? [{ label: 'Approvals', href: '#/approvals' }] : []),
    ],
    isolatedBlocked: false,
  };
}

export interface CustomerHelperResponse {
  reply: string;
  policyBlockedMoneyQuery: boolean;
  explanation: DescriptorExplanation | null;
  recommendedChecklist: string[];
}

const MONEY_ASK_RE = /\b(refund\s*(amount|approved|promise|guarantee|when\s*will\s*i\s*get)|temporary\s*credit|approve\s*(my|the)\s*(refund|credit)|compensat|how\s*much\s*(will|money|refund)|credit\s*back)\b/i;

/** Strictly compliant Cardholder Recognition & Missing-Info Helper (respects OD1 = false & Conduct rules). */
export function answerCustomerHelper(opts: {
  question: string;
  descriptor?: MerchantDescriptor | null;
}): CustomerHelperResponse {
  const explanation = opts.descriptor ? explainMerchantDescriptor(opts.descriptor) : null;
  if (MONEY_ASK_RE.test(opts.question)) {
    return {
      reply: 'Under Ridgeway Bank policy, automated assistants cannot approve disputes, quote refund amounts, or promise temporary credits. All money decisions are reviewed by an authorised specialist and communicated only through approved written notices.',
      policyBlockedMoneyQuery: true,
      explanation,
      recommendedChecklist: ['Transaction reference (txn_...)', 'Merchant receipt or cancellation confirmation (no card numbers)'],
    };
  }
  if (explanation) {
    return {
      reply: `${explanation.plainSummary} Amount: ${opts.descriptor!.currency} ${(opts.descriptor!.amountMinor / 100).toFixed(2)}. If you recognise this merchant, no dispute is needed. If you still need help, share your receipt or cancellation confirmation (without any card number).`,
      policyBlockedMoneyQuery: false,
      explanation,
      recommendedChecklist: ['Confirm whether merchant trading name & city look familiar', 'Attach invoice/receipt or cancellation confirmation if disputing'],
    };
  }
  return {
    reply: 'I can help clarify a merchant name on your statement or tell you which documents help avoid follow-up delays (receipt, cancellation proof, or merchant chat—never include your full card number). Refund and credit decisions are always made by a specialist.',
    policyBlockedMoneyQuery: false,
    explanation: null,
    recommendedChecklist: ['Transaction reference (txn_...)', 'Merchant receipt or cancellation proof (redact card numbers)'],
  };
}
