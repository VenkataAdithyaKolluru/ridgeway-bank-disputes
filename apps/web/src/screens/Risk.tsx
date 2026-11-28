import { useState } from 'react';
import { ApiError, api, type DisputeCase, type Me } from '../api';
import { Empty, ErrorState, Loading, RiskChip, Stat, StatusChip, useAsync, useToast, when } from '../ui';
import { Icon } from '../icons';

const QUEUES = ['disputes-a', 'disputes-b'];

type RiskCase = DisputeCase & { queueRecommendation?: { suggestedQueue: string | null; reason: string } | null };

export function Risk({ me }: { me: Me }) {
  const q = useAsync(() => api<RiskCase[]>('GET', '/v1/disputes?view=at_risk'), []);
  const n = useAsync(() => api<{ id: string; at: string; reason: string; case_id: string | null }[]>('GET', '/v1/notifications'), []);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [handoffNotes, setHandoffNotes] = useState<Record<string, string>>({});
  const reassign = async (id: string, queue: string) => {
    setBusy(id);
    try { await api('POST', `/v1/disputes/${encodeURIComponent(id)}/commands`, { type: 'Reassign', queue, ...(handoffNotes[id]?.trim() ? { note: handoffNotes[id]!.trim() } : {}) }); toast(`Moved to ${queue}`); q.reload(); } catch (e) { toast((e as ApiError).message, 'error'); } finally { setBusy(null); }
  };
  return (
    <section aria-labelledby="r-title">
      <div className="page-head">
        <div><h1 id="r-title">Deadline risk</h1><span className="sub">All channels, sorted by hours to the latest safe filing time</span></div>
        <span className="spacer" />
        <button onClick={() => { q.reload(); n.reload(); }}><Icon name="refresh" size={16} />Refresh</button>
      </div>
      {q.data && (
        <div className="stats">
          <Stat icon="alert" label="Past safe filing" tone={q.data.some((c) => c.risk.level === 'overdue') ? 'danger' : undefined} value={q.data.filter((c) => c.risk.level === 'overdue').length} note="Escalate now" />
          <Stat icon="clock" label="At risk" tone={q.data.some((c) => c.risk.level === 'at_risk') ? 'warn' : undefined} value={q.data.filter((c) => c.risk.level === 'at_risk').length} note="Inside the at-risk window" />
          <Stat icon="users" label="Escalated" value={q.data.filter((c) => c.escalated).length} note="Raised to a lead" />
          <Stat icon="inbox" label="Notices" value={n.data?.length ?? '—'} note="Timeouts and escalations" />
        </div>
      )}
      {q.loading && !q.data ? <Loading what="Loading cases at risk" /> : q.error ? <ErrorState error={q.error} retry={q.reload} /> : (q.data ?? []).length === 0 ? (
        <Empty icon="checkCircle">No cases are inside the at-risk window. Every open case can still be filed before its safe filing time.</Empty>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Cases at deadline risk</caption>
            <thead><tr><th>Case</th><th>Risk</th><th>Waiting at</th><th className="hide-sm">Channel</th><th className="hide-sm">Network deadline</th><th>Queue</th></tr></thead>
            <tbody>
              {q.data!.map((c) => (
                <tr key={c.id}>
                  <td><a className="mono" href={`#/case/${encodeURIComponent(c.id)}`}>{c.id}</a>{c.escalated && <div className="small" style={{ color: 'var(--danger)' }}>Escalated</div>}</td>
                  <td><RiskChip risk={c.risk} /></td>
                  <td><StatusChip status={c.status} /></td>
                  <td className="hide-sm">{c.intake.channel}</td>
                  <td className="hide-sm small">{when(c.deadlines.networkDeadline)}</td>
                  <td>
                    <div className="row">
                      <label className="sr-only" htmlFor={`rq-${c.id}`}>Reassign {c.id}</label>
                      <select id={`rq-${c.id}`} value={c.queue} disabled={busy === c.id || !me.roles.includes('lead')} onChange={(e) => void reassign(c.id, e.target.value)}>
                        {QUEUES.map((x) => <option key={x} value={x}>{x}</option>)}
                      </select>
                      {me.roles.includes('lead') && (
                        <>
                          <label className="sr-only" htmlFor={`rn-${c.id}`}>Hand-off note for {c.id}</label>
                          <input id={`rn-${c.id}`} value={handoffNotes[c.id] ?? ''} onChange={(e) => setHandoffNotes((n) => ({ ...n, [c.id]: e.target.value }))} placeholder="Hand-off note (optional)" maxLength={500} style={{ minWidth: 160 }} />
                        </>
                      )}
                      {c.queueRecommendation?.suggestedQueue && me.roles.includes('lead') && (
                        <button disabled={busy === c.id} title={c.queueRecommendation.reason} onClick={() => void reassign(c.id, c.queueRecommendation!.suggestedQueue!)}>Move → {c.queueRecommendation.suggestedQueue}</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <section className="panel" style={{ marginTop: 24 }} aria-labelledby="n-title">
        <h3 id="n-title">Escalations and notices</h3>
        {n.loading && !n.data ? <Loading /> : n.error ? <ErrorState error={n.error} retry={n.reload} /> : (n.data ?? []).length === 0 ? <p className="muted small">No notices.</p> : (
          <ul className="small" style={{ margin: 0, paddingLeft: 16 }}>{n.data!.slice(0, 50).map((x) => <li key={x.id}>{when(x.at)} · {x.case_id ? <a className="mono" href={`#/case/${encodeURIComponent(x.case_id)}`}>{x.case_id}</a> : 'platform'} · {x.reason}</li>)}</ul>
        )}
      </section>
    </section>
  );
}
