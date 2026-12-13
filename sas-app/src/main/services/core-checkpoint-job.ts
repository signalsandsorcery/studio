/** S-669 internal opt-in job runner. Ordinary composition and public tool registration are unchanged. */
import { actorFromProvenance } from '../../shared/types/actor';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { JobManager } from './job-manager';
import { getCurrentExecuteContext, runInExecuteContext } from './execute-context';
import { currentCoreWrite, runInCoreWrite } from './core-write-context';
import { currentCoreRoutedTool, runCoreRouted } from './core-routed-call';
import { currentCoreOperationGuard, composeCoreOperationGuards, runInCoreOperationGuard } from './core-operation-guard';
import { progressNextSteps, runInAsyncJobContext } from './async-job-helper';
import { captureCoreCheckpointRuntime, type CoreCheckpointProjection } from './core-checkpoint-runtime';
import type { createCoreCheckpointOperation, CheckpointOperationSnapshot } from './core-checkpoint-operation';
type Supervisor = ReturnType<typeof createCoreCheckpointOperation>;
export interface CoreCheckpointJobControl {
    check(): void;
    progress(percent: number, message?: string): void;
    retain(result: OperationResult): void;
    capture: Supervisor['capture'];
    applyOwned: Supervisor['applyOwned'];
    snapshot: Supervisor['snapshot'];
    /** Private dependency view; never an assertion that the shared reactive store caught up. */
    projection(): CoreCheckpointProjection;
}
export function startCoreCheckpointWorkflow(name: string, dependsOn: string[] | undefined, work: (control: CoreCheckpointJobControl) => Promise<OperationResult>): OperationResult {
    const inherited = currentCoreOperationGuard();
    const execute = getCurrentExecuteContext();
    const write = currentCoreWrite();
    const routed = currentCoreRoutedTool() ?? name;
    if (!execute || !write)
        return { success: false, action: name, error: 'missing_context', message: 'Checkpoint workflow requires original registry context.' };
    let runtime: ReturnType<typeof captureCoreCheckpointRuntime>;
    try {
        inherited?.();
        runtime = captureCoreCheckpointRuntime();
    }
    catch {
        return { success: false, action: name, error: 'core_checkpoint_unavailable', message: 'The original core runtime is unavailable for checkpoints.' };
    }
    const manager = JobManager.getInstance();
    let id: string;
    try {
        id = manager.createJob({ operation: name, dependsOn, terminalPolicy: 'monotonic', metadata: { projectId: write.projectRef } });
    }
    catch {
        return { success: false, action: name, error: 'invalid_dependency', message: 'Checkpoint workflow dependency is invalid.' };
    }
    const check = composeCoreOperationGuards(inherited, runtime.assertSession, () => manager.assertActiveMonotonic(id));
    let result: OperationResult = { success: false, action: name, error: 'incomplete', message: 'Checkpoint workflow has not completed.' };
    let latest: Readonly<CheckpointOperationSnapshot> | undefined;
    let finalizationStarted = false;
    let listenerRemoved = false;
    const publish = (): void => manager.retainEvidence(id, { ...result, changes: { ...result.changes, ...(latest ? { checkpointOutcome: latest } : {}) } });
    let operation: Supervisor;
    try {
        operation = runtime.createOperation(write.actor, check, snapshot => { latest = snapshot; publish(); });
    }
    catch {
        result = { success: false, action: name, error: 'core_checkpoint_unavailable', message: 'The original checkpoint runtime changed during admission.' };
        manager.fail(id, result.error!, undefined, result);
        return result;
    }
    const removeListener = (): void => {
        if (!listenerRemoved) {
            listenerRemoved = true;
            manager.removeListener(listener);
        }
    };
    const finishHistory = (why: 'failed' | 'cancelled'): void => {
        if (finalizationStarted)
            return;
        finalizationStarted = true; // retainEvidence emits events; latch before triggering the supervisor.
        if (why === 'cancelled')
            operation.cancel();
        void operation.finish(why).then(snapshot => { latest = snapshot; publish(); }).finally(removeListener);
    };
    const listener = (job: ReturnType<JobManager['getJob']>): void => {
        if (!job || job.id !== id)
            return;
        if (job.status === 'cancelled')
            finishHistory('cancelled');
        else if (job.status === 'failed')
            finishHistory('failed');
    };
    manager.addListener(listener);
    listener(manager.getJob(id)); // A synchronous create-job listener may already have cancelled this job.
    publish();
    const withOriginalContext = <T>(body: () => T): T => runInCoreOperationGuard(check, () => runInExecuteContext(execute, () => runInCoreWrite(write, () => runCoreRouted(routed, () => runInAsyncJobContext(id, body)))));
    manager.enqueueWorkflow(id, async () => withOriginalContext(async () => {
        const control: CoreCheckpointJobControl = {
            check,
            progress: (percent, message) => { check(); manager.updateProgress(id, percent, message); },
            retain: value => { check(); result = value; publish(); },
            capture: args => operation.capture(args),
            applyOwned: (route, params) => operation.applyOwned(route, { ...params, actor: write.actor, ...(write.group ? { group: write.group } : {}) }),
            snapshot: operation.snapshot,
            projection: () => { check(); return runtime.projection(); },
        };
        try {
            check();
            manager.updateProgress(id, 0, `Starting ${name}`);
            const returned = await work(control);
            check();
            result = returned;
            publish();
            latest = await operation.finish(result.success ? 'success' : 'failed');
            check();
            if (result.success && (latest.outcome !== 'completed' || !latest.durable)) {
                result = { ...result, success: false, error: 'checkpoint_completion_unproven', message: 'Checkpoint workflow did not prove durable completion.' };
            }
            publish();
            const { DomainEventBus } = await import('./domain-event-bus');
            check();
            if (result.success) {
                result.events = result.events?.map(event => ({ ...event, provenance: event.provenance ?? execute.provenance, actor: event.actor ?? (event.provenance !== undefined && event.provenance !== execute.provenance ? actorFromProvenance(event.provenance) : execute.actor), intentId: event.intentId ?? execute.intentId }));
                for (const event of result.events ?? []) {
                    check();
                    DomainEventBus.getInstance().emit(event);
                }
            }
            publish();
            removeListener();
            if (result.success)
                manager.complete(id, manager.getJob(id)?.result);
            else
                manager.fail(id, result.error ?? result.message, result.remediation, manager.getJob(id)?.result);
        }
        catch {
            result = { ...result, success: false, error: 'core_checkpoint_interrupted', message: 'Original checkpoint workflow was interrupted; inspect retained lifecycle evidence.' };
            publish();
            const cancelled = manager.getJob(id)?.status === 'cancelled';
            if (cancelled)
                operation.cancel();
            latest = await operation.finish(cancelled ? 'cancelled' : 'failed');
            publish();
            removeListener();
            manager.fail(id, result.error!, result.remediation, manager.getJob(id)?.result);
        }
    }));
    return { success: true, action: name, message: `${name} started — running async. jobId=${id}`, changes: { jobId: id, status: dependsOn?.length ? 'queued' : 'running', operation: name }, nextSteps: progressNextSteps(id) };
}
