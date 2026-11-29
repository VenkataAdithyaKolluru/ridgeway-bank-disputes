import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
// API entry point: npm run dev:api
import { calendarFrom, initTelemetry, loadConfig } from '@rw/core';
import { TemporalEngine, createPlatform } from '@rw/workflows';
import { buildApp } from './app.ts';

const config = loadConfig();
const telemetry = initTelemetry(config);
const platform = await createPlatform(config);
if (telemetry.enabled) platform.log.info('telemetry OTLP exporter enabled', { endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT, service: config.OTEL_SERVICE_NAME });
if (config.TEMPORAL_ADDRESS) {
  (platform as { engine: unknown }).engine = await TemporalEngine.connect(config.TEMPORAL_ADDRESS, config.TEMPORAL_NAMESPACE, config.TEMPORAL_TASK_QUEUE, platform.service, calendarFrom(config));
}
// Deadline sweeps are needed only by the in-process engine. Durable workflow effects are retried
// in either mode; Temporal handles gate timers when configured.
setInterval(() => {
  platform.service.retryPendingEffects().catch((e) => platform.log.error('workflow effect retry failed', { error: (e as Error).message }));
  if (platform.engine.kind === 'in-process') platform.engine.sweep().catch((e) => platform.log.error('sweep failed', { error: (e as Error).message }));
}, 60_000);
if (config.LLM_PRIMARY_PROVIDER === 'stub') platform.log.warn('LLM provider is the deterministic stub; outputs are not model outputs');
if (!config.OD5_MODEL_ID_VERIFIED) platform.log.warn('Primary model identifier has not been verified against the provider model list (OD5)');
const app = await buildApp(platform);
app.addHook('onClose', async () => { await telemetry.shutdown(); });
const port = Number(process.env.PORT) || config.API_PORT;
const host = process.env.API_HOST ?? '0.0.0.0';
await app.listen({ port, host });
platform.log.info('api listening', { port, host, engine: platform.engine.kind, authMode: config.AUTH_MODE });

if (process.env.SEED_DEMO === 'true') {
  const seedScript = resolve(import.meta.dirname, '../../eval/src/seed-demo.ts');
  const child = spawn(process.execPath, ['--import', 'tsx', seedScript], {
    env: { ...process.env, SEED_API: `http://127.0.0.1:${port}` },
    stdio: 'inherit',
  });
  child.on('exit', (code) => platform.log.info('demo seed finished', { code }));
}
