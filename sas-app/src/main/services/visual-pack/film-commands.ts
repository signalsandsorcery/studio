/**
 * The ffmpeg commands that make a film ready for players, as argument lists (no shell) and nothing else: no file is
 * read and no process starts here.
 *
 * What a player needs from a film:
 * - no sound (the song is the sound, and a player mutes a film anyway);
 * - H.264 in MP4 with the index at the front, so it starts before it has arrived whole;
 * - one key frame a second, so a jump to a scene lands within a second of film;
 * - at most 1280x720 at 24 frames a second, which a phone decodes beside the music without effort.
 */

export const STAGE_FPS = 24;
export const STAGE_GOP_MS = 1000;
export const STAGE_MOST_WIDTH = 1280;
export const STAGE_MOST_HEIGHT = 720;
export const LOOP_SIDE = 256;
export const LOOP_MOST_S = 2.5;

/** What `ffmpeg -i <film>` says of a film. */
export interface FilmFacts {
  readonly width: number;
  readonly height: number;
  readonly durationMs: number;
  /** Frames a second, when the file says so. */
  readonly fps: number | null;
  readonly videoCodec: string;
  /** The codec's profile as ffmpeg names it ("High", "Constrained Baseline"), when it names one. */
  readonly videoProfile: string | null;
  readonly hasSound: boolean;
}

/**
 * The facts of the first picture stream, from the lines ffmpeg prints about its input. Null when there is no picture
 * stream or no length (a still image, a sound file, something that is not a film).
 */
export function filmFactsFrom(report: string): FilmFacts | null {
  const length = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(report);
  const stream = /Stream #\d+:\d+[^\n]*?: Video: ([A-Za-z0-9_]+)(?: \(([A-Za-z0-9 :]+)\))?[^\n]*/.exec(report);
  if (!length || !stream) return null;
  const line = stream[0];
  // The size is the first "<w>x<h>" after the codec that is not part of a hex tag such as (avc1 / 0x31637661).
  const size = /[ ,](\d{2,5})x(\d{2,5})(?=[ ,[]|$)/.exec(line);
  if (!size) return null;
  const durationMs = Math.round((Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3])) * 1000);
  const rate = /([\d.]+) fps/.exec(line);
  let [width, height] = [Number(size[1]), Number(size[2])];
  // A phone's film may be stored lying on its side: players and ffmpeg's own filters turn it upright.
  const turned = /rotation of (-?[\d.]+) degrees/.exec(report);
  if (turned && Math.abs(Math.round(Number(turned[1]))) % 180 === 90) [width, height] = [height, width];
  if (!(durationMs > 0) || !(width > 0) || !(height > 0)) return null;
  return {
    width,
    height,
    durationMs,
    fps: rate && Number(rate[1]) > 0 ? Number(rate[1]) : null,
    videoCodec: stream[1],
    videoProfile: stream[2] && !/\//.test(stream[2]) ? stream[2] : null,
    hasSound: /Stream #\d+:\d+[^\n]*?: Audio: /.test(report),
  };
}

/** `ffmpeg -i <film>` with nothing to write: it prints the facts and ends with an error that means nothing here. */
export function factsArgs(input: string): string[] {
  return ['-hide_banner', '-nostdin', '-i', input];
}

export type H264Encoder = 'libx264' | 'h264_videotoolbox' | 'h264_mf' | 'libopenh264';

/**
 * The H.264 encoders of this ffmpeg in the order they are tried, from `ffmpeg -encoders`: x264 when it is built in,
 * then the system's own, then OpenH264. Encoders that need one maker's graphics hardware are never chosen: a build
 * lists them on every computer, and one of them ends the whole process where its driver is old. An empty list: such a build cannot make a film for players.
 */
export function h264EncodersFrom(encoders: string): H264Encoder[] {
  const has = (name: string) => new RegExp(`^\\s*V[A-Z.]{5}\\s+${name}\\s`, 'm').test(encoders);
  return (['libx264', 'h264_videotoolbox', 'h264_mf', 'libopenh264'] as const).filter(has);
}

/** Stills are WebP where this ffmpeg can write it, else JPEG. */
export function posterKindFrom(encoders: string): 'webp' | 'jpg' {
  return /^\s*V[A-Z.]{5}\s+libwebp\s/m.test(encoders) ? 'webp' : 'jpg';
}

export function encodersArgs(): string[] {
  return ['-hide_banner', '-nostdin', '-encoders'];
}

/** The most a second of film may weigh: a four-minute film stays near 50 MB, a loop near 100 KB. */
const STAGE_RATE = { crf: '23', kbps: 3000, mostKbps: 3500 } as const;
const LOOP_RATE = { crf: '26', kbps: 300, mostKbps: 400 } as const;

function h264(encoder: H264Encoder, rate: typeof STAGE_RATE | typeof LOOP_RATE): string[] {
  const keys = ['-g', String(STAGE_FPS), '-keyint_min', String(STAGE_FPS)];
  const cap = ['-maxrate', `${rate.mostKbps}k`, '-bufsize', `${2 * rate.mostKbps}k`];
  const steady = ['-b:v', `${rate.kbps}k`, ...cap];
  switch (encoder) {
    case 'libx264':
      return ['-c:v', 'libx264', '-profile:v', 'high', '-preset', 'medium', '-crf', rate.crf, ...cap, ...keys, '-sc_threshold', '0'];
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-profile:v', 'high', ...steady, ...keys];
    case 'h264_mf':
      // This encoder takes a profile by its number only: 100 is High.
      return ['-c:v', 'h264_mf', '-profile:v', '100', ...steady, ...keys];
    case 'libopenh264':
      return ['-c:v', 'libopenh264', ...steady, ...keys];
  }
}

const QUIET = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];
const FOR_PLAYERS = ['-an', '-sn', '-dn', '-map_metadata', '-1', '-pix_fmt', 'yuv420p', '-r', String(STAGE_FPS)];

/**
 * The whole film for the stage: no sound, at most 1280x720 (never made larger, sides kept even), one key frame a
 * second, index at the front.
 */
export function stageArgs(input: string, output: string, encoder: H264Encoder): string[] {
  const fit =
    `scale='min(${STAGE_MOST_WIDTH},iw)':'min(${STAGE_MOST_HEIGHT},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`;
  return [...QUIET, '-i', input, '-map', '0:v:0', '-vf', fit, ...FOR_PLAYERS, ...h264(encoder, STAGE_RATE), '-movflags', '+faststart', '-f', 'mp4', output];
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

/**
 * The square cut around a focal point (x and y from 0 to 1), scaled to the small view. The point is the middle of the
 * square, as it is the middle of what a player shows; near an edge the square stops at the edge.
 */
export function squareFilter(focalPoint: readonly [number, number]): string {
  const [x, y] = focalPoint.map((n) => Math.min(1, Math.max(0, n)).toFixed(4));
  const side = 'min(iw,ih)';
  const from = (length: string, at: string): string => `'max(0,min(${length}-${side},${length}*${at}-${side}/2))'`;
  return `crop='${side}':'${side}':${from('iw', x)}:${from('ih', y)},scale=${LOOP_SIDE}:${LOOP_SIDE},setsar=1`;
}

/** A scene's short silent loop for the small view: the start of its clip, square. */
export function loopArgs(stage: string, output: string, clip: { inMs: number; outMs: number; focalPoint: readonly [number, number] }, encoder: H264Encoder): string[] {
  const length = Math.min(LOOP_MOST_S * 1000, clip.outMs - clip.inMs);
  return [
    ...QUIET, '-ss', seconds(clip.inMs), '-t', seconds(length), '-i', stage, '-map', '0:v:0', '-vf', squareFilter(clip.focalPoint),
    ...FOR_PLAYERS, ...h264(encoder, LOOP_RATE), '-movflags', '+faststart', '-f', 'mp4', output,
  ];
}

/** A scene's still: one frame a quarter of a second into its clip (sooner in a very short one), square. */
export function posterArgs(stage: string, output: string, clip: { inMs: number; outMs: number; focalPoint: readonly [number, number] }, kind: 'webp' | 'jpg'): string[] {
  const at = clip.inMs + Math.min(250, Math.floor((clip.outMs - clip.inMs) / 4));
  const still = kind === 'webp' ? ['-c:v', 'libwebp', '-quality', '80', '-f', 'webp'] : ['-c:v', 'mjpeg', '-q:v', '4', '-pix_fmt', 'yuvj420p', '-f', 'mjpeg'];
  return [...QUIET, '-ss', seconds(at), '-i', stage, '-map', '0:v:0', '-frames:v', '1', '-vf', squareFilter(clip.focalPoint), '-an', ...still, output];
}

/** One whole frame of a ready film, small, to look at in the window: the frame shown at `atMs`. */
export const LOOK_WIDTH = 320;
export function frameArgs(stage: string, output: string, atMs: number): string[] {
  return [...QUIET, '-ss', seconds(atMs), '-i', stage, '-map', '0:v:0', '-frames:v', '1', '-vf', `scale=${LOOK_WIDTH}:-2`, '-an', '-c:v', 'mjpeg', '-q:v', '5', '-pix_fmt', 'yuvj420p', '-f', 'mjpeg', output];
}

/**
 * The `codecs` word of a ready film: H.264 in the profile the encoder wrote (the system's encoders write Constrained
 * Baseline where x264 writes High), at level 3.1 up to 1280x720 and 4.0 above.
 */
export function codecsFor(profile: string | null, width: number, height: number): string {
  const level = width * height > 1280 * 720 ? '28' : '1f';
  const word = (profile ?? '').toLowerCase();
  if (word.includes('baseline')) return `avc1.42${word.includes('constrained') ? 'e0' : '00'}${level}`;
  if (word.includes('main')) return `avc1.4d00${level}`;
  return `avc1.6400${level}`;
}
