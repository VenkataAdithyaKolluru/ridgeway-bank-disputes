import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RuleTable, Template, calendarFrom, createLogger, objectStoreKeyFor, type AppConfig, type MerchantDescriptor } from '@rw/core';
import { Store, connect, memoryKv, redisKv, type KeyValue, type Sql } from '@rw/db';
import { AgentRuntime, Agents, DEFAULT_PROMPTS, STUB_HANDLERS } from '@rw/agents';
import { routerFromConfig, type LlmRouter, type RouterEvent } from '@rw/llm';
import { McpHub, fsObjectStore, memoryObjectStore, type CapabilityDeps, type ObjectStore } from '@rw/mcp';
import { rateLimited, simulatedCardPlatform, type CardPlatform } from './card-platform.ts';
import { connectorStatus, createCrmSink, createExternalNotifier, httpCardPlatform, mtlsFromConfig, type ConnectorStatus } from './connectors.ts';
import { InProcessEngine, type Engine } from './engine.ts';
import { DisputeService } from './service.ts';

export const FIXTURES = resolve(import.meta.dirname, '../../../fixtures');
const fixture = <T>(n: string): T => JSON.parse(readFileSync(resolve(FIXTURES, n), 'utf8')) as T;

export interface Platform {
  config: AppConfig;
  sql: Sql;
  store: Store;
  kv: KeyValue;
  router: LlmRouter;
  hub: McpHub;
  agents: Agents;
  service: DisputeService;
  engine: Engine;
  staging: ObjectStore;
  objects: ObjectStore;
  routerEvents: RouterEvent[];
  panAlerts: string[];
  connectors: ConnectorStatus;
  log: ReturnType<typeof createLogger>;
  close(): Promise<void>;
}

export interface PlatformOptions {
  now?: () => string;
  router?: LlmRouter;
  cardPlatform?: CardPlatform;
  inMemoryObjects?: boolean;
  seedSynthetic?: boolean;
}

/** Seed rule tables, approved templates, default prompts and (synthetic only) the warehouse snapshot. */
export async function seed(store: Store, config: AppConfig, now: string, synthetic: boolean) {
  if (!(await store.ruleTables()).length) for (const r of fixture<unknown[]>('rules.json')) await store.insertRuleTable(RuleTable.parse(r), now);
  if (!(await store.templates()).length) for (const t of fixture<unknown[]>('templates.json')) await store.insertTemplate(Template.parse(t));
  if (!(await store.prompts()).length) {
    for (const p of Object.values(DEFAULT_PROMPTS)) {
      await store.insertPrompt({ promptId: p.promptId, kind: 'system', teamQueue: null, version: 1, text: p.system, author: 'ai.governance', reviewer: 'ai.governance.reviewer', evalResult: null, status: 'active', effectiveFrom: now, createdAt: now });
      await store.insertPrompt({ promptId: p.promptId, kind: 'instruction', teamQueue: null, version: 1, text: p.instruction, author: 'ai.governance', reviewer: 'ops.lead', evalResult: null, status: 'active', effectiveFrom: now, createdAt: now });
    }
  }
  if (synthetic && config.DATA_CLASS === 'synthetic') {
    const rows = fixture<(MerchantDescriptor & { cardToken: string; customerRef: string })[]>('transactions.json');
    await store.upsertTxns(rows, 'warehouse-synthetic-2026-11', now);
  }
}

export async function createPlatform(config: AppConfig, opts: PlatformOptions = {}): Promise<Platform> {
  const now = opts.now ?? (() => new Date().toISOString());
  const panAlerts: string[] = [];
  const log = createLogger(undefined, (w) => panAlerts.push(w));
  const sql = await connect({ databaseUrl: config.DATABASE_URL, pgliteDir: config.PGLITE_DIR });
  const store = new Store(sql, (w) => { panAlerts.push(w); log.error('pan_detected', { where: w }); });
  await seed(store, config, now(), opts.seedSynthetic ?? true);
  const kv = config.REDIS_URL ? await redisKv(config.REDIS_URL) : memoryKv();
  const routerEvents: RouterEvent[] = [];
  const router = opts.router ?? routerFromConfig(config, STUB_HANDLERS, (e) => { routerEvents.push(e); if (routerEvents.length > 5000) routerEvents.shift(); });
  const calendar = calendarFrom(config);
  const objectKey = objectStoreKeyFor(config);
  const objects = opts.inMemoryObjects ? memoryObjectStore() : fsObjectStore(config.OBJECT_STORE_DIR, objectKey);
  const staging = opts.inMemoryObjects ? memoryObjectStore() : fsObjectStore(config.FILING_STAGING_DIR, objectKey);
  const deps: CapabilityDeps = {
    store, config, calendar, objects, staging, now,
    ruleTables: () => store.ruleTables(), templates: () => store.templates(), killSwitches: () => store.killSwitches(),
  };
  const hub = await McpHub.inProcess(deps);
  const runtime = new AgentRuntime({
    router, hub, store, kv, now, caseTokenBudget: config.CASE_TOKEN_BUDGET, maxAgentCallsPerCase: config.RATE_LIMIT_AGENT_CALLS_PER_CASE,
    maxOutputTokens: config.AGENT_MAX_OUTPUT_TOKENS, killSwitches: () => store.killSwitches(),
  });
  const agents = new Agents(runtime, calendar);
  const crm = createCrmSink(store, config, now, log);
  const notifier = createExternalNotifier(store, config, now, log);
  const baseCardPlatform = config.CARD_PLATFORM_URL.trim()
    ? httpCardPlatform(config.CARD_PLATFORM_URL.trim(), mtlsFromConfig(config))
    : simulatedCardPlatform([]);
  const cardPlatform = opts.cardPlatform ?? rateLimited(baseCardPlatform, config.CARD_PLATFORM_MAX_RPS);
  const service = new DisputeService({ store, hub, agents, config, calendar, cardPlatform, crm, notifier, now });
  const engine = new InProcessEngine(service, calendar);
  return { config, sql, store, kv, router, hub, agents, service, engine, staging, objects, routerEvents, panAlerts, connectors: connectorStatus(config), log, close: () => sql.close() };
}
