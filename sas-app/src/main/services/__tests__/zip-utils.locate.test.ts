/** @jest-environment node */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { COLLIDING_AUDIO_DIR, extractZip, locateArchive } from '../zip-utils';

let scratch: string;

async function zipOf(target: string, entries: Array<{ name: string; bytes: Buffer }>): Promise<string> {
  const archive = archiver('zip');
  const output = fs.createWriteStream(target);
  const closed = once(output, 'close');
  archive.pipe(output);
  // archiver writes appended entries in call order, so the archive keeps exactly this order.
  for (const entry of entries) {
    archive.append(entry.bytes, { name: entry.name });
  }
  await Promise.all([archive.finalize(), closed]);
  return target;
}

const md5 = (bytes: Buffer): string => createHash('md5').update(bytes).digest('hex');

describe('extractZip and locateArchive keep every recording entry', () => {
  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-zip-locate-'));
  });
  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  const one = Buffer.from('first recording');
  const two = Buffer.from('second recording');
  const name = 'audio-tracks/raw/take.wav';

  interface Order { label: string; order: Buffer[]; wanted: Buffer }
  const orders: Order[] = [
    { label: 'the first of first,second', order: [one, two], wanted: one },
    { label: 'the second of first,second', order: [one, two], wanted: two },
    { label: 'the first of second,first', order: [two, one], wanted: two },
    { label: 'the second of second,first', order: [two, one], wanted: one },
  ];
  it.each(orders)('a name listed twice resolves to the copy matching its checksum ($label)', async ({ order, wanted }) => {
    const zip = await zipOf(path.join(scratch, 'twice.sasproj'), order.map(bytes => ({ name, bytes })));
    const extracted = await extractZip(zip, path.join(scratch, 'out'));
    expect(extracted.audio.get(name)).toHaveLength(2);
    const located = await locateArchive(extracted, { [name]: md5(wanted) });
    expect(fs.readFileSync(located.locate(name))).toEqual(wanted);
    expect(located.conflicts).toEqual([{ archivePath: name, entries: 2, kept: 'checksum' }]);
    expect(located.extraEntries).toBe(1);
  });

  it('keeps the last copy when no checksum matches, as earlier versions did', async () => {
    const zip = await zipOf(path.join(scratch, 'unmatched.sasproj'), [{ name, bytes: one }, { name, bytes: two }]);
    const located = await locateArchive(await extractZip(zip, path.join(scratch, 'out')), undefined);
    expect(fs.readFileSync(located.locate(name))).toEqual(two);
    expect(located.conflicts).toEqual([{ archivePath: name, entries: 2, kept: 'last' }]);
  });

  it('treats identical repeats as one recording', async () => {
    const zip = await zipOf(path.join(scratch, 'same.sasproj'), [{ name, bytes: one }, { name, bytes: one }]);
    const located = await locateArchive(await extractZip(zip, path.join(scratch, 'out')), undefined);
    expect(fs.readFileSync(located.locate(name))).toEqual(one);
    expect(located.conflicts).toEqual([]);
    expect(located.extraEntries).toBe(0);
  });

  it.each([
    ['case', 'audio-tracks/raw/Take.wav', 'audio-tracks/raw/take.wav'],
    ['Unicode form', 'audio-tracks/raw/café.wav'.normalize('NFC'), 'audio-tracks/raw/café.wav'.normalize('NFD')],
  ])('twins that differ only by %s each keep their own bytes', async (_kind, first, second) => {
    const zip = await zipOf(path.join(scratch, 'twins.sasproj'), [{ name: first, bytes: one }, { name: second, bytes: two }]);
    const located = await locateArchive(await extractZip(zip, path.join(scratch, 'out')), {
      [first]: md5(one), [second]: md5(two),
    });
    expect(fs.readFileSync(located.locate(first))).toEqual(one);
    expect(fs.readFileSync(located.locate(second))).toEqual(two);
    // Whichever twin went to the colliding folder keeps its extension.
    expect(path.extname(located.locate(first))).toBe('.wav');
    expect(path.extname(located.locate(second))).toBe('.wav');
    expect(located.conflicts).toEqual([]);
  });

  it.each([COLLIDING_AUDIO_DIR, COLLIDING_AUDIO_DIR.toUpperCase()])('refuses an archive entry inside the reserved collision folder (%s)', async folder => {
    const zip = await zipOf(path.join(scratch, 'reserved.sasproj'), [{ name: `${folder}/0`, bytes: one }]);
    await expect(extractZip(zip, path.join(scratch, 'out'))).rejects.toThrow(/Unexpected archive entry/);
  });
});
