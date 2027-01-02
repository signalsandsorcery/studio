/**
 * T1 (the trial path): a production core is started with `--plugin-host <staged child>` (and `--host-log-dir`) when
 * the child and its editor dylib are staged beside it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CORE_PROFILE, type LaunchSettings } from '../engine-profile';
import { HOST_CHILD_BINARY, HOST_CHILD_EDITOR_DYLIB, HOST_CHILD_EDITOR_DYLIBS, stagedHostChild } from '../core-plugin-host-path';
import { CORE_RENDER_CACHE_DIR_NAME, LEGACY_RENDER_CACHE_DIR_NAME, coreRenderCacheDirUnder, ensureCoreRenderCacheDir, isInsideSasFolder, userDataDirUnder } from '../core-render-cache';

/** The mode Windows reports for any file it may write; it has no such bits (the folder's own rights hold there). */
const mode = (unix: number): number => (process.platform === 'win32' ? 0o666 : unix);

const BASE: LaunchSettings = {
  bufferSize: 512,
  dummyDevice: false,
  crashLogDir: '/Users/x/Library/Logs',
  coreBuild: 'production',
};

describe('T1: the core launch passes the plugin host', () => {
  it('a production core gets --plugin-host and --host-log-dir', () => {
    const args = CORE_PROFILE.args(10001, {
      ...BASE,
      diagLogDir: '/d/core',
      hostLogDir: '/d/host',
      pluginHost: '/app/resources/sas-core/arm64/sas-host-child',
    });
    expect(args).toEqual([
      '--port', '10001', '--buffer-size', '512', '--crash-log', '/Users/x/Library/Logs',
      '--log-dir', '/d/core', '--host-log-dir', '/d/host',
      '--plugin-host', '/app/resources/sas-core/arm64/sas-host-child',
    ]);
  });

  it('no child staged: no --plugin-host (the core runs without plugin hosting, as before)', () => {
    expect(CORE_PROFILE.args(10001, { ...BASE, pluginHost: null })).not.toContain('--plugin-host');
    expect(CORE_PROFILE.args(10001, BASE)).not.toContain('--plugin-host');
  });

  it('a lab core never gets the plugin host', () => {
    expect(CORE_PROFILE.args(10001, { ...BASE, coreBuild: 'lab', pluginHost: '/x/sas-host-child' })).not.toContain('--plugin-host');
  });
});

describe("D-452 / S-553: the core's own render cache, outside the S&S folder, never the C++ engine's", () => {
  const legacy = '/Users/x/Library/Application Support/signals-and-sorcery/render-cache';
  const own = '/Users/x/Library/Application Support/sas-core/render-cache-core';

  it('a core given its folder gets SAS_CORE_RENDER_CACHE_DIR, over an inherited one; SAS_RENDER_CACHE_DIR never', () => {
    const env = CORE_PROFILE.env({ PATH: '/bin' }, { ...BASE, renderCacheDir: own });
    expect(env.SAS_CORE_RENDER_CACHE_DIR).toBe(own);
    expect(env.SAS_RENDER_CACHE_DIR).toBeUndefined();
    const inherited = CORE_PROFILE.env({ PATH: '/bin', SAS_RENDER_CACHE_DIR: legacy, SAS_CORE_RENDER_CACHE_DIR: '/elsewhere' }, { ...BASE, renderCacheDir: own });
    expect(inherited.SAS_CORE_RENDER_CACHE_DIR).toBe(own);
    expect(inherited.SAS_RENDER_CACHE_DIR).toBeUndefined();
  });

  it("a core with no folder (a lab core) still never gets the C++ engine's variable", () => {
    const env = CORE_PROFILE.env({ PATH: '/bin', SAS_RENDER_CACHE_DIR: legacy }, { ...BASE, renderCacheDir: null });
    expect(env.SAS_RENDER_CACHE_DIR).toBeUndefined();
    expect(env.SAS_CORE_RENDER_CACHE_DIR).toBeUndefined();
  });

  it('the folder is ~/Library/Application Support/sas-core/render-cache-core, outside the S&S folder', () => {
    expect(coreRenderCacheDirUnder('/Users/x', 'darwin').replace(/\\/g, '/')).toBe(own);
    expect(isInsideSasFolder(own, '/Users/x', 'darwin')).toBe(false);
    expect(isInsideSasFolder(legacy, '/Users/x', 'darwin')).toBe(true);
    expect(isInsideSasFolder(userDataDirUnder('/Users/x', 'darwin'), '/Users/x', 'darwin')).toBe(true);
    expect(CORE_RENDER_CACHE_DIR_NAME).not.toBe(LEGACY_RENDER_CACHE_DIR_NAME);
  });

  it('a folder inside the S&S folder is refused before it is made', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 's553-'));
    try {
      const inside = path.join(userDataDirUnder(home), 'render-cache-core');
      expect(() => ensureCoreRenderCacheDir(inside, home)).toThrow(/inside the S&S folder/);
      expect(fs.existsSync(inside)).toBe(false);
      // With no environment: LOCALAPPDATA or XDG_CACHE_HOME would lead out of this home, to the computer's own folder.
      const outside = coreRenderCacheDirUnder(home, process.platform, {});
      expect(outside.startsWith(home)).toBe(true);
      const ok = ensureCoreRenderCacheDir(outside, home);
      expect(ok).toBe(fs.realpathSync(outside));
      expect(fs.statSync(ok).mode & 0o777).toBe(mode(0o700));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('T1: the staged child beside the core', () => {
  let tmp: string;
  let coreBin: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trial-child-')));
    coreBin = path.join(tmp, 'sas-core', 'arm64', 'sas-core');
    fs.mkdirSync(path.dirname(coreBin), { recursive: true });
    fs.writeFileSync(coreBin, 'core');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('answers the child (canonical) when it and its editor dylib are staged', () => {
    fs.writeFileSync(path.join(path.dirname(coreBin), HOST_CHILD_BINARY), 'child');
    fs.writeFileSync(path.join(path.dirname(coreBin), HOST_CHILD_EDITOR_DYLIB), 'dylib');
    expect(stagedHostChild(coreBin, 'darwin')).toEqual({ path: path.join(path.dirname(coreBin), HOST_CHILD_BINARY), why: null });
  });

  it('no child, or a child without its dylib: none, with the reason', () => {
    expect(stagedHostChild(coreBin, 'darwin').path).toBeNull();
    expect(stagedHostChild(coreBin, 'darwin').why).toMatch(/no sas-host-child/);
    fs.writeFileSync(path.join(path.dirname(coreBin), HOST_CHILD_BINARY), 'child');
    const r = stagedHostChild(coreBin, 'darwin');
    expect(r.path).toBeNull();
    expect(r.why).toContain(HOST_CHILD_EDITOR_DYLIB);
  });

  it('Linux answers the child alone: it has no editor dylib', () => {
    expect(stagedHostChild(coreBin, 'linux')).toEqual({ path: null, why: expect.stringMatching(/no sas-host-child/) });
    fs.writeFileSync(path.join(path.dirname(coreBin), HOST_CHILD_BINARY), 'child');
    expect(stagedHostChild(coreBin, 'linux')).toEqual({ path: path.join(path.dirname(coreBin), HOST_CHILD_BINARY), why: null });
  });

  it('Windows answers sas-host-child.exe beside sas-core.exe (no editor dylib), canonical', () => {
    const dir = path.win32.join('C:' + path.win32.sep, 'App', 'resources', 'sas-core', 'win32-x64');
    const core = path.win32.join(dir, 'sas-core.exe');
    const child = path.win32.join(dir, 'sas-host-child.exe');
    const files = new Set<string>();
    const io = { isFile: (f: string): boolean => files.has(f), realpath: (f: string): string => f.toUpperCase() };
    expect(stagedHostChild(core, 'win32', io)).toEqual({ path: null, why: expect.stringMatching(/no sas-host-child\.exe/) });
    files.add(path.win32.join(dir, 'sas-host-child'));
    expect(stagedHostChild(core, 'win32', io).path).toBeNull();
    files.add(child);
    expect(stagedHostChild(core, 'win32', io)).toEqual({ path: child.toUpperCase(), why: null });
  });

  // #583: the exact names each platform looks up beside the core (a recording fs; nothing on disk).
  function lookups(platform: NodeJS.Platform, dir: string, present: string[]): { asked: string[]; r: { path: string | null; why: string | null } } {
    const p = platform === 'win32' ? path.win32 : path;
    const asked: string[] = [];
    const files = new Set(present.map((n) => p.join(dir, n)));
    const io = { isFile: (f: string): boolean => (asked.push(f), files.has(f)), realpath: (f: string): string => f };
    const r = stagedHostChild(p.join(dir, platform === 'win32' ? 'sas-core.exe' : 'sas-core'), platform, io);
    return { asked: asked.map((f) => p.basename(f)), r };
  }

  it('#583 darwin: sas-host-child plus its editor under either name, new name first', () => {
    const dir = '/App/Resources/sas-core/arm64';
    expect(HOST_CHILD_EDITOR_DYLIBS).toEqual(['libsummoner_editor.dylib', 'libsas_hc_editor.dylib']);
    const now = lookups('darwin', dir, ['sas-host-child', 'libsummoner_editor.dylib']);
    expect(now.asked).toEqual(['sas-host-child', 'libsummoner_editor.dylib']);
    expect(now.r).toEqual({ path: path.join(dir, 'sas-host-child'), why: null });
    const old = lookups('darwin', dir, ['sas-host-child', 'libsas_hc_editor.dylib']);
    expect(old.asked).toEqual(['sas-host-child', 'libsummoner_editor.dylib', 'libsas_hc_editor.dylib']);
    expect(old.r).toEqual({ path: path.join(dir, 'sas-host-child'), why: null });
    const none = lookups('darwin', dir, ['sas-host-child', 'libother.dylib']);
    expect(none.r.path).toBeNull();
    expect(none.r.why).toContain('libsummoner_editor.dylib or libsas_hc_editor.dylib');
  });

  it('#583 linux: sas-host-child alone, no editor library looked up', () => {
    const dir = '/opt/sas/resources/sas-core/x86_64';
    const r = lookups('linux', dir, ['sas-host-child']);
    expect(r.asked).toEqual(['sas-host-child']);
    expect(r.r).toEqual({ path: path.join(dir, 'sas-host-child'), why: null });
  });

  it('#583 win32: sas-host-child.exe alone, no editor library looked up', () => {
    const dir = path.win32.join('C:' + path.win32.sep, 'App', 'resources', 'sas-core', 'win32-x64');
    const r = lookups('win32', dir, ['sas-host-child.exe']);
    expect(r.asked).toEqual(['sas-host-child.exe']);
    expect(r.r).toEqual({ path: path.win32.join(dir, 'sas-host-child.exe'), why: null });
  });
});
