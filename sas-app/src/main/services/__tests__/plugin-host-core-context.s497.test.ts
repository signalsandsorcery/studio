/**
 * @jest-environment node
 *
 * S-497 r2 (red team B3 and S6): the host's OWN implementation is core-aware, so every internal caller reads the
 * core document on a core project: `getMusicalContext` (used by `generateWithLLM`'s context prefix and by
 * `postProcessMidi`'s scale enforcement) and the meter gate (`assertSceneMeterSupported`). Before r2 they fell back to
 * C major, 4/4, 4 bars, no chords, and `enforceScale` snapped a D-major scene's F# to C major.
 * A real PluginHostImpl over the fake core; the legacy engine and the music DB throw if touched.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), resolveBoundProject: jest.fn(() => null) },
}));
jest.mock('../../../shared/paths', () => ({ getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/sas-s497-test-data') }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));

import { PluginHostImpl } from '../plugin-host-impl';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeHostCore } from './fixtures/core-s5-fake-host';
import { IDS } from './fixtures/core-s3-transcripts';
import type { PluginMidiNote } from '../../../shared/types/plugin-sdk.types';

afterEach(() => {
  uninstallFakeCore();
  jest.restoreAllMocks();
});

/** D major: D E F# G A B C#; in C major F# (66) and C# (61) are out of scale. */
const F_SHARP = 66;
const C_SHARP = 61;

function host(scene: string, opts: { supportedTimeSignatures?: string[] | '*' } = {}): PluginHostImpl {
  const h = new PluginHostImpl('sas-bass', { maxTracks: 4, ...opts });
  h._setActiveSceneId(scene);
  return h;
}

describe('the host\'s own musical context on a core project', () => {
  it('is the core scene\'s (key, meter, bars, chords), never the C-major fallback', async () => {
    installFakeCore(new FakeHostCore());
    const chorus = await host(IDS.chorus).getMusicalContext();
    expect(chorus).toEqual(expect.objectContaining({ key: 'D', mode: 'major', bars: 8, timeSignature: '3/4', bpm: 120 }));
    const verse = await host(IDS.verse).getMusicalContext();
    expect(verse.chordProgression.map((c) => c.symbol)).toEqual(['C', 'F', 'G']);
  });

  it('r3: the genre is the scene\'s app.genre meta (S6 core-meta), null when it has none', async () => {
    const fake = new FakeHostCore();
    const chorus = (fake.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]?.scenes.find((x) => x.id === IDS.chorus);
    if (chorus) chorus.meta = { 'app.genre': 'Drum & Bass' };
    installFakeCore(fake);
    await expect(host(IDS.chorus).getMusicalContext()).resolves.toEqual(expect.objectContaining({ genre: 'Drum & Bass', key: 'D' }));
    await expect(host(IDS.verse).getMusicalContext()).resolves.toEqual(expect.objectContaining({ genre: null }));
  });

  it('postProcessMidi({enforceScale}) keeps a D-major scene\'s F# and C# (it snapped them to C major before r2)', async () => {
    installFakeCore(new FakeHostCore());
    const notes: PluginMidiNote[] = [
      { pitch: F_SHARP, startBeat: 0, durationBeats: 1, velocity: 90 },
      { pitch: C_SHARP, startBeat: 1, durationBeats: 1, velocity: 90 },
    ];
    const out = await host(IDS.chorus).postProcessMidi(notes, { enforceScale: true, quantize: false, removeOverlaps: false });
    expect(out.map((n) => n.pitch)).toEqual([F_SHARP, C_SHARP]);
    // the same notes in the C-major verse are snapped out of F# and C#
    const verse = await host(IDS.verse).postProcessMidi(notes, { enforceScale: true, quantize: false, removeOverlaps: false });
    expect(verse.map((n) => n.pitch)).not.toContain(F_SHARP);
    expect(verse.map((n) => n.pitch)).not.toContain(C_SHARP);
  });

  it('the meter gate reads the core scene\'s meter (3/4 chorus refused for a 4/4-only plugin; the verse passes)', async () => {
    installFakeCore(new FakeHostCore());
    await expect(host(IDS.chorus)._assertSceneMeterSupported(IDS.chorus)).rejects.toMatchObject({ code: 'TIME_SIGNATURE_UNSUPPORTED' });
    await expect(host(IDS.verse)._assertSceneMeterSupported(IDS.verse)).resolves.toBeUndefined();
    await expect(host(IDS.chorus, { supportedTimeSignatures: '*' })._assertSceneMeterSupported(IDS.chorus)).resolves.toBeUndefined();
  });
});
