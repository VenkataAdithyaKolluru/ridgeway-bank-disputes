import type { Platform } from '@rw/workflows';

// Metrics from the audit trail (spec 10.1, JTBD 9). Agent use is tracked as accepted, edited or
// rejected suggestions per analyst.

export async function computeMetrics(p: Platform, now: string) {
  const ev = await p.store.listAudit({ limit: 100_000 });
  const cases = await p.store.listCases('system', { limit: 100_000 });
  const calls = ev.filter((e) => e.type === 'agent.model_call');
  const cost = calls.reduce((s, e) => s + Number(e.payload.costUsd ?? 0), 0);
  const tokens = calls.reduce((s, e) => s + Number(e.payload.tokensIn ?? 0) + Number(e.payload.tokensOut ?? 0), 0);
  const byRole: Record<string, number> = {};
  for (const e of calls) byRole[e.modelRole ?? 'unknown'] = (byRole[e.modelRole ?? 'unknown'] ?? 0) + 1;
  const suggestions = ev.filter((e) => e.type === 'category.suggested' || e.type === 'evidence.suggested');
  const blocks = suggestions.filter((e) => e.payload.critic === 'block').length;
  const flags = suggestions.filter((e) => e.payload.critic === 'pass_with_flags').length;
  const confirmed = ev.filter((e) => e.type === 'gate.confirmed');
  const overrideByGate: Record<string, { confirmed: number; overridden: number }> = {};
  const perAnalyst: Record<string, { accepted: number; edited: number }> = {};
  for (const e of confirmed) {
    const g = e.gate ?? '?';
    overrideByGate[g] ??= { confirmed: 0, overridden: 0 };
    overrideByGate[g].confirmed++;
    if (e.payload.overridden === true) overrideByGate[g].overridden++;
    if (g === 'H1' || g === 'H3') {
      perAnalyst[e.actorId] ??= { accepted: 0, edited: 0 };
      if (e.payload.overridden === true) perAnalyst[e.actorId]!.edited++; else perAnalyst[e.actorId]!.accepted++;
    }
  }
  const rejectedAtGate = ev.filter((e) => e.type === 'gate.rejected').length;
  const filings = ev.filter((e) => e.type === 'filing.submitted');
  const monthStart = now.slice(0, 7);
  const monthCost = calls.filter((e) => e.at.startsWith(monthStart)).reduce((s, e) => s + Number(e.payload.costUsd ?? 0), 0);
  const open = cases.filter((c) => !['closed', 'withdrawn', 'handed_off_fraud'].includes(c.status));
  const closed = cases.filter((c) => c.status === 'closed');
  return {
    generatedAt: now,
    note: p.config.LLM_PRIMARY_PROVIDER === 'stub' ? 'Model figures come from the stub provider and do not reflect real model cost or quality.' : null,
    costGovernance: (() => {
      const perDispute = cases.length ? cost / cases.length : 0;
      const useCases: Record<string, { calls: number; costUsd: number }> = {};
      for (const e of calls) {
        const name = (e.actorId ?? 'unknown').replace(/^agent:/, '');
        useCases[name] ??= { calls: 0, costUsd: 0 };
        useCases[name]!.calls++;
        useCases[name]!.costUsd += Number(e.payload.costUsd ?? 0);
      }
      const monthlyVolume = 52_000; // brief: disputes per month
      const projectedMonthlyUsd = perDispute * monthlyVolume;
      const ceiling = p.config.MONTHLY_COST_CEILING_USD;
      return {
        averageCostPerDisputeUsd: Number(perDispute.toFixed(4)),
        monthlyVolume,
        projectedMonthlyUsd: Number(projectedMonthlyUsd.toFixed(2)),
        ceilingUsd: ceiling,
        alertAboveUsd: ceiling * p.config.COST_ALERT_FRACTION,
        projectionOverCeiling: projectedMonthlyUsd > ceiling,
        useCases: Object.entries(useCases).map(([name, v]) => ({ name, calls: v.calls, costUsd: Number(v.costUsd.toFixed(4)), share: cost ? Number((v.costUsd / cost).toFixed(4)) : 0 })),
        governance: {
          ownership: p.config.OD3_OUTCOME_OWNER,
          autonomy: 'Supervised. The system proposes; a person confirms every filing, money decision and customer message.',
          pci: 'Zero card numbers. Blocked at intake, in outbound calls, in logs and audit, and in model input.',
          conduct: 'Approved templates only. No generated text reaches a customer about money.',
        },
      };
    })(),
    kpis: (() => {
      // Write-off exposure: open cases whose network deadline has passed without a filing. Those are the write-offs the brief describes.
      const missed = cases.filter((c) => !c.filing?.filedAt && !['closed', 'withdrawn', 'handed_off_fraud'].includes(c.status) && Date.parse(c.deadlines.networkDeadline) < Date.parse(now));
      const won = cases.filter((c) => c.filing?.outcome === 'won').length;
      const lost = cases.filter((c) => c.filing?.outcome === 'lost').length;
      const days = closed.map((c) => (Date.parse(c.updatedAt) - Date.parse(c.createdAt)) / 86_400_000).sort((a, b) => a - b);
      const median = days.length ? days[Math.floor(days.length / 2)]! : null;
      return {
        missedDeadlineWriteOffs: { cases: missed.length, amountMinor: missed.reduce((s, c) => s + c.intake.amountMinor, 0) },
        representmentWinRate: won + lost ? round(won / (won + lost)) : null,
        medianResolutionDays: median === null ? null : round(median),
        definitions: 'Write-offs: open cases past the network deadline with no filing. Win rate: network outcomes won over won plus lost. Resolution: closed cases, from creation to last update (closure time is not stored separately).',
      };
    })(),
    volume: { cases: cases.length, open: open.length, closed: closed.length, withdrawn: cases.filter((c) => c.status === 'withdrawn').length, fraudHandoffs: cases.filter((c) => c.status === 'handed_off_fraud').length },
    cost: { modelUsdTotal: round(cost), modelUsdPerDispute: cases.length ? round(cost / cases.length) : 0, tokensPerDispute: cases.length ? Math.round(tokens / cases.length) : 0, monthToDateUsd: round(monthCost), monthlyCeilingUsd: p.config.MONTHLY_COST_CEILING_USD, alert: monthCost >= p.config.MONTHLY_COST_CEILING_USD * p.config.COST_ALERT_FRACTION },
    models: { callsByRole: byRole, failovers: calls.filter((e) => e.payload.failover === true).length, circuit: p.router.breaker.state },
    critic: { suggestions: suggestions.length, blockRate: suggestions.length ? round(blocks / suggestions.length) : 0, flagRate: suggestions.length ? round(flags / suggestions.length) : 0 },
    gates: { overrideByGate, rejected: rejectedAtGate, timeouts: ev.filter((e) => e.type === 'gate.timeout').length },
    agentUse: perAnalyst,
    deadlines: {
      filed: filings.length,
      filedBeforeDeadline: filings.filter((e) => e.payload.beforeDeadline === true).length,
      escalations: ev.filter((e) => e.type === 'deadline.escalated').length,
      breaches: open.filter((c) => c.status !== 'filed' && now > c.deadlines.networkDeadline).length,
    },
    touchesPerDispute: closed.length ? round(closed.reduce((s, c) => s + c.touchedBy.length, 0) / closed.length) : null,
    security: {
      panAlerts: p.panAlerts.length,
      malwareBlocked: ev.filter((e) => e.type === 'attachment.rejected_malware' || (e.type === 'email.triaged' && e.payload.malwareDetected === true)).length,
      injectionFlaggedEmails: (await p.store.listEmails()).filter((e) => (e.payload as { injectionMarkers?: boolean }).injectionMarkers).length,
      deniedToolCalls: ev.filter((e) => e.type === 'agent.tool_denied').length,
      invalidOutputs: ev.filter((e) => e.type === 'agent.output_invalid').length,
    },
  };
}
const round = (n: number) => Math.round(n * 10000) / 10000;
