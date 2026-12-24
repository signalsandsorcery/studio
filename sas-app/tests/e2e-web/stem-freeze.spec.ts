import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseFreezeBatch, expectMissingSceneRefusal } from '../flows/freeze-batch';
import { openPanel } from '../flows/studio-page';
import { assertNoErrorBoundary } from './helpers/studio-harness';
import {
  expectPlayback, freezeScene, freezeSnapshot, inspectStem, openFreezeProject, reopenProject, trackFreezeState,
} from './helpers/stem-freeze';

// This is deliberately a state and playback check. A scene flag alone cannot
// establish that a stem was rendered. The strict tests below check that contract.
test('Freeze and unfreeze retain playable MIDI, track IDs and presets across reloads @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const check = async (frozen: boolean) => {
    const snapshot = await freezeSnapshot(page);
    const { states, ...current } = snapshot;
    expect(current).toEqual(source);
    const state = states[source.sceneId];
    // Web stores a flag today. Once it reports the Electron aggregate, require
    // both tracks to match the requested state.
    if (typeof state === 'boolean') expect(state).toBe(frozen);
    else expect(state).toEqual({ freezable: 2, frozen: frozen ? 2 : 0 });
  };
  await check(false);
  await expectPlayback(page);
  for (const frozen of [true, false]) {
    const result = await freezeScene(page, source.sceneId, !frozen);
    expect(result.success, result.error).toBe(true);
    await check(frozen);
    await reopenProject(page, source.projectId);
    await check(frozen);
    await expectPlayback(page);
  }
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});

test('Invalid freeze targets leave the active scene and MIDI unchanged @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const before = await freezeSnapshot(page);
  expect(before).toMatchObject(source);
  for (const unfreeze of [false, true]) {
    const refused = await freezeScene(page, '', unfreeze);
    expect(refused.success).toBe(false);
    expect(refused.error).toBeTruthy();
    expect(await freezeSnapshot(page)).toEqual(before);
  }
  await errors.assertClean();
});

test.describe('Electron freeze parity @web', () => {
  test('Freezing a missing scene refuses without creating or selecting it', async ({ page }) => {
    const { errors } = await openFreezeProject(page);
    const before = await freezeSnapshot(page);
    await expectMissingSceneRefusal(page);
    expect(await freezeSnapshot(page)).toEqual(before);
    await errors.assertClean();
  });

  test('A single track freeze leaves its sibling live and the scene button completes then undoes the batch', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    const [first, other] = source.tracks;
    expect(await trackFreezeState(page, first, 'freezeTrack')).toMatchObject({ frozen: true, stale: false });
    expect(await trackFreezeState(page, other)).toMatchObject({ frozen: false, stale: false });
    const section = page.getByTestId('accordion-section-scenes');
    const header = section.locator('[aria-expanded]').first();
    if (await header.getAttribute('aria-expanded') === 'false') await header.click();
    const button = section.getByTestId('vertical-scene-nav-freeze-btn-' + source.sceneId);
    await expect(button).toHaveAccessibleName(/^Freeze .*1\/2 frozen/i);
    await button.click();
    await expect(button).toHaveAccessibleName(/^Unfreeze .*2\/2 frozen/i);
    expect(await trackFreezeState(page, other)).toMatchObject({ frozen: true, stale: false });
    await button.click();
    await expect(button).toHaveAccessibleName(/^Freeze .*0\/2 frozen/i);
    for (const track of source.tracks) {
      expect(await trackFreezeState(page, track)).toMatchObject({ frozen: false, stale: false });
    }
    await errors.assertClean();
  });

  // See main/handlers/project-binding.ts and runCoreSceneFreezeBatch. A repeat
  // freeze skips fresh tracks. An unfreeze restores their live instruments.
  test('Scene batch reports each track, skips fresh renders and restores the live tracks', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    const names = source.tracks.map(t => t.name);
    await exerciseFreezeBatch(page, source.sceneId, names);
    for (const track of source.tracks) {
      expect(await trackFreezeState(page, track)).toMatchObject({ frozen: false, stale: false });
    }
    const { states, ...current } = await freezeSnapshot(page);
    expect(states[source.sceneId]).toEqual({ frozen: 0, freezable: 2 });
    expect(current).toEqual(source);
    await expectPlayback(page);
    await errors.assertClean();
  });

  test('Both rendered WAVs contain isolated parts and survive reopening byte for byte', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    expect((await freezeScene(page, source.sceneId)).success).toBe(true);
    const read = () => Promise.all(source.tracks.map(track => inspectStem(page, track)));
    const stems = await read();
    expect(stems[0].digest).not.toEqual(stems[1].digest);
    expect(stems[0].freezeId).not.toEqual(stems[1].freezeId);
    for (const [i, stem] of stems.entries()) {
      const onset = source.tracks[i].notes[0].startBeat * 60 / source.tempo;
      expect(Math.abs(stem.onset - onset)).toBeLessThan(0.05);
      expect(stem.duration).toBeGreaterThanOrEqual(16 * 60 / source.tempo - 0.01);
    }
    await reopenProject(page, source.projectId);
    expect(await read()).toEqual(stems);
    await errors.assertClean();
  });

  test('A note rounding onto the clip boundary plays live and in the frozen stem', async ({ page }) => {
    test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires Grimoire clip transport');
    const { source, errors } = await openFreezeProject(page);
    const [first, other] = source.tracks;
    // The bounds end at beat 1. This note is earlier in floating point but on
    // the same transport tick. Both paths must infer bars instead of losing it.
    const note = { ...first.notes[0], startBeat: 1 - 1e-10, durationBeats: 0.25 };
    const written = await page.evaluate(async ({ first, other, note }) => {
      const host = (window as typeof window & { electronAPI: { pluginHost: {
        invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown>;
      } } }).electronAPI.pluginHost;
      await host.invoke(other.pluginId, 'setTrackMute', [other.id, true], other.sceneId);
      const clip = { startTime: 0, endTime: 0.5, tempo: 120, notes: [note] };
      return host.invoke(first.pluginId, 'writeMidiClip', [first.id, clip], first.sceneId);
    }, { first, other, note });
    expect(written).toMatchObject({ success: true, noteCount: 1 });
    await expectPlayback(page);
    expect(await trackFreezeState(page, first, 'freezeTrack')).toMatchObject({ frozen: true });
    const stem = await inspectStem(page, first);
    expect(Math.abs(stem.onset - 60 / source.tempo)).toBeLessThan(0.05);
    await expectPlayback(page);
    await errors.assertClean();
  });

  test('Mixer edits preserve the dry stem and a MIDI edit releases only that track', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    const [first, other] = source.tracks;
    expect((await freezeScene(page, source.sceneId)).success).toBe(true);
    const original = await inspectStem(page, first);
    const answer = await inspectStem(page, other);
    const edit = async (method: string, data: unknown) => page.evaluate(async ({ first, method, data }) => {
      const host = (window as typeof window & { electronAPI: { pluginHost: {
        invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown>;
      } } }).electronAPI.pluginHost;
      await host.invoke(first.pluginId, method, [first.id, data], first.sceneId);
    }, { first, method, data });
    await edit('setTrackVolume', 0.25);
    expect(await inspectStem(page, first)).toEqual(original);
    await edit('writeMidiClip', { notes: [{ ...first.notes[0], pitch: 67, startBeat: 2 }] });
    expect(await trackFreezeState(page, first)).toMatchObject({ frozen: false });
    // The musician hears why the track is live again. The fader above gave no such message.
    await expect(page.getByText('Track Unfrozen', { exact: true })).toHaveCount(1);
    await expect(page.getByText(/^"Downbeat" was frozen/)).toBeVisible();
    expect((await freezeSnapshot(page)).states[source.sceneId]).toEqual({ frozen: 1, freezable: 2 });
    expect(await inspectStem(page, other)).toEqual(answer);
    expect(await trackFreezeState(page, first, 'freezeTrack')).toMatchObject({ frozen: true });
    const revised = await inspectStem(page, first);
    expect(revised.freezeId).not.toBe(original.freezeId);
    expect(revised.digest).not.toEqual(original.digest);
    expect(Math.abs(revised.onset - 120 / source.tempo)).toBeLessThan(0.05);
    await errors.assertClean();
  });

  test('an in-flight dry render accepts fader edits and rejects changed MIDI', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    const [first, second] = source.tracks;
    for (const [target, changeMidi] of [[first, false], [second, true]] as const) {
      const outcome = await page.evaluate(async ({ target, changeMidi }) => {
        const { pluginHost, trackControl } = (window as unknown as { electronAPI: {
          pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene: string): Promise<T> };
          trackControl: { setVolume(id: string, gain: number): Promise<{ success: boolean }> };
        } }).electronAPI;
        // Hold the signature of the captured input until the edit commits.
        // No sleep or changes to the renderer are required.
        let release!: () => void;
        let captured!: () => void;
        const editing = new Promise<void>(resolve => { release = resolve; });
        const ready = new Promise<void>(resolve => { captured = resolve; });
        const original = SubtleCrypto.prototype.digest;
        SubtleCrypto.prototype.digest = async function (algorithm, bytes) {
          SubtleCrypto.prototype.digest = original;
          captured();
          await editing;
          return original.call(this, algorithm, bytes);
        };
        const invoke = <T>(method: string, args: unknown[]) =>
          pluginHost.invoke<T>(target.pluginId, method, [target.id, ...args], target.sceneId);
        const result = invoke<{ frozen: boolean }>('freezeTrack', [])
          .then(state => state.frozen, error => String(error.message));
        try {
          await Promise.race([ready, result.then(() => { throw Error('Freeze ended before capture'); })]);
          const edit = changeMidi
            ? await invoke<{ success: boolean }>('writeMidiClip', [{ notes: [{ ...target.notes[0], pitch: 70 }] }])
            : await trackControl.setVolume(target.id, 0.45);
          if (!edit.success) throw Error('Could not edit during freeze');
        } finally {
          SubtleCrypto.prototype.digest = original;
          release();
        }
        return result;
      }, { target, changeMidi });
      expect(outcome).toBe(changeMidi ? 'The track was changed while it was frozen. Freeze it again.' : true);
      expect((await trackFreezeState(page, target))?.frozen).toBe(!changeMidi);
    }
    expect((await freezeSnapshot(page)).tracks[1].notes).toEqual([{ ...second.notes[0], pitch: 70 }]);
    await inspectStem(page, first);
    await errors.assertClean();
  });

  test('Reopened frozen tracks play the WAVs instead of creating more synth voices', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    expect((await freezeScene(page, source.sceneId)).success).toBe(true);
    await reopenProject(page, source.projectId);
    await page.evaluate(() => {
      const probe = { voices: 0, starts: [] as number[] };
      Object.assign(window, { freezeProbe: probe });
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args: Parameters<typeof start>): void {
        if (this.buffer && this.loop) probe.starts.push(this.buffer.duration);
        start.apply(this, args);
      };
      const oscillator = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function (): OscillatorNode {
        probe.voices++;
        return oscillator.call(this);
      };
      if (typeof AudioWorkletNode === 'undefined') return;
      window.AudioWorkletNode = new Proxy(AudioWorkletNode, {
        construct(target, args) {
          if (args[1] === 'grimoire-sampler' && args[2]?.processorOptions?.synth?.id === 'lead-bright-square') {
            probe.voices++;
          }
          return Reflect.construct(target, args);
        },
      });
    });
    await expectPlayback(page);
    const probe = await page.evaluate(() => (window as typeof window & {
      freezeProbe: { voices: number; starts: number[] };
    }).freezeProbe);
    expect(probe.voices).toBe(0);
    expect(probe.starts).toHaveLength(2);
    for (const duration of probe.starts) expect(duration).toBeCloseTo(16 * 60 / source.tempo, 3);
    await errors.assertClean();
  });

  test('A refused stem write keeps MIDI playable and allows a clean retry', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    const before = await freezeSnapshot(page);
    await page.evaluate(() => {
      // Deny only this isolated origin's WAV writes, leaving project storage alone.
      const refused = () => new DOMException('Stem quota exhausted', 'QuotaExceededError');
      if (typeof FileSystemFileHandle !== 'undefined') {
        const write = FileSystemFileHandle.prototype.createWritable;
        FileSystemFileHandle.prototype.createWritable = async function (options) {
          if (this.name.endsWith('.wav')) throw refused();
          return write.call(this, options);
        };
      }
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (this.transaction.db.name === 'sas-stems-v1') throw refused();
        return put.apply(this, args);
      };
    });
    const result = await freezeScene(page, source.sceneId);
    expect(result.success).toBe(false);
    expect(result.failed).toHaveLength(2);
    for (const failure of result.failed ?? []) expect(failure).toContain("storage is full, so the track was not frozen");
    expect(result.done).toEqual([]);
    expect(await freezeSnapshot(page)).toEqual(before);
    await expectPlayback(page);
    await reopenProject(page, source.projectId);
    expect((await freezeScene(page, source.sceneId)).done?.sort()).toEqual(source.tracks.map(t => t.name).sort());
    await inspectStem(page, source.tracks[0]);
    await errors.assertClean();
  });

  test('Without OPFS only committed stems survive reload and unfreezing releases the WAV URL', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    await page.evaluate(() => {
      Object.defineProperty(navigator.storage, 'getDirectory', {
        configurable: true,
        value: async () => { throw new DOMException('Unavailable', 'NotSupportedError'); },
      });
      // A put can succeed before its transaction aborts. Fail just one track.
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        const request = put.apply(this, args);
        if (this.transaction.db.name === 'sas-stems-v1') {
          IDBObjectStore.prototype.put = put;
          request.addEventListener('success', () => this.transaction.abort());
        }
        return request;
      };
    });
    const result = await freezeScene(page, source.sceneId);
    expect(result.success).toBe(false);
    expect(result.failed).toHaveLength(1);
    expect(result.done).toHaveLength(1);
    const track = source.tracks.find(t => t.name === result.done?.[0]);
    if (!track) throw Error('Missing committed track');
    const stem = await inspectStem(page, track);
    const original = await trackFreezeState(page, track);
    expect(original?.wavPath).toMatch(/^blob:/);
    await reopenProject(page, source.projectId);
    expect((await freezeSnapshot(page)).states[source.sceneId]).toEqual({ frozen: 1, freezable: 2 });
    expect(await inspectStem(page, track)).toEqual(stem);
    const restored = await trackFreezeState(page, track);
    expect(restored?.wavPath).toMatch(/^blob:/);
    expect(restored?.wavPath).not.toBe(original?.wavPath);
    await page.evaluate(() => {
      const revoked: string[] = [];
      Object.assign(window, { revoked });
      const revoke = URL.revokeObjectURL;
      URL.revokeObjectURL = url => { revoked.push(url); revoke.call(URL, url); };
    });
    expect((await freezeScene(page, source.sceneId, true)).done).toEqual([track.name]);
    expect(await page.evaluate(() => (window as typeof window & { revoked: string[] }).revoked))
      .toContain(restored?.wavPath);
    await errors.assertClean();
  });

  test('Changing the MIDI pitch moves a flute sample but leaves a drum one-shot unchanged', async ({ page }) => {
    test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the bundled sample library');
    const { source, errors } = await openFreezeProject(page);
    const [kick, flute] = await page.evaluate(async sceneId => {
      type Folder = { categoryId: string; subdir: string; manifest: { zones: { sample: string }[] } };
      const host = (window as typeof window & { electronAPI: { pluginHost: {
        invoke<T>(plugin: string, method: string, args: unknown[], scene: string): Promise<T>;
      } } }).electronAPI.pluginHost;
      const root = 'opfs://browser-packs';
      const instrument = '@signalsandsorcery/instrument-generator';
      const drums = '@signalsandsorcery/drum-generator';
      const kit = await host.invoke<string[]>(drums, 'listAudioFiles', [root], sceneId);
      const library = await host.invoke<{ folders: Folder[] }>(instrument, 'scanInstrumentLibrary', [root], sceneId);
      const kickPath = kit.find(name => name.includes('/kick/'));
      const folder = library.folders.find(item => item.categoryId === 'flute');
      if (!kickPath || !folder) throw Error('Missing sample pack');
      const add = async (pluginId: string, role: string) => {
        const { id } = await host.invoke<{ id: string }>(pluginId, 'createTrack', [{ name: role, role }], sceneId);
        return { id, name: role, pluginId, sceneId };
      };
      const drum = await add(drums, 'kick');
      const wind = await add(instrument, 'flute');
      const samplePath = [root, folder.categoryId, folder.subdir, folder.manifest.zones[0].sample].join('/');
      await host.invoke(drums, 'setTrackDrumKit', [drum.id, { samplePath: kickPath }], sceneId);
      await host.invoke(instrument, 'setTrackInstrumentSampler', [wind.id, { zones: [{ samplePath }] }], sceneId);
      return [drum, wind];
    }, source.sceneId);
    const assigned = await freezeSnapshot(page);
    for (const track of [kick, flute]) {
      expect(assigned.tracks.find(t => t.id === track.id)?.preset).toMatch(/^grimoire:/);
      const render = async (pitch: number) => {
        await page.evaluate(async ({ track, pitch }) => {
          const host = (window as typeof window & { electronAPI: { pluginHost: {
            invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown>;
          } } }).electronAPI.pluginHost;
          const notes = [{ pitch, velocity: 104, startBeat: 0, durationBeats: 1 }];
          await host.invoke(track.pluginId, 'writeMidiClip', [track.id, { notes }], track.sceneId);
        }, { track, pitch });
        expect(await trackFreezeState(page, track, 'freezeTrack')).toMatchObject({ frozen: true });
        return inspectStem(page, track);
      };
      const low = await render(60);
      const high = await render(67);
      expect(high.freezeId).not.toEqual(low.freezeId);
      if (track === kick) expect(high.digest).toEqual(low.digest);
      else expect(high.digest).not.toEqual(low.digest);
    }
    await errors.assertClean();
  });
});

test('While a scene freezes, Play is off and counts the tracks; then it plays again @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __freezeTexts: string[] }).__freezeTexts = seen;
    new MutationObserver(() => {
      const text = document.querySelector('[data-testid="deck-play-freeze-state"]')?.textContent;
      const off = document.querySelector<HTMLButtonElement>('[data-testid="deck-play-button"]')?.disabled;
      if (text && seen.at(-1) !== `${text} ${off}`) seen.push(`${text} ${off}`);
    }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  });
  type Api = { electronAPI: {
    projectBinding: { freezeScene(id: string, unfreeze?: boolean): Promise<{ success: boolean }>; getFreezeOperation(): Promise<{ busy: boolean }> };
    deck: { play(deck: string): Promise<{ success: boolean; code?: string; error?: string }>; stop(deck: string): Promise<unknown> };
  } };
  const { refused, frozen, idle, played } = await page.evaluate(async id => {
    const { projectBinding, deck } = (window as unknown as Api).electronAPI;
    const freezing = projectBinding.freezeScene(id);
    const refused = await deck.play('loop-a');
    const frozen = await freezing;
    const idle = await projectBinding.getFreezeOperation();
    const played = await deck.play('loop-a');
    await deck.stop('loop-a');
    return { refused, frozen, idle, played };
  }, source.sceneId);
  expect(refused).toMatchObject({ success: false, code: 'FREEZE_IN_PROGRESS' });
  expect(refused.error).toMatch(/^Freezing 1\/2/);
  expect(frozen.success).toBe(true);
  expect(idle.busy).toBe(false);
  expect(played.success).toBe(true);
  const texts = await page.evaluate(() => (window as unknown as { __freezeTexts: string[] }).__freezeTexts);
  expect(texts).toEqual(['Freezing 1/2… true', 'Freezing 2/2… true']);
  await expect(page.getByTestId('deck-play-freeze-state')).toHaveCount(0);
  await expect(page.getByTestId('deck-play-button')).toBeEnabled();
  await errors.assertClean();
});

test('Freeze all counts the scenes too, and Play stays off between them @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  await page.evaluate(async () => {
    type Api = { electronAPI: {
      projectBinding: { createScene(name: string): Promise<{ success: boolean; sceneId: string }> };
      pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<{ id: string }> };
    } };
    const { projectBinding, pluginHost } = (window as unknown as Api).electronAPI;
    const { sceneId } = await projectBinding.createScene('Bridge');
    const plugin = '@signalsandsorcery/synth-generator';
    const { id } = await pluginHost.invoke(plugin, 'createTrack', [{ name: 'Third', role: 'lead' }], sceneId);
    await pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }] }], sceneId);
  });
  await reopenProject(page, source.projectId);
  await page.evaluate(() => {
    const seen: unknown[] = [];
    (window as unknown as { __freezeStates: unknown[] }).__freezeStates = seen;
    (window as unknown as { electronAPI: { projectBinding: { onFreezeOperation(cb: (s: unknown) => void): () => void } } })
      .electronAPI.projectBinding.onFreezeOperation(state => seen.push(state));
  });
  const button = page.getByTestId('freeze-all-btn');
  await expect(button).toHaveAttribute('title', /0\/3/);
  await expect(button).toBeEnabled();
  await button.click();
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __freezeStates: { busy: boolean }[] }).__freezeStates.at(-1)?.busy), { timeout: 30000 }).toBe(false);
  const states = await page.evaluate(() => (window as unknown as { __freezeStates: {
    busy: boolean; progress: { current: number; total: number } | null; outer: { current: number; total: number } | null;
  }[] }).__freezeStates);
  // One stretch of work: busy from the first push until the last.
  expect(states.map(state => state.busy)).toEqual([...states.slice(1).map(() => true), false]);
  const steps = states.filter(state => state.outer && state.progress && state.progress.current > 0)
    .map(state => `scene ${state.outer!.current}/${state.outer!.total} track ${state.progress!.current}/${state.progress!.total}`);
  expect(steps).toEqual(['scene 1/2 track 1/2', 'scene 1/2 track 2/2', 'scene 2/2 track 1/1']);
  await expect(page.getByTestId('deck-play-button')).toBeEnabled();
  await errors.assertClean();
});

test('A freeze says why playback stopped, and a render that fails is reported as over @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const [first] = source.tracks;
  type Event = { type: string; kind: string; success?: boolean; error?: string };
  await page.evaluate(() => {
    const seen: Event[] = [];
    type Event = { type: string; kind: string };
    (window as unknown as { __renders: Event[] }).__renders = seen;
    (window as unknown as { electronAPI: { transition: { onRenderLockEvent(cb: (event: Event) => void): () => void } } })
      .electronAPI.transition.onRenderLockEvent(event => seen.push(event));
  });
  const renders = () => page.evaluate(() => (window as unknown as { __renders: Event[] }).__renders.splice(0)) as unknown as Promise<Event[]>;
  expect(await trackFreezeState(page, first, 'freezeTrack')).toMatchObject({ frozen: true });
  await expect(page.getByText('Freezing track', { exact: true }).first()).toBeVisible();
  expect(await renders()).toEqual([
    { type: 'transition:render-started', kind: 'track-freeze' },
    { type: 'transition:render-finished', kind: 'track-freeze', success: true },
  ]);
  // Unfreeze renders nothing.
  expect(await trackFreezeState(page, first, 'unfreezeTrack')).toMatchObject({ frozen: false });
  expect(await renders()).toEqual([]);

  // The real engine does not render through the browser's offline audio, so only the default build can be broken this way.
  if (process.env.WEB_STUDIO_SAMPLER === '1') return errors.assertClean();
  await page.evaluate(() => {
    const real = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = function () {
      OfflineAudioContext.prototype.startRendering = real;
      return Promise.reject(new Error('render broke'));
    };
  });
  // Caught in the page: Firefox reports a rejection handed back through evaluate as a page error.
  expect(await page.evaluate(({ pluginId, sceneId, id }) => (window as unknown as { electronAPI: { pluginHost: {
    invoke(pluginId: string, method: string, args: unknown[], sceneId: string): Promise<unknown>;
  } } }).electronAPI.pluginHost.invoke(pluginId, 'freezeTrack', [id], sceneId)
    .then(() => 'froze', (error: Error) => error.message), first)).toContain('render broke');
  expect((await renders()).at(-1)).toMatchObject({ type: 'transition:render-finished', success: false, error: 'render broke' });
  await expect(page.getByTestId('deck-play-button')).toBeEnabled();
  await errors.assertClean();
});

test('The badge on a row freezes the track to its WAV, and a second click plays the synth again @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const [first, other] = source.tracks;
  // The panels stay locked until the scene is described.
  expect(await page.evaluate(id => (window as unknown as { electronAPI: { projectBinding: {
    saveSceneContractPrompt(sceneId: string, prompt: string): Promise<{ success: boolean }>;
  } } }).electronAPI.projectBinding.saveSceneContractPrompt(id, 'warm lofi'), source.sceneId)).toMatchObject({ success: true });
  await reopenProject(page, source.projectId);
  await openPanel(page, 'synths');
  /** Plays, and counts what sounded: looped WAVs and synth voices. */
  const played = async () => {
    await page.evaluate(() => {
      const lab = window as typeof window & { rowProbe?: { stems: number; voices: number } };
      if (lab.rowProbe) { Object.assign(lab.rowProbe, { stems: 0, voices: 0 }); return; }
      const probe = lab.rowProbe = { stems: 0, voices: 0 };
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args: Parameters<typeof start>): void {
        if (this.buffer && this.loop) probe.stems++;
        start.apply(this, args);
      };
      const oscillator = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function (): OscillatorNode {
        probe.voices++;
        return oscillator.call(this);
      };
      if (typeof AudioWorkletNode === 'undefined') return;
      window.AudioWorkletNode = new Proxy(AudioWorkletNode, {
        construct(target, args) {
          if (args[1] === 'grimoire-sampler' && args[2]?.processorOptions?.synth) probe.voices++;
          return Reflect.construct(target, args);
        },
      });
    });
    await expectPlayback(page);
    const { stems, voices } = await page.evaluate(() =>
      (window as typeof window & { rowProbe: { stems: number; voices: number } }).rowProbe);
    return { stems, synth: voices > 0 };
  };
  // The other track stays silent, so each sound is the first one's.
  await page.evaluate(track => (window as unknown as { electronAPI: { pluginHost: {
    invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown>;
  } } }).electronAPI.pluginHost.invoke(track.pluginId, 'deleteTrack', [track.id], track.sceneId), other);
  const badge = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${first.id}"]`).getByTestId('sdk-track-freeze-badge');
  expect(await played()).toEqual({ stems: 0, synth: true });
  await badge.click();
  await expect.poll(() => trackFreezeState(page, first).then(state => state?.frozen)).toBe(true);
  expect(await played()).toEqual({ stems: 1, synth: false });
  await badge.click();
  await expect.poll(() => trackFreezeState(page, first).then(state => state?.frozen)).toBe(false);
  expect(await played()).toEqual({ stems: 0, synth: true });
  await reopenProject(page, source.projectId);
  expect(await trackFreezeState(page, first)).toMatchObject({ frozen: false });
  await errors.assertClean();
});

test('Freezing or unfreezing stops the music and says so, and says nothing when nothing played @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const [first] = source.tracks;
  const said = page.getByText(/^Stopped playback to/);
  const play = async () => {
    await page.getByTestId('deck-play-button').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __SAS_BROWSER_AUDIO__: { getState(): { playing: boolean } } }).__SAS_BROWSER_AUDIO__.getState().playing)).toBe(true);
  };
  await trackFreezeState(page, first, 'freezeTrack');
  await expect(said).toHaveCount(0);
  await play();
  await trackFreezeState(page, first, 'unfreezeTrack');
  await expect(said).toHaveText([/unfreeze "Downbeat"/]);
  await errors.assertClean();
});

test('A new tempo makes every render old, and says so once @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  expect((await freezeScene(page, source.sceneId)).success).toBe(true);
  await page.evaluate((bpm) => (window as unknown as { electronAPI: { deck: { setGlobalBPM(bpm: number): Promise<unknown> } } }).electronAPI.deck.setGlobalBPM(bpm), source.tempo + 7);
  expect((await freezeSnapshot(page)).states[source.sceneId]).toEqual({ frozen: 0, freezable: 2 });
  await expect(page.getByText(/^"Downbeat, Answer" was frozen/)).toBeVisible();
  await expect(page.getByText('Track Unfrozen', { exact: true })).toHaveCount(1);
  await errors.assertClean();
});
