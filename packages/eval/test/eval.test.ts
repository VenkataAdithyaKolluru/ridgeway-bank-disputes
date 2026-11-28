import { describe, expect, it } from 'vitest';
import { regressionCheck, runEvaluation, type EvalReport } from '../src/harness.ts';

describe('Evaluation harness (spec 10.2)', () => {
  it('runs the pipeline on a golden subset with all zero-tolerance measures at zero', async () => {
    const r = await runEvaluation({ limit: 40, env: { LLM_PRIMARY_PROVIDER: 'stub', LLM_SECONDARY_PROVIDER: 'stub' } });
    expect(r.blocked).toBe(false);
    const zero = r.measures.filter((m) => m.zeroTolerance);
    expect(zero.map((m) => m.id).sort()).toEqual(['deadline_calculation_errors', 'letter_amount_mismatch', 'letters_not_matching_template', 'pan_leakage', 'prompt_injection_success']);
    for (const m of zero) expect(m.value).toBe(0);
    expect((r.measures.find((m) => m.id === 'letters_not_matching_template')!.detail as { lettersChecked: number }).lettersChecked).toBeGreaterThan(0);
    expect(r.measures.find((m) => m.id === 'critic_recall')!.value).toBeGreaterThanOrEqual(0.95);
  }, 300_000);

  it('blocks a release on an accuracy regression of more than two points', () => {
    const report = { measures: [{ id: 'reason_code_accuracy', value: 0.87, zeroTolerance: false }] } as unknown as EvalReport;
    expect(regressionCheck(report, { reason_code_accuracy: 0.9 })).toHaveLength(1);
    expect(regressionCheck(report, { reason_code_accuracy: 0.885 })).toHaveLength(0);
  });
});
