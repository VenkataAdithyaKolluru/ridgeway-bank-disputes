import { PanDetectedError, containsPan, type AppConfig } from '@rw/core';

// LLM router (spec 11): primary and secondary providers, per-call failover, circuit breaker,
// audit marker for the model that produced each output. Both providers are reached through the
// bank's AI gateway in production (base URLs are configuration).

export type ModelRole = 'primary' | 'secondary' | 'stub';
export type Tier = 'routine' | 'full';

export interface LlmRequest {
  agent: string;
  tier: Tier;
  system: string;
  user: string;
  maxOutputTokens: number;
}
export interface ProviderResult { text: string; tokensIn: number; tokensOut: number }
export interface LlmResponse extends ProviderResult {
  modelId: string;
  modelRole: ModelRole;
  failover: boolean;
  failoverReason: string | null;
  latencyMs: number;
  costUsd: number;
}

export type ProviderErrorKind = 'server' | 'rate_limit' | 'timeout' | 'network' | 'client';
export class ProviderError extends Error {
  constructor(readonly kind: ProviderErrorKind, message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}
export class AllModelsFailedError extends Error {
  constructor(readonly reasons: string[]) {
    super(`All models failed: ${reasons.join('; ')}`);
    this.name = 'AllModelsFailedError';
  }
}

export interface Provider {
  readonly name: string;
  call(req: LlmRequest, model: string, signal: AbortSignal): Promise<ProviderResult>;
}

const classify = (status: number): ProviderErrorKind => (status === 429 ? 'rate_limit' : status >= 500 ? 'server' : 'client');

async function post(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (signal.aborted) throw new ProviderError('timeout', 'Model call timed out');
    throw new ProviderError('network', `Network error: ${(e as Error).message}`);
  }
  if (!res.ok) throw new ProviderError(classify(res.status), `HTTP ${res.status}`); // body not logged: may echo prompt
  return res.json();
}

export function geminiProvider(baseUrl: string, apiKey: string): Provider {
  return {
    name: 'gemini',
    async call(req, model, signal) {
      const j = (await post(`${baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': apiKey }, {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [{ role: 'user', parts: [{ text: req.user }] }],
        generationConfig: { responseMimeType: 'application/json', maxOutputTokens: req.maxOutputTokens, temperature: 0 },
      }, signal)) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
      const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
      if (!text) throw new ProviderError('server', 'Empty response');
      return { text, tokensIn: j.usageMetadata?.promptTokenCount ?? 0, tokensOut: j.usageMetadata?.candidatesTokenCount ?? 0 };
    },
  };
}

export function openAiCompatibleProvider(baseUrl: string, apiKey: string): Provider {
  return {
    name: 'openai-compatible',
    async call(req, model, signal) {
      const j = (await post(`${baseUrl.replace(/\/$/, '')}/chat/completions`, { authorization: `Bearer ${apiKey}` }, {
        model,
        messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }],
        response_format: { type: 'json_object' },
        max_tokens: req.maxOutputTokens,
        temperature: 0,
      }, signal)) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      const text = j.choices?.[0]?.message?.content ?? '';
      if (!text) throw new ProviderError('server', 'Empty response');
      return { text, tokensIn: j.usage?.prompt_tokens ?? 0, tokensOut: j.usage?.completion_tokens ?? 0 };
    },
  };
}

/** Deterministic test double for CI and the offline evaluation harness. Never used with real data. */
export function stubProvider(handlers: Record<string, (req: LlmRequest) => unknown>): Provider {
  return {
    name: 'stub',
    async call(req) {
      const h = handlers[req.agent];
      if (!h) throw new ProviderError('client', `No stub handler for ${req.agent}`);
      const text = JSON.stringify(h(req));
      return { text, tokensIn: Math.ceil((req.system.length + req.user.length) / 4), tokensOut: Math.ceil(text.length / 4) };
    },
  };
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private probing = false;
  constructor(private threshold: number, private cooldownMs: number, private now: () => number = Date.now) {}
  get state(): 'closed' | 'open' | 'half_open' {
    if (this.openedAt === null) return 'closed';
    return this.now() - this.openedAt >= this.cooldownMs ? 'half_open' : 'open';
  }
  /** Returns true if a call to the protected provider may be attempted. */
  allow(): boolean {
    const s = this.state;
    if (s === 'closed') return true;
    if (s === 'half_open' && !this.probing) { this.probing = true; return true; }
    return false;
  }
  success() { this.failures = 0; this.openedAt = null; this.probing = false; }
  failure() {
    this.probing = false;
    this.failures++;
    if (this.openedAt !== null || this.failures >= this.threshold) this.openedAt = this.now();
  }
}

export interface Endpoint { provider: Provider; model: string; routineModel?: string; priceInPerM: number; priceOutPerM: number }
export interface RouterEvent { type: 'failover' | 'circuit_open' | 'model_call' | 'all_failed'; agent: string; modelId?: string; modelRole?: ModelRole; reason?: string; costUsd?: number; tokensIn?: number; tokensOut?: number }

export class LlmRouter {
  readonly breaker: CircuitBreaker;
  constructor(
    private primary: Endpoint,
    private secondary: Endpoint,
    private opts: { timeoutMs: number; failureThreshold: number; cooldownMs: number; onEvent?: (e: RouterEvent) => void; now?: () => number },
  ) {
    this.breaker = new CircuitBreaker(opts.failureThreshold, opts.cooldownMs, opts.now);
  }

  /** Wrap both providers, for example to capture prompts during evaluation. */
  tap(wrap: (p: Provider) => Provider): void {
    this.primary = { ...this.primary, provider: wrap(this.primary.provider) };
    this.secondary = { ...this.secondary, provider: wrap(this.secondary.provider) };
  }
  get secondaryEndpoint(): Endpoint { return this.secondary; }

  private async attempt(ep: Endpoint, role: ModelRole, req: LlmRequest): Promise<LlmResponse> {
    // Spec 11.3: routine classification uses the lower-cost primary tier.
    const model = role === 'primary' && req.tier === 'routine' && ep.routineModel ? ep.routineModel : ep.model;
    const started = Date.now();
    const r = await ep.provider.call(req, model, AbortSignal.timeout(this.opts.timeoutMs));
    if (containsPan(r.text)) throw new PanDetectedError('model output');
    const costUsd = (r.tokensIn * ep.priceInPerM + r.tokensOut * ep.priceOutPerM) / 1_000_000;
    return { ...r, modelId: `${ep.provider.name}:${model}`, modelRole: ep.provider.name === 'stub' ? 'stub' : role, failover: role === 'secondary', failoverReason: null, latencyMs: Date.now() - started, costUsd };
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    if (containsPan(req.system) || containsPan(req.user)) throw new PanDetectedError('prompt');
    const emit = this.opts.onEvent ?? (() => {});
    let reason: string;
    if (this.breaker.allow()) {
      try {
        const r = await this.attempt(this.primary, 'primary', req);
        this.breaker.success();
        emit({ type: 'model_call', agent: req.agent, modelId: r.modelId, modelRole: r.modelRole, costUsd: r.costUsd, tokensIn: r.tokensIn, tokensOut: r.tokensOut });
        return r;
      } catch (e) {
        if (!(e instanceof ProviderError) || e.kind === 'client') throw e; // no failover on bad request or PAN block
        this.breaker.failure();
        reason = e.kind;
      }
    } else {
      reason = 'circuit_open';
      emit({ type: 'circuit_open', agent: req.agent });
    }
    try {
      const r = await this.attempt(this.secondary, 'secondary', req);
      emit({ type: 'failover', agent: req.agent, modelId: r.modelId, modelRole: 'secondary', reason, costUsd: r.costUsd, tokensIn: r.tokensIn, tokensOut: r.tokensOut });
      return { ...r, failover: true, failoverReason: reason };
    } catch (e) {
      emit({ type: 'all_failed', agent: req.agent, reason: `${reason}; secondary: ${(e as Error).message}` });
      throw new AllModelsFailedError([reason, (e as Error).message]);
    }
  }
}

function endpointFromConfig(kind: AppConfig['LLM_PRIMARY_PROVIDER'], base: string, key: string, stubs: Record<string, (r: LlmRequest) => unknown>): Provider {
  if (kind === 'gemini') return geminiProvider(base, key);
  if (kind === 'openai-compatible') return openAiCompatibleProvider(base, key);
  return stubProvider(stubs);
}

export function routerFromConfig(c: AppConfig, stubs: Record<string, (r: LlmRequest) => unknown>, onEvent?: (e: RouterEvent) => void): LlmRouter {
  return new LlmRouter(
    {
      provider: endpointFromConfig(c.LLM_PRIMARY_PROVIDER, c.LLM_PRIMARY_BASE_URL, c.GEMINI_API_KEY, stubs),
      model: c.LLM_PRIMARY_MODEL,
      routineModel: c.LLM_PRIMARY_MODEL_ROUTINE ?? c.LLM_PRIMARY_MODEL,
      priceInPerM: c.LLM_PRICE_PRIMARY_IN_PER_M,
      priceOutPerM: c.LLM_PRICE_PRIMARY_OUT_PER_M,
    },
    {
      provider: endpointFromConfig(c.LLM_SECONDARY_PROVIDER, c.LLM_SECONDARY_BASE_URL, c.LLM_SECONDARY_API_KEY, stubs),
      model: c.LLM_SECONDARY_MODEL,
      priceInPerM: c.LLM_PRICE_SECONDARY_IN_PER_M,
      priceOutPerM: c.LLM_PRICE_SECONDARY_OUT_PER_M,
    },
    { timeoutMs: c.LLM_FAILOVER_TIMEOUT_MS, failureThreshold: c.LLM_CIRCUIT_FAILURE_THRESHOLD, cooldownMs: c.LLM_CIRCUIT_COOLDOWN_MS, ...(onEvent ? { onEvent } : {}) },
  );
}
