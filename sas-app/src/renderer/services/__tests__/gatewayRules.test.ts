/**
 * @jest-environment node
 *
 * tests/e2e-web/helpers/gateway-rules.ts, which plays the account's service: what Studio sends is taken, and what the service refuses is not.
 */
import { describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { bridgeBars, bridgeContext, bridgeRequest, TRANSITION_TYPES } from '../../../shared/sasplay/song-bridge';
import { bookendChordsForPair } from '../../../shared/sasplay/transition-book';
import { barLine, checkSongRequest, glyphsLost, planTransition, Refused, type TransitionRequest } from '../../../../tests/e2e-web/helpers/gateway-rules';
import { transition } from '../../../../tests/e2e-web/helpers/pretended-services';

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const verdict = (check: () => unknown): string => {
  try { check(); return 'taken'; } catch (error) { if (error instanceof Refused) return `${error.status} ${error.code}`; throw error; }
};

/** What Studio sends for two scenes of eight bars. */
async function asked(bpm: number, meter: string, gapBars: number, type: (typeof TRANSITION_TYPES)[number] = 'inpaint') {
  const [beats, unit] = meter.split('/').map(Number);
  const bar = (48_000 * 60 * 4 * beats!) / unit! / bpm;
  const at = (bars: number): number => Math.round(bars * bar);
  const side = Int16Array.from({ length: at(19) }, (_, i) => 1 + (i % 999));
  const from = { key: 'F# minor', chords: ['F#:min', 'D:maj7', 'A/C#', 'E:7(b9)'] }, to = { key: 'Bb major', chords: ['Bb:maj', 'G:min7'] };
  // The first scene does not begin with the song, so its bars are rounded from elsewhere than the context's.
  const place = { start: at(3), at: at(11), next: at(11), end: at(19), bar };
  const context = bridgeContext([side, side], place, gapBars);
  const { beforeChords, afterChords } = bookendChordsForPair(from, to, context.bars, place);
  const { contentType, body } = await bridgeRequest(context, {
    type,
    bpm,
    meter,
    keys: { from: from.key, to: to.key },
    chords: [],
    beforeChords,
    afterChords,
  });
  return { headers: { 'content-type': contentType, authorization: 'Bearer somebody' }, body: Buffer.from(body) };
}

describe('a transition that Studio asks for', () => {
  it.each(['4/4', '3/4', '7/8'])('in %s is taken at any tempo and length', async (meter) => {
    const [beats, unit] = meter.split('/').map(Number) as [number, number];
    let tried = 0;
    for (const bpm of [60, 77, 137, 173, 199]) {
      for (const bars of bridgeBars((48_000 * 60 * 4 * beats) / unit / bpm)) {
        const { headers, body } = await asked(bpm, meter, bars, bars > 1 ? 'breakdown' : 'riser');
        expect(`${bpm} BPM, ${bars} bars: ${verdict(() => planTransition(headers, body))}`).toBe(`${bpm} BPM, ${bars} bars: taken`);
        tried += 1;
      }
    }
    expect(tried).toBeGreaterThan(10);
  }, 60_000);

  it('is answered with the silence and one bar on each side, on whole frames', async () => {
    const { headers, body } = await asked(137, '4/4', 2);
    const { answer, context } = transition({ headers: () => headers, postDataBuffer: () => body }, 40);
    const { clip_frames: [from, to], audio_content } = answer as { clip_frames: [number, number]; audio_content: string };
    const line = (bar: number): number => barLine(bar, 137, [4, 4]);
    expect([from, to]).toEqual([line(3), line(7)]);
    const wav = Buffer.from(audio_content, 'base64');
    expect(wav.length).toBe(44 + (to - from) * 4);
    // The bar before is as it was sent, but for its last sample: the hits come after the bar lines.
    expect(wav.subarray(44, 44 + 4000).equals(context.subarray(from * 4, from * 4 + 4000))).toBe(true);
  });

  it('is taken by gateway-rules for both Silence-to-Scene intros and Scene-to-Silence outros with bookend chords', async () => {
    const bar = (48_000 * 60 * 4) / 120;
    const side = Int16Array.from({ length: 16 * bar }, (_, i) => 1 + (i % 999));
    const introCtx = bridgeContext([side, side], { start: 0, at: 0, next: 0, end: 8 * bar, bar, edge: { from: 'silence', to: 'scene' } }, 2);
    const introReq = await bridgeRequest(introCtx, {
      type: 'inpaint',
      bpm: 120,
      meter: '4/4',
      keys: { from: null, to: 'F minor' },
      chords: [],
      afterChords: ['Fm', 'Fm', 'Gb', 'Gb'],
      edge: { from: 'silence', to: 'scene' },
    });
    expect(verdict(() => planTransition({ 'content-type': introReq.contentType, authorization: 'Bearer somebody' }, Buffer.from(introReq.body)))).toBe('taken');

    const outroCtx = bridgeContext([side, side], { start: 0, at: 8 * bar, next: 8 * bar, end: 8 * bar, bar, edge: { from: 'scene', to: 'silence' } }, 4);
    const outroReq = await bridgeRequest(outroCtx, {
      type: 'inpaint',
      bpm: 120,
      meter: '4/4',
      keys: { from: 'Ab major', to: null },
      chords: [],
      beforeChords: ['Ab', 'Ab', 'Eb', 'Fm'],
      edge: { from: 'scene', to: 'silence' },
    });
    expect(verdict(() => planTransition({ 'content-type': outroReq.contentType, authorization: 'Bearer somebody' }, Buffer.from(outroReq.body)))).toBe('taken');
  });
});

describe('a request that the service refuses is refused here', () => {
  /** A request of its own making: two bars of 2/4 around one that is silent, unless `change` says otherwise. */
  function made({ change = {}, wav: ruin = (wav) => wav, frames = 3 * 28_800, noise, headers = {}, body: spoil = (body) => body }: {
    change?: Partial<Record<keyof TransitionRequest | 'more', unknown>>; wav?: (wav: Buffer) => Buffer; frames?: number; noise?: number; headers?: Record<string, string | undefined>; body?: (body: string) => string;
  } = {}): string {
    const wav = Buffer.alloc(44 + frames * 4);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 4, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(192_000, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 4, 40);
    if (noise !== undefined) wav.writeInt16LE(1, 44 + noise * 4 + 2);
    const context = ruin(wav);
    const request = { type: 'drum-fill', bpm: 200, meter: '2/4', key: { from: 'C major', to: 'A minor' }, chords: ['Am7'], bars: { before: 1, gap: 1, after: 1 }, gapFrames: [28_800, 57_600], contextSha256: sha256(context), edge: { from: 'scene', to: 'scene' }, ...change };
    const body = spoil(`--b\r\nContent-Disposition: form-data; name="context"; filename="c.wav"\r\n\r\n${context.toString('latin1')}\r\n--b\r\nContent-Disposition: form-data; name="request"\r\n\r\n${JSON.stringify(request)}\r\n--b--\r\n`);
    return verdict(() => planTransition({ 'content-type': 'multipart/form-data; boundary=b', authorization: 'Bearer somebody', ...headers }, Buffer.from(body, 'latin1')));
  }
  const INVALID = '422 invalid_transition_request', MISMATCH = '422 context_mismatch';

  it('and one without a fault is taken, a frame beside the bar line as well', () => {
    expect(made()).toBe('taken');
    expect(made({ change: { gapFrames: [28_799, 57_601] } })).toBe('taken');
    expect(made({ frames: 3 * 28_800 + 1 })).toBe('taken');
    expect(made({ change: { chords: ['Emin7'] } })).toBe('taken');
    expect(made({ change: { edge: undefined } })).toBe('taken');
    expect(made({ change: { bars: { before: 0, gap: 1, after: 2 }, gapFrames: [0, 28_800], key: { to: 'A minor' }, edge: { from: 'silence' } } })).toBe('taken');
  });

  it.each<[string, Parameters<typeof made>[0], string]>([
    ['nobody signed in', { headers: { authorization: undefined } }, '401 sign_in'],
    ['an empty token', { headers: { authorization: 'Bearer ' } }, '401 sign_in'],
    ['another content type', { headers: { 'content-type': 'application/json' } }, INVALID],
    ['another boundary', { headers: { 'content-type': 'multipart/form-data; boundary=c' } }, INVALID],
    ['a body that is cut off', { body: (body) => body.slice(0, -8) }, INVALID],
    ['a part too many', { body: (body) => body.replace(/--b--\r\n$/, '--b\r\nContent-Disposition: form-data; name="more"\r\n\r\n1\r\n--b--\r\n') }, INVALID],
    ['a field too many', { change: { more: 1 } }, INVALID],
    ['a kind there is not', { change: { type: 'crossfade' } }, INVALID],
    ['a tempo of 59', { change: { bpm: 59 } }, INVALID],
    ['a tempo of 120.5', { change: { bpm: 120.5 } }, INVALID],
    ['a meter of 4/3', { change: { meter: '4/3' } }, INVALID],
    ['no key of a scene', { change: { key: { from: 'C major' } } }, INVALID],
    ['a key with a slash', { change: { key: { from: 'C/D', to: 'A minor' } } }, INVALID],
    ['a chord with a colon', { change: { chords: ['A:min7'] } }, INVALID],
    ['a chord too many', { change: { chords: ['Am', 'C'] } }, INVALID],
    ['a breakdown of one bar', { change: { type: 'breakdown' } }, INVALID],
    ['silence on both sides', { change: { edge: { from: 'silence', to: 'silence' } } }, INVALID],
    ['a scene without a bar', { change: { bars: { before: 0, gap: 1, after: 2 }, gapFrames: [0, 28_800] } }, INVALID],
    ['more than 50 s', { change: { bpm: 60, meter: '16/4', bars: { before: 1, gap: 1, after: 2 } } }, INVALID],
    ['a gap two frames beside the bar line', { change: { gapFrames: [28_802, 57_600] } }, MISMATCH],
    ['a sound two frames too long', { frames: 3 * 28_800 + 2 }, MISMATCH],
    ['a sound in the gap', { noise: 40_000 }, MISMATCH],
    ['the hash of another sound', { change: { contextSha256: sha256('') } }, MISMATCH],
    ['a sound at 44.1 kHz', { wav: (wav) => { wav.writeUInt32LE(44_100, 24); return wav; } }, MISMATCH],
    ['a sound in floating point', { wav: (wav) => { wav.writeUInt16LE(3, 20); return wav; } }, MISMATCH],
    ['a sound that is cut off', { wav: (wav) => wav.subarray(0, -4) }, MISMATCH],
  ])('%s', (_, wish, code) => { expect(made(wish)).toBe(code); });
});

describe('a song that is published', () => {
  const provenance = { model: 'one', prompt: 'two', generatedAt: '2026-12-31T10:00:00Z', sourceOptionSha256: 'a'.repeat(64), approvedBridgeSha256: 'b'.repeat(64) };
  /** One file with one generated sound. */
  function song(record: object, sound = 'sound'): Buffer {
    const manifest = { proposalVersion: 3, requiredFeatures: [], assets: { join: { path: 'join.flac', codec: 'flac', frames: 1, sha256: sha256('sound'), provenance: record } } };
    return Buffer.concat([['manifest.json', JSON.stringify(manifest)], ['join.flac', sound]].map(([name, text]) => {
      const head = Buffer.alloc(30);
      head.writeUInt32LE(0x04034b50, 0); head.writeUInt32LE(Buffer.byteLength(text!), 18); head.writeUInt32LE(Buffer.byteLength(text!), 22); head.writeUInt16LE(name!.length, 26);
      return Buffer.concat([head, Buffer.from(name! + text!)]);
    }).concat(Buffer.alloc(22)));
  }
  const sent = (bytes: Buffer, headers: Record<string, string> = {}): string => verdict(() => checkSongRequest({ authorization: 'Bearer somebody', 'content-type': 'application/vnd.sasplay', ...headers }, bytes));

  it('is taken with how its transition was made', () => {
    expect(sent(song(provenance))).toBe('taken');
    expect(sent(song({ ...provenance, approveGainDb: -3.25 }))).toBe('taken');
  });
  it.each<[string, object]>([
    ['a level turned up', { approveGainDb: 1.5 }], ['a level of 0', { approveGainDb: 0 }], ['three decimals', { approveGainDb: -1.234 }], ['no prompt', { prompt: '' }],
    ['a long prompt', { prompt: 'x'.repeat(4097) }], ['a time with milliseconds', { generatedAt: '2026-12-31T10:00:00.000Z' }], ['a day there is not', { generatedAt: '2026-02-31T10:00:00Z' }],
    ['a hash in capitals', { sourceOptionSha256: 'A'.repeat(64) }], ['a field too many', { kind: 'riser' }],
  ])('is refused with %s', (_, change) => { expect(sent(song({ ...provenance, ...change }))).toBe('422 PROVENANCE_INVALID'); });
  it('is refused for a changed sound and for its headers', () => {
    expect(sent(song(provenance, 'other'))).toBe('422 MEMBER_HASH_MISMATCH');
    expect(sent(song(provenance), { 'content-type': 'application/zip' })).toBe('415 unsupported_media_type');
    expect(sent(song(provenance), { authorization: '' })).toBe('401 sign_in');
    expect(sent(song(provenance), { 'x-song-title': 'a <b>' })).toBe('422 invalid_song_metadata');
    expect(sent(song(provenance), { 'x-song-visibility': 'private' })).toBe('422 invalid_song_metadata');
  });
  it('names each Glyph that the music site would not show as it was made', () => {
    const glyph = { id: 'a', name: 'A', camelotKey: '8A', timeSig: '4/4', collar: 'circular_4_4', energy: 0.5, sparseness: 0.5, intensity: 0.5, chords: [{ symbol: 'Am', tension: 0.3 }], tracks: [{ role: 'kick_core', patchWave: 'saw', patchHashNum: 7, density: 0.5 }] };
    const lost = (...glyphs: object[]): string => glyphsLost(encodeURIComponent(JSON.stringify(glyphs))).join('; ');
    expect(lost(glyph)).toBe('');
    expect(lost(glyph, { ...glyph, camelotKey: '13A' })).toBe('scene 2: camelotKey 13A');
    expect(lost({ ...glyph, tracks: [{ ...glyph.tracks[0], role: 'lead' }] })).toContain('the track lead');
    expect(lost(...Array.from({ length: 33 }, () => ({ camelotKey: '8A' })))).toContain('at most 32');
    expect(glyphsLost('%E0%A4%A')).toEqual(['all: the header cannot be read']);
    expect(() => sent(song(provenance), { 'x-song-glyphs': encodeURIComponent('[{}]') })).toThrow('not its Glyphs');
  });
  it('accepts Runepact 1.x playable archives and refuses unknown required extensions or hash mismatches', () => {
    const v1Archive = (overrideManifest: Record<string, unknown> = {}, audioBody = 'flac-bytes'): Buffer => {
      const digest = sha256(audioBody);
      const manifest = {
        protocolVersion: '1.1.0',
        workId: 'open-work',
        entryNode: 'verse',
        extensionsUsed: ['vendor.future.visuals.v1'],
        nodes: [
          {
            id: 'verse',
            milliBpm: 120000,
            lengthTicks: 3840,
            realizations: [
              {
                kind: 'baked-audio',
                busLayout: 'stereo-master',
                sampleRateHz: 48000,
                assets: [{ assetId: 'clip-verse', uri: 'audio/verse.flac', codec: 'flac', firstSample: 0, frameCount: 48000, sha256: digest, chunkSha256: [digest] }],
              },
            ],
          },
        ],
        edges: [],
        ...overrideManifest,
      };
      return Buffer.concat([['manifest.json', JSON.stringify(manifest)], ['audio/verse.flac', audioBody], ['aux/extra.bin', 'ignored']].map(([name, text]) => {
        const head = Buffer.alloc(30);
        head.writeUInt32LE(0x04034b50, 0); head.writeUInt32LE(Buffer.byteLength(text!), 18); head.writeUInt32LE(Buffer.byteLength(text!), 22); head.writeUInt16LE(name!.length, 26);
        return Buffer.concat([head, Buffer.from(name! + text!)]);
      }).concat(Buffer.alloc(22)));
    };
    expect(sent(v1Archive())).toBe('taken');
    expect(sent(v1Archive({ extensionsRequired: ['future.neural.v2'] }))).toBe('422 UNSUPPORTED_REQUIRED_EXTENSION');
    expect(sent(v1Archive({ protocolVersion: '2.0.0' }))).toBe('422 UNSUPPORTED_PROTOCOL_VERSION');
    expect(sent(v1Archive({ nodes: [{ id: 'verse', realizations: [{ kind: 'baked-audio', assets: [{ assetId: 'c', uri: 'audio/verse.flac', codec: 'flac', firstSample: 0, frameCount: 1, sha256: sha256('flac-bytes'), chunkSha256: ['0'.repeat(64)] }] }] }] }))).toBe('422 CHUNK_HASH_MISMATCH');
    expect(sent(v1Archive({ nodes: [{ id: 'verse', realizations: [{ kind: 'baked-audio', assets: [{ assetId: 'c', uri: 'audio/verse.flac', codec: 'flac', firstSample: 0, frameCount: 1, sha256: '0'.repeat(64) }] }] }] }))).toBe('422 MEMBER_HASH_MISMATCH');
  });
});
