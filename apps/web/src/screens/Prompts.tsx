import { useState } from 'react';
import { ApiError, api, type Me } from '../api';
import { ErrorState, Loading, useAsync, useToast, when } from '../ui';

type Prompt = { id: string; promptId: string; kind: 'system' | 'instruction'; teamQueue: string | null; version: number; text: string; author: string; reviewer: string | null; status: string; effectiveFrom: string | null; evalResult: { passed: boolean; failures: string[] } | null };

// FR-10 and spec 9.4: analysts propose wording preferences for their team queue; a lead approves
// after the evaluation passes. System prompts, the Critic prompt and templates are not editable here.
export function Prompts({ me }: { me: Me }) {
  const q = useAsync(() => api<Prompt[]>('GET', '/v1/prompts'), []);
  const toast = useToast();
  const [promptId, setPromptId] = useState('categoriser');
  const [queue, setQueue] = useState(me.queues[0] ?? '');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast(ok); q.reload(); } catch (e) { toast((e as ApiError).message, 'error'); } finally { setBusy(false); }
  };
  const isLead = me.roles.includes('lead');
  const enabled = me.environment.promptRefinement ?? true;
  const rows = (q.data ?? []).filter((p) => p.kind === 'instruction');
  const systemRows = (q.data ?? []).filter((p) => p.kind === 'system' && p.status === 'active');
  return (
    <section aria-labelledby="p-title">
      <div className="page-head"><h1 id="p-title">Prompt preferences</h1><span className="small muted">Wording preferences only. Guardrails, policy rules and templates cannot be changed here.</span></div>
      {!enabled && <p className="notice warn small">Prompt refinement is off (<code>FEATURE_PROMPT_REFINEMENT=false</code>). Enable it in environment configuration to submit team wording proposals.</p>}
      {me.roles.includes('analyst') && (
        <form className="panel" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api('POST', '/v1/prompts/instruction-proposals', { promptId, text, teamQueue: queue }); setText(''); }, 'Proposal evaluated'); }}>
          <h3>Propose a change</h3>
          <div className="grid3">
            <div className="field"><label htmlFor="pid">Agent</label><select id="pid" value={promptId} onChange={(e) => setPromptId(e.target.value)}>{Object.entries({ categoriser: 'Categoriser', evidence: 'Evidence assistant', drafting: 'Letter drafting', email_triage: 'Email triage' }).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></div>
            <div className="field"><label htmlFor="pq">Team queue</label><select id="pq" value={queue} onChange={(e) => setQueue(e.target.value)}>{me.queues.map((x) => <option key={x}>{x}</option>)}</select></div>
          </div>
          <div className="field"><label htmlFor="ptext">Preference</label><textarea id="ptext" value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} disabled={!enabled} /></div>
          <button className="primary" disabled={busy || !enabled || text.trim().length < 10}>Run evaluation and propose</button>
        </form>
      )}
      {q.loading && !q.data ? <Loading /> : q.error ? <ErrorState error={q.error} retry={q.reload} /> : (
        <>
          <div className="table-wrap"><table>
            <thead><tr><th>Version</th><th>Text</th><th>Status</th><th>Evaluation</th><th></th></tr></thead>
            <tbody>{rows.map((p) => (
              <tr key={p.id}>
                <td className="mono">{p.id}</td>
                <td className="small">{p.text}<div className="muted">by {p.author}{p.reviewer ? `, approved by ${p.reviewer}` : ''}{p.effectiveFrom ? ` · ${when(p.effectiveFrom)}` : ''}</div></td>
                <td className="small">{p.status.replace(/_/g, ' ')}</td>
                <td className="small">{p.evalResult ? (p.evalResult.passed ? '✓ Passed' : `✕ ${p.evalResult.failures.join('; ')}`) : '—'}</td>
                <td>{isLead && p.status === 'eval_passed' && p.author !== me.userId && <button disabled={busy} onClick={() => void run(() => api('POST', `/v1/prompts/${encodeURIComponent(p.id)}/approve`), 'Activated for the team queue')}>Approve</button>}
                  {isLead && p.status === 'active' && p.teamQueue && <button disabled={busy} onClick={() => void run(() => api('POST', `/v1/prompts/${encodeURIComponent(p.id)}/rollback`), 'Rolled back')}>Roll back</button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
          {systemRows.length > 0 && (
            <section className="panel" aria-labelledby="sys-p" style={{ marginTop: 16 }}>
              <h3 id="sys-p">Active system guardrails (read-only · AI governance only)</h3>
              <dl className="facts">{systemRows.map((s) => <span key={s.id} style={{ display: 'contents' }}><dt className="mono">{s.promptId} · v{s.version}</dt><dd className="small muted">{s.text}</dd></span>)}</dl>
            </section>
          )}
        </>
      )}
    </section>
  );
}
