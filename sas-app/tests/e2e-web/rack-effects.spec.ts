/**
 * Delay, chorus, filter, drive and tremolo on Web, heard in a browser. The five are played by a small program beside
 * the page (public/fx-rack); the tests of each of its parts stand beside the parts. Here the whole is measured: in a
 * scene made into a file, where every sample can be read, and on the playing page by a panel's meter.
 */
import { readFile } from 'fs/promises';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { unzip } from '../flows/midi-files';
import { projectCommand } from '../flows/project-menu';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { startArrangement, still } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
const RATE = 48000;
const NOT_HEARD = 'Some effects are not heard';
type Fx = { index: number; pluginId: string; name: string; enabled: boolean };
type Lab = {
  electronAPI: {
    pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown> };
    projectBinding: {
      getCurrentProject(): Promise<{ project: { bpm?: number } }>;
      freezeScene(id: string, unfreeze?: boolean): Promise<{ success: boolean; error?: string }>;
    };
  };
  __SAS_BROWSER_AUDIO__: { play: () => Promise<{ success: boolean }>; stop: () => void; setMuted: (muted: boolean) => unknown };
};

// No test here asks for a microphone or a MIDI device, and none may get a real one: both doors are ours before the
// page's first script, and each test looks before its first press. The speakers stay silent in every browser: what
// a playing page sends to them goes through a gain of nothing. The meters read before that, and a file is not touched.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect as (this: AudioNode, to: AudioNode | AudioParam, ...rest: number[]) => AudioNode | undefined;
    const gates = new WeakMap<BaseAudioContext, GainNode>();
    const gated = function gated(this: AudioNode, to: AudioNode | AudioParam, ...rest: number[]): AudioNode | undefined {
      if (!(to instanceof AudioDestinationNode) || this.context instanceof OfflineAudioContext) return connect.call(this, to, ...rest);
      let gate = gates.get(this.context);
      if (!gate) {
        gate = this.context.createGain();
        gate.gain.value = 0;
        connect.call(gate, to);
        gates.set(this.context, gate);
      }
      connect.call(this, gate, ...rest);
      return to;
    };
    AudioNode.prototype.connect = Object.assign(gated, { ours: true }) as unknown as AudioNode['connect'];
    // A sound element, should the page ever play one here, is switched to silent as it starts.
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function muted(this: HTMLMediaElement): Promise<void> {
      this.muted = true;
      return play.call(this);
    };
    const refuse = Object.assign(() => Promise.reject(new DOMException('not in a test', 'NotAllowedError')), { ours: true });
    Object.defineProperty(navigator, 'requestMIDIAccess', { value: refuse, configurable: true });
    // On the kind and not on the one object: WebKit hands out the object anew.
    if (typeof MediaDevices !== 'undefined') Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { value: refuse, configurable: true });
    // How many nodes of the effects' program the page has made: a turned knob must not make one.
    const counted = window as unknown as { rackNodes: number };
    counted.rackNodes = 0;
    window.AudioWorkletNode = new Proxy(window.AudioWorkletNode, {
      construct(target, args: unknown[]) {
        if (args[1] === 'fx-rack') counted.rackNodes += 1;
        return Reflect.construct(target, args) as object;
      },
    });
  });
});
const rackNodes = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { rackNodes: number }).rackNodes);
async function start(page: Page): Promise<void> {
  await bootstrapWorkstation(page);
  // A browser without the door to microphones has none to open; every door that is there must be the test's own.
  const foreign = await page.evaluate(() => {
    const ours = (door: unknown): boolean => (door as { ours?: boolean } | undefined)?.ours === true;
    return [
      ['MIDI', ours(navigator.requestMIDIAccess)],
      ['the microphone', navigator.mediaDevices === undefined || ours(navigator.mediaDevices.getUserMedia)],
      ['the way to the speakers', ours(AudioNode.prototype.connect)],
    ].filter(([, safe]) => !safe).map(([name]) => name);
  });
  if (foreign.length) throw new Error(`Not the test's own: ${foreign.join(', ')}. Stopped before the first press.`);
}

const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([p, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a), [SYNTH, method, args] as const);
const chain = async (page: Page, sceneId: string): Promise<string[]> =>
  ((await call(page, 'getPanelBusState', sceneId)) as { fx: Fx[] }).fx.map((fx) => `${fx.pluginId}${fx.enabled ? '' : ' off'}`);
/** Every knob of the effect at `index` of the panel's chain, in the effect's order. */
async function knobs(page: Page, sceneId: string, index: number, values: number[]): Promise<void> {
  for (const [knob, value] of values.entries()) {
    expect(await call(page, 'setPanelBusFxParam', sceneId, index, knob, value), `knob ${knob}`).toMatchObject({ success: true });
  }
}
/** One effect alone on the panel, set. */
async function only(page: Page, sceneId: string, pluginId: string, values: number[]): Promise<void> {
  while ((await chain(page, sceneId)).length) await call(page, 'removePanelBusFx', sceneId, 0);
  expect(await call(page, 'loadPanelBusFx', sceneId, pluginId)).toMatchObject({ index: 0, pluginId, enabled: true });
  await knobs(page, sceneId, 0, values);
}

// ---------------------------------------------------------------- a scene made into a file

/** The Scenes list folds away while another panel is open. */
async function pressExport(page: Page, sceneId: string): Promise<void> {
  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) !== 'true') await scenes.click();
  await page.getByTestId(`vertical-scene-nav-export-audio-btn-${sceneId}`).click();
}

/** The scene as the Scenes list writes it, read back. Times are in seconds. */
async function exported(page: Page, sceneId: string) {
  const saved = page.waitForEvent('download');
  const [download] = await Promise.all([saved, pressExport(page, sceneId)]);
  const wav = new Uint8Array(await readFile(await download.path()));
  const fmt = parseWavHeader(wav);
  const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  const frames = samples.length / 2;
  const span = (from: number, to: number): [number, number] => [Math.max(0, Math.round(from * RATE)), Math.min(frames, Math.round(to * RATE))];
  const level = (sum: number, count: number): number => 10 * Math.log10(sum / Math.max(1, count));
  /** The level of one side, or of both (2), between two times, in dB. */
  const db = (from: number, to: number, side: 0 | 1 | 2 = 2): number => {
    const [a, b] = span(from, to);
    let sum = 0;
    for (let i = a; i < b; i += 1) {
      const [l, r] = [samples[2 * i], samples[2 * i + 1]];
      sum += side === 2 ? (l * l + r * r) / 2 : side === 0 ? l * l : r * r;
    }
    return level(sum, b - a);
  };
  /** How much of the sound is on one side only: the level of left minus right against the level of the two together. */
  const apart = (from: number, to: number): number => {
    const [a, b] = span(from, to);
    let [side, mid] = [0, 0];
    for (let i = a; i < b; i += 1) {
      side += (samples[2 * i] - samples[2 * i + 1]) ** 2;
      mid += (samples[2 * i] + samples[2 * i + 1]) ** 2;
    }
    return level(side, 1) - level(mid, 1);
  };
  /** How often the left side goes through zero in a second. */
  const crossings = (from: number, to: number): number => {
    const [a, b] = span(from, to);
    let count = 0;
    for (let i = a + 1; i < b; i += 1) if ((samples[2 * i] >= 0) !== (samples[2 * i - 2] >= 0)) count += 1;
    return count / ((b - a) / RATE);
  };
  /** The highest sample over the level, in dB: 3 for a sine, 0 for a square. */
  const crest = (from: number, to: number): number => {
    const [a, b] = span(from, to);
    let peak = 0;
    for (let i = a; i < b; i += 1) peak = Math.max(peak, Math.abs(samples[2 * i]));
    return 20 * Math.log10(peak) - db(from, to, 0);
  };
  /** The highest sample of either side between two times. A file is cut off at 0.966 (-0.3 dB). */
  const peak = (from: number, to: number): number => {
    const [a, b] = span(from, to);
    let most = 0;
    for (let i = 2 * a; i < 2 * b; i += 1) most = Math.max(most, Math.abs(samples[i]));
    return most;
  };
  /** The first frame with sound. */
  const first = samples.findIndex((x) => Math.abs(x) > 0.02) / 2;
  return { frames, db, apart, crossings, crest, peak, first: Math.floor(first) };
}

test('rack effects: each of the five is in a scene\'s file from its first frame, in its own way @web', async ({ page }) => {
  test.setTimeout(420_000);
  await start(page);
  const { id, sceneId } = (await call(page, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } })) as { id: string; sceneId: string };

  // One short note, so that what comes after it in the file is the delay's. A clip is as long as its notes reach and
  // is played again and again, so a second note near the scene's end keeps the first from coming back every bar.
  const short = [0, 15.5].map((startBeat) => ({ pitch: 40, velocity: 110, startBeat, durationBeats: 0.25 }));
  await call(page, 'writeMidiClip', id, { notes: short });
  const plain = await exported(page, sceneId);
  expect(plain.first).toBeGreaterThanOrEqual(0);

  // Only the repeat, half a second late. A file that began with a fade from the sound without the delay into the
  // sound with it would have the note at its old place.
  await only(page, sceneId, 'web-delay', [500, 0, 0, 1, 0]);
  const late = await exported(page, sceneId);
  expect(late.first - plain.first, 'the delay, in frames').toBeGreaterThan(0.5 * RATE - 8);
  expect(late.first - plain.first, 'the delay, in frames').toBeLessThan(0.5 * RATE + 8);

  // With half of each repeat fed back, every repeat is 6 dB under the one before it. A file of one short note is made
  // much louder and its loudest repeats are cut off at the top, so the repeats are compared from the first one on
  // that is whole, and one later, when what still rings of the earlier ones falls at the same pace.
  await only(page, sceneId, 'web-delay', [500, 0.5, 0, 1, 0]);
  const repeats = await exported(page, sceneId);
  const at = (n: number): number => late.first / RATE + (n - 1) * 0.5;
  const whole = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].find((n) => repeats.peak(at(n), at(n) + 0.45) < 0.85) ?? 99;
  expect(whole, 'the first repeat that is not cut off').toBeLessThan(11);
  for (const n of [whole + 1, whole + 2, whole + 3]) {
    const step = repeats.db(at(n), at(n) + 0.45) - repeats.db(at(n + 1), at(n + 1) + 0.45);
    expect(step, `repeat ${n} over repeat ${n + 1}`).toBeGreaterThan(5);
    expect(step, `repeat ${n} over repeat ${n + 1}`).toBeLessThan(7);
  }
  // Ping-pong: the first repeat is on one side, and the second comes on the side that was silent.
  await only(page, sceneId, 'web-delay', [500, 0.5, 0, 1, 1]);
  const sides = await exported(page, sceneId);
  const side = (n: number, which: 0 | 1): number => sides.db(at(n), at(n) + 0.45, which);
  const far = side(1, 0) > side(1, 1) ? 1 : 0;
  expect(Math.abs(side(1, 0) - side(1, 1)), 'the first repeat is on one side').toBeGreaterThan(20);
  expect(side(2, far) - side(1, far), 'the second comes on the other').toBeGreaterThan(20);
  // Without ping-pong both sides have every repeat alike.
  expect(Math.abs(repeats.db(at(1), at(1) + 0.45, 0) - repeats.db(at(1), at(1) + 0.45, 1))).toBeLessThan(1);

  // One long note for the other four.
  await call(page, 'writeMidiClip', id, { notes: [{ pitch: 40, velocity: 110, startBeat: 0, durationBeats: 16 }] });
  while ((await chain(page, sceneId)).length) await call(page, 'removePanelBusFx', sceneId, 0);
  const long = await exported(page, sceneId);

  // Tremolo as a square, all the way down, twice a second: a quarter of a second of sound, a quarter of none.
  await only(page, sceneId, 'web-tremolo', [2, 1, 2, 0]);
  const chopped = await exported(page, sceneId);
  const quarters = Array.from({ length: 8 }, (_, k) => chopped.db(1 + k * 0.25 + 0.05, 1 + k * 0.25 + 0.2));
  for (let k = 0; k + 1 < quarters.length; k += 1) {
    expect(Math.abs(quarters[k] - quarters[k + 1]), `quarter ${k} against the next`).toBeGreaterThan(30);
    if (k > 0) expect(Math.sign(quarters[k] - quarters[k + 1])).toBe(-Math.sign(quarters[k - 1] - quarters[k]));
  }
  const steady = Array.from({ length: 8 }, (_, k) => long.db(1 + k * 0.25 + 0.05, 1 + k * 0.25 + 0.2));
  expect(Math.max(...steady) - Math.min(...steady), 'the note alone is steady').toBeLessThan(6);

  // A high pass far above a bass note leaves its edge: the wave goes through zero far more often.
  await only(page, sceneId, 'web-filter', [2, 5000, 0.707, 0, 1]);
  const thin = await exported(page, sceneId);
  expect(thin.crossings(1, 3), 'through zero in a second').toBeGreaterThan(3 * long.crossings(1, 3));
  // A low pass under it leaves nearly a sine: fewer than the note alone, or as few.
  await only(page, sceneId, 'web-filter', [0, 60, 0.707, 0, 1]);
  expect((await exported(page, sceneId)).crossings(1, 3)).toBeLessThanOrEqual(long.crossings(1, 3));
  // Sweeping four octaves once a second, the level goes up and down once a second.
  await only(page, sceneId, 'web-filter', [0, 300, 0.707, 4, 1]);
  const swept = await exported(page, sceneId);
  const tenths = Array.from({ length: 20 }, (_, k) => swept.db(1 + k * 0.1, 1.1 + k * 0.1));
  const calm = Array.from({ length: 20 }, (_, k) => long.db(1 + k * 0.1, 1.1 + k * 0.1));
  expect(Math.max(...tenths) - Math.min(...tenths), 'the sweep').toBeGreaterThan(Math.max(...calm) - Math.min(...calm) + 6);

  // Drive, all of it: the wave is pressed flat, its highest sample close over its level.
  await only(page, sceneId, 'web-drive', [60, 20000, 0, 1]);
  const flat = await exported(page, sceneId);
  expect(flat.crest(1, 3), 'the highest sample over the level, in dB').toBeLessThan(long.crest(1, 3) - 2);
  expect(flat.crest(1, 3)).toBeLessThan(3);

  // Chorus at full width: the two sides are no longer the same.
  await only(page, sceneId, 'web-chorus', [0.8, 1, 1, 0.5]);
  const wide = await exported(page, sceneId);
  expect(wide.apart(1, 3), 'left minus right against both, in dB').toBeGreaterThan(long.apart(1, 3) + 10);
  expect(wide.apart(1, 3)).toBeGreaterThan(-40);

  // Switched off, the file is the note alone again.
  await call(page, 'setPanelBusFxEnabled', sceneId, 0, false);
  const off = await exported(page, sceneId);
  expect(long.apart(1, 3), 'the note alone has two sides alike').toBeLessThan(-60);
  expect(off.apart(1, 3), 'and so has the file when the chorus is off').toBeLessThan(-60);
  expect(off.first).toBe(long.first);
});

test('rack effects: the equalizer, compressor, limiter and reverb are in a scene\'s file, in time with it @web', async ({ page }) => {
  test.setTimeout(300_000);
  await start(page);
  const { id, sceneId } = (await call(page, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } })) as { id: string; sceneId: string };
  await call(page, 'writeMidiClip', id, { notes: [{ pitch: 40, velocity: 110, startBeat: 0, durationBeats: 16 }] });
  const plain = await exported(page, sceneId);

  // Without its lows and with more of its highs, the bass goes through zero more often.
  await only(page, sceneId, 'web-equalizer', [-24, 0, 24, 400, 1000, 1, 1500]);
  expect((await exported(page, sceneId)).crossings(0.1, 0.6)).toBeGreaterThan(1.5 * plain.crossings(0.1, 0.6));

  // A plucked note falls. Pressed twenty to one it falls much less.
  const fall = (sound: typeof plain): number => sound.db(0.05, 0.3) - sound.db(3, 4);
  expect(fall(plain), 'the note falls').toBeGreaterThan(6);
  await only(page, sceneId, 'web-compressor-2', [-60, 20, 0, 100, 0, 0]);
  expect(fall(await exported(page, sceneId))).toBeLessThan(fall(plain) / 2);

  // The limiter listens ahead, so it is 5 ms late. The file is not: its start is where it was, with the limiter on and off.
  await only(page, sceneId, 'web-limiter-2', [-24, 60]);
  const limited = await exported(page, sceneId);
  expect(limited.crest(0.05, 0.3), 'its peaks are held').toBeLessThan(plain.crest(0.05, 0.3) - 1);
  expect(Math.abs(limited.first - plain.first), 'frames').toBeLessThan(24);
  await call(page, 'setPanelBusFxEnabled', sceneId, 0, false);
  expect(Math.abs((await exported(page, sceneId)).first - plain.first), 'frames, switched off').toBeLessThan(3);

  // A short note, and the room after it.
  await call(page, 'writeMidiClip', id, { notes: [0, 15.5].map((startBeat) => ({ pitch: 40, velocity: 110, startBeat, durationBeats: 0.25 })) });
  while ((await chain(page, sceneId)).length) await call(page, 'removePanelBusFx', sceneId, 0);
  const rings = (sound: typeof plain): number => sound.db(1.5, 2) - sound.db(0, 0.25);
  const dry = rings(await exported(page, sceneId));
  await only(page, sceneId, 'web-reverb-2', [0.5, 6]);
  expect(rings(await exported(page, sceneId))).toBeGreaterThan(dry + 12);
});

test('rack effects: a delay keeps to a note length at every tempo, and to its own time when it is free @web', async ({ page }) => {
  test.setTimeout(240_000);
  await start(page);
  const { id, sceneId } = (await call(page, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } })) as { id: string; sceneId: string };
  await call(page, 'writeMidiClip', id, { notes: [0, 15.5].map((startBeat) => ({ pitch: 40, velocity: 110, startBeat, durationBeats: 0.25 })) });
  const tempo = (bpm: number) => page.evaluate((to) => (window as unknown as { electronAPI: { deck: { setGlobalBPM(bpm: number): Promise<{ success: boolean }> } } })
    .electronAPI.deck.setGlobalBPM(to), bpm);
  const start0 = (await exported(page, sceneId)).first;
  await only(page, sceneId, 'web-delay', [500, 0, 0, 1, 0]);
  await call(page, 'showPanelBusFxEditor', sceneId, 0);
  const editor = page.getByTestId('web-fx-editor');
  const length = editor.getByRole('combobox', { name: 'Length' });
  await expect(editor.getByRole('slider', { name: 'Time' }), 'free: it has a time').toHaveValue('500');
  await length.selectOption({ label: '1/8 dotted' });
  await expect(editor.getByTestId('web-fx-time')).toHaveText('375 ms');
  await expect(editor.getByRole('slider', { name: 'Time' })).toHaveCount(0);
  const late = async (seconds: number, what: string) => {
    const by = ((await exported(page, sceneId)).first - start0) / RATE;
    expect(Math.abs(by - seconds), `${what}: ${by} s`).toBeLessThan(0.0005);
  };
  await late(0.375, 'a dotted eighth at 120');
  expect(await tempo(90)).toMatchObject({ success: true });
  await expect(editor.getByTestId('web-fx-time'), 'the open controls follow').toHaveText('500 ms');
  await late(0.5, 'a dotted eighth at 90');
  await length.selectOption({ label: '1/4 triplet' });
  await late(60 / 90 * 2 / 3, 'a triplet at 90');
  await length.selectOption({ label: 'Free (ms)' });
  await expect(editor.getByRole('slider', { name: 'Time' })).toHaveValue('500');
  await tempo(150);
  await late(0.5, 'free');
  // While it plays, a new tempo turns the delay that is there: made anew, it would lose its repeats.
  await length.selectOption({ label: '1/4' });
  const before = await rackNodes(page);
  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.play());
  await expect.poll(() => rackNodes(page), 'the page plays the delay').toBeGreaterThan(before);
  await page.waitForTimeout(500);
  const nodes = await rackNodes(page);
  await tempo(100);
  await expect(editor.getByTestId('web-fx-time')).toHaveText('600 ms');
  await page.waitForTimeout(500);
  expect(await rackNodes(page), 'no delay was made anew').toBe(nodes);
});

test('rack effects: a song keeps its older compressor until "Use the new one" is pressed, and Undo brings it back @web', async ({ page }) => {
  await start(page);
  const { sceneId } = (await call(page, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } })) as { sceneId: string };
  await only(page, sceneId, 'web-compressor', [-30, 8, 5, 200]);
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  expect(await chain(page, sceneId)).toEqual(['web-compressor']);
  await call(page, 'showPanelBusFxEditor', sceneId, 0);
  const editor = page.getByTestId('web-fx-editor');
  await expect(editor.getByRole('slider', { name: 'Knee' })).toHaveCount(0);
  await editor.getByTestId('web-fx-renew').click();
  await expect(editor.getByRole('slider', { name: 'Knee' })).toHaveValue('12');
  await expect(editor.getByRole('slider', { name: 'Threshold' })).toHaveValue('-30');
  expect(await chain(page, sceneId)).toEqual(['web-compressor-2']);
  await page.evaluate(() => (window as unknown as { electronAPI: { undo: { undo(): Promise<unknown> } } }).electronAPI.undo.undo());
  await expect(editor.getByTestId('web-fx-renew')).toBeVisible();
  expect(await chain(page, sceneId)).toEqual(['web-compressor']);
});

// ---------------------------------------------------------------- a song made into a file

/** The whole song as the Arranger's Export writes it, without the master and with no tail: the first frame with sound. */
async function songOnset(page: Page): Promise<number> {
  await page.locator('button[data-testid="arrangement-export"]').click();
  await expect(page.getByTestId('export-download')).toBeVisible();
  await page.getByTestId('export-master').uncheck();
  await page.getByTestId('export-song').uncheck();
  await page.getByTestId('export-tail-mode').selectOption('fixed');
  await page.getByTestId('export-tail-seconds').fill('0');
  const saved = page.waitForEvent('download');
  await page.getByTestId('export-start').click();
  const download = await saved;
  await expect(page.getByTestId('export-done')).toBeVisible();
  await page.getByTestId('export-done').getByRole('button', { name: 'Close' }).click();
  const wav = new Uint8Array(await readFile(await download.path()));
  const fmt = parseWavHeader(wav);
  const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  return Math.floor(samples.findIndex((x) => Math.abs(x) > 0.02) / 2);
}

test('rack effects: a song made into a file has its delay from the first frame @web', async ({ page }) => {
  test.setTimeout(180_000);
  await start(page);
  const { id, sceneId } = (await call(page, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } })) as { id: string; sceneId: string };
  const short = [0, 15.5].map((startBeat) => ({ pitch: 40, velocity: 110, startBeat, durationBeats: 0.25 }));
  await call(page, 'writeMidiClip', id, { notes: short });
  await startArrangement(page);
  const plain = await songOnset(page);
  expect(plain).toBeGreaterThanOrEqual(0);

  // Only the repeat, half a second late: on the scene's panel, then on the track itself.
  await only(page, sceneId, 'web-delay', [500, 0, 0, 1, 0]);
  const late = await songOnset(page);
  expect(late - plain, 'the panel\'s delay, in frames').toBeGreaterThan(0.5 * RATE - 8);
  expect(late - plain, 'the panel\'s delay, in frames').toBeLessThan(0.5 * RATE + 8);
  expect(await call(page, 'loadTrackExternalFx', id, 'web-delay')).toMatchObject({ index: 0, name: 'Delay' });
  for (const [knob, value] of [250, 0, 0, 1, 0].entries()) await call(page, 'setTrackExternalFxParam', id, 0, knob, value);
  const later = await songOnset(page);
  expect(later - plain, 'the track\'s and the panel\'s delay, in frames').toBeGreaterThan(0.75 * RATE - 8);
  expect(later - plain, 'the track\'s and the panel\'s delay, in frames').toBeLessThan(0.75 * RATE + 8);
});

// ---------------------------------------------------------------- the playing page

/** One low note, `beats` long, every `every` beats (two beats are a second), looped, and the deck playing. */
async function bassPlaying(page: Page, beats: number, every = 1): Promise<{ sceneId: string; trackId: string }> {
  await start(page);
  return page.evaluate(async ([plugin, length, step]) => {
    const lab = window as unknown as Lab;
    const { invoke } = lab.electronAPI.pluginHost;
    const track = (await invoke(plugin, 'createTrack', [{ name: 'Low', meta: { presetId: 'bass-funky-pluck' } }])) as { id: string; sceneId: string };
    const notes = Array.from({ length: 16 / step }, (_, i) => ({ pitch: 28, velocity: 110, startBeat: i * step, durationBeats: length }));
    await invoke(plugin, 'writeMidiClip', [track.id, { notes }]);
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return { sceneId: track.sceneId, trackId: track.id };
  }, [SYNTH, beats, every] as const);
}

/** What the panel's meter read over 2.2 seconds, once the change before it has settled, in dB from low to high. */
const readings = (page: Page, sceneId: string): Promise<number[]> => page.evaluate(async ([plugin, scene]) => {
  const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const seen: number[] = [];
  for (let i = 0; i < 60; i += 1) {
    const { leftDb, rightDb } = (await invoke(plugin, 'getPanelBusLevels', [scene])) as { leftDb: number; rightDb: number };
    seen.push(Math.max(leftDb, rightDb));
    await new Promise((resolve) => setTimeout(resolve, 37));
  }
  return seen.sort((a, b) => a - b);
}, [SYNTH, sceneId] as const);
/** The level in the gaps between the notes: all but the lowest tenth of the readings are above it. */
const quiet = async (page: Page, sceneId: string): Promise<number> => (await readings(page, sceneId))[6];
const loudest = async (page: Page, sceneId: string): Promise<number> => (await readings(page, sceneId))[59];
/**
 * A delay that rings: its repeats come faster than the note dies away and lose little each time, so between two
 * notes, which are two seconds apart, the sound never stops. Without it the gaps are silent.
 */
const RINGING = [60, 0.95, 0, 0.5, 0];
/** Silence on the meter is -120 dB; a ringing delay keeps the gaps far above this. */
const RINGS = -70;
const SILENT = -100;

/** Turns a knob to and fro, a little, every 60 ms, as a hand on it does, until the returned function is called. */
async function turning(page: Page, sceneId: string, index: number, knob: number, values: [number, number]): Promise<() => Promise<void>> {
  await page.evaluate(([plugin, scene, at, which, two]) => {
    let turn = 0;
    (window as unknown as { turningKnob?: ReturnType<typeof setInterval> }).turningKnob = setInterval(() => {
      turn += 1;
      void (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'setPanelBusFxParam', [scene, at, which, two[turn % 2]]);
    }, 60);
  }, [SYNTH, sceneId, index, knob, values] as const);
  return () => page.evaluate(() => clearInterval((window as unknown as { turningKnob?: ReturnType<typeof setInterval> }).turningKnob));
}

test('rack effects: a delay\'s repeats go on while its knob turns, and while an effect beside it changes @web', async ({ page }) => {
  test.setTimeout(180_000);
  const { sceneId } = await bassPlaying(page, 0.1, 4);
  expect(await quiet(page, sceneId), 'without the delay the gaps are silent').toBeLessThan(SILENT);
  await only(page, sceneId, 'web-delay', RINGING);
  await page.waitForTimeout(4500);
  expect(await quiet(page, sceneId), 'the repeats fill the gaps').toBeGreaterThan(RINGS);

  // A delay that was made anew at each turn would be empty every time, and the gaps silent.
  const nodes = await rackNodes(page);
  let stop = await turning(page, sceneId, 0, 2, [0, 0.01]);
  await page.waitForTimeout(2500);
  const turned = await quiet(page, sceneId);
  await stop();
  expect(turned, 'while Damping turns').toBeGreaterThan(RINGS);
  expect(await rackNodes(page), 'no new node for a turned knob').toBe(nodes);

  // An effect of the browser's own beside it: the delay's node stays while that one is turned.
  await call(page, 'loadPanelBusFx', sceneId, 'web-eq-3band');
  await page.waitForTimeout(4500);
  const beside = await rackNodes(page);
  stop = await turning(page, sceneId, 1, 0, [0, 0.5]);
  await page.waitForTimeout(2500);
  const besideTurned = await quiet(page, sceneId);
  await stop();
  expect(besideTurned, 'while the EQ behind it turns').toBeGreaterThan(RINGS);
  expect(await rackNodes(page), 'no new node while the EQ turns').toBe(beside);

  // Switched off the gaps are silent again, and switched on the repeats come back.
  await call(page, 'setPanelBusFxEnabled', sceneId, 0, false);
  await page.waitForTimeout(1500);
  expect(await quiet(page, sceneId), 'switched off').toBeLessThan(SILENT);
  expect(await rackNodes(page), 'no new node for the switch').toBe(beside);
  await call(page, 'setPanelBusFxEnabled', sceneId, 0, true);
  await page.waitForTimeout(4500);
  expect(await quiet(page, sceneId), 'switched on again').toBeGreaterThan(RINGS);
});

test('rack effects: a filter is picked in the strip, set by the names of its types, and heard @web', async ({ page }) => {
  const { sceneId } = await bassPlaying(page, 1);
  const plain = await loudest(page, sceneId);
  expect(plain).toBeGreaterThan(-50);

  const header = page.locator('[data-testid^="accordion-header-"]', { hasText: 'Synths' });
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  const bus = page.locator('[data-testid^="accordion-section-"]', { has: header }).getByTestId('panel-master-strip');
  await still(bus.getByTestId('bus-fx-add-button'));
  await bus.getByTestId('bus-fx-add-button').click();
  for (const id of ['web-delay', 'web-chorus', 'web-filter', 'web-drive', 'web-tremolo', 'web-equalizer', 'web-compressor-2', 'web-limiter-2', 'web-reverb-2']) {
    await expect(bus.getByTestId(`bus-fx-pick-${id}`)).toBeVisible();
  }
  await bus.getByTestId('bus-fx-pick-web-filter').click();
  await expect.poll(() => chain(page, sceneId)).toEqual(['web-filter']);
  await bus.getByTestId('bus-fx-edit-0').click();
  const editor = page.getByTestId('web-fx-editor');
  await expect(editor).toContainText('Low pass');
  await expect(editor).toContainText('1000 Hz');
  const type = editor.getByRole('slider', { name: 'Type' });
  await type.focus();
  await type.press('End');
  await expect(editor).toContainText('High pass');
  const cutoff = editor.getByRole('slider', { name: 'Cutoff' });
  await cutoff.focus();
  await cutoff.press('End');
  await expect(editor).toContainText('20000 Hz');
  expect(await loudest(page, sceneId), 'a bass through a high pass at 20 kHz').toBeLessThan(plain - 20);
  expect(await call(page, 'getPanelBusFxParams', sceneId, 0)).toMatchObject({ name: 'Filter', params: [
    { index: 0, name: 'Type', value: 2, min: 0, max: 2, unit: '0 Low pass, 1 Band pass, 2 High pass' },
    { index: 1, name: 'Cutoff', value: 20000, unit: 'Hz' }, { name: 'Resonance' }, { name: 'Sweep' }, { name: 'Rate' },
  ] });

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  expect(await chain(page, sceneId)).toEqual(['web-filter']);
  await call(page, 'showPanelBusFxEditor', sceneId, 0);
  await expect(page.getByTestId('web-fx-editor')).toContainText('High pass');
});

test('rack effects: a frozen track keeps the delay on it @web', async ({ page }) => {
  test.setTimeout(180_000);
  const { sceneId, trackId } = await bassPlaying(page, 0.1, 4);
  expect(await quiet(page, sceneId), 'without the delay the gaps are silent').toBeLessThan(SILENT);
  expect(await call(page, 'loadTrackExternalFx', trackId, 'web-delay')).toMatchObject({ index: 0, name: 'Delay' });
  for (const [knob, value] of RINGING.entries()) await call(page, 'setTrackExternalFxParam', trackId, 0, knob, value);
  await page.waitForTimeout(4500);
  expect(await quiet(page, sceneId), 'played from its notes').toBeGreaterThan(RINGS);

  // A freeze is the track before its effects; the frozen sound goes through them as the notes did.
  const frozen = await page.evaluate((scene) => (window as unknown as Lab).electronAPI.projectBinding.freezeScene(scene), sceneId);
  expect(frozen, frozen.error).toMatchObject({ success: true });
  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.play());
  await page.waitForTimeout(4500);
  expect(await quiet(page, sceneId), 'played from its frozen sound').toBeGreaterThan(RINGS);
});

// ---------------------------------------------------------------- an effect of a newer version

test('rack effects: an effect of a newer version stays in the song, is named as not available, and is not heard @web', async ({ page }) => {
  test.setTimeout(180_000);
  const { sceneId } = await bassPlaying(page, 1);
  const plain = await loudest(page, sceneId);
  // A reverb with two numbers of its own; then, in the page's own store, its name is changed to one that no version
  // has yet. What is left is an effect that this version does not know, with a switch and two numbers.
  await only(page, sceneId, 'web-reverb', [0.25, 2.5]);
  const changed = await page.evaluate(() => {
    let count = 0;
    for (const key of Object.keys(localStorage)) {
      const text = localStorage.getItem(key) ?? '';
      if (!text.includes('"web-reverb"')) continue;
      localStorage.setItem(key, text.split('"web-reverb"').join('"web-shimmer-9"'));
      count += 1;
    }
    return count;
  });
  expect(changed, 'places in the page\'s store that hold the chain').toBeGreaterThan(0);
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);

  const listed = ((await call(page, 'getPanelBusState', sceneId)) as { fx: Fx[] }).fx;
  expect(listed).toEqual([{ index: 0, pluginId: 'web-shimmer-9', name: 'web-shimmer-9 (not available in this version)', enabled: true }]);
  const header = page.locator('[data-testid^="accordion-header-"]', { hasText: 'Synths' });
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  const bus = page.locator('[data-testid^="accordion-section-"]', { has: header }).getByTestId('panel-master-strip');
  await expect(bus.getByTestId('bus-fx-edit-0')).toHaveAttribute('title', /web-shimmer-9 \(not available in this version\)/);
  await bus.getByTestId('bus-fx-edit-0').click();
  await expect(page.getByTestId('web-fx-not-available')).toContainText('not available in this version');
  await expect(page.getByTestId('web-fx-editor').getByRole('slider')).toHaveCount(0);
  expect(JSON.stringify(await call(page, 'setPanelBusFxParam', sceneId, 0, 0, 1))).toContain('There is no such knob');
  expect(JSON.stringify(await call(page, 'loadPanelBusFx', sceneId, 'web-shimmer-9'))).toContain('PLUGIN_NOT_FOUND');

  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.play());
  expect(Math.abs((await loudest(page, sceneId)) - plain), 'it is not heard').toBeLessThan(1.5);

  // Saved to a file it is there as it came: its name, its switch and its two numbers, and no word of this version.
  await page.evaluate(() => {
    const make = URL.createObjectURL.bind(URL);
    window.prompt = () => 'From a newer version';
    URL.createObjectURL = (made: Blob | MediaSource) => {
      if (made instanceof Blob && made.type === 'application/vnd.sasplay') (window as unknown as { savedSong: Blob }).savedSong = made;
      return make(made);
    };
  });
  await projectCommand(page, 'Save As...');
  await page.waitForFunction(() => 'savedSong' in window);
  const buffer = Buffer.from(await page.evaluate(async () =>
    Array.from(new Uint8Array(await (window as unknown as { savedSong: Blob }).savedSong.arrayBuffer()))));
  const project = unzip(buffer).get('project.json')?.toString('utf8') ?? '';
  const kept = /\{[^{}]*"pluginId":"web-shimmer-9"[^{}]*\{[^{}]*\}[^{}]*\}/.exec(project.replace(/\s+/g, ''))?.[0] ?? '';
  expect(JSON.parse(kept)).toEqual({ pluginId: 'web-shimmer-9', enabled: true, params: { mix: 0.25, decaySec: 2.5 } });

  // And it comes back from the file: removed from the open song, it is there again after Open.
  await call(page, 'removePanelBusFx', sceneId, 0);
  expect(await chain(page, sceneId)).toEqual([]);
  const choose = page.waitForEvent('filechooser').then((dialog) => dialog.setFiles({ name: 'song.sasplay', mimeType: 'application/zip', buffer }));
  await Promise.all([choose, projectCommand(page, 'Open...')]);
  await expect.poll(() => chain(page, sceneId)).toEqual(['web-shimmer-9']);
});

// ---------------------------------------------------------------- when the program cannot be fetched

test('rack effects: without their program the rest of the chain plays, the page says so, and a file is refused @web', async ({ page, diagnostics }) => {
  test.setTimeout(180_000);
  let blocked = true;
  await page.route('**/fx-rack/fx_rack.wasm*', (route) => (blocked ? route.abort() : route.continue()));
  const { sceneId } = await bassPlaying(page, 0.1, 4);
  const plain = await loudest(page, sceneId);
  await call(page, 'loadPanelBusFx', sceneId, 'web-eq-3band');
  await knobs(page, sceneId, 0, [-24, -24, -24]);
  await call(page, 'loadPanelBusFx', sceneId, 'web-delay');
  await knobs(page, sceneId, 1, RINGING);
  await expect(page.getByText(NOT_HEARD)).toBeVisible();
  expect(await loudest(page, sceneId), 'the EQ before the delay still cuts').toBeLessThan(plain - 8);
  expect(await quiet(page, sceneId), 'no repeats').toBeLessThan(SILENT);

  await pressExport(page, sceneId);
  await expect(page.getByText('The effects could not be loaded. Try again.')).toBeVisible();

  // The next change asks again, and then the delay is heard.
  blocked = false;
  await knobs(page, sceneId, 0, [0, 0, 0]);
  await page.waitForTimeout(4500);
  expect(await quiet(page, sceneId), 'the repeats, once the program is here').toBeGreaterThan(RINGS);
  expect((await exported(page, sceneId)).frames).toBeGreaterThan(RATE);

  // Chrome writes each refused fetch of the program to the console, WebKit does not. Those, and nothing else.
  expect(diagnostics.consoleErrors.filter((text) => !text.startsWith('Failed to load resource'))).toEqual([]);
  diagnostics.consoleErrors.length = 0;
});

// ---------------------------------------------------------------- measured, not judged

test('rack effects: how long the making of a delay takes on the sound\'s own thread, the fifth and sixth too @web', async ({ page }) => {
  await start(page);
  const report = await page.evaluate(async () => {
    type Stats = { underrunEvents?: number; underrunDuration?: number };
    const ctx = new AudioContext({ sampleRate: 48000 });
    const wasm = await (await fetch('./fx-rack/fx_rack.wasm')).arrayBuffer();
    await ctx.audioWorklet.addModule('./fx-rack/worklet.js');
    const make = (processorOptions: object): Promise<{ node: AudioWorkletNode; ms?: number; problem?: string }> => new Promise((resolve) => {
      const node = new AudioWorkletNode(ctx, 'fx-rack', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], processorOptions });
      node.port.onmessage = ({ data }: MessageEvent<{ ms?: number; problem?: string }>) => resolve({ node, ...data });
    });
    const started = await make({ wasm });
    // A tone goes through every delay to a gain of nothing: the thread works, the speakers stay silent.
    const tone = ctx.createOscillator();
    const silent = ctx.createGain();
    silent.gain.value = 0;
    silent.connect(ctx.destination);
    tone.start();
    await ctx.resume();
    const stats = (): Stats | undefined => (ctx as unknown as { playbackStats?: Stats }).playbackStats;
    const before = { events: stats()?.underrunEvents, seconds: stats()?.underrunDuration };
    const made: Array<number | string | undefined> = [];
    for (let n = 0; n < 6; n += 1) {
      const { node, ms, problem } = await make({ fx: [{ kind: 0, bypass: false, values: [375, 0.35, 0.2, 0.3, 0] }] });
      tone.connect(node).connect(silent);
      made.push(problem ?? ms);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const after = { events: stats()?.underrunEvents, seconds: stats()?.underrunDuration };
    await ctx.close();
    return { start: started.problem ?? started.ms, made, before, after, state: ctx.state, blockMs: (128 / ctx.sampleRate) * 1000 };
  });
  // The first four find the memory that the program took when it started; the fifth and sixth ask the browser.
  test.info().annotations.push({ type: 'measured', description: JSON.stringify(report) });
  console.log(`rack effects, measured: ${JSON.stringify(report)}`);
  expect(report.made).toHaveLength(6);
  for (const ms of report.made) expect(typeof ms, String(ms)).toBe('number');
});

test('rack effects: their program starts when a stopped song has rung out, and not while the first Play of the page sounds @web', async ({ page }) => {
  await start(page);
  const { id } = (await call(page, 'createTrack', { name: 'Low', meta: { presetId: 'bass-funky-pluck' } })) as { id: string };
  await call(page, 'writeMidiClip', id, { notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch: 40, velocity: 110, startBeat, durationBeats: 0.9 })) });
  expect(await rackNodes(page), 'nothing has run yet').toBe(0);
  const press = page.getByTestId('deck-play-button').first();
  await press.click();
  await expect(press).toHaveAttribute('title', /stop/i);
  // Longer than the page needs to fetch the program and to read its script.
  await page.waitForTimeout(4000);
  await expect(press).toHaveAttribute('title', /stop/i);
  expect(await rackNodes(page), 'while it plays').toBe(0);
  await press.click();
  await expect(press).toHaveAttribute('title', /play/i);
  await page.waitForTimeout(15_000);
  expect(await rackNodes(page), 'while a reverb would still ring').toBe(0);
  await expect.poll(() => rackNodes(page), { message: 'when the voices are let go, 20 s after the stop', timeout: 15_000 }).toBe(1);
  // It stays the one of this page.
  await press.click();
  await expect(press).toHaveAttribute('title', /stop/i);
  await press.click();
  await expect(press).toHaveAttribute('title', /play/i);
  expect(await rackNodes(page), 'after another stop').toBe(1);
});
