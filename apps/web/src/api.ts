// API client. The access token is held in memory only (spec 8.1: short-lived tokens).
let token: string | null = null;
let onUnauthorised: () => void = () => {};

export const setToken = (t: string | null) => { token = t; };
export const hasToken = () => token !== null;
export const onAuthLost = (fn: () => void) => { onUnauthorised = fn; };

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly issues?: string[]) { super(message); }
}

export async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && token) { token = null; onUnauthorised(); }
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string })?.error ?? `Request failed (${res.status})`, (data as { issues?: string[] })?.issues);
  return data as T;
}

/** Downloads a file from the API with the signed-in token and saves it in the browser. */
export async function download(path: string, filename: string): Promise<void> {
  const res = await fetch(path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiError(res.status, (data as { error?: string })?.error ?? `Download failed (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Types mirrored from the API (kept minimal for the views).
export type Risk = { level: 'overdue' | 'at_risk' | 'on_track'; hoursRemaining: number };
export type Critic = { verdict: 'pass' | 'pass_with_flags' | 'block'; findings: { ruleId: string; severity: 'flag' | 'block'; message: string }[]; modelId: string | null; modelRole: string | null };
export type EvidenceItem = { id: string; label: string; required: boolean; satisfiedBy: string | null };
export type Letter = { letterId: string; purpose: string; templateId: string; templateVersion: number; content: string; quotesAmount: boolean; amountMinor: number | null; critic: Critic; status: string; approvals: string[] };
export interface DisputeCase {
  id: string; version: number; status: string; queue: string; network: string; ruleVersion: string; pendingGate: string | null; risk: Risk;
  createdAt: string;
  resumeStatus?: string | null;
  customerInfoRequest?: { missingFields: string[]; requestedAt: string; requestedBy: string } | null;
  intake: { channel: string; cardToken: string; transactionId: string; transactionDate: string; amountMinor: number; currency: string; customerStatement: string; receivedAt: string; customerRef: string };
  merchant: { tradingName: string; descriptorOnStatement: string; location: string; transactionDate: string; amountMinor: number; mcc: string } | null;
  deadlines: { networkDeadline: string; latestSafeFiling: string; escalateAt: string; rbiTempCreditDue: string; rbiResolutionDue: string; explanationDue?: string | null };
  categorySuggestion: { proposal: { category: string; confidence: number; reasonCode: string; basis: string }; ruleVersion: string; critic: Critic; model: { modelId: string; modelRole: string; promptVersion: string } | null; shownConfidence: number } | null;
  category: { value: string; reasonCode: string; confirmedBy: string; overridden: boolean } | null;
  tempCredit: { decision: string; amountMinor: number; reason: string; decidedBy: string } | null;
  evidenceSuggestion: { proposal: { reasonCode: string; items: EvidenceItem[]; basis: string }; ruleVersion: string; critic: Critic; model: { modelId: string; modelRole: string } | null; shownConfidence: number } | null;
  evidence: { reasonCode: string; items: EvidenceItem[]; confirmedBy: string } | null;
  filing: { stage: string; batchId: string | null; filedAt: string | null; outcome: string | null } | null;
  posting: { direction: string; amountMinor: number; reason: string; preparedBy: string; approvedBy: string | null } | null;
  letters: Letter[]; manualReason: string | null; escalated: boolean; touchedBy: string[]; attachments: { id: string; name: string; kind: string }[]; notes: { by: string; at: string; text: string }[];
}
export interface ReasonCode { code: string; label: string; categories: string[]; evidence: { id: string; label: string; required: boolean }[] }
export interface Me { userId: string; displayName?: string; roles: string[]; queues: string[]; environment: { dataClass: string; appEnv: string; engine: string; synthetic: boolean; promptRefinement?: boolean } }
