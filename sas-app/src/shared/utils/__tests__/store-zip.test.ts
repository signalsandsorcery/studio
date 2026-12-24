import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from '../crc32';
import { StoreZip } from '../store-zip';

const onUnix = process.platform === 'win32' ? it.skip : it;
onUnix('a ZIP put together from pieces is one that the system reads', () => {
  const zip = new StoreZip(new Date(2026, 11, 24, 13, 30, 8));
  const text = (one: string): Uint8Array => new TextEncoder().encode(one);
  const parts = [['Song/Mix.wav', 'mix'], ['Song/Für Elise.wav', 'elise']].flatMap(([name, data]) => [zip.add(name, text(data).length, crc32(text(data))), text(data)]);
  const folder = mkdtempSync(join(tmpdir(), 'store-zip-'));
  try {
    const file = join(folder, 'song.zip');
    writeFileSync(file, Buffer.concat([...parts, ...zip.end()]));
    const said = execFileSync('python3', ['-I', '-c', 'import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nfor i in z.infolist(): print(ascii(i.filename), i.date_time, z.read(i).decode())', file], { encoding: 'utf8' });
    expect(said.trim().split('\n')).toEqual(["'Song/Mix.wav' (2026, 12, 24, 13, 30, 8) mix", "'Song/F\\xfcr Elise.wav' (2026, 12, 24, 13, 30, 8) elise"]);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
