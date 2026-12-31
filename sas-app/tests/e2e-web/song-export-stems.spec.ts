/** The Arranger's Mix, master and stems on Web: one ZIP, read back, measured and added up. */
import type { Page } from '@playwright/test';
import { integratedLoudness, kWeightedPower, truePeakDb } from '../../src/shared/audio/loudness';
import { decodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const BASS = '@signalsandsorcery/bass-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
type Lab = { saved: { name: string; blob: Blob }[]; electronAPI: {
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
  };
} };

interface Sound { bits: number; rate: number; channels: Float32Array[] }

function wav(bytes: Uint8Array): Sound {
  const fmt = parseWavHeader(bytes);
  const all = decodeSamples(bytes.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  return { bits: fmt.bitsPerSample, rate: fmt.sampleRate, channels: [0, 1].map((c) => Float32Array.from({ length: all.length / 2 }, (_, i) => all[2 * i + c])) };
}

/** The files of a ZIP without compression, by the list at its end. */
function unzip(bytes: Buffer): Map<string, Sound> {
  const end = bytes.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  const files = new Map<string, Sound>();
  let at = bytes.readUInt32LE(end + 16);
  for (let n = bytes.readUInt16LE(end + 10); n > 0; n -= 1) {
    const title = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const from = local + 30 + bytes.readUInt16LE(local + 26);
    files.set(bytes.toString('utf8', at + 46, at + 46 + title), wav(new Uint8Array(bytes.subarray(from, from + bytes.readUInt32LE(at + 20)))));
    at += 46 + title;
  }
  return files;
}

/** Two scenes: drums the bass ducks to, both through effects; then the bass alone. */
async function song(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const lab = window as unknown as Lab;
    lab.saved = [];
    const blobs = new Map<string, Blob>();
    const real = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => { const url = real(blob); blobs.set(url, blob); return url; };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      const blob = blobs.get(this.href);
      if (this.download && blob) lab.saved.push({ name: this.download, blob });
      else click.call(this);
    };
  });
  await openNewProject(page, 'Parts');
  await page.evaluate(async ([bass, drums]) => {
    const { deck, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(240);
    const { project } = await projectBinding.getCurrentProject();
    const first = project.activeSceneId;
    const { sceneId: second } = await projectBinding.createScene('Second');
    const notes = (pitch: number, durationBeats: number) => ({ notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch, velocity: 110, startBeat, durationBeats })) });
    const make = async (plugin: string, scene: string, name: string, role: string, clip: object): Promise<void> => {
      const { id } = await pluginHost.invoke<{ id: string }>(plugin, 'createTrack', [{ name, role }], scene);
      await pluginHost.invoke(plugin, 'writeMidiClip', [id, clip], scene);
    };
    await make(drums, first, 'Kick', 'kick', notes(36, 0.5));
    for (const scene of [first, second]) await make(bass, scene, 'Low', 'bass', notes(45, 1));
    await pluginHost.invoke(bass, 'setPanelBusSidechain', [first, 1, 'hard', 'kicks', '1/4'], first);
    await pluginHost.invoke(bass, 'loadPanelBusFx', [first, 'web-compressor'], first);
    await pluginHost.invoke(drums, 'loadPanelBusFx', [first, 'web-reverb'], first);
  }, [BASS, DRUMS]);
  await startArrangement(page);
}

const saved = async (page: Page): Promise<{ name: string; bytes: Buffer }> => {
  const { name, text } = await page.evaluate(async () => {
    const { name: title, blob } = (window as unknown as Lab).saved.pop()!;
    return new Promise<{ name: string; text: string }>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: title, text: String(reader.result).split(',')[1] });
      reader.readAsDataURL(blob);
    });
  });
  return { name, bytes: Buffer.from(text, 'base64') };
};
const peakDb = (channels: readonly Float32Array[]): number => 20 * Math.log10(channels.reduce((most, x) => x.reduce((a, b) => Math.max(a, Math.abs(b)), most), 0) + 1e-12);
const loudness = ({ channels, rate }: Sound): number => integratedLoudness(kWeightedPower(channels, rate), rate)!;

test('song-export-stems: the stems add up to the Mix, and the master has its loudness @web', async ({ page }) => {
  test.setTimeout(120_000);
  await song(page);
  await page.locator('button[data-testid="arrangement-export"]').click();
  await page.getByTestId('export-stems').check();
  await page.getByTestId('export-song').uncheck();
  await page.getByTestId('export-preset').selectOption('loud');
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-done')).toContainText('Exported 4 files', { timeout: 60_000 });
  await expect(page.getByTestId('export-null-test')).toContainText('pass');
  await expect(page.getByTestId('export-report-lufsI')).toContainText('−9.0 LUFS');

  const { name, bytes } = await saved(page);
  expect(name).toBe('Parts Bounce.zip');
  const files = unzip(bytes);
  const file = (label: string): Sound => files.get(`Parts Bounce/Parts Bounce ${label}.wav`)!;
  expect([...files.keys()].map((path) => path.replace('Parts Bounce/Parts Bounce ', '')).sort()).toEqual(['Bass.wav', 'Drums.wav', 'Master (Loud -9 LUFS, 24-bit).wav', 'Mix.wav']);
  const [mix, bass, drums, master] = [file('Mix'), file('Bass'), file('Drums'), file('Master (Loud -9 LUFS, 24-bit)')];
  for (const { channels } of [bass, drums, master]) expect(channels[0].length).toBe(mix.channels[0].length);
  for (const stem of [bass, drums]) expect(peakDb(stem.channels), 'each stem is heard').toBeGreaterThan(-40);
  const rest = mix.channels.map((sound, c) => sound.map((x, i) => x - bass.channels[c][i] - drums.channels[c][i]));
  expect(peakDb(rest), 'the Mix without its stems').toBeLessThan(-60);
  // The drums play in the first scene only; a reverb rings on, a drum does not.
  const second = drums.channels.map((sound) => sound.subarray(Math.round(6.5 * drums.rate), Math.round(8 * drums.rate)));
  expect(peakDb(second)).toBeLessThan(peakDb(drums.channels) - 40);

  expect(master).toMatchObject({ bits: 24, rate: 48_000 });
  expect(Math.abs(loudness(master) + 9)).toBeLessThan(0.1);
  expect(truePeakDb(master.channels)!).toBeLessThanOrEqual(-0.9);
});

test('song-export-stems: a master alone at 44.1 kHz is one WAV, and Cancel while it is made gives nothing @web', async ({ page }) => {
  test.setTimeout(120_000);
  // The song is done sooner than the dialog asks how it stands. Each of the export's own pauses is made longer until it is cancelled.
  await page.addInitScript(() => {
    const real = MessagePort.prototype.postMessage as (this: MessagePort, ...sent: unknown[]) => void;
    MessagePort.prototype.postMessage = function (this: MessagePort, ...sent: unknown[]): void {
      if ((window as unknown as { hold?: boolean }).hold && sent[0] === null) setTimeout(() => real.apply(this, sent), 150);
      else real.apply(this, sent);
    };
  });
  await song(page);
  await page.locator('button[data-testid="arrangement-export"]').click();
  await page.getByTestId('export-mix').uncheck();
  await page.getByTestId('export-song').uncheck();
  await page.getByTestId('export-samplerate').selectOption('44100');
  await page.getByTestId('export-bitdepth').selectOption('16');
  await page.evaluate(() => Object.assign(window, { hold: true }));
  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-progress')).toContainText(/44\.1 kHz|Mastering/);
  await page.getByTestId('export-cancel').click();
  await expect(page.getByTestId('export-failed')).toContainText('nothing was written');
  await page.evaluate(() => Object.assign(window, { hold: false }));
  await page.getByTestId('export-failed').getByRole('button', { name: 'Back' }).click();
  expect(await page.evaluate(() => (window as unknown as Lab).saved.length)).toBe(0);

  await page.getByTestId('export-start').click();
  await expect(page.getByTestId('export-resampled')).toContainText('48000 → 44100 Hz', { timeout: 60_000 });
  const { name, bytes } = await saved(page);
  expect(name).toBe('Parts Bounce Master (Streaming -14 LUFS, 16-bit, 44.1 kHz).wav');
  const master = wav(new Uint8Array(bytes));
  expect(master).toMatchObject({ bits: 16, rate: 44_100 });
  expect(Math.abs(loudness(master) + 14)).toBeLessThan(0.1);
});
