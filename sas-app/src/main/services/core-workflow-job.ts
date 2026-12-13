import { actorFromProvenance } from '../../shared/types/actor';
/** One opt-in core job, with original registry provenance, monotonic cancellation and retained write history. */
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { getCurrentExecuteContext, runInExecuteContext } from './execute-context';
import { currentCoreWrite, runInCoreWrite } from './core-write-context';
import { currentCoreRoutedTool, runCoreRouted } from './core-routed-call';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, runInCoreOperationGuard, type CoreOperationGuard } from './core-operation-guard';
import { observeCoreMutations, type CoreMutationEvidence } from './core-mutation-evidence';
import { JobManager } from './job-manager';
import { progressNextSteps, runInAsyncJobContext } from './async-job-helper';
import { getCurrentCoreProject } from './core-project-state';

export interface CoreWorkflowControl {
  check: CoreOperationGuard;
  progress(percent: number, message?: string): void;
  retain(result: OperationResult): void;
  hasUnknownMutation(): boolean;
  hasAcknowledgedMutation(): boolean;
}
export function startCoreWorkflow(
  name: string,
  dependsOn: string[] | undefined,
  work: (control: CoreWorkflowControl) => Promise<OperationResult>,
): OperationResult {
  const session = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('The original composition project was closed or reopened.'));
  session();
  const write = currentCoreWrite(); const execute = getCurrentExecuteContext(); const routed = currentCoreRoutedTool() ?? name;
  if (!write || !execute) return { success: false, action: name, message: 'Composition requires registry context.', error: 'missing_context' };
  const manager = JobManager.getInstance();
  let id: string;
  try { id = manager.createJob({ operation: name, dependsOn, terminalPolicy: 'monotonic', metadata: { projectId: getCurrentCoreProject()?.id } }); }
  catch (err) { return { success: false, action: name, message: String(err), error: 'invalid_dependency' }; }
  let result: OperationResult = { success: false, action: name, message: 'Composition has not completed.', error: 'incomplete', changes: { createdSceneIds: [], createdTrackIds: [], durable: false } };
  const sceneIds = new Set<string>(); const trackIds = new Set<string>();
  const evidence = new Map<number, CoreMutationEvidence>();
  const publish = (): void => manager.retainEvidence(id, { ...result, changes: { ...result.changes, createdSceneIds: [...sceneIds], createdTrackIds: [...trackIds], ...(sceneIds.size || trackIds.size ? { resourcesRetained: true } : {}), mutationEvidence: [...evidence.values()] } });
  const check = composeCoreOperationGuards(session, () => manager.assertActiveMonotonic(id));
  observeCoreMutations(check, (item) => {
    // A fixed ceiling bounds completed and cancelled histories; never retain note arrays or plugin states.
    if (!evidence.has(item.request) && evidence.size >= 256) evidence.delete(evidence.keys().next().value as number);
    if (item.outcome === 'accepted') {
      if (item.ids?.sceneId && sceneIds.size < 128) sceneIds.add(item.ids.sceneId);
      if (item.ids?.trackId && trackIds.size < 512) trackIds.add(item.ids.trackId);
    }
    evidence.set(item.request, item); publish();
  });
  publish();
  manager.enqueueWorkflow(id, async () => runInCoreOperationGuard(check, () => runInExecuteContext(execute, () => runInCoreWrite(write, () => runCoreRouted(routed, () => runInAsyncJobContext(id, async () => {
    const control: CoreWorkflowControl = {
      check,
      hasUnknownMutation: () => [...evidence.values()].some(e => e.outcome === 'unknown'),
      hasAcknowledgedMutation: () => [...evidence.values()].some(e => e.outcome === 'accepted'),
      progress: (percent, message) => { check(); manager.updateProgress(id, percent, message); },
      retain: (value) => { result = value; publish(); },
    };
    try {
      check(); manager.updateProgress(id, 0, `Starting ${name}`);
      result = await work(control);
      publish(); check();
      const { DomainEventBus } = await import('./domain-event-bus');
      check();
      result.events = result.events?.map(event => ({ ...event, provenance: event.provenance ?? execute.provenance, actor: event.actor ?? (event.provenance !== undefined && event.provenance !== execute.provenance ? actorFromProvenance(event.provenance) : execute.actor), intentId: event.intentId ?? execute.intentId }));
      publish();
      for (const event of result.events ?? []) { check(); DomainEventBus.getInstance().emit(event); }
      const terminal = manager.getJob(id)?.result;
      if (result.success) manager.complete(id, terminal);
      else manager.fail(id, result.error ?? result.message, result.remediation, terminal);
    } catch (err) {
      result = { ...result, success: false, error: 'core_workflow_interrupted', message: err instanceof Error ? err.message : String(err) };
      publish(); manager.fail(id, result.message, result.remediation, manager.getJob(id)?.result);
    }
  }))))));
  return { success: true, action: name, message: `${name} ${dependsOn?.length ? 'queued' : 'started'} — running async. jobId=${id}`, changes: { jobId: id, status: dependsOn?.length ? 'queued' : 'running', operation: name, ...(dependsOn?.length ? { dependsOn } : {}) }, nextSteps: progressNextSteps(id), suggestion: 'Wait for this job before using its scene. Failed or cancelled core compositions retain acknowledged resources; inspect the job result.' };
}
