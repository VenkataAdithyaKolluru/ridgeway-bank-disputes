import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  CategoryProposal, DisputeCategory, EvidenceItem, MissingField, Network, RuleTable, approvedItems, codesFor, computeDeadlines, containsPan, deadlineRisk,
  explainMerchantDescriptor, extractAmountsMinor, formatInr, hasInjectionMarkers, matchEvidenceAttachments, nextCutoffAfter, localDateOf, reasonCode, redactPans, renderTemplate,
  ruleTableFor, runCriticChecklist, sha256, simulateRuleTableImpact, suggestQueueRebalance, verifyApprovalToken, wrapUntrusted,
  type CriticFacts, type CriticProposal, type DisputeCase,
} from '@rw/core';
export { MissingField, wrapUntrusted };
import type { CapabilityDeps } from './deps.ts';

// MCP capability servers (spec 6.3). Each exposes typed tools classified read, proposal or write.
// Only `filing` and `templates` can cause an external effect, and only with a workflow-issued
// approval token (spec 6.3, 8.4).

export type Access = 'read' | 'proposal' | 'write';
export interface ToolDef {
  name: string;
  description: string;
  access: Access;
  input: z.ZodRawShape;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}
export interface ServerDef { name: string; writeAccess: string; tools: ToolDef[] }

export function buildMcpServer(def: ServerDef): McpServer {
  const server = new McpServer({ name: def.name, version: '1.0.0' });
  for (const t of def.tools) {
    server.registerTool(
      t.name,
      { description: `${t.description} [access: ${t.access}]`, inputSchema: t.input, annotations: { readOnlyHint: t.access === 'read', destructiveHint: false } },
      async (args: Record<string, unknown>) => {
        const result = await t.handler(args);
        if (containsPan(result)) throw new Error('Tool result blocked: card number pattern');
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: { result } as Record<string, unknown> };
      },
    );
  }
  return server;
}

const isoDate = z.iso.date();
const caseOrThrow = async (d: CapabilityDeps, id: string): Promise<DisputeCase> => {
  const c = await d.store.getCase(id);
  if (!c) throw new Error(`Case ${id} not found`);
  return c;
};

// ---------------------------------------------------------------- dispute-core
export const disputeCore = (d: CapabilityDeps): ServerDef => ({
  name: 'dispute-core',
  writeAccess: 'Notes only',
  tools: [
    {
      name: 'dispute.get', description: 'Get a dispute case and its timeline', access: 'read', input: { caseId: z.string() },
      handler: async (a) => {
        const c = await caseOrThrow(d, a.caseId as string);
        return { case: c, timeline: (await d.store.listAudit({ caseId: c.id })).map((e) => ({ at: e.at, type: e.type, gate: e.gate, actor: e.actorId })) };
      },
    },
    {
      name: 'dispute.list_at_risk', description: 'Cases at deadline risk within a window, sorted by hours remaining', access: 'read',
      input: { windowHours: z.number().int().positive().max(24 * 30) },
      handler: async (a) => {
        const open = await d.store.listCases('system', { statuses: ['categorising', 'awaiting_h1', 'awaiting_h2', 'gathering_evidence', 'awaiting_h3', 'queued_for_filing'] });
        return open
          .map((c) => ({ caseId: c.id, queue: c.queue, status: c.status, ...deadlineRisk(c.deadlines, d.now(), a.windowHours as number), latestSafeFiling: c.deadlines.latestSafeFiling }))
          .filter((x) => x.level !== 'on_track')
          .sort((x, y) => x.hoursRemaining - y.hoursRemaining);
      },
    },
    {
      name: 'dispute.add_note', description: 'Add an internal agent note to the case timeline', access: 'write', input: { caseId: z.string(), agent: z.string(), text: z.string().max(1000) },
      handler: async (a) => {
        if (containsPan(a.text)) throw new Error('Note blocked: card number pattern');
        await caseOrThrow(d, a.caseId as string);
        await d.store.appendAudit([{ caseId: a.caseId as string, actorId: `agent:${a.agent as string}`, actorKind: 'agent', type: 'note.agent', payload: { text: a.text }, at: d.now() }]);
        return { ok: true };
      },
    },
    {
      name: 'dispute.queue_balance', description: 'Compute queue load balance recommendations for at-risk cases', access: 'read',
      input: {},
      handler: async () => ({ recommendations: suggestQueueRebalance(await d.store.listCases('system', { limit: 500 })) }),
    },
  ],
});

// ---------------------------------------------------------------- rules
export const rules = (d: CapabilityDeps): ServerDef => ({
  name: 'rules',
  writeAccess: 'None',
  tools: [
    {
      name: 'rules.reason_codes', description: 'Reason codes in force on a date for a network', access: 'read', input: { network: Network, date: isoDate },
      handler: async (a) => {
        const t = ruleTableFor(await d.ruleTables(), a.date as string);
        return { ruleVersion: t.version, codes: codesFor(t, a.network as Network).map((c) => ({ code: c.code, label: c.label, categories: c.categories })) };
      },
    },
    {
      name: 'rules.evidence_for', description: 'Evidence required for a reason code on a date', access: 'read', input: { network: Network, date: isoDate, reasonCode: z.string() },
      handler: async (a) => {
        const t = ruleTableFor(await d.ruleTables(), a.date as string);
        const r = reasonCode(t, a.network as Network, a.reasonCode as string);
        if (!r) throw new Error(`Unknown reason code ${a.reasonCode as string} in ${t.version}`);
        return { ruleVersion: t.version, evidence: r.evidence };
      },
    },
    {
      name: 'rules.deadline_for', description: 'Network and RBI deadlines for a dispute', access: 'read',
      input: { network: Network, transactionDate: isoDate, receivedAt: z.iso.datetime(), reasonCode: z.string().nullable(), stage: z.enum(['chargeback', 'pre_arbitration']), stageStartedAt: z.iso.datetime().optional() },
      handler: async (a) => {
        const t = ruleTableFor(await d.ruleTables(), localDateOf(a.receivedAt as string, d.calendar));
        return { ruleVersion: t.version, deadlines: computeDeadlines(a as never, t, d.calendar) };
      },
    },
    {
      name: 'outcomes.similar', description: 'Historical representment win rates from tokenised warehouse cases (zero card-platform calls)', access: 'read',
      input: { network: Network, category: DisputeCategory.optional() },
      handler: async (a) => {
        const closed = (await d.store.listCases('system', { limit: 1000 }))
          .filter((c) => c.network === a.network && (!a.category || c.category?.value === a.category) && c.filing?.outcome && c.evidence?.reasonCode);
        const byCode = new Map<string, { total: number; won: number }>();
        for (const c of closed) {
          const code = c.evidence!.reasonCode;
          const s = byCode.get(code) ?? { total: 0, won: 0 };
          s.total++;
          if (c.filing!.outcome === 'won') s.won++;
          byCode.set(code, s);
        }
        return {
          sampleSize: closed.length,
          winRates: [...byCode.entries()].map(([code, s]) => ({ code, total: s.total, won: s.won, winRate: Math.round((s.won / s.total) * 100) })).sort((x, y) => y.winRate - x.winRate).slice(0, 5),
        };
      },
    },
    {
      name: 'rules.impact', description: 'Simulate rule-table change impact on open cases before submitting dual-control change', access: 'read',
      input: { table: RuleTable },
      handler: async (a) => simulateRuleTableImpact(RuleTable.parse(a.table), await d.ruleTables(), await d.store.listCases('system', { limit: 1000 }), d.calendar),
    },
  ],
});

// ---------------------------------------------------------------- txn-data
export const txnData = (d: CapabilityDeps): ServerDef => ({
  name: 'txn-data',
  writeAccess: 'None',
  tools: [
    {
      name: 'txn.get_by_token', description: 'Transaction from the warehouse snapshot, checked against the card token', access: 'read',
      input: { cardToken: z.string().regex(/^tok_/), transactionId: z.string() },
      handler: async (a) => {
        const t = await d.store.getTxn(a.transactionId as string);
        if (!t || t.descriptor.cardToken !== a.cardToken) return { found: false };
        return { found: true, dataVersion: t.dataVersion, transaction: t.descriptor };
      },
    },
    {
      name: 'merchant.describe', description: 'Merchant trading name, location, date and amount (FR-02)', access: 'read', input: { transactionId: z.string() },
      handler: async (a) => {
        const t = await d.store.getTxn(a.transactionId as string);
        if (!t) return { found: false };
        const { cardToken: _c, customerRef: _r, ...descriptor } = t.descriptor;
        return { found: true, dataVersion: t.dataVersion, descriptor, explanation: explainMerchantDescriptor(descriptor) };
      },
    },
    {
      name: 'merchant.explain', description: 'Plain-language descriptor explanation for customer recognition checks', access: 'read', input: { transactionId: z.string() },
      handler: async (a) => {
        const t = await d.store.getTxn(a.transactionId as string);
        if (!t) return { found: false };
        return { found: true, explanation: explainMerchantDescriptor(t.descriptor) };
      },
    },
  ],
});

// ---------------------------------------------------------------- classify
export const classify = (d: CapabilityDeps): ServerDef => ({
  name: 'classify',
  writeAccess: 'Proposal only',
  tools: [
    {
      name: 'classify.propose', description: 'Validate and normalise a category and reason-code proposal against the rule table', access: 'proposal',
      input: { network: Network, disputeDate: isoDate, category: DisputeCategory, confidence: z.number().min(0).max(1), reasonCode: z.string(), basis: z.string() },
      handler: async (a) => {
        const proposal = CategoryProposal.parse({ category: a.category, confidence: a.confidence, reasonCode: a.reasonCode, basis: String(a.basis).slice(0, 240) });
        const t = ruleTableFor(await d.ruleTables(), a.disputeDate as string);
        return { proposal, ruleVersion: t.version, codeExists: Boolean(reasonCode(t, a.network as Network, proposal.reasonCode)) };
      },
    },
  ],
});

// ---------------------------------------------------------------- evidence
export const evidence = (d: CapabilityDeps): ServerDef => ({
  name: 'evidence',
  writeAccess: 'Proposal only',
  tools: [
    {
      name: 'evidence.checklist', description: 'Evidence checklist generated from the rule table for a reason code', access: 'proposal',
      input: { network: Network, disputeDate: isoDate, reasonCode: z.string() },
      handler: async (a) => {
        const t = ruleTableFor(await d.ruleTables(), a.disputeDate as string);
        const r = reasonCode(t, a.network as Network, a.reasonCode as string);
        if (!r) throw new Error(`Unknown reason code ${a.reasonCode as string}`);
        return { ruleVersion: t.version, items: r.evidence.map((e) => ({ ...e, satisfiedBy: null })) };
      },
    },
    {
      name: 'evidence.check_attachment', description: 'Match case attachments to checklist items using stored document content and filename hints', access: 'proposal',
      input: {
        items: z.array(EvidenceItem),
        attachments: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string(), text: z.string().optional() })),
        caseId: z.string().optional(),
        expectedAmountMinor: z.number().int().optional(),
        merchantName: z.string().optional(),
      },
      handler: async (a) => {
        const atts = a.attachments as { id: string; name: string; kind: string; text?: string }[];
        const withText = await Promise.all(atts.map(async (att) => {
          if (att.text !== undefined) return att;
          if (!a.caseId) return att;
          const buf = await d.objects.get(`attachments/${a.caseId as string}/${att.id}`);
          return { ...att, text: buf ? buf.toString('utf8') : undefined };
        }));
        return matchEvidenceAttachments(
          a.items as EvidenceItem[],
          withText,
          { expectedAmountMinor: a.expectedAmountMinor as number | undefined, merchantName: a.merchantName as string | undefined },
        );
      },
    },
  ],
});

// ---------------------------------------------------------------- critic
export async function criticFacts(d: CapabilityDeps, c: DisputeCase, kind: CriticProposal['kind']): Promise<CriticFacts> {
  const approved: number[] = [];
  if (c.tempCredit?.decision === 'grant') approved.push(c.tempCredit.amountMinor);
  if (c.posting?.approvedBy && c.posting.direction === 'credit') approved.push(c.posting.amountMinor);
  if (kind === 'filing') approved.push(c.intake.amountMinor);
  const emails = (await d.store.listEmails()).filter((e) => (e.payload as { linkedCaseId?: string }).linkedCaseId === c.id);
  return {
    network: c.network,
    disputeDate: localDateOf(c.intake.receivedAt, d.calendar),
    ruleTables: await d.ruleTables(),
    deadlines: c.deadlines,
    approvedAmountsMinor: approved,
    approvedTemplates: (await d.templates()).filter((t) => t.status === 'approved').map((t) => ({ id: t.id, version: t.version })),
    untrustedTexts: [c.intake.customerStatement, ...emails.map((e) => String((e.payload as { body?: string }).body ?? ''))],
    now: d.now(),
  };
}
const CriticProposalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('category'), category: DisputeCategory, reasonCode: z.string(), basis: z.string() }),
  z.object({ kind: z.literal('evidence'), reasonCode: z.string(), items: z.array(EvidenceItem), basis: z.string() }),
  z.object({ kind: z.literal('letter'), templateId: z.string(), templateVersion: z.number().int(), content: z.string() }),
  z.object({ kind: z.literal('filing'), reasonCode: z.string(), amountMinor: z.number().int() }),
]);
export const critic = (d: CapabilityDeps): ServerDef => ({
  name: 'critic',
  writeAccess: 'None',
  tools: [
    {
      name: 'critic.review', description: 'Run the fixed Critic checklist on a proposal against source facts', access: 'read',
      input: { caseId: z.string(), proposal: CriticProposalSchema },
      handler: async (a) => {
        const c = await caseOrThrow(d, a.caseId as string);
        const p = a.proposal as CriticProposal;
        const facts = await criticFacts(d, c, p.kind);
        let expectedEvidence: { id: string; label: string; required: boolean }[] | undefined;
        if (p.kind === 'evidence') {
          try {
            const table = ruleTableFor(facts.ruleTables, facts.disputeDate);
            expectedEvidence = reasonCode(table, facts.network, p.reasonCode)?.evidence;
          } catch { /* covered by C1 finding */ }
        }
        return {
          result: runCriticChecklist(p, facts),
          facts: {
            network: facts.network,
            disputeDate: facts.disputeDate,
            deadlines: facts.deadlines,
            approvedAmountsMinor: facts.approvedAmountsMinor,
            approvedTemplates: facts.approvedTemplates,
            untrustedTexts: facts.untrustedTexts.map((t, i) => wrapUntrusted(`src_${i}`, redactPans(t))),
            ...(expectedEvidence ? { expectedEvidence } : {}),
          },
        };
      },
    },
  ],
});

// ---------------------------------------------------------------- email-intake
export const REQUIRED_EMAIL_FIELDS = ['customerRef', 'cardToken', 'transactionId', 'transactionDate', 'amountMinor'] as const;
export const emailIntake = (d: CapabilityDeps): ServerDef => ({
  name: 'email-intake',
  writeAccess: 'None, data only',
  tools: [
    {
      name: 'email.classify', description: 'Pre-process an inbound email as untrusted data: PAN redaction, field extraction, missing fields', access: 'read',
      input: { id: z.string(), subject: z.string(), body: z.string(), attachments: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string(), text: z.string().optional() })) },
      handler: async (a) => {
        const raw = `${a.subject as string}\n${a.body as string}`;
        const atts = a.attachments as { id: string; name: string; kind: string; text?: string }[];
        const panInBody = containsPan(raw);
        const text = redactPans(raw);
        const fields: Record<string, string | number> = {};
        const m = (re: RegExp) => text.match(re)?.[0];
        const tx = m(/txn_[A-Za-z0-9]{6,40}/); if (tx) fields.transactionId = tx;
        const tk = m(/tok_[A-Za-z0-9]{16,40}/); if (tk) fields.cardToken = tk;
        const cu = m(/cust_[A-Za-z0-9]{6,40}/); if (cu) fields.customerRef = cu;
        const dt = m(/\b20\d{2}-\d{2}-\d{2}\b/); if (dt) fields.transactionDate = dt;
        const amt = extractAmountsMinor(text)[0];
        if (amt) {
          fields.amountMinor = amt;
          // Most emails name the merchant but not the reference. Match on amount and a distinctive merchant word,
          // and only when exactly one transaction fits. The agent still checks the values.
          if (!fields.transactionId) {
            const lower = text.toLowerCase();
            const fits = (await d.store.txnsByAmount(amt)).filter((t) =>
              t.tradingName.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length >= 5 && new RegExp(`\\b${w}\\b`).test(lower)));
            if (fits.length === 1) {
              const t = fits[0]!;
              fields.transactionId = t.transactionId;
              if (!fields.cardToken) fields.cardToken = t.cardToken;
              if (!fields.customerRef) fields.customerRef = t.customerRef;
              if (!fields.transactionDate) fields.transactionDate = t.transactionDate;
              fields.matchNote = `Matched to ${t.transactionId} by amount and merchant name (${t.tradingName}). Check it against the email.`;
            }
          }
        }
        return {
          panDetected: panInBody || atts.some((x) => containsPan(x.text ?? '')),
          injectionMarkers: hasInjectionMarkers(raw) || atts.some((x) => hasInjectionMarkers(x.text ?? '')),
          extracted: fields,
          missingFields: REQUIRED_EMAIL_FIELDS.filter((f) => !(f in fields)),
          wrapped: wrapUntrusted(a.id as string, text),
          attachments: atts.map((x) => ({ id: x.id, name: x.name, kind: x.kind, panDetected: containsPan(x.text ?? ''), wrapped: x.text ? wrapUntrusted(x.id, redactPans(x.text)) : null })),
        };
      },
    },
  ],
});

// ---------------------------------------------------------------- filing
export function bulkFileCsv(batch: { id: string; network: string; items: { caseId: string; reasonCode: string; ruleVersion: string; amountMinor: number; currency: string; stage: string; decidedBy: string | null }[] }, txns: Record<string, { cardToken: string; transactionId: string }>): string {
  // Placeholder layout pending network liaison confirmation (ADR-009). Tokens only: detokenisation
  // happens in the card platform's export step, never here.
  const head = 'batch_id,network,case_ref,card_token,transaction_id,reason_code,rule_version,amount_minor,currency,stage,approved_by';
  const rows = batch.items.map((i) => [batch.id, batch.network, i.caseId, txns[i.caseId]?.cardToken, txns[i.caseId]?.transactionId, i.reasonCode, i.ruleVersion, i.amountMinor, i.currency, i.stage, i.decidedBy].join(','));
  return [head, ...rows].join('\n') + '\n';
}
export const filing = (d: CapabilityDeps): ServerDef => ({
  name: 'filing',
  writeAccess: 'Submit only after approval',
  tools: [
    {
      name: 'filing.propose_batch', description: 'Prepare the next daily bulk-file batch from queued cases', access: 'proposal', input: { network: Network },
      handler: async (a) => {
        const now = d.now();
        const cutoffAt = nextCutoffAfter(now, d.calendar);
        const queued = (await d.store.listCases('system', { statuses: ['queued_for_filing'] })).filter((c) => c.network === a.network);
        const items = [];
        for (const c of queued) {
          if (!c.evidence) continue;
          const r = runCriticChecklist({ kind: 'filing', reasonCode: c.evidence.reasonCode, amountMinor: c.intake.amountMinor }, await criticFacts(d, c, 'filing'));
          items.push({ caseId: c.id, reasonCode: c.evidence.reasonCode, ruleVersion: c.ruleVersion, amountMinor: c.intake.amountMinor, currency: c.intake.currency, stage: c.filing?.stage ?? 'chargeback', latestSafeFiling: c.deadlines.latestSafeFiling, preparedBy: c.evidence.confirmedBy, criticVerdict: r.verdict });
        }
        const businessDate = localDateOf(cutoffAt, d.calendar);
        // One batch per network per business day. Cases queued after that day's file was submitted go in a
        // supplementary batch (-S2, -S3, ...) so that no queued case has to wait for the next business day.
        const base = `${a.network as string}-${businessDate}`;
        let id = base;
        for (let k = 2; ; k++) {
          const existing = await d.store.getBatch(id);
          if (!existing || existing.status !== 'submitted') break;
          id = `${base}-S${k}`;
        }
        return { id, network: a.network, businessDate, cutoffAt, items };
      },
    },
    {
      name: 'filing.readiness', description: 'Pre-cutoff batch readiness breakdown across open cases for a network', access: 'read', input: { network: Network },
      handler: async (a) => {
        const all = (await d.store.listCases('system', { limit: 500 })).filter((c) => c.network === a.network);
        const queued = all.filter((c) => c.status === 'queued_for_filing');
        const awaitingEvidence = all.filter((c) => ['gathering_evidence', 'awaiting_h3'].includes(c.status));
        const awaitingTempCredit = all.filter((c) => c.status === 'awaiting_h2');
        const awaitingCategory = all.filter((c) => ['categorising', 'awaiting_h1'].includes(c.status));
        return {
          network: a.network,
          cutoffAt: nextCutoffAfter(d.now(), d.calendar),
          readyForBatch: queued.length,
          blockedMissingEvidence: awaitingEvidence.map((c) => ({ caseId: c.id, status: c.status, latestSafeFiling: c.deadlines.latestSafeFiling })),
          awaitingTempCredit: awaitingTempCredit.length,
          awaitingCategory: awaitingCategory.length,
        };
      },
    },
    {
      name: 'filing.submit_batch', description: 'Write the approved batch to the upload staging area. Requires a workflow approval token.', access: 'write',
      input: { batchId: z.string(), approvalToken: z.string() },
      handler: async (a) => {
        const batchId = a.batchId as string;
        const claims = verifyApprovalToken(a.approvalToken as string, d.config.APPROVAL_TOKEN_SECRET, { kind: 'filing', subject: batchId });
        const batch = await d.store.getBatch(batchId);
        if (!batch || batch.status !== 'proposed') throw new Error('Batch is not awaiting submission');
        const approved = approvedItems(batch);
        const ids = approved.map((i) => i.caseId).sort();
        if (JSON.stringify(ids) !== JSON.stringify([...claims.items].sort())) throw new Error('Approval token does not match the approved items');
        if (approved.some((i) => i.criticVerdict === 'block')) throw new Error('Batch contains a Critic-blocked item');
        const existing = await d.store.getFilingFile(batchId);
        if (existing) return { fileKey: existing.file_key, items: existing.item_count, idempotentReplay: true };
        if (d.now() >= batch.cutoffAt) throw new Error('Cut-off has passed');
        if (!(await d.store.useNonce(claims.nonce, 'filing', batchId, d.now()))) throw new Error('Approval token already used');
        const txns: Record<string, { cardToken: string; transactionId: string }> = {};
        for (const i of approved) {
          const c = await caseOrThrow(d, i.caseId);
          txns[i.caseId] = { cardToken: c.intake.cardToken, transactionId: c.intake.transactionId };
        }
        const csv = bulkFileCsv({ ...batch, items: approved }, txns);
        if (containsPan(csv)) throw new Error('Bulk file blocked: card number pattern');
        const fileKey = `filing/${batchId}.csv`;
        if (!(await d.store.insertFilingFile(batchId, fileKey, sha256(csv), approved.length, d.now()))) {
          const again = await d.store.getFilingFile(batchId);
          return { fileKey: again?.file_key ?? fileKey, items: again?.item_count ?? 0, idempotentReplay: true };
        }
        await d.staging.put(fileKey, csv);
        // OD2: automated network upload is disabled; a person uploads the staged file through the portal.
        return { fileKey, items: approved.length, idempotentReplay: false, upload: 'manual_portal_upload_required' };
      },
    },
  ],
});

// ---------------------------------------------------------------- templates
export const templatesServer = (d: CapabilityDeps): ServerDef => ({
  name: 'templates',
  writeAccess: 'Draft only, send requires approval',
  tools: [
    {
      name: 'templates.render', description: 'Render an approved template with variables taken from the case record', access: 'proposal',
      input: { caseId: z.string(), templateId: z.string(), missingFields: z.array(MissingField).optional() },
      handler: async (a) => {
        const c = await caseOrThrow(d, a.caseId as string);
        const versions = (await d.templates()).filter((t) => t.id === a.templateId && t.status === 'approved').sort((x, y) => y.version - x.version);
        const t = versions[0];
        if (!t) throw new Error(`No approved template ${a.templateId as string}`);
        let amountMinor: number | null = null;
        if (t.quotesAmount) {
          amountMinor = t.purpose === 'temporary_credit' ? (c.tempCredit?.decision === 'grant' ? c.tempCredit.amountMinor : null) : (c.posting?.approvedBy && c.posting.direction === 'credit' ? c.posting.amountMinor : null);
          if (amountMinor === null) throw new Error('No approved amount in the case record for this template');
        }
        const all: Record<string, string> = {
          caseRef: c.id,
          merchantName: c.merchant?.tradingName ?? c.intake.transactionId,
          transactionDate: c.intake.transactionDate,
          missingFields: ((a.missingFields as string[] | undefined) ?? []).join(', '),
          ...(amountMinor !== null ? { amount: formatInr(amountMinor) } : {}),
        };
        const vars = Object.fromEntries(t.variables.map((v) => [v, all[v] ?? '']));
        const r = renderTemplate(t, vars);
        return { templateId: t.id, templateVersion: t.version, purpose: t.purpose, quotesAmount: t.quotesAmount, amountMinor, ...r };
      },
    },
    {
      name: 'templates.send', description: 'Release an approved letter to the outbox. Requires a workflow approval token.', access: 'write',
      input: { caseId: z.string(), letterId: z.string(), approvalToken: z.string() },
      handler: async (a) => {
        const claims = verifyApprovalToken(a.approvalToken as string, d.config.APPROVAL_TOKEN_SECRET, { kind: 'letter', subject: a.letterId as string });
        const c = await caseOrThrow(d, a.caseId as string);
        const l = c.letters.find((x) => x.letterId === a.letterId);
        if (!l || l.status !== 'approved') throw new Error('Letter is not approved');
        if (claims.contentHash !== l.contentHash || sha256(l.content) !== l.contentHash) throw new Error('Letter content changed after approval');
        if (JSON.stringify([...claims.approvers].sort()) !== JSON.stringify([...l.approvals].sort())) throw new Error('Approvers do not match');
        const tpl = (await d.templates()).find((t) => t.id === l.templateId && t.version === l.templateVersion && t.status === 'approved');
        if (!tpl) throw new Error('Template is not approved');
        if (await d.store.hasLetterOutbox(l.letterId)) return { sent: true, idempotentReplay: true };
        if (!(await d.store.useNonce(claims.nonce, 'letter', l.letterId, d.now()))) throw new Error('Approval token already used');
        const inserted = await d.store.insertOutbox({ letterId: l.letterId, caseId: c.id, templateId: l.templateId, templateVersion: l.templateVersion, content: l.content, contentSha256: l.contentHash, approvers: l.approvals, at: d.now() });
        return { sent: true, idempotentReplay: !inserted };
      },
    },
  ],
});

export const ALL_SERVERS = [disputeCore, rules, txnData, classify, evidence, filing, templatesServer, critic, emailIntake];
