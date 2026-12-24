/**
 * S-305 — an engine test tier runs in a fresh scratch home (today `npm run test:core`). On 2026-10-09 the
 * v5.0.0 release ran the old tier under the real home and its test engines rewrote the real audio device
 * settings (→ the Dummy device), as on 10-01. These lock the scratch home's shape, that it
 * passes the spawning side's own check, and that the release path still goes through it.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { isolatedHomeViolation } from '../../src/test/helpers/isolated-engine-home';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { itWith } = require('../../src/test/jest/left-out') as { itWith(files: string[], name: string, run: () => void): void };

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { makeIsolatedEngineTestEnv, describeSeed, engineSettingsPath } = require('../utils/isolated-engine-test-env') as {
  makeIsolatedEngineTestEnv: (
    baseEnv: Record<string, string | undefined>,
    options?: { platform?: NodeJS.Platform; tmpRoot?: string; realHome?: string; seedPluginList?: boolean }
  ) => { env: Record<string, string | undefined>; home: string | null; cleanup: () => void; seed: SeedResult | null };
  describeSeed: (seed: SeedResult) => string;
  engineSettingsPath: (home: string, platform: NodeJS.Platform) => string;
};

type SeedResult = { status: 'seeded' | 'missing' | 'unreadable' | 'unparsable'; from: string; plugins?: number; blacklisted?: number };

const APP_ROOT = path.resolve(__dirname, '..', '..');
let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's305-'));
});
afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('makeIsolatedEngineTestEnv', () => {
  it('macOS: a FRESH home under the temp root; HOME + CFFIXED_USER_HOME point at it, with SAS_REQUIRE_ISOLATED_HOME=1', () => {
    const base = { HOME: os.userInfo().homedir, PATH: '/usr/bin', NODE_ENV: 'test' };
    const a = makeIsolatedEngineTestEnv(base, { platform: 'darwin', tmpRoot, seedPluginList: false });
    const b = makeIsolatedEngineTestEnv(base, { platform: 'darwin', tmpRoot, seedPluginList: false });
    try {
      expect(a.home).not.toBeNull();
      expect(a.home).not.toBe(b.home); // fresh per run
      expect(fs.statSync(a.home as string).isDirectory()).toBe(true);
      expect(fs.readdirSync(a.home as string)).toEqual([]);
      expect(path.dirname(a.home as string)).toBe(fs.realpathSync(tmpRoot));
      expect(a.env).toEqual({ ...base, HOME: a.home, CFFIXED_USER_HOME: a.home, SAS_REQUIRE_ISOLATED_HOME: '1' });
      expect(base.HOME).toBe(os.userInfo().homedir); // the caller's env is not touched
    } finally {
      a.cleanup();
      b.cleanup();
    }
    expect(fs.existsSync(a.home as string)).toBe(false);
  });

  it("its environment passes the spawning side's check (EngineTestClient / the tier's global setup)", () => {
    const { env, cleanup } = makeIsolatedEngineTestEnv({ HOME: os.userInfo().homedir }, { platform: 'darwin', tmpRoot, seedPluginList: false });
    try {
      expect(isolatedHomeViolation({ platform: 'darwin', env, realHome: os.userInfo().homedir })).toBe('');
      // ...while the environment it replaces does not.
      expect(isolatedHomeViolation({ platform: 'darwin', env: { HOME: os.userInfo().homedir }, realHome: os.userInfo().homedir })).not.toBe('');
    } finally {
      cleanup();
    }
  });

  it('Linux: HOME only; Windows: passed through unchanged, no home made', () => {
    const linux = makeIsolatedEngineTestEnv({ HOME: '/home/somebody' }, { platform: 'linux', tmpRoot, seedPluginList: false });
    try {
      expect(linux.env).toEqual({ HOME: linux.home, SAS_REQUIRE_ISOLATED_HOME: '1' });
    } finally {
      linux.cleanup();
    }
    const win = makeIsolatedEngineTestEnv({ USERPROFILE: 'C:\\Users\\somebody' }, { platform: 'win32', tmpRoot, seedPluginList: false });
    expect(win).toMatchObject({ env: { USERPROFILE: 'C:\\Users\\somebody' }, home: null });
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });
});

describe('the release path goes through the isolated runner', () => {
  itWith(['scripts/run-core-tests-isolated.js', 'scripts/release.js'], 'test:all runs the isolated core tier; the retired engine tier and its runner are gone', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['test:core']).toBe('node scripts/run-core-tests-isolated.js');
    expect(pkg.scripts['test:all']).toContain('npm run test:core');
    for (const gone of ['test:engine', 'test:engine:cpp', 'build:engine:tests']) expect(pkg.scripts[gone]).toBeUndefined();
    expect(Object.values(pkg.scripts).filter((cmd: string) => /test:engine|run-engine-tests-isolated|jest\.integration\.config/.test(cmd))).toEqual([]);
    for (const gone of ['scripts/run-engine-tests-isolated.js', 'jest.integration.config.js', 'src/__tests__/integration/audio-engine']) {
      expect(fs.existsSync(path.join(APP_ROOT, gone))).toBe(false);
    }
    const release = fs.readFileSync(path.join(APP_ROOT, 'scripts', 'release.js'), 'utf8');
    expect(release).not.toContain("this.exec('npm run test:engine'");
    expect(release).toContain("makeIsolatedEngineTestEnv(process.env, { labRoot: true, seedPluginList: false })");
    const stage = fs.readFileSync(path.join(APP_ROOT, 'scripts', 'build-native-core.js'), 'utf8');
    expect(stage).toContain("'scripts/run-core-tests-isolated.js'");
    const coreRunner = fs.readFileSync(path.join(APP_ROOT, 'scripts', 'run-core-tests-isolated.js'), 'utf8');
    expect(coreRunner).toContain("makeIsolatedEngineTestEnv(process.env, { labRoot: true })");
    // Nothing runs the core tier's jest config directly, around the scratch home.
    expect(release).not.toMatch(/jest[^\n]*jest\.core\.config/);
    expect(coreRunner).toContain("require('./utils/isolated-engine-test-env')");
    expect(coreRunner).toContain("'jest.core.config.js'");
  });
});

describe('S-306b: the scratch home is seeded with the real plugin list ONLY, read-only (D-122)', () => {
  const PLUGIN_LIST = [
    '<VALUE name="knownPluginList64">',
    '    <KNOWNPLUGINS>',
    '      <PLUGIN name="Surge XT" format="VST3" category="Instrument" manufacturer="Surge Synth Team" fileOrIdentifier="/Library/Audio/Plug-Ins/VST3/Surge XT.vst3" uniqueId="1" isInstrument="1"/>',
    '      <PLUGIN name="Raum" format="AudioUnit" category="Effect" manufacturer="NI" fileOrIdentifier="AudioUnit:Effects/aufx,raum,-NI-" uniqueId="2" isInstrument="0"/>',
    '      <BLACKLISTED id="/Library/Audio/Plug-Ins/VST3/Hangs On Probe.vst3"/>',
    '    </KNOWNPLUGINS>',
    '  </VALUE>',
  ].join('\n');
  const REAL = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '',
    '<PROPERTIES>',
    '  <VALUE name="audio_device_setup"><DEVICESETUP deviceType="CoreAudio" audioOutputDeviceName="Studio Interface"/></VALUE>',
    `  ${PLUGIN_LIST}`,
    '  <VALUE name="cacheSizeSamples" val="288000"/>',
    '</PROPERTIES>',
    '',
  ].join('\n');

  /** A FAKE "real home" in the temp root: these tests never read the user's real profile. */
  function fakeRealHome(platform: NodeJS.Platform, contents: string | null): { home: string; settings: string } {
    const home = fs.mkdtempSync(path.join(tmpRoot, 'fake-real-home-'));
    const settings = engineSettingsPath(home, platform);
    if (contents !== null) {
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, contents);
    }
    return { home, settings };
  }

  const sha = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

  it('copies the knownPluginList64 value (plugins + scan blacklist) and nothing else; the real file is untouched (mtime + bytes)', () => {
    const real = fakeRealHome('darwin', REAL);
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(real.settings, old, old);
    const before = { mtimeMs: fs.statSync(real.settings).mtimeMs, sha: sha(real.settings) };

    const made = makeIsolatedEngineTestEnv({ HOME: real.home }, { platform: 'darwin', tmpRoot, realHome: real.home });
    try {
      expect(made.seed).toMatchObject({ status: 'seeded', from: real.settings, plugins: 2, blacklisted: 1 });
      const seeded = fs.readFileSync(engineSettingsPath(made.home as string, 'darwin'), 'utf8');
      expect(seeded).toContain(PLUGIN_LIST);
      expect(seeded).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n\n<PROPERTIES>/);
      expect(seeded).not.toContain('audio_device_setup');
      expect(seeded).not.toContain('Studio Interface');
      expect(seeded).not.toContain('cacheSizeSamples');
      expect(describeSeed(made.seed as SeedResult)).toContain('2 plugins, 1 blacklisted; read-only copy');
    } finally {
      made.cleanup();
    }
    expect(fs.statSync(real.settings).mtimeMs).toBe(before.mtimeMs);
    expect(sha(real.settings)).toBe(before.sha);
  });

  it('opens the real file READ-ONLY and never writes it', () => {
    const real = fakeRealHome('darwin', REAL);
    // The CommonJS module object the builder calls through (an ES namespace import cannot be spied on).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fsModule = require('fs') as typeof fs;
    const reads = jest.spyOn(fsModule, 'readFileSync');
    const writes = jest.spyOn(fsModule, 'writeFileSync');
    try {
      const made = makeIsolatedEngineTestEnv({}, { platform: 'darwin', tmpRoot, realHome: real.home });
      made.cleanup();
      const realReads = reads.mock.calls.filter((c: unknown[]) => c[0] === real.settings);
      expect(realReads).toHaveLength(1);
      expect(realReads[0][1]).toEqual({ encoding: 'utf8', flag: 'r' });
      expect(writes.mock.calls.filter((c: unknown[]) => c[0] === real.settings)).toEqual([]);
    } finally {
      reads.mockRestore();
      writes.mockRestore();
    }
  });

  it('no real file, or one without a plugin list: a COLD scan as before, said in the log line', () => {
    const missing = fakeRealHome('darwin', null);
    const a = makeIsolatedEngineTestEnv({}, { platform: 'darwin', tmpRoot, realHome: missing.home });
    try {
      expect(a.seed).toMatchObject({ status: 'missing', from: missing.settings });
      expect(fs.existsSync(engineSettingsPath(a.home as string, 'darwin'))).toBe(false);
      expect(describeSeed(a.seed as SeedResult)).toContain('COLD');
    } finally {
      a.cleanup();
    }
    const noList = fakeRealHome('darwin', '<?xml version="1.0" encoding="UTF-8"?>\n<PROPERTIES>\n  <VALUE name="cacheSizeSamples" val="1"/>\n</PROPERTIES>\n');
    const b = makeIsolatedEngineTestEnv({}, { platform: 'darwin', tmpRoot, realHome: noList.home });
    try {
      expect(b.seed).toMatchObject({ status: 'unparsable' });
      expect(fs.existsSync(engineSettingsPath(b.home as string, 'darwin'))).toBe(false);
    } finally {
      b.cleanup();
    }
  });

  it('Linux reads and writes ~/.config/SAS Audio Engine; Windows seeds nothing', () => {
    const real = fakeRealHome('linux', REAL);
    expect(real.settings).toBe(path.join(real.home, '.config', 'SAS Audio Engine', 'Settings.xml'));
    const made = makeIsolatedEngineTestEnv({}, { platform: 'linux', tmpRoot, realHome: real.home });
    try {
      expect(made.seed).toMatchObject({ status: 'seeded', plugins: 2 });
      expect(fs.existsSync(path.join(made.home as string, '.config', 'SAS Audio Engine', 'Settings.xml'))).toBe(true);
    } finally {
      made.cleanup();
    }
    expect(makeIsolatedEngineTestEnv({}, { platform: 'win32', tmpRoot, realHome: real.home }).seed).toBeNull();
  });
});
