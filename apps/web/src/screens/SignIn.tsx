import { useEffect, useState } from 'react';
import { api, setToken, type Me } from '../api';
import { beginOidc, oidcConfigured } from '../auth';
import { Icon, initials } from '../icons';
import { ErrorState } from '../ui';

type DevUser = { userId: string; displayName: string; roles: string[] };

const PRIMARY_STAGE_ROLES: Record<string, string> = {
  'cust.gld1': 'Customer · Check payment & track disputes',
  'cc.priya': 'Stage 1 · Contact Agent (Intake & Recognition)',
  'ana.meera': 'Stage 2 · Analyst Queue A (Task 1 & Task 2: Reason Code & Evidence)',
  'apr.sana': 'Stage 3 · Approver 1 (Credit, Batch Filing & Settlement)',
  'lead.arjun': 'Oversight · Team Lead (Deadline Risk & Reassign)',
  'adm.kiran': 'Admin 1 · Kill Switches, Rules & KPIs',
  'conduct.tara': 'Conduct & Audit · Letters & Hash Chain',
};

const POINTS = [
  { icon: 'clock', text: 'Every network deadline tracked against the daily bulk-file cut-off, with escalation the day before.' },
  { icon: 'shield', text: 'Supervised by design: a person confirms every filing, money decision and customer letter.' },
  { icon: 'checkCircle', text: 'An independent Critic reviews each suggestion; card numbers never reach a model or a log.' },
];

export function SignIn({ onSignedIn, error }: { onSignedIn: (m: Me) => void; error?: Error | undefined }) {
  const [users, setUsers] = useState<DevUser[] | null>(null);
  const [selected, setSelected] = useState<DevUser | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('ridgeway-dev');
  const [showSecondary, setShowSecondary] = useState(false);
  const [err, setErr] = useState<Error | null>(error ?? null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!oidcConfigured()) api<DevUser[]>('GET', '/v1/dev/users').then(setUsers).catch(() => setUsers([]));
  }, []);

  const pick = (u: DevUser) => {
    setSelected(u);
    setUsername(u.userId);
    setPassword('ridgeway-dev');
    setErr(null);
  };

  const submitDev = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      const { token } = await api<{ token: string }>('POST', '/v1/dev/login', { userId: username.trim(), password });
      setToken(token);
      onSignedIn(await api<Me>('GET', '/v1/me'));
    } catch (e2) {
      setErr(e2 as Error);
      setBusy(false);
    }
  };

  const primaryUsers = (users ?? []).filter((u) => u.userId in PRIMARY_STAGE_ROLES);
  const secondaryUsers = (users ?? []).filter((u) => !(u.userId in PRIMARY_STAGE_ROLES));

  return (
    <div className="signin">
      <section className="signin-hero" aria-label="About Card Disputes">
        <span className="brand"><span className="brand-mark"><Icon name="card" size={18} /></span><span>Ridgeway Bank · Card Disputes</span></span>
        <div>
          <span className="signin-eyebrow">Supervised Operations Platform</span>
          <h1>Resolve every dispute before the network deadline.</h1>
          <p>Isolated per-stage workspaces for contact centre, analysts, approvers, team leads, conduct officers and administrators.</p>
        </div>
        <div style={{ display: 'grid', gap: 14 }}>
          <div className="signin-kpis">
            <div className="signin-kpi"><strong>Sequential</strong><span>Task-by-task workflow</span></div>
            <div className="signin-kpi"><strong>9 MCP</strong><span>Capability servers</span></div>
            <div className="signin-kpi"><strong>Zero PAN</strong><span>Luhn guard everywhere</span></div>
          </div>
          <ul className="signin-points">
            {POINTS.map((p) => <li key={p.text}><Icon name={p.icon} size={18} /><span>{p.text}</span></li>)}
          </ul>
        </div>
      </section>
      <main id="main" className="signin-form">
        <div className="signin-card">
          <h2 style={{ fontSize: 24 }}>Sign in</h2>
          <p className="muted" style={{ margin: '6px 0 24px' }}>Staff access only.</p>
          {err && <ErrorState error={err} />}
          {oidcConfigured() ? (
            <button className="primary" style={{ width: '100%', height: 44 }} onClick={() => void beginOidc()}>Sign in with bank identity</button>
          ) : selected ? (
            <form onSubmit={(e) => void submitDev(e)} aria-label="Staff credentials sign-in">
              <div className="row" style={{ marginBottom: 14, justifyContent: 'space-between' }}>
                <div className="row">
                  <span className="avatar" aria-hidden="true">{initials(selected.displayName)}</span>
                  <div>
                    <strong style={{ display: 'block', fontSize: 14 }}>{selected.displayName.replace(/\s*\(.*\)/, '')}</strong>
                    <span className="small muted">{PRIMARY_STAGE_ROLES[selected.userId] ?? selected.roles.join(', ')}</span>
                  </div>
                </div>
                <button type="button" className="ghost small" onClick={() => { setSelected(null); setErr(null); }}>← Switch staff</button>
              </div>
              <div className="field">
                <label htmlFor="signin-user">Username</label>
                <input id="signin-user" value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" />
              </div>
              <div className="field">
                <label htmlFor="signin-pass">Password</label>
                <input id="signin-pass" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
              </div>
              <button className="primary" type="submit" disabled={busy || !username.trim()} style={{ width: '100%', height: 44 }} autoFocus>
                {busy ? 'Signing in…' : 'Sign in'} <kbd>Enter</kbd>
              </button>
              <p className="small muted" style={{ marginTop: 10 }}>Pre-filled for development prototype. Press Enter to sign in.</p>
            </form>
          ) : (
            <section aria-labelledby="dev-title">
              <div className="row" style={{ marginBottom: 12 }}>
                <h3 id="dev-title" style={{ fontSize: 14 }}>Choose your stage role</h3>
                <span className="env">1 primary per stage</span>
              </div>
              {users === null ? <p className="muted">Loading users…</p> : users.length === 0 ? <p className="muted">Development sign-in is not available. Configure OIDC.</p> : (
                <>
                  <ul className="users">
                    {primaryUsers.map((u) => (
                      <li key={u.userId}>
                        <button onClick={() => pick(u)}>
                          <span className="avatar" aria-hidden="true">{initials(u.displayName)}</span>
                          <span className="who">
                            <strong>{u.displayName.replace(/\s*\(.*\)/, '')}</strong>
                            <span>{PRIMARY_STAGE_ROLES[u.userId]}</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {secondaryUsers.length > 0 && (
                    <div style={{ marginTop: 14 }}>
                      <button type="button" className="ghost small" onClick={() => setShowSecondary((s) => !s)} aria-expanded={showSecondary}>
                        {showSecondary ? 'Hide secondary checker / queue accounts' : `Need a second checker or queue account? (${secondaryUsers.length})`}
                      </button>
                      {showSecondary && (
                        <ul className="users" style={{ marginTop: 10 }}>
                          {secondaryUsers.map((u) => (
                            <li key={u.userId}>
                              <button onClick={() => pick(u)}>
                                <span className="avatar" aria-hidden="true">{initials(u.displayName)}</span>
                                <span className="who"><strong>{u.displayName}</strong><span>{u.roles.map((r) => r.replace('_', ' ')).join(', ')}</span></span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </>
              )}
              <p className="small muted" style={{ marginTop: 16 }}>This option does not exist in production, where staff sign in through the bank's identity provider with multi-factor authentication.</p>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}
