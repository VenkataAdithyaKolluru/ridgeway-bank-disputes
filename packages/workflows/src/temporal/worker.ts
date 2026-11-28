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
try {
  await worker.run();
} finally {
  await telemetry.shutdown();
}
