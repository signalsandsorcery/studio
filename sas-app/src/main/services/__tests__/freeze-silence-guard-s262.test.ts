/**
 * S-262 — the freeze silence belt's inputs.
 *
 * 10-05 (platform-one): three Kontakt ensemble voices (with notes) rendered at −100 dBFS during a
 * freeze batch. #591 C: the music-database freeze path that closed those holes is gone (the core
 * freeze is core-track-freeze.ts); what stays is the two readers the arranger's silence verdict
 * shares (arrangement-silence-verdict-s278.test.ts): a notes verdict that never reads a failed or
 * unreadable part as "no notes", and a stem peak that answers null for anything it cannot measure.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';

import { midiDataNotesVerdict, stemPeakDb } from '../track-freeze-service';

const SILENT_DATA_NOTES = '{"notes":[{"pitch":40,"startBeat":0,"durationBeats":1,"velocity":100}]}';

describe('S-262: the freeze silence belt inputs', () => {
  let sandboxDir: string;

  beforeEach(() => {
    sandboxDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'sas-s262-'));
  });

  afterEach(() => {
    fsSync.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('midiDataNotesVerdict reads text and blobs; anything unreadable is unknown', () => {
    expect(midiDataNotesVerdict(SILENT_DATA_NOTES)).toBe('notes');
    expect(midiDataNotesVerdict(Buffer.from('{"notes":[]}'))).toBe('no-notes');
    expect(midiDataNotesVerdict(null)).toBe('unknown');
    expect(midiDataNotesVerdict('')).toBe('unknown');
    expect(midiDataNotesVerdict('not json')).toBe('unknown');
    expect(midiDataNotesVerdict('{"clips":[]}')).toBe('unknown');
  });

  it('a stem that cannot be measured answers null (it is never judged)', async () => {
    expect(await stemPeakDb(path.join(sandboxDir, 'nope.wav'))).toBeNull();
    const junk = path.join(sandboxDir, 'junk.wav');
    fsSync.writeFileSync(junk, Buffer.alloc(64, 3));
    expect(await stemPeakDb(junk)).toBeNull();
  });
});
