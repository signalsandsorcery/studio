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
  dropOld(decodedDir()).catch(() => undefined); // no folder: nothing was ever written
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

async function write(file: string, output: string): Promise<string> {
  await fs.mkdir(path.dirname(output), { recursive: true });
  await dropOld(path.dirname(output));
  await writeFlacAsWav(file, output);
  return output;
}

/** The file to give to the engine or to a measurement for this sound. Throws in words for the person who chose it. */
export async function soundFileForEngine(file: string): Promise<string> {
  tidyOnce();
  await assertSoundIsWhole(file);
  if (!isFlac(file)) return file;
  const at = await fs.stat(file).catch(() => null);
  if (!at) return file; // not there: whoever reads it says so
  const output = path.join(decodedDir(), `${createHash('sha256').update(`${file}\0${at.size}\0${at.mtimeMs}`).digest('hex').slice(0, 24)}.wav`);
  if (await fs.stat(output).then(() => true, () => false)) {
    await fs.utimes(output, new Date(), new Date()); // in use: kept for another while
    return output;
  }
  let one = writing.get(output);
  if (!one) {
    one = write(file, output).finally(() => writing.delete(output));
    writing.set(output, one);
  }
  return one;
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
