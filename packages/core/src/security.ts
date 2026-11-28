import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { containsPan, redactPans } from './machine/pan.ts';

// Approval tokens (spec 6.3): only the filing and templates servers cause external effects, and
// each effect requires a token issued by the workflow after a person confirms.

export const ApprovalClaims = z.object({
  kind: z.enum(['filing', 'letter']),
  subject: z.string(), // batch id or letter id
  items: z.array(z.string()), // approved case ids, or [caseId] for a letter
  approvers: z.array(z.string()).min(1),
  contentHash: z.string().nullable(),
  exp: z.number().int(),
  nonce: z.string(),
});
export type ApprovalClaims = z.infer<typeof ApprovalClaims>;

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');

export function issueApprovalToken(claims: Omit<ApprovalClaims, 'exp' | 'nonce'>, secret: string, ttlSeconds: number, nowMs = Date.now()): string {
  const full: ApprovalClaims = { ...claims, exp: Math.floor(nowMs / 1000) + ttlSeconds, nonce: randomUUID() };
  const body = b64(JSON.stringify(full));
  return `${body}.${b64(createHmac('sha256', secret).update(body).digest())}`;
}

export function verifyApprovalToken(token: string, secret: string, expect: { kind: ApprovalClaims['kind']; subject: string }, nowMs = Date.now()): ApprovalClaims {
  const [body, sig] = token.split('.');
  if (!body || !sig) throw new Error('Malformed approval token');
  const good = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== good.length || !timingSafeEqual(given, good)) throw new Error('Approval token signature invalid');
  const claims = ApprovalClaims.parse(JSON.parse(Buffer.from(body, 'base64url').toString()));
  if (claims.exp * 1000 < nowMs) throw new Error('Approval token expired');
  if (claims.kind !== expect.kind || claims.subject !== expect.subject) throw new Error('Approval token does not match this action');
  return claims;
}

// Audit hash chain: canonical JSON, sha256(prevHash + canonical(event)).
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(',')}}`;
}
// Digests use a letters-only hex alphabet (0-9 mapped to g-p) so a hash can never contain a digit run
// that the PAN detector would correctly flag as a card-number pattern.
const PAN_SAFE: Record<string, string> = { 0: 'g', 1: 'h', 2: 'i', 3: 'j', 4: 'k', 5: 'l', 6: 'm', 7: 'n', 8: 'o', 9: 'p' };
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex').replace(/[0-9]/g, (d) => PAN_SAFE[d]!);
export const chainHash = (prev: string, event: unknown) => sha256(prev + canonical(event));

// Logger that blocks any line containing a PAN pattern (spec 8.3).
export type LogSink = (line: string) => void;
export function createLogger(sink: LogSink = (l) => process.stdout.write(l + '\n'), onPan: (where: string) => void = () => {}) {
  const emit = (level: string, msg: string, fields: Record<string, unknown> = {}) => {
    const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields });
    if (containsPan(line)) {
      onPan('log');
      sink(JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: 'log line blocked: card number pattern', alert: 'pan_detected' }));
      return;
    }
    sink(line);
  };
  return {
    info: (m: string, f?: Record<string, unknown>) => emit('info', m, f),
    warn: (m: string, f?: Record<string, unknown>) => emit('warn', m, f),
    error: (m: string, f?: Record<string, unknown>) => emit('error', m, f),
  };
}
export type Logger = ReturnType<typeof createLogger>;

/** Trace content is redacted by default (spec 8.3, 10.1). */
export function redactForTrace(text: string, maxLen = 200): string {
  return redactPans(text).replace(/(cust|tok)_[A-Za-z0-9]+/g, '$1_***').slice(0, maxLen);
}

// FR-11: plugin manifests.
export const PluginManifest = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{2,40}$/),
  version: z.string(),
  owner: z.string().min(1),
  tools: z.array(z.object({ name: z.string(), access: z.enum(['read', 'proposal', 'write']) })).min(1),
  dataClasses: z.array(z.string()),
  scopes: z.array(z.string()),
});
export type PluginManifest = z.infer<typeof PluginManifest>;

const FORBIDDEN_DATA = ['pan', 'card_number', 'full_card_number', 'cvv', 'detokenised_card'];

export function validatePluginManifest(raw: unknown, approvedWriteScopes: string[]): { ok: true; manifest: PluginManifest } | { ok: false; reasons: string[] } {
  const p = PluginManifest.safeParse(raw);
  if (!p.success) return { ok: false, reasons: p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  const m = p.data;
  const reasons: string[] = [];
  for (const d of m.dataClasses) if (FORBIDDEN_DATA.includes(d.toLowerCase())) reasons.push(`Card-number access requested (${d})`);
  for (const s of m.scopes) if (s.startsWith('write:') && !approvedWriteScopes.includes(s)) reasons.push(`Write scope ${s} not approved by Governance`);
  if (m.tools.some((t) => t.access === 'write') && !m.scopes.some((s) => approvedWriteScopes.includes(s)))
    reasons.push('Write tools require a Governance-approved write scope');
  return reasons.length ? { ok: false, reasons } : { ok: true, manifest: m };
}

export const CAPABILITIES = [
  'categoriser',
  'evidence',
  'drafting',
  'email_triage',
  'critic_model',
  'filing_suggestions',
  'merchant_descriptor',
  'prompt_refinement',
] as const;
export type Capability = (typeof CAPABILITIES)[number];
