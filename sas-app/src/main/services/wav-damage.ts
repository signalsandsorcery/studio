/**
 * Whether a WAV file can be used, by its header and its length alone: no sound is read, so a folder of them costs little.
 * It refuses only what the engine would refuse or play as silence. One that is cut short plays as far as it goes: it is used,
 * and the person is told. A size left open by a program that wrote as it went, 64-bit samples and chunks of any kind are fine.
 */
import { open } from 'fs/promises';
import * as path from 'path';

/** Sizes from here on are what a program writes when it does not know the length yet. */
const OPEN_ENDED = 0x7fff0000;
/** A file may miss this much of its last second, in parts of a second: nobody hears it. */
const MAY_MISS = 0.01;

/** `refused`: why the file cannot be used. `note`: what to say of one that can. Each is one sentence for the person who chose it. */
export interface WavState { refused?: string; note?: string }

export async function wavDamage(file: string): Promise<WavState> {
  const name = `"${path.basename(file)}"`;
  const broken = { refused: `${name} is damaged: it has no header that can be read. Copy or download it again.` };
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    return { refused: `${name} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown'}).` };
  }
  try {
    const { size } = await handle.stat();
    const at = async (offset: number, length: number): Promise<Buffer> => {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, offset);
      return buffer.subarray(0, bytesRead);
    };
    const head = await at(0, 12);
    const [kind, form] = [head.toString('latin1', 0, 4), head.toString('latin1', 8, 12)];
    // Large WAVs keep their length elsewhere, and an AIFF may bear this name: the engine reads both.
    if ((kind === 'RF64' && form === 'WAVE') || (kind === 'FORM' && form.startsWith('AIF'))) return {};
    if (kind !== 'RIFF' || form !== 'WAVE') return broken;
    let perSecond = 0;
    let sound: { said: number; there: number } | null = null;
    for (let offset = 12; offset + 8 <= size && !(perSecond && sound);) {
      const chunk = await at(offset, 8);
      if (chunk.length < 8) break;
      const [id, length] = [chunk.toString('latin1', 0, 4), chunk.readUInt32LE(4)];
      if (id === 'fmt ') {
        const fmt = await at(offset + 8, 16);
        if (fmt.length === 16) perSecond = fmt.readUInt32LE(4) * fmt.readUInt16LE(12);
      } else if (id === 'data') {
        sound = { said: length, there: Math.min(length, size - offset - 8) };
      }
      offset += 8 + length + (length % 2);
    }
    if (!perSecond || !sound) return broken;
    if (!sound.there) return { refused: `${name} holds no sound.` };
    if (sound.said < OPEN_ENDED && sound.said - sound.there > perSecond * MAY_MISS) {
      return { note: `${name} is shorter than its header says: ${Math.floor((sound.there / sound.said) * 100)}% of its sound is there.` };
    }
    return {};
  } catch (error) {
    return { refused: `${name} could not be read (${(error as NodeJS.ErrnoException).code ?? 'unknown'}).` };
  } finally {
    await handle.close();
  }
}
