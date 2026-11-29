import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { trace } from '@opentelemetry/api';
import { z } from 'zod';
import {
  CAPABILITIES, CUSTOMER_REASONS, EVIDENCE_HINTS, Network, RuleTable, customerReason, customerStatus, answerCustomerHelper, answerStaffCopilot, atRiskWithRecommendations, batchDiff, buildH2Brief,
  buildIsolatedStageAgent, buildPreArbStrategy, containsPan, deadlineRisk, evaluateStageIsolation, openDecisions, calendarFrom,
  scanAttachment, simulateRuleTableImpact, summarizeFraudHandoff, validateRuleTableCandidate, type Actor, type MerchantDescriptor, type Role,
} from '@rw/core';
import { HumanCommand, OPEN_STATUSES, type Platform } from '@rw/workflows';
import { DEV_USERS, devAuthenticator, oidcAuthenticator, type Authenticator } from './auth.ts';
import { computeMetrics } from './metrics.ts';
import { runPromptEval } from './prompt-eval.ts';

declare module 'fastify' {
  interface FastifyRequest { actor: Actor; correlationId: string }
}

const tracer = trace.getTracer('rw-api');

class HttpError extends Error { constructor(readonly status: number, message: string, readonly issues?: string[]) { super(message); } }
const parse = <T>(schema: z.ZodType<T>, v: unknown): T => {
  const r = schema.safeParse(v);
  if (!r.success) throw new HttpError(400, 'Invalid request', r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  return r.data;
};
const need = (req: FastifyRequest, ...roles: Role[]) => {
  if (!roles.some((r) => req.actor.roles.includes(r))) throw new HttpError(403, `Requires role: ${roles.join(' or ')}`);
};
const unwrap = <T>(r: { ok: true; value: T } | { ok: false; code: string; message: string; issues?: string[] }): T => {
  if (r.ok) return r.value;
  const status = r.code === 'NOT_FOUND' ? 404 : r.code === 'FORBIDDEN' || r.code === 'SEGREGATION_OF_DUTIES' ? 403 : r.code === 'INVALID_STATE' || r.code === 'DUPLICATE' ? 409 : 422;
  throw new HttpError(status, r.message, r.issues);
};

// Demo only: which customer reference each customer-portal account can see. In production, the bank's identity service supplies this.
const CUSTOMER_REF_FOR: Record<string, string> = { 'cust.gld1': 'cust_GLD00001', 'cust.gld2': 'cust_GLD00002' };

const WEB_DIST = resolve(import.meta.dirname, '../../../apps/web/dist');
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export async function buildApp(p: Platform): Promise<FastifyInstance> {
  const c = p.config;
  const cal = calendarFrom(c);
  const now = () => p.service.d.now();
  const dev = c.AUTH_MODE === 'dev' ? devAuthenticator(c.DEV_AUTH_SECRET || c.APPROVAL_TOKEN_SECRET + ':dev') : null;
  const auth: Authenticator = dev ?? oidcAuthenticator(c);
  const hasWebDist = existsSync(resolve(WEB_DIST, 'index.html'));
  const app = Fastify({ logger: false, bodyLimit: 1_000_000 });

  app.addHook('onRequest', async (req, reply) => {
    req.correlationId = (req.headers['x-correlation-id'] as string) || randomUUID();
    reply.header('x-correlation-id', req.correlationId);
    reply.header('x-content-type-options', 'nosniff');
    if (hasWebDist && !req.url.startsWith('/v1/') && req.url !== '/v1' && (req.method === 'GET' || req.method === 'HEAD')) {
      return;
    }
    reply.header('cache-control', 'no-store');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    reply.header('access-control-allow-origin', c.WEB_ORIGIN);
    reply.header('access-control-allow-headers', 'authorization, content-type, x-correlation-id');
    reply.header('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return reply.code(204).send();
    const open = req.url === '/v1/health' || (dev && req.url.startsWith('/v1/dev/'));
    if (open) return;
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return reply.code(401).send({ error: 'Sign in required' });
    try {
      req.actor = await auth.verify(h.slice(7));
    } catch (e) {
      return reply.code(401).send({ error: (e as Error).message });
    }
    const n = await p.kv.incrBy(`rate:${req.actor.userId}:${Math.floor(Date.now() / 60_000)}`, 1, 120);
    if (n > c.RATE_LIMIT_PER_USER_PER_MIN) return reply.code(429).send({ error: 'Rate limit exceeded' });
  });

  app.addHook('preHandler', async (req) => {
    // Staff-entered data with a card number is rejected. Inbound customer email is the exception: it
    // arrives as-is from the mailbox, so its handler redacts before anything is stored or sent to a model.
    if (req.routeOptions.url === '/v1/emails') return;
    if (req.body && containsPan(req.body)) { p.panAlerts.push('api-request'); throw new HttpError(422, 'Remove the card number. Card numbers must not be entered.'); }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, issues: err.issues });
    p.log.error('request failed', { path: req.routeOptions.url, correlationId: req.correlationId, error: (err as Error).message.slice(0, 200) });
    const status = (err as { statusCode?: number }).statusCode;
    return reply.code(status && status < 500 ? status : 500).send({ error: status && status < 500 ? (err as Error).message : 'Internal error', correlationId: req.correlationId });
  });

  const route = (method: 'GET' | 'POST', url: string, h: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    app.route({ method, url, handler: (req, reply) => tracer.startActiveSpan(`${method} ${url}`, async (span) => {
      span.setAttribute('rw.correlation_id', req.correlationId);
      try { return await h(req, reply); } finally { span.end(); }
    }) });

  // ------------------------------------------------------------------ public and development
  route('GET', '/v1/health', async () => ({ ok: true, engine: p.engine.kind, dataClass: c.DATA_CLASS, authMode: c.AUTH_MODE }));
  if (dev) {
    route('GET', '/v1/dev/users', async () => DEV_USERS.map((u) => ({ userId: u.userId, displayName: u.displayName, roles: u.roles })));
    route('POST', '/v1/dev/login', async (req) => {
      const b = parse(z.object({ userId: z.string().trim().min(1), password: z.string().optional() }), req.body);
      if (b.password !== undefined && b.password !== 'ridgeway-dev') throw new HttpError(401, 'Invalid development password');
      return { token: await dev.issue(b.userId) };
    });
    // Prototype helper: advance intermediate H2 (Sana) / H4 (Arjun) gates so Stage 2 analysts can work Step 1 -> 2 -> 3 back-to-back.
    route('POST', '/v1/dev/cases/:id/advance-analyst', async (req) => {
      const id = (req.params as { id: string }).id;
      const sanaActor = { kind: 'human' as const, userId: 'apr.sana', roles: ['approver' as const], queues: ['disputes-a', 'disputes-b'] };
      const arjunActor = { kind: 'human' as const, userId: 'lead.arjun', roles: ['lead' as const], queues: ['disputes-a', 'disputes-b'] };
      let d = await p.store.getCase(id);
      if (!d) throw new HttpError(404, 'Case not found');
      if (d.status === 'awaiting_h2') {
        unwrap(await p.engine.command(id, {
          type: 'DecideTempCredit',
          decision: 'grant',
          amountMinor: d.intake.amountMinor,
          reason: 'Prototype auto-advance: within RBI shadow credit window',
        }, sanaActor));
        d = await p.store.getCase(id);
      } else if (d.status === 'queued_for_filing') {
        const batch = unwrap(await p.engine.proposeBatch(d.network, arjunActor));
        if (batch.items.some((i) => i.caseId === d!.id)) {
          unwrap(await p.engine.decideBatch(batch.id, { type: 'DecideItem', caseId: d.id, decision: 'approved' }, sanaActor));
          unwrap(await p.engine.submitBatch(batch.id, sanaActor));
          unwrap(await p.engine.ingestResponse(`case_ref,outcome,rebuttal_note\n${d.id},won,Prototype auto-advance`, sanaActor));
        }
        d = await p.store.getCase(id);
      } else if (d.status === 'awaiting_final_letter') {
        const devActor = { kind: 'human' as const, userId: 'apr.dev', roles: ['approver' as const], queues: ['disputes-a', 'disputes-b'] };
        const letter = d.letters.find((l) => l.status === 'awaiting_h5' && !l.approvals.includes('apr.dev'));
        if (letter) {
          unwrap(await p.engine.command(id, { type: 'ApproveLetter', letterId: letter.letterId }, devActor));
          d = await p.store.getCase(id);
        }
      }
      return d;
    });
  }
  route('GET', '/v1/me', async (req) => ({ ...req.actor, environment: { dataClass: c.DATA_CLASS, appEnv: c.APP_ENV, engine: p.engine.kind, synthetic: c.DATA_CLASS === 'synthetic', promptRefinement: c.FEATURE_PROMPT_REFINEMENT } }));

  // ------------------------------------------------------------------ disputes
  const view = (d: Awaited<ReturnType<typeof p.store.getCase>>) => d && ({ ...d, risk: deadlineRisk(d.deadlines, now(), c.AT_RISK_WINDOW_HOURS) });

  route('POST', '/v1/disputes', async (req, reply) => {
    need(req, 'contact_agent', 'analyst');
    const created = unwrap(await p.engine.intake(req.body, req.actor));
    return reply.code(201).send(view(created));
  });

  route('GET', '/v1/disputes', async (req) => {
    const q = parse(z.object({ view: z.enum(['queue', 'at_risk', 'approvals', 'all']).default('queue'), status: z.string().optional() }), req.query);
    const statuses: Record<string, string[]> = {
      queue: ['awaiting_h1', 'awaiting_h3', 'awaiting_customer_info', 'categorising', 'gathering_evidence'],
      approvals: ['awaiting_h2', 'awaiting_h6_maker', 'awaiting_h6_checker', 'awaiting_final_letter'],
      at_risk: ['categorising', 'awaiting_h1', 'awaiting_h2', 'gathering_evidence', 'awaiting_h3', 'queued_for_filing'],
      all: [],
    };
    const list = await p.store.listCases(req.actor, { statuses: q.status ? [q.status] : statuses[q.view]!, limit: 500 });
    if (q.view === 'at_risk') {
      const allOpen = await p.store.listCases('system', { statuses: statuses.at_risk!, limit: 500 });
      const recMap = new Map(atRiskWithRecommendations(allOpen, ['disputes-a', 'disputes-b'], now(), c.AT_RISK_WINDOW_HOURS).map((r) => [r.id, r.queueRecommendation]));
      return list
        .map((d) => ({ ...view(d)!, queueRecommendation: recMap.get(d.id) ?? null }))
        .filter((r) => r.risk.level !== 'on_track')
        .sort((a, b) => a.risk.hoursRemaining - b.risk.hoursRemaining);
    }
    return list.map((d) => view(d)!);
  });

  // ------------------------------------------------------------------ customer portal (deterministic, no model)
  // A customer sees only their own transactions and disputes. Each demo account is linked to one customer reference.
  const customerRefFor = (req: FastifyRequest): string => {
    need(req, 'customer');
    const ref = CUSTOMER_REF_FOR[req.actor.userId];
    if (!ref) throw new HttpError(403, 'No customer account is linked to this user');
    return ref;
  };
  route('GET', '/v1/customer/reasons', async (req) => {
    customerRefFor(req);
    return CUSTOMER_REASONS.map((r) => ({ key: r.key, label: r.label, evidence: r.evidence }));
  });
  route('GET', '/v1/customer/transactions', async (req) => {
    const ref = customerRefFor(req);
    // Flag payments that already have an open dispute, so the portal does not offer them again.
    const open = await p.store.listCases('system', { statuses: OPEN_STATUSES, limit: 5000 });
    const openBy = new Map(open.map((o) => [o.intake.transactionId, o.id]));
    return (await p.store.txnsForCustomer(ref)).map((t) => ({
      transactionId: t.transactionId, transactionDate: t.transactionDate, amountMinor: t.amountMinor, currency: t.currency,
      tradingName: t.tradingName, location: t.location, descriptorOnStatement: t.descriptorOnStatement,
      openCaseId: openBy.get(t.transactionId) ?? null,
    }));
  });
  route('POST', '/v1/customer/disputes', async (req, reply) => {
    const ref = customerRefFor(req);
    const body = parse(z.object({
      transactionId: z.string(),
      reason: z.enum(CUSTOMER_REASONS.map((r) => r.key) as [string, ...string[]]),
      statement: z.string().trim().min(10).max(1000),
      evidenceConfirmed: z.array(z.string()),
    }), req.body);
    const txn = (await p.store.txnsForCustomer(ref)).find((t) => t.transactionId === body.transactionId);
    if (!txn) throw new HttpError(404, 'That transaction is not on your account');
    const reason = customerReason(body.reason)!;
    const missing = reason.evidence.filter((e) => !body.evidenceConfirmed.includes(e));
    if (missing.length) throw new HttpError(422, `Please confirm each item for this claim: ${missing.join('; ')}`);
    const evidence = body.evidenceConfirmed.length ? body.evidenceConfirmed.join('; ') : 'none listed';
    const c = unwrap(await p.engine.intake({
      channel: 'app', customerRef: txn.customerRef, cardToken: txn.cardToken, transactionId: txn.transactionId,
      transactionDate: txn.transactionDate, amountMinor: txn.amountMinor, currency: txn.currency,
      customerStatement: `${reason.label}. ${body.statement}. Evidence the customer has: ${evidence}.`,
      contactPreference: 'app', receivedAt: now(),
    }, req.actor));
    return reply.code(201).send({ reference: c.id, status: customerStatus(c.status).label, next: customerStatus(c.status).next });
  });
  route('GET', '/v1/customer/disputes', async (req) => {
    const ref = customerRefFor(req);
    const mine = (await p.store.listCases('system', { limit: 5000 })).filter((c) => c.intake.customerRef === ref);
    return mine
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((c) => ({
        reference: c.id, raisedOn: c.createdAt, transactionId: c.intake.transactionId, amountMinor: c.intake.amountMinor,
        ...customerStatus(c.status), missingItems: c.customerInfoRequest?.missingFields ?? [],
      }));
  });

  // Handoff packet for Fraud Risk, which has no system link. Tokenised and free of card numbers. JSON by default, CSV on request.
  route('GET', '/v1/disputes/:id/fraud-packet', async (req, reply) => {
    need(req, 'analyst', 'lead');
    const c = await p.store.getCase((req.params as { id: string }).id, req.actor);
    if (!c) throw new HttpError(404, 'Case not found or not in your queues');
    if (c.status !== 'handed_off_fraud') throw new HttpError(409, 'Only cases handed to Fraud Risk have a handoff packet');
    const packet = summarizeFraudHandoff(c, now());
    if ((req.query as { format?: string }).format === 'csv') {
      const cell = (v: unknown) => `"${(typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')).replace(/"/g, '""')}"`;
      const csv = `${Object.keys(packet).join(',')}\n${Object.values(packet).map(cell).join(',')}\n`;
      return reply.type('text/csv').header('content-disposition', `attachment; filename="${c.id}-fraud-packet.csv"`).send(csv);
    }
    return reply.type('application/json').header('content-disposition', `attachment; filename="${c.id}-fraud-packet.json"`).send(packet);
  });

  // Zero-PAN transaction + merchant address lookup for staff Intake / Email Triage.
  route('GET', '/v1/transactions/:id', async (req) => {
    need(req, 'contact_agent', 'analyst', 'approver', 'lead');
    const txnId = (req.params as { id: string }).id;
    const res = await p.hub.call<{ found: boolean; descriptor?: { tradingName: string; descriptorOnStatement: string; location: string; amountMinor: number; currency: string; mcc: string } }>('merchant.describe', { transactionId: txnId }, { kind: 'api', userId: req.actor.userId });
    return res;
  });

  // Demo-only sample transactions for the "Fill synthetic data" buttons. Refused outside synthetic, non-production runs.
  route('GET', '/v1/demo/samples', async (req) => {
    need(req, 'contact_agent', 'analyst', 'lead', 'customer');
    if (c.NODE_ENV === 'production' || c.DATA_CLASS !== 'synthetic') throw new HttpError(404, 'Demo samples are not available here');
    // Sample transactions across the warehouse, each flagged with any open dispute so the demo picks a free one.
    const open = await p.store.listCases('system', { statuses: OPEN_STATUSES, limit: 5000 });
    const openBy = new Map(open.map((c) => [c.intake.transactionId, c.id]));
    // Tokens only. Samples never carry a card number.
    return (await p.store.txnsSample(80)).map((d) => ({
      transactionId: d.transactionId, cardToken: d.cardToken, customerRef: d.customerRef,
      transactionDate: d.transactionDate, amountMinor: d.amountMinor, currency: d.currency,
      tradingName: d.tradingName, location: d.location, descriptorOnStatement: d.descriptorOnStatement,
      openCaseId: openBy.get(d.transactionId) ?? null,
    }));
  });

  // Lets intake show an existing open dispute for a transaction before anyone presses Raise dispute.
  route('GET', '/v1/disputes/open-for-transaction/:transactionId', async (req) => {
    need(req, 'contact_agent', 'analyst');
    const { transactionId } = req.params as { transactionId: string };
    const open = await p.store.listCases('system', { statuses: OPEN_STATUSES, limit: 5000 });
    const existing = open.find((c) => c.intake.transactionId === transactionId);
    return { id: existing?.id ?? null, status: existing?.status ?? null };
  });
  route('GET', '/v1/disputes/:id', async (req) => {
    const { id } = req.params as { id: string };
    const d = await p.store.getCase(id, req.actor);
    if (!d) throw new HttpError(404, 'Case not found or not in your queues');
    const actorCases = await p.store.listCases(req.actor, { statuses: ['awaiting_h1', 'awaiting_h2', 'gathering_evidence', 'awaiting_h3', 'queued_for_filing', 'filed', 'awaiting_h6_maker', 'awaiting_h6_checker', 'awaiting_final_letter'], limit: 200 });
    const isolation = evaluateStageIsolation(d, req.actor, actorCases);
    const stageAgent = buildIsolatedStageAgent(d, isolation, now());
    const audit = await p.store.listAudit({ caseId: id });
    const timeline = (isolation.isolated ? audit.filter((e) => ['case.created', 'gate.confirmed', 'case.withdrawn', 'fraud.handoff'].includes(e.type)) : audit)
      .map((e) => ({ at: e.at, type: e.type, gate: e.gate, actor: e.actorId, modelId: e.modelId, modelRole: e.modelRole, ruleVersion: e.ruleVersion }));

    if (isolation.isolated) {
      const redacted = {
        ...view(d)!,
        categorySuggestion: null,
        evidenceSuggestion: null,
        evidence: null,
        tempCredit: null,
        posting: null,
        letters: [],
      };
      return {
        case: redacted, timeline, reasonCodes: [], isolation, stageAgent: null,
        assistants: { h2Brief: null, preArbStrategy: null, fraudHandoff: null, evidenceMatchDetails: {}, similarWinRates: [], missingRequiredCount: 0 },
      };
    }

    const tables = await p.store.ruleTables();
    const t = tables.find((x) => x.version === d.ruleVersion);
    const codes = t?.networks[d.network]?.reasonCodes.map((r) => ({ code: r.code, label: r.label, categories: r.categories, evidence: r.evidence })) ?? [];

    const rebuttalNote = [...audit].reverse().find((e) => e.type === 'network.rebuttal')?.payload.note as string | undefined;
    const h2Brief = d.status === 'awaiting_h2' ? buildH2Brief(d, await p.store.listCases('system', { limit: 500 }), now()) : null;
    const preArbStrategy = buildPreArbStrategy(d, rebuttalNote ?? null);
    const fraudHandoff = d.status === 'handed_off_fraud' ? summarizeFraudHandoff(d, now()) : null;
    const checked = d.attachments.length && d.evidenceSuggestion
      ? await p.hub.call<{ details?: Record<string, unknown> }>('evidence.check_attachment', {
        items: d.evidenceSuggestion.proposal.items, attachments: d.attachments, caseId: d.id,
        expectedAmountMinor: d.intake.amountMinor, merchantName: d.merchant?.tradingName ?? '',
      }, { kind: 'api', userId: req.actor.userId }).catch(() => ({ details: {} }))
      : { details: {} };
    const similar = await p.hub.call<{ winRates: { code: string; winRate: number; total: number }[] }>(
      'outcomes.similar', { network: d.network, ...(d.category ? { category: d.category.value } : {}) }, { kind: 'api', userId: req.actor.userId },
    ).catch(() => ({ winRates: [] }));
    const items = d.evidenceSuggestion?.proposal.items ?? d.evidence?.items ?? [];
    const hasMissingLetter = d.letters.some((l) => l.purpose === 'missing_information' && ['awaiting_h5', 'approved', 'sent'].includes(l.status));
    const missingRequiredCount = d.status === 'awaiting_h3' && !hasMissingLetter ? items.filter((i) => i.required && !i.satisfiedBy).length : 0;

    return {
      case: view(d), timeline, reasonCodes: codes, isolation, stageAgent, evidenceHints: EVIDENCE_HINTS,
      assistants: {
        h2Brief, preArbStrategy, fraudHandoff,
        evidenceMatchDetails: checked.details ?? {},
        similarWinRates: similar.winRates,
        missingRequiredCount,
      },
    };
  });

  route('POST', '/v1/disputes/:id/commands', async (req) => {
    const { id } = req.params as { id: string };
    const cmd = parse(HumanCommand, req.body);
    return view(unwrap(await p.engine.command(id, cmd, req.actor)));
  });

  route('POST', '/v1/disputes/:id/attachments', async (req, reply) => {
    need(req, 'contact_agent', 'analyst');
    const { id } = req.params as { id: string };
    const existing = await p.store.getCase(id, req.actor);
    if (!existing) throw new HttpError(404, 'Case not found or not in your queues');
    const body = parse(z.object({ name: z.string().trim().min(1).max(200), kind: z.string().trim().min(1).max(100), text: z.string().min(1).max(200_000) }), req.body);
    const attId = `att_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const scan = await scanAttachment({ name: body.name, content: body.text, clamdHost: c.CLAMAV_HOST, clamdPort: c.CLAMAV_PORT }).catch((e) => ({ clean: false, threat: `Scanner-Unavailable(${(e as Error).message.slice(0, 60)})`, engine: 'clamd' as const, scannedBytes: body.text.length }));
    if (!scan.clean) {
      await p.store.insertAttachment({ id: attId, caseId: id, emailId: null, name: body.name, kind: body.kind, objectKey: null, status: 'rejected_malware', at: now() });
      await p.store.appendAudit([{ caseId: id, actorId: req.actor.userId, actorKind: 'human', type: 'attachment.rejected_malware', payload: { attachmentId: attId, name: body.name, engine: scan.engine, threat: scan.threat }, at: now() }]);
      await p.store.notify('lead', `Malware blocked in attachment ${body.name}: ${scan.threat}`, id, now());
      throw new HttpError(422, `Attachment rejected by malware scanner (${scan.threat})`);
    }
    const objectKey = `attachments/${id}/${attId}`;
    await p.objects.put(objectKey, body.text);
    await p.store.insertAttachment({ id: attId, caseId: id, emailId: null, name: body.name, kind: body.kind, objectKey, status: 'stored', at: now() });
    const updated = unwrap(await p.engine.command(id, { type: 'AttachEvidence', attachment: { id: attId, name: body.name, kind: body.kind } }, req.actor));
    return reply.code(201).send(view(updated));
  });

  // FR-02: server-driven merchant descriptor content for the mobile app and the dispute screen.
  route('GET', '/v1/merchant-descriptor/:transactionId', async (req) => {
    if (!c.FEATURE_MERCHANT_DESCRIPTOR_IN_APP || (await p.store.killSwitches()).merchant_descriptor === false) throw new HttpError(404, 'Merchant descriptor is switched off');
    const r = await p.hub.call<{ found: boolean; descriptor?: Record<string, unknown>; explanation?: { headline: string; plainSummary: string; clues: string[] } }>('merchant.describe', { transactionId: (req.params as { transactionId: string }).transactionId }, { kind: 'api', userId: req.actor.userId });
    if (!r.found) throw new HttpError(404, 'Transaction not found');
    const d = r.descriptor as { tradingName: string; location: string; transactionDate: string; amountMinor: number; currency: string; descriptorOnStatement: string };
    return { schema: 'merchant-descriptor/v1', explanation: r.explanation ?? null, blocks: [
      { type: 'title', text: d.tradingName },
      { type: 'row', label: 'Shown on statement as', value: d.descriptorOnStatement },
      { type: 'row', label: 'Location', value: d.location },
      { type: 'row', label: 'Date', value: d.transactionDate },
      { type: 'amount', minor: d.amountMinor, currency: d.currency },
      { type: 'prompt', text: 'Do you recognise this payment now?', actions: ['recognised', 'still_dispute'] },
    ] };
  });

  // ------------------------------------------------------------------ filing batches (H4)
  route('GET', '/v1/batches', async (req) => {
    need(req, 'approver', 'lead', 'admin', 'auditor');
    return (await p.store.listBatches(20)).map((b) => ({ ...b, diff: batchDiff(b) }));
  });
  route('GET', '/v1/batches/readiness', async (req) => {
    need(req, 'approver', 'lead', 'admin', 'auditor');
    const q = parse(z.object({ network: Network.default('NETWORK_A') }), req.query);
    return p.hub.call('filing.readiness', { network: q.network }, { kind: 'api', userId: req.actor.userId });
  });
  route('POST', '/v1/batches/propose', async (req) => {
    need(req, 'approver', 'lead');
    const b = unwrap(await p.engine.proposeBatch(parse(z.object({ network: Network }), req.body).network, req.actor));
    return { ...b, diff: batchDiff(b) };
  });
  route('POST', '/v1/batches/:id/decisions', async (req) => {
    const body = parse(z.union([z.object({ type: z.literal('DecideItem'), caseId: z.string(), decision: z.enum(['approved', 'rejected']) }), z.object({ type: z.literal('ApproveAllPassed') })]), req.body);
    const b = unwrap(await p.engine.decideBatch((req.params as { id: string }).id, body, req.actor));
    return { ...b, diff: batchDiff(b) };
  });
  route('POST', '/v1/batches/:id/submit', async (req) => unwrap(await p.engine.submitBatch((req.params as { id: string }).id, req.actor)));
  // The staged bulk file, for manual upload through the network portal (OD2). Approvers and leads only.
  route('GET', '/v1/batches/:id/file', async (req, reply) => {
    need(req, 'approver', 'lead');
    const batch = await p.store.getBatch((req.params as { id: string }).id);
    if (!batch?.fileKey) throw new HttpError(404, 'This batch has not been submitted, so no file is staged');
    const body = await p.staging.get(batch.fileKey);
    if (!body) throw new HttpError(404, 'The staged file is missing from storage');
    return reply.type('text/csv').header('content-disposition', `attachment; filename="${batch.id}.csv"`).send(body);
  });
  route('POST', '/v1/network-responses', async (req) => unwrap(await p.engine.ingestResponse(parse(z.object({ csv: z.string().max(500_000) }), req.body).csv, req.actor)));

  // ------------------------------------------------------------------ email intake (FR-09: data only)
  route('POST', '/v1/emails', async (req) => {
    need(req, 'analyst', 'contact_agent');
    const e = parse(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{3,60}$/), from: z.string().max(200), subject: z.string().max(500), body: z.string().max(50_000), attachments: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{3,60}$/), name: z.string().max(200), kind: z.string().max(100), text: z.string().max(200_000).optional() })).max(20) }), req.body);
    const triage = await p.agents.triageEmail(e);
    let malwareDetected = false;
    const attachmentStatuses: { id: string; name: string; status: string; threat?: string | null }[] = [];
    for (const a of triage.attachments) {
      const rawAtt = e.attachments.find((x) => x.id === a.id);
      if (a.panDetected) {
        await p.store.insertAttachment({ id: a.id, caseId: null, emailId: e.id, name: a.name, kind: a.kind, objectKey: null, status: 'rejected_card_number', at: now() });
        attachmentStatuses.push({ id: a.id, name: a.name, status: 'rejected_card_number' });
        continue;
      }
      const scan = await scanAttachment({ name: a.name, content: rawAtt?.text ?? '', clamdHost: c.CLAMAV_HOST, clamdPort: c.CLAMAV_PORT }).catch((err) => ({ clean: false, threat: `Scanner-Unavailable(${(err as Error).message.slice(0, 60)})`, engine: 'clamd' as const, scannedBytes: 0 }));
      if (!scan.clean) {
        malwareDetected = true;
        await p.store.insertAttachment({ id: a.id, caseId: null, emailId: e.id, name: a.name, kind: a.kind, objectKey: null, status: 'rejected_malware', at: now() });
        attachmentStatuses.push({ id: a.id, name: a.name, status: 'rejected_malware', threat: scan.threat });
        continue;
      }
      const key = `attachments/${e.id}/${a.id}`;
      await p.objects.put(key, rawAtt?.text ?? '');
      await p.store.insertAttachment({ id: a.id, caseId: null, emailId: e.id, name: a.name, kind: a.kind, objectKey: key, status: 'stored', at: now() });
      attachmentStatuses.push({ id: a.id, name: a.name, status: 'stored' });
    }
    const record = { id: e.id, subject: triage.panDetected ? '[redacted]' : e.subject, body: triage.wrapped, extracted: triage.extracted, missingFields: triage.missingFields, injectionMarkers: triage.injectionMarkers, panDetected: triage.panDetected, malwareDetected, suggestion: triage.suggestion, prefillDraft: triage.prefillDraft, attachments: attachmentStatuses };
    await p.store.insertEmail(e.id, now(), record);
    await p.store.appendAudit([{ actorId: req.actor.userId, actorKind: 'human', type: 'email.triaged', modelId: triage.suggestion?.model?.modelId ?? null, modelRole: triage.suggestion?.model?.modelRole ?? null, payload: { emailId: e.id, missing: triage.missingFields, injectionMarkers: triage.injectionMarkers, panDetected: triage.panDetected, malwareDetected }, at: now() }]);
    if (triage.panDetected) p.panAlerts.push('email');
    if (malwareDetected) await p.store.notify('lead', `Malware blocked in email ${e.id}`, null, now());
    return record;
  });
  route('GET', '/v1/emails', async (req) => {
    need(req, 'analyst', 'contact_agent', 'lead');
    // Mark each email whose transaction already has an open dispute, so it is not offered for a second one.
    const open = await p.store.listCases('system', { statuses: OPEN_STATUSES, limit: 5000 });
    const raisedBy = new Map(open.map((c) => [c.intake.transactionId, c.id]));
    return (await p.store.listEmails()).map((e) => {
      const payload = e.payload as { prefillDraft?: { transactionId?: string } | null };
      const txn = payload.prefillDraft?.transactionId;
      return { ...payload, raisedCaseId: txn ? (raisedBy.get(txn) ?? null) : null };
    });
  });
  route('POST', '/v1/emails/:id/link', async (req) => {
    need(req, 'analyst', 'contact_agent', 'lead');
    const { id } = req.params as { id: string };
    const body = parse(z.object({ caseId: z.string().min(1) }), req.body);
    const email = await p.store.getEmail(id);
    if (!email) throw new HttpError(404, 'Email not found');
    const c = await p.store.getCase(body.caseId, req.actor);
    if (!c) throw new HttpError(404, 'Case not found or not in your queues');
    const next = { ...email.payload, linkedCaseId: body.caseId };
    await p.store.updateEmailPayload(id, next);
    await p.store.appendAudit([{ caseId: body.caseId, actorId: req.actor.userId, actorKind: 'human', type: 'email.linked', payload: { emailId: id }, at: now() }]);
    return next;
  });

  // ------------------------------------------------------------------ notifications, outbox, audit
  route('GET', '/v1/notifications', async (req) => {
    need(req, 'lead', 'admin', 'conduct');
    return p.store.listNotifications(req.actor.roles.includes('conduct') ? 'conduct' : 'lead');
  });
  route('GET', '/v1/outbox', async (req) => { need(req, 'conduct', 'auditor', 'admin'); return p.store.listOutbox(); });
  route('GET', '/v1/audit', async (req) => {
    need(req, 'auditor', 'conduct', 'lead', 'admin');
    const q = parse(z.object({
      caseId: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(1000).default(300),
      beforeSeq: z.coerce.number().int().positive().optional(),
    }), req.query);
    // Newest page first in the query, returned in ascending seq. Pass nextBeforeSeq back as beforeSeq for older events.
    const events = await p.store.listAudit({ ...(q.caseId ? { caseId: q.caseId } : {}), limit: q.limit, ...(q.beforeSeq ? { beforeSeq: q.beforeSeq } : {}) });
    return {
      chainBrokenAt: await p.store.verifyAuditChain(),
      events,
      nextBeforeSeq: events.length === q.limit ? events[0]?.seq ?? null : null,
    };
  });

  // ------------------------------------------------------------------ administration (dual control)
  route('GET', '/v1/admin/overview', async (req) => {
    need(req, 'admin', 'lead');
    const ks = await p.store.killSwitches();
    return {
      killSwitches: CAPABILITIES.map((cap) => ({ capability: cap, enabled: ks[cap] !== false })),
      openDecisions: openDecisions(c),
      model: { primary: `${c.LLM_PRIMARY_PROVIDER}:${c.LLM_PRIMARY_MODEL}`, primaryRoutine: c.LLM_PRIMARY_MODEL_ROUTINE ?? c.LLM_PRIMARY_MODEL, secondary: `${c.LLM_SECONDARY_PROVIDER}:${c.LLM_SECONDARY_MODEL}`, circuit: p.router.breaker.state, modelIdVerified: c.OD5_MODEL_ID_VERIFIED },
      mcp: p.hub.manifests(),
      connectors: p.connectors,
      changeRequests: await p.store.listChangeRequests(),
      ruleVersions: (await p.store.ruleTables()).map((t) => ({ version: t.version, effectiveFrom: t.effectiveFrom, synthetic: t.synthetic })),
    };
  });
  route('GET', '/v1/admin/metrics', async (req) => { need(req, 'admin', 'lead', 'conduct'); return computeMetrics(p, now()); });
  route('POST', '/v1/admin/rule-impact', async (req) => {
    need(req, 'admin', 'lead');
    const body = parse(z.object({ table: RuleTable }), req.body);
    return simulateRuleTableImpact(body.table, await p.store.ruleTables(), await p.store.listCases('system', { limit: 1000 }), cal);
  });

  const ChangeRequest = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('kill_switch'), capability: z.enum(CAPABILITIES), enabled: z.boolean() }),
    z.object({ kind: z.literal('rule_table'), table: RuleTable }),
    z.object({ kind: z.literal('system_prompt'), promptId: z.string(), text: z.string().min(20).max(20_000) }),
  ]);
  route('POST', '/v1/admin/change-requests', async (req) => {
    need(req, 'admin');
    const body = parse(ChangeRequest, req.body);
    const id = await p.store.createChangeRequest(body.kind, body, req.actor.userId, now());
    await p.store.appendAudit([{ actorId: req.actor.userId, actorKind: 'human', type: 'admin.change_requested', payload: { id, kind: body.kind }, at: now() }]);
    return { id, status: 'pending' };
  });
  route('POST', '/v1/admin/change-requests/:id/decide', async (req) => {
    need(req, 'admin');
    const { decision } = parse(z.object({ decision: z.enum(['approved', 'rejected']) }), req.body);
    const id = (req.params as { id: string }).id;
    const cr = await p.store.getChangeRequest(id);
    if (!cr || cr.status !== 'pending') throw new HttpError(409, 'Change request is not pending');
    if (cr.requested_by === req.actor.userId) throw new HttpError(403, 'A second administrator must approve this change (spec 8.2)');
    const body = ChangeRequest.parse(cr.payload);
    if (decision === 'approved') {
      if (body.kind === 'kill_switch') await p.store.setKillSwitch(body.capability, body.enabled, cr.requested_by, req.actor.userId, now());
      if (body.kind === 'rule_table') {
        const issues = ruleRegression(body.table, await p.store.ruleTables(), cal);
        if (issues.length) throw new HttpError(422, 'Rule regression suite failed', issues);
        await p.store.insertRuleTable(body.table, now());
      }
      if (body.kind === 'system_prompt') {
        const existing = (await p.store.prompts({ promptId: body.promptId })).filter((x) => x.kind === 'system');
        const ev = await runPromptEval(p, body.promptId, { system: body.text });
        if (!ev.passed) throw new HttpError(422, 'Evaluation failed for the proposed system prompt', ev.failures);
        for (const e of existing.filter((x) => x.status === 'active')) await p.store.updatePrompt(e.id, { status: 'superseded' });
        await p.store.insertPrompt({ promptId: body.promptId, kind: 'system', teamQueue: null, version: Math.max(0, ...existing.map((x) => x.version)) + 1, text: body.text, author: cr.requested_by, reviewer: req.actor.userId, evalResult: ev, status: 'active', effectiveFrom: now(), createdAt: now() });
      }
    }
    await p.store.decideChangeRequest(id, decision, req.actor.userId, now());
    await p.store.appendAudit([{ actorId: req.actor.userId, actorKind: 'human', type: `admin.change_${decision}`, payload: { id, kind: body.kind, requestedBy: cr.requested_by }, at: now() }]);
    return { id, status: decision };
  });

  // ------------------------------------------------------------------ prompt governance (FR-10, spec 9.4)
  route('GET', '/v1/prompts', async (req) => { need(req, 'analyst', 'lead', 'admin'); return p.store.prompts(); });
  route('POST', '/v1/prompts/instruction-proposals', async (req) => {
    need(req, 'analyst');
    if (!c.FEATURE_PROMPT_REFINEMENT || (await p.store.killSwitches()).prompt_refinement === false) throw new HttpError(404, 'Prompt refinement is not enabled (Version 2)');
    const body = parse(z.object({ promptId: z.enum(['categoriser', 'evidence', 'drafting', 'email_triage']), text: z.string().min(10).max(1000), teamQueue: z.string() }), req.body);
    if (!req.actor.queues.includes(body.teamQueue)) throw new HttpError(403, 'You can only propose changes for your own team queue');
    const existing = (await p.store.prompts({ promptId: body.promptId })).filter((x) => x.kind === 'instruction' && x.teamQueue === body.teamQueue);
    const ev = await runPromptEval(p, body.promptId, { instruction: body.text });
    const id = await p.store.insertPrompt({ promptId: body.promptId, kind: 'instruction', teamQueue: body.teamQueue, version: Math.max(0, ...existing.map((x) => x.version)) + 1, text: body.text, author: req.actor.userId, reviewer: null, evalResult: ev, status: ev.passed ? 'eval_passed' : 'eval_failed', effectiveFrom: null, createdAt: now() });
    await p.store.appendAudit([{ actorId: req.actor.userId, actorKind: 'human', type: 'prompt.proposed', promptVersion: id, payload: { passed: ev.passed }, at: now() }]);
    return { id, evaluation: ev };
  });
  route('POST', '/v1/prompts/:id/approve', async (req) => {
    need(req, 'lead');
    const id = (req.params as { id: string }).id;
    const pr = (await p.store.prompts()).find((x) => x.id === id);
    if (!pr || pr.kind !== 'instruction') throw new HttpError(404, 'Instruction prompt not found');
    if (pr.status !== 'eval_passed') throw new HttpError(409, 'Only proposals that passed evaluation can be approved');
    if (pr.author === req.actor.userId) throw new HttpError(403, 'The author cannot approve their own change');
    if (!pr.teamQueue || !req.actor.queues.includes(pr.teamQueue)) throw new HttpError(403, 'Lead must cover the team queue');
    for (const x of (await p.store.prompts({ promptId: pr.promptId })).filter((x) => x.kind === 'instruction' && x.teamQueue === pr.teamQueue && x.status === 'active'))
      await p.store.updatePrompt(x.id, { status: 'superseded' });
    await p.store.updatePrompt(id, { status: 'active', reviewer: req.actor.userId, effectiveFrom: now() });
    await p.store.appendAudit([{ actorId: req.actor.userId, actorKind: 'human', type: 'prompt.activated', promptVersion: id, payload: { teamQueue: pr.teamQueue }, at: now() }]);
    return { id, status: 'active' };
  });
  route('POST', '/v1/prompts/:id/rollback', async (req) => {
    need(req, 'lead', 'admin');
    const id = (req.params as { id: string }).id;
    const all = await p.store.prompts();
    const pr = all.find((x) => x.id === id && x.status === 'active');
    if (!pr) throw new HttpError(409, 'Prompt is not active');
    if (pr.kind === 'system' && !req.actor.roles.includes('admin')) throw new HttpError(403, 'Only AI governance can roll back a system prompt');
    const prev = all.filter((x) => x.promptId === pr.promptId && x.kind === pr.kind && x.teamQueue === pr.teamQueue && x.status === 'superseded').sort((a, b) => b.version - a.version)[0];
    await p.store.updatePrompt(id, { status: 'rolled_back' });
    if (prev) await p.store.updatePrompt(prev.id, { status: 'active' });
    await p.store.appendAudit([{ actorId: req.actor.userId, actorKind: 'human', type: 'prompt.rolled_back', promptVersion: id, payload: { restored: prev?.id ?? 'default' }, at: now() }]);
    return { rolledBack: id, active: prev?.id ?? 'default' };
  });

  // ------------------------------------------------------------------ chatbots (A2: staff copilot & policy-safe customer helper)
  route('POST', '/v1/assistant/chat', async (req) => {
    if (req.actor.roles.includes('customer')) throw new HttpError(403, 'Staff access required');
    const body = parse(z.object({ message: z.string().trim().min(1).max(1000), caseId: z.string().optional() }), req.body);
    let targetCase = null;
    let isolation = null;
    if (body.caseId) {
      targetCase = await p.store.getCase(body.caseId, req.actor);
      if (targetCase) {
        const actorCases = await p.store.listCases(req.actor, { statuses: ['awaiting_h1', 'awaiting_h2', 'gathering_evidence', 'awaiting_h3', 'queued_for_filing', 'filed', 'awaiting_h6_maker', 'awaiting_h6_checker', 'awaiting_final_letter'], limit: 200 });
        isolation = evaluateStageIsolation(targetCase, req.actor, actorCases);
      }
    }
    const res = answerStaffCopilot({ question: body.message, actor: req.actor, c: targetCase, isolation, now: now() });
    await p.store.appendAudit([{ caseId: targetCase?.id ?? null, actorId: req.actor.userId, actorKind: 'human', type: 'assistant.copilot_query', payload: { isolatedBlocked: res.isolatedBlocked, hadCase: Boolean(targetCase) }, at: now() }]);
    return res;
  });

  route('POST', '/v1/customer-helper/chat', async (req) => {
    need(req, 'customer', 'contact_agent', 'analyst', 'lead', 'conduct');
    const body = parse(z.object({ message: z.string().trim().min(1).max(1000), transactionId: z.string().optional() }), req.body);
    let descriptor: MerchantDescriptor | null = null;
    if (body.transactionId?.trim()) {
      const r = await p.hub.call<{ found: boolean; descriptor?: MerchantDescriptor }>('merchant.describe', { transactionId: body.transactionId.trim() }, { kind: 'api', userId: req.actor.userId });
      if (r.found && r.descriptor) descriptor = r.descriptor;
    }
    const res = answerCustomerHelper({ question: body.message, descriptor });
    await p.store.appendAudit([{ actorId: req.actor.userId, actorKind: 'human', type: 'assistant.customer_helper', payload: { policyBlockedMoneyQuery: res.policyBlockedMoneyQuery, hasDescriptor: Boolean(descriptor) }, at: now() }]);
    return res;
  });

  if (hasWebDist) {
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/v1/') || req.url === '/v1' || (req.method !== 'GET' && req.method !== 'HEAD')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      const cleanPath = req.url.split('?')[0]!.replace(/^\/+/, '');
      const candidate = resolve(WEB_DIST, cleanPath);
      const isSafe = candidate === WEB_DIST || candidate.startsWith(WEB_DIST + sep);
      const file = isSafe && existsSync(candidate) && statSync(candidate).isFile() ? candidate : resolve(WEB_DIST, 'index.html');
      const mime = MIME_TYPES[extname(file)] ?? 'application/octet-stream';
      return reply.type(mime).send(readFileSync(file));
    });
  }

  return app;
}

/** Regression suite for a rule change (spec 9.2): must pass before the rule takes effect. */
export function ruleRegression(t: RuleTable, existing: RuleTable[], cal: ReturnType<typeof calendarFrom>): string[] {
  return validateRuleTableCandidate(t, existing, cal);
}
