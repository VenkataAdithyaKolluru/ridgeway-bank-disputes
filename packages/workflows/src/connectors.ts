import { randomUUID } from 'node:crypto';
import { containsPan, requestJsonSecure, type AppConfig, type Logger, type MerchantDescriptor, type MtlsOptions, hasMtls } from '@rw/core';
import type { Store } from '@rw/db';
import type { CardPlatform } from './card-platform.ts';
import type { CrmSink } from './service.ts';

export function mtlsFromConfig(c: Pick<AppConfig, 'MTLS_CERT_PATH' | 'MTLS_KEY_PATH' | 'MTLS_CA_PATH'>): MtlsOptions {
  return { certPath: c.MTLS_CERT_PATH, keyPath: c.MTLS_KEY_PATH, caPath: c.MTLS_CA_PATH };
}

export interface ConnectorStatus {
  crm: 'webhook' | 'audit_only';
  cardPlatform: 'http' | 'synthetic';
  telephony: 'webhook' | 'unconfigured';
  mobileApp: 'webhook' | 'unconfigured';
  networkPortal: 'webhook' | 'manual_only';
  malwareScanner: 'clamd+signature' | 'signature_only';
  telemetry: 'otlp_http' | 'disabled';
  mtls: boolean;
}

export function connectorStatus(c: AppConfig): ConnectorStatus {
  return {
    crm: c.CRM_WEBHOOK_URL.trim() ? 'webhook' : 'audit_only',
    cardPlatform: c.CARD_PLATFORM_URL.trim() ? 'http' : 'synthetic',
    telephony: c.TELEPHONY_WEBHOOK_URL.trim() ? 'webhook' : 'unconfigured',
    mobileApp: c.MOBILE_APP_WEBHOOK_URL.trim() ? 'webhook' : 'unconfigured',
    networkPortal: c.NETWORK_PORTAL_WEBHOOK_URL.trim() ? 'webhook' : 'manual_only',
    malwareScanner: c.CLAMAV_HOST.trim() ? 'clamd+signature' : 'signature_only',
    telemetry: c.OTEL_EXPORTER_OTLP_ENDPOINT.trim() ? 'otlp_http' : 'disabled',
    mtls: hasMtls(mtlsFromConfig(c)),
  };
}

/** Agreed CRM summary sink (JTBD 6): logs locally and pushes over mTLS HTTP when CRM_WEBHOOK_URL is configured. */
export function createCrmSink(store: Store, c: AppConfig, now: () => string, log: Logger): CrmSink {
  const endpoint = c.CRM_WEBHOOK_URL.trim();
  const tls = mtlsFromConfig(c);
  return {
    async pushSummary(caseId, fields, idempotencyKey = randomUUID()) {
      let delivered: boolean | null = null;
      if (containsPan(fields)) {
        await store.appendAudit([{
          caseId, actorId: 'system:crm-sync', actorKind: 'system', type: 'crm.summary',
          payload: { ...fields, idempotencyKey, delivered: false, blockedPan: true }, at: now(),
        }]);
        return;
      }
      if (endpoint) {
        try {
          const r = await requestJsonSecure(endpoint, 'POST', { caseId, ...fields, idempotencyKey, sentAt: now() }, { tls });
          delivered = r.status >= 200 && r.status < 300;
          if (!delivered) log.warn('crm webhook non-2xx', { caseId, status: r.status });
        } catch (e) {
          delivered = false;
          log.warn('crm webhook failed', { caseId, error: (e as Error).message });
        }
      }
      await store.appendAudit([{
        caseId, actorId: 'system:crm-sync', actorKind: 'system', type: 'crm.summary',
        payload: { ...fields, idempotencyKey, ...(delivered === null ? {} : { delivered }) }, at: now(),
      }]);
      if (delivered === false) throw new Error(`CRM summary delivery failed for ${caseId}`);
    },
  };
}

/** HTTP/mTLS live Card Platform lookup connector (rate-limited upstream by rateLimited()). */
export function httpCardPlatform(baseUrl: string, tls?: MtlsOptions): CardPlatform {
  const base = baseUrl.replace(/\/+$/, '');
  return {
    async lookup(transactionId, cardToken) {
      const r = await requestJsonSecure(`${base}/transactions/${encodeURIComponent(transactionId)}?cardToken=${encodeURIComponent(cardToken)}`, 'GET', undefined, { tls, timeoutMs: 4000 });
      if (r.status === 404) return null;
      if (r.status < 200 || r.status >= 300) throw new Error(`Card platform returned HTTP ${r.status}`);
      return JSON.parse(r.body) as MerchantDescriptor & { cardToken: string; customerRef: string };
    },
  };
}

export interface ExternalNotifier {
  notifyChannel(channel: string, event: { kind: string; caseId: string; status: string; detail?: string; idempotencyKey?: string }): Promise<void>;
  notifyPortalStaged(info: { batchId: string; fileKey: string; itemCount: number }): Promise<void>;
}

/** PAN-safe mTLS webhook dispatcher for Telephony, Mobile App, and Network Portal staging notices (ADR-024). */
export function createExternalNotifier(store: Store, c: AppConfig, now: () => string, log: Logger): ExternalNotifier {
  const tls = mtlsFromConfig(c);
  const dispatch = async (target: string, url: string, caseId: string | null, body: Record<string, unknown>) => {
    const cleanUrl = url.trim();
    if (!cleanUrl) return;
    let status: number;
    try {
      const r = await requestJsonSecure(cleanUrl, 'POST', { ...body, sentAt: now() }, { tls });
      status = r.status;
    } catch (e) {
      log.warn('external connector failed', { target, error: (e as Error).message });
      await store.appendAudit([{
        caseId, actorId: `system:connector:${target}`, actorKind: 'system', type: 'connector.failed',
        payload: { target, error: (e as Error).message.slice(0, 160) }, at: now(),
      }]);
      throw new Error(`${target} connector delivery failed: ${(e as Error).message}`);
    }
    const ok = status >= 200 && status < 300;
    await store.appendAudit([{
      caseId, actorId: `system:connector:${target}`, actorKind: 'system', type: 'connector.dispatched',
      payload: { target, status, ok }, at: now(),
    }]);
    if (!ok) throw new Error(`${target} connector returned HTTP ${status}`);
  };

  return {
    async notifyChannel(channel, event) {
      if (channel === 'phone') await dispatch('telephony', c.TELEPHONY_WEBHOOK_URL, event.caseId, event);
      else if (channel === 'app') await dispatch('mobile_app', c.MOBILE_APP_WEBHOOK_URL, event.caseId, event);
    },
    async notifyPortalStaged(info) {
      await dispatch('network_portal', c.NETWORK_PORTAL_WEBHOOK_URL, null, {
        ...info, uploadMode: 'manual_portal_upload_required',
      });
    },
  };
}
