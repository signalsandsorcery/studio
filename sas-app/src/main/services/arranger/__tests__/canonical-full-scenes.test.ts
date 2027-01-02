/**
 * @jest-environment node
 *
 * Canonical full-scene timeline & renderer for interactive Minstrel transitions and `.sasplay` export/publish.
 * Verifies that linear DAW arrangements (e.g. intro fadeInBeats, play.mask layer overrides, outro fadeOutBeats,
 * or repeated scene sections) collapse to 1 canonical full-length section per unique scene and render all active
 * scene-level tracks together via `scene.renderOnly` (`normaliseByRMS: false, peakLimitEnabled: false, bitDepth: 32`),
 * while simple 1-per-scene un-overridden arrangements remain untouched (`fullSceneMode: false`).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { stemSignal, writeFloatWavSync } from './stempack-fixtures';
import { WavReader } from '../wav-stream';
import { joinScenes } from '../player-song-export';
import {
  hasLinearArrangementShaping,
  renderCanonicalFullSceneWavs,
  resolveCanonicalMinstrelTimeline,
  songBalance,
  withGains,
  sceneGainDbOf,
} from '../canonical-full-scenes';
import { _setCoreTransportEngineForTests } from '../../core-arrangement-transport';
import { coreScenes } from '../../core-document';
import { activeCoreDocument } from '../../core-document-runtime';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../__tests__/fixtures/core-s4-fake-core';
import { FakeCoreTransport } from '../../__tests__/fixtures/core-s522-fake-transport';

describe('canonical-full-scenes', () => {
  let tmpDir: string;
  let fake: FakeCoreTransport;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canonical-scenes-'));
    installFakeCore(new FakeCore());
    const doc = activeCoreDocument()!;
    (doc.doc.project as { tempo: number }).tempo = 120;
    for (const { scene } of coreScenes(doc.doc.project)) {
      Object.assign(scene, { meter: { num: 4, den: 4 } });
    }
    fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
    _setCoreTransportEngineForTests(fake);
  });

  afterEach(() => {
    _setCoreTransportEngineForTests(null);
    uninstallFakeCore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('keeps simple 1-per-scene un-overridden arrangements in standard mode (fullSceneMode: false)', () => {
    const target = activeCoreDocument()!;
    const scenes = coreScenes(target.doc.project).map((s) => s.scene);
    const baseTimeline = {
      title: 'Simple Song',
      bpm: 120,
      pickupBars: 0,
      sections: scenes.map((sc, i) => ({
        instanceId: `inst-${i}`,
        label: sc.name,
        lengthBars: sc.lengthBars,
        meter: sc.meter,
        sceneId: sc.id,
      })),
    };
    const plainDoc = {
      instances: Object.fromEntries(scenes.map((sc, i) => [`inst-${i}`, { variantId: `var-${i}` }])),
      variants: Object.fromEntries(scenes.map((sc, i) => [`var-${i}`, { sceneId: sc.id, layers: {} }])),
      sceneGains: {},
    } as unknown as ArrangementDoc;

    expect(hasLinearArrangementShaping(target as never, baseTimeline, plainDoc)).toBe(false);
    const resolved = resolveCanonicalMinstrelTimeline(target as never, baseTimeline, plainDoc);
    expect(resolved.fullSceneMode).toBe(false);
    expect(resolved.timeline).toBe(baseTimeline);

    // Its scenes are made equally loud, unless somebody has set a level for one of them, or there is only one.
    const balanced = (timeline: typeof baseTimeline, sceneGains: unknown): boolean =>
      resolveCanonicalMinstrelTimeline(target as never, timeline, { ...plainDoc, sceneGains } as never).balanceScenes;
    expect(balanced(baseTimeline, {})).toBe(true);
    expect(balanced(baseTimeline, { [scenes[0].id]: { gainDb: -3, source: 'user' } })).toBe(false);
    expect(balanced(baseTimeline, { [scenes[0].id]: { gainDb: -3, source: 'kick-match', match: { basis: 'kick' } } })).toBe(true);
    expect(balanced({ ...baseTimeline, sections: baseTimeline.sections.slice(0, 1) }, {})).toBe(false);
  });

  it('makes the scenes of a song as it is arranged equally loud, and keeps what rings on into the next one', async () => {
    const target = activeCoreDocument()!;
    const meter = { num: 4, den: 4 };
    const sections = ['a', 'b'].map((sceneId) => ({ instanceId: sceneId, label: sceneId, lengthBars: 2, meter, sceneId }));
    const RATE = 48_000, SCENE = 4 * RATE; // two bars at 120 BPM
    /** A tone in its own four seconds, and a faint one for a second after them. */
    const tone = (name: string, from: number, level: number): { sceneId: string; wav: string } => {
      const wav = path.join(tmpDir, `${name}.wav`);
      const sound = new Float32Array(2 * 3 * SCENE).map((_, i) => {
        const at = Math.floor(i / 2) - from;
        return at < 0 || at >= SCENE + RATE ? 0 : Math.sin((2 * Math.PI * 1000 * at) / RATE) * level * (at < SCENE ? 1 : 0.01);
      });
      writeFloatWavSync(wav, sound, 2, RATE);
      return { sceneId: name, wav };
    };
    const made = [tone('a', 0, 0.2), tone('b', SCENE, 0.1)];
    const balance = () => songBalance(target as never, { bpm: 120, pickupBars: 0, sections } as never, []);
    expect(balance().known).toBeUndefined();
    const files = withGains(made, balance().measure(made));
    expect(balance().known).toEqual(new Map(files.map(({ sceneId, gain }) => [sceneId, gain])));
    expect(20 * Math.log10(files[0].gain! / files[1].gain!)).toBeCloseTo(-6, 0);
    const out = path.join(tmpDir, 'joined.wav');
    await joinScenes({ files, cuts: [] }, [{ enter: 'a', start: 0 }, { enter: 'b', start: SCENE }], out, async () => undefined);
    const reader = new WavReader(out);
    const joined = reader.read(0, 3 * SCENE);
    reader.close();
    const loudest = (from: number, frames: number): number => joined.subarray(2 * from, 2 * (from + frames)).reduce((most, v) => Math.max(most, Math.abs(v)), 0);
    expect(20 * Math.log10(loudest(0, SCENE) / loudest(SCENE + RATE, SCENE - RATE))).toBeCloseTo(0, 0);
    expect(loudest(SCENE, RATE) - loudest(SCENE + RATE, RATE)).toBeGreaterThan(0.005 * 0.2 * files[0].gain!);
  });

  it('collapses a 7-section linear arrangement with intro fadeInBeats and play.mask overrides to 1 full canonical section per unique scene', async () => {
    const target = activeCoreDocument()!;
    const scenes = coreScenes(target.doc.project).map((s) => s.scene);
    expect(scenes.length).toBeGreaterThanOrEqual(3);
    const [sFMinor, s140Bass, sAbMajor] = scenes;
    Object.assign(sFMinor, { name: 'F minor', lengthBars: 4, levelDb: 0 });
    Object.assign(s140Bass, { name: '140 bass', lengthBars: 2, levelDb: -3 });
    Object.assign(sAbMajor, { name: 'Ab major', lengthBars: 4, levelDb: 0, tracks: [{ ...sFMinor.tracks[0], id: 'ab-track-1' }] });

    // Mirror signal-to-wub: Section 0 is F minor intro (fadeInBeats: 24, play.mask: '0000...'), followed by repeated sections and an Ab major fade-out outro.
    const linearSections = [
      { instanceId: 'sec-0-intro', label: 'F minor', lengthBars: 4, meter: { num: 4, den: 4 }, sceneId: sFMinor.id },
      { instanceId: 'sec-1', label: '140 bass', lengthBars: 2, meter: { num: 4, den: 4 }, sceneId: s140Bass.id },
      { instanceId: 'sec-2', label: 'F minor', lengthBars: 4, meter: { num: 4, den: 4 }, sceneId: sFMinor.id },
      { instanceId: 'sec-3', label: 'Ab major', lengthBars: 4, meter: { num: 4, den: 4 }, sceneId: sAbMajor.id },
      { instanceId: 'sec-4', label: '140 bass', lengthBars: 2, meter: { num: 4, den: 4 }, sceneId: s140Bass.id },
      { instanceId: 'sec-5', label: 'F minor', lengthBars: 4, meter: { num: 4, den: 4 }, sceneId: sFMinor.id },
      { instanceId: 'sec-6-outro', label: 'Ab major', lengthBars: 4, meter: { num: 4, den: 4 }, sceneId: sAbMajor.id },
    ];
    const linearTimeline = {
      title: 'signal-to-wub',
      bpm: 120,
      pickupBars: 2,
      sections: linearSections,
    };
    const linearDoc = {
      instances: {
        'sec-0-intro': { variantId: 'v-intro' },
        'sec-1': { variantId: 'v-140' },
        'sec-2': { variantId: 'v-fm-full' },
        'sec-3': { variantId: 'v-ab-full' },
        'sec-4': { variantId: 'v-140' },
        'sec-5': { variantId: 'v-fm-full' },
        'sec-6-outro': { variantId: 'v-outro' },
      },
      variants: {
        'v-intro': {
          sceneId: sFMinor.id,
          layers: {
            'layer-1': { fadeInBeats: 24, play: { mask: '0000001111111111' } },
          },
        },
        'v-140': { sceneId: s140Bass.id, layers: {} },
        'v-fm-full': { sceneId: sFMinor.id, layers: {} },
        'v-ab-full': { sceneId: sAbMajor.id, layers: {} },
        'v-outro': {
          sceneId: sAbMajor.id,
          layers: {
            'layer-2': { fadeOutBeats: 31, play: { mask: '1111111111110000' } },
          },
        },
      },
      sceneGains: {
        [sFMinor.id]: { gainDb: 0, source: 'kick-match' },
        [sAbMajor.id]: { gainDb: -6, source: 'kick-match' },
      },
    } as unknown as ArrangementDoc;

    expect(sceneGainDbOf({ gainDb: -10.3 } as never)).toBe(-10.3);
    expect(sceneGainDbOf({ gainDb: -10.3, source: 'kick-match', match: { basis: 'kick' } } as never)).toBe(0);
    expect(sceneGainDbOf({ gainDb: -2.1, source: 'kick-match', match: { basis: 'overall' } } as never)).toBe(-2.1);
    expect(sceneGainDbOf(-3)).toBe(-3);
    expect(sceneGainDbOf(undefined)).toBe(0);

    expect(hasLinearArrangementShaping(target as never, linearTimeline, linearDoc)).toBe(true);
    const resolved = resolveCanonicalMinstrelTimeline(target as never, linearTimeline, linearDoc);
    expect(resolved.fullSceneMode).toBe(true);
    expect(resolved.timeline.pickupBars).toBe(0);
    expect(resolved.timeline.sections.map((s) => ({ sceneId: s.sceneId, lengthBars: s.lengthBars }))).toEqual([
      { sceneId: sFMinor.id, lengthBars: 4 },
      { sceneId: s140Bass.id, lengthBars: 2 },
      { sceneId: sAbMajor.id, lengthBars: 4 },
    ]);

    // Also detects shaping when there are only 3 unique sections (no repeats), if Section 0 has a variant layer override!
    const nonRepeatedWithIntroFade = {
      ...linearTimeline,
      pickupBars: 0,
      sections: [linearSections[0], linearSections[1], linearSections[3]],
    };
    const nonRepeatedDoc = {
      instances: {
        'sec-0-intro': { variantId: 'v-intro' },
        'sec-1': { variantId: 'v-140' },
        'sec-3': { variantId: 'v-ab-full' },
      },
      variants: linearDoc.variants,
    } as unknown as ArrangementDoc;
    expect(hasLinearArrangementShaping(target as never, nonRepeatedWithIntroFade, nonRepeatedDoc)).toBe(true);

    // Mock sceneRenderOnly to produce full-amplitude audio from bar 1 frame 0 (no intro fade-in!)
    const barFrames = 96_000; // 120 BPM, 4/4 @ 48 kHz = 2.0 s/bar
    jest.spyOn(fake, 'sceneRenderOnly').mockImplementation(async (sceneId, options) => {
      const cacheWav = path.join(tmpDir, `raw-${sceneId}.wav`);
      const frames = Math.round(((options?.loopBars ?? 4) * 2 + (options?.endAllowanceSeconds ?? 1)) * 48_000);
      const idx = scenes.findIndex((s) => s.id === sceneId);
      const buf = Float32Array.from({ length: frames * 2 }, (_, i) => stemSignal(idx, i >> 1, i % 2, 0.5));
      // Simulate a third-party VST3 offline init transient emitting NaN / Infinity samples
      if (sceneId === sFMinor.id) {
        buf[10] = Number.NaN;
        buf[11] = Number.POSITIVE_INFINITY;
      }
      writeFloatWavSync(cacheWav, buf, 2, 48_000);
      return { ok: true, data: { success: true, outputPath: cacheWav } };
    });

    const outDir = path.join(tmpDir, 'placed');
    fs.mkdirSync(outDir);
    const rendered = await renderCanonicalFullSceneWavs(target as never, resolved.timeline, {
      folder: outDir,
      sceneGains: resolved.sceneGains,
      tail: false,
      signal: new AbortController().signal,
      say: () => undefined,
    });

    expect(fake.sceneRenderOnly).toHaveBeenCalledTimes(3);
    expect(fake.sceneRenderOnly).toHaveBeenNthCalledWith(
      1,
      sFMinor.id,
      expect.objectContaining({
        loopBars: 4,
        bpm: 120,
        bitDepth: 32,
        normaliseByRMS: false,
        peakLimitEnabled: false,
        restorePluginState: true,
      }),
    );
    expect(rendered.files.map((f) => f.sceneId)).toEqual([sFMinor.id, s140Bass.id, sAbMajor.id]);

    // Verify F minor starts at full strength on bar 1 (frame 0..4000) instead of being silent/faded-in,
    // and 140 bass starts right at bar 4 (4 * barFrames) scaled by -3 dB!
    const r0 = new WavReader(rendered.files[0].wav);
    const r1 = new WavReader(rendered.files[1].wav);
    const r2 = new WavReader(rendered.files[2].wav);
    try {
      const fMinorBar1 = r0.read(0, 2000);
      expect(fMinorBar1.every((v) => Number.isFinite(v))).toBe(true);
      expect(fMinorBar1[10]).toBe(0);
      expect(fMinorBar1[11]).toBe(0);
      const maxBar1 = fMinorBar1.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      expect(maxBar1).toBeGreaterThan(0.45);

      const bassBeforeStart = r1.read(0, 2000);
      expect(bassBeforeStart.every((v) => v === 0)).toBe(true);
      const bassAtStart = r1.read(4 * barFrames, 2000);
      const maxBass = bassAtStart.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      // 0.5 * 10^(-3/20) ~= 0.354
      expect(maxBass).toBeGreaterThan(0.32);
      expect(maxBass).toBeLessThan(0.39);

      // Ab major starts at bar 6 (4 + 2 bars) scaled by sceneGain -6 dB: 0.5 * 10^(-6/20) ~= 0.251
      const abAtStart = r2.read(6 * barFrames, 2000);
      const maxAb = abAtStart.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      expect(maxAb).toBeGreaterThan(0.22);
      expect(maxAb).toBeLessThan(0.28);
    } finally {
      r0.close();
      r1.close();
      r2.close();
    }
  });

  it('ignores legacy isolated-kick sceneGains (basis: kick) and auto-balances unmatched 0 dB scenes to equal BS.1770-4 overall loudness', async () => {
    const target = activeCoreDocument()!;
    const scenes = coreScenes(target.doc.project).map((s) => s.scene);
    const [sFMinor, s140Bass, sAbMajor] = scenes;
    Object.assign(sFMinor, { name: 'F minor', lengthBars: 4, levelDb: 0 });
    Object.assign(s140Bass, { name: '140 bass', lengthBars: 2, levelDb: 0 });
    Object.assign(sAbMajor, { name: 'Ab major', lengthBars: 4, levelDb: 0, tracks: [{ ...sFMinor.tracks[0], id: 'ab-track-2' }] });

    const timeline = {
      title: 'signal-to-wub (copy)',
      bpm: 120,
      pickupBars: 0,
      sections: [
        { instanceId: 'canonical-1', label: 'F minor', lengthBars: 4, meter: { num: 4, den: 4 }, sceneId: sFMinor.id },
        { instanceId: 'canonical-2', label: '140 bass', lengthBars: 2, meter: { num: 4, den: 4 }, sceneId: s140Bass.id },
        { instanceId: 'canonical-3', label: 'Ab major', lengthBars: 4, meter: { num: 4, den: 4 }, sceneId: sAbMajor.id },
      ],
    };

    // Legacy 2026-10-09 isolated-kick sceneGains that previously made 140 bass +13..14 dB too loud
    const legacyKickSceneGains = {
      [sFMinor.id]: { gainDb: -12.0, source: 'kick-match', match: { basis: 'kick' } },
      [s140Bass.id]: { gainDb: 2.9, source: 'kick-match', match: { basis: 'kick' } },
      [sAbMajor.id]: { gainDb: -10.3, source: 'kick-match', match: { basis: 'kick' } },
    };

    // Raw amplitudes differ across scenes (0.70 vs 0.45 vs 0.30 — ~7.4 dB raw spread)
    const rawAmps: Record<string, number> = {
      [sFMinor.id]: 0.70,
      [s140Bass.id]: 0.45,
      [sAbMajor.id]: 0.30,
    };
    jest.spyOn(fake, 'sceneRenderOnly').mockImplementation(async (sceneId, options) => {
      const cacheWav = path.join(tmpDir, `unmatched-${sceneId}.wav`);
      const frames = Math.round(((options?.loopBars ?? 4) * 2 + (options?.endAllowanceSeconds ?? 1)) * 48_000);
      const amp = rawAmps[sceneId] ?? 0.4;
      const buf = Float32Array.from({ length: frames * 2 }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * (i >> 1)) / 48_000));
      writeFloatWavSync(cacheWav, buf, 2, 48_000);
      return { ok: true, data: { success: true, outputPath: cacheWav } };
    });

    const outDir = path.join(tmpDir, 'auto-balanced');
    fs.mkdirSync(outDir);
    const rendered = await renderCanonicalFullSceneWavs(target as never, timeline, {
      folder: outDir,
      sceneGains: legacyKickSceneGains,
      tail: false,
      signal: new AbortController().signal,
      say: () => undefined,
    });

    const barFrames = 96_000;
    const peakAt = (wav: string, startFrame: number): number => {
      const r = new WavReader(wav);
      try {
        const block = r.read(startFrame, 4800);
        return block.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      } finally {
        r.close();
      }
    };
    const pF = peakAt(rendered.files[0].wav, 0);
    const p140 = peakAt(rendered.files[1].wav, 4 * barFrames);
    const pAb = peakAt(rendered.files[2].wav, 6 * barFrames);

    // Instead of 140 bass jumping +14 dB over Ab major, all 3 scenes land within ~1.5 dB of each other!
    const dbSpread = 20 * Math.log10(Math.max(pF, p140, pAb) / Math.min(pF, p140, pAb));
    expect(dbSpread).toBeLessThan(1.6);
  });
});
