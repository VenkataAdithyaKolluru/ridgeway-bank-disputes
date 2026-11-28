import { useMemo, useState } from 'react';
import { ApiError, api } from '../api';
import { Empty, ErrorState, Loading, inr, useAsync, when } from '../ui';
import { DEMO_TOOLS } from '../demo';

// Customer portal. Fixed steps, fixed wording, approved status labels. No model is involved.
type Txn = { transactionId: string; transactionDate: string; amountMinor: number; currency: string; tradingName: string; location: string; descriptorOnStatement: string; openCaseId?: string | null };
type Reason = { key: string; label: string; evidence: string[] };
type Tracked = { reference: string; raisedOn: string; label: string; next: string; transactionId: string; amountMinor: number; missingItems: string[] };

export function Portal() {
  const txns = useAsync(() => api<Txn[]>('GET', '/v1/customer/transactions'), []);
  const reasons = useAsync(() => api<Reason[]>('GET', '/v1/customer/reasons'), []);
  const tracker = useAsync(() => api<Tracked[]>('GET', '/v1/customer/disputes'), []);

  const [chosen, setChosen] = useState<Txn | null>(null);
  const [recognised, setRecognised] = useState<boolean | null>(null);
  const [reason, setReason] = useState('');
  const [statement, setStatement] = useState('');
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ reference: string; label: string; next: string } | null>(null);

  const chosenReason = useMemo(() => reasons.data?.find((r) => r.key === reason), [reasons.data, reason]);
  const evidenceReady = (chosenReason?.evidence ?? []).every((e) => ticked[e]);
  const canSubmit = !!chosen && !!chosenReason && statement.trim().length >= 10 && evidenceReady && !busy;

  const pick = (t: Txn) => { setChosen(t); setRecognised(null); setReason(''); setStatement(''); setTicked({}); setError(null); setDone(null); };

  const submit = async () => {
    if (!chosen || !chosenReason) return;
    setBusy(true); setError(null);
    try {
      const r = await api<{ reference: string; status: string; next: string }>('POST', '/v1/customer/disputes', {
        transactionId: chosen.transactionId, reason: chosenReason.key, statement: statement.trim(),
        evidenceConfirmed: chosenReason.evidence.filter((e) => ticked[e]),
      });
      setDone({ reference: r.reference, label: r.status, next: r.next });
      tracker.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Your dispute could not be sent. Please try again.');
    } finally { setBusy(false); }
  };

  return (
    <section aria-labelledby="pt-title" style={{ maxWidth: 820 }}>
      <div className="page-head">
        <div>
          <h1 id="pt-title">My disputes</h1>
          <span className="sub">Check a payment you do not recognise, or follow a dispute you raised.</span>
        </div>
      </div>

      <section className="panel" aria-labelledby="pt-pay">
        <h3 id="pt-pay">1. Choose the payment</h3>
        {DEMO_TOOLS && (txns.data ?? []).length > 0 && (
          <p style={{ marginBottom: 8 }}>
            <button type="button" className="ghost small" onClick={() => {
              // Demo only: picks the first payment, says it is not recognised, and fills the form. The customer still presses Send.
              const t = txns.data!.find((x) => !x.openCaseId) ?? txns.data![0]!;
              pick(t);
              setRecognised(false);
              const r = (reasons.data ?? []).find((x) => x.key === 'duplicate') ?? reasons.data?.[0];
              if (r) {
                setReason(r.key);
                setTicked(Object.fromEntries(r.evidence.map((e) => [e, true])));
              }
              setStatement('I was charged twice for the same purchase on my card. This is a demonstration entry.');
            }}>Fill synthetic data</button>
          </p>
        )}
        {txns.loading && !txns.data ? <Loading /> : txns.error ? <ErrorState error={txns.error} retry={txns.reload} /> : (txns.data ?? []).length === 0 ? <Empty>No payments to show.</Empty> : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {txns.data!.slice(0, 20).map((t) => (
              <li key={t.transactionId} className="row" style={{ justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                <span>{t.tradingName} · {when(t.transactionDate)} · {inr(t.amountMinor)}</span>
                <button type="button" className={chosen?.transactionId === t.transactionId ? 'primary' : ''} aria-pressed={chosen?.transactionId === t.transactionId} disabled={!!t.openCaseId} onClick={() => pick(t)}>{t.openCaseId ? `Already disputed (${t.openCaseId})` : 'Check this payment'}</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {chosen && recognised === null && (
        <section className="panel" aria-labelledby="pt-rec">
          <h3 id="pt-rec">2. Do you recognise this merchant?</h3>
          <dl className="facts">
            <dt>Merchant</dt><dd>{chosen.tradingName}</dd>
            <dt>Location</dt><dd>{chosen.location}</dd>
            <dt>Date</dt><dd>{when(chosen.transactionDate)}</dd>
            <dt>Amount</dt><dd>{inr(chosen.amountMinor)}</dd>
            <dt>Shown on your statement as</dt><dd className="mono">{chosen.descriptorOnStatement}</dd>
          </dl>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="primary" onClick={() => setRecognised(true)}>Yes, I recognise this merchant</button>
            <button onClick={() => setRecognised(false)}>No, I do not recognise it</button>
          </div>
        </section>
      )}

      {chosen && recognised === true && (
        <section className="panel" role="status"><p>Thank you. You do not need to raise a dispute for this payment. <button type="button" className="ghost" onClick={() => setRecognised(null)}>Check another payment</button></p></section>
      )}

      {chosen && recognised === false && !done && (
        <section className="panel" aria-labelledby="pt-form">
          <h3 id="pt-form">3. Tell us what happened</h3>
          <p className="small muted">Do not enter card numbers. Only the items listed for your reason are needed.</p>
          {reasons.loading && !reasons.data ? <Loading /> : (
            <>
              <div className="field">
                <label htmlFor="pt-reason">Reason</label>
                <select id="pt-reason" value={reason} onChange={(e) => { setReason(e.target.value); setTicked({}); }}>
                  <option value="">Choose a reason…</option>
                  {(reasons.data ?? []).map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
                </select>
              </div>
              {chosenReason && chosenReason.evidence.length > 0 && (
                <fieldset className="field" style={{ border: 0, padding: 0 }}>
                  <legend>Do you have these?</legend>
                  {chosenReason.evidence.map((e) => (
                    <label key={e} className="row" style={{ gap: 8, marginBottom: 6 }}>
                      <input type="checkbox" checked={!!ticked[e]} onChange={(ev) => setTicked((t) => ({ ...t, [e]: ev.target.checked }))} />
                      <span>{e}</span>
                    </label>
                  ))}
                  {!evidenceReady && <p className="small muted">Tick each item you have. You will need these documents if we ask for them.</p>}
                </fieldset>
              )}
              <div className="field">
                <label htmlFor="pt-statement">What happened</label>
                <textarea id="pt-statement" value={statement} onChange={(e) => setStatement(e.target.value)} placeholder="Describe what happened in your own words (at least 10 characters)" />
              </div>
              {error && <p className="notice block small" role="alert">{error}</p>}
              <button className="primary" disabled={!canSubmit} onClick={() => void submit()}>{busy ? 'Sending…' : 'Send my dispute'}</button>
            </>
          )}
        </section>
      )}

      {done && (
        <section className="panel" role="status">
          <h3>Your dispute has been received</h3>
          <p>Reference: <span className="mono">{done.reference}</span></p>
          <p>Status: <strong>{done.label}</strong>. {done.next}</p>
          <button type="button" className="ghost" onClick={() => { setDone(null); setChosen(null); setRecognised(null); }}>Check another payment</button>
        </section>
      )}

      <section className="panel" aria-labelledby="pt-track">
        <h3 id="pt-track">Your disputes</h3>
        {tracker.loading && !tracker.data ? <Loading /> : tracker.error ? <ErrorState error={tracker.error} retry={tracker.reload} /> : (tracker.data ?? []).length === 0 ? <Empty>You have not raised any disputes.</Empty> : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {tracker.data!.map((d) => (
              <li key={d.reference} style={{ padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="mono">{d.reference}</span>
                  <strong>{d.label}</strong>
                </div>
                <div className="small muted">Raised {when(d.raisedOn)} · {inr(d.amountMinor)}</div>
                <div className="small">{d.next}</div>
                {d.missingItems.length > 0 && (
                  <div className="small" style={{ marginTop: 4 }}><strong>Please send:</strong> {d.missingItems.join('; ')}</div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}
