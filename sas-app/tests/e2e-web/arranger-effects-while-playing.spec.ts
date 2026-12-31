/** An effect turned while the Arranger plays is heard in the song that plays, like a fader: no second song is made for it. */
import type { Page } from '@playwright/test';
import { encodePresetState } from '../../src/renderer/services/browserTrackSound';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { transition } from './helpers/pretended-services';
import { readSong } from '../e2e-electron/player-file';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, pitchLevel, quietest, type Speakers } from './helpers/speakers';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const SYNTH = '@signalsandsorcery/synth-generator';
/** The equalizer's Low knob takes the deep note away and leaves the high one. */
const [DEEP, HIGH, LATER] = [33, 76, 81];
type Lab = Speakers & {
  /** How many sounds were started since the page was opened: a song that is made again starts all of its own. */
  started: number;
  electronAPI: {
    deck: { setGlobalBPM(bpm: number): Promise<unknown> };
    pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string): Promise<unknown> };
    projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }>; createScene(name: string): Promise<{ sceneId: string }> };
    undo: { undo(): Promise<{ success: boolean }> };
    arrangement: {
      play(from: number): Promise<{ ok: boolean; error?: string }>;
      stop(rewind: boolean): Promise<unknown>;
      getPosition(): Promise<{ data: { playing: boolean; positionSeconds: number } }>;
    };
  };
};
interface Song { first: string; second: string; one: string; two: string }
/** At this place of the song, in seconds, the call is made; `undo` is Studio's own. */
type Turn = [at: number, method: string, ...args: unknown[]];
interface Heard { samples: number[]; rate: number; from: number; startedLater: number }

/** Two scenes of sixteen beats (four seconds, unless told), each a deep note and a high one on every beat, with an equalizer on each track. */
async function song(page: Page, bpm = 240): Promise<Song> {
  await listenAtSpeakers(page);
  await page.addInitScript(() => {
    Object.assign(window, { started: 0 });
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) { (window as unknown as Lab).started += 1; return start.apply(this, args); };
  });
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Turned');
  const made = await page.evaluate(async ([synth, keys, pitches, tempo]) => {
    const { deck, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(tempo);
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { sceneId: second } = await projectBinding.createScene('Second');
    const ids: string[] = [];
    for (const [scene, high] of [[first, pitches[1]], [second, pitches[2]]] as const) {
      const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Both' }], scene) as { id: string };
      await pluginHost.invoke(synth, 'setPluginState', [id, 0, keys], scene);
      const notes = [pitches[0], high].flatMap((pitch) => Array.from({ length: 16 }, (_, startBeat) => ({ pitch, velocity: 100, startBeat, durationBeats: 1 })));
      await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes }], scene);
      await pluginHost.invoke(synth, 'loadTrackExternalFx', [id, 'web-eq-3band'], scene);
      ids.push(id);
    }
    return { first, second, one: ids[0]!, two: ids[1]! };
  }, [SYNTH, encodePresetState('keys-warm-ep'), [DEEP, HIGH, LATER], bpm] as const);
  await startArrangement(page);
  return made;
}

/** Plays the song from its beginning to `until` and makes each call at its place. */
const heard = (page: Page, scene: string, turns: Turn[], until: number): Promise<Heard> => page.evaluate(async ([synth, where, calls, end]) => {
  const lab = window as unknown as Lab;
  const { arrangement, pluginHost, undo } = lab.electronAPI;
  const place = async (seconds: number): Promise<number> => {
    for (;;) {
      const { data } = await arrangement.getPosition();
      if (!data.playing) throw Error('It does not play');
      if (data.positionSeconds >= seconds) return data.positionSeconds;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const answer = await arrangement.play(0);
  if (!answer.ok) throw Error(answer.error);
  const from = await place(0.3);
  const recorder = lab.record();
  await place(1);
  const { started } = lab;
  for (const [at, method, ...args] of calls) {
    await place(at);
    if (method === 'undo') await undo.undo();
    else await pluginHost.invoke(synth, method, args, where);
  }
  await place(end);
  recorder.close();
  const startedLater = lab.started - started;
  await arrangement.stop(true);
  await new Promise((resolve) => setTimeout(resolve, 600));
  return { samples: recorder.read(), rate: new AudioContext().sampleRate, from, startedLater };
}, [SYNTH, scene, turns, until] as const);

/** How loud a pitch is at a place of the song, over `length` seconds. */
const at = ({ samples, rate, from }: Heard, pitch: number, seconds: number, length = 0.5): number =>
  pitchLevel(rate, samples, pitch, Math.round((seconds - from) * rate), Math.round(length * rate));
/** Where a pitch that was silent begins, in seconds of the song. */
function begins(one: Heard, pitch: number, after: number): number {
  const top = at(one, pitch, after + 1);
  for (let seconds = after - 0.3; seconds < after + 1; seconds += 0.01) if (at(one, pitch, seconds, 0.05) > top - 12) return seconds;
  throw Error('It does not begin');
}
/** How much later than in `plain` the sound is at each of these places, in ms; the first one is where both are laid over each other. */
function lateness(one: Heard, plain: Heard, places: number[]): number[] {
  const { rate } = one;
  const length = Math.round(0.2 * rate);
  const best = (seconds: number, middle: number, reach: number): number => {
    const [a, b] = [one, plain].map(({ from }) => Math.round((seconds - from) * rate)) as [number, number];
    let most = { like: -Infinity, shift: 0 };
    for (let shift = middle - reach; shift <= middle + reach; shift += 1) {
      let [both, own] = [0, 1e-12];
      for (let i = 0; i < length; i += 4) { const x = one.samples[a + shift + i] ?? 0; both += x * (plain.samples[b + i] ?? 0); own += x * x; }
      if (both / Math.sqrt(own) > most.like) most = { like: both / Math.sqrt(own), shift };
    }
    return most.shift;
  };
  const base = best(places[0]!, 0, Math.round(0.1 * rate));
  return places.map((seconds) => ((best(seconds, base, Math.round(0.012 * rate)) - base) / rate) * 1000);
}
const low = (track: string, db: number): [string, ...unknown[]] => ['setTrackExternalFxParam', track, 0, 0, db];

test('arranger-effects: a knob turned while a change is made, and just before a scene, is in that scene from its first note @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { second, two } = await song(page);
  const loud = await heard(page, second, [], 6);
  // The scene after this one is in the graph already. Its notes are changed, and the knob is turned while that is made.
  const notes = [DEEP, LATER].flatMap((pitch) => Array.from({ length: 16 }, (_, startBeat) => ({ pitch, velocity: 101, startBeat, durationBeats: 1 })));
  const during = await heard(page, second, [[2.5, 'writeMidiClip', two, { notes }], [2.67, ...low(two, -24)]], 6);
  const plain = await heard(page, second, [], 6);
  await page.evaluate(([synth, id, scene]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(synth, 'setTrackExternalFxParam', [id, 0, 0, 0], scene), [SYNTH, two, second] as const);
  const before = await heard(page, second, [[3.75, ...low(two, -24)]], 6);
  const first = (one: Heard): number => at(one, DEEP, begins(one, LATER, 4), 0.2);
  console.log('MEASURED the deep note of the scene\'s first beat, dB:', JSON.stringify([loud, during, plain, before].map((one) => Math.round(first(one) * 10) / 10)));
  expect(first(plain), 'the knob is heard').toBeLessThan(first(loud) - 6);
  expect(Math.abs(first(during) - first(plain)), 'turned while the song was made').toBeLessThan(1.5);
  expect(Math.abs(first(before) - first(plain)), 'turned just before the scene').toBeLessThan(1.5);
});

test('arranger-effects: forty turns in a second make no gap and no second song, and the last one stays; Undo is heard too @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { first, one } = await song(page);
  const sweep = Array.from({ length: 40 }, (_, i): Turn => [1.2 + i * 0.025, ...low(one, -Math.abs(((i + 1) % 27) - 13) - 5)]);
  const last = sweep.at(-1)![5] as number;
  const turned = await heard(page, first, sweep, 3.9);
  const plain = await heard(page, first, [], 3.9);
  console.log('MEASURED', JSON.stringify({ last, sounds: turned.startedLater, end: [at(turned, DEEP, 3.2), at(plain, DEEP, 3.2)], quietest: quietest(turned.samples, Math.round(0.8 * turned.rate), Math.round(3.4 * turned.rate)) }));
  expect(turned.startedLater, 'no second song').toBe(0);
  expect(quietest(turned.samples, Math.round(0.8 * turned.rate), Math.round(3.4 * turned.rate)), 'no gap').toBeGreaterThan(-30);
  expect(Math.abs(at(turned, DEEP, 3.2) - at(plain, DEEP, 3.2)), 'as the next Play').toBeLessThan(1);

  const undone = await heard(page, first, [[1.5, ...low(one, -24)], [2.6, 'undo']], 3.9);
  const levels = [0.5, 1.75, 2.85].map((seconds) => at(undone, DEEP, seconds));
  expect(levels[1], `down: ${levels.join(' ')}`).toBeLessThan(levels[0]! - 5);
  expect(Math.abs(levels[2]! - levels[0]!), `and back: ${levels.join(' ')}`).toBeLessThan(1);
});

test('arranger-effects: a compressor put in while another knob is turned: both are heard, with the knob where it was left @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { first, one } = await song(page);
  const without = await heard(page, first, [], 3.95);
  // The compressor holds its scene back: with it the song is made again, while the knob goes on.
  const turns: Turn[] = [[1.2, 'loadTrackExternalFx', one, 'web-compressor'], [1.21, 'setTrackExternalFxParam', one, 1, 0, -50],
    ...Array.from({ length: 20 }, (_, i): Turn => [1.25 + i * 0.05, ...low(one, i - 24)]), [2.3, ...low(one, -12)]];
  const turned = await heard(page, first, turns, 3.95);
  const plain = await heard(page, first, [], 3.95);
  const ends = [DEEP, HIGH].map((pitch) => [at(turned, pitch, 3.3), at(plain, pitch, 3.3)] as const);
  const late = lateness(turned, without, [0.75, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3, 3.5]);
  console.log('MEASURED', JSON.stringify(ends), 'late, ms:', late.map((ms) => ms.toFixed(1)).join(' '));
  expect(Math.max(...late.map(Math.abs)), `each beat in its place, ms: ${late.join(' ')}`).toBeLessThan(2);
  for (const [was, is] of ends) expect(Math.abs(was - is), `as the next Play: ${JSON.stringify(ends)}`).toBeLessThan(1);
  expect(quietest(turned.samples, Math.round(0.8 * turned.rate), Math.round(3.4 * turned.rate)), 'no gap').toBeGreaterThan(-30);
});

test('arranger-effects: a published song has the value that was heard @web', async ({ page }) => {
  test.setTimeout(150_000);
  const { first, one } = await song(page, 200); // the fastest that a transition can be made for
  const sent: Buffer[] = [];
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await page.route(/\/v1\//, async (route) => {
    const request = route.request();
    if (request.url().endsWith('/v1/lyria/transitions')) return route.fulfill({ json: transition(request.postDataBuffer()!).answer });
    if (!new URL(request.url()).pathname.startsWith('/v1/songs')) return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (request.method() !== 'POST') return route.fulfill({ json: { id: 'abcdefghij012345' } });
    sent.push(request.postDataBuffer() ?? Buffer.alloc(0));
    return route.fulfill({ status: 201, json: { id: 'abcdefghij012345', state: 'checking' } });
  });
  await page.reload();
  await apiReady(page);
  await startArrangement(page);
  const turned = await heard(page, first, [[1.2, ...low(one, -18)]], 3.95);
  // A song goes out with a transition between two of its scenes. The one made is chosen.
  await page.getByTestId('transition-pair').filter({ hasText: /→ Second/ }).getByTestId('transition-make').click();
  await expect(page.getByTestId('transition-made').getByRole('radio')).toBeChecked({ timeout: 60_000 });
  await page.getByTestId('arrangement-publish').first().click();
  await page.getByTestId('publish-start').click();
  await expect(page.getByTestId('publish-done')).toBeVisible({ timeout: 120_000 });
  const { manifest, files } = readSong(sent[0]!);
  const scenes = Object.values(manifest.song.scenes).filter(({ asset }) => !manifest.assets[asset]!.provenance);
  const levels = await Promise.all(scenes.map(async ({ asset }) => {
    const bytes = [...files.get(manifest.assets[asset]!.path)!];
    const { samples, rate } = await page.evaluate(async (data) => {
      const sound = await new AudioContext().decodeAudioData(new Uint8Array(data).buffer);
      return { samples: [...sound.getChannelData(0)], rate: sound.sampleRate };
    }, bytes);
    return [DEEP, HIGH].map((pitch) => pitchLevel(rate, samples, pitch, Math.round(2.25 * rate), Math.round(rate / 2)));
  }));
  const [deep, high] = levels.reduce((most, now) => (now[1]! > most[1]! ? now : most));
  const difference = [at(turned, DEEP, 0.4) - at(turned, HIGH, 0.4), at(turned, DEEP, 2.25) - at(turned, HIGH, 2.25), deep! - high!];
  console.log('MEASURED the deep note beside the high one, dB: before, after, published', difference.map((db) => Math.round(db * 10) / 10).join(' '));
  expect(difference[1]!, 'the turn is heard').toBeLessThan(difference[0]! - 4);
  expect(Math.abs(difference[2]! - difference[1]!), 'and published').toBeLessThan(1.5);
});

test('arranger-effects: a key pressed on the knob is heard within a fifth of a second @web', async ({ page }) => {
  test.setTimeout(90_000);
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Key');
  // One tone that holds through two scenes, as loud at every moment. The effect is the second scene's, on its panel.
  const second = await page.evaluate(async ([synth, pitch]) => {
    const { deck, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(120);
    const first = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const { sceneId } = await projectBinding.createScene('Second');
    for (const scene of [first, sceneId]) {
      const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name: 'Low' }], scene) as { id: string };
      await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes: [{ pitch, velocity: 110, startBeat: 0, durationBeats: 16 }] }], scene);
    }
    await pluginHost.invoke(synth, 'loadPanelBusFx', [sceneId, 'web-eq-3band'], sceneId);
    return sceneId;
  }, [SYNTH, DEEP] as const);
  await startArrangement(page);
  await page.evaluate(([synth, scene]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(synth, 'showPanelBusFxEditor', [scene, 0], scene), [SYNTH, second] as const);
  const knob = page.getByTestId('web-fx-editor').getByRole('slider', { name: 'Low' });
  await expect(knob).toHaveValue('0');
  const late: number[] = [];
  for (const [key, shown] of [['Home', '-24'], ['End', '24']] as const) {
    await page.evaluate(async () => {
      const lab = window as unknown as Lab & { recorder: ReturnType<Lab['record']>; pressed: number };
      if (!(await lab.electronAPI.arrangement.play(9)).ok) throw Error('It does not play');
      await new Promise((resolve) => setTimeout(resolve, 700));
      lab.recorder = lab.record();
      document.addEventListener('keydown', () => { lab.pressed = lab.recorder.read().length; }, { capture: true, once: true });
    });
    await page.waitForTimeout(1000);
    await knob.press(key);
    await expect(knob).toHaveValue(shown);
    await page.waitForTimeout(3000);
    const { samples, pressed, rate } = await page.evaluate(async () => {
      const lab = window as unknown as Lab & { recorder: ReturnType<Lab['record']>; pressed: number };
      lab.recorder.close();
      await lab.electronAPI.arrangement.stop(true);
      return { samples: lab.recorder.read(), pressed: lab.pressed, rate: new AudioContext().sampleRate };
    });
    const step = Math.round(rate / 100);
    // Two rounds of the tone at least, from this place on.
    const level = (from: number): number => pitchLevel(rate, samples, DEEP, from, 4 * step);
    const [was, is] = [level(pressed - 10 * step), level(samples.length - 30 * step)];
    expect(Math.abs(is - was), `the knob is heard: ${was} ${is}`).toBeGreaterThan(5);
    let at = pressed - 4 * step;
    while (at < samples.length - 30 * step && Math.abs(level(at) - is) > Math.abs(was - is) / 2) at += step / 4;
    late.push(Math.round(((at + 2 * step - pressed) / rate) * 1000));
  }
  console.log('MEASURED heard after the key, ms:', late.join(' '));
  expect(Math.max(...late)).toBeLessThan(200);
});

test('arranger-effects: a knob turned right after the press of Play is heard in that Play @web', async ({ page }) => {
  test.setTimeout(90_000);
  const { first, one } = await song(page);
  const plain = at(await heard(page, first, [], 1.5), DEEP, 0.75);
  for (const wait of [0, 10, 20, 40, 80]) {
    const db = await page.evaluate(async ([synth, scene, track, ms]) => {
      const lab = window as unknown as Lab;
      const { arrangement, pluginHost } = lab.electronAPI;
      const turn = (value: number): Promise<unknown> => pluginHost.invoke(synth, 'setTrackExternalFxParam', [track, 0, 0, value], scene);
      const rest = (n: number) => new Promise((resolve) => setTimeout(resolve, n));
      await turn(0);
      const played = arrangement.play(0);
      if (ms) await rest(ms);
      await turn(-24);
      if (!(await played).ok) throw Error('It does not play');
      await rest(700);
      const recorder = lab.record();
      await rest(700);
      recorder.close();
      await arrangement.stop(true);
      await rest(600);
      return { samples: recorder.read(), rate: new AudioContext().sampleRate };
    }, [SYNTH, first, one, wait] as const);
    const level = pitchLevel(db.rate, db.samples, DEEP, 0, Math.round(db.rate / 2));
    console.log('MEASURED', wait, plain.toFixed(1), level.toFixed(1));
    expect(level, `turned ${wait} ms after the press`).toBeLessThan(plain - 5);
  }
});
