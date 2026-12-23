import {
  encodeTrackToSMF,
  sanitizeFilename,
  assignUniqueFilenames,
  type TrackMidiExportInput,
} from '../midi-file-writer';

describe('midi-file-writer', () => {
  describe('sanitizeFilename', () => {
    it('passes through normal names unchanged', () => {
      expect(sanitizeFilename('Bass')).toBe('Bass');
      expect(sanitizeFilename('Lead-01')).toBe('Lead-01');
    });

    it('replaces whitespace with underscores', () => {
      expect(sanitizeFilename('Lead Synth')).toBe('Lead_Synth');
      expect(sanitizeFilename('Track  with   spaces')).toBe('Track_with_spaces');
    });

    it('strips filesystem-invalid chars', () => {
      expect(sanitizeFilename('Bass/Kick')).toBe('BassKick');
      expect(sanitizeFilename('Track<01>')).toBe('Track01');
      expect(sanitizeFilename('a:b|c?d*e"f')).toBe('abcdef');
    });

    it('strips leading dots', () => {
      expect(sanitizeFilename('.hidden')).toBe('hidden');
      expect(sanitizeFilename('...weird')).toBe('weird');
    });

    it('caps length at 200 chars', () => {
      const result = sanitizeFilename('a'.repeat(500));
      expect(result.length).toBe(200);
    });

    it('falls back to "track" for empty/all-stripped input', () => {
      expect(sanitizeFilename('')).toBe('track');
      expect(sanitizeFilename('///')).toBe('track');
      expect(sanitizeFilename('...')).toBe('track');
    });
  });

  describe('assignUniqueFilenames', () => {
    it('returns one .mid per track with no duplicates', () => {
      expect(assignUniqueFilenames(['Bass', 'Lead', 'Pad'])).toEqual([
        'Bass.mid',
        'Lead.mid',
        'Pad.mid',
      ]);
    });

    it('appends _2, _3 suffixes for collisions', () => {
      expect(assignUniqueFilenames(['Bass', 'Bass', 'Bass'])).toEqual([
        'Bass.mid',
        'Bass_2.mid',
        'Bass_3.mid',
      ]);
    });

    it('handles case-insensitive collisions (macOS/Windows)', () => {
      expect(assignUniqueFilenames(['Bass', 'BASS', 'bass'])).toEqual([
        'Bass.mid',
        'BASS_2.mid',
        'bass_3.mid',
      ]);
    });

    it('sanitizes names before checking collision', () => {
      // Both "Bass/Kick" and "Bass:Kick" sanitize to "BassKick"
      expect(assignUniqueFilenames(['Bass/Kick', 'Bass:Kick'])).toEqual([
        'BassKick.mid',
        'BassKick_2.mid',
      ]);
    });

    it('handles empty names with the "track" fallback + collision suffix', () => {
      expect(assignUniqueFilenames(['', '///', 'foo'])).toEqual([
        'track.mid',
        'track_2.mid',
        'foo.mid',
      ]);
    });
  });

  describe('encodeTrackToSMF', () => {
    const baseInput: TrackMidiExportInput = {
      trackName: 'Test',
      bpm: 120,
      clips: [
        {
          startTime: 0,
          endTime: 4,
          notes: [
            { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
            { pitch: 64, startBeat: 1, durationBeats: 0.5, velocity: 80, channel: 0 },
          ],
        },
      ],
    };

    it('produces a Uint8Array beginning with the SMF "MThd" header', () => {
      const bytes = encodeTrackToSMF(baseInput);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.length).toBeGreaterThan(20);
      // SMF files start with "MThd" (0x4D 0x54 0x68 0x64)
      expect(bytes[0]).toBe(0x4d);
      expect(bytes[1]).toBe(0x54);
      expect(bytes[2]).toBe(0x68);
      expect(bytes[3]).toBe(0x64);
    });

    it('contains a track chunk ("MTrk")', () => {
      const bytes = encodeTrackToSMF(baseInput);
      // Look for the "MTrk" marker somewhere after the header
      let found = false;
      for (let i = 0; i < bytes.length - 3; i++) {
        if (
          bytes[i] === 0x4d &&
          bytes[i + 1] === 0x54 &&
          bytes[i + 2] === 0x72 &&
          bytes[i + 3] === 0x6b
        ) {
          found = true;
          break;
        }
      }
      expect(found).toBe(true);
    });

    it('handles empty clips list (writes valid file with no notes)', () => {
      const empty: TrackMidiExportInput = {
        trackName: 'Empty',
        bpm: 120,
        clips: [],
      };
      const bytes = encodeTrackToSMF(empty);
      expect(bytes.length).toBeGreaterThan(0);
      expect(bytes[0]).toBe(0x4d); // M
    });

    it('clamps extreme velocities into valid range', () => {
      const extreme: TrackMidiExportInput = {
        trackName: 'Extreme',
        bpm: 120,
        clips: [
          {
            startTime: 0,
            endTime: 4,
            notes: [
              { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 0, channel: 0 },
              { pitch: 60, startBeat: 1, durationBeats: 1, velocity: 200, channel: 0 },
              { pitch: 60, startBeat: 2, durationBeats: 1, velocity: -10, channel: 0 },
            ],
          },
        ],
      };
      // Should not throw
      expect(() => encodeTrackToSMF(extreme)).not.toThrow();
    });

    it('handles a clip with non-zero startTime offset', () => {
      const offset: TrackMidiExportInput = {
        trackName: 'Offset',
        bpm: 120,
        clips: [
          {
            startTime: 4,
            endTime: 8,
            notes: [
              { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
            ],
          },
        ],
      };
      const bytes = encodeTrackToSMF(offset);
      expect(bytes.length).toBeGreaterThan(0);
    });

    it('produces deterministic output for the same input', () => {
      const a = encodeTrackToSMF(baseInput);
      const b = encodeTrackToSMF(baseInput);
      expect(Array.from(a)).toEqual(Array.from(b));
    });
  });

  describe('encodeTrackToSMF time signature (FF 58)', () => {
    /** Fixed note set for the byte-level pin — do not alter. */
    const pinInput: TrackMidiExportInput = {
      trackName: 'PinTrack',
      bpm: 120,
      clips: [
        {
          startTime: 0,
          endTime: 4,
          notes: [
            { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
            { pitch: 64, startBeat: 1, durationBeats: 0.5, velocity: 80, channel: 1 },
            { pitch: 36, startBeat: 2.5, durationBeats: 1.5, velocity: 127, channel: 9 },
          ],
        },
      ],
    };

    /**
     * Byte-exact output of the pre-timeSignature writer for `pinInput`,
     * recorded BEFORE the FF 58 option was added. Guards the contract that an
     * omitted `timeSignature` produces byte-identical legacy output.
     */
    const LEGACY_PIN_HEX =
      '4d546864000000060000000100804d54726b0000003200ff510307a12000ff030850696e547261636b' +
      '00903c648100803c640091405040814050810099247f814089247f00ff2f00';

    function toHex(bytes: Uint8Array): string {
      return Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }

    /** Returns the 4 payload bytes [nn, dd, cc, bb] of the (single) FF 58 event, or null. */
    function findTimeSigPayload(bytes: Uint8Array): number[] | null {
      for (let i = 0; i < bytes.length - 6; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0x58 && bytes[i + 2] === 0x04) {
          return [bytes[i + 3], bytes[i + 4], bytes[i + 5], bytes[i + 6]];
        }
      }
      return null;
    }

    /**
     * Remove the delta-0 FF 58 event (8 bytes: 00 FF 58 04 nn dd cc bb) and
     * patch the MTrk chunk length down by 8, so a with-meter file can be
     * compared byte-for-byte against the legacy (no-meter) file.
     */
    function stripTimeSigEvent(bytes: Uint8Array): Uint8Array {
      let eventStart = -1;
      for (let i = 1; i < bytes.length - 6; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0x58 && bytes[i + 2] === 0x04) {
          eventStart = i - 1; // include the preceding delta byte (0x00)
          break;
        }
      }
      expect(eventStart).toBeGreaterThan(-1);
      expect(bytes[eventStart]).toBe(0x00); // delta 0
      const out = new Uint8Array(bytes.length - 8);
      out.set(bytes.subarray(0, eventStart), 0);
      out.set(bytes.subarray(eventStart + 8), eventStart);
      // MThd chunk = 14 bytes, then 'MTrk' (4), then the 4-byte big-endian length.
      const lenOffset = 14 + 4;
      const view = new DataView(out.buffer);
      view.setUint32(lenOffset, view.getUint32(lenOffset) - 8);
      return out;
    }

    describe('notes on the first beat', () => {
      const at = (pitch: number, startBeat: number) => ({ pitch, startBeat, durationBeats: 1, velocity: 100, channel: 0 });
      /** Everything after an empty track name, as the file holds it. */
      const events = (notes: ReturnType<typeof at>[]): string =>
        toHex(encodeTrackToSMF({ ...pinInput, trackName: '', clips: [{ startTime: 0, endTime: 4, notes }] })).split('00ff0300')[1];

      it('a chord stays together, in every track, and the end mark is there once, at the end', () => {
        // '8100' is a beat (128 ticks); '00' is the same moment as the event before.
        expect([events([at(60, 0), at(64, 0), at(67, 0)]), events([at(36, 0), at(48, 0)])]).toEqual([
          ['00903c64', '00904064', '00904364', '8100803c64', '00804064', '00804364', '00ff2f00'].join(''),
          ['00902464', '00903064', '8100802464', '00803064', '00ff2f00'].join(''),
        ]);
      });

      it('a note ends before the same pitch begins again, whichever is given first', () => {
        const twice = ['00903c64', '8100803c64', '00903c64', '8100803c64', '00ff2f00'].join('');
        expect([events([at(60, 0), at(60, 1)]), events([at(60, 1), at(60, 0)])]).toEqual([twice, twice]);
      });

      it('tempo, time signature and name stand before the first note, at the start of the track', () => {
        const file = toHex(encodeTrackToSMF({ ...pinInput, timeSignature: '6/8', clips: [{ startTime: 0, endTime: 4, notes: [at(60, 0), at(64, 0)] }] }));
        expect(file.slice(44)).toMatch(/^00ff510307a120(00ff580406030c08)00ff030850696e547261636b00903c6400904064/);
      });
    });

    it('PIN: omitted timeSignature is byte-identical to the pre-meter writer', () => {
      expect(toHex(encodeTrackToSMF(pinInput))).toBe(LEGACY_PIN_HEX);
    });

    it('omitted / undefined timeSignature emits NO FF 58 event', () => {
      expect(findTimeSigPayload(encodeTrackToSMF(pinInput))).toBeNull();
      expect(findTimeSigPayload(encodeTrackToSMF({ ...pinInput, timeSignature: undefined }))).toBeNull();
    });

    it.each([
      ['4/4', [0x04, 0x02, 0x18, 0x08]], // nn=4  dd=log2(4)=2  cc=24 bb=8
      ['3/4', [0x03, 0x02, 0x18, 0x08]], // nn=3  dd=2          cc=24
      ['6/8', [0x06, 0x03, 0x0c, 0x08]], // nn=6  dd=log2(8)=3  cc=12
      ['12/8', [0x0c, 0x03, 0x0c, 0x08]], // nn=12 dd=3         cc=12
    ])('emits FF 58 04 %s → payload %p', (ts, payload) => {
      const bytes = encodeTrackToSMF({ ...pinInput, timeSignature: ts });
      expect(findTimeSigPayload(bytes)).toEqual(payload);
    });

    it('the FF 58 event is the ONLY difference from legacy output (delta-0, tempo track)', () => {
      for (const ts of ['3/4', '6/8', '12/8']) {
        const withMeter = encodeTrackToSMF({ ...pinInput, timeSignature: ts });
        expect(toHex(stripTimeSigEvent(withMeter))).toBe(LEGACY_PIN_HEX);
      }
    });

    it('places the event before the notes (same track as the tempo meta FF 51)', () => {
      const bytes = encodeTrackToSMF({ ...pinInput, timeSignature: '3/4' });
      const hex = toHex(bytes);
      const tempoIdx = hex.indexOf('ff5103');
      const timeSigIdx = hex.indexOf('ff5804');
      const firstNoteOnIdx = hex.indexOf('903c'); // note-on ch0 pitch 60
      expect(tempoIdx).toBeGreaterThan(-1);
      expect(timeSigIdx).toBeGreaterThan(tempoIdx);
      expect(firstNoteOnIdx).toBeGreaterThan(timeSigIdx);
    });

    it('ignores unparseable meters (no event, no throw)', () => {
      for (const bad of ['waltz', '', '4/5', '0/4', '4/4 ']) {
        const bytes = encodeTrackToSMF({ ...pinInput, timeSignature: bad });
        expect(findTimeSigPayload(bytes)).toBeNull();
        expect(toHex(bytes)).toBe(LEGACY_PIN_HEX);
      }
    });
  });
});
