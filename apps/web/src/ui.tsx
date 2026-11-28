import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Critic, Risk } from './api';
import { Icon } from './icons';

export const inr = (minor: number) => {
  const [i, f] = (minor / 100).toFixed(2).split('.') as [string, string];
  const last3 = i.slice(-3);
  const rest = i.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `INR ${rest ? rest + ',' : ''}${last3}.${f}`;
};
export const when = (iso: string) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
export const label = (s: string) => s.replace(/_/g, ' ');
export const sentence = (s: string) => { const t = label(s); return t.charAt(0).toUpperCase() + t.slice(1); };
const EVENT: Record<string, string> = {
  'case.created': 'Dispute raised', 'category.suggested': 'Category suggested', 'evidence.suggested': 'Evidence checklist suggested',
  'gate.opened': 'Waiting for a person', 'gate.confirmed': 'Confirmed by a person', 'gate.rejected': 'Rejected by a person', 'gate.partial': 'First approval recorded',
  'gate.timeout': 'Gate timed out', 'deadline.escalated': 'Escalated: deadline at risk', 'filing.submitted': 'Filed in the bulk file', 'filing.item_rejected': 'Filing item rejected',
  'network.outcome': 'Network response received', 'posting.prepared': 'Posting prepared', 'letter.requested': 'Letter requested', 'letter.drafted': 'Letter drafted from template',
  'letter.sent': 'Letter sent', 'case.closed': 'Case closed', 'case.withdrawn': 'Withdrawn', 'case.reassigned': 'Reassigned', 'note.added': 'Note added', 'note.agent': 'Agent note',
  'fraud.handoff': 'Handed to Fraud Risk', 'agent.unavailable': 'Agent unavailable: manual handling', 'budget.exceeded': 'Token budget exceeded', 'command.rejected': 'Action refused',
  'agent.model_call': 'Model call', 'agent.tool_call': 'Tool call', 'agent.tool_denied': 'Tool call denied', 'agent.output_invalid': 'Model output discarded', 'crm.summary': 'CRM summary updated',
};
export const eventText = (t: string) => EVENT[t] ?? sentence(t.replace('.', ' '));
/** Internal plumbing events, hidden by default in the activity feed. */
export const isNoiseEvent = (t: string) => ['agent.tool_call', 'agent.model_call', 'crm.summary'].includes(t);
export function ago(iso: string): string {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  const abs = Math.abs(s);
  const f = (n: number, u: string) => `${n} ${u}${n === 1 ? '' : 's'}`;
  const v = abs < 60 ? 'just now' : abs < 3600 ? f(Math.round(abs / 60), 'min') : abs < 86400 ? f(Math.round(abs / 3600), 'hour') : f(Math.round(abs / 86400), 'day');
  return v === 'just now' ? v : s >= 0 ? `${v} ago` : `in ${v}`;
}
export const reducedMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

const STATUS: Record<string, string> = {
  categorising: 'Categorising', awaiting_h1: 'H1 category review', awaiting_h2: 'H2 temporary credit', gathering_evidence: 'Gathering evidence',
  awaiting_h3: 'H3 reason code and evidence', queued_for_filing: 'H4 queued for filing', filed: 'Filed with network', awaiting_h6_maker: 'H6 prepare posting',
  awaiting_h6_checker: 'H6 check posting', awaiting_final_letter: 'H5 final letter', closed: 'Closed', withdrawn: 'Withdrawn', handed_off_fraud: 'Transferred to Fraud Risk', awaiting_customer_info: 'Awaiting Customer Info',
};
export const statusText = (s: string) => STATUS[s] ?? label(s);
export const StatusChip = ({ status }: { status: string }) => <span className={`chip status status-${status}`}><span className="dot" aria-hidden="true" />{statusText(status)}</span>;

export function RiskChip({ risk }: { risk: Risk }) {
  const h = risk.hoursRemaining;
  const span = Math.abs(h) >= 48 ? `${Math.round(h / 24)}d` : `${h}h`;
  if (risk.level === 'overdue') return <span className="chip risk-overdue"><span aria-hidden="true">■</span> Past safe filing</span>;
  if (risk.level === 'at_risk') return <span className="chip risk-at_risk"><span aria-hidden="true">▲</span> At risk · {span} left</span>;
  return <span className="chip risk-on_track"><span aria-hidden="true">○</span> On track · {span}</span>;
}

export function CriticChip({ critic }: { critic: Critic }) {
  if (critic.verdict === 'block') return <span className="chip critic-block"><span aria-hidden="true">✕</span> Blocked by Critic</span>;
  if (critic.verdict === 'pass_with_flags') return <span className="chip critic-pass_with_flags"><span aria-hidden="true">!</span> Critic flags ({critic.findings.length})</span>;
  return <span className="chip critic-pass"><span aria-hidden="true">✓</span> Critic passed</span>;
}

export function CriticFindings({ critic }: { critic: Critic }) {
  if (!critic.findings.length) return null;
  return (
    <ul className="findings">
      {critic.findings.map((f, i) => <li key={i} className={f.severity}><span className="gate">{f.ruleId}</span> {f.severity === 'block' ? 'blocks' : 'flags'}: {f.message}</li>)}
    </ul>
  );
}

export const Basis = ({ text }: { text: string }) => <p className="basis"><strong>Basis:</strong> {text}</p>;

/** Skeleton placeholder while data loads. Announced to screen readers as a status. */
export function Loading({ what = 'Loading', rows = 5 }: { what?: string; rows?: number }) {
  return (
    <div className="skeleton-wrap" role="status" aria-live="polite">
      <span className="sr-only">{what}…</span>
      <div className="skeleton-stats" aria-hidden="true">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton sk-tile" />)}</div>
      <div className="skeleton-table" aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => <div key={i} className="sk-row"><div className="skeleton sk-a" /><div className="skeleton sk-b" /><div className="skeleton sk-c" /></div>)}
      </div>
    </div>
  );
}
export const Empty = ({ children, icon = 'inbox' }: { children: ReactNode; icon?: string }) => (
  <div className="state"><span className="state-icon"><Icon name={icon} size={22} /></span>{children}</div>
);

/** Animates a number from 0 to its value once; static when reduced motion is requested. */
export function CountUp({ value }: { value: number }) {
  const [n, setN] = useState(reducedMotion() ? value : 0);
  useEffect(() => {
    if (reducedMotion()) { setN(value); return; }
    let raf = 0;
    const start = performance.now();
    const step = (t: number) => {
      const p = Math.min(1, (t - start) / 600);
      setN(Math.round(value * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{n}</>;
}

/** KPI tile. Values are always computed from live data; never placeholders. */
export function Stat({ label, value, note, icon, tone, active, onClick }: { label: string; value: ReactNode; note?: string; icon: string; tone?: 'danger' | 'warn' | undefined; active?: boolean; onClick?: () => void }) {
  const body = (
    <>
      <span className="stat-label"><span className="stat-icon"><Icon name={icon} size={15} /></span>{label}</span>
      <span className="stat-value">{typeof value === 'number' ? <CountUp value={value} /> : value}</span>
      {note && <span className="stat-note">{note}</span>}
    </>
  );
  return onClick
    ? <button type="button" className={`stat interactive ${tone ?? ''} ${active ? 'active' : ''}`} onClick={onClick} aria-pressed={active}>{body}</button>
    : <div className={`stat ${tone ?? ''}`}>{body}</div>;
}

export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
  return (
    <div className="notice block" role="alert">
      <p><strong>Could not load.</strong> {error.message}</p>
      {retry && <button onClick={retry} style={{ marginTop: 8 }}><Icon name="refresh" size={16} />Try again</button>}
    </div>
  );
}

/** Progress from a start instant to a target instant, e.g. received to latest safe filing. */
export function TimeBar({ from, to, level, labelText }: { from: string; to: string; level: Risk['level']; labelText: string }) {
  const total = Date.parse(to) - Date.parse(from);
  const pct = total > 0 ? Math.max(0, Math.min(100, ((Date.now() - Date.parse(from)) / total) * 100)) : 100;
  return (
    <div className="timebar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label={labelText}>
      <div className={`timebar-fill ${level}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export type StepState = 'done' | 'current' | 'todo' | 'skipped';
/**
 * A process shown as ordered steps. Each step is unlocked only when the one before it is done.
 * Text carries the state: "Done", "Waiting for <who>", "Locked until <previous step>", so colour is never the only cue.
 */
export function ProcessSteps({ steps, label }: { steps: { key: string; label: string; state: StepState; owner?: string; unlockedBy?: string }[]; label: string }) {
  return (
    <ol className="stepper" aria-label={label}>
      {steps.map((s, i) => {
        const hint = s.state === 'done' ? 'Done'
          : s.state === 'current' ? (s.owner ? `Waiting for ${s.owner}` : 'In progress')
          : s.state === 'skipped' ? 'Not required'
          : s.unlockedBy ? `Locked until ${s.unlockedBy}` : 'Not started';
        return (
          <li key={s.key} className={`step ${s.state}`} aria-current={s.state === 'current' ? 'step' : undefined}>
            <span className="step-dot" aria-hidden="true">{s.state === 'done' ? <Icon name="check" size={12} /> : i + 1}</span>
            <span className="step-label">
              {s.label}
              <span className="step-hint">{hint}</span>
              <span className="sr-only"> ({s.state === 'todo' ? 'locked' : s.state})</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** The dispute lifecycle, in the order the gates must be passed. Each step names the role that acts at it. */
const LIFECYCLE: { key: string; label: string; statuses: string[]; owner: string }[] = [
  { key: 'intake', label: 'Intake', statuses: ['categorising'], owner: 'the system' },
  { key: 'h1', label: 'H1 Category', statuses: ['awaiting_h1'], owner: 'an analyst in the queue' },
  { key: 'h2', label: 'H2 Credit', statuses: ['awaiting_h2'], owner: 'an approver (temporary credit)' },
  { key: 'h3', label: 'H3 Evidence', statuses: ['gathering_evidence', 'awaiting_h3'], owner: 'an analyst (attach evidence, then confirm)' },
  { key: 'h4', label: 'H4 Filing', statuses: ['queued_for_filing'], owner: 'an approver (batch approval)' },
  { key: 'net', label: 'Network', statuses: ['filed'], owner: 'an approver (network response)' },
  { key: 'h6', label: 'H6 Posting', statuses: ['awaiting_h6_maker', 'awaiting_h6_checker'], owner: 'an analyst to prepare, then a different approver to check' },
  { key: 'h5', label: 'H5 Letter', statuses: ['awaiting_final_letter'], owner: 'an approver (customer letter)' },
  { key: 'done', label: 'Closed', statuses: ['closed'], owner: '' },
];
export function Stepper({ status, resumeStatus }: { status: string; resumeStatus?: string | null }) {
  const terminal = ['withdrawn', 'handed_off_fraud'].includes(status);
  // A case waiting for customer information stays on the step it paused at.
  const effective = status === 'awaiting_customer_info' ? (resumeStatus ?? 'awaiting_h1') : status;
  const idx = LIFECYCLE.findIndex((s) => s.statuses.includes(effective));
  const steps = LIFECYCLE.map((s, i) => {
    const state: StepState = terminal ? (i === 0 ? 'done' : 'skipped') : i < idx || status === 'closed' ? 'done' : i === idx ? 'current' : 'todo';
    return { key: s.key, label: s.label, state, owner: s.owner, unlockedBy: i > 0 ? LIFECYCLE[i - 1]!.label : undefined };
  });
  return <ProcessSteps steps={steps} label="Dispute progress" />;
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, set] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: true });
  const run = useCallback(() => {
    set((s) => ({ ...s, loading: true, error: undefined }));
    fn().then((data) => set({ data, loading: false })).catch((error: Error) => set({ error, loading: false }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(run, [run]);
  return { ...state, reload: run };
}

/** Single-key shortcuts, ignored while typing in a field. */
export function useShortcuts(map: Record<string, () => void>, enabled = true) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    if (!enabled) return;
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.ctrlKey || e.metaKey || e.altKey || ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName) || t.isContentEditable) return;
      const key = e.shiftKey && e.key.length === 1 ? `Shift+${e.key.toUpperCase()}` : e.key;
      const f = ref.current[key];
      if (f) { e.preventDefault(); f(); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [enabled]);
}

type Toast = { id: number; msg: string; kind: 'ok' | 'error' };
const ToastCtx = createContext<(msg: string, kind?: 'ok' | 'error') => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setList((l) => l.filter((t) => t.id !== id)), []);
  const show = useCallback((msg: string, kind: 'ok' | 'error' = 'ok') => {
    const id = ++seq.current;
    setList((l) => [...l.slice(-3), { id, msg, kind }]);
    window.setTimeout(() => dismiss(id), kind === 'error' ? 8000 : 5000);
  }, [dismiss]);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div className="toasts" aria-live="assertive" role="status">
        {list.map((t) => (
          <div key={t.id} className={`toast ${t.kind === 'error' ? 'error' : ''}`}>
            <Icon name={t.kind === 'error' ? 'alert' : 'checkCircle'} size={18} />
            <span className="toast-msg">{t.msg}</span>
            <button className="toast-close" onClick={() => dismiss(t.id)} aria-label="Dismiss notification">×</button>
            <span className="toast-timer" style={{ animationDuration: t.kind === 'error' ? '8s' : '5s' }} aria-hidden="true" />
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);
