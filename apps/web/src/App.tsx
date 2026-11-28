import { useEffect, useRef, useState } from 'react';
import { api, onAuthLost, setToken, type DisputeCase, type Me } from './api';
import { completeOidc } from './auth';
import { ErrorState, Loading, reducedMotion, useShortcuts } from './ui';
import { CommandPalette, type PaletteAction } from './palette';
import { SignIn } from './screens/SignIn';
import { Queue } from './screens/Queue';
import { CaseView } from './screens/CaseView';
import { Batch } from './screens/Batch';
import { Risk } from './screens/Risk';
import { Admin } from './screens/Admin';
import { Intake } from './screens/Intake';
import { Emails } from './screens/Emails';
import { ContactEmails } from './screens/ContactEmails';
import { ContactHome } from './screens/ContactHome';
import { RoleSwitcher } from './RoleSwitcher';
import { Portal } from './screens/Portal';
import { Audit } from './screens/Audit';
import { Prompts } from './screens/Prompts';
import { CustomerHelp } from './screens/CustomerHelp';
import { Chatbot } from './components/Chatbot';
import { Icon, initials } from './icons';

type Theme = 'light' | 'dark';
const store = { get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } } };
const NAV: { href: string; label: string; icon: string; section: string; roles: string[] }[] = [
  // Grouped in the order a dispute moves through the bank: customer, intake, assignment, operations, batch, then oversight.
  { href: '#/portal', label: 'My disputes', icon: 'inbox', section: 'Customer Portal', roles: ['customer'] },
  { href: '#/home', label: 'Dashboard', icon: 'inbox', section: 'Intake & Triage', roles: ['contact_agent'] },
  { href: '#/intake', label: 'Manual intake', icon: 'plus', section: 'Intake & Triage', roles: ['contact_agent', 'analyst'] },
  { href: '#/emails', label: 'Email intake', icon: 'mail', section: 'Intake & Triage', roles: ['analyst', 'contact_agent', 'lead'] },
  { href: '#/queue', label: 'My queue', icon: 'inbox', section: 'Case Assignment & Queue', roles: ['analyst', 'lead'] },
  { href: '#/risk', label: 'Deadline risk', icon: 'clock', section: 'Case Assignment & Queue', roles: ['lead'] },
  { href: '#/approvals', label: 'Approvals', icon: 'checkCircle', section: 'Operations & Approvals', roles: ['approver'] },
  { href: '#/batch', label: 'Filing batch', icon: 'layers', section: 'Daily Batch', roles: ['approver', 'lead'] },
  { href: '#/audit', label: 'Letters and audit', icon: 'shield', section: 'Admin, KPIs & Governance', roles: ['conduct', 'auditor'] },
  { href: '#/prompts', label: 'Prompt preferences', icon: 'sliders', section: 'Admin, KPIs & Governance', roles: ['analyst', 'lead'] },
  { href: '#/admin', label: 'Administration', icon: 'settings', section: 'Admin, KPIs & Governance', roles: ['admin', 'lead'] },
  { href: '#/customer-help', label: 'Cardholder helper', icon: 'help', section: 'Support', roles: ['analyst', 'lead', 'conduct'] },
];
const IDLE_MS = 15 * 60_000;

function useHash() {
  const [h, setH] = useState(location.hash || '#/');
  useEffect(() => { const f = () => setH(location.hash || '#/'); window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return h;
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [boot, setBoot] = useState<{ loading: boolean; error?: Error }>({ loading: true });
  const [theme, setTheme] = useState<Theme>(() => (store.get('theme') as Theme) ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  const [help, setHelp] = useState(false);
  const [palette, setPalette] = useState(false);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const hash = useHash();
  const idle = useRef<number>(0);

  useEffect(() => { document.documentElement.dataset.theme = theme; store.set('theme', theme); }, [theme]);
  useEffect(() => {
    onAuthLost(() => setMe(null));
    completeOidc().then(async (t) => { if (t) { setToken(t); setMe(await api<Me>('GET', '/v1/me')); } setBoot({ loading: false }); }).catch((error: Error) => setBoot({ loading: false, error }));
  }, []);
  useEffect(() => {
    if (!me) return;
    const reset = () => { window.clearTimeout(idle.current); idle.current = window.setTimeout(() => { setToken(null); setMe(null); }, IDLE_MS); };
    reset();
    for (const e of ['keydown', 'pointerdown'] as const) window.addEventListener(e, reset);
    return () => { window.clearTimeout(idle.current); for (const e of ['keydown', 'pointerdown'] as const) window.removeEventListener(e, reset); };
  }, [me]);
  useShortcuts({ '?': () => setHelp(true), '/': () => setPalette(true), Escape: () => setHelp(false) }, Boolean(me));
  useEffect(() => {
    if (!me) return;
    const h = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); } };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [me]);
  // Sidebar count badges, refreshed on navigation.
  // Badges show work waiting for this person. They refresh on navigation and every minute while the page is open.
  useEffect(() => {
    if (!me) return;
    const refresh = () => {
      const jobs: Promise<void>[] = [];
      if (me.roles.includes('analyst')) jobs.push(api<DisputeCase[]>('GET', '/v1/disputes?view=queue').then((r) => setCounts((c) => ({ ...c, queue: r.length }))));
      if (me.roles.includes('approver')) jobs.push(api<DisputeCase[]>('GET', '/v1/disputes?view=approvals').then((r) => setCounts((c) => ({ ...c, approvals: r.filter((x) => x.status !== 'awaiting_final_letter' || x.letters.some((l) => l.status === 'awaiting_h5')).length }))));
      if (me.roles.includes('admin')) jobs.push(api<{ changeRequests: { status: string }[] }>('GET', '/v1/admin/overview').then((o) => setCounts((c) => ({ ...c, admin: o.changeRequests.filter((x) => x.status === 'pending').length }))));
      void Promise.allSettled(jobs);
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
  }, [me, hash]);

  // Hooks must run before the early returns below. Titles name the screen for tabs, history and screen readers.
  useEffect(() => {
    const page = (hash || '').replace(/^#\/?/, '').split('/')[0] ?? '';
    const names: Record<string, string> = {
      home: 'Dashboard', portal: 'My disputes', intake: 'Manual intake', queue: 'My queue', approvals: 'Approvals', batch: 'Filing batch', risk: 'Deadline risk', emails: 'Email intake',
      audit: 'Letters and audit', prompts: 'Prompt preferences', admin: 'Administration', 'customer-help': 'Cardholder helper', case: 'Case',
    };
    document.title = `${names[page] ?? 'Dispute'} · Ridgeway Bank Card Disputes`;
  }, [hash]);
  if (boot.loading) return <Loading what="Starting" />;
  if (!me) return <SignIn onSignedIn={setMe} error={boot.error} />;

  const items = NAV.filter((n) => n.roles.some((r) => me.roles.includes(r)));
  const route = hash.replace(/^#\/?/, '');
  const [page, arg] = route.split('/');
  const home = items[0]?.href.slice(2) ?? 'queue';
  const current = page || home;
  const toggleTheme = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    const apply = () => { document.documentElement.dataset.theme = next; setTheme(next); };
    const vt = (document as Document & { startViewTransition?: (cb: () => void) => unknown }).startViewTransition;
    if (vt && !reducedMotion()) vt.call(document, apply); else apply();
  };
  const signOut = () => { setToken(null); setMe(null); };
  const actions: PaletteAction[] = [
    ...items.map((n) => ({ id: n.href, label: n.label, icon: n.icon, group: 'Go to' as const, run: () => { location.hash = n.href; } })),
    { id: 'theme', label: `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`, icon: theme === 'dark' ? 'sun' : 'moon', group: 'Actions', run: toggleTheme },
    { id: 'help', label: 'Show keyboard shortcuts', icon: 'help', group: 'Actions', run: () => setHelp(true) },
    { id: 'out', label: 'Sign out', icon: 'logout', group: 'Actions', run: signOut },
  ];
  let body;
  switch (current) {
    case 'intake': body = <Intake />; break;
    case 'home': body = <ContactHome me={me} />; break;
    case 'portal': body = <Portal />; break;
    case 'queue': body = <Queue view="queue" title="My queue" me={me} />; break;
    case 'approvals': body = <Queue view="approvals" title="Approvals" me={me} />; break;
    case 'case': body = arg ? <CaseView id={decodeURIComponent(arg)} me={me} /> : <ErrorState error={new Error('No case selected')} />; break;
    case 'batch': body = <Batch me={me} />; break;
    case 'risk': body = <Risk me={me} />; break;
    // Contact agents get the simple autofill list. Analysts and leads get the full triage view.
    case 'emails': body = me.roles.includes('analyst') || me.roles.includes('lead') ? <Emails /> : <ContactEmails />; break;
    case 'audit': body = <Audit />; break;
    case 'prompts': body = <Prompts me={me} />; break;
    case 'admin': body = <Admin me={me} />; break;
    case 'customer-help': body = <CustomerHelp />; break;
    default: body = <ErrorState error={new Error('Page not found')} />;
  }
  return (
    <div className="app-shell">
      <a className="skip" href="#main">Skip to content</a>
      <nav className="nav" aria-label="Main">
        <a className="nav-brand" href={`#/${home}`}>
          <span className="brand-mark"><Icon name="card" size={18} /></span>
          <span className="nav-brand-text"><strong>Ridgeway Bank</strong><span>Card Disputes Platform</span></span>
        </a>
        {items.map((n, i) => (
          <span key={n.href} style={{ display: 'contents' }}>
            {(i === 0 || items[i - 1]!.section !== n.section) && <span className="nav-section" aria-hidden="true">{n.section}</span>}
            <a href={n.href} aria-current={current === n.href.slice(2) ? 'page' : undefined}><Icon name={n.icon} /><span className="nav-label">{n.label}</span>{counts[n.href.slice(2)] ? <span className="badge" aria-label={`${counts[n.href.slice(2)]} waiting`}>{counts[n.href.slice(2)]}</span> : null}</a>
          </span>
        ))}
        <div className="nav-foot">
          <strong><Icon name="shield" size={14} />Supervised mode</strong>
          Every filing, credit decision and customer letter is confirmed by a person.
        </div>
      </nav>
      <div className="workspace">
        <header className="topbar">
          <a className="topbar-mobile-brand" href={`#/${home}`}><span className="brand-mark" style={{ width: 30, height: 30 }}><Icon name="card" size={15} /></span><span>Ridgeway</span></a>
          {me.environment.synthetic && <span className="env" title="All records are synthetic test data"><span>Synthetic<span className="hide-sm"> data · {me.environment.engine} engine</span></span></span>}
          <span className="spacer" />
          <button className="search-trigger" onClick={() => setPalette(true)} aria-label="Open command palette"><Icon name="search" size={16} /><span className="hide-sm">Search cases or jump to…</span><kbd className="hide-sm">Ctrl K</kbd></button>
          <button className="ghost icon" onClick={toggleTheme} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`} title="Theme"><Icon name={theme === 'dark' ? 'sun' : 'moon'} /></button>
          <button className="ghost icon" onClick={() => setHelp(true)} aria-label="Keyboard shortcuts" title="Keyboard shortcuts"><Icon name="help" /></button>
          <span className="user">
            <span className="avatar" aria-hidden="true">{initials(me.displayName ?? me.userId)}</span>
            <span className="user-meta"><strong>{(me.displayName ?? me.userId).replace(/\s*\(.*\)/, '')}</strong><span>{me.roles.map((r) => r.replace('_', ' ')).join(', ')}</span></span>
          </span>
          <RoleSwitcher me={me} onSwitch={(m) => { setMe(m); if (!location.hash.startsWith('#/case/')) location.hash = '#/'; }} />
          <button className="ghost icon" onClick={signOut} aria-label="Sign out" title="Sign out"><Icon name="logout" /></button>
        </header>
        <main id="main" tabIndex={-1}><div key={`${me.userId}:${route || home}`} className="page">{body}</div></main>
      </div>
      {!me.roles.includes('customer') && <Chatbot me={me} caseId={current === 'case' && arg ? decodeURIComponent(arg) : undefined} />}
      {help && (
        <dialog open aria-labelledby="help-title" onKeyDown={(e) => e.key === 'Escape' && setHelp(false)}>
          <h3 id="help-title">Keyboard shortcuts</h3>
          <table style={{ marginTop: 8 }}><tbody>
            <tr><td><kbd>j</kbd> <kbd>k</kbd></td><td>Move through a list</td></tr>
            <tr><td><kbd>Enter</kbd></td><td>Open the selected case</td></tr>
            <tr><td><kbd>c</kbd></td><td>Confirm the suggested action at the open gate</td></tr>
            <tr><td><kbd>a</kbd></td><td>Approve (temporary credit, posting, letter, batch item)</td></tr>
            <tr><td><kbd>Shift</kbd>+<kbd>A</kbd></td><td>Approve all items that passed the Critic</td></tr>
            <tr><td><kbd>b</kbd></td><td>Back to the list</td></tr>
            <tr><td><kbd>Ctrl</kbd>+<kbd>K</kbd> or <kbd>/</kbd></td><td>Search cases, pages and actions</td></tr>
            <tr><td><kbd>?</kbd></td><td>Show this help</td></tr>
          </tbody></table>
          <button autoFocus onClick={() => setHelp(false)} style={{ marginTop: 16 }}>Close</button>
        </dialog>
      )}
      <CommandPalette open={palette} onClose={() => setPalette(false)} actions={actions} />
    </div>
  );
}
