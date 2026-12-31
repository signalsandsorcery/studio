import { signIn } from './helpers/live-studio-login';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { SYNTH } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, type Speakers } from './helpers/speakers';
import { launchStudio } from './helpers/studio-harness';

test('scene switching keeps the selected scene and its synth audio isolated @web', async ({ webContext, webLabUrl }) => {
  const page = await webContext.newPage();
  const live = process.env.WEB_STUDIO_LIVE_ENGINE === '1';
  if (live) {
    test.setTimeout(240000);
    await signIn(page, webLabUrl);
  }
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const section = page.getByTestId('accordion-section-scenes');
  const header = section.locator('[aria-expanded]').first();
  await expect(header).toBeVisible();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  const rows = section.getByTestId('vertical-scene-nav-scene');
  await expect(rows).toHaveCount(1);
  await section.getByTestId('vertical-scene-nav-add-btn').click();
  await expect(rows).toHaveCount(2);
  const ids = await rows.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-scene-id')!));
  expect(ids.every(Boolean)).toBe(true);
  expect(new Set(ids).size).toBe(2);
  const tracks = await page.evaluate(async sceneIds => {
    const api = window.electronAPI as unknown as {
      pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene: string): Promise<T> };
    };
    const taps = new Map<string, AnalyserNode>();
    const feeds = new Map<string, AudioNode>();
    Object.assign(window, {
      sceneTaps: taps,
      __SAS_TEST_TRACK_METER__(id: string, bus: AudioNode) {
        let tap = taps.get(id);
        if (!tap) {
          tap = bus.context.createAnalyser();
          tap.fftSize = 512;
          taps.set(id, tap);
        }
        // A scene that is opened again gets a new input in the mixer: the tap must feed that one.
        if (feeds.get(id) !== bus) {
          tap.disconnect();
          tap.connect(bus);
          feeds.set(id, bus);
        }
        return tap;
      },
    });
    const plugin = '@signalsandsorcery/synth-generator';
    const trackIds: string[] = [];
    for (const [index, scene] of sceneIds.entries()) {
      const { id } = await api.pluginHost.invoke<{ id: string }>(plugin, 'createTrack', [{
        name: 'Lead ' + index, role: 'lead', meta: { presetId: 'lead-analog-saw' },
      }], scene);
      trackIds.push(id);
      const notes = Array.from({ length: 32 }, (_, i) => ({
        pitch: 57 + 12 * index, startBeat: i / 2, durationBeats: 0.48, velocity: 100,
      }));
      await api.pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes }], scene);
    }
    return trackIds;
  }, ids);
  expect(tracks.every(Boolean)).toBe(true);
  expect(new Set(tracks).size).toBe(2);

  const checkScene = async (index: number) => {
    await expect(rows.nth(index)).toHaveAttribute('data-active', 'true');
    await expect(rows.nth(1 - index)).toHaveAttribute('data-active', 'false');
    await expect.poll(() => page.evaluate(async () => {
      const api = window.electronAPI as unknown as {
        projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
        deck: { getSceneQueue(): Promise<{ playingSceneId: string }> };
      };
      return [
        (await api.projectBinding.getCurrentProject()).project.activeSceneId,
        (await api.deck.getSceneQueue()).playingSceneId,
      ];
    })).toEqual([ids[index], ids[index]]);
  };
  const select = async (index: number) => {
    // Click the row padding, away from its inline rename field and action buttons.
    await rows.nth(index).click({ position: { x: 6, y: 15 } });
    await checkScene(index);
  };
  await checkScene(1);
  await select(0);
  await select(1);
  await select(0);

  const transport = page.getByTestId('deck-play-button');
  await transport.click();
  await expect(transport).toHaveAttribute('title', 'Stop');
  const checkAudio = async (index: number) => {
    await expect(transport).toHaveAttribute('title', 'Stop');
    // Observe a full half-beat plus margin, after the analyser has flushed its pre-switch samples.
    const audible = await page.evaluate(async trackIds => {
      const { sceneTaps } = window as unknown as { sceneTaps: Map<string, AnalyserNode> };
      const buf = new Float32Array(512);
      const peaks = [0, 0];
      const last = ['', ''];
      for (let sample = 0; sample < 24; sample++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        for (const [i, id] of trackIds.entries()) {
          const tap = sceneTaps.get(id);
          if (!tap) continue;
          tap.getFloatTimeDomainData(buf);
          // A tap that nothing plays through any more keeps its last samples: only a signal that moves is a sound.
          const now = buf.join();
          const moved = last[i] !== '' && last[i] !== now;
          last[i] = now;
          if (moved) for (const value of buf) peaks[i] = Math.max(peaks[i], Math.abs(value));
        }
      }
      return peaks.map(peak => peak > 0.0001);
    }, tracks);
    expect.soft(audible, `Only the synth on scene ${index + 1} should play`).toEqual([index === 0, index === 1]);
    await checkScene(index);
  };
  await checkAudio(0);
  await select(1);
  await checkAudio(1);
  await select(0);
  await checkAudio(0);
  await transport.click();
  await expect(transport).toHaveAttribute('title', 'Play');
  await select(1);
  await transport.click();
  await checkAudio(1);
  await transport.click();
  await expect(transport).toHaveAttribute('title', 'Play');
  await errors.assertClean();
});

test('a scene that starts at the end of the loop is heard at its panel\'s level from its first note @web', async ({ page }) => {
  await listenAtSpeakers(page);
  const { plugin } = await openNewProject(page, 'Waiting scene');
  const song = (scene: string, pitch: number) => page.evaluate(async ([at, note, panel]) => {
    const { pluginHost } = (window as unknown as { electronAPI: { pluginHost: { invoke(...args: unknown[]): Promise<{ id: string }> } } }).electronAPI;
    const { id } = await pluginHost.invoke(panel, 'createTrack', [{ name: 'Lead', role: 'lead', meta: { presetId: 'lead-analog-saw' } }], at);
    await pluginHost.invoke(panel, 'writeMidiClip', [id, { notes: Array.from({ length: 8 }, (_, i) => ({ pitch: note, startBeat: i / 2, durationBeats: 0.45, velocity: 100 })) }], at);
  }, [scene, pitch, SYNTH] as const);
  type Api = {
    projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }>; createScene(name: string): Promise<{ sceneId: string }>; switchActiveScene(id: string): Promise<boolean> };
    deck: { play(): Promise<{ success: boolean }>; getSceneQueue(): Promise<{ playingSceneId: string; queuedSceneId: string | null }> };
    scene: { setBars(id: string, bars: number): Promise<unknown> };
  };
  const [first, second] = await page.evaluate(async () => {
    const { projectBinding } = (window as unknown as { electronAPI: Api }).electronAPI;
    return [(await projectBinding.getCurrentProject()).project.activeSceneId, (await projectBinding.createScene('Quiet')).sceneId];
  });
  await song(first, 57);
  await song(second, 57);
  expect(await plugin('setPanelBusVolume', [second, -20])).toMatchObject({ success: true });
  const heard = await page.evaluate(async ([from, to]) => {
    const { electronAPI: api, heard: now } = window as unknown as { electronAPI: Api } & Speakers;
    for (const id of [from, to]) await api.scene.setBars(id, 1);
    await api.projectBinding.switchActiveScene(from);
    await api.deck.play();
    const loudestOf = async (ms: number) => {
      let peak = -120;
      for (const end = performance.now() + ms; performance.now() < end;) {
        peak = Math.max(peak, now()[0]);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return peak;
    };
    const before = await loudestOf(1500);
    await api.projectBinding.switchActiveScene(to);
    const waited = (await api.deck.getSceneQueue()).queuedSceneId === to;
    while ((await api.deck.getSceneQueue()).playingSceneId !== to) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 300)); // the last sound of the first scene leaves the meter
    return { waited, before, after: await loudestOf(1500) };
  }, [first, second]);
  expect(heard.waited, 'the scene waits for the end of the loop').toBe(true);
  expect(heard.before - heard.after).toBeGreaterThan(18);
  expect(heard.before - heard.after).toBeLessThan(22);
});
