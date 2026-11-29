import { useState } from 'react';
import { ApiError, api, download, type Me } from '../api';
import { Empty, ErrorState, Loading, ProcessSteps, Stat, inr, useAsync, useShortcuts, useToast, when } from '../ui';
import { Icon } from '../icons';

type Item = { caseId: string; reasonCode: string; ruleVersion: string; amountMinor: number; stage: string; latestSafeFiling: string; preparedBy: string; criticVerdict: 'pass' | 'pass_with_flags' | 'block'; decision: 'pending' | 'approved' | 'rejected'; decidedBy: string | null };
type Batch = { id: string; network: string; businessDate: string; cutoffAt: string; revision: number; status: 'proposed' | 'submitted'; preparedBy: string; items: Item[]; submittedAt: string | null; fileKey: string | null; diff: { added: string[]; removed: string[] } };
type Readiness = { network: string; cutoffAt: string; readyForBatch: number; blockedMissingEvidence: { caseId: string; status: string; latestSafeFiling: string }[]; awaitingTempCredit: number; awaitingCategory: number };

const verdictText = { pass: '✓ Passed', pass_with_flags: '! Flags', block: '✕ Blocked' } as const;
const decisionText = { pending: '○ Pending', approved: '✓ Approved', rejected: '✕ Rejected' } as const;

export function Batch({ me }: { me: Me }) {
  const [network, setNetwork] = useState<'NETWORK_A' | 'NETWORK_B'>('NETWORK_A');
  const q = useAsync(() => api<Batch[]>('GET', '/v1/batches'), []);
  const rd = useAsync(() => api<Readiness>('GET', `/v1/batches/readiness?network=${network}`), [network]);
  const rdA = useAsync(() => api<Readiness>('GET', '/v1/batches/readiness?network=NETWORK_A'), []);
  const rdB = useAsync(() => api<Readiness>('GET', '/v1/batches/readiness?network=NETWORK_B'), []);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [csv, setCsv] = useState('');
  const approver = me.roles.includes('approver');
  // Newest first: business date, then the supplementary suffix (-S2, -S3), so a same-day second batch is shown.
  const batch = (q.data ?? []).filter((b) => b.network === network).sort((a, b) => b.businessDate.localeCompare(a.businessDate) || b.id.length - a.id.length || b.id.localeCompare(a.id))[0];
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast(ok); q.reload(); rd.reload(); rdA.reload(); rdB.reload(); } catch (e) { toast((e as ApiError).message, 'error'); } finally { setBusy(false); }
  };
  const decide = (caseId: string, decision: 'approved' | 'rejected') => run(() => api('POST', `/v1/batches/${batch!.id}/decisions`, { type: 'DecideItem', caseId, decision }), `Item ${decision}`);
  const approveAll = () => batch?.status === 'proposed' && run(() => api('POST', `/v1/batches/${batch.id}/decisions`, { type: 'ApproveAllPassed' }), 'All Critic-passed items approved');
  useShortcuts(approver && batch?.status === 'proposed' ? { 'Shift+A': () => void approveAll() } : {});
  const approved = batch?.items.filter((i) => i.decision === 'approved').length ?? 0;

  return (
    <section aria-labelledby="b-title">
      <div className="page-head">
        <div><h1 id="b-title">Filing batch</h1><span className="sub">Stage 3/4 · daily bulk file for the network portal</span></div>
        <div className="row" role="tablist" aria-label="Network">
          {(['NETWORK_A', 'NETWORK_B'] as const).map((n) => {
            const ready = n === 'NETWORK_A' ? rdA.data?.readyForBatch : rdB.data?.readyForBatch;
            return <button key={n} role="tab" aria-selected={network === n} className={network === n ? 'primary' : ''} onClick={() => setNetwork(n)}>{n}{typeof ready === 'number' && ready > 0 ? ` (${ready})` : ''}</button>;
          })}
        </div>
        <span className="spacer" />
        <button disabled={busy} onClick={() => void run(() => api('POST', '/v1/batches/propose', { network }), 'Batch prepared from queued cases')}><Icon name="refresh" size={16} />Prepare or refresh batch</button>
      </div>
      <ProcessSteps
        label="Filing batch steps"
        steps={[
          { key: 'prepare', label: 'Prepare batch', state: batch ? 'done' : 'current', owner: 'a lead or approver' },
          { key: 'approve', label: 'Approve items', state: !batch ? 'todo' : batch.status === 'submitted' ? 'done' : 'current', owner: 'an approver other than the preparer', unlockedBy: 'Prepare batch' },
          { key: 'submit', label: 'Submit bulk file', state: batch?.status === 'submitted' ? 'done' : batch && approved > 0 ? 'current' : 'todo', owner: 'an approver', unlockedBy: 'Approve items' },
        ]}
      />
      <p className="small muted" style={{ marginBottom: 12 }}>No network filing API exists. The approved batch is written as a bulk file for the daily upload, and a person uploads it through the network portal.</p>
      {rd.data && (
        <div className="panel small" style={{ marginBottom: 16 }}>
          <strong>Pre-cutoff pipeline readiness ({network}):</strong>{' '}
          <span>{rd.data.readyForBatch} ready for filing</span> ·{' '}
          <span>{rd.data.blockedMissingEvidence.length} awaiting evidence</span> ·{' '}
          <span>{rd.data.awaitingTempCredit} awaiting temporary credit</span> ·{' '}
          <span>{rd.data.awaitingCategory} in reason code review</span>
        </div>
      )}
      {q.loading && !q.data ? <Loading what="Loading batches" /> : q.error ? <ErrorState error={q.error} retry={q.reload} /> : !batch ? (
        <Empty>No batch for {network} yet. Prepare one to collect cases ready for filing.</Empty>
      ) : (
        <>
          <div className="stats">
            <Stat icon="layers" label="Items" value={batch.items.length} note={`Revision ${batch.revision}`} />
            <Stat icon="checkCircle" label="Approved" value={approved} note="Will be written to the file" />
            <Stat icon="clock" label="Pending" tone={batch.items.some((i) => i.decision === 'pending') ? 'warn' : undefined} value={batch.items.filter((i) => i.decision === 'pending').length} note="Roll to the next batch if not decided" />
            <Stat icon="alert" label="Cut-off" value={<span style={{ fontSize: 18 }}>{when(batch.cutoffAt)}</span>} note={batch.status === 'submitted' ? 'Submitted' : 'Daily upload'} />
          </div>
          <div className="panel">
            <div className="row">
              <strong className="mono">{batch.id}</strong>
              <span className="chip">{batch.status === 'submitted' ? '✓ Submitted' : `Revision ${batch.revision}`}</span>
              <span className="small">Cut-off {when(batch.cutoffAt)}</span>
              <span className="small muted">Prepared by {batch.preparedBy}</span>
              {batch.status === 'proposed' && batch.preparedBy === me.userId && <span className="small" style={{ color: 'var(--warning)' }}>You prepared this batch, so another approver must approve it.</span>}
              <span className="small">Changes since last revision: {batch.diff.added.length} added, {batch.diff.removed.length} removed</span>
            </div>
            {batch.status === 'submitted' && (
              <div style={{ marginTop: 8 }}>
                <p className="small">Staged file <span className="mono">{batch.fileKey}</span> submitted at {when(batch.submittedAt!)}. Download it and upload it through the network portal before the cut-off.</p>
                <button type="button" onClick={() => void download(`/v1/batches/${encodeURIComponent(batch.id)}/file`, `${batch.id}.csv`).catch((e: Error) => toast(e.message))}>Download bulk file</button>
                <p className="small muted" style={{ marginTop: 6 }}>Cases raised after this submission join the next business day's batch.</p>
              </div>
            )}
          </div>
          {batch.items.length === 0 ? <Empty>The batch has no items.</Empty> : (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Filing items for {batch.id}</caption>
                <thead><tr><th>Case</th><th>Change</th><th>Code</th><th className="num">Amount</th><th className="hide-sm">Safe filing by</th><th>Critic</th><th>Decision</th><th>Action</th></tr></thead>
                <tbody>
                  {batch.items.map((i) => (
                    <tr key={i.caseId}>
                      <td><a className="mono" href={`#/case/${encodeURIComponent(i.caseId)}`}>{i.caseId}</a><div className="small muted">{i.stage.replace('_', '-')} · Prepared by {i.preparedBy}</div></td>
                      <td className="small">{batch.diff.added.includes(i.caseId) ? '+ New' : 'Unchanged'}</td>
                      <td className="mono">{i.reasonCode}<div className="small muted">{i.ruleVersion}</div></td>
                      <td className="num">{inr(i.amountMinor)}</td>
                      <td className="hide-sm small">{when(i.latestSafeFiling)}</td>
                      <td><span className={`chip critic-${i.criticVerdict}`}>{verdictText[i.criticVerdict]}</span></td>
                      <td className="small">{decisionText[i.decision]}{i.decidedBy && <div className="muted">{i.decidedBy}</div>}</td>
                      <td>
                        {batch.status === 'proposed' && approver && (
                          <div className="row">
                            <button disabled={busy || i.criticVerdict === 'block' || i.decision === 'approved'} onClick={() => void decide(i.caseId, 'approved')} aria-label={`Approve ${i.caseId}`}>Approve</button>
                            <button className="danger" disabled={busy || i.decision === 'rejected'} onClick={() => void decide(i.caseId, 'rejected')} aria-label={`Reject ${i.caseId}`}>Reject</button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {batch.status === 'proposed' && approver && (
            <div className="row" style={{ marginTop: 16 }}>
              <button disabled={busy} onClick={() => void approveAll()}>Approve all Critic-passed <kbd>Shift</kbd><kbd>A</kbd></button>
              <button className="primary" disabled={busy || approved === 0} onClick={() => void run(() => api('POST', `/v1/batches/${batch.id}/submit`), 'Approved items written to the bulk file')}>Write bulk file for {approved} approved</button>
              <span className="small muted">Pending items roll to the next batch. Rejected items return to evidence review.</span>
            </div>
          )}
          {!approver && <p className="small muted" style={{ marginTop: 8 }}>Only an approver can confirm filing items.</p>}
        </>
      )}
      {approver && (
        <section className="panel" style={{ marginTop: 24 }} aria-labelledby="resp">
          <h3 id="resp">Network response file</h3>
          <p className="small muted" style={{ marginBottom: 8 }}>Paste the response file: a header row, then <span className="mono">case_ref,outcome[,rebuttal_note]</span> with outcome won, representment or lost.</p>
          <label htmlFor="csv" className="sr-only">Response file</label>
          <div className="row" style={{ marginBottom: 6 }}>
            <label className="small" htmlFor="csv-file">Or load the response file (.csv or .txt):</label>
            <input id="csv-file" type="file" accept=".csv,.txt,text/csv,text/plain" onChange={async (e) => { const f = e.target.files?.[0]; if (f) setCsv(await f.text()); e.target.value = ''; }} />
          </div>
          <textarea id="csv" value={csv} onChange={(e) => setCsv(e.target.value)} placeholder="case_ref,outcome,rebuttal_note" aria-label="Network response file contents" />
          <div className="row" style={{ marginTop: 8 }}>
            <button disabled={busy || !csv.trim()} onClick={() => void run(async () => { const r = await api<{ applied: number; rejected: string[] }>('POST', '/v1/network-responses', { csv }); setCsv(''); if (r.rejected.length) throw new ApiError(422, `${r.applied} applied; rejected: ${r.rejected.join('; ')}`); }, 'Response file applied')}>Apply response file</button>
            <button type="button" className="ghost small" onClick={() => {
              const rows = (batch?.items ?? []).filter((i) => i.decision === 'approved').map((i) => `${i.caseId},won,Accepted by merchant acquirer`);
              setCsv(['case_ref,outcome,rebuttal_note', ...(rows.length ? rows : ['D-SAMPLE-001,won,Accepted by merchant acquirer'])].join('\n'));
            }}>Input Sample Data</button>
          </div>
        </section>
      )}
    </section>
  );
}
