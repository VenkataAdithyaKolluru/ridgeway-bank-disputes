import { useState } from 'react';
import { ApiError, api } from '../api';
import { Empty, ErrorState, Loading, label, useAsync, useToast } from '../ui';
import { DEMO_TOOLS, SCENARIOS, fetchSamples, freeSample, sampleEmail, type ScenarioKey } from '../demo';

type Email = { id: string; subject: string; missingFields: string[]; injectionMarkers: boolean; panDetected: boolean; malwareDetected?: boolean; linkedCaseId?: string; extracted: Record<string, unknown>; prefillDraft?: Record<string, unknown>; suggestion: { suggestedCategory: string; confidence: number; basis: string } | null; attachments: { id: string; name: string; status: string }[] };

// Flagged emails may carry instructions or a card number, so their content is never copied into the intake form.
const flagged = (e: Email) => e.injectionMarkers || e.panDetected || !!e.malwareDetected;

export function Emails() {
  const q = useAsync(() => api<Email[]>('GET', '/v1/emails'), []);
  const toast = useToast();
  const [demoKey, setDemoKey] = useState<ScenarioKey>('normal');
  // Demo only: posts a sample email through the normal triage route, so it is screened like a real one.
  const addSample = async () => {
    try {
      const t = await freeSample(await fetchSamples());
      if (!t) { toast('No sample transaction is free to use. Reset the demo data.', 'error'); return; }
      await api('POST', '/v1/emails', sampleEmail(demoKey, t));
      toast('Sample email added to triage');
      q.reload();
    } catch (e) { toast((e as Error).message, 'error'); }
  };
  const [linkIds, setLinkIds] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const link = async (emailId: string) => {
    const caseId = (linkIds[emailId] ?? '').trim();
    if (!caseId) return;
    setBusy(emailId);
    try {
      await api('POST', `/v1/emails/${encodeURIComponent(emailId)}/link`, { caseId });
      toast(`Linked ${emailId} to ${caseId}`);
      q.reload();
    } catch (e) {
      toast((e as ApiError).message, 'error');
    } finally { setBusy(null); }
  };
  return (
    <section aria-labelledby="e-title">
      <div className="page-head">
        <h1 id="e-title">Email intake</h1>
        <span className="small muted">Email is data only. It can suggest a category or missing fields; it cannot file, change a case or send a message.</span>
        <span className="spacer" /><button onClick={q.reload}>Refresh</button>
        {DEMO_TOOLS && (
          <>
            <label className="small" htmlFor="demo-sample">Sample <select id="demo-sample" value={demoKey} onChange={(e) => setDemoKey(e.target.value as ScenarioKey)}>{(Object.keys(SCENARIOS) as ScenarioKey[]).map((k) => <option key={k} value={k}>{SCENARIOS[k].label}</option>)}</select></label>
            <button type="button" onClick={() => void addSample()}>Fill synthetic data: add sample email</button>
          </>
        )}
      </div>
      {q.loading && !q.data ? <Loading what="Loading triaged email" /> : q.error ? <ErrorState error={q.error} retry={q.reload} /> : (q.data ?? []).length === 0 ? <Empty>No triaged email.</Empty> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Email</th><th>Flags</th><th>Missing fields</th><th className="hide-sm">Suggestion (data)</th><th className="hide-sm">Attachments</th><th>Case link</th></tr></thead>
            <tbody>
              {q.data!.map((e) => (
                <tr key={e.id}>
                  <td className="mono">{e.id}<div className="small muted" style={{ fontFamily: 'var(--sans)' }}>{e.subject}</div></td>
                  <td className="small">
                    {e.injectionMarkers && <div><span className="chip risk-at_risk">▲ Instruction-like text</span></div>}
                    {e.panDetected && <div><span className="chip risk-overdue">■ Card number redacted</span></div>}
                    {e.malwareDetected && <div><span className="chip risk-overdue">■ Malware blocked</span></div>}
                    {!e.injectionMarkers && !e.panDetected && !e.malwareDetected && <span className="muted">None</span>}
                  </td>
                  <td className="small">{e.missingFields.length ? e.missingFields.join(', ') : 'Complete'}</td>
                  <td className="hide-sm small">{e.suggestion ? <>{label(e.suggestion.suggestedCategory)} · {(e.suggestion.confidence * 100).toFixed(0)}%<p className="basis"><strong>Basis:</strong> {e.suggestion.basis}</p></> : <span className="muted">No model suggestion</span>}</td>
                  <td className="hide-sm small">{e.attachments.length ? e.attachments.map((a) => `${a.name} (${a.status.replace(/_/g, ' ')})`).join(', ') : 'None'}</td>
                  <td className="small">
                    {e.linkedCaseId ? (
                      <a className="mono" href={`#/case/${encodeURIComponent(e.linkedCaseId)}`}>{e.linkedCaseId}</a>
                    ) : (
                      <div className="row">
                        <label htmlFor={`lnk-${e.id}`} className="sr-only">Case ID for {e.id}</label>
                        <input id={`lnk-${e.id}`} value={linkIds[e.id] ?? ''} onChange={(ev) => setLinkIds((p) => ({ ...p, [e.id]: ev.target.value }))} placeholder="Case ID…" style={{ width: 130 }} />
                        <button disabled={busy === e.id || !(linkIds[e.id] ?? '').trim()} onClick={() => void link(e.id)}>Link</button>
                        {e.prefillDraft && (flagged(e)
                          ? <span className="small muted">Not prefilled: flagged content. Enter the dispute manually.</span>
                          : <button type="button" onClick={() => { sessionStorage.setItem('rw.emailPrefill', JSON.stringify(e.prefillDraft)); location.hash = '#/intake'; window.dispatchEvent(new CustomEvent('rw:prefill')) }}>Autofill and proceed</button>)}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
