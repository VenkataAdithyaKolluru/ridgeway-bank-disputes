import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllModelsFailedError, CircuitBreaker, LlmRouter, ProviderError, geminiProvider, openAiCompatibleProvider, type Provider, type RouterEvent } from '../src/index.ts';

const req = { agent: 'categoriser', tier: 'full' as const, system: 's', user: 'u', maxOutputTokens: 100 };
const ok = (name: string, text = '{"ok":true}'): Provider => ({ name, call: async () => ({ text, tokensIn: 1000, tokensOut: 100 }) });
const fail = (name: string, kind: ProviderError['kind']): Provider & { calls: number } => {
  const p = { name, calls: 0, call: async () => { p.calls++; throw new ProviderError(kind, kind); } };
  return p;
};
const ep = (provider: Provider) => ({ provider, model: `${provider.name}-model`, routineModel: `${provider.name}-lite`, priceInPerM: 0.3, priceOutPerM: 2.5 });
const mk = (p: Provider, s: Provider, events: RouterEvent[] = [], now?: () => number) =>
  new LlmRouter(ep(p), ep(s), { timeoutMs: 200, failureThreshold: 2, cooldownMs: 1000, onEvent: (e) => events.push(e), ...(now ? { now } : {}) });

describe('LLM router failover (spec 11.2)', () => {
  it('uses the primary and marks it in the response', async () => {
    const r = await mk(ok('gemini'), ok('oss')).complete(req);
    expect(r.modelRole).toBe('primary');
    expect(r.modelId).toBe('gemini:gemini-model');
    expect(r.costUsd).toBeCloseTo((1000 * 0.3 + 100 * 2.5) / 1e6);
  });
  it('uses the routine tier for routine calls (spec 11.3)', async () => {
    expect((await mk(ok('gemini'), ok('oss')).complete({ ...req, tier: 'routine' })).modelId).toBe('gemini:gemini-lite');
  });
  it.each(['server', 'rate_limit', 'timeout', 'network'] as const)('fails over on %s and marks secondary', async (kind) => {
    const events: RouterEvent[] = [];
    const r = await mk(fail('gemini', kind), ok('oss'), events).complete(req);
    expect(r.modelRole).toBe('secondary');
    expect(r.failover).toBe(true);
    expect(r.failoverReason).toBe(kind);
    expect(events.some((e) => e.type === 'failover')).toBe(true);
  });
  it('does not fail over on a client error', async () => {
    await expect(mk(fail('gemini', 'client'), ok('oss')).complete(req)).rejects.toThrow(ProviderError);
  });
  it('times out a slow primary and fails over', async () => {
    const slow: Provider = { name: 'gemini', call: (_r, _m, signal) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new ProviderError('timeout', 'timeout')))) };
    const r = await mk(slow, ok('oss')).complete(req);
    expect(r.failoverReason).toBe('timeout');
  });
  it('throws AllModelsFailedError when both fail (case goes to manual handling)', async () => {
    await expect(mk(fail('gemini', 'server'), fail('oss', 'server')).complete(req)).rejects.toBeInstanceOf(AllModelsFailedError);
  });
  it('opens the circuit after the threshold, skips the primary, then probes and closes', async () => {
    let t = 0;
    const primary = fail('gemini', 'server');
    const router = mk(primary, ok('oss'), [], () => t);
    await router.complete(req);
    await router.complete(req);
    expect(router.breaker.state).toBe('open');
    const r = await router.complete(req);
    expect(r.failoverReason).toBe('circuit_open');
    expect(primary.calls).toBe(2);
    t = 1500; // after cooldown: half-open probe
    await router.complete(req);
    expect(primary.calls).toBe(3);
    expect(router.breaker.state).toBe('open');
  });
  it('closes after a successful probe', () => {
    let t = 0;
    const b = new CircuitBreaker(1, 100, () => t);
    b.failure();
    expect(b.allow()).toBe(false);
    t = 200;
    expect(b.allow()).toBe(true);
    expect(b.allow()).toBe(false); // one probe at a time
    b.success();
    expect(b.state).toBe('closed');
  });
  it('blocks a PAN in the prompt before any call, and discards a PAN in output', async () => {
    await expect(mk(ok('gemini'), ok('oss')).complete({ ...req, user: '4111 1111 1111 1111' })).rejects.toThrow(/prompt/);
    await expect(mk(ok('gemini', '{"x":"5555555555554444"}'), ok('oss')).complete(req)).rejects.toThrow(/model output/);
  });
});

describe('Provider wire formats', () => {
  let server: Server;
  let base = '';
  const seen: { url: string; headers: Record<string, unknown>; body: unknown }[] = [];
  let status = 200;
  beforeAll(async () => {
    server = createServer((rq, rs) => {
      let b = '';
      rq.on('data', (c) => (b += c));
      rq.on('end', () => {
        seen.push({ url: rq.url ?? '', headers: rq.headers, body: JSON.parse(b) });
        rs.statusCode = status;
        rs.setHeader('content-type', 'application/json');
        rs.end(rq.url?.includes('chat')
          ? JSON.stringify({ choices: [{ message: { content: '{"a":1}' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } })
          : JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('calls Gemini generateContent with the key in a header and JSON output', async () => {
    const r = await geminiProvider(base, 'placeholder-key').call(req, 'model-x', AbortSignal.timeout(1000));
    expect(r).toEqual({ text: '{"a":1}', tokensIn: 5, tokensOut: 2 });
    expect(seen[0]!.url).toBe('/models/model-x:generateContent');
    expect(seen[0]!.headers['x-goog-api-key']).toBe('placeholder-key');
    expect(seen[0]!.url).not.toContain('key=');
  });
  it('calls the OpenAI-compatible chat completions endpoint', async () => {
    const r = await openAiCompatibleProvider(base, 'placeholder-key').call(req, 'openai/gpt-oss-120b', AbortSignal.timeout(1000));
    expect(r.tokensIn).toBe(5);
    expect((seen[1]!.body as { model: string }).model).toBe('openai/gpt-oss-120b');
  });
  it('maps 429 and 5xx to failover kinds', async () => {
    status = 429;
    await expect(geminiProvider(base, 'k').call(req, 'm', AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: 'rate_limit' });
    status = 503;
    await expect(geminiProvider(base, 'k').call(req, 'm', AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: 'server' });
    status = 400;
    await expect(geminiProvider(base, 'k').call(req, 'm', AbortSignal.timeout(1000))).rejects.toMatchObject({ kind: 'client' });
    status = 200;
  });
});
