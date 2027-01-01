/**
 * What the account's service refuses, for tests that play its part: a request that it would not take must not pass here either.
 * No test runner in here, so that the Desktop tests and the unit tests can use it too.
 */
import { createHash } from 'node:crypto';
import { readSong, type Manifest } from '../../e2e-electron/player-file';

const RATE = 48_000;
const MOST_FRAMES = 50 * RATE;
const MOST_BODY = 10 * 1024 * 1024;
const MOST_SONG = 64 * 1024 * 1024;

export type Headers = Record<string, string | undefined>;

/** The service's answer to a request it does not take. */
export class Refused extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly json: object) { super(`the service answers ${status} ${code}: ${message}`); }
}
const refuse = (code: string, message: string): never => { throw new Refused(422, code, message, { detail: { error: code, message } }); };
const invalid = (message: string): never => refuse('invalid_transition_request', message);
const mismatch = (message: string): never => refuse('context_mismatch', message);
const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function checkSignedIn(headers: Headers): void {
  if (!/^Bearer \S+$/.test(headers.authorization ?? '')) throw new Refused(401, 'sign_in', 'no Bearer token', { detail: 'Not authenticated' });
}

function partsOf(contentType: string, body: Buffer): Map<string, Buffer> {
  const [, quoted, bare] = /^\s*multipart\/form-data\s*;.*?boundary=(?:"([^"]{1,70})"|([^;\s]{1,70}))/is.exec(contentType) ?? [];
  const boundary = quoted ?? bare ?? invalid('not multipart/form-data with a boundary');
  const all = Buffer.concat([Buffer.from('\r\n'), body]);
  const line = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const parts = new Map<string, Buffer>();
  for (let at = all.indexOf(line); ; ) {
    if (at < 0) invalid('the multipart body is not closed');
    const from = at + line.length;
    if (all.subarray(from, from + 2).toString() === '--') break;
    const next = all.indexOf(line, from);
    const piece = all.subarray(from, next < 0 ? all.length : next);
    const head = piece.indexOf('\r\n\r\n');
    if (head < 0) invalid('a part has no headers');
    const [, name] = /^content-disposition:.*?;\s*name="([^"]*)"/im.exec(piece.subarray(0, head).toString('latin1')) ?? [];
    if (name === undefined) invalid('a part has no name');
    if (parts.has(name)) invalid(`the part ${name} is sent twice`);
    parts.set(name, piece.subarray(head + 4));
    at = next;
  }
  if ([...parts.keys()].sort().join() !== 'context,request') invalid(`the parts are ${[...parts.keys()].join(', ')}, not context and request`);
  return parts;
}

/** The sound in a whole 48 kHz stereo WAV file of 16 bits, or nothing. */
function pcm16(wav: Buffer): Buffer | null {
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') return null;
  let right = false;
  for (let at = 12; at + 8 <= wav.length; ) {
    const [name, size, from] = [wav.toString('latin1', at, at + 4), wav.readUInt32LE(at + 4), at + 8];
    if (name === 'fmt ' && size >= 16 && from + 16 <= wav.length) {
      let tag = wav.readUInt16LE(from);
      if (tag === 0xfffe && size >= 40 && from + 26 <= wav.length) tag = wav.readUInt16LE(from + 24);
      right = tag === 1 && wav.readUInt16LE(from + 2) === 2 && wav.readUInt32LE(from + 4) === RATE && wav.readUInt16LE(from + 12) === 4 && wav.readUInt16LE(from + 14) === 16;
      if (!right) return null;
    } else if (name === 'data') {
      return right && from + size <= wav.length ? wav.subarray(from, from + size - (size % 4)) : null;
    }
    at = from + size + (size & 1);
  }
  return null;
}

/** A chord as the service spells it, or nothing when it does not know it. */
export function chordSymbol(chord: string): string | null {
  const short = chord.trim().replace(/^([A-G][#b]?)minor/, '$1m').replace(/^([A-G][#b]?)min/, '$1m').replace(/^([A-G][#b]?)major(?!7)/, '$1');
  return /^[A-G][#b]?[A-Za-z0-9#b+()°ø/]{0,12}$/.test(short) ? short : null;
}

/** Bar lines rounded from their exact place, a half to the even frame. */
export function barLine(bar: number, bpm: number, [beats, unit]: readonly [number, number]): number {
  const [over, under] = [bar * RATE * 60 * 4 * beats, unit * bpm];
  const [whole, rest] = [Math.floor(over / under), over % under];
  return whole + (2 * rest > under || (2 * rest === under && whole % 2 === 1) ? 1 : 0);
}

export interface TransitionRequest {
  type: string;
  bpm: number;
  meter: string;
  key: { from?: string | null; to?: string | null };
  chords?: string[];
  beforeChords?: string[];
  afterChords?: string[];
  bars: { before: number; gap: number; after: number };
  gapFrames: [number, number];
  contextSha256: string;
  edge?: { from?: string; to?: string };
}
export interface TransitionPlan {
  request: TransitionRequest;
  /** The sound that was sent, without its header. */
  context: Buffer;
  /** The part of it that the service answers with: the silence and a bar on each side. */
  clip: [number, number];
  /** The bar lines in that part, counted from its start, without its own start and end. */
  lines: number[];
  chords: string[];
}

function form(text: Buffer): TransitionRequest {
  if (text.length > 16 * 1024) invalid('the request part is too large');
  let given: unknown;
  try { given = JSON.parse(text.toString()); } catch { invalid('the request part is not JSON'); }
  const fields = (value: unknown, where: string, must: readonly string[], may: readonly string[] = []): Record<string, unknown> => {
    if (!isObject(value)) return invalid(`${where} is not an object`);
    for (const name of must) if (!(name in value)) invalid(`${where}.${name} is missing`);
    for (const name of Object.keys(value)) if (![...must, ...may].includes(name)) invalid(`${where}.${name} is not known`);
    return value;
  };
  const whole = (value: unknown, where: string, least: number, most: number): void => { if (!Number.isInteger(value) || Number(value) < least || Number(value) > most) invalid(`${where} is ${JSON.stringify(value)}, not a whole number from ${least} to ${most}`); };
  const request = fields(given, 'request', ['type', 'bpm', 'meter', 'key', 'bars', 'gapFrames', 'contextSha256'], ['chords', 'beforeChords', 'afterChords', 'edge']);
  if (!['inpaint', 'drum-fill', 'breakdown', 'filter-sweep', 'riser'].includes(request.type as string)) invalid(`type ${JSON.stringify(request.type)}`);
  whole(request.bpm, 'bpm', 60, 200);
  if (typeof request.meter !== 'string') invalid('meter is not text');
  for (const [side, key] of Object.entries(fields(request.key, 'key', [], ['from', 'to']))) {
    if (key !== null && (typeof key !== 'string' || !/^[A-Za-z0-9#♯♭' -]{1,32}$/.test(key.trim()))) invalid(`key.${side} ${JSON.stringify(key)}`);
  }
  const { chords, beforeChords, afterChords, gapFrames } = request;
  if (chords !== undefined && chords !== null && (!Array.isArray(chords) || chords.length > 8 || !chords.every((chord) => typeof chord === 'string'))) invalid('chords are not 0 to 8 texts');
  if (beforeChords !== undefined && beforeChords !== null && (!Array.isArray(beforeChords) || beforeChords.length > 4 || !beforeChords.every((chord) => typeof chord === 'string'))) invalid('beforeChords are not 0 to 4 texts');
  if (afterChords !== undefined && afterChords !== null && (!Array.isArray(afterChords) || afterChords.length > 4 || !afterChords.every((chord) => typeof chord === 'string'))) invalid('afterChords are not 0 to 4 texts');
  const bars = fields(request.bars, 'bars', ['before', 'gap', 'after']);
  whole(bars.before, 'bars.before', 0, 4);
  whole(bars.gap, 'bars.gap', 1, 8);
  whole(bars.after, 'bars.after', 0, 4);
  if (!Array.isArray(gapFrames) || gapFrames.length !== 2 || !gapFrames.every(Number.isInteger)) invalid('gapFrames are not two whole numbers');
  if (typeof request.contextSha256 !== 'string') invalid('contextSha256 is not text');
  if ('edge' in request) for (const [side, kind] of Object.entries(fields(request.edge, 'edge', [], ['from', 'to']))) if (kind !== 'scene' && kind !== 'silence') invalid(`edge.${side} ${JSON.stringify(kind)}`);
  return request as unknown as TransitionRequest;
}

/** POST /v1/lyria/transitions, up to where the service begins to make something. */
export function planTransition(headers: Headers, body: Buffer): TransitionPlan {
  if (body.length > MOST_BODY) throw new Refused(413, 'too_large', `${body.length} bytes`, { detail: `Request body too large. Maximum size: ${MOST_BODY} bytes` });
  checkSignedIn(headers);
  const parts = partsOf(headers['content-type'] ?? '', body);
  const request = form(parts.get('request')!);
  const { bpm, bars, key, gapFrames, contextSha256 } = request;
  const [, over, under] = /^(\d{1,2})\/(\d{1,2})$/.exec(request.meter.trim()) ?? [];
  const meter = [Number(over), Number(under)] as const;
  if (!(meter[0] >= 1 && meter[0] <= 16 && [2, 4, 8, 16].includes(meter[1]))) invalid(`meter ${request.meter}`);
  const { from = 'scene', to = 'scene' } = request.edge ?? {};
  if (from === 'silence' && to === 'silence') invalid('silence on both sides');
  if ((from === 'scene' && !bars.before) || (to === 'scene' && !bars.after)) invalid('a scene without a bar of it');
  const rawChords = request.chords ?? [];
  const hasBookends = Boolean(request.beforeChords?.length || request.afterChords?.length);
  if (rawChords.length > 0) {
    if (rawChords.length !== bars.gap) invalid(`${rawChords.length} chords for ${bars.gap} silent bars`);
  } else if (request.type !== 'inpaint' && !hasBookends) {
    invalid(`0 chords for ${bars.gap} silent bars without beforeChords/afterChords`);
  }
  if (request.beforeChords?.length) {
    if (from === 'silence') invalid('beforeChords for a silent edge');
    if (request.beforeChords.length !== bars.before) invalid(`${request.beforeChords.length} beforeChords for ${bars.before} bars`);
    for (const chord of request.beforeChords) chordSymbol(chord) ?? invalid(`the beforeChord ${JSON.stringify(chord)}`);
  }
  if (request.afterChords?.length) {
    if (to === 'silence') invalid('afterChords for a silent edge');
    if (request.afterChords.length !== bars.after) invalid(`${request.afterChords.length} afterChords for ${bars.after} bars`);
    for (const chord of request.afterChords) chordSymbol(chord) ?? invalid(`the afterChord ${JSON.stringify(chord)}`);
  }
  const chords = rawChords.map((chord) => chordSymbol(chord) ?? invalid(`the chord ${JSON.stringify(chord)}`));
  if ((from === 'scene' && !key.from) || (to === 'scene' && !key.to)) invalid('a scene without its key');
  if (request.type === 'breakdown' && bars.gap < 2) invalid('a breakdown of one bar');
  if (!/^[0-9a-f]{64}$/i.test(contextSha256)) invalid('contextSha256 is no sha256');
  const line = (bar: number): number => barLine(bar, bpm, meter);
  const all = bars.before + bars.gap + bars.after;
  if (line(all) > MOST_FRAMES) invalid(`${all} bars are ${(line(all) / RATE).toFixed(1)} s, more than 50`);

  const wav = parts.get('context')!;
  const context = pcm16(wav) ?? mismatch('the context is not a whole 48 kHz stereo WAV file of 16 bits');
  const frames = context.length / 4;
  if (frames > MOST_FRAMES || Math.abs(frames - line(all)) > 1) mismatch(`the context is ${frames} frames long, not ${line(all)}`);
  const gap = [line(bars.before), line(bars.before + bars.gap)];
  if (gapFrames.some((frame, at) => Math.abs(frame - gap[at]!) > 1)) mismatch(`gapFrames ${gapFrames.join()} are off the bars, which are at ${gap.join()}`);
  if (gapFrames[0] < 0 || gapFrames[0] >= gapFrames[1] || gapFrames[1] > frames) mismatch('gapFrames are not in the context');
  if (sha256(wav) !== contextSha256.toLowerCase()) mismatch('contextSha256 is of something else');
  if (context.subarray(gapFrames[0] * 4, gapFrames[1] * 4).some((byte) => byte !== 0)) mismatch('the gap is not silent');
  const clip: [number, number] = [
    bars.before ? line(bars.before - 1) : gapFrames[0],
    bars.after ? Math.min(line(bars.before + bars.gap + 1), frames) : gapFrames[1],
  ];
  const lines = Array.from({ length: all + 1 }, (_, bar) => line(bar)).filter((at) => at > clip[0] && at < clip[1]).map((at) => at - clip[0]);
  return { request, context, clip, lines, chords };
}

const refuseSong = (status: number, error: string, message: string, code?: string): never => {
  throw new Refused(status, code ?? error, message, { error, message, ...(code ? { code } : {}) });
};

/** Why this is not how a generated sound was made, or nothing. In a large song its texts are counted as they are stored. */
function provenanceIssue(record: unknown, stored: boolean): string | null {
  const FIELDS = ['approvedBridgeSha256', 'generatedAt', 'model', 'prompt', 'sourceOptionSha256'];
  if (!isObject(record) || Object.keys(record).filter((name) => name !== 'approveGainDb').sort().join() !== FIELDS.join()) return `its fields are ${isObject(record) ? Object.keys(record).join(', ') : typeof record}`;
  const gain = record.approveGainDb;
  if ('approveGainDb' in record && !(typeof gain === 'number' && gain >= -24 && gain < 0 && Number(gain.toFixed(2)) === gain)) return `approveGainDb ${JSON.stringify(gain)} is not from -24 to under 0 with 2 decimals`;
  for (const name of FIELDS) if (typeof record[name] !== 'string') return `${name} is not text`;
  const { model, prompt, generatedAt, sourceOptionSha256, approvedBridgeSha256 } = record as Record<string, string>;
  const asStored = (text: string): number => JSON.stringify(text).replace(/[\u007f-\uffff]/g, '\\u0000').length - 2;
  for (const [name, text, most] of [['model', model, 64], ['prompt', prompt, 4096]] as const) {
    if (!text || [...text].length > most || (stored && asStored(text) > most)) return `${name} is not 1 to ${most} characters`;
  }
  const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(generatedAt!) ? new Date(generatedAt!) : null;
  if (!time || Number.isNaN(time.getTime()) || generatedAt!.startsWith('0000') || time.toISOString() !== generatedAt!.replace('Z', '.000Z')) return `generatedAt ${generatedAt} is no time in whole seconds of UTC`;
  if (![sourceOptionSha256!, approvedBridgeSha256!].every((hash) => /^[0-9a-f]{64}$/.test(hash))) return 'a sha256 is not one';
  return null;
}

type Pin = Manifest['assets'][string] & { codec?: string; chunks?: [sha256: string, firstSample: number, bytes: number][] };
type SongManifest = Manifest & {
  proposalVersion?: number;
  protocolVersion?: string;
  extensionsRequired?: unknown[];
  nodes?: { id?: string; milliBpm?: number; lengthTicks?: number; realizations?: Record<string, unknown>[] }[];
  edges?: { id?: string; from?: string; to?: string; realizations?: Record<string, unknown>[] }[];
  provenance?: unknown;
  edits?: { treatments?: { overlapAsset?: string; alternateOverlapAssets?: unknown }[] };
};

function checkRunepactV1OpenSong(manifest: SongManifest, files: Map<string, Buffer>, refused: (code: string, message: string) => never): SongManifest {
  const names = [...files.keys()];
  if (names[0] !== 'manifest.json') refused('ARCHIVE_NOT_IN_PLAY_ORDER', 'manifest.json must be first');
  const reqExt = manifest.extensionsRequired ?? [];
  if (!Array.isArray(reqExt)) refused('ARCHIVE_MALFORMED', 'extensionsRequired must be a list');
  if (reqExt.length > 0) refused('UNSUPPORTED_REQUIRED_EXTENSION', String(reqExt[0]));
  const nodes = manifest.nodes ?? [];
  if (!Array.isArray(nodes) || nodes.length === 0) refused('INVALID_GRAPH_TOPOLOGY', 'nodes must be non-empty');
  const checkLadder = (ladder: unknown, owner: string): void => {
    if (!Array.isArray(ladder) || ladder.length === 0) refused('INVALID_REALIZATION_LADDER', `${owner} ladder empty`);
    for (const rung of ladder) {
      if (!isObject(rung) || rung.kind !== 'baked-audio') continue;
      const assets = rung.assets;
      if (!Array.isArray(assets) || assets.length === 0) refused('INVALID_BAKED_AUDIO_BINDING', `${owner} assets empty`);
      for (const asset of assets) {
        if (!isObject(asset) || typeof asset.uri !== 'string' || typeof asset.sha256 !== 'string') refused('INVALID_BAKED_AUDIO_BINDING', `${owner} asset malformed`);
        if (asset.codec === 'flac' && Number(asset.firstSample ?? 0) % 4096 !== 0) refused('INVALID_BAKED_AUDIO_BINDING', `${owner} misaligned FLAC firstSample`);
        const sound = files.get(asset.uri) ?? refused('ARCHIVE_MALFORMED', `${asset.uri} is missing`);
        if (sha256(sound) !== asset.sha256.toLowerCase()) refused('MEMBER_HASH_MISMATCH', asset.uri);
        if (Array.isArray(asset.chunkSha256) && asset.chunkSha256.length > 0) {
          const chunks = asset.chunkSha256;
          const chunkBytes = 1 << 20;
          const expected = [];
          for (let off = 0; off < sound.length; off += chunkBytes) expected.push(sha256(sound.subarray(off, off + chunkBytes)));
          if (expected.length !== chunks.length || expected.some((h, i) => h !== String(chunks[i]).toLowerCase())) {
            refused('CHUNK_HASH_MISMATCH', asset.uri);
          }
        }
        if ('provenance' in asset) {
          const issue = provenanceIssue(asset.provenance, false);
          if (issue) refused('PROVENANCE_INVALID', `${asset.uri}: ${issue}`);
        }
      }
    }
  };
  for (const node of nodes) {
    if (!isObject(node) || typeof node.id !== 'string' || !node.id || node.id === 'SILENCE') refused('INVALID_GRAPH_TOPOLOGY', 'invalid node id');
    checkLadder(node.realizations, `node ${node.id}`);
  }
  for (const edge of manifest.edges ?? []) {
    if (!isObject(edge) || typeof edge.id !== 'string' || !edge.id) refused('INVALID_GRAPH_TOPOLOGY', 'invalid edge id');
    checkLadder(edge.realizations, `edge ${edge.id}`);
  }
  return manifest;
}

/** The rules of a song file about its sounds and how the generated ones were made. Not the whole check: song-on-the-site.spec.ts asks the real one. */
export function checkSongFile(bytes: Buffer): SongManifest {
  const refused = (code: string, message: string): never => refuseSong(422, 'song_refused', message, code);
  let song: ReturnType<typeof readSong>;
  try { song = readSong(bytes); } catch { return refused('ARCHIVE_MALFORMED', 'the file cannot be read'); }
  const { files } = song;
  const manifest = song.manifest as SongManifest;
  if (typeof manifest.protocolVersion === 'string') {
    if (!/^1\.\d+(?:\.\d+)?$/.test(manifest.protocolVersion)) refused('UNSUPPORTED_PROTOCOL_VERSION', `protocolVersion ${manifest.protocolVersion}`);
    return checkRunepactV1OpenSong(manifest, files, refused);
  }
  if (manifest.proposalVersion !== 2 && manifest.proposalVersion !== 3) refused('UNSUPPORTED_FORMAT_VERSION', `version ${manifest.proposalVersion}`);
  const large = manifest.requiredFeatures.includes('large-archive-v1');
  const wrong = (message: string): never => refused('PROVENANCE_INVALID', message);
  if ('provenance' in manifest && !large) wrong('only a large song has provenance.json');
  for (const [asset, pin] of Object.entries(manifest.assets) as [string, Pin][]) {
    if (manifest.proposalVersion === 3 && (pin.codec !== 'flac' || !pin.path.endsWith('.flac'))) refused('MEMBER_CODEC_MISMATCH', `${asset} is ${pin.path}, ${pin.codec}`);
    if ('provenance' in pin) {
      const issue = manifest.proposalVersion !== 3 ? 'needs version 3' : large ? 'stands in provenance.json in a large song' : provenanceIssue(pin.provenance, false);
      if (issue) wrong(`${asset}: ${issue}`);
    }
  }
  const joins = new Set<unknown>();
  for (const way of manifest.edits?.treatments ?? []) {
    const takes: unknown[] = [way.overlapAsset];
    if ('alternateOverlapAssets' in way) {
      const others = way.alternateOverlapAssets;
      // One file more for a way than a small song can hold.
      if (manifest.proposalVersion !== 3 || !large || !Array.isArray(others) || !others.length) return refused('ARCHIVE_MALFORMED', 'alternateOverlapAssets is a list with something in it, in a large song of version 3');
      takes.push(...others);
    }
    if (new Set(takes).size !== takes.length || !takes.every((name) => typeof name === 'string' && name in manifest.assets)) refused('ARCHIVE_MALFORMED', `the transitions of one way are different sounds of the song, not ${takes.join()}`);
    for (const name of takes) joins.add(name);
  }
  if (large && 'provenance' in manifest) {
    const { provenance } = manifest;
    if (!isObject(provenance) || Object.keys(provenance).sort().join() !== 'bytes,path,sha256' || provenance.path !== 'provenance.json') return wrong('the manifest names provenance.json, its sha256 and its bytes');
    const data = files.get('provenance.json') ?? wrong('provenance.json is missing');
    if (data.length !== provenance.bytes || data.length > 2 * 1024 * 1024 || sha256(data) !== provenance.sha256) wrong('provenance.json is not what the manifest says');
    let records: unknown;
    try { records = JSON.parse(data.toString()); } catch { wrong('provenance.json is not JSON'); }
    if (!isObject(records) || Object.keys(records).sort().join() !== 'assets,version' || records.version !== 1 || !isObject(records.assets)) return wrong('provenance.json is {"version": 1, "assets": {…}}');
    for (const [asset, record] of Object.entries(records.assets)) {
      const issue = joins.has(asset) ? provenanceIssue(record, true) : 'is no transition';
      if (issue) wrong(`provenance.json, ${asset}: ${issue}`);
    }
  }
  for (const [asset, { path, sha256: hash, chunks = [] }] of Object.entries(manifest.assets) as [string, Pin][]) {
    const sound = files.get(path) ?? refused('ARCHIVE_MALFORMED', `${asset} (${path}) is missing`);
    let at = 0;
    for (const [part, , size] of large ? chunks : []) if (sha256(sound.subarray(at, at += size)) !== part) refused('CHUNK_HASH_MISMATCH', `${asset} (${path}) before byte ${at}`);
    if (sha256(sound) !== hash) refused('MEMBER_HASH_MISMATCH', `${asset} (${path})`);
  }
  return manifest;
}

/**
 * What the service would leave out or change of a song's Glyphs. It says nothing of that: the song is taken, and the music site
 * shows another Glyph than the one that was made.
 */
export function glyphsLost(header: string | undefined): string[] {
  if (!header?.trim()) return [];
  if (header.length > 16_384) return [`all: the header has ${header.length} letters`];
  let glyphs: unknown;
  try { glyphs = JSON.parse(decodeURIComponent(header.trim())); } catch { return ['all: the header cannot be read']; }
  if (!Array.isArray(glyphs)) return ['all: the header is no list'];
  const lost: string[] = glyphs.length > 32 ? [`${glyphs.length - 32} scenes: at most 32 are taken`] : [];
  const oneOf = (value: unknown, known: readonly string[]): boolean => known.includes(value as string);
  const within = (value: unknown, least: number, most: number): boolean => typeof value === 'number' && value >= least && value <= most;
  const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map((one) => (isObject(one) ? one : {})) : []);
  glyphs.forEach((glyph: unknown, at) => {
    const say = (what: string): void => { lost.push(`scene ${at + 1}: ${what}`); };
    if (!isObject(glyph)) return say('no Glyph');
    if (!/^([1-9]|1[0-2])[AB]$/.test(String(glyph.camelotKey))) say(`camelotKey ${glyph.camelotKey}`);
    if (!oneOf(glyph.timeSig, ['4/4', '3/4', '6/8', '5/4', '7/8'])) say(`timeSig ${glyph.timeSig}`);
    if (!oneOf(glyph.collar, ['circular_4_4', 'trilobe_compound', 'hex_syncopated'])) say(`collar ${glyph.collar}`);
    for (const [name, least, most] of [['energy', 0.08, 0.99], ['sparseness', 0.05, 0.96], ['intensity', 0.08, 0.99]] as const) if (!within(glyph[name], least, most)) say(`${name} ${glyph[name]}`);
    const [chords, tracks] = [list(glyph.chords), list(glyph.tracks)];
    if (chords.length > 8 || tracks.length > 5) say(`${chords.length} chords and ${tracks.length} tracks`);
    for (const { symbol, tension } of chords) if (typeof symbol !== 'string' || !symbol.trim() || symbol.length > 24 || /[<>\x00-\x1f\x7f]/.test(symbol) || !within(tension, 0.05, 0.98)) say(`the chord ${symbol} with tension ${tension}`);
    for (const { role, patchWave, patchHashNum, density } of tracks) {
      if (!oneOf(role, ['kick_core', 'perc_orbit', 'bass_coil', 'pad_halo', 'lead_crown']) || !oneOf(patchWave, ['saw', 'square', 'sine', 'fm']) || !Number.isInteger(patchHashNum) || !within(density, 0.08, 0.98)) say(`the track ${role}, ${patchWave}, ${patchHashNum}, density ${density}`);
    }
  });
  return lost;
}

/** POST /v1/songs, as far as `checkSongFile` goes. A Glyph that would be lost is no refusal of the service's, but the test is to fail. */
export function checkSongRequest(headers: Headers, bytes: Buffer): SongManifest {
  checkSignedIn(headers);
  if (!['application/vnd.sasplay', 'application/octet-stream'].includes((headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase())) refuseSong(415, 'unsupported_media_type', `it is ${headers['content-type']}`);
  if (!bytes.length) refuseSong(422, 'song_empty', 'the upload is empty');
  if (bytes.length > MOST_SONG) refuseSong(413, 'song_too_large', `${bytes.length} bytes`);
  const manifest = checkSongFile(bytes);
  let [title, tags, description] = ['x-song-title', 'x-song-tags', 'x-song-description'].map((name) => headers[name]);
  const metadata = (message: string): never => refuseSong(422, 'invalid_song_metadata', message);
  if (headers['x-song-text']?.trim().toLowerCase() === 'percent') {
    try { [title, tags, description] = [title, tags, description].map((text) => text && decodeURIComponent(text)); } catch { metadata('a header is not percent-encoded UTF-8'); }
  }
  for (const [name, text, most] of [['title', title, 200], ['description', description, 1000]] as const) {
    if (text !== undefined && (/[<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || [...text.trim()].length > most)) metadata(`the ${name} is not plain text of at most ${most} letters`);
  }
  const visibility = headers['x-song-visibility'];
  if (visibility && !['public', 'unlisted'].includes(visibility.trim().toLowerCase())) metadata(`visibility ${visibility}`);
  const words = (tags ?? '').split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean);
  if (words.length > 8 || !words.every((tag) => /^[a-z0-9][a-z0-9-]{0,31}$/.test(tag))) metadata(`tags ${tags}`);
  const lost = glyphsLost(headers['x-song-glyphs']);
  if (lost.length) throw Error(`The service would take this song, but not its Glyphs as they are: ${lost.join('; ')}`);
  return manifest;
}
