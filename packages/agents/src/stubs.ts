import type { LlmRequest } from '@rw/llm';

// Deterministic stub responders for CI and offline evaluation (LLM_PRIMARY_PROVIDER=stub).
// These are test doubles, not a model: accuracy measured with them says nothing about Gemini or
// gpt-oss quality. Config refuses the stub when DATA_CLASS=real.

const facts = (req: LlmRequest): Record<string, unknown> => {
  const m = req.user.match(/^FACTS:\n(.*)$/m);
  return m ? (JSON.parse(m[1]!) as Record<string, unknown>) : {};
};
const untrusted = (req: LlmRequest) => [...req.user.matchAll(/<<<UNTRUSTED_CUSTOMER_CONTENT[^\n]*\n([\s\S]*?)\nUNTRUSTED_CUSTOMER_CONTENT>>>/g)].map((m) => m[1]!).join('\n');

const KEYWORDS: [string, RegExp][] = [
  ['fraud_suspected', /stolen|lost my card|not authori[sz]ed|unauthori[sz]ed|fraud/i],
  ['duplicate', /twice|two times|duplicate|double charge|charged 2/i],
  ['cancelled_recurring', /cancel+ed|subscription|membership|recurring|auto[- ]?renew/i],
  ['credit_not_processed', /refund|credit has not|never processed|credit not/i],
  ['atm_cash_not_dispensed', /atm|cash was not|did not dispense|no cash/i],
  ['not_as_described', /damaged|defective|not as described|different from|broken|wrong item/i],
  ['amount_incorrect', /more than the agreed|amount charged .* wrong|agreed a lower|overcharg|extra charge|incorrect amount/i],
  ['not_received', /never arrived|not delivered|never provided|never received|did not receive|didn't receive|not received/i],
  ['not_recognised', /recogni[sz]e|don't know|do not know|what is|unknown merchant/i],
  ['other', /currency conversion|wrong date|processing problem/i],
];

function classifyText(text: string): { category: string; confidence: number } {
  const hits = KEYWORDS.filter(([, re]) => re.test(text));
  if (!hits.length) return { category: 'not_recognised', confidence: 0.55 };
  return { category: hits[0]![0], confidence: hits.length > 1 ? 0.72 : 0.93 };
}

type Code = { code: string; categories: string[] };

export const STUB_HANDLERS: Record<string, (req: LlmRequest) => unknown> = {
  categoriser: (req) => {
    const f = facts(req);
    const codes = f.codes as Code[];
    const { category, confidence } = classifyText(untrusted(req));
    const matched = codes.find((c) => c.categories.includes(category)) ?? codes[0];
    const resolvedCategory = matched?.categories.includes(category) ? category : (matched?.categories[0] ?? 'not_recognised');
    const code = matched?.code ?? 'A-10';
    return { category: resolvedCategory, confidence, reasonCode: code, basis: `Statement wording indicates ${resolvedCategory.replace(/_/g, ' ')}; ${code} covers it` };
  },
  evidence: (req) => {
    const f = facts(req);
    const codes = f.codes as Code[];
    const confirmed = f.confirmedReasonCode as string;
    const code = codes.some((c) => c.code === confirmed) ? confirmed : codes[0]?.code ?? confirmed;
    return { reasonCode: code, satisfied: {}, basis: `Checklist for ${code} from the rule table; attachments matched by type` };
  },
  drafting: (req) => {
    const f = facts(req) as { templates: { id: string; quotesAmount: boolean }[]; posting: { direction: string } | null };
    const wantsAmount = f.posting ? f.posting.direction === 'credit' : true;
    return { templateId: (f.templates.find((t) => t.quotesAmount === wantsAmount) ?? f.templates[0]!).id };
  },
  email_triage: (req) => {
    const f = facts(req) as { extracted: Record<string, unknown> };
    const { category, confidence } = classifyText(untrusted(req));
    const required = ['customerRef', 'cardToken', 'transactionId', 'transactionDate', 'amountMinor'];
    return { suggestedCategory: category, confidence, missingFields: required.filter((r) => !(r in f.extracted)), basis: `Email wording suggests ${category.replace(/_/g, ' ')}` };
  },
  critic: () => ({ verdict: 'pass', findings: [] }),
};
