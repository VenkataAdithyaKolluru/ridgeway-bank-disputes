import { useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { Empty, ErrorState, Loading, inr, useAsync, useToast } from '../ui';

// Priya Nair Stage 1 Email Intake: strict 3-step sequential unfolding
// Step 1: Select Email ("Take in Intake") -> Step 2: Autofill & Check Fraud Risk -> Step 3: Route or Submit
export type EmailRow = {
  id: string; subject: string; body?: string; injectionMarkers: boolean; panDetected: boolean; malwareDetected?: boolean;
  missingFields: string[]; raisedCaseId?: string | null;
  suggestion?: { suggestedCategory: string; confidence: number; basis: string } | null;
  prefillDraft?: { customerRef?: string; cardToken?: string; transactionId?: string; transactionDate?: string; amountMinor?: number; customerStatement?: string; matchNote?: string } | null;
};

export const isFlagged = (e: EmailRow) => e.injectionMarkers || e.panDetected || !!e.malwareDetected;

export const DETAIL_LABEL: Record<string, string> = {
  customerRef: 'Customer reference', cardToken: 'Card token', transactionId: 'Transaction reference',
  transactionDate: 'Transaction date', amountMinor: 'Disputed amount', customerStatement: 'What the customer says',
};
const ALL_DETAILS = Object.keys(DETAIL_LABEL);
export function autofillSummary(e: EmailRow): { fills: string[]; enter: string[] } {
  const missing = new Set(e.missingFields ?? []);
  const fills = ALL_DETAILS.filter((k) => !missing.has(k) && (e.prefillDraft as Record<string, unknown> | null)?.[k] !== undefined).map((k) => DETAIL_LABEL[k]!);
  const enter = ALL_DETAILS.filter((k) => missing.has(k) || (e.prefillDraft as Record<string, unknown> | null)?.[k] === undefined).map((k) => DETAIL_LABEL[k]!);
  return { fills, enter };
}

type FraudAssessment = {
  verdict: 'low_risk' | 'suspected_fraud' | 'blocked_injection';
  label: string;
  reason: string;
};

function assessEmailFraudRisk(e: EmailRow): FraudAssessment {
  const text = `${e.subject} ${e.prefillDraft?.customerStatement ?? ''}`.toLowerCase();
  if (e.injectionMarkers) {
    return { verdict: 'blocked_injection', label: 'Prompt Injection Quarantined', reason: 'Email contains instruction-like text aimed at bypassing controls. Route to analyst review or reject.' };
  }
  if (e.panDetected || e.malwareDetected) {
    return { verdict: 'suspected_fraud', label: 'High Risk · Security Flag', reason: e.malwareDetected ? 'Malware detected in attachment.' : 'Full 16-digit PAN detected and redacted; treat as high-risk.' };
  }
  if (e.suggestion?.suggestedCategory === 'fraud_suspected' || /stolen|did not make|unauthorised|unauthorized|fraud|scam|phish/.test(text)) {
    return { verdict: 'suspected_fraud', label: 'Suspected Fraud Indicators', reason: 'Statement indicates unauthorised card use or suspected fraud. Route directly to Fraud Risk.' };
  }
  return { verdict: 'low_risk', label: 'Low Fraud Risk · Standard Dispute', reason: 'No fraud or prompt-injection indicators detected. Safe to raise to Stage 2.' };
}

export function ContactEmails() {
  const emails = useAsync(() => api<EmailRow[]>('GET', '/v1/emails'), []);
  const toast = useToast();
  const [selected, setSelected] = useState<EmailRow | null>(null);
  const [taken, setTaken] = useState(false);
  const [autofilled, setAutofilled] = useState(false);
  const [fraudCheck, setFraudCheck] = useState<FraudAssessment | null>(null);
  const [busy, setBusy] = useState(false);

  const all = emails.data ?? [];
  const rows = all.filter((e) => !e.raisedCaseId);

  const selectEmail = (e: EmailRow) => {
    setSelected(e);
    setTaken(false);
    setAutofilled(false);
    setFraudCheck(null);
  };

  const openInManualIntake = (e: EmailRow) => {
    if (!e.prefillDraft) return;
    sessionStorage.setItem('rw.emailPrefill', JSON.stringify(e.prefillDraft));
    location.hash = '#/intake';
    window.dispatchEvent(new CustomEvent('rw:prefill'));
  };

  const raiseDirect = async (routeToFraud: boolean) => {
    if (!selected?.prefillDraft) return;
    const d = selected.prefillDraft;
    if (!d.customerRef || !d.cardToken || !d.transactionId || !d.transactionDate || !d.amountMinor || !d.customerStatement) {
      openInManualIntake(selected);
      return;
    }
    setBusy(true);
    try {
      const created = await api<{ id: string }>('POST', '/v1/disputes', {
        channel: 'email',
        customerRef: d.customerRef,
        cardToken: d.cardToken,
        transactionId: d.transactionId,
        transactionDate: d.transactionDate,
        amountMinor: d.amountMinor,
        currency: 'INR',
        customerStatement: d.customerStatement,
        contactPreference: 'email',
        receivedAt: new Date().toISOString(),
      });
      await api('POST', `/v1/emails/${encodeURIComponent(selected.id)}/link`, { caseId: created.id }).catch(() => {});
      if (routeToFraud) {
        toast(`Case ${created.id} raised — confirm X-FRAUD in Stage 2 or Fraud Risk handoff`);
      } else {
        toast(`Dispute ${created.id} raised to Stage 2`);
      }
      emails.reload();
      location.hash = `#/case/${encodeURIComponent(created.id)}`;
    } catch (err) {
      toast((err as ApiError).message, 'error');
    } finally { setBusy(false); }
  };

  const step = !taken ? 1 : !fraudCheck ? 2 : 3;

  return (
    <section aria-labelledby="ce-title">
      <div className="page-head">
        <div>
          <h1 id="ce-title">Email intake</h1>
          <span className="sub">Sequential triage: Select Email → Autofill &amp; Fraud Risk Check → Route or Submit.</span>
        </div>
        <div className="row small" aria-label="Email intake progress">
          <span className={`chip ${step > 1 ? 'critic-pass' : 'gate-chip'}`}>{step > 1 ? '✓ ' : ''}Step 1 · Select Email</span>
          <span aria-hidden="true">→</span>
          <span className={`chip ${step > 2 ? 'critic-pass' : step === 2 ? 'gate-chip' : ''}`}>{step > 2 ? '✓ ' : ''}Step 2 · Autofill &amp; Fraud Check</span>
          <span aria-hidden="true">→</span>
          <span className={`chip ${step === 3 ? 'gate-chip' : ''}`}>Step 3 · Route or Submit</span>
        </div>
      </div>

      {/* Step 1: Select Email */}
      {taken && selected ? (
        <div className="notice small" style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span><strong>✓ Step 1 complete:</strong> Selected <span className="mono">{selected.id}</span> ({selected.subject})</span>
          <button type="button" className="ghost small" onClick={() => { setTaken(false); setAutofilled(false); setFraudCheck(null); }}>Change email</button>
        </div>
      ) : (
        <section className="panel">
          <h2 style={{ fontSize: 16, marginBottom: 8 }}>Step 1 · Select an incoming dispute email</h2>
          {emails.loading && !emails.data ? <Loading what="Loading emails" /> : emails.error ? <ErrorState error={emails.error} retry={emails.reload} /> : rows.length === 0 ? <Empty>No emails are waiting to be raised.</Empty> : (
            <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
              {rows.map((e) => {
                const isSel = selected?.id === e.id;
                return (
                  <li key={e.id} style={{ padding: '12px 0', borderBottom: '1px solid var(--border)' }}>
                    <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <div>
                        <strong className="mono" style={{ fontSize: 13 }}>{e.id}</strong> · <strong>{e.subject}</strong>
                        {isFlagged(e) && <span className="chip risk-overdue" style={{ marginLeft: 8 }}>Security Flag</span>}
                        <div className="small muted">Missing fields: {e.missingFields.length ? e.missingFields.join(', ') : 'None (complete)'}</div>
                      </div>
                      <button type="button" className={isSel ? 'primary' : ''} onClick={() => selectEmail(e)}>{isSel ? 'Selected' : 'Inspect email'}</button>
                    </div>
                    {isSel && (
                      <div className="suggestion" style={{ marginTop: 10 }}>
                        <div className="small"><strong>Autofill summary:</strong> {autofillSummary(e).fills.join(', ') || 'No fields extracted'}</div>
                        {e.prefillDraft?.customerStatement && <blockquote className="small" style={{ marginTop: 6 }}>{e.prefillDraft.customerStatement}</blockquote>}
                        <div className="row" style={{ marginTop: 10 }}>
                          <button type="button" className="primary" onClick={() => setTaken(true)}>Take in Intake →</button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {/* Step 2: Unfolds after "Take in Intake" */}
      {taken && selected && (
        <section className="panel" aria-labelledby="step2-em">
          <h2 id="step2-em" style={{ fontSize: 16 }}>Step 2 · Autofill &amp; Fraud Risk Check</h2>
          <div className="row" style={{ marginTop: 10, gap: 8 }}>
            <button type="button" className={autofilled ? '' : 'primary'} onClick={() => setAutofilled(true)}>
              {autofilled ? '✓ Autofilled' : 'Autofill'}
            </button>
            <button type="button" className={autofilled && !fraudCheck ? 'primary' : ''} disabled={!autofilled} onClick={() => setFraudCheck(assessEmailFraudRisk(selected))}>
              {fraudCheck ? '✓ Fraud Risk Checked' : 'Check Fraud Risk (AI Agent)'}
            </button>
          </div>

          {autofilled && (
            <EmailAutofillFacts selected={selected} />
          )}

          {fraudCheck && (
            <div className={`notice ${fraudCheck.verdict === 'low_risk' ? '' : 'block'} small`} style={{ marginTop: 12 }} role="status">
              <strong>AI Fraud Risk Verdict: {fraudCheck.label}</strong>
              <div>{fraudCheck.reason}</div>
            </div>
          )}
        </section>
      )}

      {/* Step 3: Unfolds after Fraud Risk Check */}
      {taken && selected && fraudCheck && (
        <section className="panel accent-top" aria-labelledby="step3-em">
          <h2 id="step3-em" style={{ fontSize: 16 }}>Step 3 · Route or Submit</h2>
          <div className="row" style={{ marginTop: 10, flexWrap: 'wrap', gap: 8 }}>
            {fraudCheck.verdict !== 'low_risk' ? (
              <>
                <button type="button" className="danger" disabled={busy || !selected.prefillDraft?.transactionId} onClick={() => void raiseDirect(true)}>Route to Fraud Risk →</button>
                <button type="button" onClick={() => openInManualIntake(selected)}>Open in Manual Intake →</button>
              </>
            ) : (
              <>
                <button type="button" className="primary" disabled={busy} onClick={() => void raiseDirect(false)}>{busy ? 'Raising…' : 'Raise dispute to Stage 2 →'}</button>
                <button type="button" className="ghost" onClick={() => openInManualIntake(selected)}>Edit in Manual Intake</button>
              </>
            )}
          </div>
        </section>
      )}
    </section>
  );
}

function EmailAutofillFacts({ selected }: { selected: EmailRow }) {
  const txnId = selected.prefillDraft?.transactionId;
  const [merchant, setMerchant] = useState<{ tradingName: string; location: string; descriptorOnStatement: string } | null>(null);
  useEffect(() => {
    if (!txnId) { setMerchant(null); return; }
    let cancelled = false;
    void api<{ found: boolean; descriptor?: { tradingName: string; location: string; descriptorOnStatement: string } }>('GET', `/v1/transactions/${encodeURIComponent(txnId)}`)
      .then((res) => { if (!cancelled) setMerchant(res.found && res.descriptor ? res.descriptor : null); })
      .catch(() => { if (!cancelled) setMerchant(null); });
    return () => { cancelled = true; };
  }, [txnId]);
  return (
    <dl className="facts" style={{ marginTop: 12 }}>
      <dt>Customer ref</dt><dd className="mono">{selected.prefillDraft?.customerRef ?? 'Missing — enter manually'}</dd>
      <dt>Card token</dt><dd className="mono">{selected.prefillDraft?.cardToken ?? 'Missing — enter manually'}</dd>
      <dt>Transaction ref</dt><dd className="mono">{txnId ?? 'Missing — enter manually'}</dd>
      <dt>Merchant &amp; address</dt><dd>{merchant ? <><strong>{merchant.tradingName}</strong> · {merchant.location} <span className="mono muted">({merchant.descriptorOnStatement})</span></> : 'Enter transaction ref in Manual Intake to look up'}</dd>
      <dt>Date &amp; amount</dt><dd>{selected.prefillDraft?.transactionDate ?? '—'} · {typeof selected.prefillDraft?.amountMinor === 'number' ? inr(selected.prefillDraft.amountMinor) : '—'}</dd>
      <dt>Statement</dt><dd>{selected.prefillDraft?.customerStatement ?? '—'}</dd>
    </dl>
  );
}
