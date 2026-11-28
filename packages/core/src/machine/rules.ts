import { z } from 'zod';
import { DisputeCategory, Network } from './schemas.ts';

// Versioned rule tables with effective dates (spec 9.2, JTBD 6 "Rule tables").
// Never embedded in prompts or model weights; a rule change is a configuration update.

export const ReasonCodeRule = z.object({
  code: z.string(),
  label: z.string(),
  categories: z.array(DisputeCategory),
  filingWindowDays: z.number().int().positive(),
  preArbWindowDays: z.number().int().positive(),
  evidence: z.array(z.object({ id: z.string(), label: z.string(), required: z.boolean() })),
});
export type ReasonCodeRule = z.infer<typeof ReasonCodeRule>;

export const RuleTable = z.object({
  version: z.string(),
  effectiveFrom: z.iso.date(),
  synthetic: z.boolean(),
  approvedBy: z.array(z.string()),
  networks: z.record(Network, z.object({ reasonCodes: z.array(ReasonCodeRule).min(1) })),
  regulatory: z.object({
    // Placeholders to be confirmed by Compliance (ADR-007).
    rbiTempCreditBusinessDays: z.number().int().positive(),
    rbiResolutionCalendarDays: z.number().int().positive(),
    // Days for the explanation / ombudsman-readiness window. Placeholder until Compliance confirms it.
    explanationDays: z.number().int().positive().default(30),
    confirmedByCompliance: z.boolean(),
  }),
});
export type RuleTable = z.infer<typeof RuleTable>;

/** Rule table in force on a given date (YYYY-MM-DD): latest effectiveFrom <= date. */
export function ruleTableFor(tables: RuleTable[], date: string): RuleTable {
  const candidates = tables.filter((t) => t.effectiveFrom <= date).sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1));
  const t = candidates[0];
  if (!t) throw new Error(`No rule table in force on ${date}`);
  return t;
}

export function reasonCode(table: RuleTable, network: Network, code: string): ReasonCodeRule | undefined {
  return table.networks[network]?.reasonCodes.find((r) => r.code === code);
}

export function codesFor(table: RuleTable, network: Network): ReasonCodeRule[] {
  return table.networks[network]?.reasonCodes ?? [];
}
