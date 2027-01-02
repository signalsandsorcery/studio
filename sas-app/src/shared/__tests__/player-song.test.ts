/**
 * The song as the player's file: a small reader of its own decodes it here and plays it from start to end.
 * @jest-environment node
 */
import { createHash } from 'crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { checkSongFile } from '../../../tests/e2e-web/helpers/gateway-rules';
import { encodeFlac } from '../audio/flac';
import { songVisualObjects, storyboardAlongArrangement } from '../sasplay/song-visuals';
import { fitPieces, writePlayerSong, writeRunepactV1PlayerSong, type CharmPolicy, type MeasureScenes, type SongBridges, type SongPiece } from '../sasplay/player-song';

jest.setTimeout(60_000);

const RATE = 48_000;
type Stereo = [number[], number[]];

/** Reads what the encoder may write: constant, plain and fixed blocks, left/right or mid/side, Rice codes. */
function decode(bytes: Uint8Array): Stereo {
  const out: Stereo = [[], []];
  let bit = 42 * 8;
  const take = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i += 1, bit += 1) value = value * 2 + ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1);
    return value;
  };
  const signed = (count: number): number => { const value = take(count); return value >= 2 ** (count - 1) ? value - 2 ** count : value; };
  const channel = (size: number, width: number): number[] => {
    const kind = take(8) >> 1;
    if (kind === 0) return Array<number>(size).fill(signed(width));
    if (kind === 1) return Array.from({ length: size }, () => signed(width));
    const order = kind - 8;
    const samples = Array.from({ length: order }, () => signed(width));
    expect(take(2)).toBe(0);
    const parts = 1 << take(4);
    for (let part = 0; part < parts; part += 1) {
      const k = take(4);
      for (let i = part ? 0 : order; i < size / parts; i += 1) {
        let high = 0;
        while (!take(1)) high += 1;
        const code = high * 2 ** k + take(k);
        const [a = 0, b = 0, c = 0, d = 0] = samples.slice(-4).reverse();
        const guess = [0, a, 2 * a - b, 3 * a - 3 * b + c, 4 * a - 6 * b + 4 * c - d][order];
        samples.push(guess + (code % 2 ? -(code + 1) / 2 : code / 2));
      }
    }
    return samples;
  };
  while (bit < bytes.length * 8) {
    expect(take(16)).toBe(0xfff8);
    const whole = take(4) === 12;
    take(4);
    const joined = take(4) === 10;
    take(4);
    for (let first = take(8), more = first >= 0xf0 ? 3 : first >= 0xe0 ? 2 : first >= 0xc0 ? 1 : 0; more; more -= 1) take(8);
    const size = whole ? 4096 : take(16) + 1;
    take(8);
    const [a, b] = [channel(size, 16), channel(size, joined ? 17 : 16)];
    for (let i = 0; i < size; i += 1) {
      const mid = 2 * a[i] + (b[i] & 1);
      out[0].push(joined ? (mid + b[i]) / 2 : a[i]);
      out[1].push(joined ? (mid - b[i]) / 2 : b[i]);
    }
    bit = Math.ceil(bit / 8) * 8 + 16;
  }
  return out;
}

const md5 = ([left, right]: readonly [ArrayLike<number>, ArrayLike<number>]): string => {
  const pcm = Buffer.alloc(left.length * 4);
  for (let i = 0; i < left.length; i += 1) { pcm.writeInt16LE(left[i], 4 * i); pcm.writeInt16LE(right[i], 4 * i + 2); }
  return createHash('md5').update(pcm).digest('hex');
};
const sound = (frames: number, value: (i: number) => [number, number]): [Int16Array, Int16Array] => {
  const sides: [Int16Array, Int16Array] = [new Int16Array(frames), new Int16Array(frames)];
  for (let i = 0; i < frames; i += 1) [sides[0][i], sides[1][i]] = value(i);
  return sides;
};
let seed = 1;
const random = (): number => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };

describe('FLAC', () => {
  it.each<[string, number, (i: number) => [number, number]]>([
    ['silence', 5000, () => [0, 0]],
    ['the loudest noise', 9000, () => [Math.round((random() - 0.5) * 65535), Math.round((random() - 0.5) * 65535)]],
    ['full scale one way and the other', 4096, (i) => (i & 1 ? [-32768, 32767] : [32767, -32768])],
    ['a tone, nearly the same on both sides', 12_345, (i) => [Math.round(20_000 * Math.sin(i / 20)), Math.round(19_900 * Math.sin(i / 20) + 30 * random())]],
    ['one press in silence', 4097, (i) => (i === 4096 ? [32767, -3] : [0, 1])],
    ['a single frame', 1, () => [5, -5]],
  ])('gives back %s', async (_, frames, value) => {
    const [left, right] = sound(frames, value);
    const { bytes, blocks } = await encodeFlac(left, right);
    const [a, b] = decode(bytes);
    expect(a).toEqual([...left]);
    expect(b).toEqual([...right]);
    expect(Buffer.from(bytes.subarray(26, 42)).toString('hex')).toBe(md5([left, right]));
    expect(blocks).toHaveLength(Math.ceil(frames / 4096));
  });
});

interface End { kind: string; sceneId?: string }
interface Manifest {
  requiredFeatures: string[];
  assets: Record<string, { path: string; frames: number; sha256: string; chunks?: [string, number, number][] }>;
  song: { scenes: Record<string, { asset: string; bpm: number; lengthTicks: number; displayName: string }>; arrangement: { instance: string; scene: string }[] };
  edits: {
    treatments: { from: End; to: End; overlapAsset: string; alternateOverlapAssets?: string[]; sourceTrim: [number, number]; destinationTrim: [number, number] }[];
    artistStay: { localFrames: [number, number]; assetId: string; assetSha256: string; label: string; maxAdditionalPasses: number };
  };
}

/** The files of a ZIP without compression, in their order. */
function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const files = new Map<string, Uint8Array>();
  for (let at = 0; view.getUint32(at, true) === 0x04034b50;) {
    const [size, name] = [view.getUint32(at + 18, true), view.getUint16(at + 26, true)];
    files.set(new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + name)), bytes.subarray(at + 30 + name, at + 30 + name + size));
    at += 30 + name + size;
  }
  return files;
}

const BAR = 2 * RATE;
const beats = (i: number): [number, number] => {
  const beat = (i % (RATE / 2)) / RATE;
  const value = Math.round(12_000 * Math.sin(i / 25) * Math.exp(-12 * beat));
  return [value, Math.round(value * 0.7) + (i % 3)];
};
const inBars = (names: string[], bars = 1): SongPiece[] => names.map((name, i) => ({ name, start: i * bars * BAR, end: (i + 1) * bars * BAR, bar: BAR, meter: { num: 4, den: 4 } }));

/** Each piece is a scene of its own. */
const scenes = (names: string[], bars = 1): SongPiece[] => inBars(names, bars).map((piece) => ({ ...piece, enter: piece.name, leave: piece.name }));

async function written(pieces: SongPiece[], bpm = 120, tail = 5000, change: (channels: ReturnType<typeof sound>) => void = () => undefined, bridges?: SongBridges) {
  const frames = pieces[pieces.length - 1].end;
  const channels = sound(frames + tail, beats);
  change(channels);
  const made = await writePlayerSong({ channels, pieces: [...pieces.slice(0, -1), { ...pieces[pieces.length - 1], end: frames + tail }], frames, bpm, bridges });
  const files = unzip(made.bytes);
  const manifest = JSON.parse(new TextDecoder().decode(files.get('manifest.json'))) as Manifest;
  const pcm = (asset: string): Stereo => decode(files.get(manifest.assets[asset].path)!);
  return { ...made, files, manifest, pcm, channels, frames };
}

/** What a listener hears who presses Play and nothing else, and which sound it comes from. */
function played({ manifest, pcm }: Awaited<ReturnType<typeof written>>): { left: number[]; order: string[]; scenes: Map<string, number> } {
  const { song, edits } = manifest;
  const way = (from?: string, to?: string) => edits.treatments.find((one) => one.from.sceneId === from && one.to.sceneId === to)!;
  const route = [undefined, ...song.arrangement.map(({ scene }) => scene), undefined];
  const left: number[] = [];
  const order: string[] = [];
  const scenes = new Map<string, number>();
  const add = (asset: string, from = 0, to = Infinity): void => {
    order.push(manifest.assets[asset].path);
    for (const value of pcm(asset)[0].slice(from, to)) left.push(value);
  };
  for (let i = 1; i < route.length; i += 1) {
    const [before, now, after] = [route[i - 1], route[i], route[i + 1]];
    add(way(before, now).overlapAsset);
    if (!now) break;
    scenes.set(now, left.length - way(before, now).destinationTrim[1]);
    add(song.scenes[now].asset, way(before, now).destinationTrim[1], way(now, after).sourceTrim[0]);
  }
  return { left, order, scenes };
}

describe('the song in the player', () => {
  it('is the Arranger’s song, sample for sample, but for the two seams of the part a listener can stay on', async () => {
    const song = await written(inBars(['Intro', 'Verse', 'Verse'], 2));
    const { left, scenes } = played(song);
    const { localFrames, assetId } = song.manifest.edits.artistStay;
    const [scene] = Object.entries(song.manifest.song.scenes).find(([, { asset }]) => asset === assetId)!;
    const seams = localFrames.map((frame, i) => scenes.get(scene)! + frame - i);
    const different = left.flatMap((value, i) => (value === (song.channels[0][i] ?? 0) ? [] : [i]));
    expect(left.length).toBeGreaterThanOrEqual(song.channels[0].length);
    expect(different.length).toBeGreaterThan(0);
    expect(different.filter((i) => seams.every((seam) => Math.abs(i - seam) >= 96))).toEqual([]);
    expect(seams.map((seam) => left[seam])).toEqual([0, 0]);
    expect((localFrames[1] - localFrames[0]) % BAR).toBe(0);
  });

  it.each([1, 3, 4])('of %i sections that rings on for 4 seconds: its last scene is no longer than its bars, so that going on from there makes no pause, and the end is heard whole', async (count) => {
    const ring = 4 * 48_000;
    const song = await written(inBars(['A', 'B', 'C', 'D'].slice(0, count), 4), 120, ring);
    const { manifest, channels } = song;
    const rows = Object.values(manifest.song.scenes).map(({ asset }) => manifest.assets[asset].frames);
    expect(new Set(rows).size === 1 || count === 1).toBe(true);
    expect(Math.max(...rows)).toBeLessThan(4 * BAR + 1000);
    const last = manifest.song.arrangement[manifest.song.arrangement.length - 1].scene;
    const from = manifest.edits.treatments.filter((way) => way.from.sceneId === last);
    expect(new Set(from.map(({ sourceTrim: [leave] }) => leave)).size).toBe(1);
    expect(from.map(({ to, overlapAsset }) => [to.sceneId === undefined, manifest.assets[overlapAsset].frames >= ring]).filter(([out, long]) => out !== long)).toEqual([]);
    expect(manifest.requiredFeatures).toContain('generated-entrances-v1');
    const { left } = played(song);
    expect(left.slice(-ring).join() === [...channels[0].subarray(-ring)].join()).toBe(true);
    // A song that stops with its last bar needs no more of a player than before.
    expect((await written(inBars(['A', 'B', 'C']), 120, 0)).manifest.requiredFeatures).not.toContain('generated-entrances-v1');
  });

  it('is stored in the order it is played, each sound with its checksum', async () => {
    const song = await written(inBars(['Intro', 'Verse', 'Outro']));
    const names = [...song.files.keys()];
    const { order } = played(song);
    expect(names[0]).toBe('manifest.json');
    expect(names.slice(1, 1 + order.length)).toEqual(order);
    expect(names).toHaveLength(16);
    for (const { path, sha256 } of Object.values(song.manifest.assets)) expect(createHash('sha256').update(song.files.get(path)!).digest('hex')).toBe(sha256);
    const { assetId, assetSha256, label } = song.manifest.edits.artistStay;
    expect(assetSha256).toBe(song.manifest.assets[assetId].sha256);
    expect(label).toMatch(/^Stay on (Intro|Verse|Outro)$/);
    expect(song.manifest.edits.artistStay.maxAdditionalPasses).toBe(1);
  });

  it('supports optional stayPasses while rejecting invalid values', async () => {
    const pieces = inBars(['Intro', 'Verse', 'Outro']);
    const channels = sound(pieces[pieces.length - 1].end, (i) => [Math.round(5000 * Math.sin(i / 20)), Math.round(5000 * Math.sin(i / 20))]);
    const frames = channels[0].length;
    const custom = await writePlayerSong({ channels, pieces, frames, bpm: 120, stayPasses: 4 });
    expect(custom.scenes).toBe(3);
    await expect(writePlayerSong({ channels, pieces, frames, bpm: 120, stayPasses: 0 })).rejects.toThrow('stayPasses must be a positive integer.');
    await expect(writePlayerSong({ channels, pieces, frames, bpm: 120, stayPasses: 1.5 })).rejects.toThrow('stayPasses must be a positive integer.');
  });

  it('offers to stay on its first scene, though a later one has a quieter seam: a player reads up to there before it starts', async () => {
    const pieces = inBars(['Intro', 'Verse', 'Outro'], 2);
    const hush = (channels: ReturnType<typeof sound>): void => { for (const side of channels) side.fill(0, pieces[1].start, pieces[1].end); };
    expect((await written(pieces, 120, 5000, hush)).manifest.edits.artistStay.label).toBe('Stay on Intro');
  });

  it('has scenes of whole ticks at a tempo that is not a whole number', async () => {
    const { manifest } = await written(inBars(['A', 'B', 'C']), 93.7);
    for (const { asset, bpm, lengthTicks } of Object.values(manifest.song.scenes)) {
      expect(bpm).toBe(94);
      expect(Math.abs(manifest.assets[asset].frames - (lengthTicks * 3000) / bpm)).toBeLessThan(1);
    }
  });

  it('has a way from every scene to every other, from silence and to silence, each with trims at the scenes’ edges', async () => {
    const { manifest, large } = await written(inBars(['A', 'B', 'C', 'D']));
    expect(large).toBe(true);
    expect(manifest.requiredFeatures).toContain('large-archive-v1');
    expect(new Set(manifest.edits.treatments.map(({ from, to }) => `${from.sceneId}>${to.sceneId}`)).size).toBe(20);
    for (const { from, to, overlapAsset, sourceTrim, destinationTrim } of manifest.edits.treatments) {
      const join = manifest.assets[overlapAsset].frames;
      const end = from.sceneId ? manifest.assets[manifest.song.scenes[from.sceneId].asset].frames : 0;
      // The song's own end is longer than what it takes the place of: it rings on.
      if (to.sceneId || from.sceneId !== 'scene-4') expect(sourceTrim).toEqual([from.sceneId ? end - join : 0, end]);
      else expect([sourceTrim, join]).toEqual([[BAR, end], 5000]);
      expect(destinationTrim).toEqual([0, to.sceneId ? join : 0]);
    }
  });

  it('no way between two loud scenes is louder than the louder of them; the song’s own ways are as they were', async () => {
    const { manifest, pcm, channels } = await written(scenes(['Intro', 'Verse', 'Outro']), 120, 5000, (all) => {
      for (const side of all) for (let i = 0; i < side.length; i += 1) side[i] = Math.round(30_000 * Math.sin(i / 60));
    });
    const peak = (sides: Stereo): number => sides.reduce((most, side) => side.reduce((m, value) => Math.max(m, Math.abs(value)), most), 0);
    let jumps = 0;
    for (const { from, to, overlapAsset } of manifest.edits.treatments) {
      if (!from.sceneId || !to.sceneId) continue;
      expect(peak(pcm(overlapAsset))).toBeLessThanOrEqual(30_000);
      if (Number(to.sceneId.slice(6)) !== Number(from.sceneId.slice(6)) + 1) jumps += 1;
      else expect(pcm(overlapAsset)[0]).toEqual([...channels[0].subarray(Number(from.sceneId.slice(6)) * BAR, Number(from.sceneId.slice(6)) * BAR + pcm(overlapAsset)[0].length)]);
    }
    expect(jumps).toBe(4);
  });

  it.each([3, 4])('of %i scenes with a transition: it stands between its two sections, which stay as they are', async (count) => {
    const bridge = { channels: sound(BAR, (i) => [Math.round(9000 * Math.sin(i / 9)), 0]), provenance: { model: 'm', prompt: 'p', generatedAt: '2026-01-02T03:04:05Z', sourceOptionSha256: 'a'.repeat(64), approvedBridgeSha256: 'b'.repeat(64) } };
    const pieces = inBars(['A', 'B', 'C', 'D'].slice(0, count));
    const [plain, song] = [await written(pieces), await written(pieces.map((piece) => ({ ...piece, enter: piece.name, leave: piece.name })), 120, 5000, undefined, new Map([['B>C', bridge]]))];
    const [before, after] = [played(plain).left, played(song).left];
    expect(after).toHaveLength(before.length + BAR);
    // The sections before and after it, but for its 2 ms edges.
    const at = (values: ArrayLike<number>, from: number, to: number): string => Array.from(values).slice(from, to).join();
    expect(at(after, 0, 2 * BAR) === at(before, 0, 2 * BAR)).toBe(true);
    expect(at(after, 3 * BAR + 48, after.length) === at(before, 2 * BAR + 48, before.length)).toBe(true);
    expect(at(after, 2 * BAR + 96, 3 * BAR - 96) === at(bridge.channels[0], 96, BAR - 96)).toBe(true);
    // Where it is from: with its sound, or in a file of its own in a large song.
    const own = song.files.get('provenance.json');
    if (count === 3) {
      expect(own).toBeUndefined();
      expect((song.manifest.assets['scene-2-to-scene-3'] as { provenance?: object }).provenance).toEqual(bridge.provenance);
    } else {
      expect([...song.files.keys()].pop()).toBe('provenance.json');
      expect(JSON.parse(new TextDecoder().decode(own))).toEqual({ version: 1, assets: { 'scene-2-to-scene-3': bridge.provenance } });
      expect((song.manifest as unknown as { provenance: object }).provenance).toEqual({ path: 'provenance.json', bytes: own!.length, sha256: createHash('sha256').update(own!).digest('hex') });
    }
  });

  it('a transition for a way the song does not go is heard when a listener jumps, and a scene that comes again has it once', async () => {
    const bridge = { channels: sound(BAR, (i) => [Math.round(9000 * Math.sin(i / 9)), 0]), provenance: { model: 'm', prompt: 'p', generatedAt: '2026-01-02T03:04:05Z', sourceOptionSha256: 'a'.repeat(64), approvedBridgeSha256: 'b'.repeat(64) } };
    const pieces = scenes(['A', 'B', 'C', 'A2']).map((piece) => (piece.name === 'A2' ? { ...piece, enter: 'A', leave: 'A' } : piece));
    const [plain, song] = [await written(pieces), await written(pieces, 120, 5000, undefined, new Map([['A>C', bridge]]))];
    expect(played(song).left.join() === played(plain).left.join()).toBe(true);
    const ways = song.manifest.edits.treatments.filter(({ overlapAsset }) => song.manifest.assets[overlapAsset].frames > BAR);
    expect(ways.map(({ from, to }) => [from.sceneId, to.sceneId])).toEqual([['scene-1', 'scene-3'], ['scene-4', 'scene-3']]);
    expect(new Set(ways.map(({ overlapAsset }) => overlapAsset)).size).toBe(1);
    const join = song.pcm(ways[0].overlapAsset);
    const [head] = song.pcm(song.manifest.song.scenes['scene-3'].asset);
    expect(join[0].slice(96, BAR - 96).join() === [...bridge.channels[0].subarray(96, BAR - 96)].join()).toBe(true);
    expect(join[0].slice(BAR + 48).join() === head.slice(48, join[0].length - BAR).join()).toBe(true);
    const names = song.files.keys();
    expect(new Set(names).size).toBe(Object.keys(song.manifest.assets).length + 2);
  });

  /** A tone of its own height, a bar long or more. */
  const take = (height: number, bars = 1) => ({ channels: sound(bars * BAR, (i) => [Math.round(9000 * Math.sin(i / height)), 0]), provenance: { model: 'm', prompt: `take ${height}`, generatedAt: '2026-01-02T03:04:05Z', sourceOptionSha256: 'a'.repeat(64), approvedBridgeSha256: height.toString(16).padStart(64, '0') } });

  it('several transitions for one way: the first is where one alone would be, the others stand beside it with the same trims', async () => {
    const pieces = scenes(['A', 'B', 'C']);
    const [one, two, three] = [take(9), take(12, 2), take(15)];
    const alone = await written(pieces, 120, 5000, undefined, new Map([['A>B', [one]]]));
    const song = await written(pieces, 120, 5000, undefined, new Map([['A>B', [one, two, three]]]));
    expect(alone.large).toBe(false);
    expect(alone.manifest.edits.treatments.every((way) => !('alternateOverlapAssets' in way))).toBe(true);
    expect(song.manifest.requiredFeatures).toContain('large-archive-v1');
    // Who knows only the first plays the same song.
    expect(played(song).left.join() === played(alone).left.join()).toBe(true);

    const several = song.manifest.edits.treatments.filter((way) => way.alternateOverlapAssets);
    expect(several).toHaveLength(1);
    const [{ from, to, overlapAsset, alternateOverlapAssets: others = [], destinationTrim: [, over] }] = several;
    expect([from.sceneId, to.sceneId, overlapAsset, others]).toEqual(['scene-1', 'scene-2', 'scene-1-to-scene-2', ['scene-1-to-scene-2-2', 'scene-1-to-scene-2-3']]);
    const [head] = song.pcm(song.manifest.song.scenes['scene-2'].asset);
    for (const [index, { channels }] of [one, two, three].entries()) {
      const [left] = song.pcm([overlapAsset, ...others][index]);
      const length = channels[0].length;
      expect(left).toHaveLength(length + over);
      expect(left.slice(96, length - 96).join() === [...channels[0].subarray(96, length - 96)].join()).toBe(true);
      // Each ends with the same part of the next scene, whose trim skips it.
      expect(left.slice(length + 48).join() === head.slice(48, over).join()).toBe(true);
    }
    for (const name of others) {
      const { path, sha256, chunks } = song.manifest.assets[name];
      expect(createHash('sha256').update(song.files.get(path)!).digest('hex')).toBe(sha256);
      expect(chunks!.length).toBeGreaterThan(0);
    }
    expect(JSON.parse(new TextDecoder().decode(song.files.get('provenance.json')))).toEqual({ version: 1, assets: { [overlapAsset]: one.provenance, [others[0]]: two.provenance, [others[1]]: three.provenance } });
    // Any of them may be the first that is heard, so all come before the scene they lead into.
    const order = [...song.files.keys()];
    expect(order.slice(3, 7)).toEqual([...[overlapAsset, ...others].map((name) => song.manifest.assets[name].path), song.manifest.assets['clip-scene-2'].path]);
    expect(checkSongFile(Buffer.from(song.bytes)).edits?.treatments).toHaveLength(12);
  });

  it('an intro and an outro can be several, too: silence has nothing for their trims to skip', async () => {
    const [one, two, three] = [take(9), take(12, 2), take(15)];
    const { manifest, bytes, pcm } = await written(scenes(['A', 'B', 'C']), 120, 5000, undefined, new Map([['SILENCE>A', [one, two]], ['C>SILENCE', [three, one]]]));
    const several = manifest.edits.treatments.filter((way) => way.alternateOverlapAssets);
    expect(several.map(({ from, to, overlapAsset, alternateOverlapAssets }) => [from.sceneId, to.sceneId, overlapAsset, alternateOverlapAssets])).toEqual([
      [undefined, 'scene-1', 'silence-to-scene-1', ['silence-to-scene-1-2']], ['scene-3', undefined, 'scene-3-to-silence', ['scene-3-to-silence-2']],
    ]);
    expect(['silence-to-scene-1', 'silence-to-scene-1-2', 'scene-3-to-silence', 'scene-3-to-silence-2'].map((name) => pcm(name)[0].length)).toEqual([BAR + 480, 2 * BAR + 480, BAR, BAR]);
    expect(manifest.requiredFeatures).toEqual(expect.arrayContaining(['generated-entrances-v1', 'large-archive-v1']));
    checkSongFile(Buffer.from(bytes));
  });

  it('the same transition twice is there once, and a scene that comes again has its several ones once', async () => {
    const pieces = scenes(['A', 'B', 'A2']).map((piece) => (piece.name === 'A2' ? { ...piece, enter: 'A', leave: 'A' } : piece));
    const [one, two] = [take(9), take(12)];
    const twice = await written(scenes(['A', 'B', 'C']), 120, 5000, undefined, new Map([['A>B', [one, one]]]));
    expect(twice.manifest.edits.treatments.some((way) => way.alternateOverlapAssets)).toBe(false);
    const song = await written(pieces, 120, 5000, undefined, new Map([['A>B', [one, two]]]));
    const ways = song.manifest.edits.treatments.filter(({ alternateOverlapAssets }) => alternateOverlapAssets);
    expect(ways.map(({ from, to, overlapAsset, alternateOverlapAssets }) => [from.sceneId, to.sceneId, overlapAsset, alternateOverlapAssets])).toEqual([
      ['scene-1', 'scene-2', 'scene-1-to-scene-2', ['scene-1-to-scene-2-2']], ['scene-3', 'scene-2', 'scene-1-to-scene-2', ['scene-1-to-scene-2-2']],
    ]);
    // 15 sounds, as many as in a small song: it is a large one all the same.
    expect(Object.keys(song.manifest.assets)).toHaveLength(15);
    expect(song.manifest.requiredFeatures).toContain('large-archive-v1');
  });

  it('a large song has checksums for chunks that together are the whole sound', async () => {
    const [long, ...rest] = inBars(['A', 'B', 'C', 'D']).map((piece, i) => ({ ...piece, start: i ? piece.start + 5 * BAR : 0, end: piece.end + 5 * BAR }));
    const { manifest, files } = await written([long, ...rest]);
    for (const { path, chunks, frames } of Object.values(manifest.assets)) {
      let at = 0;
      for (const [sum, first, size] of chunks!) {
        expect(createHash('sha256').update(files.get(path)!.subarray(at, at + size)).digest('hex')).toBe(sum);
        expect(first % 4096).toBe(0);
        at += size;
      }
      expect(at).toBe(files.get(path)!.length);
      expect(chunks).toHaveLength(Math.ceil(frames / (128 * 4096)));
    }
  });

  it('marks a 3-section repeated-scene (A -> B -> A) deduplicated song as large-archive-v1', async () => {
    const pieces = scenes(['A', 'B', 'A'], 1);
    const abBridge = {
      channels: [new Float32Array(BAR).fill(0.2), new Float32Array(BAR).fill(-0.2)] as [Float32Array, Float32Array],
      provenance: {
        fromSceneId: 'A',
        toSceneId: 'B',
        approvedBridgeSha256: 'deadbeef',
        sourceHash: 'src',
        jobId: 'job',
        model: 'test',
        modelVersion: '1',
        durationBars: 1,
      },
    };
    const { manifest } = await written(pieces, 120, 5000, undefined, new Map([['A>B', abBridge as never]]));
    // Repeated scene A deduplicates bridge A->B, producing 14 audio files (< 15) so large-archive-v1 must be set.
    expect(Object.keys(manifest.assets).length).toBeLessThan(15);
    expect(manifest.requiredFeatures).toContain('large-archive-v1');
  });
});

describe('a song with pictures of its own', () => {
  const sha256 = 'ab'.repeat(32);
  const film = { fileName: 'film-stage-0a1b2c3d.mp4', sha256, bytes: 1234, width: 1280, height: 720, durationMs: 60_000, gopMs: 1000, mime: 'video/mp4' as const, codecs: 'avc1.64001f' };
  const pieces = scenes(['Intro', 'Verse', 'Outro']);
  const frames = pieces[pieces.length - 1].end;
  const channels = sound(frames + 5000, beats);
  const visuals = songVisualObjects(
    storyboardAlongArrangement('film', film, pieces.map((piece, index) => ({ sceneId: `scene-${index + 1}`, lengthMs: Math.round(((piece.end - piece.start) / RATE) * 1000) }))),
    'https://media.example.org/films',
  );
  const manifestOf = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(unzip(bytes).get('manifest.json')));

  it('carries them at its scenes and passes the checks a published song passes; its sound is the same', async () => {
    const plain = await writePlayerSong({ channels, pieces, frames, bpm: 120 });
    const made = await writePlayerSong({ channels, pieces, frames, bpm: 120, visuals });
    const manifest = manifestOf(made.bytes);
    expect([made.pictures, plain.pictures]).toEqual(['written', undefined]);
    expect(manifest.extensionsUsed).toEqual(['runepact.visual.v1']);
    expect(manifest['runepact.visual.v1'].stageAssets.film.uris).toEqual(['https://media.example.org/films/film-stage-0a1b2c3d.mp4']);
    expect(Object.keys(manifest.song.scenes)).toEqual(['scene-1', 'scene-2', 'scene-3']);
    expect(manifest.song.scenes['scene-2']['runepact.visual.v1'].stage).toEqual({ asset: 'film', inMs: 2000, outMs: 4000, tailHandleMs: 2000, overflow: 'crossfade-loop' });
    checkSongFile(Buffer.from(made.bytes));
    // nothing but the manifest differs: the pictures stand outside the file
    const [with_, without] = [unzip(made.bytes), unzip(plain.bytes)];
    expect([...with_.keys()]).toEqual([...without.keys()]);
    for (const [name, data] of without) if (name !== 'manifest.json') expect(Buffer.from(with_.get(name)!).equals(Buffer.from(data))).toBe(true);
    const rest = { ...manifest };
    delete rest.extensionsUsed;
    delete rest['runepact.visual.v1'];
    for (const scene of Object.values(rest.song.scenes) as Record<string, unknown>[]) delete scene['runepact.visual.v1'];
    expect(rest).toEqual(manifestOf(plain.bytes));
  });

  it('without pictures, or with none that fits a scene, the file is byte for byte the file without them', async () => {
    const plain = await writePlayerSong({ channels, pieces, frames, bpm: 120 });
    const elsewhere = { song: visuals!.song, scenes: { 'scene-9': visuals!.scenes['scene-1'] } };
    for (const none of [null, undefined, elsewhere]) {
      const made = await writePlayerSong({ channels, pieces, frames, bpm: 120, visuals: none });
      expect(Buffer.from(made.bytes).equals(Buffer.from(plain.bytes))).toBe(true);
    }
  });

  const along = (of: SongPiece[]) => storyboardAlongArrangement('film', film, of.map((piece, index) => ({ sceneId: `scene-${index + 1}`, lengthMs: Math.round(((piece.end - piece.start) / RATE) * 1000) })));
  const stages = (bytes: Uint8Array) => Object.values(manifestOf(bytes).song.scenes as Record<string, Record<string, { stage: { asset: string; inMs: number; outMs: number; tailHandleMs: number } }>>)
    .map((scene) => { const stage = scene['runepact.visual.v1']?.stage; return stage ? [stage.asset, stage.inMs, stage.outMs, stage.tailHandleMs] : null; });

  it('a piece that is cut in two gives each half its share of the clip, with the piece\'s still; the sound is the same', async () => {
    // two pieces: the player needs three scenes, so the first is cut at its middle bar
    const two = scenes(['Intro', 'Verse'], 2);
    const end = two[two.length - 1].end;
    const sides = sound(end + 5000, beats);
    const given = songVisualObjects(along(two), 'visuals')!;
    const pictured = { song: given.song, scenes: { ...given.scenes, 'scene-1': { ...given.scenes['scene-1'], posterUri: 'visuals/one.webp', focalPoint: [0.25, 0.75] } } };
    const plain = await writePlayerSong({ channels: sides, pieces: two, frames: end, bpm: 120 });
    const made = await writePlayerSong({ channels: sides, pieces: two, frames: end, bpm: 120, visuals: pictured });
    expect([made.scenes, made.pictures, plain.pictures]).toEqual([3, 'refitted', undefined]);
    expect(stages(made.bytes)).toEqual([['film', 0, 2000, 2000], ['film', 2000, 4000, 2000], ['film', 4000, 8000, 2000]]);
    const scenesOf = manifestOf(made.bytes).song.scenes;
    expect(['scene-1', 'scene-2', 'scene-3'].map((id) => [scenesOf[id]['runepact.visual.v1'].posterUri, scenesOf[id]['runepact.visual.v1'].focalPoint]))
      .toEqual([['visuals/one.webp', [0.25, 0.75]], ['visuals/one.webp', [0.25, 0.75]], [undefined, [0.5, 0.5]]]);
    checkSongFile(Buffer.from(made.bytes));
    const [with_, without] = [unzip(made.bytes), unzip(plain.bytes)];
    for (const [name, data] of without) if (name !== 'manifest.json') expect(Buffer.from(with_.get(name)!).equals(Buffer.from(data))).toBe(true);
  });

  it('a cut piece whose clip ends with the film has no more tail than the film has', async () => {
    const two = scenes(['Intro', 'Verse'], 2);
    const end = two[two.length - 1].end;
    const short = { ...film, durationMs: 8500 };
    const board = storyboardAlongArrangement('film', short, two.map((piece, index) => ({ sceneId: `scene-${index + 1}`, lengthMs: 4000 })));
    // the first piece shows the film's end
    const own = { ...board, clips: { ...board.clips, 'scene-1': { ...board.clips['scene-1'], inMs: 4500, outMs: 8500, tailHandleMs: 0 } } };
    const made = await writePlayerSong({ channels: sound(end + 5000, beats), pieces: two, frames: end, bpm: 120, visuals: songVisualObjects(own, 'visuals') });
    expect(stages(made.bytes)).toEqual([['film', 4500, 6500, 2000], ['film', 6500, 8500, 0], ['film', 4000, 8000, 500]]);
  });

  it('pieces that become one scene show their clips as one stretch when they run on in one film, else the clip of the one heard longest', async () => {
    const many = scenes(Array.from({ length: 16 }, (_, i) => `S${i + 1}`));
    const end = many[many.length - 1].end;
    const sides = sound(end + 5000, beats);
    const given = songVisualObjects(along(many), 'visuals')!;
    const made = await writePlayerSong({ channels: sides, pieces: many, frames: end, bpm: 120, visuals: given });
    expect([made.scenes, made.pictures]).toEqual([15, 'refitted']);
    // the first two pieces are one scene now; the others are as they were
    expect(stages(made.bytes).slice(0, 3)).toEqual([['film', 0, 4000, 2000], ['film', 4000, 6000, 2000], ['film', 6000, 8000, 2000]]);
    checkSongFile(Buffer.from(made.bytes));

    // the second piece has a clip of another film: the scene keeps one clip whole, and only its film is named
    const other = { ...(given.song.stageAssets as Record<string, unknown>), other: { ...(given.song.stageAssets as Record<string, object>).film, uris: ['visuals/other.mp4'] } };
    const mixed = { song: { ...given.song, stageAssets: other }, scenes: { ...given.scenes, 'scene-2': { ...given.scenes['scene-2'], stage: { asset: 'other', inMs: 0, outMs: 2000, tailHandleMs: 700, overflow: 'crossfade-loop' } } } };
    const two = await writePlayerSong({ channels: sides, pieces: many, frames: end, bpm: 120, visuals: mixed });
    expect(stages(two.bytes).slice(0, 2)).toEqual([['film', 0, 2000, 2000], ['film', 4000, 6000, 2000]]);
    expect(Object.keys(manifestOf(two.bytes)['runepact.visual.v1'].stageAssets)).toEqual(['film']);

    // a piece without a clip takes none from its neighbour
    const { 'scene-1': _gone, ...rest } = given.scenes;
    const partly = await writePlayerSong({ channels: sides, pieces: many, frames: end, bpm: 120, visuals: { song: given.song, scenes: rest } });
    expect(stages(partly.bytes).slice(0, 2)).toEqual([['film', 2000, 4000, 2000], ['film', 4000, 6000, 2000]]);
  });

  it('a Runepact 1.0 song carries them at its nodes', async () => {
    const measure: MeasureScenes = async (all) => all.map(() => ({ expression: { energy: 0.5, density: 0.5, tension: 0.5, warmth: 0.5 }, occupancy: { subBassWindows: [] } }));
    const made = await writeRunepactV1PlayerSong({ channels, pieces, frames, bpm: 120, visuals }, measure, { workId: 'film-song', title: 'Film Song' });
    const manifest = manifestOf(made.bytes);
    expect(manifest.extensionsUsed).toContain('runepact.visual.v1');
    expect(manifest.nodes.map((node: Record<string, { stage?: { inMs: number } }>) => node['runepact.visual.v1'].stage!.inMs)).toEqual([0, 2000, 4000]);
    expect(manifest['runepact.visual.v1'].defaultJoinStyle).toBe('dissolve');
    checkSongFile(Buffer.from(made.bytes));
  });
});

describe('the pieces of a song', () => {
  const names = (pieces: SongPiece[]) => fitPieces(pieces).map(({ name }) => name);
  const joined = (pieces: SongPiece[]) => { const fitted = fitPieces(pieces); return fitted.every(({ start }, i) => start === (fitted[i - 1]?.end ?? 0)) && fitted[fitted.length - 1].end === pieces[pieces.length - 1].end; };
  it('a song of one section is cut at its bars', () => {
    const [one] = inBars(['Loop'], 8);
    expect(fitPieces([one]).map(({ start }) => start / BAR)).toEqual([0, 2, 4]);
    expect(names([one])).toEqual(['Loop', 'Loop (2)', 'Loop (3)']);
  });
  it('more sections than the player takes: the shortest neighbours become one', () => {
    const many = inBars(Array.from({ length: 22 }, (_, i) => `S${i + 1}`));
    expect(fitPieces(many)).toHaveLength(15);
    expect(joined(many)).toBe(true);
    expect(names(many)[0]).toBe('S1, S2');
    // A button has room for the first and the last.
    expect(names(inBars(Array.from({ length: 60 }, (_, i) => `Part ${i + 1}`))).slice(0, 2)).toEqual(['Part 1 to Part 4', 'Part 5 to Part 8']);
    expect(names(inBars(Array.from({ length: 60 }, (_, i) => ['A', 'B', 'C', 'A'][i % 4])))[0]).toBe('A and 2 more');
  });
  it('two sections with a transition between them stay apart, and a cut one keeps it at its end', () => {
    const ways = (count: number): SongBridges => new Map(Array.from({ length: count }, (_, i) => [`S${i + 1}>S${i + 2}`, {} as never]));
    const many = scenes(Array.from({ length: 17 }, (_, i) => `S${i + 1}`));
    const fitted = fitPieces(many, ways(5));
    expect(fitted).toHaveLength(15);
    expect(fitted.slice(0, 7).map(({ name, enter, leave }) => [name, enter, leave])).toEqual([...[1, 2, 3, 4, 5].map((n) => [`S${n}`, `S${n}`, `S${n}`]), ['S6, S7', 'S6', 'S7'], ['S8, S9', 'S8', 'S9']]);
    expect(() => fitPieces(many, ways(16))).toThrow('at most 14 transitions');
    const [one, two] = scenes(['A', 'B'], 4);
    expect(fitPieces([one, two], new Map([['A>B', {} as never]])).filter((piece) => piece.leave === 'A').map(({ end }) => end)).toEqual([one.end]);
  });
  it('a section longer than the player takes is cut', () => {
    const long = inBars(['Drone', 'End', 'Tail'], 70);
    expect(fitPieces(long).every(({ start, end }) => end - start <= 5_760_000)).toBe(true);
    expect(joined(long)).toBe(true);
  });
  it('names that come again are counted, and an empty name gets one', () => {
    expect(names(inBars(['Verse', 'Verse (2)', 'Verse', ' ']))).toEqual(['Verse', 'Verse (2)', 'Verse (3)', 'Scene 4']);
  });
});

describe('Runepact 1.0 open protocol player song', () => {
  it('writes a 4-layer Runepact 1.0.0 Stored-ZIP container with progressive chunk hashes and fallback ladders', async () => {
    const pieces = scenes(['Intro', 'Chorus', 'Outro'], 1);
    const frames = pieces[pieces.length - 1].end;
    const channels = sound(frames + 5000, beats);
    const asked: number[][] = [];
    const like = (at: number) => ({ expression: { energy: 0.1 + at / 10, density: 0.2, tension: 0.3, warmth: 0.4 }, occupancy: { subBassWindows: [[0, 960 * (at + 1)]] as [number, number][] } });
    const measure: MeasureScenes = async (all, bpm) => all.map(({ sound: [left], ticks }, at) => { asked.push([left.length, ticks, bpm]); return like(at); });
    const made = await writeRunepactV1PlayerSong(
      { channels, pieces, frames, bpm: 120 },
      measure,
      { workId: 'solstice-lab', title: 'Solstice Lab', extensionsUsed: ['runepact.visual_glyphs.v1'] },
    );
    const files = unzip(made.bytes);
    expect([...files.keys()][0]).toBe('manifest.json');
    const manifest = JSON.parse(new TextDecoder().decode(files.get('manifest.json')));
    expect(manifest.protocolVersion).toBe('1.0.0');
    expect(manifest.workId).toBe('solstice-lab');
    expect(manifest.nodes).toHaveLength(3);
    expect(manifest.edges).toHaveLength(12);
    expect(asked).toEqual(manifest.nodes.map((node: { lengthTicks: number; realizations: { assets: { frameCount: number }[] }[] }) => [node.realizations[0].assets[0].frameCount, node.lengthTicks, 120]));
    expect(manifest.nodes.map(({ expression, occupancy }: ReturnType<typeof like>) => ({ expression, occupancy }))).toEqual([0, 1, 2].map(like));
    // A plain join is not louder than what it joins.
    expect(new Set(manifest.edges.map((edge: { realizations: { curve?: string }[] }) => edge.realizations.at(-1)!.curve))).toEqual(new Set(['linear']));
    for (const node of manifest.nodes) {
      const asset = node.realizations[0].assets[0];
      const flacBytes = files.get(asset.uri)!;
      expect(flacBytes).toBeDefined();
      expect(createHash('sha256').update(flacBytes).digest('hex')).toBe(asset.sha256);
      expect(asset.chunkSha256).toEqual([asset.sha256]);
    }
  });
  it('several transitions of one way are as many edges beside each other, each with its own sound and the plain join below it', async () => {
    const pieces = scenes(['A', 'B', 'C']);
    const takes = [9, 12].map((height) => ({ channels: sound(BAR, (i) => [Math.round(9000 * Math.sin(i / height)), 0]), provenance: { model: 'm', prompt: `take ${height}`, generatedAt: '2026-01-02T03:04:05Z', sourceOptionSha256: 'a'.repeat(64), approvedBridgeSha256: height.toString(16).padStart(64, '0') } }));
    const made = await writeRunepactV1PlayerSong({ channels: sound(3 * BAR, beats), pieces, frames: 3 * BAR, bpm: 120, bridges: new Map([['A>B', takes]]) }, async (all) => all.map(() => ({ expression: { energy: 0, density: 0, tension: 0, warmth: 0 }, occupancy: {} })));
    const { edges } = checkSongFile(Buffer.from(made.bytes));
    expect(new Set(edges!.map(({ id }) => id)).size).toBe(13);
    const both = edges!.filter(({ from, to }) => from === 'scene-1' && to === 'scene-2');
    expect(both.map(({ id }) => id)).toEqual(['scene-1-to-scene-2', 'scene-1-to-scene-2-2']);
    expect(both.map(({ realizations }) => realizations!.map(({ kind, assets }) => [kind, (assets as { provenance: object }[] | undefined)?.[0].provenance]))).toEqual(
      takes.map(({ provenance }) => [['baked-audio', provenance], ['parametric-join', undefined]]));
  });
  it('tells every scene its own meter, and a tempo between two whole ones as it is', async () => {
    const bpm = 97.3, quarter = (60 * RATE) / bpm;
    const meters = [{ num: 7, den: 8 }, { num: 3, den: 4 }, { num: 6, den: 8 }];
    let end = 0;
    const pieces = meters.map((meter, i) => { const bar = ((meter.num * 4) / meter.den) * quarter, start = end; end = Math.round(start + 2 * bar); return { name: `S${i}`, start, end, bar, meter }; });
    const made = await writeRunepactV1PlayerSong({ channels: sound(end + 5000, beats), pieces, frames: end, bpm }, async (all) => all.map(() => ({ expression: { energy: 0, density: 0, tension: 0, warmth: 0 }, occupancy: {} })));
    const { nodes } = JSON.parse(new TextDecoder().decode(unzip(made.bytes).get('manifest.json')));
    expect(nodes.map(({ milliBpm, meter }: { milliBpm: number; meter: object }) => [milliBpm, meter])).toEqual(meters.map(({ num, den }) => [97_300, { numerator: num, denominator: den }]));
    for (const [i, node] of nodes.entries()) {
      // The reader counts the frames of a scene from its ticks. Two bars and the way into the next scene are in it.
      expect(node.realizations[0].assets[0].frameCount).toBe(Math.round((node.lengthTicks * 3_000_000) / 97_300));
      const over = node.lengthTicks - (2 * 960 * 4 * meters[i].num) / meters[i].den;
      expect(over).toBeGreaterThanOrEqual(15);
      expect(over).toBeLessThanOrEqual(17);
    }
  });
  it('says what the artist allows a Charm to do, by the names the format has for it', async () => {
    const pieces = scenes(['Intro', 'Outro'], 1);
    const frames = pieces[pieces.length - 1].end;
    const pact = async (charmPolicy?: CharmPolicy) => {
      const { bytes } = await writeRunepactV1PlayerSong({ channels: sound(frames, beats), pieces, frames, bpm: 120 }, async (all) => all.map(() => ({ expression: { energy: 0, density: 0, tension: 0, warmth: 0 }, occupancy: {} })), { charmPolicy });
      return JSON.parse(new TextDecoder().decode(unzip(bytes).get('manifest.json'))).pact;
    };
    expect(await pact()).toBeUndefined();
    const open = { lockedHarmony: false, allowTraversalSteering: true, allowOverlayAudio: true, allowMasterProcessing: true };
    expect(await pact({})).toEqual(open);
    // Each rule alone changes its own name and no other.
    expect(await pact({ allowOverlay: false })).toEqual({ ...open, allowOverlayAudio: false });
    expect(await pact({ allowMasterFx: false })).toEqual({ ...open, allowMasterProcessing: false });
    expect(await pact({ allowTraversalSteering: false })).toEqual({ ...open, allowTraversalSteering: false });
    expect(await pact({ protectHarmony: true })).toEqual({ ...open, lockedHarmony: true });
  });
  it('is not written when a scene was not measured', async () => {
    const pieces = scenes(['Intro', 'Outro'], 1);
    const frames = pieces[pieces.length - 1].end;
    await expect(writeRunepactV1PlayerSong({ channels: sound(frames, beats), pieces, frames, bpm: 120 }, async () => [])).rejects.toThrow('Not every scene was measured.');
  });
});
