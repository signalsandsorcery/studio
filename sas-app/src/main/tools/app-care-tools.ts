/**
 * What keeps the app in order: restart the audio engine, cancel the first plug-in scan and save the diagnostics
 * bundle, each as its button does it, and empty the log.
 */

import { DISCARD_UNSAVED, droppedFields, droppedWords, unsavedRefusal } from './leaving-unsaved';
import { app } from 'electron';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation } from '../services/next-steps-engine';
import { requireTransitionNotRendering } from './lib/prerequisites';

const NO_INPUT = { type: 'object' as const, properties: {}, required: [] };
const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const audio_engine_restart: ToolDefinition = {
  name: 'audio_engine_restart',
  scope: 'project',
  deferLoading: true,
  emits: [],
  emitsNone: 'the engine tells of its own stop and start',
  cli: { command: 'audio engine restart', examples: ['sas run audio_engine_restart'] },
  description: `Restart the audio engine and open the current project in it again, like Restart engine in Settings, Audio In / Out.

WHEN TO USE: after a change that needs it (the buffer size), or when the engine no longer answers and the user agrees.
WHEN NOT TO USE: only the plug-ins are down: plugin_host_restart.
INPUTS: discardUnsaved (optional).
OUTPUTS: { changes: { status: 'running' } } once the engine runs again and the project is open in it. Playing stops. Refused while something renders and while a recording runs, unless the engine no longer answers.`,
  inputSchema: { type: 'object', properties: { discardUnsaved: DISCARD_UNSAVED }, required: [] },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_engine_restart';
    const manager = (await import('../services/audio-engine-manager')).getAudioEngineManager();
    const lock = await requireTransitionNotRendering(action);
    // Asked, not held: the project that opens again with the engine asks the recorder too.
    const release = (await import('../services/core-recording-store')).reserveRecordingProjectChange();
    release?.();
    // An engine that is hung renders and records nothing: only then does neither stand in the way.
    const hung = (!lock.ok || !release) && (await manager.noLongerAnswers());
    if (!lock.ok && !hung) return lock.errorResult;
    if (!release && !hung) {
      const reason = 'A recording is running or just starting: a restart would cut it off.';
      return { success: false, action, message: reason, error: 'recording_in_progress', remediation: mkRemediation('validation_failed', { reason, fix: 'Stop it first (recording_stop, or Stop in the Recorder).', retryable: true }) };
    }
    // An engine that does not answer has nothing left to keep.
    const { unsavedInMemory, leavingRefusal } = await import('../services/core-project-session');
    const dropped = hung ? null : await unsavedInMemory();
    if (dropped && params?.discardUnsaved !== true) return unsavedRefusal(action, leavingRefusal(dropped).error);
    try {
      const { status, error } = await manager.restart({ reloadProject: true });
      if (status !== 'running') throw new Error(error ?? `the engine is ${status}`);
      if (!(await manager.projectReopened())) {
        const reason = 'The audio engine runs again, but the project did not open in it. Open it from the project list; nothing in it was changed.';
        return { success: false, action, message: reason, error: 'project_not_reopened', remediation: mkRemediation('no_project_bound', { reason, fix: 'Open the project again (project_open).', retryable: false }) };
      }
      return { success: true, action, message: `The audio engine runs again.${droppedWords(dropped ?? undefined)}`, changes: { status, ...droppedFields(dropped ?? undefined) } };
    } catch (err: unknown) {
      return { success: false, action, message: `The audio engine did not start again: ${text(err)}`, error: text(err), remediation: mkRemediation('engine_unreachable', { retryable: true }) };
    }
  },
};

export const plugin_scan_cancel: ToolDefinition = {
  name: 'plugin_scan_cancel',
  scope: 'project',
  deferLoading: true,
  emits: [],
  emitsNone: 'the scan itself tells how it ended',
  cli: { command: 'plugin scan-cancel', examples: ['sas run plugin_scan_cancel'] },
  description: `Stop the plug-in scan that runs when the engine first starts, like Cancel on its notice. The plug-ins found so far stay in the list.

WHEN TO USE: the user does not want to wait for the first scan.
INPUTS: none.
OUTPUTS: { changes: { cancelled: true } }. Fails with 'no_scan' when no such scan runs.`,
  inputSchema: NO_INPUT,
  async handler(): Promise<OperationResult> {
    const action = 'plugin_scan_cancel';
    const { cancelCoreFirstScan } = await import('../services/core-first-scan');
    if (await cancelCoreFirstScan()) return { success: true, action, message: 'The plug-in scan stops', changes: { cancelled: true } };
    const reason = 'No first plug-in scan is running.';
    return { success: false, action, message: reason, error: 'no_scan', remediation: mkRemediation('validation_failed', { reason, fix: 'Nothing to cancel.', retryable: false }) };
  },
};

export const logs_clear: ToolDefinition = {
  name: 'logs_clear',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: [],
  emitsNone: 'the log is no part of a project and no view shows it',
  cli: { command: 'logs clear', examples: ['sas run logs_clear'] },
  description: `Empty the log file of the app. What was in it is gone: requires the user's approval.

WHEN TO USE: the user asks for it.
WHEN NOT TO USE: a fault is still being looked for; to stop writing the log, settings_set loggingEnabled=false.
INPUTS: none.`,
  inputSchema: NO_INPUT,
  async handler(): Promise<OperationResult> {
    const { clearLogs } = await import('../logger');
    clearLogs();
    return { success: true, action: 'logs_clear', message: 'The log is empty', changes: { cleared: true } };
  },
};

export const diagnostics_save_bundle: ToolDefinition = {
  name: 'diagnostics_save_bundle',
  scope: 'project',
  deferLoading: true,
  emits: [],
  emitsNone: 'a file beside the logs, no part of a project; the answer has its path',
  cli: { command: 'diagnostics save', examples: ['sas run diagnostics_save_bundle', 'sas run diagnostics_save_bundle -p includeNames=true'] },
  description: `Save the engine's diagnostic logs as one zip file on this computer, like "Save diagnostics bundle" in Settings. Nothing is sent anywhere.

WHEN TO USE: the user wants to report a fault.
INPUTS: includeNames (default false): names and paths stay readable in it. Only when the user says so.
OUTPUTS: { changes: { path, fileCount, omitted } }. Fails with 'no_logs' when there are none yet.`,
  inputSchema: {
    type: 'object',
    properties: { includeNames: { type: 'boolean', description: 'Keep names and paths readable (default false). Only when the user says so.' } },
    required: [],
  },
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const action = 'diagnostics_save_bundle';
    const includeNames = params.includeNames === true;
    try {
      const service = (await import('../services/diagnostics/diagnostics-service')).getDiagnosticsService();
      if (!service.hasLogs()) {
        const reason = 'There are no engine logs on this computer yet.';
        return { success: false, action, message: reason, error: 'no_logs', remediation: mkRemediation('validation_failed', { reason, fix: 'Use the app until the fault shows, then save the bundle.', retryable: true }) };
      }
      const saved = await service.saveBundle(null, includeNames, {
        manifest: { appVersion: app.getVersion(), packaged: app.isPackaged },
        names: includeNames ? (await import('../services/core-notice-names')).openSongLogNames() : {},
      });
      return { success: true, action, message: `Saved ${saved.path}`, changes: { path: saved.path, fileCount: saved.files.length, omitted: saved.omitted.length } };
    } catch (err: unknown) {
      return { success: false, action, message: `The bundle was not saved: ${text(err)}`, error: text(err), remediation: mkRemediation('validation_failed', { reason: text(err), retryable: true }) };
    }
  },
};

export const appCareTools: ToolDefinition[] = [audio_engine_restart, plugin_scan_cancel, logs_clear, diagnostics_save_bundle];
