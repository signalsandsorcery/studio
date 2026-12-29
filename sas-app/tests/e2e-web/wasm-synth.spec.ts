import { signIn } from './helpers/live-studio-login';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';
import type { BrowserPluginTrack } from '../../src/renderer/services/browserPluginState';
import { getWebSynthPresetById, WEB_SYNTH_PRESETS } from '../../src/shared/audio/webSynthPresets';

type Workspace = {
  binding: { newProject(data: { name: string }): Promise<{ success: boolean }> };
  trackControl: { setMute(id: string, muted: boolean): Promise<{ success: boolean }> };
  projectBinding: { getTracks(): Promise<{ tracks: BrowserPluginTrack[] }> };
  pluginHost: {
    invoke(plugin: string, method: string, args: string[], scene: string): Promise<{ notes: unknown[] }>;
  };
};

type Probe = {
  taps: Map<string, AnalyserNode>;
  oscillators: number;
};

test('Synth panel renders generated MIDI and shuffled presets through Grimoire WASM @web', async ({ webContext, webLabUrl }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
  const page = await webContext.newPage();
  const sampleRequests: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.includes('/sampler/') && pathname.endsWith('.wav')) sampleRequests.push(pathname);
  });
  // Observe the actual output of each WASM synth node before mixing. Keep the
  // original graph connected so the master reading is independent of the tap.
  await page.addInitScript(() => {
    const probe: Probe = { taps: new Map(), oscillators: 0 };
    Object.assign(window, { synthProbe: probe });
    const oscillator = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {
      probe.oscillators++;
      return oscillator.call(this);
    };
    window.AudioWorkletNode = new Proxy(AudioWorkletNode, {
      construct(target, args) {
        const node = Reflect.construct(target, args) as AudioWorkletNode;
        const opts = args[2]?.processorOptions;
        if (args[1] === 'grimoire-sampler' && opts?.synth?.id && opts.module instanceof WebAssembly.Module &&
            WebAssembly.Module.exports(opts.module).some(e => e.name === 'synth_render')) {
          const tap = node.context.createAnalyser();
          node.connect(tap);
          // The page takes the voice off its outputs to put the track's effects in between; the tap stays.
          const disconnect = node.disconnect.bind(node) as (...from: unknown[]) => void;
          node.disconnect = (...from: unknown[]) => {
            disconnect(...from);
            if (!from.length) node.connect(tap);
          };
          probe.taps.set(opts.synth.id, tap);
        } else if (args[1] === 'wasm-instrument-synth') {
          const tap = node.context.createAnalyser();
          node.connect(tap);
          const disconnect = node.disconnect.bind(node) as (...from: unknown[]) => void;
          node.disconnect = (...from: unknown[]) => {
            disconnect(...from);
            if (!from.length) node.connect(tap);
          };
          probe.taps.set('wasm-instrument-synth', tap);
          if (opts?.presetId) probe.taps.set(String(opts.presetId), tap);
        }
        return node;
      },
    });
  });

  const live = process.env.WEB_STUDIO_LIVE_ENGINE === '1';
  if (live) {
    test.setTimeout(240000);
    await signIn(page, webLabUrl);
  }
  const errors = await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await page.waitForFunction(() => !!window.electronAPI?.binding);
  if (!live) {
    const project = await page.evaluate(() =>
      (window.electronAPI as unknown as Workspace).binding.newProject({ name: 'WASM synth' }));
    expect(project.success).toBe(true);
  }
  await page.getByTestId('contract-description-input').fill('4 bars minor funk 120 bpm');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('chord-beat-0-0')).toHaveText(/^[A-G]/, {timeout:90000});
  const section = page.getByTestId('accordion-section-synths');
  const header = section.locator('[aria-expanded]').first();
  if (await header.getAttribute('aria-expanded') === 'false') await header.click();
  await section.getByRole('button', { name: /^add\b/i }).first().click();
  await section.locator('textarea:visible,input[placeholder*="Describe"]:visible').first()
    .fill('Analog lead, start on the downbeat');
  await section.getByRole('button', { name: /^(create|generate)$/i }).first().click();

  const readTrack = () => page.evaluate(async () => {
    const api = window.electronAPI as unknown as Workspace;
    const { tracks } = await api.projectBinding.getTracks();
    if (tracks.length !== 1 || tracks[0].pluginId !== '@signalsandsorcery/synth-generator') return null;
    const { id, pluginId, meta, sceneId } = tracks[0];
    const { notes } = await api.pluginHost.invoke(pluginId, 'readMidiNotes', [id], sceneId);
    return notes?.length && meta?.presetId ? { id, notes, preset: String(meta.presetId) } : null;
  });
  const checkPlayback = async ({ id, preset }: { id: string; preset: string }) => {
    expect(preset.startsWith('simulacrum:') || Boolean(getWebSynthPresetById(preset))).toBe(true);
    const result = await page.evaluate(async ({ id, preset }) => {
      const { synthProbe, __SAS_BROWSER_AUDIO__: audio } = window as unknown as {
        synthProbe: Probe;
        __SAS_BROWSER_AUDIO__: {
          stop(): void; play(): Promise<{ success: boolean }>; setMuted(v: boolean): void;
          setMetronomeEnabled(v: boolean): void; getLevels(): { left: number; right: number };
        };
      };
      audio.stop();
      audio.setMetronomeEnabled(false);
      audio.setMuted(false);
      const { trackControl } = window.electronAPI as unknown as Workspace;
      if (!(await trackControl.setMute(id, false)).success) throw Error('Track unmute failed');
      const before = synthProbe.oscillators;
      if (!(await audio.play()).success) throw Error('Synth playback failed');
      try {
        const tap = synthProbe.taps.get(preset) ?? synthProbe.taps.get('wasm-instrument-synth');
        const data = new Float32Array(2048);
        let master = 0;
        let voice = 0;
        for (let i = 0; i < 100; i++) {
          await new Promise(resolve => setTimeout(resolve, 20));
          const { left, right } = audio.getLevels();
          master = Math.max(master, left, right);
          tap?.getFloatTimeDomainData(data);
          for (const sample of data) voice = Math.max(voice, Math.abs(sample));
          if (master > 0.0001 && (voice > 0.0001 || !tap)) break;
        }
        return { voice, master, oscillators: synthProbe.oscillators - before };
      } finally {
        audio.stop();
      }
    }, { id, preset });
    expect(result.oscillators, preset + ' must not use Web Audio oscillators').toBe(0);
    for (const [source, peak] of Object.entries({ worklet: result.voice, master: result.master })) {
      expect(Number.isFinite(peak)).toBe(true);
      expect(peak, preset + ' ' + source).toBeGreaterThan(0.0001);
    }
  };
  await expect.poll(readTrack, {timeout:90000}).toBeTruthy();
  // The notes are stored under a default preset first, then the panel picks the track's own. Shuffle unlocks when that
  // is done; read earlier, the test would listen to a preset that never plays.
  await expect(section.getByTestId('sdk-shuffle-button')).toBeEnabled();
  const generated = (await readTrack())!;
  await checkPlayback(generated);
  await section.getByTestId('sdk-shuffle-button').click();
  await expect.poll(async () => {
    const row = await readTrack();
    return !!row && row.preset !== generated.preset;
  }).toBe(true);
  const shuffled = (await readTrack())!;
  expect(shuffled.id).toEqual(generated.id);
  expect(shuffled.notes).toEqual(generated.notes);
  await checkPlayback(shuffled);

  // The picker opens on demand via showInstrumentEditor so it stays out of the accordion footer by default.
  await page.evaluate(async (trackId) => {
    const api = window.electronAPI as unknown as Workspace;
    await api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'showInstrumentEditor', [trackId], '');
  }, generated.id);
  const picker = section.getByTestId('web-synth-preset-select');
  await expect(picker).toBeVisible();
  if (!generated.preset.startsWith('simulacrum:')) {
    for (const { id: preset } of WEB_SYNTH_PRESETS) {
      await picker.selectOption(preset);
      await expect.poll(async () => (await readTrack())?.preset).toBe(preset);
      await checkPlayback({ id: generated.id, preset });
    }
  }
  // Preview has its own output path. Discard the previous tap to ensure only
  // audio from a newly created audition node can satisfy the assertion.
  const previewPreset = await picker.inputValue();
  const beforePreview = await page.evaluate(() => {
    const { synthProbe } = window as unknown as { synthProbe: Probe };
    synthProbe.taps.clear();
    return synthProbe.oscillators;
  });
  await section.getByTestId('web-synth-preset-preview').click();
  await page.waitForFunction(id => {
    const { synthProbe } = window as unknown as { synthProbe: Probe };
    const tap = synthProbe.taps.get(id) ?? synthProbe.taps.get('wasm-instrument-synth');
    if (!tap) return false;
    const samples = new Float32Array(tap.fftSize);
    tap.getFloatTimeDomainData(samples);
    return samples.some(v => Number.isFinite(v) && Math.abs(v) > 0.0001);
  }, previewPreset, { timeout: 5000 });
  expect(await page.evaluate(() => (window as unknown as { synthProbe: Probe }).synthProbe.oscillators))
    .toBe(beforePreview);
  expect(sampleRequests).toEqual([]);
  await errors.assertClean();
});
