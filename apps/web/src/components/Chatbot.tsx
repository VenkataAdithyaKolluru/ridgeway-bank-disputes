import { useEffect, useRef, useState } from 'react';
import { ApiError, api, type Me } from '../api';
import { Icon } from '../icons';

type ChatMsg = { from: 'user' | 'bot'; text: string; links?: { label: string; href: string }[] };

const QUICK_PROMPTS = [
  'What do I do at this stage?',
  'Explain Critic findings',
  'Deadlines and SLA',
  'How do H4 batches work?',
];

export function Chatbot({ caseId, me }: { caseId?: string | undefined; me: Me }) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [msgs, setMsgs] = useState<ChatMsg[]>([
    { from: 'bot', text: `Hi ${(me.displayName ?? me.userId).split(' ')[0]} — ask me about your current stage, deadlines, Critic checks, or navigation. Card numbers are never allowed.` },
  ]);

  const ask = async (qText: string) => {
    const clean = qText.trim();
    if (!clean || busy) return;
    setInput('');
    setMsgs((m) => [...m, { from: 'user', text: clean }]);
    setBusy(true);
    try {
      const r = await api<{ reply: string; suggestedLinks: { label: string; href: string }[] }>('POST', '/v1/assistant/chat', {
        message: clean, ...(caseId ? { caseId } : {}),
      });
      setMsgs((m) => [...m, { from: 'bot', text: r.reply, links: r.suggestedLinks }]);
    } catch (e) {
      setMsgs((m) => [...m, { from: 'bot', text: (e as ApiError).message }]);
    } finally { setBusy(false); }
  };

  if (!open) {
    return (
      <button className="copilot-fab primary" onClick={() => setOpen(true)} aria-label="Open Staff Help Copilot">
        <Icon name="help" size={17} /><span>Help Copilot</span>
      </button>
    );
  }

  return (
    <aside className="copilot-panel" aria-label="Staff Help and Stage Copilot">
      <div className="copilot-head">
        <div>
          <strong>Staff Help Copilot</strong>
          <div className="small muted">{caseId ? `Scoped to ${caseId}` : 'General stage & workflow help'} · read-only</div>
        </div>
        <button className="ghost icon" onClick={() => setOpen(false)} aria-label="Close Staff Help Copilot">✕</button>
      </div>
      <div className="copilot-chips">
        {QUICK_PROMPTS.map((p) => <button key={p} type="button" className="small" disabled={busy} onClick={() => void ask(p)}>{p}</button>)}
      </div>
      <div className="copilot-log" aria-live="polite">
        {msgs.map((m, i) => (
          <div key={i} className={`chat-msg ${m.from}`}>
            <div>{m.text}</div>
            {m.links && m.links.length > 0 && (
              <div className="row" style={{ marginTop: 6 }}>
                {m.links.map((l) => <a key={l.href} className="chip" href={l.href}>{l.label} →</a>)}
              </div>
            )}
          </div>
        ))}
      </div>
      <form className="copilot-form" onSubmit={(e) => { e.preventDefault(); void ask(input); }}>
        <label htmlFor="copilot-input" className="sr-only">Ask the Staff Help Copilot</label>
        <input id="copilot-input" value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask stage help (no card numbers)…" autoComplete="off" />
        <button className="primary" type="submit" disabled={busy || !input.trim()}>Send</button>
      </form>
    </aside>
  );
}
