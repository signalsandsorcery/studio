// Behavioral Jest test for browser-mode Undo/Redo stack across tempo, bars, and contract prompt edits.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadProjectState } from '../browserProjectPersistence';

interface ShimApi {
  undo: {
    canUndo: () => Promise<boolean>;
    canRedo: () => Promise<boolean>;
    undo: () => Promise<{ ok: boolean; success: boolean; label?: string; error?: string }>;
    redo: () => Promise<{ ok: boolean; success: boolean; label?: string; error?: string }>;
    olderStepsGone: () => Promise<string | null>;
  };
  binding: { newProject: (args: { name: string }) => Promise<{ success: boolean }> };
  engineState: {
    getState: () => Promise<{ transport: { bpm: number } }>;
  };
  projectBinding: {
    saveTempo: (bpm: number) => Promise<{ success: boolean }>;
    getCurrentProject: () => Promise<{ project: { scenes: Array<{ length_bars: number; chord_progression: { chords: string[] } }> } }>;
    saveSceneContractPrompt: (sceneId: string, prompt: string) => Promise<{ success: boolean }>;
  };
  scene: {
    setBars: (sceneId: string, bars: number) => Promise<{ success: boolean; chordProgressionCleared?: boolean }>;
  };
  deck: { setLoopBars: (deckId: string, bars: number) => Promise<{ success: boolean }> };
  pluginHost: {
    invoke: (pluginId: string, method: string, args?: unknown[], sceneId?: string | null) => Promise<unknown>;
  };
}

function loadFreshShim(preload?: object): ShimApi {
  localStorage.clear();
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;
  if (preload) win.electronAPI = preload;

  const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
  const rawSource = fs
    .readFileSync(shimPath, 'utf8')
    .replace(/\bimport\.meta\b/g, '({ env: {} })');
  const { outputText } = ts.transpileModule(rawSource, {
    fileName: shimPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });

  const shimDir = path.dirname(shimPath);
  const jestRequire = (id: string): unknown =>
    id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id);
  const cjsExports: Record<string, unknown> = {};
  const cjsModule = { exports: cjsExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(
    jestRequire,
    cjsModule,
    cjsExports,
  );

  const install = cjsExports.installBrowserElectronApiShim as (() => void) | undefined;
  if (install) install();
  return win.electronAPI as ShimApi;
}

describe('browserElectronApiShim Undo/Redo stack', () => {
  it('leaves the Electron preload in charge without installing Web storage or playback hooks', () => {
    const preload = Object.freeze({ undo: Object.freeze({ canUndo: jest.fn() }) });
    const listen = jest.spyOn(window, 'addEventListener');
    const write = jest.spyOn(Storage.prototype, 'setItem');
    try {
      jest.isolateModules(() => {
        expect(loadFreshShim(preload)).toBe(preload);
      });
      expect(window).not.toHaveProperty('__SAS_PHASE3__');
      expect(write).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      write.mockRestore();
      delete (window as unknown as Record<string, unknown>).electronAPI;
    }
  });

  it.each(['scene', 'deck'] as const)('a new length from the %s control clears the chords, shows none, and one undo restores both', async control => {
    const api = loadFreshShim();
    const shown = async () => {
      const [scene] = (await api.projectBinding.getCurrentProject()).project.scenes;
      return { bars: scene.length_bars, chords: scene.chord_progression.chords };
    };
    const before = await shown();
    expect(before.bars).toBe(4);
    expect(before.chords).toHaveLength(16);
    expect(await (control === 'scene' ? api.scene.setBars('scene-1', 8) : api.deck.setLoopBars('loop-a', 8)))
      .toMatchObject({ success: true });
    expect(await shown()).toEqual({ bars: 8, chords: [] });
    expect((await api.undo.undo()).success).toBe(true);
    expect(await shown()).toEqual(before);
    expect(await api.undo.canUndo()).toBe(false);
  });

  it('supports undo/redo across tempo, bars, and contract prompt edits with edit:undo-changed events', async () => {
    const api = loadFreshShim();
    let changedEvents = 0;
    const onChanged = () => {
      changedEvents += 1;
    };
    window.addEventListener('edit:undo-changed', onChanged);

    try {
      expect(await api.undo.canUndo()).toBe(false);
      expect(await api.undo.canRedo()).toBe(false);
      expect((await api.undo.undo()).success).toBe(false);

      // Baseline tempo & scene
      await api.projectBinding.saveTempo(140);
      await api.scene.setBars('scene-1', 8);
      await api.projectBinding.saveSceneContractPrompt('scene-1', 'dark dubstep 140 bpm');

      expect(await api.undo.canUndo()).toBe(true);
      expect(await api.undo.canRedo()).toBe(false);
      expect(loadProjectState('browser-default').bpm).toBe(140);
      expect(loadProjectState('browser-default').scenes['scene-1']?.bars).toBe(8);
      expect(loadProjectState('browser-default').scenes['scene-1']?.contractPrompt).toBe(
        'dark dubstep 140 bpm',
      );

      // Undo contract prompt
      const u1 = await api.undo.undo();
      expect(u1).toMatchObject({ ok: true, success: true, label: 'Edit chord description' });
      expect(await api.undo.canRedo()).toBe(true);
      expect(loadProjectState('browser-default').scenes['scene-1']?.contractPrompt).not.toBe(
        'dark dubstep 140 bpm',
      );

      // Undo bars
      const u2 = await api.undo.undo();
      expect(u2).toMatchObject({ ok: true, success: true, label: 'Change scene bars' });
      expect(loadProjectState('browser-default').scenes['scene-1']?.bars).toBe(4);

      // Undo tempo
      const u3 = await api.undo.undo();
      expect(u3).toMatchObject({ ok: true, success: true, label: 'Change tempo' });
      expect(await api.undo.canUndo()).toBe(false);
      expect((await api.undo.undo()).success).toBe(false);

      // Redo all three
      expect(await api.undo.redo()).toMatchObject({ ok: true, success: true, label: 'Change tempo' });
      expect(loadProjectState('browser-default').bpm).toBe(140);
      expect((await api.engineState.getState()).transport.bpm).toBe(140);

      expect(await api.undo.redo()).toMatchObject({
        ok: true,
        success: true,
        label: 'Change scene bars',
      });
      expect(loadProjectState('browser-default').scenes['scene-1']?.bars).toBe(8);

      // New edit after partial undo clears redo stack
      await api.projectBinding.saveTempo(128);
      expect(await api.undo.canRedo()).toBe(false);
      expect((await api.undo.redo()).success).toBe(false);
      expect(changedEvents).toBeGreaterThanOrEqual(8);
    } finally {
      window.removeEventListener('edit:undo-changed', onChanged);
    }
  });

  it('says that the older steps are gone only when some were dropped, and only in that song', async () => {
    const api = loadFreshShim();
    const older = 'The older steps are no longer kept.';
    const edits = async (count: number): Promise<void> => {
      for (let n = 0; n < count; n += 1) await api.projectBinding.saveTempo(100 + n);
    };
    const undoAll = async (): Promise<number> => {
      let steps = 0;
      while ((await api.undo.undo()).ok) steps += 1;
      return steps;
    };
    expect(await api.undo.undo()).toEqual({ ok: false, success: false, error: 'nothing_to_undo' });
    expect(await api.undo.redo()).toEqual({ ok: false, success: false, error: 'nothing_to_redo' });
    await edits(50);
    expect(await undoAll()).toBe(50);
    expect(await api.undo.olderStepsGone()).toBeNull();
    await edits(51);
    expect(await api.undo.olderStepsGone()).toBeNull(); // there are steps to take back
    expect(await undoAll()).toBe(50);
    expect(await api.undo.olderStepsGone()).toBe(older);
    expect(await api.undo.undo()).toEqual({ ok: false, success: false, error: 'nothing_to_undo', notice: older });
    expect((await api.undo.redo()).ok).toBe(true);
    expect(await api.undo.olderStepsGone()).toBeNull();
    await api.binding.newProject({ name: 'Another' });
    expect([await api.undo.canUndo(), await api.undo.olderStepsGone()]).toEqual([false, null]);
  });

  it('records one step each for adding a track, renaming it and writing its notes, like Desktop', async () => {
    const api = loadFreshShim();
    const synth = '@signalsandsorcery/synth-generator';
    const tracks = async (): Promise<Array<{ id: string; name: string }>> =>
      (await api.pluginHost.invoke(synth, 'getSceneTracks', [])) as Array<{ id: string; name: string }>;
    const notes = async (id: string): Promise<number> =>
      ((await api.pluginHost.invoke(synth, 'readMidiNotes', [id])) as { notes: unknown[] }).notes.length;

    const added = (await api.pluginHost.invoke(synth, 'addTrack', [{ name: 'Lead' }])) as { id: string };
    await api.pluginHost.invoke(synth, 'setTrackName', [added.id, 'Hook']);
    const written = (await api.pluginHost.invoke(synth, 'writeMidiClip', [
      added.id,
      { notes: [{ pitch: 60, velocity: 100, startBeat: 0, durationBeats: 1 }] },
    ])) as { success: boolean };
    expect(written.success).toBe(true);
    expect(await notes(added.id)).toBe(1);

    // Undo walks back one step at a time, newest first.
    expect(await api.undo.undo()).toMatchObject({ ok: true, label: 'Write notes' });
    expect(await notes(added.id)).toBe(0);
    expect((await tracks()).map((t) => t.name)).toEqual(['Hook']);

    expect(await api.undo.undo()).toMatchObject({ ok: true, label: 'Rename track' });
    expect((await tracks()).map((t) => t.name)).toEqual(['Lead']);

    expect(await api.undo.undo()).toMatchObject({ ok: true, label: 'Add track' });
    expect(await tracks()).toEqual([]);
    expect(await api.undo.canUndo()).toBe(false);

    // Redo brings each back with the same track id.
    expect(await api.undo.redo()).toMatchObject({ ok: true, label: 'Add track' });
    expect((await tracks()).map((t) => [t.id, t.name])).toEqual([[added.id, 'Lead']]);
    expect(await api.undo.redo()).toMatchObject({ ok: true, label: 'Rename track' });
    expect(await api.undo.redo()).toMatchObject({ ok: true, label: 'Write notes' });
    expect((await tracks()).map((t) => t.name)).toEqual(['Hook']);
    expect(await notes(added.id)).toBe(1);
  });

  it('records no step for a rename that changes nothing, whenever it is written', async () => {
    // Every write stamps the track with the time, so the clock must not decide whether an edit changed anything.
    // Only Date is faked: the shim's own timers keep running.
    jest.useFakeTimers({
      now: new Date('2026-01-01T00:00:00.000Z'),
      doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
        'nextTick', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'],
    });
    try {
      const api = loadFreshShim();
      const synth = '@signalsandsorcery/synth-generator';
      const added = (await api.pluginHost.invoke(synth, 'addTrack', [{ name: 'Pad' }])) as { id: string };
      jest.setSystemTime(new Date('2026-01-01T00:00:05.000Z'));
      await api.pluginHost.invoke(synth, 'setTrackName', [added.id, 'Pad']);
      expect(await api.undo.undo()).toMatchObject({ ok: true, label: 'Add track' });
      expect(await api.undo.canUndo()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});
