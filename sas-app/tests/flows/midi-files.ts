import { inflateRawSync } from 'node:zlib';

/** The files of a ZIP archive, stored or deflated, by name. */
export function unzip(zip: Buffer): Map<string, Buffer> {
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw Error('not a ZIP archive');
  const files = new Map<string, Buffer>();
  for (let at = zip.readUInt32LE(end + 16), left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const [packed, nameLength, extra, comment] = [zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32)];
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(from, from + packed);
    files.set(name, zip.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : Buffer.from(data));
    at += 46 + nameLength + extra + comment;
  }
  return files;
}

/** The notes that start in a MIDI file, in quarter notes from its start, its tempo, and the end marks of each of its tracks. */
export function readMidiFile(file: Buffer): { bpm: number | null; notes: { pitch: number; beat: number }[]; ends: number[] } {
  if (file.toString('latin1', 0, 4) !== 'MThd') throw Error('not a MIDI file');
  const ticks = file.readUInt16BE(12);
  const notes: { pitch: number; beat: number }[] = [];
  const ends: number[] = [];
  let bpm: number | null = null;
  let at = 14;
  const number = (): number => {
    let value = 0;
    for (;;) {
      const byte = file[at++];
      value = value * 128 + (byte & 0x7f);
      if (byte < 0x80) return value;
    }
  };
  while (at + 8 <= file.length) {
    const end = at + 8 + file.readUInt32BE(at + 4);
    at += 8;
    let now = 0;
    let status = 0;
    let marks = 0;
    while (at < end) {
      now += number();
      if (file[at] >= 0x80) status = file[at++];
      if (status === 0xff) {
        const type = file[at++];
        const length = number();
        if (type === 0x2f) marks++;
        if (type === 0x51) bpm = 60_000_000 / file.readUIntBE(at, 3);
        at += length;
      } else if (status >= 0xf0) {
        at += number();
      } else {
        if (status >> 4 === 9 && file[at + 1] > 0) notes.push({ pitch: file[at], beat: now / ticks });
        at += status >> 4 === 0xc || status >> 4 === 0xd ? 1 : 2;
      }
    }
    ends.push(marks);
    at = end;
  }
  return { bpm, notes, ends };
}
