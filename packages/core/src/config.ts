import { z } from 'zod';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

// All configuration comes from environment variables (spec 11.4). Production values come from the
// bank's secret manager; a .env file is for a sandboxed prototype with synthetic data only.

const bool = (d: boolean) =>
  z
    .enum(['true', 'false'])
    .default(d ? 'true' : 'false')
    .transform((v) => v === 'true');
const num = (d: number) => z.coerce.number().default(d);

export const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ENV: z.enum(['prototype', 'pilot', 'production']).default('prototype'),
    DATA_CLASS: z.enum(['synthetic', 'real']).default('synthetic'),

    // LLM strategy (spec 11). Identifiers are configuration, never hard-coded.
    LLM_PRIMARY_PROVIDER: z.enum(['gemini', 'openai-compatible', 'stub']).default('stub'),
    LLM_PRIMARY_MODEL: z.string().default('<verify-current-gemini-flash-model-id>'),
    LLM_PRIMARY_MODEL_ROUTINE: z.string().optional(), // lower-cost tier (spec 11.3); defaults to primary
    LLM_PRIMARY_BASE_URL: z.string().default('https://generativelanguage.googleapis.com/v1beta'),
    GEMINI_API_KEY: z.string().default(''),
    LLM_SECONDARY_PROVIDER: z.enum(['gemini', 'openai-compatible', 'stub']).default('stub'),
    LLM_SECONDARY_MODEL: z.string().default('openai/gpt-oss-120b'),
    LLM_SECONDARY_BASE_URL: z.string().default(''),
    LLM_SECONDARY_API_KEY: z.string().default(''),
    LLM_FAILOVER_TIMEOUT_MS: num(8000),
    LLM_CIRCUIT_FAILURE_THRESHOLD: num(5),
    LLM_CIRCUIT_COOLDOWN_MS: num(30000),
    AI_GATEWAY_HOSTS: z.string().default(''), // comma-separated approved gateway hosts
    LLM_PRICE_PRIMARY_IN_PER_M: num(0.3), // to verify against the current rate card (spec 12.1)
    LLM_PRICE_PRIMARY_OUT_PER_M: num(2.5),
    LLM_PRICE_SECONDARY_IN_PER_M: num(0.15),
    LLM_PRICE_SECONDARY_OUT_PER_M: num(0.6),

    // Budgets and thresholds
    CASE_TOKEN_BUDGET: num(40000),
    AGENT_MAX_OUTPUT_TOKENS: num(1200),
    CONFIDENCE_THRESHOLD: num(0.85),
    RATE_LIMIT_PER_USER_PER_MIN: num(120),
    RATE_LIMIT_AGENT_CALLS_PER_CASE: num(20),
    MONTHLY_COST_CEILING_USD: num(4000), // open decision 6; conservative = lower bound of spec 12.2
    COST_ALERT_FRACTION: num(0.8),

    // Deadlines (spec 6.7)
    BANK_UTC_OFFSET_MINUTES: num(330),
    FILING_CUTOFF_LOCAL: z.string().regex(/^\d{2}:\d{2}$/).default('16:00'),
    FILING_BUFFER_BUSINESS_DAYS: num(1),
    AT_RISK_WINDOW_HOURS: num(72),
    BANK_HOLIDAYS: z.string().default(''),
    GATE_TIMEOUT_HOURS: num(24),

    // Card platform (brief: 10 requests a second)
    CARD_PLATFORM_MAX_RPS: num(10),

    // Security
    APPROVAL_TOKEN_SECRET: z.string().min(32, 'APPROVAL_TOKEN_SECRET must be at least 32 characters'),
    APPROVAL_TOKEN_TTL_SECONDS: num(900),
    AUTH_MODE: z.enum(['oidc', 'dev']).default('dev'),
    OIDC_ISSUER: z.string().default(''),
    OIDC_AUDIENCE: z.string().default(''),
    OIDC_JWKS_URL: z.string().default(''),
    REQUIRE_MFA: bool(true),
    DEV_AUTH_SECRET: z.string().default(''),
    CLAMAV_HOST: z.string().default(''),
    CLAMAV_PORT: num(3310),
    MTLS_CERT_PATH: z.string().default(''),
    MTLS_KEY_PATH: z.string().default(''),
    MTLS_CA_PATH: z.string().default(''),

    // External connectors and telemetry (ADR-024)
    CRM_WEBHOOK_URL: z.string().default(''),
    CARD_PLATFORM_URL: z.string().default(''),
    TELEPHONY_WEBHOOK_URL: z.string().default(''),
    MOBILE_APP_WEBHOOK_URL: z.string().default(''),
    NETWORK_PORTAL_WEBHOOK_URL: z.string().default(''),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default(''),
    OTEL_EXPORTER_OTLP_HEADERS: z.string().default(''),
    OTEL_SERVICE_NAME: z.string().default('ridgeway-disputes'),

    // Infrastructure
    DATABASE_URL: z.string().default(''),
    PGLITE_DIR: z.string().default(''), // empty = in-memory
    REDIS_URL: z.string().default(''),
    TEMPORAL_ADDRESS: z.string().default(''),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    TEMPORAL_TASK_QUEUE: z.string().default('ridgeway-disputes'),
    OBJECT_STORE_DIR: z.string().default('.data/objects'),
    OBJECT_STORE_KEY: z.string().regex(/^([0-9a-fA-F]{64})?$/, 'OBJECT_STORE_KEY must be 64 hex characters').default(''),
    FILING_STAGING_DIR: z.string().default('.data/staging'),
    API_PORT: num(8080),
    WEB_ORIGIN: z.string().default('http://localhost:5173'),

    // Open decisions, spec 17 (conservative defaults, ADR-010)
    OD1_AI_CUSTOMER_MONEY_CONVERSATION: bool(false),
    OD2_NETWORK_AUTOMATED_FILING: bool(false),
    OD3_OUTCOME_OWNER: z.enum(['unassigned', 'cards', 'operations', 'customer_experience']).default('unassigned'),
    OD4_PRIMARY_TARGET: z.enum(['write_offs', 'resolution_time', 'ombudsman_complaints']).default('write_offs'),
    OD5_MODEL_ID_VERIFIED: bool(false),
    OD5_SECONDARY_HOST_APPROVED: bool(false),
    FRAUD_IN_SCOPE: bool(false),

    // Feature flags
    FEATURE_PROMPT_REFINEMENT: bool(false), // Version 2 (spec 3.2)
    FEATURE_MERCHANT_DESCRIPTOR_IN_APP: bool(true),
    // Comma-separated capabilities running in shadow mode (spec 10.3): logged, not shown.
    SHADOW_CAPABILITIES: z.string().default(''),
  })
  .superRefine((c, ctx) => {
    // Pilot and production are managed environments even when Node is intentionally run with
    // NODE_ENV=development (for example, behind a managed container runtime). Never let the
    // application environment label bypass durable storage, workflow, key, or identity checks.
    const managedEnvironment = c.APP_ENV !== 'prototype' || c.NODE_ENV === 'production' || c.DATA_CLASS === 'real';
    if (managedEnvironment && c.AUTH_MODE === 'dev')
      ctx.addIssue({ code: 'custom', message: 'AUTH_MODE=dev is only allowed in prototype environments' });
    if (managedEnvironment) {
      // Local substitutes (embedded PGlite, in-memory Redis, in-process engine, ephemeral key) are for development only.
      for (const [k, v] of [['DATABASE_URL', c.DATABASE_URL], ['REDIS_URL', c.REDIS_URL], ['TEMPORAL_ADDRESS', c.TEMPORAL_ADDRESS], ['OBJECT_STORE_KEY', c.OBJECT_STORE_KEY]] as const)
        if (!v) ctx.addIssue({ code: 'custom', message: `${k} is required in pilot/production and for real data` });
      if (c.AUTH_MODE !== 'oidc') ctx.addIssue({ code: 'custom', message: 'AUTH_MODE=oidc is required in pilot/production and for real data' });
    }
    if (c.FRAUD_IN_SCOPE) ctx.addIssue({ code: 'custom', message: 'Fraud disputes are out of scope for all versions (spec 3.3)' });
    if (c.OD1_AI_CUSTOMER_MONEY_CONVERSATION)
      ctx.addIssue({ code: 'custom', message: 'No customer-facing money conversation exists; requires written Legal and Conduct approval (spec 3.3)' });
    if (c.OD2_NETWORK_AUTOMATED_FILING)
      ctx.addIssue({ code: 'custom', message: 'Automated network submission is out of scope until networks confirm in writing (spec 3.3)' });
    if (Boolean(c.MTLS_CERT_PATH.trim()) !== Boolean(c.MTLS_KEY_PATH.trim()))
      ctx.addIssue({ code: 'custom', message: 'MTLS_CERT_PATH and MTLS_KEY_PATH must both be set together' });
    if (c.DATA_CLASS === 'real') {
      if (c.LLM_PRIMARY_PROVIDER === 'stub') ctx.addIssue({ code: 'custom', message: 'Stub provider cannot process real data' });
      if (!c.OD5_MODEL_ID_VERIFIED) ctx.addIssue({ code: 'custom', message: 'Model identifier must be verified (OD5) before real data is used' });
      if (!c.OD5_SECONDARY_HOST_APPROVED) ctx.addIssue({ code: 'custom', message: 'Secondary host must be approved (OD5) before real data is used' });
      const hosts = c.AI_GATEWAY_HOSTS.split(',').map((h) => h.trim()).filter(Boolean);
      for (const url of [c.LLM_PRIMARY_BASE_URL, c.LLM_SECONDARY_BASE_URL]) {
        try {
          if (!hosts.includes(new URL(url).host)) ctx.addIssue({ code: 'custom', message: `Real data must go through the AI gateway; ${url} is not an approved gateway host (spec 11.4)` });
        } catch {
          ctx.addIssue({ code: 'custom', message: `Invalid model base URL ${url}` });
        }
      }
    }
  });

export type AppConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const r = ConfigSchema.safeParse(env);
  if (!r.success) throw new Error('Invalid configuration (see .env.example; set the values in .env or the secret manager):\n' + r.error.issues.map((i) => ` - ${i.path.join('.') || 'config'}: ${i.message}`).join('\n'));
  return r.data;
}

export function calendarFrom(c: AppConfig) {
  return {
    utcOffsetMinutes: c.BANK_UTC_OFFSET_MINUTES,
    cutoffLocalTime: c.FILING_CUTOFF_LOCAL,
    bufferBusinessDays: c.FILING_BUFFER_BUSINESS_DAYS,
    holidays: c.BANK_HOLIDAYS.split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** Open decisions (spec 17) surfaced to administrators and the README. */
export function openDecisions(c: AppConfig) {
  return [
    { id: 'OD1', question: 'May an AI talk to customers about money owed?', flag: 'OD1_AI_CUSTOMER_MONEY_CONVERSATION', value: c.OD1_AI_CUSTOMER_MONEY_CONVERSATION },
    { id: 'OD2', question: 'Do network rules allow automated filing?', flag: 'OD2_NETWORK_AUTOMATED_FILING', value: c.OD2_NETWORK_AUTOMATED_FILING },
    { id: 'OD3', question: 'Who owns the outcome?', flag: 'OD3_OUTCOME_OWNER', value: c.OD3_OUTCOME_OWNER },
    { id: 'OD4', question: 'Primary target', flag: 'OD4_PRIMARY_TARGET', value: c.OD4_PRIMARY_TARGET },
    { id: 'OD5', question: 'Model identifier verified and secondary host approved?', flag: 'OD5_MODEL_ID_VERIFIED / OD5_SECONDARY_HOST_APPROVED', value: c.OD5_MODEL_ID_VERIFIED && c.OD5_SECONDARY_HOST_APPROVED },
    { id: 'OD6', question: 'Approved monthly cost ceiling (USD)', flag: 'MONTHLY_COST_CEILING_USD', value: c.MONTHLY_COST_CEILING_USD },
  ];
}

/**
 * Key for the file-backed object stores (attachments, staged bulk files). Production and real data must set
 * OBJECT_STORE_KEY. In development the key is created once and kept in the local data folder, so stored files
 * can still be read after the API restarts. Without this, every restart would make them unreadable.
 */
export function objectStoreKeyFor(config: Pick<AppConfig, 'OBJECT_STORE_KEY' | 'NODE_ENV' | 'DATA_CLASS'>, keyFile = '.data/dev-object-store.key'): string | undefined {
  if (config.OBJECT_STORE_KEY) return config.OBJECT_STORE_KEY;
  if (config.NODE_ENV === 'production' || config.DATA_CLASS === 'real') return undefined;
  if (!existsSync(keyFile)) {
    mkdirSync(dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  return readFileSync(keyFile, 'utf8').trim();
}
