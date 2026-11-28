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
const analystFor = (queue: string) => (queue === 'disputes-a' ? 'ops.agent' : 'ops.agent');
type Case = { id: string; status: string; queue: string; intake: { amountMinor: number }; evidenceSuggestion?: { proposal: { reasonCode: string; items: { id: string; label: string; required: boolean }[] } }; letters: { letterId: string; status: string; quotesAmount: boolean }[] };
// The lead can read both queues, so one reader serves every case.
const getCase = async (id: string) => (await call<{ case: Case }>('ops.approver1', 'GET', `/v1/disputes/${id}`)).body.case;

try { await fetch(`${API}/v1/health`); } catch { console.error(`API not reachable at ${API}. Start it with: npm run dev:api`); process.exit(1); }

// ------------------------------------------------------------------ 1. Raise disputes
const pool = golden.filter(onNetworkA);
const fraud = pool.find((g) => g.labels.category === 'fraud_suspected') ?? pool[0]!;
const plan = [
  'closed', 'awaiting_h6_checker', 'representment', 'awaiting_final_letter', 'awaiting_h6_maker',
  'queued_for_filing', 'awaiting_h3', 'awaiting_h2', 'withdrawn', 'fraud', 'awaiting_h1', 'categorising',
] as const;
const cases: { stage: (typeof plan)[number]; c: Case; g: Golden }[] = [];
const used = new Set<string>();
for (const [i, stage] of plan.entries()) {
  const g = stage === 'fraud' ? fraud : pool.filter((x) => !used.has(x.intake.transactionId))[i]!;
  used.add(g.intake.transactionId);
  const r = expect(`intake ${stage}`, await call<Case>('ops.agent', 'POST', '/v1/disputes', { ...g.intake, receivedAt: new Date(Date.now() - (i + 1) * 3_600_000).toISOString() }));
  if (r) cases.push({ stage, c: r.body, g });
}

// Two open cases close to or past their network deadline, so the deadline-risk screen has records.
// The transaction date sets the deadline: NETWORK_A's shortest provisional window is 90 days.
for (const [label, daysAgo] of [['at risk', 87], ['overdue', 100]] as const) {
  // A transaction can have only one open dispute, so take one that no earlier stage has used.
  const g = pool.find((x) => !used.has(x.intake.transactionId))!;
  used.add(g.intake.transactionId);
  const transactionDate = new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  const r = expect(`intake ${label}`, await call<Case>('ops.agent', 'POST', '/v1/disputes', { ...g.intake, transactionDate, receivedAt: new Date().toISOString() }));
  if (r) cases.push({ stage: 'categorising', c: r.body, g }); // left at its first gate
}

// NETWORK_B disputes go to queue B, so a second analyst has work of their own.
const poolB = golden.filter((g) => txns.find((t) => t.transactionId === g.intake.transactionId)?.network === 'NETWORK_B');
for (const g of poolB.filter((x) => !used.has(x.intake.transactionId)).slice(0, 3)) {
  used.add(g.intake.transactionId);
  const r = expect('intake queue B', await call<Case>('ops.agent', 'POST', '/v1/disputes', { ...g.intake, receivedAt: new Date().toISOString() }));
  if (r) cases.push({ stage: 'awaiting_h3', c: r.body, g }); // H2 is decided, so these wait for queue B's analyst at H3
}

// ------------------------------------------------------------------ 2. Categorise (H1) and temporary credit (H2)
for (const { stage, c, g } of cases) {
  if (stage === 'categorising') continue;
  let cur = await getCase(c.id);
  if (stage === 'fraud') {
    expect('fraud handoff', await call('ops.agent', 'POST', `/v1/disputes/${c.id}/commands`, { type: 'ConfirmCategory', category: 'fraud_suspected', reasonCode: 'X-FRAUD' }));
    continue;
  }
  if (stage === 'awaiting_h1') continue; // left waiting at H1
  if (cur.status === 'awaiting_h1') {
    expect('H1 confirm', await call(analystFor(cur.queue), 'POST', `/v1/disputes/${c.id}/commands`, { type: 'ConfirmCategory', category: g.labels.category, reasonCode: g.labels.reasonCode }));
    cur = await getCase(c.id);
  }
  if (stage === 'awaiting_h2') continue; // left waiting at H2
  expect('H2 temporary credit', await call('ops.approver1', 'POST', `/v1/disputes/${c.id}/commands`, { type: 'DecideTempCredit', decision: 'grant', amountMinor: g.intake.amountMinor, reason: 'Within the RBI shadow credit window' }));
}

// ------------------------------------------------------------------ 3. Evidence and reason code (H3), then filing queue
for (const { stage, c } of cases) {
  if (!['representment', 'awaiting_final_letter', 'awaiting_h6_maker', 'queued_for_filing', 'closed', 'awaiting_h6_checker'].includes(stage)) continue;
  const cur = await getCase(c.id);
  const ev = cur.evidenceSuggestion?.proposal;
  if (!ev) { failures.push(`no evidence suggestion for ${c.id}`); continue; }
  const items = [];
  for (const item of ev.items) {
    if (!item.required) { items.push(item); continue; }
    const attachment = { id: `att_${c.id.slice(-6)}_${item.id}`, name: item.label, kind: 'document' };
    expect('attach evidence', await call(analystFor(cur.queue), 'POST', `/v1/disputes/${c.id}/commands`, { type: 'AttachEvidence', attachment }));
    items.push({ ...item, satisfiedBy: attachment.id });
  }
  expect('H3 confirm', await call(analystFor(cur.queue), 'POST', `/v1/disputes/${c.id}/commands`, { type: 'ConfirmReasonCodeEvidence', reasonCode: ev.reasonCode, items }));
}
// Cases at awaiting_h3 keep their temporary credit decision and wait for evidence. Withdrawn before filing.
for (const { stage, c } of cases) {
  if (stage === 'withdrawn') expect('withdraw', await call('ops.agent', 'POST', `/v1/disputes/${c.id}/commands`, { type: 'Withdraw', reason: 'Customer withdrew the dispute' }));
}

// ------------------------------------------------------------------ 4. Filing batch (H4): prepare, approve the first five, submit
// The batch is dated to the next business day, so take its id from the proposal rather than from today's date.
const prepared = expect('batch prepare', await call<{ id: string }>('ops.approver1', 'POST', '/v1/batches/propose', { network: 'NETWORK_A' }));
const batchId = prepared?.body.id ?? 'NETWORK_A-unknown';
const filingStages = ['closed', 'awaiting_h6_checker', 'representment', 'awaiting_final_letter', 'awaiting_h6_maker'];
const toFile = cases.filter((x) => filingStages.includes(x.stage));
for (const { c } of toFile) expect('batch approve item', await call('ops.approver2', 'POST', `/v1/batches/${batchId}/decisions`, { type: 'DecideItem', caseId: c.id, decision: 'approved' }));
expect('batch submit', await call('ops.approver2', 'POST', `/v1/batches/${batchId}/submit`));

// ------------------------------------------------------------------ 5. Network responses, then posting (H6) and letters (H5)
const outcome: Record<string, 'won' | 'lost' | 'representment'> = { closed: 'won', awaiting_h6_checker: 'lost', representment: 'representment', awaiting_final_letter: 'won', awaiting_h6_maker: 'lost' };
const csv = ['case_ref,outcome,rebuttal_note', ...toFile.map((x) => `${x.c.id},${outcome[x.stage]},Synthetic response`)].join('\n');
expect('network response', await call('ops.approver2', 'POST', '/v1/network-responses', { csv }));
for (const { stage, c } of toFile) {
  if (!['closed', 'awaiting_h6_checker', 'awaiting_final_letter'].includes(stage)) continue;
  const cur = await getCase(c.id);
  const amount = cases.find((x) => x.c.id === c.id)!.g.intake.amountMinor;
  expect('posting prepare', await call(analystFor(cur.queue), 'POST', `/v1/disputes/${c.id}/commands`, { type: 'PreparePosting', direction: 'credit', amountMinor: amount, reason: 'Provisional credit reversed after the network win' }));
  if (stage === 'awaiting_h6_checker') continue;
  expect('posting approve', await call('ops.approver2', 'POST', `/v1/disputes/${c.id}/commands`, { type: 'ApprovePosting' }));
  if (stage === 'awaiting_final_letter') continue;
  // Final letter: approved by a second approver when it quotes an amount.
  for (const approver of ['ops.approver1', 'ops.approver2']) {
    const letter = (await getCase(c.id)).letters.find((l) => l.status === 'awaiting_h5');
    if (!letter) break;
    expect('letter approve', await call(approver, 'POST', `/v1/disputes/${c.id}/commands`, { type: 'ApproveLetter', letterId: letter.letterId }));
  }
}

// ------------------------------------------------------------------ 6. Email triage, pending governance items
for (const e of emails) expect('email triage', await call('ops.agent', 'POST', '/v1/emails', e));
expect('pending change request', await call('admin.a', 'POST', '/v1/admin/change-requests', { kind: 'kill_switch', capability: 'evidence', enabled: false }));
expect('pending prompt proposal', await call('ops.agent', 'POST', '/v1/prompts/instruction-proposals', { promptId: 'categoriser', teamQueue: 'disputes-a', text: 'Prefer the reason code that matches the merchant descriptor when the statement and descriptor differ.' }));

// ------------------------------------------------------------------ Summary
const byStatus: Record<string, number> = {};
for (const { c } of cases) { const s = (await getCase(c.id)).status; byStatus[s] = (byStatus[s] ?? 0) + 1; }
console.log('Cases by status:', JSON.stringify(byStatus));
console.log(`Emails triaged: ${emails.length}. Filing batch: NETWORK_A prepared and submitted for ${toFile.length} cases (${toFile.length} stages).`);
if (failures.length) { console.log(`\n${failures.length} step(s) did not complete:`); for (const f of failures) console.log('  - ' + f); }
else console.log('All seeded steps completed.');
console.log('Sign in as the Customer (demo customer 1), Operations Agent, Operations Approver 1 or 2, or Admin A or B.');
