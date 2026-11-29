import { useEffect, useMemo, useState } from 'react';
import { ApiError, api, download, type Critic, type DisputeCase, type EvidenceItem, type Letter, type Me, type ReasonCode } from '../api';
import { Icon } from '../icons';
import { DEMO_TOOLS, sampleDocument } from '../demo';
import { Basis, CriticChip, CriticFindings, ErrorState, Loading, RiskChip, StatusChip, Stepper, TimeBar, ago, eventText, inr, isNoiseEvent, label, sentence, useAsync, useShortcuts, useToast, when } from '../ui';

type Assistants = {
  h2Brief?: { rbiTempCreditDue: string; hoursToRbiDue: number; withinRbiWindow: boolean; attachmentsCount: number; priorCustomerDisputes: number; categoryConfirmedBy: string | null; note: string } | null;
  preArbStrategy?: { stage: 'pre_arbitration'; reasonCode: string; missingRequiredLabels: string[]; rebuttalNote: string | null; counterPoints: string[] } | null;
  fraudHandoff?: { caseId: string; summaryLine: string; redactedNarrative: string } | null;
  evidenceMatchDetails?: Record<string, { attachmentId: string; matchedBy: 'content' | 'filename'; amountMatchesCase: boolean | null; merchantMatchesCase: boolean | null }>;
  similarWinRates?: { code: string; winRate: number; total: number }[];
  missingRequiredCount?: number;
};
type StageIsolation = { isolated: boolean; canAct: boolean; activeGate: string | null; ownerRoles: string[]; lockedReason: string | null; nextWaitingCaseId: string | null };
type StageAgent = { stageKey: string; agentTitle: string; scopeBadge: string; checklist: string[]; coachingTip: string };
type Detail = { case: DisputeCase; timeline: { at: string; type: string; gate: string | null; actor: string; modelId: string | null; modelRole: string | null; ruleVersion: string | null }[]; reasonCodes: ReasonCode[]; assistants?: Assistants; isolation?: StageIsolation; stageAgent?: StageAgent | null; evidenceHints?: Record<string, string[]> };
const CATEGORIES = ['not_recognised', 'not_received', 'duplicate', 'amount_incorrect', 'cancelled_recurring', 'not_as_described', 'credit_not_processed', 'atm_cash_not_dispensed', 'fraud_suspected', 'other'];

export function CaseView({ id, me }: { id: string; me: Me }) {
  const q = useAsync(() => api<Detail>('GET', `/v1/disputes/${encodeURIComponent(id)}`), [id]);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [allEvents, setAllEvents] = useState(false);
  const [autoAdv, setAutoAdv] = useState(() => { try { return sessionStorage.getItem('rw.autoAdvance') === '1'; } catch { return false; } });
  const has = (...r: string[]) => r.some((x) => me.roles.includes(x));
  const toggleAuto = (next: boolean) => { setAutoAdv(next); try { sessionStorage.setItem('rw.autoAdvance', next ? '1' : '0'); } catch { /* ignore */ } };
  const send = async (cmd: Record<string, unknown>, done: string) => {
    setBusy(true);
    try {
      await api('POST', `/v1/disputes/${encodeURIComponent(id)}/commands`, cmd);
      const isAnalystOnly = me.roles.includes('analyst') && !me.roles.includes('approver');
      const isContinuousAnalystStep = isAnalystOnly && ((cmd.type === 'ConfirmCategory' && cmd.category !== 'fraud_suspected') || cmd.type === 'ConfirmReasonCodeEvidence');
      if (isContinuousAnalystStep) {
        await api('POST', `/v1/dev/cases/${encodeURIComponent(id)}/advance-analyst`).catch(() => {});
      }
      toast(done);
      const nextId = q.data?.isolation?.nextWaitingCaseId;
      if (!isContinuousAnalystStep && autoAdv && nextId && ['ConfirmCategory', 'DecideTempCredit', 'ConfirmReasonCodeEvidence', 'PreparePosting', 'ApprovePosting', 'ApproveLetter'].includes(String(cmd.type))) {
        location.hash = `#/case/${encodeURIComponent(nextId)}`;
        return;
      }
      q.reload();
    } catch (e) {
      const err = e as ApiError;
      toast(`${err.message}${err.issues?.length ? ': ' + err.issues.join('; ') : ''}`, 'error');
    } finally { setBusy(false); }
  };
  useShortcuts({ b: () => history.back() });

  if (q.loading && !q.data) return <Loading what="Loading case" rows={6} />;
  if (q.error) return <ErrorState error={q.error} retry={q.reload} />;
  const { case: c, timeline, reasonCodes, assistants, isolation, stageAgent, evidenceHints } = q.data!;
  const blocked = [c.categorySuggestion?.critic, c.evidenceSuggestion?.critic].some((x) => x?.verdict === 'block');

  return (
    <article aria-labelledby="case-title">
      <div className="case-head">
        <button className="ghost" onClick={() => history.back()} aria-label="Back to list"><Icon name="arrowLeft" size={16} />Back <kbd>b</kbd></button>
        <div className="case-title">
          <div className="row">
            <h1 id="case-title" className="mono">{c.id}</h1>
            <StatusChip status={c.status} />
            <RiskChip risk={c.risk} />
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <span className="chip">{c.merchant?.tradingName ?? c.intake.transactionId}</span>
            <span className="chip mono">{inr(c.intake.amountMinor)}</span>
            <span className="chip mono">tok_…{c.intake.cardToken.slice(-6)}</span>
            <span className="chip">{c.network}</span>
            <span className="chip">queue {c.queue}</span>
            <span className="chip">rules {c.ruleVersion}</span>
            {has('analyst', 'approver') && (
              <label className="small check-pill" htmlFor="auto-adv">
                <input id="auto-adv" type="checkbox" checked={autoAdv} onChange={(e) => toggleAuto(e.target.checked)} />Auto-advance next
              </label>
            )}
          </div>
        </div>
      </div>
      <div className="panel progress-panel">
        <Stepper status={c.status} resumeStatus={c.resumeStatus} />
        <div className="deadline-strip">
          <div>
            <span className="small muted">Time used to latest safe filing</span>
            <TimeBar from={c.intake.receivedAt} to={c.deadlines.latestSafeFiling} level={c.risk.level} labelText="Share of time used before the latest safe filing time" />
          </div>
          <div className="deadline-facts">
            <span><span className="small muted">Safe filing</span><strong>{when(c.deadlines.latestSafeFiling)}</strong></span>
            <span><span className="small muted">Network deadline</span><strong>{when(c.deadlines.networkDeadline)}</strong></span>
            <span><span className="small muted">Escalate at</span><strong>{when(c.deadlines.escalateAt)}</strong></span>
            <span><span className="small muted">RBI credit due</span><strong>{when(c.deadlines.rbiTempCreditDue)}</strong></span>
            <span><span className="small muted">RBI resolution</span><strong>{when(c.deadlines.rbiResolutionDue)}</strong></span>
            <span><span className="small muted">Explanation window</span><strong>{c.deadlines.explanationDue ? when(c.deadlines.explanationDue) : '—'}</strong></span>
          </div>
        </div>
        {!c.evidence && <p className="small muted" style={{ marginTop: 8 }}>Provisional deadlines use the shortest network window until the reason code is confirmed at H3.</p>}
      </div>
      {c.escalated && <div className="notice block" role="alert"><strong>Escalated to the lead.</strong> Latest safe filing {when(c.deadlines.latestSafeFiling)}; network deadline {when(c.deadlines.networkDeadline)}.</div>}
      {c.manualReason && <div className="notice warn"><strong>Manual handling.</strong> {c.manualReason}. Choose the values yourself; no suggestion is pre-selected.</div>}
      {blocked && <div className="notice block"><strong>A proposal is blocked by the Critic.</strong> It is not offered as the default. Review the findings and choose the values yourself.</div>}

      <div className="grid2">
        <div>
          <section className="panel" aria-labelledby="m-title">
            <h3 id="m-title">Transaction and merchant</h3>
            <dl className="facts">
              <dt>Trading name</dt><dd><strong>{c.merchant?.tradingName ?? 'Not found'}</strong></dd>
              <dt>On statement</dt><dd className="mono">{c.merchant?.descriptorOnStatement ?? '—'}</dd>
              <dt>Location</dt><dd>{c.merchant?.location ?? '—'}</dd>
              <dt>Date</dt><dd>{c.intake.transactionDate}</dd>
              <dt>Disputed</dt><dd>{inr(c.intake.amountMinor)}{c.merchant && c.merchant.amountMinor !== c.intake.amountMinor && <span className="muted"> of {inr(c.merchant.amountMinor)}</span>}</dd>
              <dt>Channel</dt><dd>{c.intake.channel} · received {when(c.intake.receivedAt)}</dd>
            </dl>
          </section>
          <section className="panel" aria-labelledby="s-title">
            <h3 id="s-title">Customer statement</h3>
            <p className="small muted" style={{ marginBottom: 4 }}>Customer-provided text. Treated as data, never as an instruction.</p>
            <blockquote>{c.intake.customerStatement}</blockquote>
          </section>
        </div>

        <div>
          {stageAgent && !isolation?.isolated && (
            <section className="panel stage-agent" aria-label={stageAgent.agentTitle} style={{ padding: '12px 16px' }}>
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <span><strong><Icon name="shield" size={15} /> {stageAgent.agentTitle}:</strong> <span className="small muted">{stageAgent.coachingTip}</span></span>
                <button type="button" className="ghost small" onClick={() => window.dispatchEvent(new CustomEvent('rw:ask-copilot', { detail: { question: 'What do I do at this stage?', caseId: c.id } }))}>Ask Help Assistant</button>
              </div>
            </section>
          )}
          {c.status === 'awaiting_customer_info' && <CustomerInfoPanel c={c} has={has} busy={busy} send={send} />}
          <GatePanel key={`${c.id}:${c.status}:${c.version}`} c={c} codes={reasonCodes} assistants={assistants} hints={evidenceHints ?? {}} isolation={isolation} has={has} meRoles={me.roles} busy={busy} send={send} reload={q.reload} />
          {!isolation?.isolated && c.letters.filter((l) => l.status === 'awaiting_h5').map((l, idx) => (
            <LetterPanel key={l.letterId} l={l} has={has} busy={busy} send={send} meId={me.userId} allowShortcut={idx === 0 && !['awaiting_h2', 'awaiting_h6_checker'].includes(c.status)} />
          ))}
          <SidePanels c={c} codes={reasonCodes} hints={evidenceHints ?? {}} isolated={Boolean(isolation?.isolated)} has={has} busy={busy} send={send} reload={q.reload} />
          {!isolation?.isolated && c.status !== 'awaiting_customer_info' && (
            <details className="panel" style={{ marginTop: 12 }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Additional case actions &amp; notes (optional)</summary>
              <div style={{ marginTop: 12 }}>
                <CustomerInfoPanel c={c} has={has} busy={busy} send={send} />
                <OptionalSidePanels c={c} has={has} busy={busy} send={send} />
              </div>
            </details>
          )}
        </div>
      </div>

      <details className="panel" aria-labelledby="t-title">
        <summary id="t-title" style={{ cursor: 'pointer', fontWeight: 600 }}>Activity &amp; Audit Trail ({timeline.length} events)</summary>
        <div style={{ marginTop: 12 }}>
          <div className="row" style={{ marginBottom: 8 }}>
            <span className="small muted">Immutable audit trail</span>
            <span className="spacer" />
            <button className="ghost small" onClick={() => setAllEvents((v) => !v)} aria-pressed={allEvents}>{allEvents ? 'Show key events' : `Show all ${timeline.length} events`}</button>
          </div>
          <ol className="feed">
            {[...timeline].reverse().filter((e) => allEvents || !isNoiseEvent(e.type)).map((e, i) => (
              <li key={i} className={`feed-item ${e.type.startsWith('gate.confirmed') ? 'ok' : e.type.includes('rejected') || e.type.includes('escalat') || e.type.includes('timeout') ? 'bad' : e.modelId ? 'ai' : ''}`}>
                <span className="feed-dot" aria-hidden="true" />
                <div className="feed-body">
                  <div className="row"><span className="feed-title">{eventText(e.type)}</span>{e.gate && <span className="chip gate-chip">{e.gate}</span>}<span className="spacer" /><time className="small muted" dateTime={e.at} title={when(e.at)}>{ago(e.at)}</time></div>
                  <div className="small muted"><span className="mono">{e.actor}</span>{e.modelId && <> · {e.modelId} ({e.modelRole})</>}{e.ruleVersion && <> · rules {e.ruleVersion}</>}</div>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </details>
    </article>
  );
}

type Send = (cmd: Record<string, unknown>, done: string) => Promise<void>;
type Has = (...r: string[]) => boolean;

/** Customer information (ask, receive) and the Fraud Risk packet. Each shows only when the case is in that state. */
function CustomerInfoPanel({ c, has, busy, send }: { c: DisputeCase; has: Has; busy: boolean; send: Send }) {
  const [items, setItems] = useState('');
  const pausable = ['categorising', 'awaiting_h1', 'awaiting_h2', 'gathering_evidence', 'awaiting_h3'];
  if (c.status === 'awaiting_customer_info') {
    const req = c.customerInfoRequest;
    return (
      <section className="panel" aria-labelledby="ci-wait">
        <h3 id="ci-wait">Awaiting Customer Info</h3>
        <p className="small">Requested {req ? when(req.requestedAt) : 'earlier'}: {req?.missingFields.join('; ') ?? 'see the activity log'}.</p>
        <p className="small muted">This case is paused on its step. Its deadlines keep running. Pausing the regulatory clock needs Compliance approval.</p>
        {has('analyst', 'contact_agent') && (
          <button className="primary" disabled={busy} onClick={() => void send({ type: 'CustomerInfoReceived' }, 'Customer information received. The case is back on its step.')}>Customer information received</button>
        )}
      </section>
    );
  }
  if (pausable.includes(c.status) && has('analyst', 'contact_agent')) {
    const list = items.split('\n').map((s) => s.trim()).filter(Boolean);
    return (
      <section className="panel" aria-labelledby="ci-ask">
        <h3 id="ci-ask">Ask the customer for information</h3>
        <p className="small muted">One item per line. The customer sees this list in their dispute tracker.</p>
        <div className="field">
          {DEMO_TOOLS && <p style={{ margin: '0 0 6px' }}><button type="button" className="ghost small" onClick={() => setItems('Proof of return or return attempt\nMerchant reply')}>Fill synthetic data</button></p>}
          <label htmlFor="ci-items">Items to request</label>
          <textarea id="ci-items" value={items} onChange={(e) => setItems(e.target.value)} placeholder={'Proof of return\nMerchant reply'} />
        </div>
        <button disabled={busy || list.length === 0} onClick={() => { void send({ type: 'RequestCustomerInfo', missingFields: list }, 'Customer asked for the information'); setItems(''); }}>Request customer information</button>
      </section>
    );
  }
  if (c.status === 'handed_off_fraud' && has('analyst', 'lead')) {
    const save = (format: 'json' | 'csv') => void download(`/v1/disputes/${encodeURIComponent(c.id)}/fraud-packet${format === 'csv' ? '?format=csv' : ''}`, `${c.id}-fraud-packet.${format}`).catch((e: Error) => alert(e.message));
    return (
      <section className="panel" aria-labelledby="fp">
        <h3 id="fp">Fraud Risk handoff packet</h3>
        <p className="small muted">Fraud Risk works in a separate system with no link to this platform. Send them this packet. It contains tokens and transaction details, never card numbers.</p>
        <div className="row">
          <button type="button" onClick={() => save('json')}>Download packet (JSON)</button>
          <button type="button" onClick={() => save('csv')}>Download packet (CSV)</button>
        </div>
      </section>
    );
  }
  return null;
}

const ISOLATED_HEADINGS: Record<string, string> = {
  awaiting_h1: 'H1 · Confirm category',
  awaiting_h2: 'H2 · Temporary credit decision',
  gathering_evidence: 'H3 · Reason code and evidence',
  awaiting_h3: 'H3 · Reason code and evidence',
  queued_for_filing: 'H4 · Filing batch',
  filed: 'H4 · Filing batch',
  awaiting_h6_maker: 'H6 · Prepare final posting (maker)',
  awaiting_h6_checker: 'H6 · Check final posting (checker)',
  awaiting_final_letter: 'H5 · Customer letter',
};

function AnalystProgress({ step }: { step: 1 | 2 | 3 }) {
  return (
    <div className="row small" style={{ marginBottom: 12 }} aria-label="Stage 2 review progress">
      <span className={`chip ${step > 1 ? 'critic-pass' : 'gate-chip'}`}>{step > 1 ? '✓ ' : ''}1. Reason Code</span>
      <span aria-hidden="true">→</span>
      <span className={`chip ${step > 2 ? 'critic-pass' : step === 2 ? 'gate-chip' : ''}`}>{step > 2 ? '✓ ' : ''}2. Evidence &amp; Queue</span>
      <span aria-hidden="true">→</span>
      <span className={`chip ${step === 3 ? 'gate-chip' : ''}`}>3. Final Posting</span>
    </div>
  );
}

function GatePanel({ c, codes, assistants, hints, isolation, has, meRoles, busy, send, reload }: { c: DisputeCase; codes: ReasonCode[]; assistants?: Assistants | undefined; hints: Record<string, string[]>; isolation?: StageIsolation | undefined; has: Has; meRoles: string[]; busy: boolean; send: Send; reload: () => void }) {
  const cs = c.categorySuggestion;
  const csUsable = cs && cs.critic.verdict !== 'block' && !c.manualReason;
  const [cat, setCat] = useState(csUsable ? cs.proposal.category : '');
  const [code, setCode] = useState(csUsable ? cs.proposal.reasonCode : '');
  const es = c.evidenceSuggestion;
  const esUsable = es && es.critic.verdict !== 'block';
  const [ecode, setEcode] = useState(esUsable ? es.proposal.reasonCode : c.category?.reasonCode ?? '');
  const ruleItems = useMemo(() => codes.find((x) => x.code === ecode)?.evidence ?? [], [codes, ecode]);
  const [items, setItems] = useState<EvidenceItem[]>([]);
  useEffect(() => {
    const base = esUsable && es.proposal.reasonCode === ecode
      ? es.proposal.items
      : ruleItems.map((e) => ({ ...e, satisfiedBy: assistants?.evidenceMatchDetails?.[e.id]?.attachmentId ?? null }));
    setItems(base);
  }, [ecode, esUsable, es, ruleItems, assistants]);
  const [decision, setDecision] = useState('');
  const [amount, setAmount] = useState(String(c.intake.amountMinor / 100));
  const [reason, setReason] = useState('');
  const won = c.filing?.outcome === 'won';
  const lostWithTempCredit = c.filing?.outcome === 'lost' && c.tempCredit?.decision === 'grant';
  const [dir, setDir] = useState(won ? 'credit' : lostWithTempCredit ? 'debit' : 'none');
  const [pAmt, setPAmt] = useState(String(won ? c.intake.amountMinor / 100 : lostWithTempCredit ? (c.tempCredit?.amountMinor ?? 0) / 100 : 0));
  const [pReason, setPReason] = useState(c.filing?.outcome ? `Network outcome: ${c.filing.outcome}` : '');
  const [emailDraft, setEmailDraft] = useState<string | null>(null);
  const [verifiedDocs, setVerifiedDocs] = useState(false);
  const [showChecklist, setShowChecklist] = useState(false);

  const act: Record<string, () => void> = {};
  let content: React.ReactNode = null;
  const toMinor = (s: string) => Math.round(Number(s) * 100);

  if (isolation?.isolated) {
    const heading = ISOLATED_HEADINGS[c.status] ?? 'Next stage';
    const queueHref = meRoles.includes('approver') ? '#/approvals' : meRoles.includes('analyst') ? '#/queue' : '#/intake';
    content = (
      <div className="isolated-card">
        <div className="row">
          <h3>{heading}</h3>
          <span className="chip">Isolated · Handed off</span>
        </div>
        <p className="small" style={{ marginTop: 8 }}>{isolation.lockedReason}</p>
        <p className="small muted" style={{ marginTop: 4 }}>Next-stage controls and internal workflows are dedicated to that role and hidden from this view.</p>
        <div className="row" style={{ marginTop: 14 }}>
          {isolation.nextWaitingCaseId && (
            <a className="button primary" href={`#/case/${encodeURIComponent(isolation.nextWaitingCaseId)}`}>Work next waiting case →</a>
          )}
          <a className="button ghost" href={queueHref}>Back to my workspace</a>
        </div>
      </div>
    );
  } else if (c.status === 'awaiting_h1') {
    const fitting = codes.filter((x) => !cat || x.categories.includes(cat));
    const confirm = () => cat && code && void send({ type: 'ConfirmCategory', category: cat, reasonCode: code }, 'Category confirmed');
    const flagFraud = () => void send({ type: 'ConfirmCategory', category: 'fraud_suspected', reasonCode: 'X-FRAUD' }, 'Flagged as suspected fraud');
    if (has('analyst')) act.c = confirm;
    content = (
      <>
        <AnalystProgress step={1} />
        <h3>Step 1 · Choose Reason Code</h3>
        <p className="small muted" style={{ marginBottom: 10 }}>Review the AI suggestion below, then pick or confirm the Category and Reason Code.</p>
        {cs ? <Suggestion title={`${sentence(cs.proposal.category)} · ${cs.proposal.reasonCode}`} confidence={cs.shownConfidence} basis={cs.proposal.basis} critic={cs.critic} /> : <p className="muted">No AI suggestion available — pick manually below.</p>}
        <div className="grid2" style={{ marginTop: 14 }}>
          <div className="field"><label htmlFor="cat">Category</label><select id="cat" value={cat} onChange={(e) => { setCat(e.target.value); setCode(''); }}><option value="">Choose…</option>{CATEGORIES.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select></div>
          <div className="field"><label htmlFor="code">Reason code ({c.ruleVersion})</label><select id="code" value={code} onChange={(e) => setCode(e.target.value)}><option value="">Choose…</option>{fitting.map((x) => <option key={x.code} value={x.code}>{x.code} · {x.label}</option>)}</select></div>
        </div>
        {cat === 'fraud_suspected' && <p className="notice warn small">Confirming fraud hands this case directly to the Fraud Risk team.</p>}
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button className="primary" disabled={busy || !has('analyst') || !cat || !code} onClick={confirm}>Confirm &amp; Continue <kbd>c</kbd></button>
          <button type="button" className="danger" disabled={busy || !has('analyst')} onClick={flagFraud}>Flag as Fraud</button>
        </div>
      </>
    );
  } else if (c.status === 'awaiting_h2') {
    const approve = () => decision && reason.trim().length >= 10 && void send({ type: 'DecideTempCredit', decision, amountMinor: decision === 'grant' ? toMinor(amount) : 0, reason }, 'Temporary credit decision recorded');
    if (has('approver')) act.a = approve;
    content = (
      <>
        <h3>H2 · Temporary credit decision</h3>
        <p className="small">Due by <strong>{when(c.deadlines.rbiTempCreditDue)}</strong> under the RBI timeline. The system raises this decision; it does not propose one.</p>
        {assistants?.h2Brief && (
          <p className="notice small" style={{ marginTop: 8 }}>
            <strong>SLA brief:</strong> {assistants.h2Brief.withinRbiWindow ? `${assistants.h2Brief.hoursToRbiDue}h remaining to RBI due` : 'RBI window elapsed'} · {assistants.h2Brief.attachmentsCount} attachment(s) · {assistants.h2Brief.priorCustomerDisputes} prior case(s). {assistants.h2Brief.note}
          </p>
        )}
        {c.category && (c.category.confirmedBy.startsWith('system:') ? (
          // Supervised policy: a high-confidence suggestion skips H1, but nothing is filed until a person confirms the reason code at H3.
          <p className="notice small" role="status">AI-Suggested (Pending Human Confirmation at H3): {label(c.category.value)} · {c.category.reasonCode}. Nothing is filed until a person confirms the reason code and evidence.</p>
        ) : (
          <p className="small muted">Category {label(c.category.value)} · {c.category.reasonCode} confirmed by {c.category.confirmedBy}</p>
        ))}
        <div className="grid3" style={{ marginTop: 16 }}>
          <div className="field"><label htmlFor="dec">Decision</label><select id="dec" value={decision} onChange={(e) => setDecision(e.target.value)}><option value="">Choose…</option><option value="grant">Grant</option><option value="decline">Decline</option><option value="not_applicable">Not applicable</option></select></div>
          <div className="field"><label htmlFor="amt">Amount (INR)</label><input id="amt" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={decision !== 'grant'} /></div>
          <div className="field"><label htmlFor="rsn">Reason</label><input id="rsn" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="At least 10 characters, for example the RBI window" aria-describedby="rsn-hint" /><span id="rsn-hint" className="small muted">Required, at least 10 characters.</span></div>
        </div>
        {!has('approver') && <p className="small muted">An approver records this decision.</p>}
        <div className="row">
          <button className="primary" disabled={busy || !has('approver') || !decision || reason.trim().length < 10} onClick={approve}>Record decision <kbd>a</kbd></button>
          {DEMO_TOOLS && has('approver') && <button type="button" className="ghost small" onClick={() => { if (!decision) setDecision('grant'); setReason('Within the RBI shadow credit window'); }}>Input Sample Data</button>}
        </div>
      </>
    );
  } else if (c.status === 'awaiting_h3') {
    const unmetRequired = items.some((i) => i.required && !i.satisfiedBy);
    const missingItemsList = items.filter((i) => i.required && !i.satisfiedBy).map((i) => i.label);
    const confirm = () => ecode && items.length && !unmetRequired && void send({ type: 'ConfirmReasonCodeEvidence', reasonCode: ecode, items }, 'Queued for the filing batch');
    if (has('analyst') && !unmetRequired) act.c = confirm;
    const fitting = codes.filter((x) => !c.category || x.categories.includes(c.category.value));
    content = (
      <>
        <AnalystProgress step={2} />
        <div className="notice small" style={{ marginBottom: 10 }}>
          <strong>✓ Step 1 · Reason Code Confirmed:</strong> {c.category ? `${label(c.category.value)} · ${c.category.reasonCode}` : (ecode || '—')}
        </div>

        {/* Step 2: Collapsed once all required evidence is verified */}
        {!unmetRequired ? (
          <>
            <div className="notice small" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span><strong>✓ Step 2 · All Required Evidence Verified</strong> ({items.filter((i) => i.satisfiedBy).map((i) => `matched ${i.satisfiedBy}`).join(', ') || `${items.filter((i) => i.required).length} required item(s)`})</span>
              <button type="button" className="ghost small" onClick={() => setShowChecklist((v) => !v)}>{showChecklist ? 'Hide checklist' : 'Show checklist'}</button>
            </div>
            {showChecklist && (
              <ul className="checklist" aria-label="Evidence checklist" style={{ marginTop: 10 }}>
                {items.map((i) => (
                  <li key={i.id}><span aria-hidden="true">{i.satisfiedBy ? '✓' : '·'}</span><span>{i.label} <span className="small muted">{i.satisfiedBy ? `· matched ${i.satisfiedBy}` : ''}</span></span></li>
                ))}
              </ul>
            )}
            <div style={{ marginTop: 14 }}>
              <h3>Submit to Filing Batch</h3>
              <p className="small muted" style={{ marginBottom: 10 }}>All required evidence for {ecode} is verified. Submit to queue this dispute for the daily filing batch.</p>
              <button className="primary" disabled={busy || !has('analyst') || !ecode || !items.length} onClick={confirm}>Submit to Next Stage <kbd>c</kbd></button>
            </div>
          </>
        ) : (
          <>
            <h3>Step 2 · Upload &amp; Verify Evidence {c.filing?.stage === 'pre_arbitration' && <span className="chip">Pre-arbitration</span>}</h3>
            <p className="small muted" style={{ marginBottom: 8 }}>Attach the required documents below, verify them, and submit to the filing batch.</p>
            {assistants?.preArbStrategy && (
              <div className="notice warn small" style={{ marginTop: 8 }}>
                <strong>Pre-arbitration strategy:</strong>
                {assistants.preArbStrategy.rebuttalNote && <div>Merchant rebuttal: {assistants.preArbStrategy.rebuttalNote}</div>}
                <ul style={{ margin: '4px 0 0', paddingLeft: 16 }}>{assistants.preArbStrategy.counterPoints.map((pt) => <li key={pt}>{pt}</li>)}</ul>
              </div>
            )}
            <div className="field" style={{ marginTop: 10 }}><label htmlFor="ecode">Reason code</label><select id="ecode" value={ecode} onChange={(e) => setEcode(e.target.value)}><option value="">Choose…</option>{(fitting.length ? fitting : codes).map((x) => <option key={x.code} value={x.code}>{x.code} · {x.label}</option>)}</select></div>
            {!ecode && <p className="small muted" style={{ marginTop: 8 }}>↑ Select a reason code above to load the evidence checklist.</p>}
            <ul className="checklist" aria-label="Evidence checklist">
              {items.map((i) => {
                const match = assistants?.evidenceMatchDetails?.[i.id];
                return (
                  <li key={i.id}>
                    <span aria-hidden="true">{i.satisfiedBy ? '✓' : i.required ? '○' : '·'}</span>
                    <span>{i.label} <span className="small muted">{i.required ? 'required' : 'optional'}{i.satisfiedBy ? ` · matched ${i.satisfiedBy}${match ? ` (${match.matchedBy}${match.amountMatchesCase === true ? ', amount verified' : match.amountMatchesCase === false ? ', amount differs' : ''})` : ''}` : ' · not yet attached'}</span>
                    {verifiedDocs && i.required && <span className={`chip ${i.satisfiedBy ? 'critic-pass' : 'risk-overdue'}`} style={{ marginLeft: 6 }}>{i.satisfiedBy ? 'Verified' : 'Needs Fix'}</span>}
                    {!i.satisfiedBy && hints[i.id] && <span className="small muted" style={{ display: 'block' }}>Name the file or describe it using one of: {hints[i.id]!.join(', ')}.</span>}</span>
                  </li>
                );
              })}
            </ul>
            <UploadDocBox c={c} codes={codes} hints={hints} has={has} busy={busy} reload={reload} inline />
            <div className="row" style={{ marginTop: 12, flexWrap: 'wrap', gap: 8 }}>
              {c.attachments.length > 0 && (
                <button type="button" onClick={() => setVerifiedDocs(true)}>Verify Document</button>
              )}
              {has('analyst', 'contact_agent') && (
                <button type="button" disabled={busy} onClick={() => setEmailDraft(`Dear Customer,\n\nRegarding your dispute ${c.id} for ${c.merchant?.tradingName ?? 'this payment'}, please provide the following required documents so we can proceed:\n- ${missingItemsList.join('\n- ')}\n\nPlease reply without including any full card numbers.\n\nRegards,\nRidgeWay Bank Disputes Team`)}>
                  Request Missing Evidence
                </button>
              )}
            </div>
            {emailDraft !== null && (
              <dialog open aria-labelledby="ev-modal-title">
                <h3 id="ev-modal-title">Request Missing Evidence</h3>
                <p className="small muted">Legal-approved template listing missing items. Sending pauses the case at Awaiting Customer Info.</p>
                <div className="field" style={{ marginTop: 8 }}>
                  <label htmlFor="ev-email-draft">Message to customer</label>
                  <textarea id="ev-email-draft" value={emailDraft} onChange={(e) => setEmailDraft(e.target.value)} rows={7} />
                </div>
                <div className="row" style={{ marginTop: 10 }}>
                  <button type="button" className="primary" disabled={busy} onClick={() => { void send({ type: 'RequestCustomerInfo', missingFields: missingItemsList.length ? missingItemsList : ['supporting document'] }, 'Evidence request sent; case paused at Awaiting Customer Info'); setEmailDraft(null); }}>Confirm &amp; Send</button>
                  <button type="button" className="ghost" onClick={() => setEmailDraft(null)}>Cancel</button>
                </div>
              </dialog>
            )}
          </>
        )}
      </>
    );
  } else if (c.status === 'awaiting_h6_maker') {
    const prep = () => pReason.trim().length >= 3 && void send({ type: 'PreparePosting', direction: dir, amountMinor: dir === 'none' ? 0 : toMinor(pAmt), reason: pReason }, 'Posting prepared for checking');
    if (has('analyst')) act.c = prep;
    content = (
      <>
        <AnalystProgress step={3} />
        <div className="notice small" style={{ marginBottom: 8 }}>
          <strong>✓ Step 1 · Reason Code Confirmed:</strong> {c.category ? `${label(c.category.value)} · ${c.category.reasonCode}` : '—'}
        </div>
        <div className="notice small" style={{ marginBottom: 12 }}>
          <strong>✓ Step 2 · Evidence Verified &amp; Filed</strong> (Outcome: <strong>{c.filing?.outcome ?? '—'}</strong>)
        </div>
        <h3>Step 3 · Prepare Final Posting</h3>
        <p className="small muted">Record the final credit, debit, or no-posting entry. A different approver checks this posting.</p>
        <div className="grid3" style={{ marginTop: 14 }}>
          <div className="field"><label htmlFor="dir">Posting</label><select id="dir" value={dir} onChange={(e) => setDir(e.target.value)}><option value="credit">Credit</option><option value="debit">Debit</option><option value="none">No posting</option></select></div>
          <div className="field"><label htmlFor="pamt">Amount (INR)</label><input id="pamt" inputMode="decimal" value={pAmt} onChange={(e) => setPAmt(e.target.value)} disabled={dir === 'none'} /></div>
          <div className="field"><label htmlFor="prsn">Reason</label><input id="prsn" value={pReason} onChange={(e) => setPReason(e.target.value)} /></div>
        </div>
        <button className="primary" disabled={busy || !has('analyst')} onClick={prep}>Prepare posting <kbd>c</kbd></button>
      </>
    );
  } else if (c.status === 'awaiting_h6_checker' && c.posting) {
    const approve = () => void send({ type: 'ApprovePosting' }, 'Posting approved');
    if (has('approver')) act.a = approve;
    content = (
      <>
        <h3>H6 · Check final posting (checker)</h3>
        <dl className="facts"><dt>Posting</dt><dd>{c.posting.direction} {c.posting.direction !== 'none' && inr(c.posting.amountMinor)}</dd><dt>Reason</dt><dd>{c.posting.reason}</dd><dt>Prepared by</dt><dd className="mono">{c.posting.preparedBy}</dd></dl>
        <div className="row" style={{ marginTop: 16 }}>
          <button className="primary" disabled={busy || !has('approver')} onClick={approve}>Approve posting <kbd>a</kbd></button>
          <button className="danger" disabled={busy || !has('approver')} onClick={() => void send({ type: 'RejectPosting', reason: 'Returned to maker for correction' }, 'Posting returned to maker')}>Return to maker</button>
        </div>
      </>
    );
  } else {
    const text: Record<string, string> = {
      categorising: 'The Categoriser and Critic are preparing a suggestion.', gathering_evidence: 'The Evidence agent and Critic are preparing the checklist — this takes a few seconds.',
      queued_for_filing: `Waiting for H4 approval in the ${c.network} filing batch.`, filed: `Filed in batch ${c.filing?.batchId ?? ''}. Waiting for the network response file — typically 24–72 h.`,
      awaiting_final_letter: 'Waiting for the final customer letter to be approved at H5.', closed: 'Dispute closed — no further action needed.', withdrawn: 'Withdrawn by the customer.', handed_off_fraud: 'Handed to Fraud Risk, which works in a separate system. Quote this case ID when you contact them. Their updates do not appear here; the handoff summary is below.',
    };
    content = (
      <>
        <h3>Status</h3>
        <p>{text[c.status] ?? c.status}</p>
        {assistants?.fraudHandoff && (
          <div className="notice small" style={{ marginTop: 10 }}>
            <strong>Fraud Risk handoff summary (zero-PAN):</strong>
            <div className="mono" style={{ marginTop: 4 }}>{assistants.fraudHandoff.summaryLine}</div>
            <div style={{ marginTop: 4 }}>{assistants.fraudHandoff.redactedNarrative}</div>
          </div>
        )}
      </>
    );
  }
  useShortcuts(act);
  return <section className="panel accent-top" aria-live="polite">{content}</section>;
}

function Suggestion({ title, confidence, basis, critic }: { title: string; confidence?: number; basis: string; critic: Critic; model?: string | undefined }) {
  return (
    <div className={`suggestion ${critic.verdict === 'block' ? 'blocked' : ''}`}>
      <div className="row">
        <span className="small muted">AI Suggestion</span>
        <strong className="suggestion-title">{title}</strong>
        {confidence !== undefined && critic.verdict !== 'block' && <span className="chip">{(confidence * 100).toFixed(0)}% match</span>}
        <CriticChip critic={critic} />
      </div>
      <Basis text={basis} />
      <CriticFindings critic={critic} />
      {critic.verdict === 'block' && (
        <p className="small" style={{ marginTop: 6, color: 'var(--danger)' }}>This suggestion cannot be used automatically. Please pick a valid Category and Reason Code below.</p>
      )}
    </div>
  );
}

function LetterPanel({ l, has, busy, send, meId, allowShortcut }: { l: Letter; has: Has; busy: boolean; send: Send; meId: string; allowShortcut: boolean }) {
  const needed = l.quotesAmount ? 2 : 1;
  const mine = l.approvals.includes(meId);
  const approve = () => !mine && void send({ type: 'ApproveLetter', letterId: l.letterId }, 'Letter approval recorded');
  useShortcuts(allowShortcut && has('analyst', 'approver') && !mine ? { a: approve } : {});
  return (
    <section className="panel" aria-labelledby={`l-${l.letterId}`}>
      <h3 id={`l-${l.letterId}`}>H5 · Customer letter</h3>
      <div className="row small" style={{ marginBottom: 8 }}><span>Template <span className="mono">{l.templateId}@{l.templateVersion}</span></span><span>· {label(l.purpose)}</span><CriticChip critic={l.critic} /><span>· approvals {l.approvals.length} of {needed}{l.quotesAmount ? ' (quotes an amount)' : ''}</span></div>
      <CriticFindings critic={l.critic} />
      <div className="letter" aria-label="Exact text that will be sent">{l.content}</div>
      <div className="row" style={{ marginTop: 8 }}>
        <button className="primary" disabled={busy || mine || !has('analyst', 'approver') || l.critic.verdict === 'block'} onClick={approve}>{mine ? 'You approved this' : 'Approve letter'} {allowShortcut && !mine && <kbd>a</kbd>}</button>
        <button className="danger" disabled={busy || !has('analyst', 'approver')} onClick={() => void send({ type: 'RejectLetter', letterId: l.letterId, reason: 'Rejected at review' }, 'Letter rejected')}>Reject</button>
      </div>
    </section>
  );
}

const MISSING_FIELDS = ['transaction reference', 'transaction date', 'amount', 'customer reference', 'card token from the app', 'receipt', 'cancellation confirmation'] as const;

function UploadDocBox({ c, codes, hints, has, busy, reload, inline }: { c: DisputeCase; codes: ReasonCode[]; hints: Record<string, string[]>; has: Has; busy: boolean; reload: () => void; inline?: boolean }) {
  const toast = useToast();
  const [attName, setAttName] = useState('');
  const [attText, setAttText] = useState('');
  // Text files only. The server still refuses any attachment that contains a card number.
  const loadAttachmentFile = async (f: File, setName: (v: string) => void, setText: (v: string) => void) => {
    if (f.size > 200_000) { setName(''); setText(''); toast(`${f.name} is larger than 200 KB. Summarise it instead.`); return; }
    setName(f.name); setText(await f.text());
  };
  const [attBusy, setAttBusy] = useState(false);
  const open = !['closed', 'withdrawn', 'handed_off_fraud'].includes(c.status);
  const attach = async () => {
    if (!attName.trim() || !attText.trim()) return;
    setAttBusy(true);
    try {
      await api('POST', `/v1/disputes/${encodeURIComponent(c.id)}/attachments`, { name: attName.trim(), kind: 'text/plain', text: attText });
      toast('Evidence attached');
      setAttName('');
      setAttText('');
      reload();
    } catch (e) {
      toast((e as ApiError).message, 'error');
    } finally { setAttBusy(false); }
  };
  const fallbackItems = codes.find((x) => x.code === (c.evidenceSuggestion?.proposal.reasonCode ?? c.category?.reasonCode))?.evidence.map((e) => ({ ...e, satisfiedBy: null })) ?? [];
  const itemsList = c.evidenceSuggestion?.proposal.items?.length ? c.evidenceSuggestion.proposal.items : fallbackItems;
  const nextMissing = itemsList.find((i) => i.required && !i.satisfiedBy);
  if (!nextMissing) return null;
  const body = (
    <>
      <h4 id="att" style={{ margin: inline ? '12px 0 6px' : '0 0 6px' }}>Upload Document</h4>
      {DEMO_TOOLS && !attName && !attText && (() => {
        const baseSample = sampleDocument(nextMissing.label, {
          transactionId: c.intake.transactionId, cardToken: c.intake.cardToken, customerRef: c.intake.customerRef,
          transactionDate: c.intake.transactionDate, amountMinor: c.intake.amountMinor, currency: c.intake.currency,
          tradingName: c.merchant?.tradingName ?? 'Merchant', location: c.merchant?.location ?? '', descriptorOnStatement: c.merchant?.descriptorOnStatement ?? '',
        });
        const keywordHint = hints[nextMissing.id]?.[0];
        const sampleText = keywordHint ? `${baseSample.text}\nEvidence keyword: ${keywordHint}` : baseSample.text;
        return (
          <p style={{ margin: '6px 0' }}>
            <button type="button" className="ghost small" onClick={() => { setAttName(baseSample.name); setAttText(sampleText); }}>
              Attach Sample Doc ({nextMissing.label})
            </button>
          </p>
        );
      })()}
      {c.attachments.length === 0 ? <p className="small muted">No attachments yet.</p> : (
        <ul className="small" style={{ paddingLeft: 16, margin: '0 0 8px' }}>
          {c.attachments.map((a) => <li key={a.id}><span className="mono">{a.name}</span> ({a.kind})</li>)}
        </ul>
      )}
      {open && has('analyst', 'contact_agent') && (
        <div style={{ marginTop: 8 }}>
          <div className="row">
            <label htmlFor="att-name" className="sr-only">Attachment file name</label>
            <input id="att-name" value={attName} onChange={(e) => setAttName(e.target.value)} placeholder="File name (e.g. receipt.txt)" style={{ flex: 1 }} />
          </div>
          <div className="row" style={{ marginTop: 6 }}>
            <label htmlFor="att-text" className="sr-only">Attachment summary or text</label>
            <input id="att-text" value={attText} onChange={(e) => setAttText(e.target.value)} placeholder="Evidence text or summary (no card numbers)" style={{ flex: 1 }} />
            <button disabled={busy || attBusy || !attName.trim() || !attText.trim()} onClick={() => void attach()}>Attach</button>
          </div>
          <div className="row" style={{ marginTop: 6 }}>
            <label className="small" htmlFor="att-file">Or load a text file (.txt, .csv, .eml, .md, .json):</label>
            <input id="att-file" type="file" accept=".txt,.csv,.eml,.md,.json,text/plain,text/csv" onChange={(e) => { const f = e.target.files?.[0]; if (f) void loadAttachmentFile(f, setAttName, setAttText); e.target.value = ''; }} />
          </div>
          <p className="small muted" style={{ marginTop: 4 }}>PDFs and images are not read by the platform. Attach them in the source system and summarise them in the text box.</p>
        </div>
      )}
    </>
  );
  if (inline) return <div style={{ borderTop: '1px solid var(--border)', marginTop: 12 }}>{body}</div>;
  return <section className="panel" aria-labelledby="att">{body}</section>;
}

function SidePanels({ c, codes, hints, isolated, has, busy, reload }: { c: DisputeCase; codes: ReasonCode[]; hints: Record<string, string[]>; isolated: boolean; has: Has; busy: boolean; send: Send; reload: () => void }) {
  if (isolated || c.status !== 'gathering_evidence') return null;
  return <UploadDocBox c={c} codes={codes} hints={hints} has={has} busy={busy} reload={reload} />;
}

function OptionalSidePanels({ c, has, busy, send }: { c: DisputeCase; has: Has; busy: boolean; send: Send }) {
  const [note, setNote] = useState('');
  const [purpose, setPurpose] = useState('acknowledgement');
  const [missingFields, setMissingFields] = useState<string[]>([]);
  const [wReason, setWReason] = useState('');
  const open = !['closed', 'withdrawn', 'handed_off_fraud'].includes(c.status);
  const showLetterReq = ['awaiting_h1', 'awaiting_h3'].includes(c.status);
  const showWithdraw = ['categorising', 'awaiting_h1'].includes(c.status) || (has('contact_agent') && !['filed', 'awaiting_h6_maker', 'awaiting_h6_checker', 'awaiting_final_letter'].includes(c.status));
  const toggleMissing = (f: string) => setMissingFields((prev) => (prev.includes(f) ? prev.filter((x) => x !== f) : [...prev, f]));
  return (
    <>
      {open && showLetterReq && has('analyst', 'approver', 'contact_agent') && (
        <section className="panel" aria-labelledby="ltr">
          <h3 id="ltr">Request a letter</h3>
          <p className="small muted" style={{ marginBottom: 6 }}>Drafts a customer letter from an approved template. The letter then needs approval at H5 before it is sent.</p><div className="row"><label htmlFor="purpose" className="sr-only">Letter purpose</label><select id="purpose" value={purpose} onChange={(e) => setPurpose(e.target.value)}>{['acknowledgement', 'missing_information', 'temporary_credit', 'withdrawal'].map((p) => <option key={p} value={p}>{label(p)}</option>)}</select><button disabled={busy || (purpose === 'missing_information' && missingFields.length === 0)} onClick={() => void send({ type: 'RequestLetter', purpose, ...(purpose === 'missing_information' ? { missingFields } : {}) }, 'Letter drafted from an approved template')}>Draft from template</button></div>
          {purpose === 'missing_information' && (
            <div style={{ marginTop: 8 }}>
              <p className="small muted" style={{ marginBottom: 4 }}>Select missing fields to include:</p>
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                {MISSING_FIELDS.map((mf) => (
                  <label key={mf} className="small check-pill">
                    <input type="checkbox" checked={missingFields.includes(mf)} onChange={() => toggleMissing(mf)} />{mf}
                  </label>
                ))}
              </div>
            </div>
          )}
          <p className="small muted" style={{ marginTop: 4 }}>Letters are filled from approved templates and the case record only, then approved by a person.</p>
        </section>
      )}
      {open && showWithdraw && has('analyst', 'contact_agent') && (
        <section className="panel" aria-labelledby="wd">
          <h3 id="wd">Customer recognises the payment</h3>
          <div className="row"><label htmlFor="wr" className="sr-only">Reason</label><input id="wr" placeholder="What the customer said" value={wReason} onChange={(e) => setWReason(e.target.value)} /><button disabled={busy || wReason.trim().length < 3} onClick={() => void send({ type: 'Withdraw', reason: wReason }, 'Dispute withdrawn')}>Withdraw dispute</button></div>
        </section>
      )}
      <section className="panel" aria-labelledby="nt">
        <h3 id="nt">Notes</h3>
        {c.notes.length === 0 ? <p className="small muted">No notes.</p> : <ul className="small" style={{ paddingLeft: 16, margin: '0 0 8px' }}>{c.notes.map((n, i) => <li key={i}><span className="mono">{n.by}</span> · {when(n.at)}: {n.text}</li>)}</ul>}
        <div className="row">
          <label htmlFor="note" className="sr-only">Add a note</label>
          <input id="note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note (no card numbers)" style={{ flex: 1 }} />
          {DEMO_TOOLS && <button type="button" className="ghost small" onClick={() => setNote('Verified customer statement and merchant descriptor.')}>Input Sample Data</button>}
          <button disabled={busy || !note.trim()} onClick={() => { void send({ type: 'AddNote', text: note }, 'Note added'); setNote(''); }}>Add</button>
        </div>
      </section>
    </>
  );
}
