/** @jest-environment node */
import { deflateRawSync } from 'node:zlib';
import { filesInZip } from '../browserZip';

type Entry = { name: string; body: Buffer; stored?: boolean; flags?: number; says?: number };
function zip(entries: Entry[]): Blob & { name: string } {
  const [bodies, list]: Buffer[][] = [[], []];
  let at = 0;
  for (const { name, body, stored, flags = 0, says = body.length } of entries) {
    const packed = stored ? body : deflateRawSync(body);
    const file = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(file.length, 26);
    head.writeUInt16LE(4, 28);
    const row = Buffer.alloc(46);
    row.writeUInt32LE(0x02014b50, 0);
    row.writeUInt16LE(flags, 8);
    row.writeUInt16LE(stored ? 0 : 8, 10);
    row.writeUInt32LE(packed.length, 20);
    row.writeUInt32LE(says, 24);
    row.writeUInt16LE(file.length, 28);
    row.writeUInt32LE(at, 42);
    bodies.push(head, file, Buffer.alloc(4), packed);
    list.push(row, file);
    at += 34 + file.length + packed.length;
  }
  const rows = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(rows.length, 12);
  end.writeUInt32LE(at, 16);
  return Object.assign(new Blob([Buffer.concat([...bodies, rows, end, Buffer.from('a comment')])]), { name: 'Pack.zip' });
}
const long = Buffer.alloc(300_000, 'abcdefg');

it('gives each file with its folders and its bytes, packed or not, and leaves hidden ones out', async () => {
  const files = await filesInZip(zip([
    { name: 'Kit/', body: Buffer.alloc(0), stored: true }, { name: 'Kit/Kicks/Tüf.wav', body: long }, { name: 'a.wav', body: Buffer.from('hello'), stored: true },
    { name: '__MACOSX/Kit/._a.wav', body: long }, { name: 'Kit/.DS_Store', body: long },
  ]));
  expect(files.map(f => [f.path, f.name, f.size])).toEqual([['Kit/Kicks/Tüf.wav', 'Tüf.wav', 300_000], ['a.wav', 'a.wav', 5]]);
  expect(Buffer.from(await files[0].arrayBuffer()).equals(long)).toBe(true);
  expect(Buffer.from(await files[1].arrayBuffer()).toString()).toBe('hello');
});

it('never unpacks more than the list says', async () => {
  const [more] = await filesInZip(zip([{ name: 'a.wav', body: long, says: 10 }]));
  await expect(more.arrayBuffer()).rejects.toThrow('a.wav is damaged');
  const [less] = await filesInZip(zip([{ name: 'a.wav', body: long, says: 400_000 }]));
  await expect(less.arrayBuffer()).rejects.toThrow('a.wav is damaged');
});

it('says what to do with a locked file and with one that is no ZIP', async () => {
  await expect(filesInZip(zip([{ name: 'a.wav', body: long, flags: 1 }]))).rejects.toThrow('has a password. Unpack it');
  for (const bad of [Buffer.from('nothing'), Buffer.alloc(0)]) {
    await expect(filesInZip(Object.assign(new Blob([bad]), { name: 'x.zip' }))).rejects.toThrow('could not be read as a ZIP. Unpack it');
  }
});
