import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, type Actor, type IntakeInput } from '@rw/core';
import type { LlmRouter } from '@rw/llm';
import { createPlatform, FIXTURES, type Platform } from '../src/index.ts';

export const SECRET = 'test-secret-test-secret-test-secret-000';
export interface Golden { id: string; intake: IntakeInput; labels: { category: string; reasonCode: string; requiredEvidence: string[]; ruleVersion: string }; representmentOutcome: 'won' | 'lost' }
export const GOLDEN = (JSON.parse(readFileSync(resolve(FIXTURES, 'golden.json'), 'utf8')) as { cases: Golden[] }).cases;
export const goldenBy = (category: string, network?: string) => {
  const txns = JSON.parse(readFileSync(resolve(FIXTURES, 'transactions.json'), 'utf8')) as { transactionId: string; network: string }[];
  const g = GOLDEN.find((x) => x.labels.category === category && (!network || txns.find((t) => t.transactionId === x.intake.transactionId)?.network === network));
  if (!g) throw new Error(`no golden ${category}`);
  return g;
};

export const u = (userId: string, roles: Actor['roles'], queues = ['disputes-a', 'disputes-b']): Actor => ({ userId, kind: 'human', roles, queues });
export const AGENT = u('cc.agent', ['contact_agent']);
export const ANALYST = u('ana.one', ['analyst']);
export const ANALYST_B_ONLY = u('ana.b', ['analyst'], ['disputes-b']);
export const APPROVER = u('apr.one', ['approver']);
export const APPROVER2 = u('apr.two', ['approver']);
export const ANALYST_APPROVER = u('dual.role', ['analyst', 'approver']);
export const LEAD = u('lead.one', ['lead']);
export const ADMIN = u('adm.one', ['admin']);
export const ADMIN2 = u('adm.two', ['admin']);

export interface Kit extends Platform { clock: { now: string }; advance(hours: number): void }

export async function kit(env: Record<string, string> = {}, router?: LlmRouter, start = '2026-11-20T04:00:00.000Z'): Promise<Kit> {
  const clock = { now: start };
  const config = loadConfig({ APPROVAL_TOKEN_SECRET: SECRET, LLM_PRIMARY_PROVIDER: 'stub', LLM_SECONDARY_PROVIDER: 'stub', NODE_ENV: 'test', ...env });
  const p = await createPlatform(config, { now: () => clock.now, inMemoryObjects: true, ...(router ? { router } : {}) });
  return Object.assign(p, { clock, advance: (h: number) => { clock.now = new Date(Date.parse(clock.now) + h * 3600_000).toISOString(); } });
}

/** Drive a case from intake to queued_for_filing with person confirmations at every gate. */
export async function toQueued(k: Kit, g: Golden, analyst: Actor = ANALYST) {
  const created = await k.engine.intake(g.intake, AGENT);
  if (!created.ok) throw new Error(created.message);
  let c = created.value;
  if (c.status === 'awaiting_h1') {
    const r = await k.engine.command(c.id, { type: 'ConfirmCategory', category: g.labels.category as never, reasonCode: g.labels.reasonCode }, analyst);
    if (!r.ok) throw new Error(r.message);
    c = r.value;
  }
  const h2 = await k.engine.command(c.id, { type: 'DecideTempCredit', decision: 'grant', amountMinor: g.intake.amountMinor, reason: 'RBI shadow credit window' }, APPROVER);
  if (!h2.ok) throw new Error(h2.message);
  c = h2.value;
  const sug = c.evidenceSuggestion!.proposal;
  // Attach a document for each required item, as an analyst does, then match it.
  const items = [];
  for (const i of sug.items) {
    if (!i.required) { items.push(i); continue; }
    const attachment = { id: `att_${i.id}`, name: i.label, kind: 'document' };
    const a = await k.engine.command(c.id, { type: 'AttachEvidence', attachment }, analyst);
    if (!a.ok) throw new Error(a.message);
    items.push({ ...i, satisfiedBy: attachment.id });
  }
  const h3 = await k.engine.command(c.id, { type: 'ConfirmReasonCodeEvidence', reasonCode: sug.reasonCode, items }, analyst);
  if (!h3.ok) throw new Error(h3.message);
  return h3.value;
}
