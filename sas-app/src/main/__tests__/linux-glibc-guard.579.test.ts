/**
 * #579 (D-872): Linux below the glibc floor is refused with the requirement and the remedy; the floor is the .deb's own
 * `libc6 (>= …)` dependency; other platforms and an unknown version are never refused.
 */
import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { LINUX_GLIBC_FLOOR, glibcRefusalMessage, linuxGlibcRefusal, runtimeGlibcVersion } from '../linux-glibc-guard';

describe('#579: the Linux glibc floor', () => {
  it('refuses below the floor, naming the requirement, what this system has and the remedy', () => {
    for (const old of ['2.31', '2.17', '2.33', '2.33.9']) {
      const message = linuxGlibcRefusal('linux', () => old);
      expect(message).toBe(glibcRefusalMessage(old));
      expect(message).toContain('Ubuntu 22.04 or newer');
      expect(message).toContain(`(glibc) ${LINUX_GLIBC_FLOOR} or newer`);
      expect(message).toContain(`This system has glibc ${old}`);
      expect(message).toContain('Update the system');
    }
  });

  it('runs at or above the floor (numeric, not string, comparison)', () => {
    for (const ok of ['2.34', '2.35', '2.39', '2.100', '3.0']) expect(linuxGlibcRefusal('linux', () => ok)).toBeNull();
  });

  it('never refuses off Linux or when the version is unknown', () => {
    const never = (): string => { throw new Error('not asked'); };
    expect(linuxGlibcRefusal('darwin', never)).toBeNull();
    expect(linuxGlibcRefusal('win32', never)).toBeNull();
    expect(linuxGlibcRefusal('linux', () => null)).toBeNull();
  });

  it('the floor is the .deb\'s libc6 dependency', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as {
      build: { deb: { fpm: string[] } };
    };
    const dep = pkg.build.deb.fpm.find(a => a.startsWith('--depends=libc6'));
    expect(dep).toBe(`--depends=libc6 (>= ${LINUX_GLIBC_FLOOR})`);
  });

  it('reads this process\'s glibc from Node\'s report on a glibc Linux', () => {
    const v = runtimeGlibcVersion();
    if (process.platform === 'linux' && v !== null) expect(v).toMatch(/^\d+(\.\d+)+$/);
    else expect(v === null || /^\d+(\.\d+)+$/.test(v)).toBe(true);
  });

  it('runs in main-entry right after the AppImage sandbox guard, before anything else loads', () => {
    const entry = fs.readFileSync(path.join(__dirname, '..', 'main-entry.ts'), 'utf8');
    const sandbox = entry.indexOf('appImageSandboxRefusal(process.platform');
    const glibc = entry.indexOf('linuxGlibcRefusal(process.platform)');
    const index = entry.indexOf("await import('./index')");
    expect(sandbox).toBeGreaterThan(-1);
    expect(glibc).toBeGreaterThan(sandbox);
    expect(index).toBeGreaterThan(glibc);
  });
});
