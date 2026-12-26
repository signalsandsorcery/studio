/**
 * Drift guard: the maintained copies in `src/shared/transition/` must behave
 * IDENTICALLY to the SDK originals in `sas-plugin-sdk/src/`. The Transition
 * Designer agent tools read/write the same plugin_data metas and build the
 * same volume curves the panels do — behavioral drift here silently breaks
 * pair grouping, used-once exclusion, fade re-apply, and the fader.
 *
 * Strategy: import BOTH the copies and the SDK SOURCES (relative path out of
 * the app rootDir — ts-jest transforms them fine; the SDK modules are pure TS
 * with type-only external imports) and assert behavioral equality on fixtures:
 * byte-identical prompts, deep-equal curve arrays, equal scalar outputs.
 * If either side changes without the other, a fixture diverges and this fails.
 */

// App copies (what main-process code uses).
import * as appCrossfade from '../crossfade-meta';
import * as appFade from '../fade-meta';
import * as appInpaint from '../crossfade-inpaint';

// SDK originals (what the panels use). Relative source imports — the file: dep
// symlink under node_modules also resolves here, but the direct path is
// immune to jest's node_modules transform-ignore rules.
import * as sdkCrossfade from '../../../../../sas-plugin-sdk/src/crossfade-meta';
import * as sdkFade from '../../../../../sas-plugin-sdk/src/fade-meta';
import * as sdkInpaint from '../../../../../sas-plugin-sdk/src/crossfade-inpaint';

import type { PluginMidiNote, TrackSoundSnapshot } from '../../types/plugin-sdk.types';

const MELODIC_NOTES: PluginMidiNote[] = [
  { pitch: 48, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
  { pitch: 55, startBeat: 1.5, durationBeats: 0.5, velocity: 92, channel: 0 },
  { pitch: 60, startBeat: 4, durationBeats: 2.333, velocity: 80, channel: 0 },
  { pitch: 43, startBeat: 7, durationBeats: 1, velocity: 110, channel: 0 },
];

const DRUM_NOTES: PluginMidiNote[] = [
  { pitch: 60, startBeat: 0, durationBeats: 0.25, velocity: 120, channel: 0 },
  { pitch: 60, startBeat: 1, durationBeats: 0.25, velocity: 95, channel: 0 },
  { pitch: 60, startBeat: 2.75, durationBeats: 0.25, velocity: 70, channel: 0 },
];

describe('shared/transition ↔ SDK parity', () => {
  describe('crossfade-inpaint: buildCrossfadeInpaintPrompt', () => {
    test('melodic two-endpoint prompt is byte-identical', () => {
      const input = {
        role: 'bass',
        bars: 4,
        originName: 'Verse Bass',
        targetName: 'Drop Bass',
        originKey: 'G minor',
        targetKey: 'C minor',
        originNotes: MELODIC_NOTES,
        targetNotes: MELODIC_NOTES.slice(0, 2),
      };
      expect(appInpaint.buildCrossfadeInpaintPrompt(input)).toBe(
        sdkInpaint.buildCrossfadeInpaintPrompt(input),
      );
    });

    test('percussive prompt is byte-identical', () => {
      const input = {
        role: 'kicks',
        bars: 2,
        originName: 'Kick A',
        targetName: 'Kick B',
        originKey: null,
        targetKey: 'F major',
        originNotes: DRUM_NOTES,
        targetNotes: DRUM_NOTES,
        percussive: true,
      };
      expect(appInpaint.buildCrossfadeInpaintPrompt(input)).toBe(
        sdkInpaint.buildCrossfadeInpaintPrompt(input),
      );
    });

    test('one-empty-endpoint (fade) prompts are byte-identical both ways', () => {
      const fadeOut = {
        role: 'pads',
        bars: 8,
        originName: 'Pad',
        targetName: 'silence',
        originKey: 'A minor',
        targetKey: null,
        originNotes: MELODIC_NOTES,
        targetNotes: [] as PluginMidiNote[],
      };
      const fadeIn = { ...fadeOut, originName: 'silence', targetName: 'Pad', originNotes: [], targetNotes: MELODIC_NOTES };
      expect(appInpaint.buildCrossfadeInpaintPrompt(fadeOut)).toBe(sdkInpaint.buildCrossfadeInpaintPrompt(fadeOut));
      expect(appInpaint.buildCrossfadeInpaintPrompt(fadeIn)).toBe(sdkInpaint.buildCrossfadeInpaintPrompt(fadeIn));
    });

    test('both-empty prompt is byte-identical', () => {
      const input = {
        role: '',
        bars: 4,
        originName: 'A',
        targetName: 'B',
        originNotes: [] as PluginMidiNote[],
        targetNotes: [] as PluginMidiNote[],
      };
      expect(appInpaint.buildCrossfadeInpaintPrompt(input)).toBe(
        sdkInpaint.buildCrossfadeInpaintPrompt(input),
      );
    });

    test('non-4/4 meter (3/4 & 6/8) bar gloss is byte-identical (SAS-051)', () => {
      const input = {
        role: 'bass',
        bars: 3,
        quarterNotesPerBar: 3,
        originName: 'Waltz Bass',
        targetName: 'Waltz Drop',
        originNotes: MELODIC_NOTES,
        targetNotes: MELODIC_NOTES.slice(0, 2),
      };
      const appOut = appInpaint.buildCrossfadeInpaintPrompt(input);
      expect(appOut).toBe(sdkInpaint.buildCrossfadeInpaintPrompt(input));
      expect(appOut).toContain('Bar 3:');
    });
  });

  describe('crossfade-meta: curves + identity + parsing', () => {
    test('constants match', () => {
      expect(appCrossfade.EQUAL_POWER_GAIN).toBe(sdkCrossfade.EQUAL_POWER_GAIN);
      expect(appCrossfade.FADE_FLOOR_DB).toBe(sdkCrossfade.FADE_FLOOR_DB);
    });

    test('gainToDb matches across the range', () => {
      for (const g of [0, 1e-5, 1e-4, 0.001, 0.1, 0.5, 0.707, 1, 1.5]) {
        expect(appCrossfade.gainToDb(g)).toBe(sdkCrossfade.gainToDb(g));
      }
    });

    test.each([
      [4, 120, 0.5],
      [2, 174, 0.25],
      [8, 98, 0.9],
      [16, 60, 0.02],
      [4, 128, 1], // clamped to 0.98
    ])('buildCrossfadeVolumeCurves(%p bars, %p bpm, slider %p) deep-equals', (bars, bpm, slider) => {
      expect(appCrossfade.buildCrossfadeVolumeCurves(bars, bpm, slider)).toEqual(
        sdkCrossfade.buildCrossfadeVolumeCurves(bars, bpm, slider),
      );
    });

    test('soundIdentity matches for every snapshot kind', () => {
      const snaps: Array<TrackSoundSnapshot | null | undefined> = [
        null,
        undefined,
        { kind: 'preset', state: 'SURGE-STATE-BLOB-xyz', label: 'Warm Keys' },
        { kind: 'sample', samplePath: '/packs/kicks/808.wav', label: '808' },
        {
          kind: 'instrument',
          displayName: 'Cello',
          instrumentId: 'cello-01',
          zones: [],
          label: 'Cello',
        },
      ];
      for (const snap of snaps) {
        // Structurally identical types on both sides — cast through the SDK's own signature.
        expect(appCrossfade.soundIdentity(snap)).toBe(
          sdkCrossfade.soundIdentity(snap as Parameters<typeof sdkCrossfade.soundIdentity>[0]),
        );
      }
    });

    test('hashString matches', () => {
      for (const s of ['', 'a', 'the same blob', 'x'.repeat(5000)]) {
        expect(appCrossfade.hashString(s)).toBe(sdkCrossfade.hashString(s));
      }
    });

    test('parseCrossfadePairs + asCrossfadeMeta produce identical results (incl. half-broken drop)', () => {
      const sceneData: Record<string, unknown> = {
        'track:layer-o:crossfade': {
          groupId: 'layer-o', slot: 'origin', partnerDbId: 'layer-t', sourceTrackDbId: 'src-a',
          sourceSceneId: 'scene-from', sourceName: 'Bass A', soundLabel: 'Sub', sliderPos: 0.3,
        },
        'track:layer-t:crossfade': {
          groupId: 'layer-o', slot: 'target', partnerDbId: 'layer-o', sourceTrackDbId: 'src-b',
          sourceSceneId: 'scene-to', sourceName: 'Bass B', soundLabel: 'Reese', sliderPos: 0.3,
        },
        // Half-broken group (no target) — must be dropped by both sides.
        'track:orphan:crossfade': {
          groupId: 'g-broken', slot: 'origin', partnerDbId: 'gone', sourceTrackDbId: 's',
          sourceSceneId: 'x', sourceName: 'n', soundLabel: 'l', sliderPos: 0.5,
        },
        // Garbage value — must be ignored by both sides.
        'track:junk:crossfade': { nope: true },
        'unrelated:key': 42,
      };
      expect(appCrossfade.parseCrossfadePairs(sceneData)).toEqual(
        sdkCrossfade.parseCrossfadePairs(sceneData),
      );
      const partial = { groupId: 'g', slot: 'origin', partnerDbId: 'p' };
      expect(appCrossfade.asCrossfadeMeta(partial)).toEqual(sdkCrossfade.asCrossfadeMeta(partial));
      expect(appCrossfade.asCrossfadeMeta('nope')).toBe(sdkCrossfade.asCrossfadeMeta('nope'));
    });
  });

  describe('fade-meta: curves + gesture defaulting + parsing', () => {
    test.each([
      [4, 120, 'out', 0.5, 'volume'],
      [4, 120, 'in', 0.5, 'volume'],
      [2, 174, 'out', 0.1, 'volume'],
      [8, 90, 'in', 0.85, 'volume'],
      [4, 128, 'out', 0.5, 'build'],
      [16, 60, 'in', 0.4, 'build'],
    ] as Array<[number, number, 'in' | 'out', number, 'volume' | 'build']>)(
      'buildFadeVolumeCurve(%p, %p, %p, %p, %p) deep-equals',
      (bars, bpm, direction, slider, gesture) => {
        expect(appFade.buildFadeVolumeCurve(bars, bpm, direction, slider, gesture)).toEqual(
          sdkFade.buildFadeVolumeCurve(bars, bpm, direction, slider, gesture),
        );
      },
    );

    test('fade-out volume curve equals the crossfade ORIGIN curve; fade-in equals TARGET (both sides)', () => {
      const curves = appCrossfade.buildCrossfadeVolumeCurves(4, 120, 0.5);
      expect(appFade.buildFadeVolumeCurve(4, 120, 'out', 0.5, 'volume')).toEqual(curves.origin);
      expect(appFade.buildFadeVolumeCurve(4, 120, 'in', 0.5, 'volume')).toEqual(curves.target);
    });

    test('TEXTURAL_ROLES + defaultFadeGesture match', () => {
      expect([...appFade.TEXTURAL_ROLES].sort()).toEqual([...sdkFade.TEXTURAL_ROLES].sort());
      for (const role of ['pads', 'Pad', 'warm pads', 'Atmos_layer', 'bass', 'kicks', 'lead', '', null, undefined, 'string-section', 'drones']) {
        expect(appFade.defaultFadeGesture(role)).toBe(sdkFade.defaultFadeGesture(role));
      }
    });

    test('parseFades + asFadeMeta produce identical results (incl. effect field + junk drop)', () => {
      const sceneData: Record<string, unknown> = {
        'track:f1:fade': {
          direction: 'in', gesture: 'volume', sourceTrackDbId: 's1', sourceSceneId: 'to',
          sourceName: 'Pad', soundLabel: 'Air', sliderPos: 0.6,
        },
        'track:f2:fade': {
          direction: 'out', gesture: 'volume', effect: 'stutter', sourceTrackDbId: 's2',
          sourceSceneId: 'from', sourceName: 'Loop', soundLabel: 'break.wav', sliderPos: 0.5,
        },
        'track:bad:fade': { direction: 'sideways' },
        'track:f1:crossfade': { groupId: 'x', slot: 'origin', partnerDbId: 'y' },
      };
      expect(appFade.parseFades(sceneData)).toEqual(sdkFade.parseFades(sceneData));
      const withUnknownEffect = {
        direction: 'in', gesture: 'build', effect: 'reverse',
        sourceTrackDbId: 's', sourceSceneId: 'x', sourceName: 'n', soundLabel: 'l', sliderPos: 0.5,
      };
      expect(appFade.asFadeMeta(withUnknownEffect)).toEqual(sdkFade.asFadeMeta(withUnknownEffect));
    });

    test('group fade fields narrow identically (groupId / memberIndex / memberLabel)', () => {
      const groupMeta = {
        direction: 'out', gesture: 'volume', sourceTrackDbId: 's1', sourceSceneId: 'from',
        sourceName: 'Verse Bass', soundLabel: 'Deep Sub', sliderPos: 0.35,
        groupId: 'anchor-1', memberIndex: 2, memberLabel: 'low',
      };
      expect(appFade.asFadeMeta(groupMeta)).toEqual(sdkFade.asFadeMeta(groupMeta));
      // Junk group fields drop to undefined identically (old metas unchanged).
      const junkGroup = { ...groupMeta, groupId: 42, memberIndex: 'two', memberLabel: '' };
      expect(appFade.asFadeMeta(junkGroup)).toEqual(sdkFade.asFadeMeta(junkGroup));
      expect(appFade.asFadeMeta(junkGroup)?.groupId).toBeUndefined();
    });

    test('splitFadeEntries partitions and orders identically', () => {
      const mk = (dbId: string, groupId?: string, memberIndex?: number, direction: 'in' | 'out' = 'out') => ({
        dbId,
        meta: appFade.asFadeMeta({
          direction, gesture: 'volume', sourceTrackDbId: `src-${dbId}`, sourceSceneId: 'from',
          sourceName: dbId, soundLabel: 'x', sliderPos: 0.35, groupId, memberIndex,
        })!,
      });
      const entries = [
        mk('solo-1'),
        mk('g1-m2', 'g1', 2),
        mk('g1-m0', 'g1', 0),
        mk('g2-m0', 'g2', 0, 'in'),
        mk('g1-m1', 'g1', 1),
      ];
      const appSplit = appFade.splitFadeEntries(entries);
      const sdkSplit = sdkFade.splitFadeEntries(entries);
      expect(appSplit).toEqual(sdkSplit);
      expect(appSplit.singles.map((e) => e.dbId)).toEqual(['solo-1']);
      const g1 = appSplit.groups.find((g) => g.groupId === 'g1')!;
      expect(g1.members.map((m) => m.dbId)).toEqual(['g1-m0', 'g1-m1', 'g1-m2']);
      expect(g1.direction).toBe('out');
      expect(g1.sliderPos).toBe(0.35);
    });
  });
});
