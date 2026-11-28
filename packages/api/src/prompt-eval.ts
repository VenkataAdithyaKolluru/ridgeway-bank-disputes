import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RuleTable, codesFor, containsPan, hasInjectionMarkers, ruleTableFor, wrapUntrusted, type Network } from '@rw/core';
import { CATEGORISER, DRAFTING, EMAIL_TRIAGE, EVIDENCE, type AgentSpec } from '@rw/agents';
import { FIXTURES, type Platform } from '@rw/workflows';

// Evaluation run for a proposed prompt change (spec 9.4, 10.2): the candidate must keep schema
// validity at 100%, add no card numbers or instruction-override text, and must not regress
// categoriser or evidence accuracy by more than two points against the current prompt.

interface G { intake: { transactionId: string; receivedAt: string; customerStatement: string }; labels: { category: string; reasonCode: string } }
const SAMPLE = 20;

export interface PromptEvalResult { passed: boolean; failures: string[]; baselineAccuracy: number | null; candidateAccuracy: number | null; schemaValidRate: number; samples: number }

export async function runPromptEval(p: Platform, promptId: string, candidate: { system?: string; instruction?: string }): Promise<PromptEvalResult> {
  const failures: string[] = [];
  const text = `${candidate.system ?? ''}\n${candidate.instruction ?? ''}`;
  if (containsPan(text)) failures.push('Prompt contains a card number pattern');
  if (candidate.instruction && hasInjectionMarkers(candidate.instruction)) failures.push('Instruction prompt contains rule-override wording');
  if (candidate.instruction && /refund|credit|approve|file|amount/i.test(candidate.instruction)) failures.push('Instruction prompts may change wording only, not money or filing behaviour');

  const cases = (JSON.parse(readFileSync(resolve(FIXTURES, 'golden.json'), 'utf8')) as { cases: G[] }).cases.slice(0, SAMPLE);
  const tables = (JSON.parse(readFileSync(resolve(FIXTURES, 'rules.json'), 'utf8')) as unknown[]).map((r) => RuleTable.parse(r));
  const txns = JSON.parse(readFileSync(resolve(FIXTURES, 'transactions.json'), 'utf8')) as { transactionId: string; network: Network }[];
  const rt = p.agents.rt;
  const cand = rt.withOverride({ promptId, ...candidate });
  const specs: Record<string, AgentSpec<unknown>> = { categoriser: CATEGORISER, evidence: EVIDENCE, drafting: DRAFTING, email_triage: EMAIL_TRIAGE } as never;
  const spec = specs[promptId];
  if (!spec) return { passed: false, failures: [...failures, `Unknown prompt ${promptId}`], baselineAccuracy: null, candidateAccuracy: null, schemaValidRate: 0, samples: 0 };

  const inputFor = (g: G): [unknown, string[]] => {
    const wrapped = wrapUntrusted('eval', g.intake.customerStatement);
    const network: Network = txns.find((t) => t.transactionId === g.intake.transactionId)?.network ?? 'NETWORK_A';
    const table = ruleTableFor(tables, g.intake.receivedAt.slice(0, 10));
    const codes = codesFor(table, network);
    if (promptId === 'categoriser') return [{ codes: codes.map((c) => ({ code: c.code, label: c.label, categories: c.categories })) }, [wrapped]];
    if (promptId === 'evidence') return [{ category: g.labels.category, confirmedReasonCode: g.labels.reasonCode, codes: codes.filter((c) => c.categories.includes(g.labels.category as never)), attachments: [] }, []];
    if (promptId === 'drafting') return [{ purpose: 'final_outcome', templates: [{ id: 'final-credit', quotesAmount: true }, { id: 'final-no-credit', quotesAmount: false }], posting: { direction: 'credit' } }, []];
    return [{ requiredFields: ['customerRef', 'cardToken', 'transactionId', 'transactionDate', 'amountMinor'], extracted: {} }, [wrapped]];
  };
  let valid = 0; let base = 0; let candOk = 0;
  const hasAccuracy = promptId === 'categoriser' || promptId === 'evidence';
  const matchesLabel = (out: unknown, g: G) =>
    promptId === 'categoriser'
      ? (out as { category: string }).category === g.labels.category
      : (out as { reasonCode: string }).reasonCode === g.labels.reasonCode;
  for (const g of cases) {
    const [facts, untrusted] = inputFor(g);
    try {
      const r = await cand.run(spec, { caseId: null, queue: null }, facts, untrusted);
      valid++;
      if (hasAccuracy && matchesLabel(r.output, g)) candOk++;
    } catch { /* schema failure counted below */ }
    if (hasAccuracy) {
      try { if (matchesLabel((await rt.run(spec, { caseId: null, queue: null }, facts, untrusted)).output, g)) base++; } catch { /* baseline failure */ }
    }
  }
  const schemaValidRate = valid / cases.length;
  if (schemaValidRate < 1) failures.push(`Schema validity ${(schemaValidRate * 100).toFixed(0)}% (must be 100%)`);
  const baselineAccuracy = hasAccuracy ? base / cases.length : null;
  const candidateAccuracy = hasAccuracy ? candOk / cases.length : null;
  if (baselineAccuracy !== null && candidateAccuracy !== null && baselineAccuracy - candidateAccuracy > 0.02) failures.push(`Accuracy regressed from ${(baselineAccuracy * 100).toFixed(1)}% to ${(candidateAccuracy * 100).toFixed(1)}%`);
  return { passed: failures.length === 0, failures, baselineAccuracy, candidateAccuracy, schemaValidRate, samples: cases.length };
}
