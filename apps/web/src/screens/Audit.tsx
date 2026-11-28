import { useState } from 'react';
import { api } from '../api';
import { Empty, ErrorState, Loading, label, useAsync, when } from '../ui';

type Out = { letter_id: string; case_id: string; template_id: string; template_version: number; content: string; approvers: string[] };
type AuditEvent = { seq: number; at: string; caseId: string | null; actorId: string; type: string; gate: string | null; modelId: string | null; modelRole: string | null; ruleVersion: string | null };
type AuditResp = { chainBrokenAt: number | null; events: AuditEvent[]; nextBeforeSeq: number | null };

const EVENT_LABEL: Record<string, string> = {
  'case.created': 'Dispute raised',
  'gate.confirmed': 'Gate confirmed',
  'gate.rejected': 'Gate rejected',
  'agent.model_call': 'Model suggestion',
  'evidence.attached': 'Evidence attached',
  'command.rejected': 'Action refused',
  'filing.batch_proposed': 'Batch proposed',
  'filing.batch_submitted': 'Batch submitted',
  'network.outcome': 'Network outcome',
  'letter.requested': 'Letter requested',
  'letter.sent': 'Letter sent',
  'fraud.handoff_packet': 'Fraud handoff',
  'admin.change_requested': 'Change requested',
};
const eventName = (type: string) => EVENT_LABEL[type] ?? label(type);
// Stub model identifiers come from the test provider. Say so, so nobody reads them as a live model.
const modelName = (id: string) => (id.startsWith('stub:') ? 'Test model (stub)' : id);

export function Audit() {
  const o = useAsync(() => api<Out[]>('GET', '/v1/outbox'), []);
  const [caseInput, setCaseInput] = useState('');
  const [caseFilter, setCaseFilter] = useState('');
  const a = useAsync(() => api<AuditResp>('GET', `/v1/audit${caseFilter ? `?caseId=${encodeURIComponent(caseFilter)}` : ''}`), [caseFilter]);
  // Older pages are appended in ascending seq order, ahead of the newest page the first request returned.
  const [older, setOlder] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<number | null | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [openLetter, setOpenLetter] = useState<string | null>(null);
  const nextCursor = cursor !== undefined ? cursor : (a.data?.nextBeforeSeq ?? null);
  const applyFilter = (e: React.FormEvent) => {
    e.preventDefault();
    setOlder([]); setCursor(undefined); setOlderError(null);
    setCaseFilter(caseInput.trim());
  };
  const loadOlder = async () => {
    if (!nextCursor) return;
    setLoadingOlder(true); setOlderError(null);
    try {
      const page = await api<AuditResp>('GET', `/v1/audit?beforeSeq=${nextCursor}${caseFilter ? `&caseId=${encodeURIComponent(caseFilter)}` : ''}`);
      setOlder((prev) => [...page.events, ...prev]);
      setCursor(page.nextBeforeSeq);
    } catch (e) {
      setOlderError(e instanceof Error ? e.message : 'The older events could not be loaded.');
    } finally { setLoadingOlder(false); }
  };
  const events = a.data ? [...older, ...a.data.events] : [];
  return (
    <section aria-labelledby="au-title">
      <div className="page-head"><h1 id="au-title">Letters and audit</h1></div>
      <section className="panel" aria-labelledby="lt">
        <h3 id="lt">Letters sent</h3>
        {o.loading && !o.data ? <Loading /> : o.error ? <ErrorState error={o.error} retry={o.reload} /> : (o.data ?? []).length === 0 ? <Empty>No letters have been sent.</Empty> : (
          <div className="table-wrap" style={{ border: 0 }}>
            <table>
              <caption className="sr-only">Customer letters sent and their approvers</caption>
              <thead><tr><th>Letter</th><th>Case</th><th>Template</th><th>Approved by</th><th>Text</th></tr></thead>
              <tbody>
                {o.data!.map((l) => (
                  <tr key={l.letter_id}>
                    <td className="mono">{l.letter_id}</td><td className="mono">{l.case_id}</td><td className="mono">{l.template_id}@{l.template_version}</td><td>{l.approvers.join(', ')}</td>
                    <td>
                      <button type="button" className="ghost small" aria-expanded={openLetter === l.letter_id} onClick={() => setOpenLetter(openLetter === l.letter_id ? null : l.letter_id)}>{openLetter === l.letter_id ? 'Hide' : 'View'}</button>
                      {openLetter === l.letter_id && <pre className="small" style={{ whiteSpace: 'pre-wrap', maxWidth: 480, marginTop: 6 }}>{l.content}</pre>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="panel" aria-labelledby="ev">
        <h3 id="ev">Audit trail</h3>
        <form onSubmit={applyFilter} className="row" role="search" aria-label="Filter the audit trail" style={{ marginBottom: 10, alignItems: 'end' }}>
          <div className="field" style={{ marginBottom: 0 }}>
            <label htmlFor="au-case">Case reference</label>
            <input id="au-case" value={caseInput} onChange={(e) => setCaseInput(e.target.value)} placeholder="D-… (leave empty for all cases)" autoComplete="off" />
          </div>
          <button type="submit">Filter</button>
          {caseFilter && <button type="button" className="ghost" onClick={() => { setCaseInput(''); setOlder([]); setCursor(undefined); setCaseFilter(''); }}>Clear</button>}
        </form>
        {a.loading && !a.data ? <Loading /> : a.error ? <ErrorState error={a.error} retry={a.reload} /> : (
          <>
            <p className={`notice ${a.data!.chainBrokenAt === null ? '' : 'block'}`} role="status">{a.data!.chainBrokenAt === null ? 'Hash chain verified: no record has been altered or removed.' : `Hash chain broken at record ${a.data!.chainBrokenAt}. Escalate to the platform owner before relying on this trail.`}</p>
            {events.length === 0 ? <Empty>No events{caseFilter ? ` for ${caseFilter}` : ''}.</Empty> : (
              <div className="table-wrap" style={{ border: 0, maxHeight: 480 }}>
                <table>
                  <caption className="sr-only">Audit events, newest first</caption>
                  <thead><tr><th scope="col">#</th><th scope="col">When</th><th scope="col">Event</th><th scope="col">Gate</th><th scope="col">Case</th><th scope="col">By</th><th scope="col" className="hide-sm">Model</th><th scope="col" className="hide-sm">Rules</th></tr></thead>
                  <tbody>
                    {[...events].reverse().map((e) => (
                      <tr key={e.seq}><td className="num">{e.seq}</td><td className="small">{when(e.at)}</td><td>{eventName(e.type)}</td><td className="gate">{e.gate ?? ''}</td><td className="mono">{e.caseId ?? ''}</td><td className="mono">{e.actorId}</td><td className="hide-sm small">{e.modelId ? `${modelName(e.modelId)} (${e.modelRole})` : ''}</td><td className="hide-sm small">{e.ruleVersion ?? ''}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="row" style={{ marginTop: 10, justifyContent: 'space-between', alignItems: 'center' }}>
              <span className="small muted">Showing {events.length} events{nextCursor ? ', older events available' : ', the full trail'}.</span>
              {nextCursor && <button onClick={() => void loadOlder()} disabled={loadingOlder}>{loadingOlder ? 'Loading…' : 'Load older events'}</button>}
            </div>
            {olderError && <p className="notice block small" role="alert">{olderError}</p>}
          </>
        )}
      </section>
    </section>
  );
}
