/**
 * @jest-environment node
 *
 * S-349: the codec that carries a PluginError's code and details across `pluginHost:invoke`.
 *
 * Electron moves a handler's RESOLVED value by structured clone (the envelope arrives intact), while a REJECTION
 * reaches the renderer as `new Error("Error invoking remote method '<channel>': <error.toString()>")` — message
 * only. These tests go through both real shapes.
 */
import { describe, it, expect } from '@jest/globals';
import { PluginError as AppPluginError } from '../types/plugin-sdk.types';
import { PluginError as SdkPluginError } from '@signalsandsorcery/plugin-sdk';
import {
  PLUGIN_ERROR_IPC_KEY,
  decodePluginErrorFromIpc,
  encodePluginErrorForIpc,
} from '../plugin-error-ipc';

/** What ipcRenderer.invoke rejects with when the main handler throws (Electron #24427). */
function electronRejection(thrown: Error): Error {
  return new Error(`Error invoking remote method 'pluginHost:invoke': ${thrown.toString()}`);
}

describe('S-349: PluginError ⇄ pluginHost:invoke envelope', () => {
  it('a PluginError (the app\'s or the SDK\'s class) survives the structured clone with code, message and details', () => {
    for (const ErrorClass of [AppPluginError, SdkPluginError]) {
      const envelope = encodePluginErrorForIpc(
        new ErrorClass('ENGINE_ERROR', 'Audio is rendering right now', { reason: 'RENDER_IN_PROGRESS', retryable: true })
      );
      expect(envelope).not.toBeNull();
      expect(decodePluginErrorFromIpc(structuredClone(envelope))).toEqual({
        code: 'ENGINE_ERROR',
        message: 'Audio is rendering right now',
        details: { reason: 'RENDER_IN_PROGRESS', retryable: true },
      });
    }
  });

  it('details that are not plain data are dropped, the code and message kept', () => {
    const envelope = encodePluginErrorForIpc(
      new AppPluginError('ENGINE_ERROR', 'boom', { fn: (): number => 1 } as unknown as Record<string, unknown>)
    );
    expect(decodePluginErrorFromIpc(structuredClone(envelope))).toEqual({ code: 'ENGINE_ERROR', message: 'boom', details: {} });

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const noDetails = encodePluginErrorForIpc(new AppPluginError('ENGINE_ERROR', 'boom', cyclic));
    expect(decodePluginErrorFromIpc(noDetails)).toEqual({ code: 'ENGINE_ERROR', message: 'boom' });
  });

  it('anything that is not a PluginError keeps rejecting as before (no envelope)', () => {
    const stale = Object.assign(new Error('The project changed while …'), { name: 'StaleProjectWriteError' });
    const fsError = Object.assign(new Error("ENOENT: no such file or directory, open '/x'"), { code: 'ENOENT' });
    for (const error of [new Error('Engine offline'), stale, fsError, 'a string', null, undefined]) {
      expect(encodePluginErrorForIpc(error)).toBeNull();
    }
  });

  it('an ordinary result, or Electron\'s rejection text, never decodes as a PluginError', () => {
    const rejected = electronRejection(new AppPluginError('TRACK_NOT_FOUND', 'Track not found: 3620'));
    expect(rejected.message).toBe("Error invoking remote method 'pluginHost:invoke': PluginError: Track not found: 3620");
    for (const value of [undefined, null, 'ok', 42, [], { id: 'track-1' }, { [PLUGIN_ERROR_IPC_KEY]: { code: 7 } }, rejected]) {
      expect(decodePluginErrorFromIpc(value)).toBeNull();
    }
  });
});
