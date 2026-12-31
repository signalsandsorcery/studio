import type { Page } from '@playwright/test';
import type { Op } from '@signalsandsorcery/arranger-contract';
import type {
  ArrangementEditResult, ArrangementIpcReply, ArrangementLevelsEvent, ArrangementPeaksReply, ArrangementPeaksRequest,
  ArrangementPlayheadSample, ArrangementViewState,
} from '../../src/shared/types/arrangement-editor.types';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio, startArrangement } from './helpers/studio-harness';
import {
  arrangementView, exerciseArrangementEditor, exerciseArrangementPlayback, exerciseArrangerRow,
} from '../flows/arranger-flow';
import { onlyOnDesktop } from './helpers/web-surface';

type Studio = Window & {
  electronAPI: {
    binding: {
      newProject(opts: { name: string }): Promise<{ success: boolean; projectId: string }>;
      saveProject(id: string): Promise<{ success: boolean }>;
    };
    projectBinding: {
      getCurrentProject(): Promise<{ project: { id: string; activeSceneId: string } }>;
      createScene(name: string): Promise<{ success: boolean; sceneId: string }>;
      switchActiveScene(scene: string): Promise<boolean>;
    };
    pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene: string): Promise<T> };
    arrangement: {
      getView(id: string): Promise<ArrangementIpcReply<ArrangementViewState>>;
      getPeaks(req?: ArrangementPeaksRequest): Promise<ArrangementIpcReply<ArrangementPeaksReply>>;
      getPosition(): Promise<ArrangementIpcReply<ArrangementPlayheadSample>>;
      enterMode(id: string): Promise<ArrangementIpcReply<ArrangementViewState>>;
      applyOps(id: string, ops: Op[], label: string): Promise<ArrangementIpcReply<ArrangementEditResult>>;
      undo(id: string): Promise<ArrangementIpcReply<ArrangementEditResult>>;
      play(): Promise<ArrangementIpcReply<true | 'pending'>>;
      stop(): Promise<ArrangementIpcReply<true>>;
      seek(seconds: number): Promise<ArrangementIpcReply<true>>;
      setLevelStreaming(enabled: boolean): Promise<ArrangementIpcReply<true>>;
      on(channel: 'engine:arrangementLevels', cb: (event: ArrangementLevelsEvent) => void): () => void;
    };
  };
};

test('Arranger row folds, reopens and transfers transport focus to Compose @web', async ({ webContext }) => {
    onlyOnDesktop('The timeline', 'arranger-edits.spec.ts and playing.spec.ts');
  const page = await webContext.newPage();
  const errors = await launchStudio(page, { e2eTestMode: true });
  await exerciseArrangerRow(page);
  await errors.assertClean();
});

async function freshProject(page: Page) {
  const errors = await launchStudio(page, { e2eTestMode: true, dismissModal: false });
  await page.waitForFunction(() => !!(window as unknown as Studio).electronAPI?.binding);
  const project = await page.evaluate(async () => {
    const { binding, projectBinding } = (window as unknown as Studio).electronAPI;
    const created = await binding.newProject({ name: 'Arrangement parity' });
    const { project } = await projectBinding.getCurrentProject();
    if (!created.success || !created.projectId || created.projectId !== project.id) throw Error('New project failed');
    return project;
  });
  expect(project.activeSceneId).toBeTruthy();
  return { errors, project };
}

// The original editor and transport assertions are shared with Electron.
test.describe('Local Arranger parity @web', () => {
  test('seed scenes, edit, undo, redo and reopen the saved timeline', async ({ webContext }) => {
    onlyOnDesktop('The timeline', 'arranger-edits.spec.ts and playing.spec.ts');
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const chorus = await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.createScene('Chorus'));
    expect(chorus.success).toBe(true);
    expect(chorus.sceneId).toBeTruthy();
    expect(chorus.sceneId).not.toBe(project.activeSceneId);
    // Rebind the renderer to the project made through the API.
    await page.reload({ waitUntil: 'domcontentloaded' });
    const doc = await exerciseArrangementEditor(page, project.id, [project.activeSceneId, chorus.sceneId]);
    const saved = await page.evaluate(id => (window as unknown as Studio).electronAPI.binding.saveProject(id), project.id);
    expect(saved.success).toBe(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Show arranger' }).click();
    expect((await arrangementView(page, project.id)).doc).toEqual(doc);
    await expect(page.locator('[data-sas-part="instance-label"]').first()).toHaveText('Cold open');
    await errors.assertClean();
  });

  test('play a real synth layer, follow its meter and playhead, then stop and leave Arrange', async ({ webContext }) => {
    onlyOnDesktop('The timeline', 'arranger-edits.spec.ts and playing.spec.ts');
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const trackId = await page.evaluate(async scene => {
      const { pluginHost } = (window as unknown as Studio).electronAPI;
      const synth = '@signalsandsorcery/synth-generator';
      const { id } = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{
        name: 'Arranged lead', role: 'lead', meta: { presetId: 'lead-bright-square' },
      }], scene);
      const notes = Array.from({ length: 16 }, (_, startBeat) => ({
        startBeat, durationBeats: 0.75, pitch: 60, velocity: 110,
      }));
      const written = await pluginHost.invoke<{ success: boolean }>(synth, 'writeMidiClip', [id, { notes }], scene);
      if (!id || !written.success) throw Error('Failed to write arranged lead');
      return id;
    }, project.activeSceneId);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Show arranger' }).click();
    await exerciseArrangementPlayback(page, project.id, trackId);
    await errors.assertClean();
  });

  test('the lanes draw each layer, and draw it again when its notes change in Compose', async ({ webContext }) => {
    onlyOnDesktop('The timeline', 'arranger-edits.spec.ts and playing.spec.ts');
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const trackId = await page.evaluate(async scene => {
      const { pluginHost } = (window as unknown as Studio).electronAPI;
      const synth = '@signalsandsorcery/synth-generator';
      const { id } = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{
        name: 'Drawn lead', role: 'lead', meta: { presetId: 'lead-bright-square' },
      }], scene);
      await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [{ startBeat: 0, durationBeats: 1, pitch: 60, velocity: 110 }] }], scene);
      return id;
    }, project.activeSceneId);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await startArrangement(page);
    /** The highest peak in each quarter of the layer's loop. */
    const quarters = () => page.evaluate(async id => {
      const reply = await (window as unknown as Studio).electronAPI.arrangement.getPeaks({ trackIds: [id] });
      const drawn = reply.ok ? reply.data.tracks[id] : undefined;
      if (!drawn || !('levels' in drawn)) return [];
      const max = Array.from(drawn.levels[0].max);
      return [0, 1, 2, 3].map(q => Math.max(...max.slice(q * max.length / 4, (q + 1) * max.length / 4)));
    }, trackId);
    const canvases = page.getByTestId('arrangement-pane').locator('canvas');
    const drawing = () => canvases.evaluateAll(all => all.map(canvas => (canvas as HTMLCanvasElement).toDataURL()).join());
    /** The drawing once it has stayed the same for a second. */
    const settled = async (): Promise<string> => {
      let last = await drawing();
      for (let same = 0; same < 4;) {
        await page.waitForTimeout(250);
        const now = await drawing();
        same = now === last ? same + 1 : 0;
        last = now;
      }
      return last;
    };
    const before = await quarters();
    expect(before).toHaveLength(4);
    expect(Math.max(...before)).toBeGreaterThan(0.01);
    const first = await settled();
    // Nothing of the arrangement itself changes here.
    await page.evaluate(async ({ id, scene }) => {
      const notes = [0, 4, 8, 12].map(startBeat => ({ startBeat: startBeat + 2, durationBeats: 0.25, pitch: 48, velocity: 60 }));
      await (window as unknown as Studio).electronAPI.pluginHost.invoke('@signalsandsorcery/synth-generator', 'writeMidiClip', [id, { notes }], scene);
    }, { id: trackId, scene: project.activeSceneId });
    await expect.poll(drawing).not.toBe(first);
    expect(await quarters()).not.toEqual(before);
    await errors.assertClean();
  });

  test('a previous project cannot seed or edit the active arrangement', async ({ webContext }) => {
    onlyOnDesktop('The timeline', 'arranger-edits.spec.ts and playing.spec.ts');
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const result = await page.evaluate(async id => {
      const { arrangement, binding } = (window as unknown as Studio).electronAPI;
      const old = await arrangement.enterMode(id);
      if (!old.ok || !old.data.doc) throw Error('Missing original arrangement');
      const { projectId } = await binding.newProject({ name: 'Other arrangement' });
      const stale = await arrangement.enterMode(id);
      const empty = await arrangement.getView(projectId);
      const current = await arrangement.enterMode(projectId);
      if (!current.ok || !current.data.doc) throw Error('Missing second arrangement');
      const instance = Object.values(current.data.doc.instances)[0];
      const edit = await arrangement.applyOps(old.data.doc.id, [
        { op: 'set_instance_label', instanceId: instance.id, label: 'Wrong project' },
      ], 'Stale edit');
      return { stale, empty, edit, current: current.data.doc, after: await arrangement.getView(projectId) };
    }, project.id);
    expect(result.stale).toMatchObject({ ok: false, errorCode: 'PROJECT_MISMATCH' });
    expect(result.empty).toMatchObject({ ok: true, data: { doc: null } });
    expect(result.edit).toMatchObject({ ok: false, errorCode: 'NO_ARRANGEMENT' });
    expect(result.after).toMatchObject({ ok: true, data: { undo: { canUndo: false } } });
    if (!result.after.ok) throw Error(result.after.error);
    expect(result.after.data.doc).toEqual(result.current);
    await errors.assertClean();
  });

  test('seeking across a section boundary changes the audible layer without switching Compose', async ({ webContext }) => {
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const heard = await page.evaluate(async ({ id, activeSceneId }) => {
      const { arrangement, pluginHost, projectBinding } = (window as unknown as Studio).electronAPI;
      const second = await projectBinding.createScene('Second');
      if (!second.success) throw Error('Missing second scene');
      const { project: compose } = await projectBinding.getCurrentProject();
      const keys: string[] = [];
      for (const scene of [activeSceneId, second.sceneId]) {
        const synth = '@signalsandsorcery/synth-generator';
        const track = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{
          name: 'Part ' + scene, role: 'lead', meta: { presetId: 'lead-bright-square' },
        }], scene);
        const notes = [{ startBeat: 0, durationBeats: 4, pitch: keys.length ? 72 : 60, velocity: 110 }];
        const clip = await pluginHost.invoke<{ success: boolean }>(synth, 'writeMidiClip', [track.id, { notes }], scene);
        if (!clip.success) throw Error('Could not write notes');
        keys.push(scene + '|' + track.id);
      }
      const start = await arrangement.enterMode(id);
      if (!start.ok) throw Error(start.error);
      const [first] = start.data.catalog.scenes;
      if (first.meter !== '4/4') throw Error('Unexpected default time signature');
      const listen = (): Promise<string[]> => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(Error('Missing arranged sound')); }, 5000);
        const off = arrangement.on('engine:arrangementLevels', ({ tracks }) => {
          const audible = keys.filter(key => tracks[key]?.peakDb > -60);
          if (audible.length) {
            clearTimeout(timer);
            off();
            resolve(audible);
          }
        });
      });
      await arrangement.setLevelStreaming(true);
      try {
        const play = await arrangement.play();
        if (!play.ok) throw Error(play.error);
        const a = await listen();
        const seek = await arrangement.seek(first.loopBars * 4 * 60 / start.data.bpm);
        if (!seek.ok) throw Error(seek.error);
        const b = await listen();
        const selected = await projectBinding.getCurrentProject();
        return { a, b, keys, before: compose.activeSceneId, after: selected.project.activeSceneId };
      } finally {
        await arrangement.stop();
        await arrangement.setLevelStreaming(false);
      }
    }, project);
    expect(heard.a).toEqual([heard.keys[0]]);
    expect(heard.b).toEqual([heard.keys[1]]);
    expect(heard.after).toBe(heard.before);
    await errors.assertClean();
  });

  test('a rejected arrangement undo preserves both the edit and the undo entry for retry', async ({ webContext }) => {
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const result = await page.evaluate(async id => {
      const { arrangement } = (window as unknown as Studio).electronAPI;
      const started = await arrangement.enterMode(id);
      if (!started.ok || !started.data.doc) throw Error('Missing arrangement');
      const doc = started.data.doc;
      const first = Object.values(doc.instances)[0];
      const edit = await arrangement.applyOps(doc.id, [
        { op: 'set_instance_label', instanceId: first.id, label: 'Saved label' },
      ], 'Relabel');
      if (!edit.ok || !edit.data.ok) throw Error('Edit failed');
      const original = Storage.prototype.setItem;
      let refused;
      try {
        Storage.prototype.setItem = function (key: string, value: string): void {
          if (value.includes(doc.id)) throw new DOMException('No space', 'QuotaExceededError');
          original.call(this, key, value);
        };
        refused = await arrangement.undo(doc.id);
      } finally {
        Storage.prototype.setItem = original;
      }
      const held = await arrangement.getView(id);
      const retry = await arrangement.undo(doc.id);
      return { refused, held, retry, original: doc, edited: edit.data.doc };
    }, project.id);
    expect(result.refused).toMatchObject({ ok: false });
    expect(result.held).toMatchObject({ ok: true, data: { undo: { canUndo: true, canRedo: false } } });
    expect(result.retry).toMatchObject({ ok: true, data: { ok: true, undo: { canRedo: true } } });
    if (!result.held.ok || !result.retry.ok) throw Error('Arrangement recovery failed');
    expect(result.held.data.doc).toEqual(result.edited);
    expect(result.retry.data.doc).toEqual(result.original);
    await errors.assertClean();
  });

  test('changing scenes cancels pending Play and a new project stops the active timeline', async ({ webContext }) => {
    const page = await webContext.newPage();
    const { errors, project } = await freshProject(page);
    const result = await page.evaluate(async ({ id, activeSceneId }) => {
      const { arrangement, binding, pluginHost, projectBinding } = (window as unknown as Studio).electronAPI;
      const synth = '@signalsandsorcery/synth-generator';
      const track = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{
        name: 'Switching lead', role: 'lead', meta: { presetId: 'lead-bright-square' },
      }], activeSceneId);
      const notes = [{ startBeat: 0, durationBeats: 4, pitch: 65, velocity: 110 }];
      const write = await pluginHost.invoke<{ success: boolean }>(synth, 'writeMidiClip', [track.id, { notes }], activeSceneId);
      const other = await projectBinding.createScene('Other');
      if (!write.success || !other.success || !(await arrangement.enterMode(id)).ok) throw Error('Arrangement setup failed');
      // Compete with stem preparation in the same turn. A late render must
      // never reclaim playback after the composition scene has changed.
      const pending = arrangement.play();
      // createScene activates nothing (#683 3f), so the first scene is still active: change to the new one.
      if (!await projectBinding.switchActiveScene(other.sceneId)) throw Error('Scene change failed');
      const cancelled = await pending;
      const stopped = await arrangement.getPosition();
      const replay = await arrangement.play();
      if (!replay.ok) throw Error(replay.error);
      const playing = await arrangement.getPosition();
      const next = await binding.newProject({ name: 'After playback' });
      if (!next.success || next.projectId === id) throw Error('Project change failed');
      // Check the transport before any view read could refresh the project.
      const reset = await arrangement.getPosition();
      return { cancelled, stopped, playing, reset };
    }, project);
    expect(result.cancelled).toMatchObject({ ok: false, errorCode: 'PLAY_CANCELLED' });
    expect(result.stopped).toMatchObject({ ok: true, data: { playing: false, positionSeconds: 0 } });
    expect(result.playing).toMatchObject({ ok: true, data: { playing: true } });
    expect(result.reset).toMatchObject({ ok: true, data: { playing: false, positionSeconds: 0 } });
    await errors.assertClean();
  });
});
