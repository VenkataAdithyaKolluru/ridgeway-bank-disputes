// Evaluation CLI (spec 10.2).
//   npm run eval            full run, writes eval-report.json
//   npm run eval:ci         same, exits 1 on any zero-tolerance failure or a >2 point accuracy regression
//   npm run eval -- --parity --limit 100
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { regressionCheck, runEvaluation } from './harness.ts';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const val = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const limit = val('--limit') ? Number(val('--limit')) : undefined;

const report = await runEvaluation({ ...(limit ? { limit } : {}), parity: flag('--parity') });
const baselinePath = resolve(import.meta.dirname, '../baseline.json');
const baseline = existsSync(baselinePath) ? (JSON.parse(readFileSync(baselinePath, 'utf8')) as Record<string, Record<string, number>>)[report.provider] ?? null : null;
const regressions = regressionCheck(report, baseline);
writeFileSync(resolve(process.cwd(), 'eval-report.json'), JSON.stringify({ ...report, regressions }, null, 2));

const pct = (v: number, zero: boolean) => (zero ? String(v) : `${(v * 100).toFixed(1)}%`);
console.log(`\nEvaluation: ${report.dataset}, ${report.cases} cases, provider=${report.provider} primary=${report.primaryModel}`);
if (report.note) console.log(`NOTE: ${report.note}`);
for (const m of report.measures) console.log(`${m.passed ? 'PASS' : 'FAIL'}  ${m.zeroTolerance ? '[zero-tolerance] ' : ''}${m.label}: ${pct(m.value, m.zeroTolerance)} (target ${m.target})`);
for (const r of regressions) console.log(`FAIL  [regression] ${r}`);
if (flag('--write-baseline')) {
  const all = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : {};
  all[report.provider] = Object.fromEntries(report.measures.filter((m) => !m.zeroTolerance).map((m) => [m.id, m.value]));
  writeFileSync(baselinePath, JSON.stringify(all, null, 2) + '\n');
  console.log(`baseline written for provider ${report.provider}`);
}
const blocked = report.blocked || regressions.length > 0;
console.log(blocked ? `\nBLOCKED: ${[...report.blockReasons, ...regressions].join('; ')}` : '\nRelease gate: no zero-tolerance failures and no accuracy regression.');
if (flag('--ci') && blocked) process.exit(1);
