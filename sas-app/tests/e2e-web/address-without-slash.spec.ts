/**
 * The page is served at /lab and at /lab/, and nothing leads from one to the other. A program the page asks for
 * relative to its own address is found only at the second. Here a song is made at the first, with everything that has
 * a program of its own beside the page: effects, a loop, a recording and the tracks made ahead of the sound.
 */
import type { Page } from '@playwright/test';
import { test as base, expect } from '../e2e-electron/fixtures/web-fixture';
import { deck, listen, pulseLoop, sampleTracks } from '../flows/sample-track';
import { project, type Studio } from '../flows/studio-page';
import { importLoop } from './helpers/file-chooser';
import { openNewProject } from './helpers/page-host';
import { launchStudio } from './helpers/studio-harness';

const RECORDER = '@signalsandsorcery/recorder';
const SYNTH = '@signalsandsorcery/synth-generator';

const test = base.extend({
  webLabUrl: async ({ webLabUrl }, use) => { await use(webLabUrl.replace(/\/$/, '')); },
});

/** Keeps every address a program is asked for at. A worklet's own request is not one a test sees in every browser. */
async function noteTheAsked(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const asked: string[] = [];
    Object.assign(window, { askedPrograms: asked });
    const note = (address: string | URL | Request): void => {
      const url = new URL(address instanceof Request ? address.url : address, document.baseURI);
      if (url.origin === location.origin && /\.(js|wasm)$/.test(url.pathname)) asked.push(url.href);
    };
    const addModule = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = function noted(url, options) { note(url); return addModule.call(this, url, options); };
    const get = window.fetch;
    window.fetch = (input, init) => { note(input); return get(input, init); };
    window.Worker = new Proxy(window.Worker, {
      construct(target, args: [string | URL]) { note(args[0]); return Reflect.construct(target, args) as object; },
    });
  });
  return () => page.evaluate(() => [...new Set((window as unknown as { askedPrograms: string[] }).askedPrograms)]);
}

/** One steady tone in place of a microphone. */
async function simulateMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const devices = Object.assign(new EventTarget(), {
      enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'desk', label: 'Desk microphone', groupId: '' }],
      getUserMedia: async () => {
        const ctx = new AudioContext();
        const out = ctx.createMediaStreamDestination();
        const tone = new OscillatorNode(ctx, { frequency: 220 });
        tone.connect(out);
        tone.start();
        return out.stream;
      },
    });
    Object.defineProperty(navigator, 'mediaDevices', { value: devices, configurable: true });
  });
}

test('at /lab, without the slash, every program the page asks for is there @web', async ({ page, webLabUrl, diagnostics }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
  test.setTimeout(120_000);
  expect(webLabUrl).toMatch(/[^/]$/);
  const programs = await noteTheAsked(page);
  await simulateMicrophone(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await openNewProject(page, 'At the address without the slash');
  expect(new URL(page.url()).pathname, 'and it stays there').toBe(new URL(webLabUrl).pathname);

  const call = <T>(plugin: string, method: string, ...args: unknown[]): Promise<T> => page.evaluate(({ plugin, method, args }) =>
    (window as unknown as Studio).electronAPI.pluginHost.invoke(plugin, method, args), { plugin, method, args }) as Promise<T>;

  // A part through an effect.
  const { id, sceneId } = await call<{ id: string; sceneId: string }>(SYNTH, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } });
  await call(SYNTH, 'writeMidiClip', id, { notes: [{ pitch: 40, velocity: 110, startBeat: 0, durationBeats: 16 }] });
  expect(await call(SYNTH, 'loadPanelBusFx', sceneId, 'web-delay')).toMatchObject({ enabled: true });
  await deck(page, 'play');
  await expect.poll(async () => (await listen(page, 'master', 600)).peakDb, { timeout: 20_000 }).toBeGreaterThan(-40);
  await deck(page, 'stop');
  // Made into sound ahead: a thread beside the page does it.
  expect(await page.evaluate(scene => (window as unknown as { electronAPI: { projectBinding: { freezeScene(id: string): Promise<unknown> } } })
    .electronAPI.projectBinding.freezeScene(scene), sceneId)).toMatchObject({ success: true });

  // A part with the usual sound, which is an instrument of its own.
  const { id: usual } = await call<{ id: string }>(SYNTH, 'createTrack', { name: 'Usual' });
  await call(SYNTH, 'writeMidiClip', usual, { notes: [{ pitch: 52, velocity: 100, startBeat: 0, durationBeats: 4 }] });

  // A loop of another tempo, which has to be fitted.
  const tempo = (await project(page)).tempo - 20;
  await importLoop(page, { name: `pulse_${tempo}bpm.wav`, bytes: pulseLoop(tempo, 1, 440) });
  await expect.poll(async () => (await sampleTracks(page)).length, { timeout: 30_000 }).toBe(1);

  // A recording of a second.
  await page.evaluate(() => (window as unknown as { electronAPI: { audioDevice: { setInput(id: string): Promise<unknown> } } }).electronAPI.audioDevice.setInput('desk'));
  await deck(page, 'play');
  await call(RECORDER, 'startTrackRecording');
  await page.waitForTimeout(1000);
  expect(await call(RECORDER, 'stopTrackRecording')).toMatchObject({ finalChunkPath: expect.stringMatching(/./) });
  await deck(page, 'stop');

  // The tab's icon is asked for beside /lab, where the site's own stands; a server of the page alone has none there.
  const missing = diagnostics.httpErrors.filter(({ url }) => !/^\/(favicon\.(ico|svg)|apple-touch-icon\.png)$/.test(new URL(url).pathname));
  expect(missing).toEqual([]);
  diagnostics.httpErrors.length = 0;
  diagnostics.consoleErrors.splice(0, diagnostics.consoleErrors.length, ...diagnostics.consoleErrors.filter((said) => !/^Failed to load resource: .* 404 /.test(said)));

  const asked = await programs();
  const home = `${webLabUrl}/`;
  expect(asked.map(address => address.split('?')[0]).sort(), 'the programs beside the page, all under its own address').toEqual(expect.arrayContaining([
    'bus-shape/worklet.js', 'fx-rack/fx_rack.wasm', 'fx-rack/worklet.js', 'instruments/worklet.js', 'load-watch/worklet.js', 'loop-web/loop_web.wasm', 'loop-web/worker.js',
    'recorder/worklet.js', 'sampler/grimoire_web_sampler.wasm', 'sampler/worklet.js', 'track-render/render.js',
  ].map(name => home + name)));
  // A missing file is answered with the app's page and status 200, so its type is looked at too.
  for (const address of asked) {
    const reply = await page.request.get(address);
    expect(reply.status(), address).toBe(200);
    expect(reply.headers()['content-type'], address).toMatch(address.includes('.wasm') ? /application\/wasm/ : /javascript/);
  }
});
