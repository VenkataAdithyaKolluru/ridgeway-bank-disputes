import { randomUUID } from 'node:crypto';
import {
  type Actor, type DisputeCase, type Effect, type FilingBatch, type MerchantDescriptor, type RuleTable, type Template,
  RuleTable as RuleTableSchema, Template as TemplateSchema, chainHash, containsPan, redactPans,
} from '@rw/core';
import type { Sql } from './sql.ts';

export interface AuditInput {
  caseId?: string | null;
  batchId?: string | null;
  actorId: string;
  actorKind: 'human' | 'system' | 'agent';
  type: string;
  gate?: string | null;
  ruleVersion?: string | null;
  dataVersion?: string | null;
  modelId?: string | null;
  modelRole?: string | null;
  promptVersion?: string | null;
  payload: Record<string, unknown>;
  at: string;
}
export interface AuditRow extends AuditInput { seq: number; id: string; prevHash: string; hash: string }

export interface PromptVersion {
  id: string; promptId: string; kind: 'system' | 'instruction'; teamQueue: string | null; version: number; text: string;
  author: string; reviewer: string | null; evalResult: unknown; status: string; effectiveFrom: string | null; createdAt: string;
}

export interface WorkflowEffectRow { id: string; caseId: string; caseVersion: number; ordinal: number; effect: Effect; attempts: number }

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));

/** Scope a transaction to an actor for row-level security (spec 8.2). */
async function scope(q: Sql, actor: Actor | 'system') {
  const all = actor === 'system' || actor.roles.some((r) => ['contact_agent', 'lead', 'approver', 'admin', 'conduct', 'auditor'].includes(r));
  await q.query(`SELECT set_config('app.all_queues', $1, true), set_config('app.queues', $2, true)`, [all ? 'on' : 'off', actor === 'system' ? '' : actor.queues.join(',')]);
  await q.exec('SET LOCAL ROLE rw_app');
}

export class Store {
  constructor(readonly sql: Sql, private onPan: (where: string) => void = () => {}) {}

  // ---------- cases (written only by the workflow engine) ----------
  async insertCase(c: DisputeCase): Promise<void> {
    await this.sql.tx(async (q) => {
      await scope(q, 'system');
      await q.query(
        `INSERT INTO cases (id, version, status, queue, network, latest_safe_filing, network_deadline, pending_gate, state, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [c.id, c.version, c.status, c.queue, c.network, c.deadlines.latestSafeFiling, c.deadlines.networkDeadline, c.pendingGate, JSON.stringify(c), c.createdAt, c.updatedAt],
      );
    });
  }

  /** Persist a new case and its first audit event as one unit. */
  async insertCaseAndAudit(c: DisputeCase, events: AuditInput[], effects: Effect[] = []): Promise<void> {
    await this.sql.tx(async (q) => {
      await scope(q, 'system');
      await q.query(
        `INSERT INTO cases (id, version, status, queue, network, latest_safe_filing, network_deadline, pending_gate, state, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [c.id, c.version, c.status, c.queue, c.network, c.deadlines.latestSafeFiling, c.deadlines.networkDeadline, c.pendingGate, JSON.stringify(c), c.createdAt, c.updatedAt],
      );
      await this.appendAuditRows(q, events);
      await this.enqueueWorkflowEffects(q, c.id, c.version, effects, c.updatedAt);
    });
  }

  /** Optimistic concurrency: fails if another writer changed the case. */
  async saveCase(c: DisputeCase, expectedVersion: number): Promise<void> {
    await this.sql.tx(async (q) => {
      await scope(q, 'system');
      const r = await q.query(
        `UPDATE cases SET version=$2, status=$3, queue=$4, latest_safe_filing=$5, network_deadline=$6, pending_gate=$7, state=$8, updated_at=$9
         WHERE id=$1 AND version=$10 RETURNING id`,
        [c.id, c.version, c.status, c.queue, c.deadlines.latestSafeFiling, c.deadlines.networkDeadline, c.pendingGate, JSON.stringify(c), c.updatedAt, expectedVersion],
      );
      if (r.rows.length !== 1) throw new Error(`Concurrent update on ${c.id}`);
    });
  }

  /** Persist a case transition and its audit trail atomically. */
  async saveCaseAndAudit(c: DisputeCase, expectedVersion: number, events: AuditInput[], effects: Effect[] = []): Promise<void> {
    await this.sql.tx(async (q) => {
      await scope(q, 'system');
      const r = await q.query(
        `UPDATE cases SET version=$2, status=$3, queue=$4, latest_safe_filing=$5, network_deadline=$6, pending_gate=$7, state=$8, updated_at=$9
         WHERE id=$1 AND version=$10 RETURNING id`,
        [c.id, c.version, c.status, c.queue, c.deadlines.latestSafeFiling, c.deadlines.networkDeadline, c.pendingGate, JSON.stringify(c), c.updatedAt, expectedVersion],
      );
      if (r.rows.length !== 1) throw new Error(`Concurrent update on ${c.id}`);
      await this.appendAuditRows(q, events);
      await this.enqueueWorkflowEffects(q, c.id, c.version, effects, c.updatedAt);
    });
  }

  private async enqueueWorkflowEffects(q: Sql, caseId: string, version: number, effects: Effect[], at: string): Promise<void> {
    for (const [ordinal, effect] of effects.entries()) {
      const id = `${caseId}:v${version}:${ordinal}`;
      await q.query(
        `INSERT INTO workflow_effects (id,case_id,case_version,ordinal,effect,status,attempts,next_attempt_at,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'pending',0,$6,$6,$6) ON CONFLICT (id) DO NOTHING`,
        [id, caseId, version, ordinal, JSON.stringify(effect), at],
      );
    }
  }

  /** Claim one ready effect, preserving per-case order and reclaiming abandoned claims. */
  async claimWorkflowEffect(now: string, caseId?: string): Promise<WorkflowEffectRow | null> {
    const abandonedBefore = new Date(Date.parse(now) - 5 * 60_000).toISOString();
    return this.sql.tx(async (q) => {
      await scope(q, 'system');
      const ready = await q.query<{ id: string }>(
        `SELECT e.id FROM workflow_effects e
         WHERE ((e.status='pending' AND e.next_attempt_at <= $1) OR (e.status='processing' AND e.updated_at <= $2))
           AND ($3::text IS NULL OR e.case_id=$3)
           AND NOT EXISTS (SELECT 1 FROM workflow_effects active WHERE active.case_id=e.case_id AND active.id<>e.id AND active.status='processing')
         ORDER BY e.created_at,e.case_version,e.ordinal LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [now, abandonedBefore, caseId ?? null],
      );
      const id = ready.rows[0]?.id;
      if (!id) return null;
      const claimed = await q.query<{ id: string; case_id: string; case_version: number; ordinal: number; effect: Effect; attempts: number }>(
        `UPDATE workflow_effects SET status='processing',attempts=attempts+1,updated_at=$2 WHERE id=$1 RETURNING id,case_id,case_version,ordinal,effect,attempts`,
        [id, now],
      );
      const row = claimed.rows[0];
      return row ? { id: row.id, caseId: row.case_id, caseVersion: row.case_version, ordinal: row.ordinal, effect: row.effect, attempts: row.attempts } : null;
    });
  }

  async completeWorkflowEffect(id: string, at: string): Promise<void> {
    await this.sql.query("UPDATE workflow_effects SET status='delivered',last_error=NULL,updated_at=$2 WHERE id=$1", [id, at]);
  }

  async retryWorkflowEffect(id: string, error: string, nextAttemptAt: string, at: string): Promise<void> {
    await this.sql.query("UPDATE workflow_effects SET status='pending',last_error=$2,next_attempt_at=$3,updated_at=$4 WHERE id=$1", [id, error.slice(0, 500), nextAttemptAt, at]);
  }

  async hasLetterOutbox(letterId: string): Promise<boolean> {
    return (await this.sql.query('SELECT letter_id FROM letter_outbox WHERE letter_id=$1', [letterId])).rows.length > 0;
  }

  async getCase(id: string, actor: Actor | 'system' = 'system'): Promise<DisputeCase | null> {
    return this.sql.tx(async (q) => {
      await scope(q, actor);
      const r = await q.query<{ state: DisputeCase }>('SELECT state FROM cases WHERE id=$1', [id]);
      return r.rows[0]?.state ?? null;
    });
  }

  async listCases(actor: Actor | 'system', f: { statuses?: string[]; queue?: string; limit?: number } = {}): Promise<DisputeCase[]> {
    return this.sql.tx(async (q) => {
      await scope(q, actor);
      const where: string[] = [];
      const p: unknown[] = [];
      if (f.statuses?.length) { p.push(f.statuses); where.push(`status = ANY($${p.length})`); }
      if (f.queue) { p.push(f.queue); where.push(`queue = $${p.length}`); }
      p.push(f.limit ?? 500);
      const r = await q.query<{ state: DisputeCase }>(
        `SELECT state FROM cases ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY latest_safe_filing ASC LIMIT $${p.length}`, p);
      return r.rows.map((x) => x.state);
    });
  }

  // ---------- filing batches ----------
  async getBatch(id: string): Promise<FilingBatch | null> {
    const r = await this.sql.query<{ state: FilingBatch }>('SELECT state FROM filing_batches WHERE id=$1', [id]);
    return r.rows[0]?.state ?? null;
  }
  async saveBatch(b: FilingBatch, now: string): Promise<void> {
    await this.sql.query(
      `INSERT INTO filing_batches (id, network, business_date, status, state, updated_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, state=EXCLUDED.state, updated_at=EXCLUDED.updated_at`,
      [b.id, b.network, b.businessDate, b.status, JSON.stringify(b), now],
    );
  }
  /** Persist a batch transition and its audit trail atomically. */
  async saveBatchAndAudit(b: FilingBatch, now: string, events: AuditInput[]): Promise<void> {
    await this.sql.tx(async (q) => {
      await scope(q, 'system');
      await q.query(
        `INSERT INTO filing_batches (id, network, business_date, status, state, updated_at) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, state=EXCLUDED.state, updated_at=EXCLUDED.updated_at`,
        [b.id, b.network, b.businessDate, b.status, JSON.stringify(b), now],
      );
      await this.appendAuditRows(q, events);
    });
  }
  async listBatches(limit = 20): Promise<FilingBatch[]> {
    const r = await this.sql.query<{ state: FilingBatch }>('SELECT state FROM filing_batches ORDER BY business_date DESC, id LIMIT $1', [limit]);
    return r.rows.map((x) => x.state);
  }
  /** Idempotent: returns false if the batch file already exists (spec 13). */
  async insertFilingFile(batchId: string, fileKey: string, contentSha256: string, itemCount: number, now: string): Promise<boolean> {
    const r = await this.sql.query('INSERT INTO filing_files VALUES ($1,$2,$3,$4,$5) ON CONFLICT (batch_id) DO NOTHING RETURNING batch_id', [batchId, fileKey, contentSha256, itemCount, now]);
    return r.rows.length === 1;
  }
  async getFilingFile(batchId: string) {
    return (await this.sql.query<{ file_key: string; content_sha256: string; item_count: number }>('SELECT * FROM filing_files WHERE batch_id=$1', [batchId])).rows[0] ?? null;
  }

  // ---------- approval token single use ----------
  async useNonce(nonce: string, kind: string, subject: string, now: string): Promise<boolean> {
    const r = await this.sql.query('INSERT INTO approval_nonces VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING nonce', [nonce, now, kind, subject]);
    return r.rows.length === 1;
  }

  // ---------- letters ----------
  async insertOutbox(l: { letterId: string; caseId: string; templateId: string; templateVersion: number; content: string; contentSha256: string; approvers: string[]; at: string }): Promise<boolean> {
    if (containsPan(l.content)) { this.onPan('letter'); throw new Error('Letter blocked: card number pattern'); }
    const r = await this.sql.query('INSERT INTO letter_outbox VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING letter_id',
      [l.letterId, l.caseId, l.templateId, l.templateVersion, l.content, l.contentSha256, JSON.stringify(l.approvers), l.at]);
    return r.rows.length === 1;
  }
  async listOutbox(): Promise<{ letter_id: string; case_id: string; template_id: string; template_version: number; content: string; approvers: string[] }[]> {
    return (await this.sql.query<{ letter_id: string; case_id: string; template_id: string; template_version: number; content: string; approvers: string[] }>('SELECT * FROM letter_outbox ORDER BY created_at')).rows;
  }

  // ---------- audit (append-only, hash chained) ----------
  async appendAudit(events: AuditInput[]): Promise<void> {
    if (!events.length) return;
    await this.sql.tx((q) => this.appendAuditRows(q, events));
  }

  private async appendAuditRows(q: Sql, events: AuditInput[]): Promise<void> {
    if (!events.length) return;
    await q.query('SELECT pg_advisory_xact_lock(4242)');
    let prev = (await q.query<{ hash: string }>('SELECT hash FROM audit_events ORDER BY seq DESC LIMIT 1')).rows[0]?.hash ?? 'GENESIS';
    for (const e of events) {
      let payload = e.payload;
      if (containsPan(payload)) {
        this.onPan('audit');
        payload = JSON.parse(redactPans(JSON.stringify(payload))) as Record<string, unknown>;
      }
      const id = randomUUID();
      const hash = chainHash(prev, stripNulls({ ...e, payload, id }));
      await q.query(
        `INSERT INTO audit_events (id, at, case_id, batch_id, actor_id, actor_kind, event_type, gate, rule_version, data_version, model_id, model_role, prompt_version, payload, prev_hash, hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [id, e.at, e.caseId ?? null, e.batchId ?? null, e.actorId, e.actorKind, e.type, e.gate ?? null, e.ruleVersion ?? null, e.dataVersion ?? null, e.modelId ?? null, e.modelRole ?? null, e.promptVersion ?? null, JSON.stringify(payload), prev, hash],
      );
      prev = hash;
    }
  }

  /**
   * Returns the newest `limit` matching events in ascending seq order. `beforeSeq` pages back
   * through older events. Without it, the newest page is returned, not the oldest.
   */
  async listAudit(f: { caseId?: string; types?: string[]; since?: string; limit?: number; beforeSeq?: number } = {}): Promise<AuditRow[]> {
    const where: string[] = [];
    const p: unknown[] = [];
    if (f.caseId) { p.push(f.caseId); where.push(`case_id=$${p.length}`); }
    if (f.types?.length) { p.push(f.types); where.push(`event_type = ANY($${p.length})`); }
    if (f.since) { p.push(f.since); where.push(`at >= $${p.length}`); }
    if (f.beforeSeq !== undefined) { p.push(f.beforeSeq); where.push(`seq < $${p.length}`); }
    p.push(f.limit ?? 5000);
    const r = await this.sql.query<Record<string, unknown>>(
      `SELECT * FROM (SELECT * FROM audit_events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq DESC LIMIT $${p.length}) newest ORDER BY seq`, p);
    return r.rows.map(toAudit);
  }

  /** Recompute the chain; returns the first broken sequence number, or null if intact. */
  async verifyAuditChain(): Promise<number | null> {
    const rows = (await this.sql.query<Record<string, unknown>>('SELECT * FROM audit_events ORDER BY seq')).rows.map(toAudit);
    let prev = 'GENESIS';
    for (const r of rows) {
      const { seq: _s, prevHash, hash, ...rest } = r;
      if (prevHash !== prev || chainHash(prev, stripNulls(rest)) !== hash) return r.seq;
      prev = hash;
    }
    return null;
  }

  // ---------- notifications ----------
  async notify(audience: string, reason: string, caseId: string | null, at: string, idempotencyKey?: string) {
    await this.sql.query('INSERT INTO notifications VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING', [idempotencyKey ?? randomUUID(), at, audience, caseId, reason]);
  }
  async listNotifications(audience?: string) {
    return (await this.sql.query<{ id: string; at: string; audience: string; case_id: string | null; reason: string }>(
      `SELECT * FROM notifications ${audience ? 'WHERE audience=$1' : ''} ORDER BY at DESC LIMIT 200`, audience ? [audience] : [])).rows.map((r) => ({ ...r, at: iso(r.at) }));
  }

  // ---------- kill switches and dual control ----------
  async killSwitches(): Promise<Record<string, boolean>> {
    const r = await this.sql.query<{ capability: string; enabled: boolean }>('SELECT capability, enabled FROM kill_switches');
    return Object.fromEntries(r.rows.map((x) => [x.capability, x.enabled]));
  }
  async setKillSwitch(capability: string, enabled: boolean, by: string, approvedBy: string, at: string) {
    await this.sql.query(
      `INSERT INTO kill_switches VALUES ($1,$2,$3,$4,$5) ON CONFLICT (capability) DO UPDATE SET enabled=EXCLUDED.enabled, updated_by=EXCLUDED.updated_by, approved_by=EXCLUDED.approved_by, updated_at=EXCLUDED.updated_at`,
      [capability, enabled, by, approvedBy, at]);
  }
  async createChangeRequest(kind: string, payload: unknown, by: string, at: string): Promise<string> {
    const id = `CR-${randomUUID().slice(0, 8)}`;
    await this.sql.query('INSERT INTO change_requests (id, kind, payload, requested_by, requested_at, status) VALUES ($1,$2,$3,$4,$5,$6)', [id, kind, JSON.stringify(payload), by, at, 'pending']);
    return id;
  }
  async getChangeRequest(id: string) {
    return (await this.sql.query<{ id: string; kind: string; payload: unknown; requested_by: string; status: string }>('SELECT * FROM change_requests WHERE id=$1', [id])).rows[0] ?? null;
  }
  async decideChangeRequest(id: string, status: 'approved' | 'rejected', by: string, at: string, note?: string) {
    const r = await this.sql.query("UPDATE change_requests SET status=$2, decided_by=$3, decided_at=$4, note=$5 WHERE id=$1 AND status='pending' RETURNING id", [id, status, by, at, note ?? null]);
    if (r.rows.length !== 1) throw new Error('Change request is not pending');
  }
  async listChangeRequests() {
    return (await this.sql.query<Record<string, unknown>>('SELECT * FROM change_requests ORDER BY requested_at DESC LIMIT 100')).rows.map((r) => ({ ...r, requested_at: iso(r.requested_at), decided_at: r.decided_at ? iso(r.decided_at) : null }));
  }

  // ---------- rule tables and templates ----------
  async ruleTables(): Promise<RuleTable[]> {
    return (await this.sql.query<{ payload: unknown }>('SELECT payload FROM rule_tables ORDER BY effective_from')).rows.map((r) => RuleTableSchema.parse(r.payload));
  }
  async insertRuleTable(t: RuleTable, at: string) {
    await this.sql.query('INSERT INTO rule_tables VALUES ($1,$2,$3,$4,$5) ON CONFLICT (version) DO NOTHING', [t.version, t.effectiveFrom, JSON.stringify(t), JSON.stringify(t.approvedBy), at]);
  }
  async templates(): Promise<Template[]> {
    return (await this.sql.query<{ payload: unknown }>('SELECT payload FROM templates ORDER BY id, version')).rows.map((r) => TemplateSchema.parse(r.payload));
  }
  async insertTemplate(t: Template) {
    await this.sql.query('INSERT INTO templates VALUES ($1,$2,$3,$4) ON CONFLICT (id, version) DO UPDATE SET status=EXCLUDED.status, payload=EXCLUDED.payload', [t.id, t.version, t.status, JSON.stringify(t)]);
  }

  // ---------- prompt registry ----------
  async prompts(filter: { promptId?: string } = {}): Promise<PromptVersion[]> {
    const r = await this.sql.query<Record<string, unknown>>(`SELECT * FROM prompt_versions ${filter.promptId ? 'WHERE prompt_id=$1' : ''} ORDER BY prompt_id, team_queue NULLS FIRST, version`, filter.promptId ? [filter.promptId] : []);
    return r.rows.map((x) => ({
      id: String(x.id), promptId: String(x.prompt_id), kind: x.kind as 'system' | 'instruction', teamQueue: (x.team_queue as string) ?? null, version: Number(x.version),
      text: String(x.text), author: String(x.author), reviewer: (x.reviewer as string) ?? null, evalResult: x.eval_result, status: String(x.status),
      effectiveFrom: x.effective_from ? iso(x.effective_from) : null, createdAt: iso(x.created_at),
    }));
  }
  async insertPrompt(p: Omit<PromptVersion, 'id'>): Promise<string> {
    const id = `${p.promptId}:${p.teamQueue ?? '*'}:v${p.version}`;
    await this.sql.query(
      'INSERT INTO prompt_versions VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING',
      [id, p.promptId, p.kind, p.teamQueue, p.version, p.text, p.author, p.reviewer, p.evalResult === null ? null : JSON.stringify(p.evalResult), p.status, p.effectiveFrom, p.createdAt]);
    return id;
  }
  async updatePrompt(id: string, fields: { status?: string; reviewer?: string; evalResult?: unknown; effectiveFrom?: string }) {
    await this.sql.query('UPDATE prompt_versions SET status=coalesce($2,status), reviewer=coalesce($3,reviewer), eval_result=coalesce($4,eval_result), effective_from=coalesce($5,effective_from) WHERE id=$1',
      [id, fields.status ?? null, fields.reviewer ?? null, fields.evalResult === undefined ? null : JSON.stringify(fields.evalResult), fields.effectiveFrom ?? null]);
  }

  // ---------- warehouse snapshot ----------
  async upsertTxns(rows: (MerchantDescriptor & { cardToken: string; customerRef: string })[], dataVersion: string, at: string) {
    await this.sql.tx(async (q) => {
      for (const r of rows) {
        if (containsPan(r)) { this.onPan('warehouse-sync'); continue; }
        await q.query(
          `INSERT INTO txn_snapshot VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (transaction_id) DO UPDATE SET payload=EXCLUDED.payload, data_version=EXCLUDED.data_version, synced_at=EXCLUDED.synced_at`,
          [r.transactionId, r.cardToken, r.customerRef, JSON.stringify(r), dataVersion, at]);
      }
    });
  }
  async getTxn(transactionId: string): Promise<{ descriptor: MerchantDescriptor & { cardToken: string; customerRef: string }; dataVersion: string } | null> {
    const r = (await this.sql.query<{ payload: MerchantDescriptor & { cardToken: string; customerRef: string }; data_version: string }>('SELECT payload, data_version FROM txn_snapshot WHERE transaction_id=$1', [transactionId])).rows[0];
    return r ? { descriptor: r.payload, dataVersion: r.data_version } : null;
  }

  /** A customer's own transactions, newest first. Used only by the customer portal, which passes the customer's own reference. */
  async txnsForCustomer(customerRef: string): Promise<(MerchantDescriptor & { cardToken: string; customerRef: string })[]> {
    const rows = (await this.sql.query<{ payload: MerchantDescriptor & { cardToken: string; customerRef: string } }>(
      'SELECT payload FROM txn_snapshot WHERE customer_ref = $1 ORDER BY (payload->>\'transactionDate\') DESC LIMIT 50', [customerRef])).rows;
    return rows.map((r) => r.payload);
  }

  /** A sample of the warehouse transactions for demo tools. Tokens and descriptors only. */
  async txnsSample(limit: number): Promise<(MerchantDescriptor & { cardToken: string; customerRef: string })[]> {
    const rows = (await this.sql.query<{ payload: MerchantDescriptor & { cardToken: string; customerRef: string } }>(
      'SELECT payload FROM txn_snapshot ORDER BY transaction_id LIMIT $1', [limit])).rows;
    return rows.map((r) => r.payload);
  }

  /** Transactions for an exact amount, used to match an email to a transaction when it does not quote the reference. */
  async txnsByAmount(amountMinor: number): Promise<(MerchantDescriptor & { cardToken: string; customerRef: string })[]> {
    const rows = (await this.sql.query<{ payload: MerchantDescriptor & { cardToken: string; customerRef: string } }>(
      "SELECT payload FROM txn_snapshot WHERE (payload->>'amountMinor')::bigint = $1", [amountMinor])).rows;
    return rows.map((r) => r.payload);
  }

  // ---------- email intake and attachments ----------
  async insertEmail(id: string, receivedAt: string, payload: unknown) {
    await this.sql.query('INSERT INTO email_intake VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [id, receivedAt, 'triaged', JSON.stringify(payload)]);
  }
  async listEmails() {
    return (await this.sql.query<{ id: string; status: string; payload: unknown }>('SELECT id, status, payload FROM email_intake ORDER BY received_at DESC LIMIT 200')).rows;
  }
  async getEmail(id: string) {
    return (await this.sql.query<{ id: string; status: string; payload: Record<string, unknown> }>('SELECT id, status, payload FROM email_intake WHERE id=$1', [id])).rows[0] ?? null;
  }
  async updateEmailPayload(id: string, payload: Record<string, unknown>) {
    if (containsPan(payload)) { this.onPan('email'); throw new Error('Email payload blocked: card number pattern'); }
    await this.sql.query('UPDATE email_intake SET payload=$2 WHERE id=$1', [id, JSON.stringify(payload)]);
  }
  async insertAttachment(a: { id: string; caseId: string | null; emailId: string | null; name: string; kind: string; objectKey: string | null; status: string; at: string }) {
    await this.sql.query('INSERT INTO attachments VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING', [a.id, a.caseId, a.emailId, a.name, a.kind, a.objectKey, a.status, a.at]);
  }
}

function stripNulls(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
}

function toAudit(r: Record<string, unknown>): AuditRow {
  return {
    seq: Number(r.seq), id: String(r.id), at: iso(r.at), caseId: (r.case_id as string) ?? null, batchId: (r.batch_id as string) ?? null,
    actorId: String(r.actor_id), actorKind: r.actor_kind as AuditRow['actorKind'], type: String(r.event_type), gate: (r.gate as string) ?? null,
    ruleVersion: (r.rule_version as string) ?? null, dataVersion: (r.data_version as string) ?? null, modelId: (r.model_id as string) ?? null,
    modelRole: (r.model_role as string) ?? null, promptVersion: (r.prompt_version as string) ?? null, payload: r.payload as Record<string, unknown>,
    prevHash: String(r.prev_hash), hash: String(r.hash),
  };
}
