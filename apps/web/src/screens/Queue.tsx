import { useEffect, useMemo, useState } from 'react';
import { api, type DisputeCase, type Me } from '../api';
import { Empty, ErrorState, Loading, RiskChip, StatusChip, inr, sentence, statusText, useAsync, useShortcuts, useToast, when } from '../ui';
import { Icon } from '../icons';
import '../queue.css';

const APPROVER_GATES = ['awaiting_h2', 'awaiting_h6_checker', 'awaiting_final_letter'];
const ANALYST_ACTION = ['awaiting_h1', 'awaiting_h3', 'awaiting_h6_maker', 'awaiting_customer_info'];
const QUEUES = ['disputes-a', 'disputes-b'];
type Tab = 'all' | 'mine' | 'risk' | 'blocked';
type Sort = { key: 'deadline' | 'amount' | 'received'; dir: 1 | -1 };
const isBlocked = (c: DisputeCase) => c.categorySuggestion?.critic.verdict === 'block' || c.evidenceSuggestion?.critic.verdict === 'block';
const hoursToSafeFiling = (c: DisputeCase) => (Date.parse(c.deadlines.latestSafeFiling) - Date.now()) / 3_600_000;
const countdown = (c: DisputeCase) => {
  const h = hoursToSafeFiling(c);
  if (c.status === 'closed' || c.status === 'withdrawn') return '—';
  if (h < 0) return 'Overdue';
  return h >= 48 ? `${Math.floor(h / 24)} days` : `${Math.floor(h)} h`;
};
/** A card reference for the table: the token's tail only, never a card number. */
const cardRef = (c: DisputeCase) => `tok_…${c.intake.cardToken.slice(-6)}`;
/** The analyst who last worked the case, from its touch history. */
const lastAnalyst = (c: DisputeCase) => [...c.touchedBy].reverse().find((u) => u.startsWith('ana.') || u.startsWith('ops.agent')) ?? null;

export function Queue({ view, title, me }: { view: 'queue' | 'approvals'; title: string; me: Me }) {
  const q = useAsync(() => api<DisputeCase[]>('GET', `/v1/disputes?view=${view}`), [view]);
  // The whole visible book is needed for the fraud count and the wait for an approver.
  const all = useAsync(() => api<DisputeCase[]>('GET', '/v1/disputes?view=all'), []);
  const toast = useToast();
  const [sel, setSel] = useState(0);
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [channel, setChannel] = useState('all');
  const [urgency, setUrgency] = useState<'all' | 'under48' | 'overdue'>('all');
  const [analyst, setAnalyst] = useState('all');
  const [sort, setSort] = useState<Sort>({ key: 'deadline', dir: 1 });

  const base = (q.data ?? []).filter((c) => view === 'approvals'
    ? APPROVER_GATES.includes(c.status) && (c.status !== 'awaiting_final_letter' || c.letters.some((l) => l.status === 'awaiting_h5'))
    : true);
  const everything = all.data ?? [];
  const summary = {
    unassigned: base.filter((c) => !lastAnalyst(c)).length,
    atRisk: base.filter((c) => hoursToSafeFiling(c) < 48).length,
    awaitingInfo: everything.filter((c) => c.status === 'awaiting_customer_info').length,
    fraud: everything.filter((c) => c.status === 'handed_off_fraud').length,
  };
  const isMine = (c: DisputeCase) => {
    if (view !== 'approvals') return ANALYST_ACTION.includes(c.status);
    if (!APPROVER_GATES.includes(c.status)) return false;
    if (c.status === 'awaiting_h6_checker' && c.posting?.preparedBy === me.userId) return false;
    if (c.status === 'awaiting_final_letter') {
      const l = c.letters.find((x) => x.status === 'awaiting_h5');
      if (!l || l.approvals.includes(me.userId)) return false;
    }
    return true;
  };
  const counts = {
    all: base.length,
    mine: base.filter(isMine).length,
    risk: base.filter((c) => c.risk.level !== 'on_track').length,
    blocked: base.filter(isBlocked).length,
  };
  const waitingForApprover = everything.filter((c) => c.status === 'awaiting_h2' && view === 'queue').length;
  const statuses = [...new Set(base.map((c) => c.status))].sort();
  const channels = [...new Set(base.map((c) => c.intake.channel))].sort();
  const analysts = [...new Set(base.map(lastAnalyst).filter(Boolean) as string[])].sort();

  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return base
      .filter((c) => tab === 'all' || (tab === 'mine' && isMine(c)) || (tab === 'risk' && c.risk.level !== 'on_track') || (tab === 'blocked' && isBlocked(c)))
      .filter((c) => status === 'all' || c.status === status)
      .filter((c) => channel === 'all' || c.intake.channel === channel)
      .filter((c) => urgency === 'all' || (urgency === 'overdue' ? hoursToSafeFiling(c) < 0 : hoursToSafeFiling(c) < 48))
      .filter((c) => analyst === 'all' || lastAnalyst(c) === analyst)
      .filter((c) => !needle || [c.id, c.merchant?.tradingName, c.merchant?.descriptorOnStatement, c.categorySuggestion?.proposal.category, c.intake.channel].some((s) => (s ?? '').toLowerCase().includes(needle)))
      .sort((a, b) => sort.dir * (sort.key === 'amount' ? a.intake.amountMinor - b.intake.amountMinor : sort.key === 'received' ? Date.parse(a.intake.receivedAt) - Date.parse(b.intake.receivedAt) : hoursToSafeFiling(a) - hoursToSafeFiling(b)));
  }, [base, search, sort, view, tab, status, channel, urgency, analyst]);
  useEffect(() => setSel(0), [view, tab, search, status, channel, urgency, analyst]);

  const open = (i: number) => { const c = rows[i]; if (c) location.hash = `#/case/${encodeURIComponent(c.id)}`; };
  const startFocus = () => {
    const first = base.find(isMine);
    if (!first) return;
    try { sessionStorage.setItem('rw.autoAdvance', '1'); } catch { /* ignore */ }
    location.hash = `#/case/${encodeURIComponent(first.id)}`;
  };
  const assign = async (c: DisputeCase, queue: string) => {
    try {
      await api('POST', `/v1/disputes/${encodeURIComponent(c.id)}/commands`, { type: 'Reassign', queue });
      toast(`${c.id} moved to ${queue}`);
      q.reload(); all.reload();
    } catch (e) { toast((e as Error).message, 'error'); }
  };
  useShortcuts({ j: () => setSel((s) => Math.min(s + 1, rows.length - 1)), k: () => setSel((s) => Math.max(s - 1, 0)), Enter: () => open(sel) });

  const sortBtn = (key: Sort['key'], text: string, cls = '') => (
    <th className={cls} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className={`th-sort ${sort.key === key ? 'on' : ''}`} onClick={() => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : 1 }))}>
        {text}<Icon name="sort" size={13} />
      </button>
    </th>
  );
  const tabs: { id: Tab; text: string }[] = [
    { id: 'all', text: 'All' },
    { id: 'mine', text: view === 'queue' ? 'Needs my action' : 'Awaiting me' },
    { id: 'risk', text: 'At risk' },
    { id: 'blocked', text: 'Blocked' },
  ];
  const canAssign = me.roles.includes('lead');

  return (
    <section aria-labelledby="q-title">
      <div className="page-head">
        <div>
          <h1 id="q-title">{title}</h1>
          <span className="sub">{view === 'queue' ? `Your queues: ${me.queues.join(', ') || 'none'}` : 'Temporary credit decisions, posting checks and customer letters'}</span>
        </div>
        <span className="spacer" />
        {counts.mine > 0 && <button className="primary" onClick={startFocus}>Start focus flow ({counts.mine}) →</button>}
        <button onClick={() => { q.reload(); all.reload(); }} disabled={q.loading}><Icon name="refresh" size={16} />{q.loading && q.data ? 'Refreshing…' : 'Refresh'}</button>
      </div>

      {q.data && all.data && (
        <div className="stats" aria-label="Queue summary">
          <div className="stat"><span className="small muted">Unassigned cases</span><strong>{summary.unassigned}</strong><span className="small muted">No analyst has worked them yet</span></div>
          <div className="stat"><span className="small muted">Deadlines under 48 h</span><strong>{summary.atRisk}</strong><span className="small muted">To the latest safe filing time</span></div>
          <div className="stat"><span className="small muted">Awaiting Customer Info</span><strong>{summary.awaitingInfo}</strong><span className="small muted">Paused until the customer replies</span></div>
          <div className="stat"><span className="small muted">Transferred to Fraud Risk</span><strong>{summary.fraud}</strong><span className="small muted">Leave the dispute flow</span></div>
        </div>
      )}
      {view === 'queue' && waitingForApprover > 0 && (
        <p className="notice small" role="status">{waitingForApprover} case{waitingForApprover === 1 ? '' : 's'} in your queues {waitingForApprover === 1 ? 'is' : 'are'} waiting for an approver's temporary-credit decision (H2). {waitingForApprover === 1 ? 'It returns' : 'They return'} to this list once that decision is recorded.</p>
      )}

      {q.loading && !q.data ? <Loading what="Loading cases" /> : q.error ? <ErrorState error={q.error} retry={q.reload} /> : (
        <>
          <div className="toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div className="segmented" role="tablist" aria-label="Filter cases">
              {tabs.map((t) => (
                <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
                  {t.text}<span className="count">{counts[t.id]}</span>
                </button>
              ))}
            </div>
            <div className="search">
              <Icon name="search" size={16} />
              <label htmlFor="q-search" className="sr-only">Search cases</label>
              <input id="q-search" type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search id, merchant, category…" autoComplete="off" />
            </div>
          </div>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8, margin: '8px 0 12px' }} aria-label="Filter and sort">
            <label className="small">Status <select value={status} onChange={(e) => setStatus(e.target.value)}><option value="all">All</option>{statuses.map((s) => <option key={s} value={s}>{statusText(s)}</option>)}</select></label>
            <label className="small">Channel <select value={channel} onChange={(e) => setChannel(e.target.value)}><option value="all">All</option>{channels.map((c) => <option key={c} value={c}>{sentence(c)}</option>)}</select></label>
            <label className="small">Urgency <select value={urgency} onChange={(e) => setUrgency(e.target.value as typeof urgency)}><option value="all">Any</option><option value="under48">Under 48 h</option><option value="overdue">Overdue</option></select></label>
            <label className="small">Analyst <select value={analyst} onChange={(e) => setAnalyst(e.target.value)}><option value="all">Anyone</option>{analysts.map((a) => <option key={a} value={a}>{a}</option>)}</select></label>
          </div>

          {rows.length === 0 ? (
            <Empty icon={base.length ? 'search' : 'checkCircle'}>{base.length ? 'No cases match these filters.' : view === 'queue' ? 'No cases are waiting in your queues.' : 'Nothing is waiting for your approval.'}</Empty>
          ) : (
            <div className="table-wrap">
              <table className="data queue-table">
                <caption className="sr-only">{title}</caption>
                <thead>
                  <tr>
                    <th scope="col">Case</th>
                    <th scope="col">Card ref · channel</th>
                    <th scope="col">Merchant</th>
                    {sortBtn('amount', 'Amount', 'num')}
                    <th scope="col">Status</th>
                    {sortBtn('deadline', 'Deadline')}
                    <th scope="col">Owner</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((c, i) => (
                    <tr key={c.id} aria-selected={i === sel} onClick={() => setSel(i)} style={{ ['--i' as string]: Math.min(i, 14) }}>
                      <td>
                        <a href={`#/case/${encodeURIComponent(c.id)}`} className="mono" onClick={(e) => e.stopPropagation()}>{c.id}</a>
                        <div className="small muted">{when(c.intake.receivedAt)}</div>
                      </td>
                      <td><span className="mono small">{cardRef(c)}</span><div className="small muted">{sentence(c.intake.channel)}</div></td>
                      <td><span className="strong">{c.merchant?.tradingName ?? '—'}</span></td>
                      <td className="num strong">{inr(c.intake.amountMinor)}</td>
                      <td><StatusChip status={c.status} />{c.manualReason && <div className="small muted" style={{ marginTop: 4 }}>Manual: {c.manualReason.slice(0, 60)}</div>}</td>
                      <td><RiskChip risk={c.risk} /><div className="small" style={{ marginTop: 4 }}>{countdown(c)}</div></td>
                      <td className="small">{c.queue}<div className="muted">{lastAnalyst(c) ?? 'Not yet worked'}</div></td>
                      <td>
                        <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                          <button type="button" className="ghost small" onClick={(e) => { e.stopPropagation(); location.hash = `#/case/${encodeURIComponent(c.id)}`; }}>Open</button>
                          {canAssign && (
                            <select aria-label={`Assign ${c.id}`} value={c.queue} onClick={(e) => e.stopPropagation()} onChange={(e) => void assign(c, e.target.value)}>
                              {QUEUES.map((x) => <option key={x} value={x}>{x === c.queue ? `${x} (current)` : `→ ${x}`}</option>)}
                            </select>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="table-foot small muted">{rows.length} of {base.length} shown · <kbd>j</kbd> <kbd>k</kbd> to move, <kbd>Enter</kbd> to open</p>
        </>
      )}
    </section>
  );
}
