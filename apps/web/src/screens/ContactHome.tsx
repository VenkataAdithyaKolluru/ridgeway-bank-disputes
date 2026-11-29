import { api, type DisputeCase, type Me } from '../api';
import { Empty, ErrorState, Loading, statusText, useAsync, when } from '../ui';
import { DETAIL_LABEL, isFlagged, type EmailRow } from './ContactEmails';

// Contact agent dashboard: what needs action now, and the agent's own recent disputes.
// What the platform found, and what the agent does about it. These emails are never raised from here.
function flagAdvice(e: EmailRow): { tag: string; tone: string; found: string; action: string } {
  if (e.panDetected) return { tag: 'Card number redacted', tone: 'risk-overdue', found: 'Customer included a full card number.', action: 'Do not copy it anywhere. Ask the customer to resend without card details, and notify an analyst.' };
  if (e.injectionMarkers) return { tag: 'Instruction-like text', tone: 'risk-at_risk', found: 'Email contains instructions aimed at the AI/system.', action: 'Text is quarantined and ignored. Notify an analyst to review.' };
  if (e.malwareDetected) return { tag: 'Malware blocked', tone: 'risk-overdue', found: 'An attachment failed the malware scan.', action: 'Do not open the attachment. Notify an analyst.' };
  return { tag: 'Flagged', tone: 'risk-at_risk', found: 'Held back for safety review.', action: 'Notify an analyst.' };
}
const titleOf = (e: EmailRow) => (e.subject === '[redacted]' ? `Email ${e.id}` : `${e.id} · ${e.subject}`);

export function ContactHome({ me }: { me: Me }) {
  const emails = useAsync(() => api<EmailRow[]>('GET', '/v1/emails'), []);
  const cases = useAsync(() => api<DisputeCase[]>('GET', '/v1/disputes?view=all'), []);

  const all = emails.data ?? [];
  const urgent = all.filter(isFlagged);
  const incomplete = all.filter((e) => !isFlagged(e) && !e.raisedCaseId && (e.missingFields?.length ?? 0) > 0);
  const ready = all.filter((e) => !isFlagged(e) && !e.raisedCaseId && (e.missingFields?.length ?? 0) === 0 && e.prefillDraft);
  const raised = all.filter((e) => !isFlagged(e) && e.raisedCaseId);
  const atRiskCases = (cases.data ?? []).filter((c) => c.risk?.level !== 'on_track');
  const mine = (cases.data ?? [])
    .filter((c) => c.touchedBy.includes(me.userId))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 10);

  return (
    <section aria-labelledby="ch-title">
      <div className="page-head">
        <div>
          <h1 id="ch-title">Email Triage &amp; Intake Dashboard</h1>
          <span className="sub">Total dispute emails, urgency breakdown, and approaching deadlines.</span>
        </div>
        <div className="row">
          <a className="button" href="#/emails">Email intake</a>
          <a className="button primary" href="#/intake">Manual intake</a>
        </div>
      </div>

      <div className="stats" aria-label="Email triage summary" style={{ marginBottom: 'var(--s4)' }}>
        <div className="stat"><span className="small muted">Total dispute emails</span><strong>{all.length}</strong><span className="small muted">{ready.length} ready · {incomplete.length} incomplete</span></div>
        <div className="stat"><span className="small muted">Urgent / flagged</span><strong style={{ color: urgent.length ? 'var(--danger)' : undefined }}>{urgent.length}</strong><span className="small muted">PAN, malware, or injection</span></div>
        <div className="stat"><span className="small muted">Approaching deadlines</span><strong style={{ color: atRiskCases.length ? 'var(--warning)' : undefined }}>{atRiskCases.length}</strong><span className="small muted">At-risk or overdue cases</span></div>
        <div className="stat"><span className="small muted">Already raised</span><strong>{raised.length}</strong><span className="small muted">Moved to Stage 2</span></div>
      </div>

      <section className="panel" aria-labelledby="urgent">
        <h3 id="urgent">Urgent: flagged emails ({urgent.length})</h3>
        <p className="small muted">The platform held these emails back. They are not used for disputes. Each one needs the action shown.</p>
        {emails.loading && !emails.data ? <Loading /> : emails.error ? <ErrorState error={emails.error} retry={emails.reload} /> : urgent.length === 0 ? <Empty>No urgent emails.</Empty> : (
          <ul className="flagged-list">
            {urgent.map((e) => {
              const advice = flagAdvice(e);
              return (
                <li key={e.id} className="flagged-item">
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <strong className="mono" style={{ fontSize: 13 }}>{titleOf(e)}</strong>
                    <span className={`chip ${advice.tone}`}>{advice.tag}</span>
                  </div>
                  <div className="small">{advice.found}</div>
                  <div className="small" style={{ color: 'var(--danger)', fontWeight: 500 }}>Action: {advice.action}</div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <div className="grid3" style={{ marginBottom: 'var(--s4)' }}>
        <section className="panel"><h3>Ready to autofill</h3><p className="stat-value">{ready.length}</p><a href="#/emails">Open Email intake</a></section>
        <section className="panel"><h3>Needs details</h3><p className="stat-value">{incomplete.length}</p><span className="small muted">Enter these by hand.</span></section>
        <section className="panel"><h3>Already raised</h3><p className="stat-value">{raised.length}</p><span className="small muted">Left out of Email intake.</span></section>
      </div>

      {incomplete.length > 0 && (
        <section className="panel" aria-labelledby="inc">
          <h3 id="inc">Emails that need details by hand</h3>
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {incomplete.map((e) => (
              <li key={e.id} style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                <strong>{e.subject}</strong>
                <div className="small muted">You enter: {e.missingFields.map((k) => DETAIL_LABEL[k] ?? k).join(', ')}</div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="panel" aria-labelledby="mine">
        <h3 id="mine">My recent disputes</h3>
        {cases.loading && !cases.data ? <Loading /> : cases.error ? <ErrorState error={cases.error} retry={cases.reload} /> : mine.length === 0 ? <Empty>You have not raised any disputes yet.</Empty> : (
          <div className="table-wrap" style={{ border: 0 }}>
            <table>
              <caption className="sr-only">Disputes you raised, newest first</caption>
              <thead><tr><th scope="col">Case</th><th scope="col">Raised</th><th scope="col">Status</th></tr></thead>
              <tbody>
                {mine.map((c) => (
                  <tr key={c.id}>
                    <td><a className="mono" href={`#/case/${encodeURIComponent(c.id)}`}>{c.id}</a></td>
                    <td className="small">{when(c.createdAt)}</td>
                    <td>{statusText(c.status)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}
