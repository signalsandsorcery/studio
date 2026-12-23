/**
 * S-591C: three project-binding handlers lost their music-DB tails. No legacy project is ever bound (the legacy
 * binding store is retired at start-up, D-672), so with no core project open each answers what it answered in
 * production, and none of them reads the binding store's DB-backed paths or the music DB:
 *   - project-binding:save-tempo → the binding store's "not available" error (its first step opened the store);
 *   - project-binding:get-current-project → "No project currently bound" (the fallback answered null, no read);
 *   - project-binding:save-target-scene → "No project bound" (no current project).
 * A core project still takes the core's tempo and the core document's project.
 *
 * Step 1 of the binding-service split (S-591C #23): the rest of these handlers, plus audio-track:get-by-project and
 * loop-project:update-scene-display-name, answer what the binding store's DB methods answered with no project bound
 * (the store never opens, so each one's DB read or write never ran), without asking the store:
 *   - get-tracks → { success: true, tracks: [] }, audio-track:get-by-project → { success: true, audioTracks: [] };
 *   - create-track-with-preset → "Cannot create track - no project bound" (and no track:created event);
 *   - switch-active-scene → false (and no scene:activated event);
 *   - update-scene-generation-status and loop-project:update-scene-display-name → { success: false }.
 *
 * #601 (D-872: never a silent success): save-scene-chord-progression / save-scene-genre / save-scene-contract-prompt /
 * save-scene-extraction-audit fork to the core on a core project; with none open they used to answer { success: true }
 * (chords and genre with a musical-context event) while writing nothing. They now answer the typed no-project refusal
 * (errorCode no_project_bound) and emit nothing. save-track-midi / save-track-preset-state / get-track-preset-state
 * had no caller and are gone.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
const mockStoreReads = jest.fn();
let mockCoreOpen = false;
let mockOpening = 1;
const mockCoreSaveTempo = jest.fn(async (bpm: number) => ({ success: true, bpm }));
let mockCoreResponse: unknown = null;

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>): void => {
      mockHandlers.set(channel, fn);
    },
    removeHandler: jest.fn(),
  },
  app: { getPath: jest.fn().mockReturnValue('/mock/path') },
  BrowserWindow: jest.fn(),
  shell: { openExternal: jest.fn() },
  dialog: { showMessageBox: jest.fn() },
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: new Proxy(
    {},
    {
      // The user-intent wrapper may ask for the (always null) current project; anything else is a store read.
      get: (_t, name: string) => (...args: unknown[]) => {
        if (name === 'getCurrentProject' || name === 'resolveBoundProject') return null;
        mockStoreReads(name, ...args);
        throw new Error(`the binding store was read: ${name}`);
      },
    }
  ),
}));
jest.mock('../../services/core-project-state', () => ({ isCoreProjectOpen: () => mockCoreOpen, getCurrentCoreProject: () => mockCoreOpen ? { id: 'B' } : null, isCoreProjectOpening: () => false, isCoreProjectClosing: () => false, currentBindingRevision: () => String(mockOpening) }));
const mockEdit = jest.fn<() => Promise<unknown>>();
jest.mock('../../services/core-transitions', () => ({ coreCreateTransitionScene: () => mockEdit() }));
jest.mock('../../services/core-scene-ipc', () => ({
  coreSwitchActiveScene: async () => Boolean(await mockEdit()),
  coreCreateScene: () => mockEdit(), coreDuplicateScene: () => mockEdit(), coreDeleteScene: () => mockEdit(),
  coreSaveTempo: (bpm: number) => mockCoreSaveTempo(bpm) }));
jest.mock('../../services/core-document-runtime', () => ({ coreCurrentProjectResponse: () => mockCoreResponse }));
const mockEmitted: string[] = [];
jest.mock('../../services/domain-event-bus', () => ({
  DomainEventBus: { getInstance: (): { emit: (e: { type: string }) => void } => ({ emit: (e: { type: string }): void => void mockEmitted.push(e.type) }) },
}));
jest.mock('../../services/playback-rule-engine', () => ({ getPlaybackRuleEngine: (): Record<string, never> => ({}) }));

import { registerProjectBindingHandlers } from '../project-binding';
import { registerAudioTrackHandlers } from '../audio-track';
import { registerLoopProjectHandlers } from '../../ipc-handlers/loop-project';

async function call(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} is not registered`);
  return handler({}, ...args);
}

beforeEach(() => {
  mockHandlers.clear();
  mockStoreReads.mockClear();
  mockCoreSaveTempo.mockClear();
  mockCoreOpen = false;
  mockCoreResponse = null;
  mockEmitted.length = 0;
  registerProjectBindingHandlers();
  registerAudioTrackHandlers();
  registerLoopProjectHandlers();
});

describe('S-591C: no legacy project, no music DB', () => {
  describe.each(['switch-active-scene', 'duplicate-scene', 'delete-scene', 'create-scene', 'create-transition-scene'])('%s ownership', channel => {
    it.each(['import', 'reply', 'stable'])('protects the initiating opening across %s', async phase => {
      mockCoreOpen = true;
      mockEdit.mockReset();
      const scene = { id: 'copy', name: 'Copy' };
      mockEdit.mockImplementation(async () => {
        if (phase === 'reply') mockOpening++;
        return { success: true, scene, dbScene: scene, newActiveSceneId: scene.id };
      });
      const result = call('project-binding:' + channel, 'scene', 'target', 4);
      if (phase === 'import') mockOpening++;
      await result;
      expect(mockEdit).toHaveBeenCalledTimes(phase === 'import' ? 0 : 1);
      expect(mockEmitted).toHaveLength(phase === 'stable' ? 1 : 0);
    });
  });

  it('save-tempo answers the binding store error it always gave, and writes nothing', async () => {
    expect(await call('project-binding:save-tempo', 128, 'stale-id')).toEqual({
      success: false,
      error: 'Database not available for ProjectBindingService',
    });
    expect(mockCoreSaveTempo).not.toHaveBeenCalled();
    expect(mockStoreReads).not.toHaveBeenCalled();
  });

  it('refuses a tempo from A while B is bound without dispatching to Core', async () => {
    mockCoreOpen = true;
    expect(await call('project-binding:save-tempo', 131, 'A')).toMatchObject({ success: false, errorCode: 'stale_project' });
    expect(mockCoreSaveTempo).not.toHaveBeenCalled();
    expect(await call('project-binding:save-tempo', 131, 'B')).toEqual({ success: true, bpm: 131 });
    expect(mockCoreSaveTempo).toHaveBeenCalledTimes(1);
  });

  it('refuses a same-ID reopen during tempo dispatch', async () => {
    mockCoreOpen = true;
    const pending = call('project-binding:save-tempo', 126, 'B');
    mockOpening++;
    expect(await pending).toMatchObject({ success: false, errorCode: 'stale_project' });
    expect(mockCoreSaveTempo).not.toHaveBeenCalled();
  });

  it('refuses an old opening supplied with the same ID', async () => {
    mockCoreOpen = true;
    expect(await call('project-binding:save-tempo', 131, 'B', String(mockOpening - 1))).toMatchObject({
      success: false, errorCode: 'stale_project',
    });
    expect(mockCoreSaveTempo).not.toHaveBeenCalled();
  });

  it('maintains opening ownership after asynchronous work starts', async () => {
    mockCoreOpen = true;
    const { assertCoreOperationCurrent } = await import('../../services/core-operation-guard');
    mockCoreSaveTempo.mockImplementationOnce(async bpm => {
      await Promise.resolve();
      mockOpening++;
      assertCoreOperationCurrent();
      return { success: true, bpm };
    });
    expect(await call('project-binding:save-tempo', 131, 'B', String(mockOpening))).toMatchObject({
      success: false, errorCode: 'stale_project',
    });
  });

  it('save-tempo on a core project is the core tempo', async () => {
    mockCoreOpen = true;
    expect(await call('project-binding:save-tempo', 128)).toEqual({ success: true, bpm: 128 });
    expect(mockCoreSaveTempo).toHaveBeenCalledWith(128);
    expect(mockStoreReads).not.toHaveBeenCalled();
  });

  it('get-current-project answers "No project currently bound" off a core project; a core project is its document', async () => {
    expect(await call('project-binding:get-current-project')).toEqual({ success: false, message: 'No project currently bound' });
    mockCoreResponse = { success: true, project: { id: 'core:/m/A.sasproject' } };
    expect(await call('project-binding:get-current-project')).toBe(mockCoreResponse);
    expect(mockStoreReads).not.toHaveBeenCalled();
  });

  it('save-target-scene answers "No project bound" for a scene id and for null', async () => {
    expect(await call('project-binding:save-target-scene', 'scene-1')).toEqual({ success: false, error: 'No project bound' });
    expect(await call('project-binding:save-target-scene', null)).toEqual({ success: false, error: 'No project bound' });
    expect(mockStoreReads).not.toHaveBeenCalled();
  });
});

describe('S-591C #23: the remaining binding-store DB calls answer as production did, without asking the store', () => {
  const chords = { key: { tonic: 'C', mode: 'major' }, chords: [{ root: 'C', quality: 'maj', position: 0 }] };
  const preset = { pluginState: 'x', version: 1, updated_at: 0 };
  const refused = (what: string): unknown => ({ success: false, errorCode: 'no_project_bound', error: `${what} was not saved: no project is open.` });
  const cases: Array<[string, unknown[], unknown, string[]]> = [
    ['project-binding:get-tracks', [], { success: true, tracks: [] }, []],
    ['audio-track:get-by-project', [], { success: true, audioTracks: [] }, []],
    ['project-binding:create-track-with-preset', [{ name: 'Lead', sceneId: 's1' }, preset], { success: false, error: 'Cannot create track - no project bound' }, []],
    ['project-binding:switch-active-scene', ['s1'], false, []],
    ['project-binding:save-scene-chord-progression', [{ sceneId: 's1', chordProgression: chords }], refused('The chord progression'), []],
    ['project-binding:save-scene-chord-progression', [{ chordProgression: chords }], refused('The chord progression'), []],
    ['project-binding:save-scene-genre', ['s1', 'disco'], refused('The scene genre'), []],
    ['project-binding:save-scene-genre', ['s1', null], refused('The scene genre'), []],
    ['project-binding:save-scene-contract-prompt', ['s1', 'a prompt'], refused('The contract prompt'), []],
    ['project-binding:save-scene-extraction-audit', ['s1', { key: 'C', progression: null, bpm: '120', genre: null }], refused('The extraction audit'), []],
    ['project-binding:update-scene-generation-status', ['s1', 'failed', 'boom'], { success: false }, []],
    ['loop-project:update-scene-display-name', ['s1', 'Verse'], { success: false }, []],
  ];
  it.each(cases)('%s %j', async (channel, args, answer, events) => {
    expect(await call(channel, ...args)).toEqual(answer);
    expect(mockEmitted).toEqual(events);
    expect(mockStoreReads).not.toHaveBeenCalled();
  });
});

describe('#601 (D-872): the scene writes never answer success with no project open', () => {
  it('the three uncalled track channels are not registered', () => {
    for (const ch of ['project-binding:save-track-midi', 'project-binding:save-track-preset-state', 'project-binding:get-track-preset-state']) {
      expect(mockHandlers.has(ch)).toBe(false);
    }
  });

  it.each([
    ['project-binding:save-scene-chord-progression', [{ sceneId: 's1', chordProgression: { key: { tonic: 'C', mode: 'major' }, chords: [] } }]],
    ['project-binding:save-scene-genre', ['s1', 'disco']],
    ['project-binding:save-scene-contract-prompt', ['s1', 'a prompt']],
    ['project-binding:save-scene-extraction-audit', ['s1', null]],
  ] as Array<[string, unknown[]]>)('%s answers success:false + no_project_bound, nothing emitted', async (channel, args) => {
    const r = (await call(channel, ...args)) as { success: boolean; errorCode?: string; error?: string };
    expect(r.success).toBe(false);
    expect(r.errorCode).toBe('no_project_bound');
    expect(r.error).toMatch(/no project is open/);
    expect(mockEmitted).toEqual([]);
    expect(mockStoreReads).not.toHaveBeenCalled();
  });
});
