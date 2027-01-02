/**
 * A finished song as the file the song player reads (.sasplay, version 3): one scene for each piece of the song, and a join for
 * every way from one scene to another. Played from start to end it is the song, sample for sample: a scene's sound goes on into
 * the piece after it, and the join between the two is that same stretch. The other joins are for a listener who jumps.
 */
import { crc32 } from '../utils/crc32';
import { StoreZip } from '../utils/store-zip';
import { encodeFlac, FLAC_BLOCK, type Flac } from '../audio/flac';
import { joinOver, peakOf } from './scene-join';
import { sanitizeBridgeProvenance, sha256Hex, SILENCE_SCENE_ID, withEdges, type SongBridge } from './song-bridge';
import { withSongVisuals, type SongVisualObjects } from './song-visuals';

const RATE = 48_000;
/** Frames in one tick at 1 beat a minute. */
const TICK = 3000;
/** The shortest join: 10 ms. */
const JOIN = 480;
/** The player's own limits. A song past the smaller ones is written as a large song. */
const SMALL_SCENE = 1_536_000;
const SMALL_JOIN = 499_999;
const SMALL_ROUTE = 5_000_000;
const LARGE_SCENE = 5_760_000;
export const FEWEST_SCENES = 3;
export const MOST_SCENES = 15;
const FINAL_SILENCE = 12_000;
/** A large song's sound is checked in chunks of whole blocks. */
const CHUNK_BYTES = 1 << 20;
const CHUNK_BLOCKS = 128;
const NAME_LETTERS = 60;
/** The seam of the part a listener can stay on is taken where it is quietest, and dips to nothing over 2 ms. */
const SEAM = 96;
const SEAM_STEP = 32;

export interface SongPiece {
  name: string;
  /** In frames of the song. */
  start: number;
  end: number;
  /** One of its bars, in frames: not always a whole number. */
  bar: number;
  meter: { num: number; den: number };
  /** The scene that begins where this piece begins, and the one that ends where it ends. Without: in the middle of a scene. */
  enter?: string;
  leave?: string;
}

/** The way from one scene to another, as the transitions are kept by. */
export const wayKey = (from: string, to: string): string => `${from}>${to}`;
/** One for a way, or several: a player takes another one of them each time. */
export type SongBridges = ReadonlyMap<string, SongBridge | readonly SongBridge[]>;
const NO_BRIDGES: SongBridges = new Map();
const between = (bridges: SongBridges, { leave }: Pick<SongPiece, 'leave'>, { enter }: Pick<SongPiece, 'enter'>): readonly SongBridge[] =>
  (leave !== undefined && enter !== undefined ? [bridges.get(wayKey(leave, enter)) ?? []].flat() : []);
/** What a song comes out of and goes into: an intro and an outro are ways, too. */
const SILENCE = { enter: SILENCE_SCENE_ID, leave: SILENCE_SCENE_ID };
/** What the first of a way is called, and those beside it. */
const nth = (name: string, index: number): string => (index ? `${name}-${index + 1}` : name);

export interface FinishedSong {
  /** Left and right at 48 kHz. */
  channels: readonly [Int16Array, Int16Array];
  /** One after the other, from 0 to the end of the sound. */
  pieces: readonly SongPiece[];
  /** How long the song is without what rings on after it. */
  frames: number;
  bpm: number;
  /** The transitions of each way that has any: one is heard wherever the first scene goes over into the second, in the song and when a listener jumps. */
  bridges?: SongBridges;
  /** Optional positive integer for `edits.artistStay.maxAdditionalPasses` (defaults to 1). */
  stayPasses?: number;
  /**
   * The song's own pictures, by the scene ids this writer gives (`scene-1` for the first piece, and so on). Without
   * them, or when no clip fits a scene of the song, the file is written exactly as it is without pictures.
   */
  visuals?: SongVisualObjects | null;
}

/** A section without a name of its own has its scene's name and a number: then it is told as the scene. */
export const pieceName = (label: string, scene: string): string => (label.startsWith(`${scene} `) && /^\d+$/.test(label.slice(scene.length + 1)) ? scene : label);

/** What many sections in one are called: both names of two, and of more the first and the last. */
function joinedName(names: readonly string[]): string {
  const [first, last] = [names[0], names[names.length - 1]];
  const kinds = new Set(names).size;
  if (kinds < 3) return [...new Set(names)].join(', ');
  return first === last ? `${first} and ${kinds - 1} more` : `${first} to ${last}`;
}

/** As many pieces as the player takes: short neighbours become one, a long piece or a song of one or two is cut at a bar. */
export function fitPieces(pieces: readonly SongPiece[], bridges: SongBridges = NO_BRIDGES): SongPiece[] {
  if (!pieces.length) throw Error('Add a section to publish the arrangement.');
  const out = pieces.filter(({ start, end }) => end > start).map((piece) => ({ ...piece }));
  const names = new Map(out.map((piece) => [piece, [piece.name]]));
  const length = ({ start, end }: SongPiece): number => end - start;
  while (out.length > MOST_SCENES) {
    // A transition stands between two scenes, so those two stay apart.
    let at = -1;
    for (let i = 0; i < out.length - 1; i += 1) {
      if (!between(bridges, out[i], out[i + 1]).length && (at < 0 || length(out[i]) + length(out[i + 1]) < length(out[at]) + length(out[at + 1]))) at = i;
    }
    if (at < 0) throw Error(`A published song has at most ${MOST_SCENES - 1} transitions. Take some away.`);
    const [first, second] = out.slice(at, at + 2);
    const all = [...names.get(first)!, ...names.get(second)!];
    const one = { ...first, end: second.end, leave: second.leave, name: joinedName(all) };
    names.set(one, all);
    out.splice(at, 2, one);
  }
  for (;;) {
    const longest = out.reduce((a, b) => (length(b) > length(a) ? b : a));
    if (out.length >= FEWEST_SCENES && length(longest) <= LARGE_SCENE - 2 * TICK) break;
    if (out.length >= MOST_SCENES) throw Error('This song is too long to publish.');
    const bars = Math.round(length(longest) / longest.bar / 2);
    const middle = longest.start + Math.round(bars >= 1 && bars * longest.bar < length(longest) - JOIN * 8 ? bars * longest.bar : length(longest) / 2);
    out.splice(out.indexOf(longest) + 1, 0, { ...longest, start: middle, enter: undefined });
    longest.end = middle;
    longest.leave = undefined;
  }
  // The player shows the names as buttons: a scene that comes again is counted.
  const used = new Set<string>();
  return out.map((piece, index) => {
    const short = [...piece.name.trim()].slice(0, NAME_LETTERS).join('') || `Scene ${index + 1}`;
    let own = short;
    for (let n = 2; used.has(own); n += 1) own = `${short} (${n})`;
    used.add(own);
    return { ...piece, name: own };
  });
}

type Stereo = [Int16Array, Int16Array];

interface Scene {
  bar: number;
  id: string;
  name: string;
  sound: Stereo;
  peak: number;
  /** Frames that go on into the next piece. */
  over: number;
  ticks: number;
}

const stereo = (frames: number): Stereo => [new Int16Array(frames), new Int16Array(frames)];

/** The song from `start` to `end`. After its end it is silent. */
function cut(channels: FinishedSong['channels'], start: number, end: number): Stereo {
  const out = stereo(end - start);
  out.forEach((side, c) => side.set(channels[c].subarray(start, Math.min(end, channels[c].length))));
  return out;
}

function makeScene(song: FinishedSong, piece: SongPiece, index: number, tempo: number): Scene {
  const length = piece.end - piece.start;
  if (length < 4 * JOIN) throw Error(`“${piece.name}” is too short to publish.`);
  // The player wants every scene as long as a whole number of ticks.
  const ticks = Math.ceil(((length + JOIN) * tempo) / TICK);
  const frames = Math.round((ticks * TICK) / tempo);
  const sound = cut(song.channels, piece.start, piece.start + frames);
  return { id: `scene-${index + 1}`, name: piece.name, bar: piece.bar, sound, peak: peakOf(sound), over: frames - length, ticks };
}

interface Stay { scene: number; start: number; end: number; loudness: number }

/**
 * The part a listener can stay on: whole bars, or whole beats of a shorter piece, with its seam where it is quietest. In the
 * first scene that has room for one, because a player reads the song that far before it starts.
 */
function findStay(scenes: readonly Scene[], beat: number, headOf: (index: number) => number, endOf: (index: number) => number): Stay {
  let best: Stay | undefined;
  for (const [index, scene] of scenes.entries()) {
    for (const unitOf of [({ bar }: Scene) => bar, () => beat, () => 0]) {
      const [sound, unit] = [scene.sound, unitOf(scene)];
      const [head, end] = [headOf(index) + SEAM, endOf(index) - SEAM];
      const length = unit ? Math.floor((end - head) / unit) * unit : end - head;
      if (length < JOIN) continue;
      const peaks = Float64Array.from({ length: Math.ceil(sound[0].length / SEAM_STEP) }, (_, at) => {
        let peak = 0;
        for (const side of sound) for (const value of side.subarray(at * SEAM_STEP, (at + 1) * SEAM_STEP)) peak = Math.max(peak, Math.abs(value));
        return peak;
      });
      const near = (frame: number): number => {
        let peak = 0;
        for (let at = Math.max(0, Math.floor((frame - SEAM) / SEAM_STEP)); at <= (frame + SEAM) / SEAM_STEP && at < peaks.length; at += 1) peak = Math.max(peak, peaks[at]);
        return peak;
      };
      for (let start = head; start + length <= end; start += SEAM_STEP) {
        const stop = Math.round(start + length);
        const loudness = near(start) + near(stop);
        if (!best || loudness < best.loudness) best = { scene: index, start, end: stop, loudness };
      }
      if (best) return best;
    }
  }
  throw Error('This song is too short to publish.');
}

/** The seam's two frames are silent, as the player asks, without a click. */
function quietSeam({ sound }: Scene, { start, end }: Stay): void {
  for (const middle of [start, end - 1]) {
    for (let i = -SEAM + 1; i < SEAM; i += 1) {
      const gain = Math.sin((Math.PI / 2) * (Math.abs(i) / SEAM));
      for (const side of sound) side[middle + i] = Math.round(side[middle + i] * gain);
    }
  }
}

/** A large song's chunks: [checksum, first frame, bytes]. */
async function chunksOf({ bytes, blocks }: Flac): Promise<[string, number, number][]> {
  const out: [string, number, number][] = [];
  let [from, first] = [0, 0];
  for (let block = 1; block <= blocks.length; block += 1) {
    const after = blocks[block + 1] ?? bytes.length;
    const end = block === blocks.length ? bytes.length : blocks[block];
    if (block < blocks.length && after - from <= CHUNK_BYTES && block - first < CHUNK_BLOCKS) continue;
    out.push([await sha256Hex(bytes.slice(from, end)), first * FLAC_BLOCK, end - from]);
    [from, first] = [end, block];
  }
  return out;
}

export interface PlayerSong {
  bytes: Uint8Array<ArrayBuffer>;
  scenes: number;
  large: boolean;
  /**
   * What became of the pictures that were given: `written` at the song's pieces as they were, or `refitted` because
   * the song had to be divided differently from its pieces (fewer than three, more than fifteen, or one too long):
   * then every scene shows the stretch of film that plays under it. Absent when none were given.
   */
  pictures?: 'written' | 'refitted';
}

type Stage = { asset: string; inMs: number; outMs: number; tailHandleMs: number; overflow: string };
/** The film that follows a clip, for the way out of its scene: at most this much. */
const TAIL_MS = 2000;

/**
 * The pictures a song is written with. They are given for its pieces (`scene-1` is the first). When the song's scenes
 * are those pieces, they are written as given. When the pieces were divided anew, each scene shows the film that plays
 * under it: of a piece that was cut, its share of that piece's clip; of pieces that became one, their clips as one
 * stretch when they are of one film and run on, else the clip of the piece that is heard longest. The still and the
 * loop are those of the piece that is heard longest in the scene: no new file is made here.
 */
function picturesFor(song: FinishedSong, given: readonly SongPiece[], fitted: readonly SongPiece[]): { visuals: SongVisualObjects | null; pictures?: 'written' | 'refitted' } {
  if (!song.visuals || Object.keys(song.visuals.scenes).length === 0) return { visuals: null };
  const asked = given.filter(({ start, end }) => end > start);
  const same = asked.length === fitted.length && asked.every((piece, index) => piece.start === fitted[index].start && piece.end === fitted[index].end);
  if (same) return { visuals: song.visuals, pictures: 'written' };

  const own = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);
  const films = (song.visuals.song.stageAssets ?? {}) as Record<string, { durationMs?: number }>;
  const scenes: Record<string, Record<string, unknown>> = {};
  fitted.forEach((scene, index) => {
    // every piece that is heard in this scene and has a clip: the share of the clip that plays there
    const parts = asked.flatMap((piece, number) => {
      const [from, to] = [Math.max(piece.start, scene.start), Math.min(piece.end, scene.end)];
      const id = `scene-${number + 1}`;
      if (to <= from || !own(song.visuals!.scenes, id)) return [];
      const object = song.visuals!.scenes[id];
      const stage = object.stage as Stage;
      const at = (frame: number): number => Math.round(stage.inMs + ((frame - piece.start) / (piece.end - piece.start)) * (stage.outMs - stage.inMs));
      return [{ object, stage, frames: to - from, inMs: at(from), outMs: at(to), whole: from === piece.start && to === piece.end }];
    });
    if (parts.length === 0) return;
    const most = parts.reduce((a, b) => (b.frames > a.frames ? b : a));
    const runOn = parts.every((part, i) => part.stage.asset === parts[0].stage.asset && (i === 0 || part.inMs >= parts[i - 1].outMs - 1));
    const [first, last] = runOn ? [parts[0], parts[parts.length - 1]] : [most, most];
    const filmMs = films[first.stage.asset]?.durationMs;
    const tailHandleMs = last.whole ? last.stage.tailHandleMs : Math.max(0, Math.min(TAIL_MS, (filmMs ?? last.stage.outMs + last.stage.tailHandleMs) - last.outMs));
    scenes[`scene-${index + 1}`] = { ...most.object, stage: { ...first.stage, inMs: first.inMs, outMs: last.outMs, tailHandleMs } };
  });
  return Object.keys(scenes).length === 0 ? { visuals: null } : { visuals: { song: song.visuals.song, scenes }, pictures: 'refitted' };
}

/** Write the song. `pace` hears how much of it is done, and lets the page draw. */
export async function writePlayerSong(song: FinishedSong, pace: (share: number) => Promise<void> | void = () => undefined): Promise<PlayerSong> {
  // The player knows whole tempos only. It counts no bars with it, so a tempo between two is told as the nearest.
  const tempo = Math.max(1, Math.min(999, Math.round(song.bpm)));
  const { bridges = NO_BRIDGES } = song;
  const stayPasses = song.stayPasses ?? 1;
  if (!Number.isInteger(stayPasses) || stayPasses < 1) {
    throw Error('stayPasses must be a positive integer.');
  }
  // The last scene ends with its bars, like the others: a listener who goes on from there to another does not wait for the end to ring out.
  const given = song.pieces.map((piece) => ({ ...piece, end: Math.min(piece.end, song.frames) }));
  const pieces = fitPieces(given, bridges);
  const { visuals, pictures } = picturesFor(song, given, pieces);
  const scenes = pieces.map((piece, index) => makeScene(song, piece, index, tempo));

  /** From any scene to any other, or from and to silence. */
  const jump = (from: Scene | undefined, to: Scene | undefined, frames: number): Stereo => joinOver(
    from ? from.sound.map((side) => side.subarray(side.length - frames)) as Stereo : null, to?.sound ?? null, frames, Math.max(from?.peak ?? 0, to?.peak ?? 0));

  /** A join is as long as what the scene before it has over; the way in from silence is the shortest. */
  const joinFrames = (from: number): number => (from < 0 ? JOIN : scenes[from].over);
  /** What rings on after the song is heard where it ends, on the way from the last scene to silence. */
  const ending = Math.max(joinFrames(scenes.length - 1), song.channels[0].length - pieces[pieces.length - 1].end);
  const stay = findStay(scenes, (60 * RATE) / song.bpm, (index) => joinFrames(index - 1), (index) => Math.min(song.frames, pieces[index].end) - pieces[index].start);

  // Two ways with the same transition into the same music are one sound: a scene that comes again does not make the song larger.
  const joins: { from: number; to: number; takes: { asset: string; sound: Stereo; bridge?: SongBridge }[] }[] = [];
  const same = new Map<string, string>();
  for (let from = -1; from < scenes.length; from += 1) {
    for (let to = -1; to < scenes.length; to += 1) {
      if (from === to) continue;
      const frames = joinFrames(from);
      const after = from + 1 === to || (from === scenes.length - 1 && to < 0);
      const at = from < 0 ? 0 : pieces[from].end;
      const name = `${scenes[from]?.id ?? 'silence'}-to-${scenes[to]?.id ?? 'silence'}`;
      const chosen = between(bridges, from < 0 ? SILENCE : pieces[from], to < 0 ? SILENCE : pieces[to]);
      if (!chosen.length) {
        joins.push({ from, to, takes: [{ asset: name, sound: after ? cut(song.channels, at, at + (to < 0 ? ending : frames)) : jump(scenes[from], scenes[to], frames) }] });
        continue;
      }
      const head = to < 0 ? stereo(0) : scenes[to].sound.map((side) => side.slice(0, frames)) as Stereo;
      const into = await Promise.all(head.map((side) => sha256Hex(new Uint8Array(side.buffer as ArrayBuffer))));
      const takes = new Map(chosen.map((bridge, index) => {
        const key = [bridge.provenance.approvedBridgeSha256, ...into].join();
        const asset = same.get(key) ?? nth(name, index);
        same.set(key, asset);
        return [asset, { asset, bridge, sound: withEdges(bridge.channels, head) }];
      }));
      joins.push({ from, to, takes: [...takes.values()] });
    }
  }
  quietSeam(scenes[stay.scene], stay);

  const clip = (index: number): string => `clip-${scenes[index].id}`;
  const sounds = new Map<string, Stereo>([...scenes.map(({ sound }, index) => [clip(index), sound] as const), ...joins.flatMap(({ takes }) => takes.map(({ asset, sound }) => [asset, sound] as const))]);
  // A plain (non-large) archive must contain all 15 audio members (16 ZIP members with manifest.json).
  // Repeated scenes deduplicate identical bridges, reducing sounds.size below 15, and a way with several adds to them — mark those large.
  // Both at once can come to 15 again, so a way with several is asked for by itself.
  const expectedPlainSounds = FEWEST_SCENES * (FEWEST_SCENES + 2);
  // An edge to or from silence that is longer than what it takes the place of.
  const hasLongEnds = joins.some(({ from, to, takes: [{ sound }] }) => (from < 0 || to < 0) && sound[0].length > joinFrames(from));
  const total = joins.reduce((sum, { from, to, takes: [{ bridge }] }) => {
    if (!bridge) return sum + (from === scenes.length - 1 && to < 0 ? ending : 0);
    const inPass1 = (from >= 0 && from + 1 === to) || (from < 0 && to === 0) || (from === scenes.length - 1 && to < 0);
    return sum + (inPass1 ? bridge.channels[0].length : 0);
  }, 0) + pieces[pieces.length - 1].end + FINAL_SILENCE + stay.end - stay.start;
  const large = scenes.length > FEWEST_SCENES || total > SMALL_ROUTE || scenes.some(({ sound }) => sound[0].length > SMALL_SCENE) || sounds.size !== expectedPlainSounds || joins.some(({ takes }) => takes.length > 1 || takes.some(({ sound }) => sound[0].length > SMALL_JOIN));
  const all = [...sounds.values()].reduce((sum, [left]) => sum + left.length, 0);
  let done = 0;
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const assets: Record<string, { codec: 'flac'; frames: number; path: string; sha256: string; chunks?: [string, number, number][]; provenance?: SongBridge['provenance'] }> = {};
  const provenance = Object.fromEntries(joins.flatMap(({ takes }) => takes.flatMap(({ asset, bridge }) => (bridge ? [[asset, sanitizeBridgeProvenance(bridge.provenance)]] : []))));
  for (const [id, [left, right]] of sounds) {
    let blocks = 0;
    const flac = await encodeFlac(left, right, () => {
      blocks += 1;
      return pace((done + Math.min(left.length, blocks * FLAC_BLOCK)) / all);
    });
    done += left.length;
    files.set(id, flac.bytes);
    assets[id] = { codec: 'flac', frames: left.length, path: `audio/${id}.flac`, sha256: await sha256Hex(flac.bytes), ...(large ? { chunks: await chunksOf(flac) } : provenance[id] ? { provenance: provenance[id] } : {}) };
  }

  // A large song says in a file of its own where its generated sounds are from.
  const origins = large && Object.keys(provenance).length ? new TextEncoder().encode(JSON.stringify({ version: 1, assets: provenance })) : null;
  const songId = 'song';
  const side = (index: number): Record<string, string> => (index < 0 ? { kind: 'silence' } : { kind: 'scene', songId, sceneId: scenes[index].id });
  const visit = (index: number): string => `visit-${index + 1}`;
  const region = [stay.start, stay.end];
  const place = { songId, occurrenceId: visit(stay.scene), assetId: clip(stay.scene), assetSha256: assets[clip(stay.scene)].sha256, localFrames: region };
  const manifest = {
    proposalVersion: 3, sampleRateHz: RATE, ticksPerQuarter: 960,
    requiredFeatures: [
      'artist-stay-v1',
      'edited-transitions-v1',
      'one-sided-fades-v1',
      'flac-members-v1',
      ...(hasLongEnds ? ['generated-entrances-v1'] : []),
      ...(large ? ['large-archive-v1'] : []),
    ],
    song: {
      id: songId,
      scenes: Object.fromEntries(scenes.map(({ id, name, ticks }, index) => [id, { asset: clip(index), bpm: tempo, displayName: name, lengthTicks: ticks }])),
      arrangement: scenes.map(({ id }, index) => ({ instance: visit(index), scene: id })),
    },
    assets,
    ...(origins ? { provenance: { path: 'provenance.json', sha256: await sha256Hex(origins), bytes: origins.length } } : {}),
    directedTransitions: joins.map(({ from, to, takes: [{ asset }] }) => ({ from: side(from), to: side(to), asset, authoredKind: from < 0 ? 'entrance' : to < 0 ? 'exit' : 'crossfade' })),
    edits: {
      version: 1, savedGeneration: 1, finalSilenceFrames: FINAL_SILENCE,
      treatments: joins.map(({ from, to, takes: [{ asset }, ...others] }) => {
        const [frames, end] = [joinFrames(from), from < 0 ? 0 : scenes[from].sound[0].length];
        return {
          kind: 'fade', from: side(from), to: side(to), overlapAsset: asset,
          // A player that does not know of these plays the first one every time.
          ...(others.length ? { alternateOverlapAssets: others.map((one) => one.asset) } : {}),
          sourceAsset: from < 0 ? null : clip(from), destinationAsset: to < 0 ? null : clip(to),
          sourceTrim: from < 0 ? [0, 0] : [end - frames, end], destinationTrim: [0, to < 0 ? 0 : frames],
        };
      }),
      repeatRegions: [{ ...place, sceneId: scenes[stay.scene].id, preparedSeams: region }],
      artistStay: { ...place, label: `Stay on ${scenes[stay.scene].name}`, maxAdditionalPasses: stayPasses },
    },
  };

  // In the order they are played, so that the song starts while the rest still arrives.
  // Any one of a way's transitions may be the first that is played.
  const joinIds = (from: number, to: number): string[] => joins.find((join) => join.from === from && join.to === to)?.takes.map(({ asset }) => asset) ?? [];
  const heard = [...new Set([...scenes.flatMap((_, index) => [...joinIds(index - 1, index), clip(index)]), ...joinIds(scenes.length - 1, -1)])];
  const order = [...heard, ...[...files.keys()].filter((id) => !heard.includes(id)).sort()];
  const zip = new StoreZip();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const add = (name: string, data: Uint8Array<ArrayBuffer>): void => { parts.push(zip.add(name, data.length, crc32(data)), data); };
  add('manifest.json', new TextEncoder().encode(JSON.stringify(withSongVisuals(manifest, visuals).manifest)));
  for (const id of order) add(assets[id].path, files.get(id)!);
  if (origins) add('provenance.json', origins);
  parts.push(...zip.end());
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return { bytes, scenes: scenes.length, large, ...(pictures ? { pictures } : {}) };
}

/** What a scene is like, as a Runepact 1.0 node says it: each axis from 0 to 1, and when something sounds, in ticks. */
export interface SceneCharacter {
  expression: { energy: number; density: number; tension: number; warmth: number };
  /** A list that is missing says that nobody looked: without the song's drums and voice by themselves there are none. */
  occupancy: { vocalWindows?: [number, number][]; subBassWindows?: [number, number][]; drumTransientTicks?: number[]; kickTicks?: number[]; snareTicks?: number[]; hatTicks?: number[] };
}

/** Measures all scenes of a song at once, because a scene's energy depends on the others'. 48 kHz, 960 ticks to the quarter note. */
export type MeasureScenes = (scenes: readonly { sound: Stereo; ticks: number }[], bpm: number) => Promise<SceneCharacter[]>;

/** What the artist lets a player's Charms do with the song. What is not said is allowed, and nothing is protected. */
export interface CharmPolicy {
  /** A voice, a beat or another sound over the song. */
  allowOverlay?: boolean;
  /** Effects on the whole song, such as an echo or a filter. */
  allowMasterFx?: boolean;
  /** Choosing which scene comes next. */
  allowTraversalSteering?: boolean;
  /** No Charm may change the key or the chords. */
  protectHarmony?: boolean;
}

/** The policy as the song's `pact`, every rule written out: a reader needs to know no defaults. */
export function pactOf({ allowOverlay = true, allowMasterFx = true, allowTraversalSteering = true, protectHarmony = false }: CharmPolicy) {
  return { lockedHarmony: protectHarmony, allowTraversalSteering, allowOverlayAudio: allowOverlay, allowMasterProcessing: allowMasterFx };
}

export interface RunepactV1SongOptions {
  workId?: string;
  title?: string;
  extensionsUsed?: readonly string[];
  charmPolicy?: CharmPolicy;
}

async function progressiveChunkHashes(bytes: Uint8Array<ArrayBuffer>): Promise<string[]> {
  const out: string[] = [];
  for (let off = 0; off < bytes.length; off += CHUNK_BYTES) {
    out.push(await sha256Hex(bytes.slice(off, Math.min(bytes.length, off + CHUNK_BYTES))));
  }
  return out;
}

/**
 * Write a finished song as a 4-layer Runepact 1.0 (`protocolVersion: "1.0.0"`) Stored-ZIP `.sasplay` container
 * with 1-MiB progressive `chunkSha256` verification and `BakedAudio` -> `ParametricJoin` realization ladders.
 */
export async function writeRunepactV1PlayerSong(
  song: FinishedSong,
  measure: MeasureScenes,
  options: RunepactV1SongOptions = {},
  pace: (share: number) => Promise<void> | void = () => undefined,
): Promise<PlayerSong> {
  const milliBpm = Math.max(1_000, Math.min(999_000, Math.round(song.bpm * 1000)));
  const tempo = milliBpm / 1000;
  const { bridges = NO_BRIDGES } = song;
  const pieces = fitPieces(song.pieces, bridges);
  const { visuals, pictures } = picturesFor(song, song.pieces, pieces);
  const scenes = pieces.map((piece, index) => makeScene(song, piece, index, tempo));
  const joinFrames = (from: number): number => (from < 0 ? JOIN : scenes[from].over);
  const stay = findStay(
    scenes,
    (60 * RATE) / song.bpm,
    (index) => joinFrames(index - 1),
    (index) => Math.min(song.frames, pieces[index].end) - pieces[index].start,
  );
  quietSeam(scenes[stay.scene], stay);

  const characters = await measure(scenes, tempo);
  if (characters.length !== scenes.length) throw Error('Not every scene was measured.');

  const clip = (index: number): string => `clip-${scenes[index].id}`;
  const authoredJoins: { from: number; to: number; edgeId: string; sound: Stereo; bridge: SongBridge }[] = [];
  for (let from = 0; from < scenes.length; from += 1) {
    for (let to = 0; to < scenes.length; to += 1) {
      if (from === to) continue;
      const frames = joinFrames(from);
      const head = scenes[to].sound.map((side) => side.slice(0, frames)) as Stereo;
      for (const [index, bridge] of between(bridges, pieces[from], pieces[to]).entries()) {
        authoredJoins.push({
          from,
          to,
          edgeId: nth(`${scenes[from].id}-to-${scenes[to].id}`, index),
          sound: withEdges(bridge.channels, head),
          bridge,
        });
      }
    }
  }

  const totalFrames =
    scenes.reduce((sum, { sound: [left] }) => sum + left.length, 0) +
    authoredJoins.reduce((sum, { sound: [left] }) => sum + left.length, 0);
  let done = 0;
  const encoded = new Map<string, { uri: string; bytes: Uint8Array<ArrayBuffer>; sha256: string; chunkSha256: string[]; frames: number }>();

  const encodeOne = async (id: string, [left, right]: Stereo): Promise<void> => {
    let blocks = 0;
    const flac = await encodeFlac(left, right, () => {
      blocks += 1;
      return pace((done + Math.min(left.length, blocks * FLAC_BLOCK)) / Math.max(1, totalFrames));
    });
    done += left.length;
    encoded.set(id, {
      uri: `audio/${id}.flac`,
      bytes: flac.bytes,
      sha256: await sha256Hex(flac.bytes),
      chunkSha256: await progressiveChunkHashes(flac.bytes),
      frames: left.length,
    });
  };

  for (const [index, scene] of scenes.entries()) await encodeOne(clip(index), scene.sound);
  for (const join of authoredJoins) await encodeOne(join.edgeId, join.sound);

  const toTick = (frame: number): number => Math.max(0, Math.round((frame * tempo) / TICK));
  const nodes = scenes.map((scene, index) => {
    const asset = encoded.get(clip(index))!;
    const stayStartTick = index === stay.scene ? Math.min(scene.ticks - 1, toTick(stay.start)) : 0;
    const stayEndTick = index === stay.scene ? Math.max(stayStartTick + 1, Math.min(scene.ticks, toTick(stay.end))) : scene.ticks;
    return {
      id: scene.id,
      title: scene.name,
      milliBpm,
      meter: { numerator: pieces[index].meter.num, denominator: pieces[index].meter.den },
      lengthTicks: scene.ticks,
      safeLoopSpan: { startTick: stayStartTick, endTick: stayEndTick },
      expression: characters[index].expression,
      occupancy: characters[index].occupancy,
      realizations: [
        {
          kind: 'baked-audio',
          busLayout: 'stereo-master',
          sampleRateHz: RATE,
          assets: [
            {
              assetId: clip(index),
              uri: asset.uri,
              codec: 'flac',
              firstSample: 0,
              trimStartFrames: 0,
              frameCount: asset.frames,
              sha256: asset.sha256,
              chunkSha256: asset.chunkSha256,
            },
          ],
        },
      ],
    };
  });

  const edges: Record<string, unknown>[] = [];
  for (let from = -1; from < scenes.length; from += 1) {
    for (let to = -1; to < scenes.length; to += 1) {
      if (from === to) continue;
      const overlapTicks = Math.max(1, Math.round((joinFrames(from) * tempo) / TICK));
      const join = {
        kind: 'parametric-join',
        // Two scenes that follow each other have the same music here: at equal power it would be 3 dB louder.
        curve: 'linear',
        overlapTicks,
      };
      const edge = (id: string, ladder: Record<string, unknown>[]): Record<string, unknown> => ({
        id,
        from: from < 0 ? 'SILENCE' : scenes[from].id,
        to: to < 0 ? 'SILENCE' : scenes[to].id,
        quantization: { kind: from < 0 ? 'immediate' : 'bar' },
        overlapTicks,
        realizations: ladder,
      });
      // Several transitions of one way are as many edges beside each other.
      const authored = authoredJoins.filter((one) => one.from === from && one.to === to);
      if (!authored.length) edges.push(edge(`${scenes[from]?.id ?? 'silence'}-to-${scenes[to]?.id ?? 'silence'}`, [join]));
      for (const { edgeId, bridge } of authored) {
        const asset = encoded.get(edgeId)!;
        edges.push(edge(edgeId, [
          {
            kind: 'baked-audio',
            busLayout: 'stereo-master',
            sampleRateHz: RATE,
            assets: [
              {
                assetId: edgeId,
                uri: asset.uri,
                codec: 'flac',
                firstSample: 0,
                trimStartFrames: 0,
                frameCount: asset.frames,
                sha256: asset.sha256,
                chunkSha256: asset.chunkSha256,
                provenance: sanitizeBridgeProvenance(bridge.provenance),
              },
            ],
          },
          join,
        ]));
      }
    }
  }

  const workId = (options.workId?.trim() || 'song').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'song';
  const manifest = {
    protocolVersion: '1.0.0',
    workId,
    title: options.title?.trim() || 'Published Song',
    ticksPerQuarter: 960,
    entryNode: scenes[0].id,
    defaultRoute: scenes.map(({ id }) => id),
    ...(options.extensionsUsed?.length ? { extensionsUsed: [...options.extensionsUsed] } : {}),
    nodes,
    edges,
    ...(options.charmPolicy ? { pact: pactOf(options.charmPolicy) } : {}),
  };

  const playOrder = [
    ...scenes.map((_, index) => clip(index)),
    ...authoredJoins.map(({ edgeId }) => edgeId),
  ];
  const zip = new StoreZip();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const add = (name: string, data: Uint8Array<ArrayBuffer>): void => {
    parts.push(zip.add(name, data.length, crc32(data)), data);
  };
  add('manifest.json', new TextEncoder().encode(JSON.stringify(withSongVisuals(manifest, visuals).manifest)));
  for (const id of playOrder) {
    const entry = encoded.get(id)!;
    add(entry.uri, entry.bytes);
  }
  parts.push(...zip.end());
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  const large = scenes.length > FEWEST_SCENES || scenes.some(({ sound }) => sound[0].length > SMALL_SCENE);
  return { bytes, scenes: scenes.length, large, ...(pictures ? { pictures } : {}) };
}
