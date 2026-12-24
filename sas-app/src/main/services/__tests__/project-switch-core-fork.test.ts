/**
 * S-483 (doc 12 §2.2): the kind fork at the top of the one open path. A `core:<path>` id (or a core ref) goes to the
 * core project session and never reaches a legacy step (no DB lookup, no engine call); a legacy id is refused before
 * any legacy step (D-672).
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';

const getSharedEngine = jest.fn(() => Promise.reject(new Error('the legacy path must not run')));
const getProjectForBinding = jest.fn((): unknown => null);

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine,
  emitSyntheticEngineEvent: jest.fn(),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getProjectForBinding, getCurrentProject: jest.fn(() => null) },
}));

jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));

import { switchToProjectById } from '../project-switch-service';
import { CONVERT_RUN_REFUSAL, releaseConvertRunLock, takeConvertRunLock } from '../convert/run-lock';
import {
  _resetCoreProjectSessionForTests,
  REFUSE_LEGACY_IN_CORE_ONLY,
  setCoreProjectSessionDeps,
  type CoreProjectSessionDeps,
} from '../core-project-session';
function stubDeps(): { deps: CoreProjectSessionDeps; touched: string[] } {
  const touched: string[] = [];
  const fail = (what: string) => (): never => {
    touched.push(what);
    throw new Error(`${what} must not be called`);
  };
  const deps = {
    client: {
      stopTransport: fail('stopTransport'),
      open: fail('open'),
      create: fail('create'),
      save: fail('save'),
      saveAs: fail('saveAs'),
      close: fail('close'),
      snapshotHead: fail('snapshotHead'),
      onEvent: () => () => undefined,
    },
    library: fail('library'),
    applyBinding: fail('applyBinding'),
    emitSwitched: fail('emitSwitched'),
    emitProjectLoaded: fail('emitProjectLoaded'),
    toast: fail('toast'),
    defaultProjectsFolder: () => '/nonexistent',
    homeDir: () => '/nonexistent-home',
    now: () => new Date(0),
    log: () => undefined,
    warn: () => undefined,
  } as unknown as CoreProjectSessionDeps;
  return { deps, touched };
}

afterEach(() => {
  _resetCoreProjectSessionForTests();
  jest.clearAllMocks();
});

describe('switchToProjectById: the kind fork', () => {
  it('a core id goes to the core session (a missing package is refused there, before any core call); no legacy step runs', async () => {
    const { deps, touched } = stubDeps();
    setCoreProjectSessionDeps(deps);
    const r = await switchToProjectById('core:/nonexistent/Music/Song.sasproject');
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_NOT_FOUND' });
    expect(touched).toEqual([]);
    expect(getProjectForBinding).not.toHaveBeenCalled();
    expect(getSharedEngine).not.toHaveBeenCalled();
  });

  it('a core ref object routes the same way', async () => {
    const { deps } = stubDeps();
    setCoreProjectSessionDeps(deps);
    const r = await switchToProjectById({ kind: 'core', path: '/nonexistent/Song.sasproject' });
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_NOT_FOUND' });
    expect(getProjectForBinding).not.toHaveBeenCalled();
  });

  // D-672 (P2): the Rust-only app refuses every legacy id up front: no DB lookup, no engine, no spinner, whether or not
  // the id exists.
  it('D-672: a legacy id is refused before any lookup or engine call', async () => {
    const { deps, touched } = stubDeps();
    setCoreProjectSessionDeps(deps);
    const loading: boolean[] = [];
    for (const id of ['legacy-abc', 'legacy-gone']) {
      const r = await switchToProjectById(id, { broadcastLoadingState: (l) => loading.push(l) });
      expect(r).toEqual({ success: false, errorCode: 'LEGACY_REFUSED', error: REFUSE_LEGACY_IN_CORE_ONLY });
    }
    expect(REFUSE_LEGACY_IN_CORE_ONLY).toMatch(/^This project was made with version 5\.1 or earlier\. This version cannot open or convert it yet\./);
    expect(getProjectForBinding).not.toHaveBeenCalled();
    expect(getSharedEngine).not.toHaveBeenCalled();
    expect(touched).toEqual([]);
    expect(loading).toEqual([]);
  });

  // S-550 (G5) + S-591C: while a copy is being made, a legacy id is refused with the run lock's answer, still before any
  // lookup or engine call; a core id is not held up by it.
  it('a legacy id during a convert run gets the run-lock refusal, no lookup or engine call', async () => {
    const { deps, touched } = stubDeps();
    setCoreProjectSessionDeps(deps);
    const token = takeConvertRunLock('c'.repeat(32));
    expect(token).not.toBeNull();
    try {
      const r = await switchToProjectById('legacy-abc');
      expect(r).toEqual({ success: false, errorCode: 'CONVERT_RUN_IN_PROGRESS', error: CONVERT_RUN_REFUSAL });
    } finally {
      releaseConvertRunLock(token as NonNullable<typeof token>);
    }
    expect(getProjectForBinding).not.toHaveBeenCalled();
    expect(getSharedEngine).not.toHaveBeenCalled();
    expect(touched).toEqual([]);
  });
});
