import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RuleTable, Template, type Actor, type CalendarConfig, type DisputeCase, computeDeadlines } from '../src/index.ts';

const F = resolve(import.meta.dirname, '../../../fixtures');
export const fixture = <T = unknown>(name: string): T => JSON.parse(readFileSync(resolve(F, name), 'utf8')) as T;
export const RULES = fixture<unknown[]>('rules.json').map((r) => RuleTable.parse(r));
export const TEMPLATES = fixture<unknown[]>('templates.json').map((t) => Template.parse(t));
export const CAL: CalendarConfig = { utcOffsetMinutes: 330, cutoffLocalTime: '16:00', bufferBusinessDays: 1, holidays: [] };
export const SECRET = 'test-secret-test-secret-test-secret-000';

export const human = (userId: string, roles: Actor['roles'], queues = ['Q1']): Actor => ({ userId, kind: 'human', roles, queues });
export const analyst = human('ana.one', ['analyst']);
export const analyst2 = human('ana.two', ['analyst']);
export const approver = human('apr.one', ['approver']);
export const approver2 = human('apr.two', ['approver']);
export const lead = human('lead.one', ['lead']);

export function newCase(overrides: Partial<DisputeCase> = {}): DisputeCase {
  const intake = {
    channel: 'phone' as const,
    customerRef: 'cust_T00001',
    cardToken: 'tok_AAAABBBBCCCCDDDD0001',
    transactionId: 'txn_T00001',
    transactionDate: '2026-10-20',
    amountMinor: 250000,
    currency: 'INR',
    customerStatement: 'I was charged twice by HVH HOSPITALITY for the same stay.',
    contactPreference: 'app' as const,
    receivedAt: '2026-11-02T05:00:00.000Z',
  };
  const table = RULES[1]!;
  return {
    id: 'D-T1', version: 1, status: 'categorising', queue: 'Q1', network: 'NETWORK_A', intake,
    merchant: null, ruleVersion: table.version,
    deadlines: computeDeadlines({ transactionDate: intake.transactionDate, receivedAt: intake.receivedAt, network: 'NETWORK_A', reasonCode: null, stage: 'chargeback' }, table, CAL),
    pendingGate: null, gateOpenedAt: null, categorySuggestion: null, category: null, tempCredit: null, evidenceSuggestion: null,
    evidence: null, filing: null, posting: null, letters: [], manualReason: null, escalated: false, touchedBy: [], attachments: [], notes: [],
    createdAt: intake.receivedAt, updatedAt: intake.receivedAt, ...overrides,
  };
}
