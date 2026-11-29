// Demo data for a local session. Raises synthetic disputes through the running API, as the synthetic
// users would, and walks each one through the gates in order, so every screen has real records to show.
// Nothing is written to the database directly. Run it on a fresh database for a complete picture.
//   npm run dev:api        (in another terminal)
//   npm run seed:demo
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API = process.env.SEED_API ?? `http://127.0.0.1:${process.env.API_PORT ?? 8080}`;
const F = resolve(import.meta.dirname, '../../../fixtures');
type Golden = { intake: Record<string, unknown> & { transactionId: string; amountMinor: number }; labels: { category: string; reasonCode: string } };
const golden = (JSON.parse(readFileSync(resolve(F, 'golden.json'), 'utf8')) as { cases: Golden[] }).cases;
const txns = JSON.parse(readFileSync(resolve(F, 'transactions.json'), 'utf8')) as { transactionId: string; network: string }[];
const emails = (JSON.parse(readFileSync(resolve(F, 'emails.json'), 'utf8')) as { messages: Record<string, unknown>[] }).messages;
const onNetworkA = (g: Golden) => txns.find((t) => t.transactionId === g.intake.transactionId)?.network === 'NETWORK_A';

const tokens: Record<string, string> = {};
async function as(u: string) {
  if (!tokens[u]) {
    const r = await fetch(`${API}/v1/dev/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: u }) });
    if (!r.ok) throw new Error(`Development sign-in failed (${r.status}). Is the API running with AUTH_MODE=dev?`);
    tokens[u] = ((await r.json()) as { token: string }).token;
  }
  return tokens[u]!;
}
type Res<T> = { ok: boolean; status: number; body: T & { error?: string } };
async function call<T = Record<string, any>>(u: string, method: string, path: string, body?: unknown): Promise<Res<T>> {
  const r = await fetch(`${API}${path}`, { method, headers: { authorization: `Bearer ${await as(u)}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { ok: r.ok, status: r.status, body: (await r.json().catch(() => ({}))) as T & { error?: string } };
}
const failures: string[] = [];
function expect<T>(label: string, r: Res<T>): Res<T> | null {
  if (!r.ok) { failures.push(`${label}: HTTP ${r.status} ${r.body.error ?? ''}`.trim()); return null; }
  return r;
}
const analystFor = (queue: string) => (queue === 'disputes-b' ? 'ana.ravi' : 'ana.meera');
type Case = { id: string; status: string; queue: string; intake: { amountMinor: number }; evidenceSuggestion?: { proposal: { reasonCode: string; items: { id: string; label: string; required: boolean }[] } }; letters: { letterId: string; status: string; quotesAmount: boolean }[] };
// The lead can read both queues, so one reader serves every case.
const getCase = async (id: string) => (await call<{ case: Case }>('lead.arjun', 'GET', `/v1/disputes/${id}`)).body.case;

try { await fetch(`${API}/v1/health`); } catch { console.error(`API not reachable at ${API}. Start it with: npm run dev:api`); process.exit(1); }

// ------------------------------------------------------------------ 1. Raise disputes cleanly from Intake only (no mid-stage cases)
const pool = golden.filter(onNetworkA);
const cases: { stage: string; c: Case; g: Golden }[] = [];
const used = new Set<string>();
// Seed 4 fresh Queue A disputes at Task 1 (awaiting_h1) so every case starts from the beginning.
for (let i = 0; i < 4; i++) {
  const g = pool.filter((x) => !used.has(x.intake.transactionId))[i]!;
  used.add(g.intake.transactionId);
  const r = expect(`intake fresh_${i + 1}`, await call<Case>('cc.priya', 'POST', '/v1/disputes', { ...g.intake, receivedAt: new Date(Date.now() - (i + 1) * 3_600_000).toISOString() }));
  if (r) cases.push({ stage: 'awaiting_h1', c: r.body, g });
}

// One open case close to its network deadline, starting at Task 1, so the deadline-risk screen has a record.
{
  const g = pool.find((x) => !used.has(x.intake.transactionId))!;
  used.add(g.intake.transactionId);
  const transactionDate = new Date(Date.now() - 87 * 86_400_000).toISOString().slice(0, 10);
  const r = expect('intake at_risk', await call<Case>('cc.priya', 'POST', '/v1/disputes', { ...g.intake, transactionDate, receivedAt: new Date().toISOString() }));
  if (r) cases.push({ stage: 'awaiting_h1', c: r.body, g });
}

// Two NETWORK_B disputes starting cleanly at Task 1 for Queue B.
const poolB = golden.filter((g) => txns.find((t) => t.transactionId === g.intake.transactionId)?.network === 'NETWORK_B');
for (const g of poolB.filter((x) => !used.has(x.intake.transactionId)).slice(0, 2)) {
  used.add(g.intake.transactionId);
  const r = expect('intake queue B', await call<Case>('cc.priya', 'POST', '/v1/disputes', { ...g.intake, receivedAt: new Date().toISOString() }));
  if (r) cases.push({ stage: 'awaiting_h1', c: r.body, g });
}

// ------------------------------------------------------------------ 2. Email triage, pending governance items
for (const e of emails) expect('email triage', await call('cc.priya', 'POST', '/v1/emails', e));
expect('pending change request', await call('adm.kiran', 'POST', '/v1/admin/change-requests', { kind: 'kill_switch', capability: 'evidence', enabled: false }));
expect('pending prompt proposal', await call('ana.meera', 'POST', '/v1/prompts/instruction-proposals', { promptId: 'categoriser', teamQueue: 'disputes-a', text: 'Prefer the reason code that matches the merchant descriptor when the statement and descriptor differ.' }));

// ------------------------------------------------------------------ Summary
const byStatus: Record<string, number> = {};
for (const { c } of cases) { const s = (await getCase(c.id)).status; byStatus[s] = (byStatus[s] ?? 0) + 1; }
console.log('Cases by status:', JSON.stringify(byStatus));
console.log(`Emails triaged: ${emails.length}. All ${cases.length} disputes started cleanly from Intake.`);
if (failures.length) { console.log(`\n${failures.length} step(s) did not complete:`); for (const f of failures) console.log('  - ' + f); }
else console.log('All seeded steps completed.');
console.log('Sign in as Customer, Priya (Contact Agent), Meera/Ravi (Analysts), Sana/Dev (Approvers), Arjun (Lead), Kiran/Leela (Admin), or Tara (Audit).');
