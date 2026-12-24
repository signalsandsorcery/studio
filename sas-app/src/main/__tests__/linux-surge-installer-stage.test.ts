/** @jest-environment node */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { handOffVerifiedPackage } from '../surge-manager/linux/installer-stage';
import { onlyOn } from '../../test/helpers/not-on-windows';

const linuxTest = onlyOn('linux', 'the folder that it hands over has an owner and a mode');
const packageName = 'surge-xt-linux-x64-1.3.4.deb';
const contents = Buffer.from('generated installer fixture');
const digest = createHash('sha256').update(contents).digest('hex');

async function fixture(run: (temporary: string, source: string, root: string) => Promise<void>): Promise<void> {
  const temporary = await fs.mkdtemp(join(tmpdir(), 'surge-handoff-test-'));
  try {
    const source = join(temporary, packageName);
    const root = join(temporary, `signals-and-sorcery-surge-${process.getuid?.()}`);
    await fs.writeFile(source, contents);
    await run(temporary, source, root);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

linuxTest('a deferred installer reads the verified copy after the selected pathname changes', async () => {
  await fixture(async (temporary, source) => {
    let deferredPath = '';
    await handOffVerifiedPackage(source, temporary, digest, async stagedPackage => {
      expect(stagedPackage).not.toBe(source);
      expect(basename(stagedPackage)).toBe(packageName);
      const replacement = join(temporary, 'replacement');
      await fs.writeFile(replacement, 'different bytes');
      await fs.rename(replacement, source);
      deferredPath = stagedPackage;
    });
    expect(await fs.readFile(source, 'utf8')).toBe('different bytes');
    expect(await fs.readFile(deferredPath)).toEqual(contents);
    expect((await fs.stat(deferredPath)).mode & 0o777).toBe(0o400);
    expect((await fs.stat(dirname(deferredPath))).mode & 0o777).toBe(0o700);
  });
});

linuxTest('a wrong hash refuses before launch and removes its staging directory', async () => {
  await fixture(async (temporary, source, root) => {
    const launch = jest.fn<Promise<void>, [string]>();
    await expect(handOffVerifiedPackage(source, temporary, '0'.repeat(64), launch))
      .rejects.toThrow('failed the integrity check');
    expect(launch).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual([]);
  });
});

linuxTest('a failed launch removes only its own copy and preserves an earlier handoff', async () => {
  await fixture(async (temporary, source, root) => {
    let retained = '';
    await handOffVerifiedPackage(source, temporary, digest, async file => { retained = file; });
    await expect(handOffVerifiedPackage(source, temporary, digest, async () => {
      throw new Error('No supported Ubuntu package installer is available.');
    })).rejects.toThrow('No supported Ubuntu package installer');
    expect(await fs.readdir(root)).toEqual([basename(dirname(retained))]);
    expect(await fs.readFile(retained)).toEqual(contents);
  });
});

linuxTest('a later handoff prunes only expired owned handoff directories', async () => {
  await fixture(async (temporary, source, root) => {
    let expired = '';
    await handOffVerifiedPackage(source, temporary, digest, async file => { expired = dirname(file); });
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await fs.utimes(expired, old, old);
    await fs.mkdir(join(root, 'unrelated'), { mode: 0o700 });
    await handOffVerifiedPackage(source, temporary, digest, async () => {});
    await expect(fs.stat(expired)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await fs.readdir(root)).sort()).toEqual([expect.stringMatching(/^handoff-/), 'unrelated']);
  });
});

linuxTest('a symlink in place of the staging root refuses without launching or writing through it', async () => {
  await fixture(async (temporary, source, root) => {
    const other = join(temporary, 'outside');
    await fs.mkdir(other, { mode: 0o700 });
    await fs.symlink(other, root);
    const launch = jest.fn<Promise<void>, [string]>();
    await expect(handOffVerifiedPackage(source, temporary, digest, launch))
      .rejects.toThrow('staging directory is not private');
    expect(launch).not.toHaveBeenCalled();
    expect(await fs.readdir(other)).toEqual([]);
  });
});
