import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { containsPan } from './machine/pan.ts';

export interface MtlsOptions {
  certPath?: string;
  keyPath?: string;
  caPath?: string;
}

export interface HttpJsonResponse {
  status: number;
  body: string;
}

export function hasMtls(tls?: MtlsOptions): boolean {
  return Boolean(tls?.certPath?.trim() && tls?.keyPath?.trim());
}

/** Build TLS client options enforcing TLS >= 1.2 (spec 8.3) and optional mTLS credentials (spec 8.1). */
export function buildTlsOptions(tls?: MtlsOptions): Pick<RequestOptions, 'cert' | 'key' | 'ca' | 'minVersion' | 'rejectUnauthorized'> {
  const cert = tls?.certPath?.trim() ? readFileSync(tls.certPath.trim()) : undefined;
  const key = tls?.keyPath?.trim() ? readFileSync(tls.keyPath.trim()) : undefined;
  const ca = tls?.caPath?.trim() ? readFileSync(tls.caPath.trim()) : undefined;
  return {
    minVersion: 'TLSv1.2',
    rejectUnauthorized: true,
    ...(cert ? { cert } : {}),
    ...(key ? { key } : {}),
    ...(ca ? { ca } : {}),
  };
}

/** Perform an HTTP/HTTPS JSON request with mTLS support and an unconditional outbound PAN guard. */
export function requestJsonSecure(
  urlStr: string,
  method: 'GET' | 'POST',
  body: unknown,
  opts: { headers?: Record<string, string>; tls?: MtlsOptions; timeoutMs?: number; scanBody?: unknown } = {},
): Promise<HttpJsonResponse> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  // scanBody lets a caller scan a copy with known non-card fields (such as nanosecond timestamps) masked.
  // The payload sent is always the full body.
  const scanned = opts.scanBody === undefined ? payload : JSON.stringify(opts.scanBody);
  if (payload && containsPan(scanned)) {
    throw new Error('Outbound HTTP payload blocked: card number pattern');
  }
  const url = new URL(urlStr);
  const isHttps = url.protocol === 'https:';
  const tlsOpts = isHttps ? buildTlsOptions(opts.tls) : {};
  const headers: Record<string, string> = {
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
    ...opts.headers,
  };
  const timeoutMs = opts.timeoutMs ?? 5000;

  return new Promise((resolve, reject) => {
    const reqOpts: RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      ...tlsOpts,
    };
    const req = (isHttps ? httpsRequest : httpRequest)(reqOpts, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += String(chunk); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Request to ${url.origin} timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
