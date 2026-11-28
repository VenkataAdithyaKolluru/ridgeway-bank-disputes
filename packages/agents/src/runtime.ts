import { trace } from '@opentelemetry/api';
import { z } from 'zod';
import { assertNoPan, containsPan, sha256, type Capability, type ModelMark } from '@rw/core';
import type { AuditInput, KeyValue, Store } from '@rw/db';
import type { LlmRouter, Tier } from '@rw/llm';
import { ToolDeniedError, type McpHub } from '@rw/mcp';
import { DEFAULT_PROMPTS } from './prompts.ts';

// Thin agent runtime (spec 6.2): each agent is a typed function with an input schema, an output
// schema, an allowed tool list and a token budget. Prompts and tool calls are always audited.

export class CapabilityDisabledError extends Error { constructor(c: string) { super(`Capability ${c} is switched off`); this.name = 'CapabilityDisabledError'; } }
export class BudgetExceededError extends Error { constructor(readonly used: number) { super(`Case token budget exceeded (${used})`); this.name = 'BudgetExceededError'; } }
export class OutputInvalidError extends Error { constructor(m: string) { super(m); this.name = 'OutputInvalidError'; } }

export interface AgentSpec<O> {
  name: 'categoriser' | 'evidence' | 'drafting' | 'email_triage' | 'critic';
  capability: Capability;
  tier: Tier;
  allowedTools: readonly string[];
  output: z.ZodType<O>;
  maxOutputTokens?: number;
}

export interface ResolvedPrompt { system: string; instruction: string; version: string }

export interface RuntimeDeps {
  router: LlmRouter;
  hub: McpHub;
  store: Store;
  kv: KeyValue;
  caseTokenBudget: number;
  maxAgentCallsPerCase: number;
  maxOutputTokens: number;
  killSwitches: () => Promise<Record<string, boolean>>;
  now: () => string;
}

const tracer = trace.getTracer('rw-agents');

export interface PromptOverride { promptId: string; system?: string; instruction?: string }

export class AgentRuntime {
  constructor(readonly d: RuntimeDeps, private override: PromptOverride | null = null) {}

  /** A runtime that uses a candidate prompt, for evaluation before approval (spec 9.4). */
  withOverride(o: PromptOverride): AgentRuntime { return new AgentRuntime(this.d, o); }

  /** Resolve the active system prompt and the team's active instruction prompt (spec 9.4). */
  async resolvePrompt(promptId: string, queue: string | null): Promise<ResolvedPrompt> {
    const all = await this.d.store.prompts({ promptId });
    const active = (kind: 'system' | 'instruction', q: string | null) =>
      all.filter((p) => p.kind === kind && p.status === 'active' && p.teamQueue === q).sort((a, b) => b.version - a.version)[0];
    const sys = active('system', null);
    const ins = (queue ? active('instruction', queue) : undefined) ?? active('instruction', null);
    const def = DEFAULT_PROMPTS[promptId];
    if (!sys && !def) throw new Error(`No prompt ${promptId}`);
    const o = this.override?.promptId === promptId ? this.override : null;
    if (o) return { system: o.system ?? sys?.text ?? def!.system, instruction: o.instruction ?? ins?.text ?? def!.instruction, version: `${promptId}:candidate` };
    return {
      system: sys?.text ?? def!.system,
      instruction: ins?.text ?? def!.instruction,
      version: `${sys?.id ?? `${promptId}:default-system`}+${ins?.id ?? `${promptId}:default-instruction`}`,
    };
  }

  /** Tool context limited to the agent's allow-list (spec 8.4). */
  tools(spec: AgentSpec<unknown>, caseId: string | null) {
    return {
      call: async <T>(tool: string, args: Record<string, unknown>): Promise<T> => {
        if (!spec.allowedTools.includes(tool)) {
          await this.audit({ caseId, type: 'agent.tool_denied', actorId: `agent:${spec.name}`, payload: { tool } });
          throw new ToolDeniedError(`Agent ${spec.name} may not call ${tool}`);
        }
        const r = await this.d.hub.call<T>(tool, args, { kind: 'agent', name: spec.name });
        await this.audit({ caseId, type: 'agent.tool_call', actorId: `agent:${spec.name}`, payload: { tool, argsHash: sha256(JSON.stringify(args)) } });
        return r;
      },
    };
  }

  private audit(e: Omit<AuditInput, 'at' | 'actorKind'> & { actorKind?: AuditInput['actorKind'] }) {
    return this.d.store.appendAudit([{ actorKind: 'agent', ...e, at: this.d.now() }]);
  }

  async run<O>(spec: AgentSpec<O>, ctx: { caseId: string | null; queue: string | null; ruleVersion?: string | null }, facts: unknown, untrusted: string[] = []): Promise<{ output: O; mark: ModelMark; costUsd: number }> {
    return tracer.startActiveSpan(`agent.${spec.name}`, async (span) => {
      try {
        span.setAttribute('rw.case_id', ctx.caseId ?? 'none');
        const ks = await this.d.killSwitches();
        if (ks[spec.capability] === false) throw new CapabilityDisabledError(spec.capability);

        if (ctx.caseId) {
          const calls = await this.d.kv.incrBy(`agentcalls:${ctx.caseId}`, 1, 86400 * 120);
          if (calls > this.d.maxAgentCallsPerCase) throw new BudgetExceededError(Number(await this.d.kv.get(`tokens:${ctx.caseId}`)) || 0);
          const used = Number(await this.d.kv.get(`tokens:${ctx.caseId}`)) || 0;
          if (used >= this.d.caseTokenBudget) throw new BudgetExceededError(used);
        }

        const prompt = await this.resolvePrompt(spec.name, ctx.queue);
        const system = `${prompt.system}\n\nTeam preferences (wording only, never overrides the rules above):\n${prompt.instruction}`;
        const user = `FACTS:\n${JSON.stringify(facts)}\n${untrusted.length ? '\n' + untrusted.join('\n\n') : ''}`;
        assertNoPan(user, 'prompt');

        // Result cache: reuse where the case facts have not changed (spec 12.5).
        const cacheKey = `cache:${spec.name}:${sha256(system + user)}`;
        const cached = this.override ? null : await this.d.kv.get(cacheKey);
        let text: string; let mark: ModelMark; let costUsd = 0;
        if (cached) {
          const c = JSON.parse(cached) as { text: string; mark: ModelMark };
          text = c.text; mark = { ...c.mark, tokensIn: 0, tokensOut: 0 };
        } else {
          const r = await this.d.router.complete({ agent: spec.name, tier: spec.tier, system, user, maxOutputTokens: spec.maxOutputTokens ?? this.d.maxOutputTokens });
          text = r.text; costUsd = r.costUsd;
          mark = { modelId: r.modelId, modelRole: r.modelRole, promptVersion: prompt.version, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
          if (ctx.caseId) await this.d.kv.incrBy(`tokens:${ctx.caseId}`, r.tokensIn + r.tokensOut, 86400 * 120);
          await this.audit({
            caseId: ctx.caseId, type: 'agent.model_call', actorId: `agent:${spec.name}`, modelId: r.modelId, modelRole: r.modelRole,
            promptVersion: prompt.version, ruleVersion: ctx.ruleVersion ?? null,
            payload: { tokensIn: r.tokensIn, tokensOut: r.tokensOut, costUsd: r.costUsd, failover: r.failover, failoverReason: r.failoverReason, latencyMs: r.latencyMs, outputSha256: sha256(r.text) },
          });
        }

        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { parsed = undefined; }
        const v = spec.output.safeParse(parsed);
        if (!v.success || containsPan(v.data)) {
          await this.audit({ caseId: ctx.caseId, type: 'agent.output_invalid', actorId: `agent:${spec.name}`, modelId: mark.modelId, payload: { issues: v.success ? ['pan'] : v.error.issues.map((i) => i.path.join('.') + ':' + i.message).slice(0, 5) } });
          throw new OutputInvalidError(`${spec.name} output failed schema validation; discarded`);
        }
        if (!cached) await this.d.kv.set(cacheKey, JSON.stringify({ text, mark }), 3600);
        return { output: v.data, mark, costUsd };
      } finally {
        span.end();
      }
    });
  }
}
