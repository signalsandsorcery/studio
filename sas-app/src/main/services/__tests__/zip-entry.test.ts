/** @jest-environment node */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import archiver from 'archiver';
import { unpackZip } from '../zip-entry';
import { extractZip } from '../zip-utils';

let scratch: string;
beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-zip-entry-')); });
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

const SOUND = Buffer.alloc(300_000, 'the sound of a drum ');

async function zipOf(files: Record<string, Buffer>, store: boolean): Promise<string> {
  const target = path.join(scratch, 'made.zip');
  const archive = archiver('zip', { store });
  const output = fs.createWriteStream(target);
  const closed = once(output, 'close');
  archive.pipe(output);
  for (const [name, bytes] of Object.entries(files)) archive.append(bytes, { name });
  await Promise.all([archive.finalize(), closed]);
  return target;
}

/** Change one byte of the packed data that follows the entry's name. */
function damage(zip: string, name: string): void {
  const bytes = fs.readFileSync(zip);
  const at = bytes.indexOf(name) + name.length + 1000;
  bytes[at] ^= 0xff;
  fs.writeFileSync(zip, bytes);
}

describe('unpackZip (sample packs and the sample library backup)', () => {
  it.each([['stored', true], ['compressed', false]])('unpacks every file as it was (%s)', async (_label, store) => {
    const zip = await zipOf({ 'a/one.wav': SOUND, 'two.txt': Buffer.from('two'), 'empty.txt': Buffer.alloc(0) }, store);
    const out = path.join(scratch, 'out');
    await unpackZip(zip, out);
    expect(fs.readFileSync(path.join(out, 'a', 'one.wav')).equals(SOUND)).toBe(true);
    expect(fs.readFileSync(path.join(out, 'two.txt'), 'utf8')).toBe('two');
    expect(fs.statSync(path.join(out, 'empty.txt')).size).toBe(0);
  });

  it('refuses a stored file with one changed byte, and names it', async () => {
    const zip = await zipOf({ 'one.wav': SOUND, 'two.wav': SOUND }, true);
    damage(zip, 'one.wav');
    await expect(unpackZip(zip, path.join(scratch, 'out'))).rejects.toThrow('"one.wav" in the zip file is damaged');
  });

  it('refuses a compressed file that cannot be unpacked, and ends', async () => {
    const noise = Buffer.from(Array.from({ length: 50_000 }, (_, i) => (i * i * 31 + (i >> 3)) % 251));
    const zip = await zipOf({ 'one.wav': noise }, false);
    const bytes = fs.readFileSync(zip);
    bytes.fill(0xff, bytes.indexOf('one.wav') + 100, bytes.indexOf('one.wav') + 400);
    fs.writeFileSync(zip, bytes);
    await expect(unpackZip(zip, path.join(scratch, 'out'))).rejects.toThrow('is damaged');
  });

  it.each([['stored', true], ['compressed', false]])('ends with the error of the system when a file cannot be written (%s)', async (_label, store) => {
    const zip = await zipOf({ 'one.wav': SOUND }, store);
    fs.mkdirSync(path.join(scratch, 'out', 'one.wav'), { recursive: true }); // a folder has the name
    await expect(unpackZip(zip, path.join(scratch, 'out'))).rejects.toMatchObject({ code: 'EISDIR' });
  });
});

describe('extractZip (the check of a backup)', () => {
  it('unpacks a damaged file and says which one it is', async () => {
    const zip = await zipOf({ 'audio-tracks/raw/take.wav': SOUND, 'notes.txt': SOUND, 'good.txt': SOUND }, true);
    damage(zip, 'audio-tracks/raw/take.wav');
    damage(zip, 'notes.txt');
    const { damaged } = await extractZip(zip, path.join(scratch, 'out'));
    expect([...damaged].sort()).toEqual(['audio-tracks/raw/take.wav', 'notes.txt']);
    expect(fs.existsSync(path.join(scratch, 'out', 'good.txt'))).toBe(true);
  });

  it.each([['stored', true], ['compressed', false]])('ends when a file cannot be written (%s)', async (_label, store) => {
    const zip = await zipOf({ 'notes.txt': SOUND }, store);
    fs.mkdirSync(path.join(scratch, 'out', 'notes.txt'), { recursive: true });
    await expect(extractZip(zip, path.join(scratch, 'out'))).rejects.toThrow('Corrupt entry "notes.txt"');
  });
});
