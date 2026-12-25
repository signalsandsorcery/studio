/** @jest-environment node */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { wavDamage, type WavState } from '../wav-damage';

/** One second in stereo at 44.1 kHz, unless something else is asked for. */
function wav({ kind = 1, bits = 16, said, there, before = Buffer.alloc(0) }: { kind?: number; bits?: number; said?: number; there?: number; before?: Buffer } = {}): Buffer {
  const step = (bits / 8) * 2, all = 44_100 * step;
  const head = Buffer.alloc(36), data = Buffer.alloc(8);
  head.write('RIFF\0\0\0\0WAVEfmt ', 0, 'latin1');
  head.writeUInt32LE(16, 16); head.writeUInt16LE(kind, 20); head.writeUInt16LE(2, 22); head.writeUInt32LE(44_100, 24);
  head.writeUInt32LE(44_100 * step, 28); head.writeUInt16LE(step, 32); head.writeUInt16LE(bits, 34);
  data.write('data', 0, 'latin1'); data.writeUInt32LE(said ?? all, 4);
  return Buffer.concat([head, before, data, Buffer.alloc(there ?? all)]);
}
const list = Buffer.from('LIST\x05\0\0\0INFO\0\0', 'latin1'); // an odd length is padded

describe('a WAV that is taken into a pack', () => {
  let folder: string;
  beforeAll(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-damage-')); });
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));
  const say = (bytes: Buffer): Promise<WavState> => {
    fs.writeFileSync(path.join(folder, 'Snare.wav'), bytes);
    return wavDamage(path.join(folder, 'Snare.wav'));
  };

  it.each([
    ['16 bit', wav()], ['64-bit float', wav({ kind: 3, bits: 64 })], ['a chunk of odd length before the sound', wav({ before: list })],
    ['a length that was left open', wav({ said: 0xffffffff })], ['a hundredth of a second short', wav({ there: 44_100 * 4 - 1700 })],
    ['a large chunk before the sound', wav({ before: Buffer.concat([Buffer.from('JUNK\0\0\x20\0', 'latin1'), Buffer.alloc(0x200000)]) })],
    ['an AIFF by another name', Buffer.from('FORM\0\0\0\0AIFF', 'latin1')], ['a large WAV', Buffer.from('RF64\xff\xff\xff\xffWAVE', 'latin1')],
  ])('%s is whole', async (_what, bytes) => {
    expect(await say(bytes)).toEqual({});
  });

  it.each([
    ['no sound', wav({ said: 0, there: 0 }), /^"Snare\.wav" holds no sound\.$/],
    ['nothing', Buffer.alloc(0), /^"Snare\.wav" is damaged: it has no header that can be read\. Copy or download it again\.$/],
    ['another kind of file', Buffer.from('<html>not found</html>'), /no header/], ['a header without sound', wav().subarray(0, 36), /no header/],
  ])('%s is refused in words', async (_what, bytes, words) => {
    expect(await say(bytes)).toEqual({ refused: expect.stringMatching(words) });
  });

  it('one that is cut short is used, and that is said', async () => {
    expect(await say(wav({ there: 44_100 * 2 }))).toEqual({ note: '"Snare.wav" is shorter than its header says: 50% of its sound is there.' });
  });

  it('one that is not there is named', async () => {
    expect(await wavDamage(path.join(folder, 'Gone.wav'))).toEqual({ refused: '"Gone.wav" could not be read (ENOENT).' });
  });
});
