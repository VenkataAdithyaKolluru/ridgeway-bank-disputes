import { useState } from 'react';
import { ApiError, api, type Me } from '../api';
import { ErrorState, Loading, label, useAsync, useToast, when } from '../ui';

type Overview = {
  killSwitches: { capability: string; enabled: boolean }[];
  openDecisions: { id: string; question: string; flag: string; value: unknown }[];
  model: { primary: string; primaryRoutine: string; secondary: string; circuit: string; modelIdVerified: boolean };
  mcp: { server: string; writeAccess: string; tools: { name: string; access: string }[] }[];
  connectors?: { crm: string; cardPlatform: string; telephony: string; mobileApp: string; networkPortal: string; malwareScanner: string; telemetry: string; mtls: boolean };
  changeRequests: { id: string; kind: string; payload: Record<string, unknown>; requested_by: string; requested_at: string; status: string; decided_by: string | null }[];
  ruleVersions: { version: string; effectiveFrom: string; synthetic: boolean }[];
};
import { CostGovernance, type CostGov } from './CostGovernance';

type Metrics = Record<string, unknown> & { note: string | null; cost: Record<string, number | boolean>; models: { callsByRole: Record<string, number>; failovers: number; circuit: string }; critic: Record<string, number>; deadlines: Record<string, number>; gates: { overrideByGate: Record<string, { confirmed: number; overridden: number }>; rejected: number; timeouts: number }; security: Record<string, number>; volume: Record<string, number>; touchesPerDispute: number | null; agentUse: Record<string, { accepted: number; edited: number }> };

type ImpactReport = { regressionIssues: string[]; openCasesEvaluated: number; removedCodesAffectingOpenCases: { caseId: string; code: string; network: string }[]; windowChanges: { network: string; code: string; oldDays: number; newDays: number }[]; safeToSubmit: boolean };

export function Admin({ me }: { me: Me }) {
  const o = useAsync(() => api<Overview>('GET', '/v1/admin/overview'), []);
  const m = useAsync(() => api<Metrics>('GET', '/v1/admin/metrics'), []);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [ruleJson, setRuleJson] = useState('');
  const [impact, setImpact] = useState<ImpactReport | null>(null);
  const admin = me.roles.includes('admin');
  const simulate = async () => {
    setBusy(true);
    try {
      const table = JSON.parse(ruleJson);
      setImpact(await api<ImpactReport>('POST', '/v1/admin/rule-impact', { table }));
      toast('Rule impact simulated');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally { setBusy(false); }
  };
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast(ok); o.reload(); m.reload(); } catch (e) { const err = e as ApiError; toast(`${err.message}${err.issues ? ': ' + err.issues.join('; ') : ''}`, 'error'); } finally { setBusy(false); }
  };
  return (
    <section aria-labelledby="a-title">
      <div className="page-head"><h1 id="a-title">Administration</h1><span className="small muted">Changes to kill switches, rule tables and system prompts need a second administrator.</span></div>
      {o.loading && !o.data ? <Loading /> : o.error ? <ErrorState error={o.error} retry={o.reload} /> : (
        <>
          <div className="grid2">
            <section className="panel" aria-labelledby="ks">
              <h3 id="ks">Capabilities</h3>
              <table><thead><tr><th>Capability</th><th>State</th><th></th></tr></thead><tbody>
                {o.data!.killSwitches.map((k) => (
                  <tr key={k.capability}><td>{label(k.capability)}</td><td>{k.enabled ? <span className="chip critic-pass">● On</span> : <span className="chip risk-overdue">■ Off</span>}</td>
                    <td>{admin && <button disabled={busy} onClick={() => void run(() => api('POST', '/v1/admin/change-requests', { kind: 'kill_switch', capability: k.capability, enabled: !k.enabled }), 'Change requested; a second administrator must approve')}>Request {k.enabled ? 'off' : 'on'}</button>}</td></tr>
                ))}
              </tbody></table>
            </section>
            <section className="panel" aria-labelledby="cr">
              <h3 id="cr">Change requests</h3>
              {o.data!.changeRequests.length === 0 ? <p className="small muted">No change requests.</p> : (
                <table><thead><tr><th>Request</th><th>Status</th><th></th></tr></thead><tbody>
                  {o.data!.changeRequests.map((c) => (
                    <tr key={c.id}>
                      <td><span className="mono">{c.id}</span> {label(c.kind)} {c.kind === 'kill_switch' ? `${String(c.payload.capability)} → ${c.payload.enabled ? 'on' : 'off'}` : ''}<div className="small muted">by {c.requested_by} · {when(c.requested_at)}</div></td>
                      <td className="small">{c.status}{c.decided_by ? ` by ${c.decided_by}` : ''}</td>
                      <td>{admin && c.status === 'pending' && (c.requested_by === me.userId ? <span className="small muted">Needs another administrator</span> : (
                        <div className="row"><button disabled={busy} onClick={() => void run(() => api('POST', `/v1/admin/change-requests/${c.id}/decide`, { decision: 'approved' }), 'Change approved and applied')}>Approve</button><button className="danger" disabled={busy} onClick={() => void run(() => api('POST', `/v1/admin/change-requests/${c.id}/decide`, { decision: 'rejected' }), 'Change rejected')}>Reject</button></div>
                      ))}</td>
                    </tr>
                  ))}
                </tbody></table>
              )}
            </section>
          </div>
          <div className="grid2">
            <section className="panel" aria-labelledby="od">
              <h3 id="od">Open decisions (spec 17)</h3>
              <div className="table-wrap" style={{ border: 0 }}><table><thead><tr><th>Decision</th><th>Current setting</th></tr></thead><tbody>
                {o.data!.openDecisions.map((d) => <tr key={d.id}><td><span className="mono">{d.id}</span> {d.question}<div className="small muted mono">{d.flag}</div></td><td>{typeof d.value === 'boolean' ? (d.value ? 'On' : 'Off') : label(String(d.value))}</td></tr>)}
              </tbody></table></div>
            </section>
            <section className="panel" aria-labelledby="md">
              <h3 id="md">Models and rules</h3>
              <dl className="facts">
                <dt>Primary</dt><dd className="mono">{o.data!.model.primary}</dd>
                <dt>Primary routine tier</dt><dd className="mono">{o.data!.model.primaryRoutine}</dd>
                <dt>Secondary</dt><dd className="mono">{o.data!.model.secondary}</dd>
                <dt>Circuit</dt><dd>{o.data!.model.circuit}</dd>
                <dt>Model id verified</dt><dd>{o.data!.model.modelIdVerified ? 'Yes' : <strong style={{ color: 'var(--warning)' }}>▲ Not verified (OD5)</strong>}</dd>
                <dt>Rule versions</dt><dd>{o.data!.ruleVersions.map((r) => `${r.version} from ${r.effectiveFrom}${r.synthetic ? ' (synthetic)' : ''}`).join(', ')}</dd>
              </dl>
            </section>
          </div>
          <section className="panel" aria-labelledby="mcp">
            <h3 id="mcp">MCP capability servers</h3>
            <div className="table-wrap" style={{ border: 0 }}><table><thead><tr><th>Server</th><th>Write access</th><th>Tools</th></tr></thead><tbody>
              {o.data!.mcp.map((s) => <tr key={s.server}><td className="mono">{s.server}</td><td>{s.writeAccess}</td><td className="small">{s.tools.map((t, i) => <span key={t.name}>{i > 0 && ', '}<span className="mono">{t.name}</span> ({label(t.access)})</span>)}</td></tr>)}
            </tbody></table></div>
          </section>
          {o.data!.connectors && (
            <section className="panel" aria-labelledby="conn">
              <h3 id="conn">Connectors and platform controls</h3>
              <dl className="facts">
                <dt>CRM sync</dt><dd className="mono">{o.data!.connectors.crm}</dd>
                <dt>Card platform</dt><dd className="mono">{o.data!.connectors.cardPlatform}</dd>
                <dt>Telephony / Mobile app</dt><dd className="mono">{o.data!.connectors.telephony} / {o.data!.connectors.mobileApp}</dd>
                <dt>Network portal</dt><dd className="mono">{o.data!.connectors.networkPortal}</dd>
                <dt>Malware scanner</dt><dd className="mono">{o.data!.connectors.malwareScanner}</dd>
                <dt>OTLP telemetry / mTLS</dt><dd className="mono">{o.data!.connectors.telemetry} / {o.data!.connectors.mtls ? 'mTLS active' : 'TLS only'}</dd>
              </dl>
            </section>
          )}
          <section className="panel" aria-labelledby="imp">
            <h3 id="imp">Rule-table impact simulator (spec 9.2)</h3>
            <p className="small muted" style={{ marginBottom: 8 }}>Simulate a candidate rule-table JSON against open cases and deadline windows before submitting a dual-control change.</p>
            <label htmlFor="rule-json" className="sr-only">Candidate rule table JSON</label>
            <textarea id="rule-json" value={ruleJson} onChange={(e) => setRuleJson(e.target.value)} placeholder='Paste candidate RuleTable JSON (version, effectiveFrom, approvedBy, networks)...' />
            <div className="row" style={{ marginTop: 8 }}>
              <button disabled={busy || !ruleJson.trim()} onClick={() => void simulate()}>Simulate impact</button>
              <button type="button" className="ghost small" onClick={() => setRuleJson(JSON.stringify({
                version: '2099.01',
                effectiveFrom: '2099-01-01',
                approvedBy: ['network.liaison', 'compliance.officer'],
                networks: {
                  NETWORK_A: { reasonCodes: [{ code: 'A-10', label: 'Goods or services not received', categories: ['not_received'], chargebackWindowDays: 90, representmentWindowDays: 45, evidence: [{ id: 'receipt', label: 'Order confirmation', required: true }] }] },
                  NETWORK_B: { reasonCodes: [{ code: 'B-20', label: 'Duplicate processing', categories: ['duplicate'], chargebackWindowDays: 90, representmentWindowDays: 45, evidence: [{ id: 'statement', label: 'Duplicate statement entry', required: true }] }] },
                },
              }, null, 2))}>Load sample rule table</button>
              {impact && <span className={`chip ${impact.safeToSubmit ? 'critic-pass' : 'risk-overdue'}`}>{impact.safeToSubmit ? 'Safe to submit' : 'Issues detected'}</span>}
            </div>
            {impact && (
              <div className="small" style={{ marginTop: 8 }}>
                Evaluated {impact.openCasesEvaluated} open case(s) · {impact.regressionIssues.length} regression issue(s) · {impact.removedCodesAffectingOpenCases.length} open case code removal(s) · {impact.windowChanges.length} filing window change(s).
                {impact.regressionIssues.length > 0 && <div className="muted">{impact.regressionIssues.join('; ')}</div>}
              </div>
            )}
          </section>
        </>
      )}
      {m.loading && !m.data ? <Loading what="Loading metrics" /> : m.error ? <ErrorState error={m.error} retry={m.reload} /> : (
        <section className="panel" aria-labelledby="mt">
          <h3 id="mt">Operating metrics</h3>
          {m.data!.note && <p className="notice warn small">{m.data!.note}</p>}
          <CostGovernance data={(m.data as unknown as { costGovernance: CostGov }).costGovernance} />
          <div className="grid3">
            <Fact k="Cases" v={`${m.data!.volume.cases} (${m.data!.volume.open} open)`} />
            <Fact k="Missed-deadline write-offs" v={`${(m.data as unknown as { kpis: { missedDeadlineWriteOffs: { cases: number; amountMinor: number } } }).kpis.missedDeadlineWriteOffs.cases} cases, INR ${((m.data as unknown as { kpis: { missedDeadlineWriteOffs: { amountMinor: number } } }).kpis.missedDeadlineWriteOffs.amountMinor / 100).toLocaleString('en-IN')}`} />
            <Fact k="Representment win rate" v={(() => { const r = (m.data as unknown as { kpis: { representmentWinRate: number | null } }).kpis.representmentWinRate; return r === null ? 'no outcomes yet' : `${Math.round(r * 100)}%`; })()} />
            <Fact k="Median resolution" v={(() => { const d = (m.data as unknown as { kpis: { medianResolutionDays: number | null } }).kpis.medianResolutionDays; return d === null ? 'no closed cases yet' : `${d} days`; })()} />
            <Fact k="Model cost per dispute" v={`USD ${m.data!.cost.modelUsdPerDispute}`} />
            <Fact k="Month to date" v={`USD ${m.data!.cost.monthToDateUsd} of ${m.data!.cost.monthlyCeilingUsd}${m.data!.cost.alert ? ' · ▲ above 80%' : ''}`} />
            <Fact k="Failovers" v={String(m.data!.models.failovers)} />
            <Fact k="Calls by model role" v={Object.entries(m.data!.models.callsByRole).map(([r, n]) => `${r} ${n}`).join(', ') || 'none'} />
            <Fact k="Critic block rate" v={`${(Number(m.data!.critic.blockRate) * 100).toFixed(1)}%`} />
            <Fact k="Filed before deadline" v={`${m.data!.deadlines.filedBeforeDeadline} of ${m.data!.deadlines.filed}`} />
            <Fact k="Escalations / breaches" v={`${m.data!.deadlines.escalations} / ${m.data!.deadlines.breaches}`} />
            <Fact k="People per closed dispute" v={m.data!.touchesPerDispute === null ? 'No closed cases' : String(m.data!.touchesPerDispute)} />
            <Fact k="Override rate by gate" v={Object.entries(m.data!.gates.overrideByGate).map(([g, x]) => `${g} ${x.overridden}/${x.confirmed}`).join(', ') || 'none'} />
            <Fact k="PAN alerts" v={String(m.data!.security.panAlerts)} />
            <Fact k="Malware blocked" v={String(m.data!.security.malwareBlocked ?? 0)} />
            <Fact k="Denied tool calls" v={String(m.data!.security.deniedToolCalls)} />
          </div>
          <h3 style={{ marginTop: 16 }}>Suggestions accepted or edited, by analyst</h3>
          {Object.keys(m.data!.agentUse).length === 0 ? <p className="small muted">No confirmations yet.</p> : (
            <table><thead><tr><th>Analyst</th><th className="num">Accepted</th><th className="num">Edited</th></tr></thead><tbody>
              {Object.entries(m.data!.agentUse).map(([u, x]) => <tr key={u}><td className="mono">{u}</td><td className="num">{x.accepted}</td><td className="num">{x.edited}</td></tr>)}
            </tbody></table>
          )}
        </section>
      )}
    </section>
  );
}
const Fact = ({ k, v }: { k: string; v: string }) => <div><div className="small muted">{k}</div><div>{v}</div></div>;
