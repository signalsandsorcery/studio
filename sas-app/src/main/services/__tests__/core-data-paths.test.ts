/**
 * @jest-environment node
 *
 * The app and the engine core agree on the core's folders: `data/core-data-paths.json` is held byte for byte by the
 * core (sas-engine-core `crates/core/tests/data/core-data-paths.json`, checked there by `scan_record::dir`), and both
 * sides pin its SHA-256, so an edit on one side alone fails that side's tests.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from '@jest/globals';
import { coreCacheDirUnder, coreDataDirUnder, coreRenderCacheDirUnder, localAppDataUnder, userDataDirUnder } from '../core-render-cache';

interface Case { os: NodeJS.Platform; home: string; localAppData?: string; env: Record<string, string>; dataDir: string; cacheDir: string; recBase?: string }

const FILE = path.join(__dirname, 'data', 'core-data-paths.json');
const PINNED_SHA256 = 'f25747e72852c94f1f4c241bf749c2ff590162de44f3d0671100636c2dc656f1';

describe("the core's folders, as the core computes them", () => {
  const bytes = fs.readFileSync(FILE);
  const doc = JSON.parse(bytes.toString('utf8')) as { schema: string; cases: Case[] };

  it('holds the vectors the core holds (pinned on both sides)', () => {
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(PINNED_SHA256);
    expect(doc.schema).toBe('sas-core-data-paths/1');
    expect(doc.cases.filter(c => c.os === 'linux').length).toBeGreaterThanOrEqual(4);
    expect(doc.cases.filter(c => c.os === 'darwin').length).toBeGreaterThanOrEqual(1);
    expect(doc.cases.filter(c => c.os === 'win32').length).toBeGreaterThanOrEqual(2);
    expect(doc.cases.filter(c => c.os === 'linux' && c.env.XDG_CONFIG_HOME !== undefined).length).toBeGreaterThanOrEqual(3);
  });

  it.each(doc.cases.map(c => [`${c.os} ${JSON.stringify(c.env)}`, c] as const))('%s', (_name: string, c: Case) => {
    // The macOS and Linux folders are joined with this system's separator; only their own system uses them.
    const own = (p: string): string => (c.os === 'win32' ? p : p.replace(/\\/g, '/'));
    expect(own(coreDataDirUnder(c.home, c.os, c.env, c.localAppData))).toBe(c.dataDir);
    expect(own(coreCacheDirUnder(c.home, c.os, c.env, c.localAppData))).toBe(c.cacheDir);
    const join = c.os === 'win32' ? path.win32.join : path.posix.join;
    expect(own(coreRenderCacheDirUnder(c.home, c.os, c.env, c.localAppData))).toBe(join(c.cacheDir, 'render-cache-core'));
    // #590: the core's recording store is `recordings/` in the app's userData (none named for win32 yet).
    if (c.os === 'win32') expect(c.recBase).toBeUndefined();
    else expect(own(join(userDataDirUnder(c.home, c.os, undefined, c.env), 'recordings'))).toBe(c.recBase);
  });

  it('on Windows reads LOCALAPPDATA only when absolute, and never the roaming folder', () => {
    const home = 'C:' + path.win32.sep + path.win32.join('Users', 'u');
    const local = path.win32.join(home, 'AppData', 'Local');
    expect(localAppDataUnder(home, {})).toBe(local);
    expect(localAppDataUnder(home, { LOCALAPPDATA: 'rel' })).toBe(local);
    const other = 'D:' + path.win32.sep + 'L';
    expect(coreDataDirUnder(home, 'win32', { LOCALAPPDATA: other, APPDATA: 'R:' + path.win32.sep + 'x' }))
      .toBe(path.win32.join(other, 'signals-and-sorcery', 'sas-core'));
  });

  it('on Linux never names a Library folder', () => {
    for (const c of doc.cases.filter(x => x.os === 'linux')) {
      expect(coreDataDirUnder(c.home, 'linux', c.env)).not.toContain('Library');
      expect(coreRenderCacheDirUnder(c.home, 'linux', c.env)).not.toContain('Library');
    }
  });
});
