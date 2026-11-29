import { useState } from 'react';
import { ApiError, api } from '../api';
import { Icon } from '../icons';

type HelperReply = {
  reply: string;
  policyBlockedMoneyQuery: boolean;
  explanation: { headline: string; plainSummary: string; clues: string[] } | null;
  recommendedChecklist: string[];
};

export function CustomerHelp() {
  const [txn, setTxn] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<{ q: string; res: HelperReply }[]>([]);
  const [err, setErr] = useState<string | null>(null);

  const ask = async (q: string) => {
    const clean = q.trim();
    if (!clean) return;
    setBusy(true); setErr(null);
    try {
      const res = await api<HelperReply>('POST', '/v1/customer-helper/chat', { message: clean, ...(txn.trim() ? { transactionId: txn.trim() } : {}) });
      setHistory((h) => [...h, { q: clean, res }]);
      setMsg('');
    } catch (e) {
      setErr((e as ApiError).message);
    } finally { setBusy(false); }
  };

  return (
    <section aria-labelledby="ch-title" style={{ maxWidth: 880 }}>
      <div className="page-head">
        <div>
          <h1 id="ch-title">Cardholder recognition &amp; document helper</h1>
          <span className="sub">Spec 3.3 &amp; OD1 safe mode: clarifies statement descriptors and document checklists only.</span>
        </div>
        <span className="spacer" />
        <a className="button ghost" href="#/intake">Open New dispute →</a>
      </div>
      <div className="notice warn small">
        <strong>Conduct boundary active (OD1 = false):</strong> Automated cardholder chat cannot quote refund amounts, guarantee outcomes, or promise temporary credit. Money decisions remain strictly human-confirmed.
      </div>
      {err && <div className="notice block small" role="alert">{err}</div>}
      <form className="panel" onSubmit={(e) => { e.preventDefault(); void ask(msg); }}>
        <h3>Interactive helper</h3>
        <div className="grid2">
          <div className="field">
            <label htmlFor="ch-txn">Transaction reference (optional)</label>
            <input id="ch-txn" value={txn} onChange={(e) => setTxn(e.target.value)} placeholder="txn_GLD00003" autoComplete="off" />
          </div>
          <div className="field">
            <label htmlFor="ch-msg">Customer question</label>
            <input id="ch-msg" value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Who is this merchant or what documents are needed?" autoComplete="off" required />
          </div>
        </div>
        <div className="row">
          <button className="primary" type="submit" disabled={busy || !msg.trim()}><Icon name="help" size={16} />Ask safe helper</button>
          <button type="button" onClick={() => { setTxn('txn_GLD00003'); setMsg('I do not recognise this merchant on my statement'); }}>Input Sample Data</button>
          <button type="button" disabled={busy} onClick={() => void ask('I do not recognise this merchant on my statement')}>Clarify merchant</button>
          <button type="button" disabled={busy} onClick={() => void ask('Can you approve my refund right now?')}>Test OD1 money guardrail</button>
        </div>
      </form>
      {history.map((item, idx) => (
        <div key={idx} className={`panel ${item.res.policyBlockedMoneyQuery ? 'notice warn' : ''}`} style={{ marginTop: 12 }}>
          <div className="small muted">Question: {item.q}</div>
          <p style={{ marginTop: 6 }}>{item.res.reply}</p>
          {item.res.explanation && (
            <div className="suggestion" style={{ marginTop: 10 }}>
              <strong>{item.res.explanation.headline}</strong>
              <ul className="small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {item.res.explanation.clues.map((c) => <li key={c}>{c}</li>)}
              </ul>
            </div>
          )}
          <div className="small muted" style={{ marginTop: 8 }}>Checklist: {item.res.recommendedChecklist.join(' · ')}</div>
        </div>
      ))}
    </section>
  );
}
