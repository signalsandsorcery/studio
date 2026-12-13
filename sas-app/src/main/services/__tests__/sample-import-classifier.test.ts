/**
 * Pure classifier tests — folder→role suggestion, filename tokenization, and
 * sidecar prompt synthesis for user-imported drum packs. No I/O, no DB.
 */

import { describe, it, expect } from '@jest/globals';
import {
  normalizeFolderToken,
  suggestDrumRole,
  suggestInstrumentCategory,
  tokenizeFilename,
  buildDrumSidecarPrompt,
  pitchClassFromName,
  pitchClassToNearest60,
  parseRootNoteFromFilename,
  resolveRootNoteFromChunks,
} from '../sample-import-classifier';
import {
  DRUM_FOLDER_TO_INSTRUMENT,
  INSTRUMENT_CATEGORY_TO_INSTRUMENT,
} from '../../../music-engine/constants/instrument-classification';

const VALID_ROLES = new Set(Object.keys(DRUM_FOLDER_TO_INSTRUMENT));
const VALID_CATEGORIES = new Set(Object.keys(INSTRUMENT_CATEGORY_TO_INSTRUMENT));

describe('normalizeFolderToken', () => {
  it('lowercases and strips all separators, keeping digits', () => {
    expect(normalizeFolderToken('Closed Hi-Hats')).toBe('closedhihats');
    expect(normalizeFolderToken('808_Subs')).toBe('808subs');
    expect(normalizeFolderToken('Open_Hat')).toBe('openhat');
    expect(normalizeFolderToken('  Kicks!! ')).toBe('kicks');
  });

  it('returns empty for a separators-only label', () => {
    expect(normalizeFolderToken('---')).toBe('');
  });
});

describe('suggestDrumRole', () => {
  it('every seed alias resolves to a VALID canonical drum role', () => {
    // Guards against a typo'd alias value drifting from DRUM_FOLDER_TO_INSTRUMENT.
    for (const variant of ['kicks', 'snares', 'claps', 'openhats', 'rides', '808s', 'risers', 'fx']) {
      const { role } = suggestDrumRole(variant);
      expect(role).not.toBeNull();
      expect(VALID_ROLES.has(role as string)).toBe(true);
    }
  });

  it('maps common producer folder names via exact alias', () => {
    expect(suggestDrumRole('Kicks')).toEqual({ role: 'kick', source: 'alias' });
    expect(suggestDrumRole('BD')).toEqual({ role: 'kick', source: 'alias' });
    expect(suggestDrumRole('Claps')).toEqual({ role: 'clap', source: 'alias' });
    expect(suggestDrumRole('CHH')).toEqual({ role: 'hat-closed', source: 'alias' });
    expect(suggestDrumRole('OHH')).toEqual({ role: 'hat-open', source: 'alias' });
    expect(suggestDrumRole('Rimshots')).toEqual({ role: 'snare-rim', source: 'alias' });
    expect(suggestDrumRole('Crashes')).toEqual({ role: 'cymbal-crash', source: 'alias' });
    expect(suggestDrumRole('808s')).toEqual({ role: '808', source: 'alias' });
  });

  it('maps "tambourine" onto the deliberately-misspelled on-disk role "tamborine"', () => {
    expect(suggestDrumRole('Tambourine').role).toBe('tamborine');
    expect(suggestDrumRole('Tambourines').role).toBe('tamborine');
    expect(VALID_ROLES.has('tamborine')).toBe(true);
  });

  it('learned overrides win over the seed table', () => {
    // User previously mapped their "smacks" folder onto claps.
    const learned = { smacks: 'clap' };
    expect(suggestDrumRole('Smacks', learned)).toEqual({ role: 'clap', source: 'learned' });
    // And a learned override can re-point a folder the seed table also knows.
    expect(suggestDrumRole('Kicks', { kicks: '808' })).toEqual({ role: '808', source: 'learned' });
  });

  it('folds an unseen plural to its singular seed entry', () => {
    // "boom" → kick is in the seed; "booms" is not, so plural-fold catches it.
    expect(suggestDrumRole('Booms')).toEqual({ role: 'kick', source: 'plural-fold' });
  });

  it('falls back to a substring scan for decorated folder names', () => {
    expect(suggestDrumRole('Vintage Kicks')).toEqual({ role: 'kick', source: 'substring' });
    expect(suggestDrumRole('AcousticSnareHits').role).toBe('snare-standard');
    expect(suggestDrumRole('deep_808_subs').role).toBe('808');
  });

  it('prefers the longer/most-specific alias in a substring scan', () => {
    // "openhat" must win over the shorter "hat".
    expect(suggestDrumRole('My Open Hat Collection').role).toBe('hat-open');
  });

  it('returns null/none for an unmappable folder', () => {
    expect(suggestDrumRole('Vox Chops')).toEqual({ role: null, source: 'none' });
    expect(suggestDrumRole('')).toEqual({ role: null, source: 'none' });
  });
});

describe('tokenizeFilename', () => {
  it('strips extension, splits separators + camelCase, drops numbers and cruft', () => {
    expect(tokenizeFilename('Vintage_BoomBap_Kick_01.wav')).toEqual([
      'vintage', 'boom', 'bap', 'kick',
    ]);
  });

  it('drops known filename cruft tokens (oneshot, bpm, dry, …)', () => {
    expect(tokenizeFilename('Snare_OneShot_Dry_128BPM.aiff')).toEqual(['snare']);
  });

  it('returns empty for an all-numeric / cruft-only name', () => {
    expect(tokenizeFilename('01_120.wav')).toEqual([]);
  });
});

describe('buildDrumSidecarPrompt', () => {
  it('combines role hints + folder + filename tokens, de-duped, ending in "one shot"', () => {
    const prompt = buildDrumSidecarPrompt('kick', 'Boom Bap Kicks', 'Dusty_Vintage_Kick_03.wav');
    const tokens = prompt.split(' ');
    // Role hint words present.
    expect(tokens).toContain('drum');
    // Folder + filename character words present.
    expect(tokens).toContain('boom');
    expect(tokens).toContain('bap');
    expect(tokens).toContain('dusty');
    expect(tokens).toContain('vintage');
    // "kick" appears exactly once despite being in role-hint, folder, AND filename.
    expect(tokens.filter((t) => t === 'kick')).toHaveLength(1);
    // Ends with the one-shot marker.
    expect(prompt.endsWith('one shot')).toBe(true);
  });

  it('still yields useful tokens for a bare numeric filename via role hints', () => {
    const prompt = buildDrumSidecarPrompt('808', 'Subs', '808_01.wav');
    expect(prompt).toContain('sub');
    expect(prompt).toContain('bass');
    expect(prompt).toContain('808');
  });

  it('falls back to the raw role word when no hint exists', () => {
    const prompt = buildDrumSidecarPrompt('mystery-role', 'Folder', 'file.wav');
    expect(prompt.startsWith('mystery-role')).toBe(true);
    expect(prompt.endsWith('one shot')).toBe(true);
  });
});

describe('suggestInstrumentCategory', () => {
  it('maps common instrument folder names to VALID canonical categories', () => {
    for (const variant of ['Pianos', 'Bass', 'Guitars', 'Pads', 'Strings', 'Vocals', 'Bells']) {
      const { role } = suggestInstrumentCategory(variant);
      expect(role).not.toBeNull();
      expect(VALID_CATEGORIES.has(role as string)).toBe(true);
    }
  });

  it('resolves specific flavors + plural-fold + substring', () => {
    expect(suggestInstrumentCategory('Rhodes').role).toBe('keys');
    expect(suggestInstrumentCategory('Reese Bass').role).toBe('reese-bass');
    expect(suggestInstrumentCategory('Warm Pads').role).toBe('pads');
    expect(suggestInstrumentCategory('Vintage Guitars').role).toBe('guitars');
  });

  it('returns none for an unmappable instrument folder', () => {
    expect(suggestInstrumentCategory('Foley Hits')).toEqual({ role: null, source: 'none' });
  });
});

describe('note helpers', () => {
  it('pitchClassFromName parses letters, sharps, and flats', () => {
    expect(pitchClassFromName('C')).toBe(0);
    expect(pitchClassFromName('F#')).toBe(6);
    expect(pitchClassFromName('Gb')).toBe(6);
    expect(pitchClassFromName('Ab')).toBe(8);
    expect(pitchClassFromName('Bb')).toBe(10);
    expect(pitchClassFromName('Cs')).toBe(1);
    expect(pitchClassFromName('H')).toBeNull();
  });

  it('pitchClassToNearest60 places a pitch class in the octave nearest middle C', () => {
    expect(pitchClassToNearest60(0)).toBe(60); // C → C4
    expect(pitchClassToNearest60(9)).toBe(57); // A → A3 (57 closer than 69)
    expect(pitchClassToNearest60(2)).toBe(62); // D → D4
  });

  it('parseRootNoteFromFilename reads octave-qualified note tokens (C4 = 60)', () => {
    expect(parseRootNoteFromFilename('Piano_C3.wav')).toBe(48);
    expect(parseRootNoteFromFilename('Bass F#2.wav')).toBe(42);
    expect(parseRootNoteFromFilename('Grand_Ab4_soft.wav')).toBe(68);
    expect(parseRootNoteFromFilename('Sub_C-1.wav')).toBe(0);
  });

  it('parseRootNoteFromFilename rejects non-notes and pitch-class-only tokens', () => {
    expect(parseRootNoteFromFilename('808_01.wav')).toBeNull();
    expect(parseRootNoteFromFilename('Cmaj_pad.wav')).toBeNull(); // no octave
    expect(parseRootNoteFromFilename('C418_kick.wav')).toBeNull(); // not a note+octave boundary
    expect(parseRootNoteFromFilename('Grabbed_loop.wav')).toBeNull();
  });

  it('resolveRootNoteFromChunks prioritizes smpl → inst → acid', () => {
    expect(resolveRootNoteFromChunks({ smpl: { midiUnityNote: 60, loops: [] } })).toEqual({
      rootMidi: 60,
      source: 'smpl',
    });
    expect(resolveRootNoteFromChunks({ inst: { unshiftedNote: 48, lowNote: 0, highNote: 127 } })).toEqual({
      rootMidi: 48,
      source: 'inst',
    });
    expect(resolveRootNoteFromChunks({ acid: { oneShot: false, rootNote: 64 } })).toEqual({
      rootMidi: 64,
      source: 'acid',
    });
    // A pure one-shot acid chunk carries no usable root.
    expect(resolveRootNoteFromChunks({ acid: { oneShot: true, rootNote: 0 } })).toBeNull();
    expect(resolveRootNoteFromChunks({})).toBeNull();
  });
});
