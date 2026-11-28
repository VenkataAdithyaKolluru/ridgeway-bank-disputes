import { api } from '../api';
import { Empty, ErrorState, Loading, useAsync } from '../ui';

// Contact agents' email screen. Lists only emails that can still be raised as a dispute.
// Flagged emails are urgent and appear on the dashboard. Emails already raised are left out.
export type EmailRow = {
  id: string; subject: string; injectionMarkers: boolean; panDetected: boolean; malwareDetected?: boolean;
  missingFields: string[]; raisedCaseId?: string | null;
  prefillDraft?: { customerRef?: string; cardToken?: string; transactionId?: string; transactionDate?: string; amountMinor?: number; customerStatement?: string; matchNote?: string } | null;
};

export const isFlagged = (e: EmailRow) => e.injectionMarkers || e.panDetected || !!e.malwareDetected;

// Plain names for the details an email can supply, as the form shows them.
export const DETAIL_LABEL: Record<string, string> = {
  customerRef: 'Customer reference', cardToken: 'Card token', transactionId: 'Transaction reference',
  transactionDate: 'Transaction date', amountMinor: 'Disputed amount', customerStatement: 'What the customer says',
};
const ALL_DETAILS = Object.keys(DETAIL_LABEL);
/** Which details the autofill will fill, and which the agent must enter. */
export function autofillSummary(e: EmailRow): { fills: string[]; enter: string[] } {
  const missing = new Set(e.missingFields ?? []);
  const fills = ALL_DETAILS.filter((k) => !missing.has(k) && (e.prefillDraft as Record<string, unknown> | null)?.[k] !== undefined).map((k) => DETAIL_LABEL[k]!);
  const enter = ALL_DETAILS.filter((k) => missing.has(k) || (e.prefillDraft as Record<string, unknown> | null)?.[k] === undefined).map((k) => DETAIL_LABEL[k]!);
  return { fills, enter };
}

export function ContactEmails() {
  const emails = useAsync(() => api<EmailRow[]>('GET', '/v1/emails'), []);

  const autofill = (e: EmailRow) => {
    if (!e.prefillDraft) return;
    sessionStorage.setItem('rw.emailPrefill', JSON.stringify(e.prefillDraft));
    location.hash = '#/intake';
    window.dispatchEvent(new CustomEvent('rw:prefill'));
  };

  const rows = (emails.data ?? []).filter((e) => !isFlagged(e) && !e.raisedCaseId);

  return (
    <section aria-labelledby="ce-title">
      <div className="page-head">
        <div>
          <h1 id="ce-title">Email intake</h1>
          <span className="sub">Choose an email to fill the dispute form, check it, and raise the dispute.</span>
        </div>
      </div>
      <section className="panel">
        {emails.loading && !emails.data ? <Loading what="Loading emails" /> : emails.error ? <ErrorState error={emails.error} retry={emails.reload} /> : rows.length === 0 ? <Empty>No emails are waiting to be raised.</Empty> : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {rows.map((e) => {
              const { fills, enter } = autofillSummary(e);
              return (
                <li key={e.id} className="row" style={{ justifyContent: 'space-between', alignItems: 'center', padding: '12px 0', borderBottom: '1px solid var(--border)' }}>
                  <div>
                    <strong>{e.subject}</strong>
                    <div className="small">Autofill fills: <span className="muted">{fills.length ? fills.join(', ') : 'nothing'}</span></div>
                    <div className="small">You enter: <span className="muted">{enter.length ? enter.join(', ') : 'nothing, the email is complete'}</span></div>
                    {e.prefillDraft?.matchNote && <div className="small muted">{e.prefillDraft.matchNote}</div>}
                  </div>
                  {e.prefillDraft && <button type="button" className="primary" onClick={() => autofill(e)}>Autofill and proceed</button>}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </section>
  );
}
