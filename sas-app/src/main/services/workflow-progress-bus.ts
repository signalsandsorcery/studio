/**
 * Generic workflow-progress bus.
 *
 * A small EventEmitter for long-running tools that fan out into sub-tasks
 * (e.g. `scan_audio_directory` analyzing N files, `import_samples_by_criteria`
 * importing M matches). The IPC bridge in `ipc-chat-plugin.ts` subscribes
 * per-turn and translates events into `workflow_progress` AgentLoopEvents so
 * the chat panel renders per-item status under the owning ⚡ row.
 *
 * Why a separate module (not `PluginHostImpl.onComposeProgress`):
 * - `composeProgress` lives on the synth-generator plugin's host because the
 *   compose workflow drives that plugin's UI. Any *non-compose* workflow
 *   (sample import, format conversion, batch render) has no plugin host of
 *   its own to emit on. A neutral module-level bus side-steps that.
 *
 * Shape mirrors the `workflow_progress` AgentLoopEvent variant in
 * `sas-chat-plugin/src/agent-loop.ts` deliberately: emit a full snapshot
 * every time so the reducer just replaces the row's items in place.
 */

import type { WorkflowProgressItem } from '@signalsandsorcery/chat-plugin';

export interface WorkflowProgressEvent {
  /**
   * Stable id for this workflow run. The IPC bridge ties it to the agent
   * loop's current `tool_call_start.callId` so the chat panel inlines the
   * progress under the right ⚡ row. Use any monotonic-per-call shape,
   * e.g. `"scan_audio_directory:<uuid>"` — clients don't parse it.
   */
  workflowId: string;
  /** Optional header, e.g. "Scanning 42 audio files". */
  label?: string;
  /** Full snapshot of sub-tasks every emission (not a delta). */
  items: WorkflowProgressItem[];
}

export type WorkflowProgressListener = (event: WorkflowProgressEvent) => void;
export type UnsubscribeFn = () => void;

const listeners = new Set<WorkflowProgressListener>();

export function emitWorkflowProgress(event: WorkflowProgressEvent): void {
  for (const l of listeners) {
    try {
      l(event);
    } catch (err) {
      // A misbehaving listener must never break the emitter — log and continue.
      console.warn('[workflow-progress-bus] listener threw:', err);
    }
  }
}

export function onWorkflowProgress(
  listener: WorkflowProgressListener,
): UnsubscribeFn {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test helper — drops every listener. Never called in production. */
export function _resetWorkflowProgressListenersForTests(): void {
  listeners.clear();
}
