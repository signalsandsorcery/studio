/**
 * closeAllPluginEditorsBounded: the lifecycle helper behind S-046 (D-031).
 *
 * Window hide, project switch and quit all ask the engine to close every
 * native plugin/FX editor window through this one helper. Its contract:
 *   - it passes the engine's outcome through;
 *   - it is wall-clock BOUNDED: a hung engine RPC or a hung engine acquisition
 *     resolves { status: 'timeout' } at the bound;
 *   - it NEVER rejects: no engine, a client without the method, a throw or a
 *     malformed reply all resolve with a status;
 *   - an engine that predates the RPC ('unsupported') is a silent no-op here
 *     (the engine client logs it once).
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import type { CloseAllEditorsOutcome } from '../../../audio-engine/bridge-interface';
import {
  CLOSE_EDITORS_BOUND_MS,
  CLOSE_EDITORS_QUIT_BOUND_MS,
  closeAllPluginEditorsBounded,
  type EditorCloser,
} from '../plugin-editor-lifecycle';

type CloseAll = (timeoutMs?: number) => Promise<CloseAllEditorsOutcome>;

function engineWith(closeAll: CloseAll): { engine: EditorCloser; closeAll: jest.Mock<CloseAll> } {
  const mock = jest.fn<CloseAll>(closeAll);
  return { engine: { closeAllPluginEditors: mock }, closeAll: mock };
}

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

afterEach(() => {
  jest.restoreAllMocks();
});

describe('closeAllPluginEditorsBounded', () => {
  it('keeps the quit bound tighter than the default bound', () => {
    expect(CLOSE_EDITORS_QUIT_BOUND_MS).toBeLessThan(CLOSE_EDITORS_BOUND_MS);
  });

  it('passes the engine outcome through and hands the bound to the RPC', async () => {
    const { engine, closeAll } = engineWith(async () => ({ status: 'closed', closed: 2 }));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const outcome = await closeAllPluginEditorsBounded('project-switch', 750, { getEngine: async () => engine });

    expect(outcome).toEqual({ status: 'closed', closed: 2 });
    expect(closeAll).toHaveBeenCalledWith(750);
  });

  it('resolves timeout at the bound when the RPC never answers', async () => {
    const { engine } = engineWith(() => never<CloseAllEditorsOutcome>());
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const started = Date.now();
    const outcome = await closeAllPluginEditorsBounded('window-hide', 40, { getEngine: async () => engine });

    expect(outcome).toEqual({ status: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('resolves timeout at the bound when the engine cannot be acquired', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outcome = await closeAllPluginEditorsBounded('quit', 40, {
      getEngine: () => never<EditorCloser>(),
    });
    expect(outcome).toEqual({ status: 'timeout' });
  });

  it('never rejects when engine acquisition throws', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outcome = await closeAllPluginEditorsBounded('quit', 500, {
      getEngine: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(outcome).toEqual({ status: 'no-engine', error: 'ECONNREFUSED' });
  });

  it('never rejects when the engine client has no closeAllPluginEditors', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outcome = await closeAllPluginEditorsBounded('project-switch', 500, { getEngine: async () => ({}) });
    expect(outcome.status).toBe('no-engine');
  });

  it('never rejects when closeAllPluginEditors throws', async () => {
    const { engine } = engineWith(async () => {
      throw new Error('socket closed');
    });
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outcome = await closeAllPluginEditorsBounded('project-switch', 500, { getEngine: async () => engine });
    expect(outcome).toEqual({ status: 'failed', error: 'socket closed' });
  });

  it('treats a malformed reply as failed', async () => {
    const engine: EditorCloser = {
      closeAllPluginEditors: async () => undefined as unknown as CloseAllEditorsOutcome,
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const outcome = await closeAllPluginEditorsBounded('project-switch', 500, { getEngine: async () => engine });
    expect(outcome.status).toBe('failed');
  });

  it('an older engine (unsupported) is a quiet no-op', async () => {
    const { engine } = engineWith(async () => ({ status: 'unsupported' }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const outcome = await closeAllPluginEditorsBounded('window-hide', 500, { getEngine: async () => engine });

    expect(outcome).toEqual({ status: 'unsupported' });
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
