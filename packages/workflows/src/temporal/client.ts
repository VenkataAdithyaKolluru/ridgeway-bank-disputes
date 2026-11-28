import { Client, Connection, WorkflowIdReusePolicy } from '@temporalio/client';
import { localDateOf, nextCutoffAfter, type Actor, type CalendarConfig, type DisputeCommand, type FilingBatch, type Network } from '@rw/core';
import type { BatchDecision, Engine, HumanCommand } from '../engine.ts';
import { newCaseId, type DisputeService, type Result } from '../service.ts';

/** Production engine: every command is a Temporal update handled by the dispute workflow. */
export class TemporalEngine implements Engine {
  readonly kind = 'temporal' as const;
  private constructor(private client: Client, private taskQueue: string, private svc: DisputeService, private calendar: CalendarConfig) {}

  static async connect(address: string, namespace: string, taskQueue: string, svc: DisputeService, calendar: CalendarConfig) {
    const connection = await Connection.connect({ address });
    return new TemporalEngine(new Client({ connection, namespace }), taskQueue, svc, calendar);
  }

  async intake(raw: unknown, actor: Actor): Promise<Result> {
    const receivedAt = (raw as { receivedAt?: string })?.receivedAt;
    const caseId = newCaseId(localDateOf(receivedAt && !Number.isNaN(Date.parse(receivedAt)) ? receivedAt : new Date().toISOString(), this.calendar));
    const h = await this.client.workflow.start('disputeWorkflow', { taskQueue: this.taskQueue, workflowId: `dispute-${caseId}`, args: [{ caseId, raw, actor }] });
    return (await h.executeUpdate('awaitCreated')) as Result;
  }
  async command(caseId: string, cmd: HumanCommand, actor: Actor): Promise<Result> {
    return (await this.client.workflow.getHandle(`dispute-${caseId}`).executeUpdate('command', { args: [{ cmd: cmd as DisputeCommand, actor }] })) as Result;
  }
  private async batchHandle(batchId: string) {
    const cutoffAt = nextCutoffAfter(new Date().toISOString(), this.calendar);
    return this.client.workflow.signalWithStart('batchWorkflow', {
      taskQueue: this.taskQueue, workflowId: `batch-${batchId}`, args: [{ batchId, cutoffAt }], signal: 'noop', signalArgs: [],
      workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
    }).catch(() => this.client.workflow.getHandle(`batch-${batchId}`));
  }
  async proposeBatch(network: Network, actor: Actor): Promise<Result<FilingBatch>> {
    const batchId = `${network}-${localDateOf(nextCutoffAfter(new Date().toISOString(), this.calendar), this.calendar)}`;
    return (await (await this.batchHandle(batchId)).executeUpdate('batch', { args: [{ op: 'propose', network, actor }] })) as Result<FilingBatch>;
  }
  async decideBatch(batchId: string, decision: BatchDecision, actor: Actor): Promise<Result<FilingBatch>> {
    return (await this.client.workflow.getHandle(`batch-${batchId}`).executeUpdate('batch', { args: [{ op: 'decide', decision, actor }] })) as Result<FilingBatch>;
  }
  async submitBatch(batchId: string, actor: Actor): Promise<Result<FilingBatch>> {
    return (await this.client.workflow.getHandle(`batch-${batchId}`).executeUpdate('batch', { args: [{ op: 'submit', actor }] })) as Result<FilingBatch>;
  }
  ingestResponse(csv: string, actor: Actor) { return this.svc.ingestNetworkResponse(csv, actor); }
  async sweep() { return { note: 'Temporal timers handle escalation per case' }; }
}
