// Temporal worker: npm run worker (requires TEMPORAL_ADDRESS).
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { initTelemetry, loadConfig } from '@rw/core';
import { createPlatform } from '../platform.ts';
import { createActivities } from './activities.ts';

const config = loadConfig();
if (!config.TEMPORAL_ADDRESS) throw new Error('TEMPORAL_ADDRESS is required for the worker');
const telemetry = initTelemetry(config);
const platform = await createPlatform(config);
const connection = await NativeConnection.connect({ address: config.TEMPORAL_ADDRESS });
const worker = await Worker.create({
  connection,
  namespace: config.TEMPORAL_NAMESPACE,
  taskQueue: config.TEMPORAL_TASK_QUEUE,
  workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
  activities: createActivities(platform.service),
});
platform.log.info('temporal worker started', { taskQueue: config.TEMPORAL_TASK_QUEUE });
// Temporal owns durable timers, while connector/agent follow-up effects use the database outbox.
// Keep the outbox moving in the long-lived worker even when the API receives no traffic.
let retryingEffects = false;
const effectRetry = setInterval(() => {
  if (retryingEffects) return;
  retryingEffects = true;
  platform.service.retryPendingEffects()
    .catch((e) => platform.log.error('workflow effect retry failed', { error: (e as Error).message }))
    .finally(() => { retryingEffects = false; });
}, 10_000);
try {
  await worker.run();
} finally {
  clearInterval(effectRetry);
  await telemetry.shutdown();
}
