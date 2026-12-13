/**
 * Drift guard: the main-process copy of formatConcurrentTracks
 * (src/shared/utils/) must stay IDENTICAL to the SDK original
 * (sas-plugin-sdk/src/utils/) — the chat-agent skill handlers and the
 * plugin panels must render the exact same sibling-track block, or agent-
 * vs-panel generations drift apart. Same strategy as
 * src/shared/transition/__tests__/sdk-parity.test.ts: import BOTH modules
 * and assert byte-identical output on fixtures (plus a raw source-file
 * byte comparison, since the copies are maintained byte-identical).
 */

import * as fs from 'fs';
import * as path from 'path';

// App copy (what plugin-skill-handlers uses).
import { formatConcurrentTracks as appFormat } from '../format-concurrent-tracks';
// SDK original (what the panels use) — relative source import, same pattern
// as the transition parity suite.
import { formatConcurrentTracks as sdkFormat } from '../../../../../sas-plugin-sdk/src/utils/format-concurrent-tracks';

import type { PluginGenerationContext } from '../../types/plugin-sdk.types';

const BASE_CTX: PluginGenerationContext = {
  chordProgression: {
    key: { tonic: 'F#', mode: 'minor' },
    chordsWithTiming: [{ symbol: 'F#m', startQn: 0, endQn: 8 }],
    genre: 'dnb',
  },
  concurrentTracks: [
    {
      trackId: 'eng-bass',
      dbId: 'db-bass',
      name: 'Deep "Sub" Bass',
      role: 'bass',
      presetCategory: null,
      prompt: 'rolling sub',
      originalNoteCount: 2,
      notesByChord: [
        {
          chord: 'F#m',
          chordRangeQn: [0, 8],
          notes: [
            { pitch: 30, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
            { pitch: 37, startBeat: 4, durationBeats: 0.5, velocity: 90, channel: 0 },
          ],
        },
      ],
    },
    {
      trackId: 'eng-cello',
      dbId: 'db-cello',
      name: 'Cello II',
      role: 'strings',
      presetCategory: null,
      pinned: true,
      notesByChord: [
        {
          chord: 'F#m',
          chordRangeQn: [0, 8],
          notes: [{ pitch: 50, startBeat: 2, durationBeats: 2, velocity: 84, channel: 0 }],
        },
      ],
    },
  ],
  truncatedTrackCount: 1,
};

describe('format-concurrent-tracks ↔ SDK parity', () => {
  it('source files are byte-identical', () => {
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../format-concurrent-tracks.ts'),
      'utf8'
    );
    const sdkSrc = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../../../sas-plugin-sdk/src/utils/format-concurrent-tracks.ts'
      ),
      'utf8'
    );
    expect(appSrc).toBe(sdkSrc);
  });

  it('renders identical output on a mixed pinned/ambient fixture', () => {
    expect(appFormat(BASE_CTX)).toBe(sdkFormat(BASE_CTX));
  });

  it('renders pinned tracks FIRST under the REFERENCE header, ambient after', () => {
    const text = appFormat(BASE_CTX);
    const refIdx = text.indexOf('REFERENCE TRACKS (write in counterpoint against these');
    const ambientIdx = text.indexOf('Concurrent tracks in scene (already generated):');
    expect(refIdx).toBeGreaterThanOrEqual(0);
    expect(ambientIdx).toBeGreaterThan(refIdx);
    // Pinned cello renders inside the REFERENCE section, before the ambient header.
    const celloIdx = text.indexOf('role=strings name="Cello II"');
    expect(celloIdx).toBeGreaterThan(refIdx);
    expect(celloIdx).toBeLessThan(ambientIdx);
    // Name quoting escapes embedded quotes.
    expect(text).toContain('name="Deep \\"Sub\\" Bass"');
    // Budget-omission line survives.
    expect(text).toContain('1 additional track omitted');
  });

  it('renders no REFERENCE section when nothing is pinned, and "" when empty', () => {
    const unpinned: PluginGenerationContext = {
      ...BASE_CTX,
      concurrentTracks: BASE_CTX.concurrentTracks.map(t => ({ ...t, pinned: undefined })),
    };
    expect(appFormat(unpinned)).not.toContain('REFERENCE TRACKS');
    expect(appFormat({ ...BASE_CTX, concurrentTracks: [] })).toBe('');
  });
});
