/**
 * S-536 (app half): the agent tools that open and close plugin editor windows, on a project of the engine core.
 * They run INSTEAD of the legacy handlers (rack-operations.ts `instrument_open_editor` / `instrument_close_editor`,
 * fx-rack-tools.ts `fx_open_editor`, which read the legacy engine's plugin list) when a core project is open. The
 * selectors resolve against the held document (the prerequisites helpers, S3), the window opens through the core's
 * C++-parity editor wire (core-plugin-editors.ts), and the envelopes are the legacy tools'.
 *
 * Opening a window writes nothing to the document; what the user then changes in it the core captures itself.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreTrack, type CoreTrack } from '../../services/core-document';
import { findFxBySelector, findTrackBySelector } from '../lib/prerequisites';
import { closeCoreInstrumentEditor, openCoreInstrumentEditor, openCoreTrackFxEditor } from '../../services/core-plugin-editors';

export type CoreEditorToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

const NOT_LOADED = 'The project document is not loaded yet.';

function notLoaded(action: string): OperationResult {
  return { success: false, action, message: NOT_LOADED, error: NOT_LOADED, suggestion: 'Retry in a moment; if it persists, reopen the project.' };
}

function heldTrack(trackId: string): CoreTrack | null {
  const a = activeCoreDocument();
  return a ? findCoreTrack(a.doc.project, trackId)?.track ?? null : null;
}

function engineFailure(action: string, message: string, error: string): OperationResult {
  const remediation = mkRemediation('engine_unreachable', { reason: `The engine could not open the editor: ${error}` });
  return { success: false, action, message, error, suggestion: remediationToSuggestion(remediation), remediation };
}

const instrumentOpenEditor: CoreEditorToolHandler = async (params) => {
  const action = 'instrument_open_editor';
  const found = await findTrackBySelector(String(params.track ?? ''), action);
  if (!found.ok) return found.errorResult;
  const { trackId, trackName } = found;
  const track = heldTrack(trackId);
  if (!track) return notLoaded(action);
  const r = await openCoreInstrumentEditor(track);
  if (!r.ok && r.code === 'NO_INSTRUMENT') {
    const remediation = mkRemediation('track_not_found', {
      reason: `"${trackName}" has no instrument plugin loaded.`,
      fix: 'Put an instrument on it first (rack_set_instrument / add_instrument), then reopen.',
    });
    return { success: false, action, message: `No instrument on "${trackName}"`, error: 'no instrument plugin', suggestion: remediationToSuggestion(remediation), remediation };
  }
  if (!r.ok && r.code === 'NOT_INSTRUMENT') {
    const remediation = mkRemediation('track_not_found', {
      reason: `"${trackName}" has no instrument: its first plugin${r.name ? ` (${r.name})` : ''} is an effect.`,
      fix: 'Open the effect with fx_open_editor, or put an instrument on the track first (rack_set_instrument / add_instrument).',
    });
    return { success: false, action, message: `No instrument on "${trackName}"`, error: r.error, suggestion: remediationToSuggestion(remediation), remediation };
  }
  if (!r.ok && r.code === 'UNKNOWN_KIND') {
    const remediation = mkRemediation('unknown', {
      reason: `Can't tell whether the first plugin on "${trackName}"${r.name ? ` (${r.name})` : ''} is an instrument or an effect.`,
      fix: 'Try again once the plugin scan has finished.',
    });
    return { success: false, action, message: `Can't tell whether "${trackName}" has an instrument`, error: r.error, suggestion: remediationToSuggestion(remediation), remediation };
  }
  if (!r.ok) return engineFailure(action, `Failed to open editor for "${trackName}"`, r.error);
  return {
    success: true,
    action,
    message: `Opened the ${r.name} editor for "${trackName}"`,
    changes: { track: trackName, pluginName: r.name },
    nextSteps: [
      {
        description: 'Close it again when the user is done',
        cli: `sas run instrument_close_editor -p track="${trackName}"`,
        mcp: { tool: 'instrument_close_editor', args: { track: trackName } },
        priority: 'secondary',
      },
    ],
  };
};

const instrumentCloseEditor: CoreEditorToolHandler = async (params) => {
  const action = 'instrument_close_editor';
  const found = await findTrackBySelector(String(params.track ?? ''), action);
  if (!found.ok) return found.errorResult;
  const { trackId, trackName } = found;
  const track = heldTrack(trackId);
  if (!track) return notLoaded(action);
  await closeCoreInstrumentEditor(track);
  return { success: true, action, message: `Closed the instrument editor for "${trackName}"`, changes: { track: trackName } };
};

const fxOpenEditor: CoreEditorToolHandler = async (params) => {
  const action = 'fx_open_editor';
  const fx = await findFxBySelector(String(params.track ?? ''), String(params.fx ?? ''), action);
  if (!fx.ok) return fx.errorResult;
  const { trackId, trackName, fxName, fxIndex } = fx;
  const track = heldTrack(trackId);
  if (!track) return notLoaded(action);
  const r = await openCoreTrackFxEditor(track, fxIndex);
  if (!r.ok) return engineFailure(action, `Failed to open the ${fxName} editor on "${trackName}"`, r.error);
  return { success: true, action, message: `Opened the ${fxName} editor on "${trackName}"`, changes: { track: trackName, fxName, fxIndex } };
};

export const CORE_EDITOR_TOOL_HANDLERS: Readonly<Record<string, CoreEditorToolHandler>> = {
  instrument_open_editor: instrumentOpenEditor,
  instrument_close_editor: instrumentCloseEditor,
  fx_open_editor: fxOpenEditor,
};
