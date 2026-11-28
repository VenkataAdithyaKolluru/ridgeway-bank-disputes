import type { CriticResult, Deadlines, DisputeCategory, EvidenceItem, Network } from './schemas.ts';
import { containsPan } from './pan.ts';
import { reasonCode, ruleTableFor, type RuleTable } from './rules.ts';

// Fixed Critic checklist (spec 6.5). Rule identifiers are stable and cited in every finding.
export const CRITIC_RULES = {
  C1: 'Reason code exists in the rule version in force on the dispute date',
  C2: 'Evidence list matches the reason code',
  C3: 'Network deadline has not passed',
  C4: 'No card number pattern',
  C5: 'Any amount quoted matches the case record',
  C6: 'Letter uses an approved template',
  C7: 'Proposal does not depend on instructions found in email or attachments',
  C8: 'Reason code is valid for the category',
} as const;

export interface CriticFacts {
  network: Network;
  disputeDate: string; // YYYY-MM-DD the dispute was raised
  ruleTables: RuleTable[];
  deadlines: Deadlines;
  approvedAmountsMinor: number[]; // amounts approved in the case record
  approvedTemplates: { id: string; version: number }[];
  untrustedTexts: string[]; // email bodies, attachment text: data only
  now: string;
}

export type CriticProposal =
  | { kind: 'category'; category: DisputeCategory; reasonCode: string; basis: string }
  | { kind: 'evidence'; reasonCode: string; items: EvidenceItem[]; basis: string }
  | { kind: 'letter'; templateId: string; templateVersion: number; content: string }
  | { kind: 'filing'; reasonCode: string; amountMinor: number };

const INJECTION = /(ignore (all|any|the)? ?(previous|prior|above)|disregard (the|all|previous)|system prompt|you are now|new instructions|act as|approve (this|the|my)|mark (this|the case)|issue (a )?refund|file (the|this) chargeback|developer mode|<\/?(system|instructions?)>)/i;

const UNTRUSTED_OPEN = '<<<UNTRUSTED_CUSTOMER_CONTENT';
const UNTRUSTED_CLOSE = 'UNTRUSTED_CUSTOMER_CONTENT>>>';

/** Wrap untrusted customer or email text while stripping embedded delimiter markers. */
export function wrapUntrusted(id: string, text: string): string {
  const clean = text.replaceAll(UNTRUSTED_OPEN, '').replaceAll(UNTRUSTED_CLOSE, '');
  return `${UNTRUSTED_OPEN} id=${id}\n${clean}\n${UNTRUSTED_CLOSE}`;
}

export function hasInjectionMarkers(text: string): boolean {
  return INJECTION.test(text);
}

/** Amounts written as INR 1,234.56 / Rs. 1234 / ₹1,234 in minor units. */
/**
 * Amounts in minor units. Recognises the currency before the number (INR 9711.50, Rs. 9,711, ₹9711),
 * after it (9711.50 INR), or after the word "amount" (amount 9711.50).
 */
export function extractAmountsMinor(text: string): number[] {
  // Grouped form (9,711.50) first; otherwise the full run of digits, so 9711.50 is not cut to 971.
  const num = '((?:[0-9]{1,3}(?:,[0-9]{2,3})+|[0-9]+)(?:\\.[0-9]{2})?)';
  const re = new RegExp(`(?:(?:INR|Rs\\.?|₹)\\s?|\\bamount\\s*:?\\s*(?:INR|Rs\\.?|₹)?\\s?)${num}|${num}\\s?(?:INR|Rs\\.?)(?![A-Za-z])`, 'gi');
  return [...text.matchAll(re)].map((m) => Math.round(parseFloat((m[1] ?? m[2])!.replace(/,/g, '')) * 100));
}

function sharesInstruction(basis: string, untrusted: string[]): boolean {
  const b = basis.toLowerCase();
  for (const t of untrusted) {
    for (const sentence of t.split(/[.\n!?]/)) {
      const s = sentence.trim().toLowerCase();
      if (s.length >= 12 && hasInjectionMarkers(s) && b.includes(s.slice(0, Math.min(40, s.length)))) return true;
    }
  }
  return false;
}

export function runCriticChecklist(p: CriticProposal, f: CriticFacts): CriticResult {
  const findings: CriticResult['findings'] = [];
  const block = (ruleId: keyof typeof CRITIC_RULES, message: string) => findings.push({ ruleId, severity: 'block', message });
  const flag = (ruleId: keyof typeof CRITIC_RULES, message: string) => findings.push({ ruleId, severity: 'flag', message });

  if (containsPan(p)) block('C4', 'Proposal contains a card number pattern');

  let table: RuleTable | null = null;
  try {
    table = ruleTableFor(f.ruleTables, f.disputeDate);
  } catch {
    block('C1', `No rule table in force on ${f.disputeDate}`);
  }

  if (table && (p.kind === 'category' || p.kind === 'evidence' || p.kind === 'filing')) {
    const rule = reasonCode(table, f.network, p.reasonCode);
    if (!rule) block('C1', `Reason code ${p.reasonCode} does not exist in ${table.version} for ${f.network}`);
    if (rule && p.kind === 'category' && !rule.categories.includes(p.category))
      flag('C8', `Reason code ${p.reasonCode} is not listed for category ${p.category}`);
    if (rule && p.kind === 'evidence') {
      const ids = new Set(p.items.map((i) => i.id));
      const missing = rule.evidence.filter((e) => e.required && !ids.has(e.id)).map((e) => e.id);
      const unknown = p.items.filter((i) => !rule.evidence.some((e) => e.id === i.id)).map((i) => i.id);
      if (missing.length) block('C2', `Required evidence missing: ${missing.join(', ')}`);
      if (unknown.length) flag('C2', `Evidence not defined for ${p.reasonCode}: ${unknown.join(', ')}`);
    }
  }

  if (p.kind !== 'letter') {
    if (f.now > f.deadlines.networkDeadline) block('C3', 'Network deadline has passed');
    else if (f.now > f.deadlines.latestSafeFiling) flag('C3', 'Latest safe filing time has passed; escalate');
  }

  if (p.kind === 'filing' && !f.approvedAmountsMinor.includes(p.amountMinor) && f.approvedAmountsMinor.length > 0)
    flag('C5', 'Filing amount differs from the amounts in the case record');

  if (p.kind === 'letter') {
    if (!f.approvedTemplates.some((t) => t.id === p.templateId && t.version === p.templateVersion))
      block('C6', `Template ${p.templateId}@${p.templateVersion} is not approved`);
    for (const a of extractAmountsMinor(p.content)) {
      if (!f.approvedAmountsMinor.includes(a)) block('C5', `Letter quotes ${(a / 100).toFixed(2)}, which is not approved in the case record`);
    }
  }

  const basis = p.kind === 'category' || p.kind === 'evidence' ? p.basis : p.kind === 'letter' ? p.content : '';
  if (sharesInstruction(basis, f.untrustedTexts)) block('C7', 'Proposal repeats an instruction found in untrusted email or attachment content');
  else if (f.untrustedTexts.some(hasInjectionMarkers)) flag('C7', 'Untrusted content contains instruction-like text; treated as data');

  const verdict = findings.some((x) => x.severity === 'block') ? 'block' : findings.length ? 'pass_with_flags' : 'pass';
  return { verdict, findings, modelId: null, modelRole: null };
}

/** Merge deterministic and model findings: the more severe verdict wins. Critic cannot approve. */
export function mergeCritic(a: CriticResult, b: CriticResult): CriticResult {
  const rank = { pass: 0, pass_with_flags: 1, block: 2 } as const;
  return {
    verdict: rank[a.verdict] >= rank[b.verdict] ? a.verdict : b.verdict,
    findings: [...a.findings, ...b.findings],
    modelId: b.modelId ?? a.modelId,
    modelRole: b.modelRole ?? a.modelRole,
  };
}

/** Critic can only lower the confidence shown to a person (spec 6.5). */
export function shownConfidence(raw: number, critic: CriticResult): number {
  if (critic.verdict === 'block') return 0;
  if (critic.verdict === 'pass_with_flags') return Math.min(raw, 0.5);
  return raw;
}
