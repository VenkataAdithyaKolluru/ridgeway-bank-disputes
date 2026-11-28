import { useState } from 'react';

export type CostGov = {
  averageCostPerDisputeUsd: number; monthlyVolume: number; projectedMonthlyUsd: number; ceilingUsd: number; alertAboveUsd: number;
  projectionOverCeiling: boolean;
  useCases: { name: string; calls: number; costUsd: number; share: number }[];
  governance: { ownership: string; autonomy: string; pci: string; conduct: string };
};

const UNRECOGNISED_SHARE = 0.31; // brief: 31% of disputes are "I don't recognise this transaction"
const usd = (n: number) => `USD ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const OWNERS: Record<string, string> = { unassigned: 'Not yet assigned', cards: 'Cards', operations: 'Operations', customer_experience: 'Customer Experience' };
const USE_CASE: Record<string, string> = {
  categoriser: 'Reason-code suggestion (categoriser)',
  evidence: 'Evidence checklist',
  critic: 'Critic check',
  drafting: 'Letter drafting',
  email_triage: 'Email triage',
};

export function CostGovernance({ data }: { data: CostGov }) {
  const [deflection, setDeflection] = useState(70); // percent of unrecognised disputes resolved by the merchant descriptor check
  const saving = data.projectedMonthlyUsd * UNRECOGNISED_SHARE * (deflection / 100);
  return (
    <section className="panel" aria-labelledby="cg-title" style={{ marginTop: 16 }}>
      <h3 id="cg-title">Cost and governance</h3>
      <p className="small muted">AI cost is taken from the logged model calls. Projections use the brief's volume of {data.monthlyVolume.toLocaleString('en-US')} disputes a month.</p>

      <div className="grid3" style={{ marginTop: 10 }}>
        <div className="stat"><span className="small muted">Average AI cost per dispute</span><strong>{usd(data.averageCostPerDisputeUsd)}</strong></div>
        <div className="stat"><span className="small muted">Projected monthly AI cost</span><strong>{usd(data.projectedMonthlyUsd)}</strong><span className="small muted">at {data.monthlyVolume.toLocaleString('en-US')} disputes</span></div>
        <div className="stat"><span className="small muted">Monthly budget</span><strong>{usd(data.ceilingUsd)}</strong><span className="small muted">alert above {usd(data.alertAboveUsd)}</span></div>
      </div>
      {data.projectionOverCeiling && <p className="notice block small" role="alert" style={{ marginTop: 10 }}>The projected monthly cost is above the budget. Review the use cases below.</p>}

      <h3 style={{ marginTop: 16 }}>Cost by use case</h3>
      {data.useCases.length === 0 ? <p className="small muted">No model calls have been logged yet.</p> : (
        <div className="table-wrap" style={{ border: 0 }}>
          <table>
            <caption className="sr-only">Model cost by use case</caption>
            <thead><tr><th scope="col">Use case</th><th scope="col" className="num">Calls</th><th scope="col" className="num">Cost (USD)</th><th scope="col" className="num">Share</th></tr></thead>
            <tbody>
              {data.useCases.map((u) => (
                <tr key={u.name}><td>{USE_CASE[u.name] ?? u.name}</td><td className="num">{u.calls}</td><td className="num">{u.costUsd.toFixed(4)}</td><td className="num">{Math.round(u.share * 100)}%</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3 style={{ marginTop: 16 }}>What deflection saves</h3>
      <p className="small muted">About {Math.round(UNRECOGNISED_SHARE * 100)}% of disputes are "I don't recognise this transaction". When the customer sees the merchant's name and location first, many of these never reach the AI pipeline.</p>
      <div className="field">
        <label htmlFor="defl">Share of unrecognised-merchant disputes resolved by the descriptor check: <strong>{deflection}%</strong></label>
        <input id="defl" type="range" min={0} max={100} step={5} value={deflection} onChange={(e) => setDeflection(Number(e.target.value))} />
      </div>
      <p className="small">Monthly AI cost after deflection: <strong>{usd(data.projectedMonthlyUsd - saving)}</strong> (saving {usd(saving)} a month)</p>

      <h3 style={{ marginTop: 16 }}>Governance rules in force</h3>
      <dl className="facts">
        <dt>Ownership</dt><dd>{OWNERS[data.governance.ownership] ?? data.governance.ownership}</dd>
        <dt>Autonomy</dt><dd>{data.governance.autonomy}</dd>
        <dt>PCI guardrail</dt><dd>{data.governance.pci}</dd>
        <dt>Conduct rule</dt><dd>{data.governance.conduct}</dd>
        <dt>Monthly budget</dt><dd>{usd(data.ceilingUsd)} ceiling, alert at {usd(data.alertAboveUsd)}. Set by the approved configuration (open decision 6).</dd>
      </dl>
    </section>
  );
}
