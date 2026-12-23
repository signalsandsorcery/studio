/** @jest-environment node */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTempDir } from '../remove-temp-dir';
import { wholeAsar } from '../whole-asar';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const asar = require('@electron/asar') as {
  createPackage(src: string, dest: string): Promise<void>;
  extractFile(archive: string, member: string): Buffer;
};

it('an archive that is still being written is waited for', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-asar-'));
  try {
    const src = path.join(dir, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'a.txt'), 'the first');
    fs.writeFileSync(path.join(src, 'b.txt'), 'the last');
    const packed = path.join(dir, 'packed.asar');
    await asar.createPackage(src, packed);
    await wholeAsar(packed);
    const bytes = fs.readFileSync(packed);

    // The same archive, its last file 100 ms late.
    const late = path.join(dir, 'late.asar');
    fs.writeFileSync(late, bytes.subarray(0, bytes.length - 'the last'.length));
    setTimeout(() => fs.writeFileSync(late, bytes), 100);
    await wholeAsar(late);
    expect(asar.extractFile(late, 'b.txt').toString()).toBe('the last');
  } finally {
    removeTempDir(dir);
  }
});
