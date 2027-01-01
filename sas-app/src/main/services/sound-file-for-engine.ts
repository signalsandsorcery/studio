/**
 * The engine and the audio tool's measurements read WAV and AIFF. A FLAC file is given to them as a WAV with the same
 * samples at the file's own rate, which the bundled audio tool writes once per file and state of the file.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getConsistentUserDataPath } from '../../shared/paths';
import { assertSoundIsWhole } from './sound-file-whole';

/** The sound files a person can choose in Studio for Mac and Windows. */
export const ENGINE_SOUND_EXTENSIONS: readonly string[] = ['.wav', '.aiff', '.aif', '.flac'];
export const READABLE_SOUNDS = 'WAV, AIFF and FLAC files can be used';

/** The engine keeps its own copy of a sound in the project, so a written WAV is of use only for a short time. */
const KEEP_MS = 24 * 60 * 60 * 1000;

export const isFlac = (file: string): boolean => path.extname(file).toLowerCase() === '.flac';

const decodedDir = (): string => path.join(getConsistentUserDataPath(), 'audio', 'decoded');
/** Never `audio/resampled`: projects made with version 5 and earlier name files in that one. */
const previewDir = (): string => path.join(getConsistentUserDataPath(), 'audio', 'preview');

async function dropOld(dir: string): Promise<void> {
  for (const name of await fs.readdir(dir)) {
    const file = path.join(dir, name);
    const age = await fs.stat(file).then(({ mtimeMs }) => Date.now() - mtimeMs, () => 0);
    if (age > KEEP_MS) await fs.rm(file, { force: true });
  }
}

/** What an earlier run of the app left goes with the first sound of this one, whatever kind of file that is. */
let tidied = false;
function tidyOnce(): void {
  if (tidied) return;
  tidied = true;
  for (const dir of [decodedDir(), previewDir()]) dropOld(dir).catch(() => undefined); // no folder: nothing was ever written
}

const writing = new Map<string, Promise<string>>();

/** The sound of a FLAC file as a WAV at `output`, in a folder that is there. Throws in words for the person who chose it. */
export async function writeFlacAsWav(file: string, output: string): Promise<void> {
  const { AudioToolInstallerService } = await import('./audio-tool-installer');
  const { failure, runAudioTool } = await import('./arranger/audio-tool-master');
  // The tool writes beside the output and renames, so a WAV that is there is whole.
  const run = await runAudioTool({ command: AudioToolInstallerService.getBinaryPath() }, ['decode', '--input', file, '--output', output], { timeoutMs: 120_000 });
  if (run.code !== 0) throw failure(run, `Reading "${path.basename(file)}"`);
}

/** The file that `make` writes for this state of `file`, made once and kept while it is in use. Null: no such file. */
async function keptCopy(file: string, dir: string, what: string, make: (output: string) => Promise<void>): Promise<string | null> {
  const at = await fs.stat(file).catch(() => null);
  if (!at) return null;
  // A decoded WAV's name says what is in it, and its time moves with every use.
  const state = path.dirname(file) === decodedDir() ? '' : `\0${at.size}\0${at.mtimeMs}`;
  const output = path.join(dir, `${createHash('sha256').update(`${file}${state}${what}`).digest('hex').slice(0, 24)}.wav`);
  if (await fs.stat(output).then(() => true, () => false)) {
    await fs.utimes(output, new Date(), new Date()); // in use: kept for another while
    return output;
  }
  let one = writing.get(output);
  if (!one) {
    one = (async (): Promise<string> => {
      await fs.mkdir(dir, { recursive: true });
      await dropOld(dir);
      await make(output);
      return output;
    })().finally(() => writing.delete(output));
    writing.set(output, one);
  }
  return one;
}

/** The file to give to the engine or to a measurement for this sound. Throws in words for the person who chose it. */
export async function soundFileForEngine(file: string): Promise<string> {
  tidyOnce();
  await assertSoundIsWhole(file);
  if (!isFlac(file)) return file;
  // null: the file is not there, and whoever reads it says so
  return (await keptCopy(file, decodedDir(), '', (output) => writeFlacAsWav(file, output))) ?? file;
}

/**
 * The file to audition at the device's `rate`. The engine's preview player plays frame for frame, so a sound of
 * another rate would be too fast or too slow: it gets a copy at the device's rate. Any trouble gives the file itself.
 */
export async function previewFileAtRate(file: string, rate: number): Promise<string> {
  if (!Number.isFinite(rate) || rate <= 0 || !['.wav', '.aiff', '.aif'].includes(path.extname(file).toLowerCase())) return file;
  const { readAiffSampleRate, readWavSampleRate } = await import('./audio-resample');
  // What is in the file counts, as for the engine and the tool: an AIFF may be named .wav.
  const own = readWavSampleRate(file) ?? readAiffSampleRate(file);
  if (own === undefined || own === rate) return file;
  try {
    return (await keptCopy(file, previewDir(), `\0${rate}`, (output) => writeAtRate(file, output, rate))) ?? file;
  } catch (err: unknown) {
    console.warn(`[sound-file] no preview copy at ${rate} Hz, using the file itself: ${err instanceof Error ? err.message : String(err)}`);
    return file;
  }
}

/** `file` at `rate` as a float WAV: a loud loop can pass full scale when its rate changes, and 24 bits would clip it. */
async function writeAtRate(file: string, output: string, rate: number): Promise<void> {
  const { AudioToolInstallerService } = await import('./audio-tool-installer');
  const { failure, runAudioTool } = await import('./arranger/audio-tool-master');
  const part = `${output.slice(0, -'.wav'.length)}.part.wav`; // a run that is cut short leaves no half copy under the real name
  const run = await runAudioTool({ command: AudioToolInstallerService.getBinaryPath() },
    ['convert', '--input', file, '--output', part, '--sample-rate', String(rate), '--bit-depth', '32'], { timeoutMs: 30_000 });
  if (run.code !== 0) throw failure(run, `Converting "${path.basename(file)}"`);
  await fs.rename(part, output);
}

const PATHS = ['filePath', 'samplePath'] as const;
const SOUND_CALLS: ReadonlySet<string> = new Set(['audio.import', 'audio.addClip', 'sampler.setSingleSound', 'sampler.setMultiZone']);

/** The sound files that an engine call names. */
export function soundFilesOf(method: string, params: Record<string, unknown>): string[] {
  if (!SOUND_CALLS.has(method)) return [];
  const zones = Array.isArray(params.zones) ? (params.zones as Array<Record<string, unknown>>) : [];
  return [params, ...zones].flatMap((one) => PATHS.map((key) => one[key])).filter((file): file is string => typeof file === 'string');
}

/** The parameters of an engine call, with every sound file in them as the engine reads it. */
export async function withEngineSounds(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!SOUND_CALLS.has(method)) return params;
  const next = { ...params };
  for (const key of PATHS) if (typeof next[key] === 'string') next[key] = await soundFileForEngine(next[key]);
  if (Array.isArray(next.zones)) {
    const zones: unknown[] = [];
    for (const zone of next.zones as Array<Record<string, unknown>>) {
      zones.push(typeof zone.samplePath === 'string' ? { ...zone, samplePath: await soundFileForEngine(zone.samplePath) } : zone);
    }
    next.zones = zones;
  }
  return next;
}
