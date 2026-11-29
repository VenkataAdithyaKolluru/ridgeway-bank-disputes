import { useMemo, useState } from 'react';
import { ApiError, api } from '../api';
import { Empty, ErrorState, Loading, inr, useAsync, when } from '../ui';
import { DEMO_TOOLS } from '../demo';
import { Icon } from '../icons';

// Customer portal. Strict 3-option minimal interface with sequential unfolding and OD1-safe Customer Help.
type Txn = { transactionId: string; transactionDate: string; amountMinor: number; currency: string; tradingName: string; location: string; descriptorOnStatement: string; openCaseId?: string | null };
type Reason = { key: string; label: string; evidence: string[] };
type Tracked = { reference: string; raisedOn: string; label: string; next: string; transactionId: string; amountMinor: number; missingItems: string[] };
type HelperReply = { reply: string; policyBlockedMoneyQuery: boolean; explanation: { headline: string; plainSummary: string; clues: string[] } | null; recommendedChecklist: string[] };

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

  // Customer Help drawer state (OD1-safe)
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpInput, setHelpInput] = useState('');
  const [helpBusy, setHelpBusy] = useState(false);
  const [helpMsgs, setHelpMsgs] = useState<{ from: 'user' | 'bot'; text: string; blocked?: boolean }[]>([
    { from: 'bot', text: 'Hi! I can help you recognise a merchant on your statement, understand how to raise a dispute, or check what documents are needed. (I cannot quote refunds or approve credits.)' },
  ]);

  const chosenReason = useMemo(() => reasons.data?.find((r) => r.key === reason), [reasons.data, reason]);
  const evidenceReady = (chosenReason?.evidence ?? []).every((e) => ticked[e]);
  const formReady = !!chosen && !!chosenReason && statement.trim().length >= 10 && evidenceReady;
  const activeStep = done ? 3 : chosen && recognised === false ? (formReady ? 3 : 2) : 1;

  const pick = (t: Txn) => { setChosen(t); setRecognised(null); setReason(''); setStatement(''); setTicked({}); setError(null); setDone(null); };
  const resetFlow = () => { setDone(null); setChosen(null); setRecognised(null); setReason(''); setStatement(''); setTicked({}); setError(null); };

  const inputSample = () => {
    const t = chosen ?? (txns.data ?? []).find((x) => !x.openCaseId) ?? txns.data?.[0];
    if (!t) return;
    setChosen(t);
    setRecognised(false);
    const r = (reasons.data ?? []).find((x) => x.key === 'duplicate') ?? reasons.data?.[0];
    if (r) {
      setReason(r.key);
      setTicked(Object.fromEntries(r.evidence.map((e) => [e, true])));
    }
    setStatement('I was charged twice for the same purchase on my card. This is a demonstration entry.');
  };

  const submit = async () => {
    if (!chosen || !chosenReason || !formReady) return;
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

  const askHelp = async (q: string) => {
    const clean = q.trim();
    if (!clean || helpBusy) return;
    setHelpInput('');
    setHelpMsgs((m) => [...m, { from: 'user', text: clean }]);
    setHelpBusy(true);
    try {
      const res = await api<HelperReply>('POST', '/v1/customer-helper/chat', {
        message: clean,
        ...(chosen ? { transactionId: chosen.transactionId } : {}),
      });
      setHelpMsgs((m) => [...m, { from: 'bot', text: res.reply, blocked: res.policyBlockedMoneyQuery }]);
    } catch (e) {
      setHelpMsgs((m) => [...m, { from: 'bot', text: (e as ApiError).message }]);
    } finally { setHelpBusy(false); }
  };

  return (
    <section aria-labelledby="pt-title" style={{ maxWidth: 860 }}>
      <div className="page-head">
        <div>
          <h1 id="pt-title">My disputes</h1>
          <span className="sub">Check a payment, raise a dispute step-by-step, or track an existing case.</span>
        </div>
        <span className="spacer" />
        <button type="button" className="primary" onClick={() => setHelpOpen((o) => !o)}>
          <Icon name="help" size={16} /> Customer Help
        </button>
      </div>

      {/* 1. Raise New Dispute (Sequential Unfolding) */}
      <section className="panel" aria-labelledby="pt-raise">
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <h2 id="pt-raise" style={{ fontSize: 18 }}>Raise New Dispute</h2>
          <div className="row small" aria-label="Dispute progress">
            <span className={`chip ${activeStep > 1 ? 'critic-pass' : 'gate-chip'}`}>{activeStep > 1 ? '✓ ' : ''}Step 1 · Merchant Check</span>
            <span aria-hidden="true">→</span>
            <span className={`chip ${activeStep > 2 ? 'critic-pass' : activeStep === 2 ? 'gate-chip' : ''}`}>{activeStep > 2 ? '✓ ' : ''}Step 2 · Guided Form</span>
            <span aria-hidden="true">→</span>
            <span className={`chip ${done ? 'critic-pass' : activeStep === 3 ? 'gate-chip' : ''}`}>{done ? '✓ ' : ''}Step 3 · Submit</span>
          </div>
        </div>

        {/* Step 1: Collapsed summary if answered No, otherwise active */}
        {chosen && recognised === false && !done ? (
          <div className="notice small" style={{ marginTop: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span><strong>✓ Step 1 complete:</strong> {chosen.tradingName} · {when(chosen.transactionDate)} · {inr(chosen.amountMinor)} (Not recognised)</span>
            <button type="button" className="ghost small" onClick={resetFlow}>Change</button>
          </div>
        ) : !done && (
          <div style={{ marginTop: 12 }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h3 style={{ fontSize: 15 }}>Step 1 · Pick payment &amp; merchant check</h3>
              {DEMO_TOOLS && (txns.data ?? []).length > 0 && (
                <button type="button" className="ghost small" onClick={inputSample}>Input Sample Data</button>
              )}
            </div>
            {txns.loading && !txns.data ? <Loading /> : txns.error ? <ErrorState error={txns.error} retry={txns.reload} /> : (txns.data ?? []).length === 0 ? <Empty>No payments to show.</Empty> : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
                {txns.data!.slice(0, 20).map((t) => (
                  <li key={t.transactionId} className="row" style={{ justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                    <span>{t.tradingName} · {when(t.transactionDate)} · {inr(t.amountMinor)}</span>
                    <button type="button" className={chosen?.transactionId === t.transactionId ? 'primary' : ''} aria-pressed={chosen?.transactionId === t.transactionId} disabled={!!t.openCaseId} onClick={() => pick(t)}>
                      {t.openCaseId ? `Already disputed (${t.openCaseId})` : 'Check this payment'}
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {chosen && recognised === null && (
              <div className="suggestion" style={{ marginTop: 14 }}>
                <strong>Clear Merchant Descriptor — Do you recognise this transaction?</strong>
                <dl className="facts" style={{ marginTop: 8 }}>
                  <dt>Trading name</dt><dd>{chosen.tradingName}</dd>
                  <dt>Location</dt><dd>{chosen.location}</dd>
                  <dt>Date</dt><dd>{when(chosen.transactionDate)}</dd>
                  <dt>Amount</dt><dd>{inr(chosen.amountMinor)}</dd>
                  <dt>On statement</dt><dd className="mono">{chosen.descriptorOnStatement}</dd>
                </dl>
                <div className="row" style={{ marginTop: 12 }}>
                  <button className="primary" onClick={() => setRecognised(true)}>Yes, I recognise this</button>
                  <button onClick={() => setRecognised(false)}>No, I do not recognise it</button>
                </div>
              </div>
            )}

            {chosen && recognised === true && (
              <div className="notice small" role="status" style={{ marginTop: 12 }}>
                <strong>No dispute raised.</strong> Thank you for confirming you recognise {chosen.tradingName}. <button type="button" className="ghost small" onClick={resetFlow}>Check another payment</button>
              </div>
            )}
          </div>
        )}

        {/* Step 2 & Step 3: Unfold only after clicking "No" */}
        {chosen && recognised === false && !done && (
          <div style={{ marginTop: 14 }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <h3 style={{ fontSize: 15 }}>Step 2 · Guided dispute form</h3>
              {DEMO_TOOLS && <button type="button" className="ghost small" onClick={inputSample}>Input Sample Data</button>}
            </div>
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
                    <legend>Required evidence (tick all to unlock Step 3)</legend>
                    {chosenReason.evidence.map((e) => (
                      <label key={e} className="row" style={{ gap: 8, marginBottom: 6 }}>
                        <input type="checkbox" checked={!!ticked[e]} onChange={(ev) => setTicked((t) => ({ ...t, [e]: ev.target.checked }))} />
                        <span>{e}</span>
                      </label>
                    ))}
                  </fieldset>
                )}
                <div className="field">
                  <label htmlFor="pt-statement">What happened</label>
                  <textarea id="pt-statement" value={statement} onChange={(e) => setStatement(e.target.value)} placeholder="Describe what happened in your own words (at least 10 characters, no card numbers)" />
                </div>
                {error && <p className="notice block small" role="alert">{error}</p>}

                <div className="panel" style={{ marginTop: 12, background: 'var(--surface-2)' }}>
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <span className="small"><strong>Step 3 · Submit</strong> {!formReady && <span className="muted">(Complete reason, required evidence checkboxes, and statement to unlock)</span>}</span>
                    <button className="primary" disabled={!formReady || busy} onClick={() => void submit()}>{busy ? 'Sending…' : 'Submit dispute'}</button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {done && (
          <div className="notice" role="status" style={{ marginTop: 12 }}>
            <strong>Your dispute has been received</strong>
            <p className="small" style={{ marginTop: 4 }}>Reference: <span className="mono">{done.reference}</span> · Status: <strong>{done.label}</strong>. {done.next}</p>
            <button type="button" className="ghost small" onClick={resetFlow}>Raise or check another payment</button>
          </div>
        )}
      </section>

      {/* 2. Track Existing Dispute (Read-only) */}
      <section className="panel" aria-labelledby="pt-track">
        <h2 id="pt-track" style={{ fontSize: 18 }}>Track Existing Dispute</h2>
        {tracker.loading && !tracker.data ? <Loading /> : tracker.error ? <ErrorState error={tracker.error} retry={tracker.reload} /> : (tracker.data ?? []).length === 0 ? <Empty>You have not raised any disputes.</Empty> : (
          <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0 0' }}>
            {tracker.data!.map((d) => (
              <li key={d.reference} style={{ padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="mono">{d.reference}</span>
                  <span className="chip">{d.label}</span>
                </div>
                <div className="small muted">Raised {when(d.raisedOn)} · {inr(d.amountMinor)}</div>
                <div className="small">{d.next}</div>
                {d.missingItems.length > 0 && (
                  <div className="small" style={{ marginTop: 4, color: 'var(--danger)' }}><strong>Documents requested:</strong> {d.missingItems.join('; ')}</div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 3. Customer Help Drawer (OD1 Conduct Safe) */}
      {helpOpen && (
        <aside className="copilot-panel" aria-label="Customer Help">
          <div className="copilot-head">
            <div>
              <strong>Customer Help</strong>
              <div className="small muted">Merchant &amp; evidence guidance · no refund promises</div>
            </div>
            <button className="ghost icon" onClick={() => setHelpOpen(false)} aria-label="Close Customer Help">✕</button>
          </div>
          <div className="copilot-chips">
            <button type="button" className="small" disabled={helpBusy} onClick={() => void askHelp('I do not recognise this merchant on my statement')}>Recognise merchant</button>
            <button type="button" className="small" disabled={helpBusy} onClick={() => void askHelp('What documents are needed for a dispute?')}>Needed evidence</button>
            <button type="button" className="small" disabled={helpBusy} onClick={() => void askHelp('Can you approve my refund right now?')}>Refund policy</button>
          </div>
          <div className="copilot-log" aria-live="polite">
            {helpMsgs.map((m, i) => (
              <div key={i} className={`chat-msg ${m.from}`}>
                <div>{m.text}</div>
              </div>
            ))}
          </div>
          <form className="copilot-form" onSubmit={(e) => { e.preventDefault(); void askHelp(helpInput); }}>
            <label htmlFor="cust-help-input" className="sr-only">Ask Customer Help</label>
            <input id="cust-help-input" value={helpInput} onChange={(e) => setHelpInput(e.target.value)} placeholder="Ask about a merchant or evidence…" autoComplete="off" />
            <button className="primary" type="submit" disabled={helpBusy || !helpInput.trim()}>Send</button>
          </form>
        </aside>
      )}
    </section>
  );
}
