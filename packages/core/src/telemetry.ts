import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import {
  ROOT_CONTEXT, SpanKind, SpanStatusCode, context, trace,
  type Context, type ContextManager, type Link, type Span, type SpanAttributes, type SpanAttributeValue,
  type SpanContext, type SpanOptions, type SpanStatus, type TimeInput, type Tracer, type TracerProvider,
} from '@opentelemetry/api';
import type { AppConfig } from './config.ts';
import { requestJsonSecure, type MtlsOptions } from './http.ts';
import { redactForTrace } from './security.ts';

export interface ExportedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } }[];
  events: { timeUnixNano: string; name: string; attributes: ExportedSpan['attributes'] }[];
  status: { code: number; message?: string };
}

export type SpanSink = (serviceName: string, spans: ExportedSpan[]) => Promise<boolean | void> | boolean | void;

const toNano = (t: TimeInput = Date.now()): string => {
  if (Array.isArray(t)) return (BigInt(t[0]) * 1_000_000_000n + BigInt(Math.trunc(t[1]))).toString();
  const ms = t instanceof Date ? t.getTime() : t;
  return (BigInt(Math.trunc(ms)) * 1_000_000n).toString();
};

const sanitizeAttr = (v: SpanAttributeValue): ExportedSpan['attributes'][number]['value'] | null => {
  if (typeof v === 'string') return { stringValue: redactForTrace(v, 500) };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { stringValue: redactForTrace(JSON.stringify(v), 500) };
  return null;
};

const toOtlpAttrs = (attrs: SpanAttributes): ExportedSpan['attributes'] => {
  const out: ExportedSpan['attributes'] = [];
  for (const [key, v] of Object.entries(attrs)) {
    if (v === undefined) continue;
    const encoded = sanitizeAttr(v);
    if (encoded) out.push({ key, value: encoded });
  }
  return out;
};

class AlsContextManager implements ContextManager {
  private storage = new AsyncLocalStorage<Context>();
  active(): Context { return this.storage.getStore() ?? ROOT_CONTEXT; }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(ctx: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A): ReturnType<F> {
    return this.storage.run(ctx, () => fn.apply(thisArg, args));
  }
  bind<T>(ctx: Context, target: T): T {
    if (typeof target !== 'function') return target;
    return ((...args: unknown[]) => this.storage.run(ctx, () => (target as (...a: unknown[]) => unknown)(...args))) as unknown as T;
  }
  enable(): this { return this; }
  disable(): this { this.storage.disable(); return this; }
}

class RecordingSpan implements Span {
  private attrs: SpanAttributes = {};
  private events: ExportedSpan['events'] = [];
  private status: SpanStatus = { code: SpanStatusCode.UNSET };
  private ended = false;
  private startNano: string;

  constructor(
    private ctx: SpanContext,
    private parentSpanId: string | undefined,
    private name: string,
    private kind: SpanKind,
    opts: SpanOptions,
    private onEnd: (s: ExportedSpan) => void,
  ) {
    this.startNano = toNano(opts.startTime ?? Date.now());
    if (opts.attributes) this.setAttributes(opts.attributes);
  }

  spanContext(): SpanContext { return this.ctx; }
  setAttribute(key: string, value: SpanAttributeValue): this { if (!this.ended) this.attrs[key] = value; return this; }
  setAttributes(attributes: SpanAttributes): this { if (!this.ended) Object.assign(this.attrs, attributes); return this; }
  addEvent(name: string, attributesOrStartTime?: SpanAttributes | TimeInput, startTime?: TimeInput): this {
    if (this.ended) return this;
    const isTime = typeof attributesOrStartTime === 'number' || attributesOrStartTime instanceof Date || Array.isArray(attributesOrStartTime);
    const attrs = isTime ? {} : (attributesOrStartTime ?? {});
    const ts = isTime ? attributesOrStartTime : startTime;
    this.events.push({ timeUnixNano: toNano(ts ?? Date.now()), name, attributes: toOtlpAttrs(attrs) });
    return this;
  }
  addLink(_link: Link): this { return this; }
  addLinks(_links: Link[]): this { return this; }
  setStatus(status: SpanStatus): this { if (!this.ended) this.status = status; return this; }
  updateName(name: string): this { if (!this.ended) this.name = name; return this; }
  isRecording(): boolean { return !this.ended; }
  recordException(exception: unknown, time?: TimeInput): void {
    const message = exception instanceof Error ? exception.message : String(exception);
    this.addEvent('exception', { 'exception.message': redactForTrace(message, 250) }, time);
  }
  end(endTime?: TimeInput): void {
    if (this.ended) return;
    this.ended = true;
    this.onEnd({
      traceId: this.ctx.traceId,
      spanId: this.ctx.spanId,
      ...(this.parentSpanId ? { parentSpanId: this.parentSpanId } : {}),
      name: this.name,
      kind: this.kind + 1,
      startTimeUnixNano: this.startNano,
      endTimeUnixNano: toNano(endTime ?? Date.now()),
      attributes: toOtlpAttrs(this.attrs),
      events: this.events,
      status: { code: this.status.code, ...(this.status.message ? { message: redactForTrace(this.status.message, 200) } : {}) },
    });
  }
}

class OtlpTracer implements Tracer {
  constructor(private scopeName: string, private onEnd: (s: ExportedSpan) => void) {}

  startSpan(name: string, options: SpanOptions = {}, ctx: Context = context.active()): Span {
    const parent = options.root ? undefined : trace.getSpan(ctx)?.spanContext();
    const spanCtx: SpanContext = {
      traceId: parent?.traceId ?? randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      traceFlags: 1,
    };
    const span = new RecordingSpan(spanCtx, parent?.spanId, name, options.kind ?? SpanKind.INTERNAL, options, this.onEnd);
    span.setAttribute('rw.scope', this.scopeName);
    return span;
  }

  startActiveSpan<F extends (span: Span) => unknown>(name: string, ...args: unknown[]): ReturnType<F> {
    const fn = args[args.length - 1] as (span: Span) => ReturnType<F>;
    const options = args.length >= 2 && typeof args[0] === 'object' ? (args[0] as SpanOptions) : {};
    const parentCtx = args.length === 3 ? (args[1] as Context) : context.active();
    const span = this.startSpan(name, options, parentCtx);
    const active = trace.setSpan(parentCtx, span);
    return context.with(active, fn, undefined, span);
  }
}

export function parseOtlpHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

export function otlpHttpSink(endpoint: string, headersRaw = '', tls?: MtlsOptions, onError: (e: Error) => void = () => {}): SpanSink {
  const base = endpoint.replace(/\/+$/, '');
  const target = base.endsWith('/v1/traces') ? base : `${base}/v1/traces`;
  const headers = parseOtlpHeaders(headersRaw);
  return async (serviceName, spans) => {
    const body = {
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: serviceName } }] },
        scopeSpans: [{ scope: { name: 'ridgeway-otlp', version: '1.0.0' }, spans }],
      }],
    };
    try {
      // Timestamps and random IDs are digit runs that can pass the Luhn check (about 10% of nanosecond
      // timestamps). They are masked only in the scan copy; attribute text is already redacted above.
      const scanBody = JSON.parse(JSON.stringify(body).replace(/"(startTimeUnixNano|endTimeUnixNano|timeUnixNano|traceId|spanId|parentSpanId)":"[^"]*"/g, '"$1":"0"'));
      const res = await requestJsonSecure(target, 'POST', body, { headers, tls, timeoutMs: 4000, scanBody });
      if (res.status < 200 || res.status >= 300) {
        onError(new Error(`OTLP endpoint returned HTTP ${res.status}`));
        return false;
      }
      return true;
    } catch (e) {
      onError(e as Error);
      return false;
    }
  };
}

export interface TelemetryHandle {
  enabled: boolean;
  exportedCount(): number;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Initialise OTLP trace collection with redacted span attributes (spec 10.1, ADR-024).
 * Active whenever OTEL_EXPORTER_OTLP_ENDPOINT or a custom SpanSink is provided.
 */
export function initTelemetry(config: Pick<AppConfig, 'OTEL_EXPORTER_OTLP_ENDPOINT' | 'OTEL_EXPORTER_OTLP_HEADERS' | 'OTEL_SERVICE_NAME' | 'MTLS_CERT_PATH' | 'MTLS_KEY_PATH' | 'MTLS_CA_PATH'>, customSink?: SpanSink, onError?: (e: Error) => void): TelemetryHandle {
  const endpoint = config.OTEL_EXPORTER_OTLP_ENDPOINT.trim();
  const sink = customSink ?? (endpoint ? otlpHttpSink(endpoint, config.OTEL_EXPORTER_OTLP_HEADERS, { certPath: config.MTLS_CERT_PATH, keyPath: config.MTLS_KEY_PATH, caPath: config.MTLS_CA_PATH }, onError) : null);
  if (!sink) {
    return { enabled: false, exportedCount: () => 0, flush: async () => {}, shutdown: async () => {} };
  }

  let queue: ExportedSpan[] = [];
  let exported = 0;
  let flushing: Promise<void> = Promise.resolve();

  const flush = async () => {
    await flushing;
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    flushing = Promise.resolve(sink(config.OTEL_SERVICE_NAME, batch)).then((ok) => {
      if (ok !== false) exported += batch.length;
    }).catch((e) => onError?.(e as Error));
    await flushing;
  };

  const timer = setInterval(() => { void flush(); }, 2000);
  timer.unref?.();

  trace.disable();
  context.disable();
  context.setGlobalContextManager(new AlsContextManager().enable());
  const tracers = new Map<string, Tracer>();
  const provider: TracerProvider = {
    getTracer(name: string) {
      let t = tracers.get(name);
      if (!t) {
        t = new OtlpTracer(name, (s) => {
          queue.push(s);
          if (queue.length >= 64) void flush();
        });
        tracers.set(name, t);
      }
      return t;
    },
  };
  trace.setGlobalTracerProvider(provider);

  return {
    enabled: true,
    exportedCount: () => exported,
    flush,
    async shutdown() {
      clearInterval(timer);
      await flush();
      trace.disable();
      context.disable();
    },
  };
}
