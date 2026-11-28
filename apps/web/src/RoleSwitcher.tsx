import { useEffect, useState } from 'react';
import { api, setToken, type Me } from './api';
import { DEMO_TOOLS } from './demo';
import './role.css';

// Demo only: switch between the consolidated personas without signing out.
// The switch uses the same development sign-in as the sign-in screen, so permissions are the persona's own.
type DevUser = { userId: string; displayName: string; roles: string[] };
const PERSONA_ORDER = [
  'cust.gld1', 'cc.priya', 'ana.meera', 'ana.ravi', 'apr.sana', 'apr.dev',
  'lead.arjun', 'adm.kiran', 'adm.leela', 'conduct.tara', 'cust.gld2',
];

export function RoleSwitcher({ me, onSwitch }: { me: Me; onSwitch: (m: Me) => void }) {
  const [users, setUsers] = useState<DevUser[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!DEMO_TOOLS) return;
    api<DevUser[]>('GET', '/v1/dev/users').then(setUsers).catch(() => setUsers([]));
  }, []);
  if (!DEMO_TOOLS || users.length === 0) return null;
  const ordered = [...users].sort((a, b) => PERSONA_ORDER.indexOf(a.userId) - PERSONA_ORDER.indexOf(b.userId));
  const switchTo = async (userId: string) => {
    setBusy(true);
    try {
      const { token } = await api<{ token: string }>('POST', '/v1/dev/login', { userId });
      setToken(token);
      onSwitch(await api<Me>('GET', '/v1/me'));
    } finally { setBusy(false); }
  };
  return (
    <span className="small role-switch">
      <label htmlFor="role-switch" className="muted">Role</label>
      <select id="role-switch" value={me.userId} disabled={busy} onChange={(e) => void switchTo(e.target.value)}>
        {ordered.map((u) => <option key={u.userId} value={u.userId}>{u.displayName}</option>)}
      </select>
    </span>
  );
}
