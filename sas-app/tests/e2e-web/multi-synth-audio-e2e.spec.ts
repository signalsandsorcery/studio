/**
 * End-to-end real-browser (Google Chrome) UI, WebAudio, Transport, Hot-Swap,
 * Category/Preset CRUD, Reload, Undo/Redo, and Offline Freeze audio proof suite
 * for Surge XT and all five headless WebAssembly synthesizers
 * (`plaits-wasm`, `msfa-dx7-wasm`, `open303-wasm`, `obxf-wasm`, `sfizz-wasm`).
 */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel, SYNTH } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { assertNoErrorBoundary } from './helpers/studio-harness';

const BASS = '@signalsandsorcery/bass-generator';
const PADS = '@signalsandsorcery/pad-generator';

interface SpeakerStats {
  peak: number;
  rms: number;
  zeroCrossings: number;
  nanCount: number;
  contextState: string;
}

/**
 * Installs a zero-distortion tee on AudioNode.prototype.connect so every node routed
 * into BaseAudioContext.destination (both live Transport mixer output AND direct
 * Preview audition output) is also observed by a real-time AnalyserNode.
 */
async function installSpeakerTap(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const tapByCtx = new WeakMap<AudioContext, AnalyserNode>();
    const origConnect = AudioNode.prototype.connect;

    const getTap = (ctx: AudioContext): AnalyserNode => {
      let tap = tapByCtx.get(ctx);
      if (!tap) {
        tap = ctx.createAnalyser();
        tap.fftSize = 2048;
        tapByCtx.set(ctx, tap);
        (window as unknown as { __SAS_SPEAKER_ANALYSER__?: AnalyserNode; __SAS_AUDIO_CTX__?: AudioContext }).__SAS_SPEAKER_ANALYSER__ = tap;
        (window as unknown as { __SAS_AUDIO_CTX__?: AudioContext }).__SAS_AUDIO_CTX__ = ctx;
      }
      return tap;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (AudioNode.prototype as any).connect = function patchedConnect(dest: any, ...rest: any[]) {
      const result = origConnect.apply(this, [dest, ...rest] as unknown as Parameters<typeof origConnect>);
      try {
        if (
          dest &&
          this.context &&
          typeof AudioContext !== 'undefined' &&
          this.context instanceof AudioContext &&
          dest === this.context.destination &&
          !(this instanceof AnalyserNode)
        ) {
          const tap = getTap(this.context);
          origConnect.call(this, tap);
        }
      } catch {
        // Ignore non-standard connect signatures (AudioParam targets)
      }
      return result;
    };
  });
}

/** Samples the real Chrome speaker AnalyserNode over `windowMs` and returns waveform metrics. */
async function sampleSpeakerAudio(page: Page, windowMs = 650): Promise<SpeakerStats> {
  return page.evaluate(async (ms) => {
    const w = window as unknown as {
      __SAS_SPEAKER_ANALYSER__?: AnalyserNode;
      __SAS_AUDIO_CTX__?: AudioContext;
    };
    const steps = Math.max(4, Math.ceil(ms / 40));
    let peak = 0;
    let sumSq = 0;
    let totalSamples = 0;
    let zeroCrossings = 0;
    let nanCount = 0;
    const scratch = new Float32Array(2048);

    for (let s = 0; s < steps; s++) {
      await new Promise((r) => setTimeout(r, 40));
      const tap = w.__SAS_SPEAKER_ANALYSER__;
      if (!tap) continue;
      tap.getFloatTimeDomainData(scratch);
      let prev = scratch[0];
      for (let i = 0; i < scratch.length; i++) {
        const v = scratch[i];
        if (!Number.isFinite(v)) {
          nanCount++;
          continue;
        }
        const a = Math.abs(v);
        if (a > peak) peak = a;
        sumSq += v * v;
        totalSamples++;
        if ((prev <= 0 && v > 0) || (prev >= 0 && v < 0)) {
          zeroCrossings++;
        }
        prev = v;
      }
    }
    return {
      peak,
      rms: totalSamples > 0 ? Math.sqrt(sumSq / totalSamples) : 0,
      zeroCrossings,
      nanCount,
      contextState: w.__SAS_AUDIO_CTX__?.state ?? 'none',
    };
  }, windowMs);
}

/** Samples Master mixer meter + Track meter over `windowMs`. */
async function sampleMixerMeters(
  page: Page,
  pluginId: string,
  trackId: string,
  windowMs = 650,
): Promise<{ masterPeak: number; trackPeak: number }> {
  return page.evaluate(
    async ({ pid, tid, ms }) => {
      const api = window.electronAPI!;
      const steps = Math.max(4, Math.ceil(ms / 40));
      let masterPeak = 0;
      let trackPeak = 0;
      for (let i = 0; i < steps; i++) {
        await new Promise((r) => setTimeout(r, 40));
        const m = await api.masterMonitor.getLevels();
        masterPeak = Math.max(masterPeak, m.peakLeft, m.peakRight);
        const tLevels = (await api.pluginHost.invoke(pid, 'getTrackLevels', [], null)) as Array<{
          trackId?: string;
          id?: string;
          peakDb?: number;
          peak?: number;
          peakLeft?: number;
          peakRight?: number;
          rms?: number;
        }>;
        for (const row of Array.isArray(tLevels) ? tLevels : []) {
          if ((row.trackId ?? row.id) === tid) {
            const fromDb =
              typeof row.peakDb === 'number' && Number.isFinite(row.peakDb) && row.peakDb > -100
                ? Math.pow(10, row.peakDb / 20)
                : 0;
            trackPeak = Math.max(
              trackPeak,
              fromDb,
              row.peak ?? 0,
              row.peakLeft ?? 0,
              row.peakRight ?? 0,
              row.rms ?? 0,
            );
          }
        }
      }
      return { masterPeak, trackPeak };
    },
    { pid: pluginId, tid: trackId, ms: windowMs },
  );
}

async function startPlayback(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.electronAPI!.deck.unmute();
    const res = await window.electronAPI!.deck.play();
    if (!res.success) throw new Error(`deck.play failed: ${res.error ?? 'unknown'}`);
  });
}

async function stopPlayback(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.electronAPI!.deck.stop();
  });
}

async function waitForAllSynthCatalogs(page: Page): Promise<string[]> {
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          const engines = (await window.electronAPI!.pluginHost.invoke(
            '@signalsandsorcery/synth-generator',
            'getBrowserSynthEngines',
            [],
            null,
          )) as Array<{ id: string }>;
          return engines.map((e) => e.id);
        }),
      { timeout: 15000 },
    )
    .toEqual(
      expect.arrayContaining([
        'Surge XT',
        'plaits-wasm',
        'msfa-dx7-wasm',
        'open303-wasm',
        'obxf-wasm',
        'sfizz-wasm',
        'web-synth',
      ]),
    );
  return page.evaluate(async () => {
    const engines = (await window.electronAPI!.pluginHost.invoke(
      '@signalsandsorcery/synth-generator',
      'getBrowserSynthEngines',
      [],
      null,
    )) as Array<{ id: string }>;
    return engines.map((e) => e.id);
  });
}

test.describe('Multi-Synth WebAssembly Real Audio & UI Integration Suite', () => {
  test.setTimeout(180_000);

  test('all 6 Wasm synths + Web Poly Synth produce audible speaker & mixer PCM on UI Preview, Transport Play, Mute, and Stop @web', async ({
    page,
    diagnostics,
  }) => {
    await installSpeakerTap(page);
    const { plugin } = await openNewProject(page, 'All Synths Audio Proof');

    // Set fractional 118 BPM to exercise fractional loop-wrap frame scheduling
    await page.evaluate(async () => {
      await window.electronAPI!.engine.setTempo(118);
    });

    const engines = await waitForAllSynthCatalogs(page);
    expect(engines[0]).toBe('Surge XT');

    // Create a Synth track with dense 16th-note melodic phrases across all 4 bars
    const created = (await plugin<{ id: string }>('createTrack', [{ name: 'Lead Synth', role: 'lead' }])) as {
      id: string;
    };
    const notes = Array.from({ length: 32 }, (_, i) => ({
      pitch: [60, 64, 67, 72][i % 4],
      velocity: 105,
      startBeat: i * 0.5,
      durationBeats: 0.42,
    }));
    await plugin('writeMidiClip', [created.id, { notes }]);

    await openPanel(page, 'synths');
    const synthSection = page.getByTestId('accordion-section-synths');
    const engineSelect = synthSection.getByTestId('web-synth-engine-select');
    const presetSelect = synthSection.getByTestId('web-synth-preset-select');
    const previewBtn = synthSection.getByTestId('web-synth-preset-preview');

    await expect(engineSelect).toBeVisible();
    await expect(engineSelect).toHaveValue('Surge XT');

    const EXPECTED_ENGINES: ReadonlyArray<{ id: string; prefix: string }> = [
      { id: 'Surge XT', prefix: 'surge:' },
      { id: 'plaits-wasm', prefix: 'plaits:' },
      { id: 'msfa-dx7-wasm', prefix: 'msfa:' },
      { id: 'open303-wasm', prefix: 'open303:' },
      { id: 'obxf-wasm', prefix: 'obxf:' },
      { id: 'sfizz-wasm', prefix: 'sfizz:' },
      { id: 'web-synth', prefix: '' },
    ];

    for (const target of EXPECTED_ENGINES) {
      // 1. Switch synth engine via real UI <select>
      if ((await engineSelect.inputValue()) !== target.id) {
        await engineSelect.selectOption(target.id);
      }
      await expect(engineSelect).toHaveValue(target.id);

      const selectedPreset = await presetSelect.inputValue();
      expect(selectedPreset.length, `${target.id} preset selected`).toBeGreaterThan(0);
      if (target.prefix) {
        expect(selectedPreset.startsWith(target.prefix), `${target.id} preset prefix (${selectedPreset})`).toBe(true);
      }

      // 2. Click real UI Preview button and prove non-silent AC waveform at AudioContext.destination
      await previewBtn.click();
      const previewAudio = await sampleSpeakerAudio(page, 700);
      expect(previewAudio.nanCount, `${target.id} preview NaN count`).toBe(0);
      expect(previewAudio.peak, `${target.id} preview speaker peak`).toBeGreaterThan(0.005);
      expect(previewAudio.rms, `${target.id} preview speaker RMS`).toBeGreaterThan(0.0005);
      expect(previewAudio.zeroCrossings, `${target.id} preview AC zero crossings`).toBeGreaterThan(4);

      // Wait for preview tail to finish before Transport Play measurement
      await page.waitForTimeout(1400);

      // 3. Start real Transport Play and prove Master meter + Track meter + Speaker PCM are all audible
      await startPlayback(page);
      const [playAudio, playMeters] = await Promise.all([
        sampleSpeakerAudio(page, 750),
        sampleMixerMeters(page, SYNTH, created.id, 750),
      ]);
      expect(playAudio.contextState, `${target.id} AudioContext running`).toBe('running');
      expect(playAudio.nanCount, `${target.id} transport NaN count`).toBe(0);
      expect(playAudio.peak, `${target.id} transport speaker peak`).toBeGreaterThan(0.005);
      expect(playAudio.rms, `${target.id} transport speaker RMS`).toBeGreaterThan(0.0005);
      expect(playAudio.zeroCrossings, `${target.id} transport AC zero crossings`).toBeGreaterThan(6);
      expect(playMeters.masterPeak, `${target.id} Master monitor peak`).toBeGreaterThan(0.002);
      expect(playMeters.trackPeak, `${target.id} Track meter peak`).toBeGreaterThan(0.002);

      // 4. Mute track while playing -> speaker & master drop to silence; Unmute -> sound returns
      const row = page.locator(`[data-track-id="${created.id}"]`).first();
      await row.getByTestId('sdk-mute-button').click();
      await page.waitForTimeout(250);
      const mutedAudio = await sampleSpeakerAudio(page, 350);
      expect(mutedAudio.rms, `${target.id} muted speaker RMS`).toBeLessThan(0.001);

      await row.getByTestId('sdk-mute-button').click();
      const unmutedAudio = await sampleSpeakerAudio(page, 500);
      expect(unmutedAudio.peak, `${target.id} unmuted speaker peak`).toBeGreaterThan(0.005);

      // 5. Stop transport -> clean silence (zero stuck voices)
      await stopPlayback(page);
      await page.waitForTimeout(350);
      const stoppedAudio = await sampleSpeakerAudio(page, 300);
      expect(stoppedAudio.rms, `${target.id} stopped speaker RMS`).toBeLessThan(0.002);

      console.info(
        `[AUDIO PROOF] ${target.id} (${selectedPreset}) | previewPeak=${previewAudio.peak.toFixed(4)} previewRms=${previewAudio.rms.toFixed(4)} zc=${previewAudio.zeroCrossings} | playPeak=${playAudio.peak.toFixed(4)} playRms=${playAudio.rms.toFixed(4)} master=${playMeters.masterPeak.toFixed(4)} track=${playMeters.trackPeak.toFixed(4)} | mutedRms=${mutedAudio.rms.toFixed(5)} stoppedRms=${stoppedAudio.rms.toFixed(5)} nan=0`,
      );
    }

    await assertNoErrorBoundary(page);
    expect(diagnostics.pageErrors).toEqual([]);
    expect(diagnostics.consoleErrors).toEqual([]);
    expect(diagnostics.httpErrors.filter((e) => e.url.includes('/lab/'))).toEqual([]);
  });

  test('hot-swapping synths, Shuffle, and Piano Roll auditionNote during active 118 BPM playback produces continuous sound with zero errors @web', async ({
    page,
    diagnostics,
  }) => {
    await installSpeakerTap(page);
    const { plugin } = await openNewProject(page, 'Hot Swap Stress');
    await waitForAllSynthCatalogs(page);

    await page.evaluate(async () => {
      await window.electronAPI!.engine.setTempo(118);
    });

    const created = (await plugin<{ id: string }>('createTrack', [{ name: 'Hot Lead', role: 'lead' }])) as {
      id: string;
    };
    const notes = Array.from({ length: 64 }, (_, i) => ({
      pitch: 55 + (i % 12),
      velocity: 100,
      startBeat: i * 0.25,
      durationBeats: 0.22,
    }));
    await plugin('writeMidiClip', [created.id, { notes }]);

    await openPanel(page, 'synths');
    const synthSection = page.getByTestId('accordion-section-synths');
    const engineSelect = synthSection.getByTestId('web-synth-engine-select');
    const presetSelect = synthSection.getByTestId('web-synth-preset-select');
    const shuffleBtn = synthSection.getByTestId('web-synth-preset-shuffle');

    await startPlayback(page);

    for (const engineId of ['plaits-wasm', 'open303-wasm', 'msfa-dx7-wasm', 'obxf-wasm', 'sfizz-wasm', 'Surge XT']) {
      await engineSelect.selectOption(engineId);
      await expect(engineSelect).toHaveValue(engineId);
      const beforeShuffle = await presetSelect.inputValue();

      await shuffleBtn.click();
      await expect.poll(async () => presetSelect.inputValue(), { timeout: 8000 }).not.toBe(beforeShuffle);

      // Verify live playback remains audible right after hot-swap + shuffle (1400ms covers cold Wasm compile + worklet init)
      const liveStats = await sampleSpeakerAudio(page, 1400);
      expect(liveStats.nanCount, `hot-swap ${engineId} NaNs`).toBe(0);
      expect(liveStats.peak, `hot-swap ${engineId} peak`).toBeGreaterThan(0.004);
    }

    await stopPlayback(page);
    await page.waitForTimeout(350);

    // Also verify Piano Roll single-note audition (`auditionNote`) works when stopped on a Wasm synth
    await engineSelect.selectOption('msfa-dx7-wasm');
    await page.evaluate(
      async ({ pid, tid }) => {
        await window.electronAPI!.pluginHost.invoke(pid, 'auditionNote', [tid, 64, 110, 450], null);
      },
      { pid: SYNTH, tid: created.id },
    );
    const noteStats = await sampleSpeakerAudio(page, 500);
    expect(noteStats.nanCount).toBe(0);
    expect(noteStats.peak).toBeGreaterThan(0.005);

    await assertNoErrorBoundary(page);
    expect(diagnostics.pageErrors).toEqual([]);
    expect(diagnostics.consoleErrors).toEqual([]);
  });

  test('multi-track Bass (Open303 legato slide & accent) and Pads (OB-Xf polyphonic chord) render audible sound with role-ordered categories @web', async ({
    page,
    diagnostics,
  }) => {
    await installSpeakerTap(page);
    const { plugin } = await openNewProject(page, 'Bass and Pads Multi-Synth');
    await waitForAllSynthCatalogs(page);

    // Verify role-ordered category priority across Bass and Pad generator hosts
    const roleCategories = await page.evaluate(
      async ({ bassPid, padPid }) => {
        const invoke = window.electronAPI!.pluginHost.invoke;
        const bassCats = (await invoke(bassPid, 'getSynthCategories', ['open303-wasm', 'bass'], null)) as string[];
        const padCats = (await invoke(padPid, 'getSynthCategories', ['obxf-wasm', 'pad'], null)) as string[];
        const bassPresets = (await invoke(
          bassPid,
          'listSynthPresets',
          [{ instrumentId: 'open303-wasm' }],
          null,
        )) as Array<{ id: string }>;
        const padPresets = (await invoke(
          padPid,
          'listSynthPresets',
          [{ instrumentId: 'obxf-wasm' }],
          null,
        )) as Array<{ id: string }>;
        return {
          bassFirstCat: bassCats[0] ?? '',
          padFirstCat: padCats[0] ?? '',
          bassCount: bassPresets.length,
          padCount: padPresets.length,
        };
      },
      { bassPid: BASS, padPid: PADS },
    );
    expect(roleCategories.bassCount).toBeGreaterThanOrEqual(20);
    expect(roleCategories.padCount).toBeGreaterThanOrEqual(40);
    expect(roleCategories.bassFirstCat.length).toBeGreaterThan(0);
    expect(roleCategories.padFirstCat.length).toBeGreaterThan(0);

    // 1. Bass role track -> Open303 Acid Bass with overlapping legato slide + velocity > 100 accent
    const bassTrack = (await plugin<{ id: string }>('createTrack', [{ name: '303 Acid', role: 'bass' }])) as {
      id: string;
    };
    const acidNotes = [
      { pitch: 36, velocity: 95, startBeat: 0, durationBeats: 0.6 },
      { pitch: 48, velocity: 122, startBeat: 0.5, durationBeats: 0.6 },
      { pitch: 39, velocity: 118, startBeat: 1.0, durationBeats: 0.5 },
      { pitch: 36, velocity: 92, startBeat: 1.5, durationBeats: 0.5 },
      { pitch: 43, velocity: 124, startBeat: 2.0, durationBeats: 0.6 },
      { pitch: 46, velocity: 90, startBeat: 2.5, durationBeats: 0.5 },
      { pitch: 36, velocity: 120, startBeat: 3.0, durationBeats: 0.9 },
    ];
    await plugin('writeMidiClip', [bassTrack.id, { notes: acidNotes }]);

    await openPanel(page, 'synths');
    const synthSection = page.getByTestId('accordion-section-synths');
    await synthSection.getByTestId('web-synth-engine-select').selectOption('open303-wasm');
    await expect(synthSection.getByTestId('web-synth-preset-select')).toHaveValue(/^open303:/);

    await startPlayback(page);
    const [bassSpeaker, bassMeters] = await Promise.all([
      sampleSpeakerAudio(page, 800),
      sampleMixerMeters(page, SYNTH, bassTrack.id, 800),
    ]);
    expect(bassSpeaker.nanCount).toBe(0);
    expect(bassSpeaker.peak).toBeGreaterThan(0.01);
    expect(bassMeters.trackPeak).toBeGreaterThan(0.005);
    await stopPlayback(page);

    // Mute Bass track before testing Pads track isolation
    await plugin('setTrackMute', [bassTrack.id, true]);

    // 2. Pad role track -> OB-Xf Analog Polysynth playing a 5-voice Cmin9 chord
    const padTrack = (await plugin<{ id: string }>('createTrack', [{ name: 'Oberheim Pad', role: 'pad' }])) as {
      id: string;
    };
    const chordNotes = [48, 55, 58, 63, 67].map((pitch) => ({
      pitch,
      velocity: 88,
      startBeat: 0,
      durationBeats: 3.8,
    }));
    await plugin('writeMidiClip', [padTrack.id, { notes: chordNotes }]);

    // Select the newly created Oberheim Pad track in the multi-track picker, then select OB-Xf
    const trackSelect = synthSection.getByTestId('web-synth-track-select');
    await expect(trackSelect).toBeVisible();
    await trackSelect.selectOption(padTrack.id);
    await synthSection.getByTestId('web-synth-engine-select').selectOption('obxf-wasm');
    await expect(synthSection.getByTestId('web-synth-preset-select')).toHaveValue(/^obxf:/);

    await startPlayback(page);
    const [padSpeaker, padMeters] = await Promise.all([
      sampleSpeakerAudio(page, 850),
      sampleMixerMeters(page, SYNTH, padTrack.id, 850),
    ]);
    expect(padSpeaker.nanCount).toBe(0);
    expect(padSpeaker.peak).toBeGreaterThan(0.005);
    expect(padMeters.trackPeak).toBeGreaterThan(0.002);
    await stopPlayback(page);

    // 3. Unmute Bass track so both Open303 (Bass) and OB-Xf (Pad) play concurrently on the same mixer!
    await plugin('setTrackMute', [bassTrack.id, false]);
    await startPlayback(page);
    const [duetSpeaker, bassDuet, padDuet] = await Promise.all([
      sampleSpeakerAudio(page, 800),
      sampleMixerMeters(page, SYNTH, bassTrack.id, 800),
      sampleMixerMeters(page, SYNTH, padTrack.id, 800),
    ]);
    expect(duetSpeaker.nanCount).toBe(0);
    expect(duetSpeaker.peak).toBeGreaterThan(0.01);
    expect(bassDuet.trackPeak).toBeGreaterThan(0.005);
    expect(padDuet.trackPeak).toBeGreaterThan(0.002);
    await stopPlayback(page);

    console.info(
      `[DUET PROOF] Open303 bassPeak=${bassDuet.trackPeak.toFixed(4)} + OB-Xf padPeak=${padDuet.trackPeak.toFixed(4)} -> masterSpeakerPeak=${duetSpeaker.peak.toFixed(4)} rms=${duetSpeaker.rms.toFixed(4)}`,
    );

    await assertNoErrorBoundary(page);
    expect(diagnostics.pageErrors).toEqual([]);
    expect(diagnostics.consoleErrors).toEqual([]);
  });

  test('Category filter, Search, Favorites, User Preset CRUD (Save/Rename/Delete), Undo/Redo, and cold reload preserve synth state and audible playback @web', async ({
    page,
    diagnostics,
  }) => {
    await installSpeakerTap(page);
    const { plugin } = await openNewProject(page, 'CRUD and Reload Persistence');
    await waitForAllSynthCatalogs(page);

    const created = (await plugin<{ id: string }>('createTrack', [{ name: 'Synth CRUD', role: 'lead' }])) as {
      id: string;
    };
    await plugin('writeMidiClip', [
      created.id,
      {
        notes: Array.from({ length: 16 }, (_, i) => ({
          pitch: 60 + (i % 4) * 3,
          velocity: 100,
          startBeat: i * 0.5,
          durationBeats: 0.4,
        })),
      },
    ]);

    await openPanel(page, 'synths');
    const section = page.getByTestId('accordion-section-synths');
    const engineSelect = section.getByTestId('web-synth-engine-select');
    const presetSelect = section.getByTestId('web-synth-preset-select');

    // Switch Surge XT -> Plaits and open Category/Preset CRUD Browser
    await engineSelect.selectOption('plaits-wasm');
    await section.getByTestId('web-synth-browser-toggle').click();
    await expect(section.getByTestId('web-synth-category-browser')).toBeVisible();
    await expect(section.getByTestId('web-synth-provenance-bar')).toContainText('MIT');

    // Search filter & Favorite toggle
    const searchInput = section.getByTestId('web-synth-preset-search');
    await searchInput.fill('Brass');
    const firstRowFav = section.locator('[data-testid^="web-synth-fav-"]').first();
    await expect(firstRowFav).toBeVisible();
    await firstRowFav.click();
    await searchInput.fill('');

    await section.getByTestId('web-synth-category-favorites').click();
    await expect(section.locator('[data-testid^="web-synth-row-"]')).toHaveCount(1);
    await section.getByTestId('web-synth-category-all').click();

    // Save custom User Preset
    await section.getByTestId('web-synth-save-name-input').fill('Custom Macro Brass');
    await section.getByTestId('web-synth-save-category-input').fill('Tour Patches');
    await section.getByTestId('web-synth-save-preset-btn').click();
    await expect(section.getByTestId('web-synth-crud-status')).toContainText('Saved "Custom Macro Brass"');

    const savedPresetId = await presetSelect.inputValue();
    expect(savedPresetId.startsWith('user-preset:')).toBe(true);

    // Rename User Preset
    await section.getByTestId('web-synth-category-my-presets').click();
    await section.getByTestId(`web-synth-rename-${savedPresetId}`).click();
    await section.getByTestId('web-synth-rename-input').fill('Custom Macro Brass v2');
    await section.getByTestId('web-synth-rename-save').click();
    await expect(section.getByTestId(`web-synth-row-${savedPresetId}`)).toContainText('Custom Macro Brass v2');

    // Cold reload -> verify project track preset, engine, renamed user preset, and audible playback all survive!
    await page.reload();
    await apiReady(page);
    await waitForAllSynthCatalogs(page);
    await openPanel(page, 'synths');

    const afterReloadSection = page.getByTestId('accordion-section-synths');
    await expect(afterReloadSection.getByTestId('web-synth-engine-select')).toHaveValue('plaits-wasm');
    await expect(afterReloadSection.getByTestId('web-synth-preset-select')).toHaveValue(savedPresetId);
    await expect(afterReloadSection.getByTestId('web-synth-preset-select')).toContainText('Custom Macro Brass v2');

    await startPlayback(page);
    const reloadPlayAudio = await sampleSpeakerAudio(page, 750);
    expect(reloadPlayAudio.nanCount).toBe(0);
    expect(reloadPlayAudio.peak).toBeGreaterThan(0.005);
    await stopPlayback(page);

    // Delete User Preset -> falls back cleanly to factory Plaits preset
    await afterReloadSection.getByTestId('web-synth-browser-toggle').click();
    await afterReloadSection.getByTestId('web-synth-category-my-presets').click();
    await afterReloadSection.getByTestId(`web-synth-delete-${savedPresetId}`).click();
    await expect(afterReloadSection.getByTestId('web-synth-preset-select')).toHaveValue(/^plaits:/);

    // Verify Undo/Redo across engine switch in live browser
    const plaitsFactoryId = await afterReloadSection.getByTestId('web-synth-preset-select').inputValue();
    await afterReloadSection.getByTestId('web-synth-engine-select').selectOption('msfa-dx7-wasm');
    await expect(afterReloadSection.getByTestId('web-synth-preset-select')).toHaveValue(/^msfa:/);

    await page.evaluate(() => window.electronAPI!.undo.undo());
    await expect(afterReloadSection.getByTestId('web-synth-engine-select')).toHaveValue('plaits-wasm');
    await expect(afterReloadSection.getByTestId('web-synth-preset-select')).toHaveValue(plaitsFactoryId);

    await page.evaluate(() => window.electronAPI!.undo.redo());
    await expect(afterReloadSection.getByTestId('web-synth-engine-select')).toHaveValue('msfa-dx7-wasm');

    await assertNoErrorBoundary(page);
    expect(diagnostics.pageErrors).toEqual([]);
    expect(diagnostics.consoleErrors).toEqual([]);
  });

  test('offline Track Freeze renders audible stereo stems with zero errors across all 5 new Wasm synths @web', async ({
    page,
    diagnostics,
  }) => {
    await installSpeakerTap(page);
    const { plugin } = await openNewProject(page, 'Wasm Offline Freeze Proof');
    await waitForAllSynthCatalogs(page);

    // Count looped AudioBufferSourceNode WAV stem starts during frozen playback
    await page.evaluate(() => {
      const probe = { stems: 0 };
      (window as unknown as { __SAS_FREEZE_PROBE__?: { stems: number } }).__SAS_FREEZE_PROBE__ = probe;
      const origStart = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args: Parameters<typeof origStart>): void {
        if (this.buffer && this.loop) probe.stems++;
        origStart.apply(this, args);
      };
    });

    const created = (await plugin<{ id: string }>('createTrack', [{ name: 'Freeze Synth', role: 'keys' }])) as {
      id: string;
    };
    await plugin('writeMidiClip', [
      created.id,
      {
        notes: [
          { pitch: 60, velocity: 100, startBeat: 0, durationBeats: 1.5 },
          { pitch: 64, velocity: 96, startBeat: 0, durationBeats: 1.5 },
          { pitch: 67, velocity: 96, startBeat: 2, durationBeats: 1.5 },
        ],
      },
    ]);

    await openPanel(page, 'synths');
    const section = page.getByTestId('accordion-section-synths');
    const engineSelect = section.getByTestId('web-synth-engine-select');
    const freezeBadge = page
      .locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${created.id}"]`)
      .getByTestId('sdk-track-freeze-badge');

    for (const engineId of ['plaits-wasm', 'open303-wasm', 'msfa-dx7-wasm', 'obxf-wasm', 'sfizz-wasm']) {
      await engineSelect.selectOption(engineId);
      await expect(engineSelect).toHaveValue(engineId);

      // Click the track row's Freeze badge -> renders offline via renderWasmInstrumentOffline into OPFS stereo WAV
      await expect(freezeBadge).toBeVisible();
      await freezeBadge.click();
      await expect
        .poll(
          async () => {
            const st = await plugin<{ frozen?: boolean }>('getTrackFreezeState', [created.id]);
            return Boolean(st?.frozen);
          },
          { timeout: 25000 },
        )
        .toBe(true);

      // Reset stem counter, play the frozen WAV stem through Transport, and prove audible stereo audio!
      await page.evaluate(() => {
        const p = (window as unknown as { __SAS_FREEZE_PROBE__?: { stems: number } }).__SAS_FREEZE_PROBE__;
        if (p) p.stems = 0;
      });
      await startPlayback(page);
      const [frozenSpeaker, frozenMeters] = await Promise.all([
        sampleSpeakerAudio(page, 700),
        sampleMixerMeters(page, SYNTH, created.id, 700),
      ]);
      const stemsPlayed = await page.evaluate(
        () => (window as unknown as { __SAS_FREEZE_PROBE__?: { stems: number } }).__SAS_FREEZE_PROBE__?.stems ?? 0,
      );
      expect(stemsPlayed, `frozen ${engineId} looped WAV stem count`).toBeGreaterThanOrEqual(1);
      expect(frozenSpeaker.nanCount, `frozen ${engineId} NaN count`).toBe(0);
      expect(frozenSpeaker.peak, `frozen ${engineId} speaker peak`).toBeGreaterThan(0.005);
      expect(frozenMeters.masterPeak, `frozen ${engineId} master peak`).toBeGreaterThan(0.002);
      expect(frozenMeters.trackPeak, `frozen ${engineId} track peak`).toBeGreaterThan(0.002);
      await stopPlayback(page);

      console.info(
        `[FREEZE PROOF] ${engineId} | stems=${stemsPlayed} speakerPeak=${frozenSpeaker.peak.toFixed(4)} speakerRms=${frozenSpeaker.rms.toFixed(4)} master=${frozenMeters.masterPeak.toFixed(4)} track=${frozenMeters.trackPeak.toFixed(4)} nan=0`,
      );

      // Second click on freeze badge unfreezes back to live synth before testing the next engine
      await freezeBadge.click();
      await expect
        .poll(
          async () => {
            const st = await plugin<{ frozen?: boolean }>('getTrackFreezeState', [created.id]);
            return Boolean(st?.frozen);
          },
          { timeout: 15000 },
        )
        .toBe(false);
    }

    await assertNoErrorBoundary(page);
    expect(diagnostics.pageErrors).toEqual([]);
    expect(diagnostics.consoleErrors).toEqual([]);
    expect(diagnostics.httpErrors.filter((e) => e.url.includes('/lab/'))).toEqual([]);
  });
});
