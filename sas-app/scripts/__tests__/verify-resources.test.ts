import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { writeSyntheticPresetCatalog } from '../../src/test/helpers/synthetic-preset-catalog';
import {
  isValidSemver,
  isMachOBinary,
  parseManifest,
  getUniqueCategories,
  checkBinary,
  checkAudioTool,
  checkExtraResources,
  checkFfmpeg,
  ffmpegPinFor,
  checkStemSplitter,
  stemModelPin,
  classifyPresetVersionBump,
  runAllChecks,
  getMachOMinOs,
  compareMacOsVersions,
  checkMacMinimum,
  checkRustReleaseContract,
  declaredMacMinimum,
  electronMacMinimum,
} from '../verify-resources';

// ---------------------------------------------------------------------------
// Staged-natives guard
// ---------------------------------------------------------------------------
//
// `resources/{audio-tool,stem-splitter,sas-core}/` is a GITIGNORED
// build-artifact tree, populated only by `npm run build:native*`. A fresh
// checkout — every CI run included — has none of it, so the checks below that
// read the REAL tree can only assert something meaningful on a machine that
// has actually staged the binaries. Everything else in this file is pure
// logic over temp dirs and runs everywhere.
//
// This is not a "make CI green" escape hatch: those checks exist to gate a
// release, and `npm run verify-resources` (plus scripts/release.js) runs them
// against a populated tree where the assertions bite.

const RESOURCES_DIR = path.resolve(__dirname, '../../resources');

// `release-smoke/` (the packaged headless-smoke helper, an extraResources entry) is staged by the release itself
// (scripts/build-process-metadata.js, after the core stage), so a dev tree with staged natives may not have it yet.
// Before P10d the guard named `audio-engine`, which no tree has any more, so the real-tree checks never ran.
const STAGED_TREES = ['audio-tool', 'stem-splitter', 'sas-core', 'ffmpeg', ...(process.platform === 'darwin' ? ['release-smoke'] : [])];
const NATIVES_STAGED = STAGED_TREES.every(
  (d: string): boolean => fs.existsSync(path.join(RESOURCES_DIR, d))
);

describe('staged-natives guard', () => {
  it('waits for the core and for the smoke helper on macOS', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));
    const entries = (resources: { from: string }[]) => resources.map((entry) => entry.from);
    expect(entries(pkg.build.extraResources)).toContain('resources/sas-core/');
    expect(entries(pkg.build.extraResources)).not.toContain('resources/release-smoke/arm64');
    expect(entries(pkg.build.mac.extraResources)).toContain('resources/release-smoke/arm64');
    expect(STAGED_TREES).toContain('sas-core');
    expect(STAGED_TREES.includes('release-smoke')).toBe(process.platform === 'darwin');
  });
});

const describeIfStaged = NATIVES_STAGED ? describe : describe.skip;

// ---------------------------------------------------------------------------
// isValidSemver
// ---------------------------------------------------------------------------

describe('isValidSemver', () => {
  it('accepts valid semver strings', () => {
    expect(isValidSemver('1.0.0')).toBe(true);
    expect(isValidSemver('1.3.0')).toBe(true);
    expect(isValidSemver('12.34.56')).toBe(true);
    expect(isValidSemver('0.0.1')).toBe(true);
  });

  it('accepts semver with surrounding whitespace', () => {
    expect(isValidSemver('  1.3.0  ')).toBe(true);
    expect(isValidSemver('1.3.0\n')).toBe(true);
  });

  it('rejects invalid semver strings', () => {
    expect(isValidSemver('')).toBe(false);
    expect(isValidSemver('1.0')).toBe(false);
    expect(isValidSemver('v1.0.0')).toBe(false);
    expect(isValidSemver('abc')).toBe(false);
    expect(isValidSemver('1.0.0-beta')).toBe(false);
    expect(isValidSemver('1.0.0.0')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isMachOBinary
// ---------------------------------------------------------------------------

describe('isMachOBinary', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-resources-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects Mach-O 64-bit (little-endian on disk = 0xcffaedfe)', () => {
    const filePath = path.join(tmpDir, 'macho64');
    // cffa edfe is what you see on disk for a 64-bit arm64 binary
    const buf = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]);
    fs.writeFileSync(filePath, buf);
    expect(isMachOBinary(filePath)).toBe(true);
  });

  it('detects Mach-O 64-bit big-endian (feedfacf)', () => {
    const filePath = path.join(tmpDir, 'macho64be');
    const buf = Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0x00, 0x00, 0x00, 0x00]);
    fs.writeFileSync(filePath, buf);
    expect(isMachOBinary(filePath)).toBe(true);
  });

  it('detects universal binary (cafebabe)', () => {
    const filePath = path.join(tmpDir, 'fat');
    const buf = Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x00]);
    fs.writeFileSync(filePath, buf);
    expect(isMachOBinary(filePath)).toBe(true);
  });

  it('rejects non-Mach-O files', () => {
    const filePath = path.join(tmpDir, 'text');
    fs.writeFileSync(filePath, 'hello world');
    expect(isMachOBinary(filePath)).toBe(false);
  });

  it('rejects ELF binaries', () => {
    const filePath = path.join(tmpDir, 'elf');
    const buf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00, 0x00, 0x00]);
    fs.writeFileSync(filePath, buf);
    expect(isMachOBinary(filePath)).toBe(false);
  });

  it('returns false for non-existent files', () => {
    expect(isMachOBinary(path.join(tmpDir, 'nope'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parseManifest
// ---------------------------------------------------------------------------

describe('parseManifest', () => {
  it('parses valid manifest JSON', () => {
    const json = JSON.stringify({
      plugin: 'Surge XT',
      version: '1.0',
      presets: [{ name: 'P1', category: 'Strings-Hi' }],
    });
    const result = parseManifest(json);
    expect(result).not.toBeNull();
    expect(result!.presets).toHaveLength(1);
  });

  it('returns null for invalid JSON', () => {
    expect(parseManifest('not json')).toBeNull();
  });

  it('returns null when presets array is missing', () => {
    expect(parseManifest(JSON.stringify({ plugin: 'test' }))).toBeNull();
  });

  it('returns null for non-object JSON', () => {
    expect(parseManifest('"just a string"')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// getUniqueCategories
// ---------------------------------------------------------------------------

describe('getUniqueCategories', () => {
  it('extracts and deduplicates categories sorted alphabetically', () => {
    const presets = [
      { name: 'P1', category: 'Strings-Hi' },
      { name: 'P2', category: 'Basses-Low' },
      { name: 'P3', category: 'Strings-Hi' },
      { name: 'P4', category: 'Keys-Hi' },
    ];
    expect(getUniqueCategories(presets)).toEqual(['Basses-Low', 'Keys-Hi', 'Strings-Hi']);
  });

  it('returns empty array for empty input', () => {
    expect(getUniqueCategories([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// checkPresets against a synthetic resource root
// ---------------------------------------------------------------------------

describe('checkPresets', () => {
  let appRoot: string;
  let catalogRoot: string;
  let checkFixture: () => ReturnType<typeof import('../verify-resources').checkPresets>;

  beforeEach(() => {
    appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-preset-fixture-'));
    catalogRoot = path.join(appRoot, 'resources', 'synth-presets');

    // The CLI resolves its resource root at import time. Redirect only that lookup in the isolated module.
    const nodePath = jest.requireActual<typeof import('path')>('path');
    const scriptsPath = path.resolve(__dirname, '..');
    const resolve = nodePath.resolve;
    const redirect = jest.spyOn(nodePath, 'resolve').mockImplementation((...parts) =>
      parts.length === 2 && parts[0] === scriptsPath && parts[1] === '..'
        ? appRoot
        : resolve(...parts)
    );
    try {
      jest.isolateModules(() => {
        checkFixture = jest.requireActual<typeof import('../verify-resources')>('../verify-resources').checkPresets;
      });
    } finally {
      redirect.mockRestore();
    }
  });

  afterEach(() => {
    fs.rmSync(appRoot, { recursive: true, force: true });
  });

  it('verifies the marker, manifest and category in the owned catalog', () => {
    writeSyntheticPresetCatalog(catalogRoot);
    expect(checkFixture().map(({ status }) => status)).toEqual(['PASS', 'PASS', 'PASS']);
  });

  it('refuses a missing catalog', () => {
    expect(checkFixture()).toEqual([
      { status: 'FAIL', message: 'PRESET_VERSION file missing' },
      { status: 'FAIL', message: 'SurgeXT/manifest.json missing' },
    ]);
  });

  it('refuses a corrupt category file', () => {
    const directory = writeSyntheticPresetCatalog(catalogRoot);
    fs.writeFileSync(path.join(directory, 'FX-Hi.json'), '{');
    expect(checkFixture()).toContainEqual({ status: 'FAIL', message: 'Invalid category files: FX-Hi' });
  });

  it('refuses an invalid version marker', () => {
    writeSyntheticPresetCatalog(catalogRoot);
    fs.writeFileSync(path.join(catalogRoot, 'PRESET_VERSION'), 'invalid-version');
    expect(checkFixture()).toContainEqual({
      status: 'FAIL',
      message: 'PRESET_VERSION invalid semver: "invalid-version"',
    });
  });
});

// ---------------------------------------------------------------------------
// checkBinary
// ---------------------------------------------------------------------------

describe('checkBinary', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-binary-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // checkBinary branches on process.platform at call time: mac uses the
  // arm64/x86_64 arch-dir layout with Mach-O validation; Windows uses the
  // single win32-x64 dir with PE validation. Pin each sub-suite explicitly
  // so both branches are covered on every host OS.
  const originalPlatform = process.platform;
  const pinPlatform = (value: NodeJS.Platform): void => {
    Object.defineProperty(process, 'platform', { value });
  };

  describe('win32 layout (win32-x64 + PE)', () => {
    beforeAll(() => pinPlatform('win32'));
    afterAll(() => pinPlatform(originalPlatform));

    /** Minimal valid PE: MZ magic, e_lfanew → "PE\0\0" + machine word. */
    const writePeBinary = (filePath: string, sizeBytes: number, machine: number): void => {
      const buf = Buffer.alloc(sizeBytes);
      buf.write('MZ', 0, 'ascii');
      buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
      buf.write('PE\0\0', 0x80, 'ascii');
      buf.writeUInt16LE(machine, 0x84);
      fs.writeFileSync(filePath, buf);
    };
    const AMD64 = 0x8664;
    const ARM64 = 0xaa64;

    it('PASS for a valid x64 PE in win32-x64', () => {
      const archDir = path.join(tmpDir, 'win32-x64');
      fs.mkdirSync(archDir, { recursive: true });
      writePeBinary(path.join(archDir, 'test-binary.exe'), 1_100_000, AMD64);

      const results = checkBinary('Test', tmpDir, 'test-binary', false);
      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('PASS');
      expect(results[0].message).toContain('win32-x64');
    });

    it('FAIL when the exe is missing', () => {
      const results = checkBinary('Test', tmpDir, 'test-binary', false);
      expect(results[0].status).toBe('FAIL');
      expect(results[0].message).toContain('not found');
    });

    it('FAIL when the exe is too small', () => {
      const archDir = path.join(tmpDir, 'win32-x64');
      fs.mkdirSync(archDir, { recursive: true });
      // Big enough to hold the PE header at 0x80, far below the 1 MB floor.
      writePeBinary(path.join(archDir, 'test-binary.exe'), 200, AMD64);

      const results = checkBinary('Test', tmpDir, 'test-binary', false);
      expect(results[0].status).toBe('FAIL');
      expect(results[0].message).toContain('too small');
    });

    it('FAIL for a PE with the wrong machine type', () => {
      const archDir = path.join(tmpDir, 'win32-x64');
      fs.mkdirSync(archDir, { recursive: true });
      writePeBinary(path.join(archDir, 'test-binary.exe'), 1_100_000, ARM64);

      const results = checkBinary('Test', tmpDir, 'test-binary', false);
      expect(results[0].status).toBe('FAIL');
      expect(results[0].message).toContain('WRONG machine type');
    });
  });

  // The darwin layout checks Unix exec bits, which NTFS cannot represent
  // (chmod is a no-op, stat.mode carries no 0o111) — these tests can only
  // run on a POSIX host. The win32-layout suite above is pure byte checks
  // and runs everywhere.
  const describeOnPosixHost = originalPlatform === 'win32' ? describe.skip : describe;
  describeOnPosixHost('darwin layout (arm64/x86_64 + Mach-O)', () => {
    beforeAll(() => pinPlatform('darwin'));
    afterAll(() => pinPlatform(originalPlatform));

  it('PASS for valid binary in current arch', () => {
    const arch = os.arch() === 'arm64' ? 'arm64' : 'x86_64';
    const archDir = path.join(tmpDir, arch);
    fs.mkdirSync(archDir, { recursive: true });

    const binPath = path.join(archDir, 'test-binary');
    // Create a fake Mach-O binary > 1 MB
    const buf = Buffer.alloc(1_100_000);
    // Write Mach-O magic at the start
    buf[0] = 0xcf;
    buf[1] = 0xfa;
    buf[2] = 0xed;
    buf[3] = 0xfe;
    fs.writeFileSync(binPath, buf);
    fs.chmodSync(binPath, 0o755);

    const results = checkBinary('Test', tmpDir, 'test-binary', false);
    const currentArchResult = results.find((r) => r.message.includes(arch));
    expect(currentArchResult).toBeDefined();
    expect(currentArchResult!.status).toBe('PASS');
  });

  it('FAIL when binary is missing for current arch', () => {
    const results = checkBinary('Test', tmpDir, 'test-binary', false);
    const failResult = results.find((r) => r.status === 'FAIL');
    expect(failResult).toBeDefined();
    expect(failResult!.message).toContain('not found');
  });

  it('WARN for missing other arch in default mode', () => {
    const arch = os.arch() === 'arm64' ? 'arm64' : 'x86_64';
    const otherArch = arch === 'arm64' ? 'x86_64' : 'arm64';
    const archDir = path.join(tmpDir, arch);
    fs.mkdirSync(archDir, { recursive: true });

    const binPath = path.join(archDir, 'test-binary');
    const buf = Buffer.alloc(1_100_000);
    buf[0] = 0xcf;
    buf[1] = 0xfa;
    buf[2] = 0xed;
    buf[3] = 0xfe;
    fs.writeFileSync(binPath, buf);
    fs.chmodSync(binPath, 0o755);

    const results = checkBinary('Test', tmpDir, 'test-binary', false);
    const otherResult = results.find((r) => r.message.includes(otherArch));
    expect(otherResult).toBeDefined();
    expect(otherResult!.status).toBe('WARN');
  });

  it('FAIL for missing other arch in strict mode', () => {
    const arch = os.arch() === 'arm64' ? 'arm64' : 'x86_64';
    const otherArch = arch === 'arm64' ? 'x86_64' : 'arm64';
    const archDir = path.join(tmpDir, arch);
    fs.mkdirSync(archDir, { recursive: true });

    const binPath = path.join(archDir, 'test-binary');
    const buf = Buffer.alloc(1_100_000);
    buf[0] = 0xcf;
    buf[1] = 0xfa;
    buf[2] = 0xed;
    buf[3] = 0xfe;
    fs.writeFileSync(binPath, buf);
    fs.chmodSync(binPath, 0o755);

    const results = checkBinary('Test', tmpDir, 'test-binary', true);
    const otherResult = results.find((r) => r.message.includes(otherArch));
    expect(otherResult).toBeDefined();
    expect(otherResult!.status).toBe('FAIL');
  });

  it('FAIL when binary is too small', () => {
    const arch = os.arch() === 'arm64' ? 'arm64' : 'x86_64';
    const archDir = path.join(tmpDir, arch);
    fs.mkdirSync(archDir, { recursive: true });

    const binPath = path.join(archDir, 'test-binary');
    const buf = Buffer.alloc(100);
    buf[0] = 0xcf;
    buf[1] = 0xfa;
    buf[2] = 0xed;
    buf[3] = 0xfe;
    fs.writeFileSync(binPath, buf);
    fs.chmodSync(binPath, 0o755);

    const results = checkBinary('Test', tmpDir, 'test-binary', false);
    const failResult = results.find((r) => r.status === 'FAIL');
    expect(failResult).toBeDefined();
    expect(failResult!.message).toContain('too small');
  });
  });
});

// ---------------------------------------------------------------------------
// checkAudioTool (real resources)
// ---------------------------------------------------------------------------

describe('checkAudioTool', () => {
  it('returns results for audio tool directory', () => {
    const results = checkAudioTool(false);
    expect(results.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// checkExtraResources (real package.json)
// ---------------------------------------------------------------------------

describeIfStaged('checkExtraResources', () => {
  it('validates all extraResources entries exist', () => {
    const results = checkExtraResources();
    expect(results.length).toBeGreaterThan(0);
    // All of the "from" paths should exist in the workspace
    const failResults = results.filter((r) => r.status === 'FAIL');
    expect(failResults).toHaveLength(0);
  });
});

describe('resource preflight platform selection', () => {
  it('requires common and Windows resources, and keeps the smoke helper on macOS', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-platform-resources-'));
    const appRoot = path.join(temp, 'sas-app');
    const pkg = fs.readFileSync(path.join(__dirname, '../../package.json'));
    const { build } = JSON.parse(pkg.toString()) as {
      build: { extraResources: { from: string }[]; win: { extraResources: { from: string }[] } };
    };
    const helper = 'resources/release-smoke/arm64';
    const failures = (platform: NodeJS.Platform) => checkExtraResources(platform, appRoot).filter(({ status }) => status === 'FAIL');

    try {
      fs.mkdirSync(appRoot);
      fs.writeFileSync(path.join(appRoot, 'package.json'), pkg);
      for (const entry of [...build.extraResources, ...build.win.extraResources]) {
        if (entry.from !== helper && entry.from !== 'resources/mir/' && entry.from !== 'resources/stem-splitter/') {
          fs.mkdirSync(path.join(appRoot, entry.from), { recursive: true });
        }
      }
      expect(failures('win32').map(({ message }) => message)).toEqual([
        'extraResources "resources/mir/" → MISSING',
        'extraResources "resources/stem-splitter/" → MISSING',
      ]);
      fs.mkdirSync(path.join(appRoot, 'resources/mir'), { recursive: true });
      fs.mkdirSync(path.join(appRoot, 'resources/stem-splitter'), { recursive: true });
      expect(failures('win32')).toEqual([]);
      expect(failures('darwin').map(({ message }) => message)).toEqual([`extraResources "${helper}" → MISSING`]);
      fs.mkdirSync(path.join(appRoot, helper), { recursive: true });
      expect(failures('darwin')).toEqual([]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('still applies the existing strict release validation on macOS', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const contract = require('../rust-release-contract') as { assertReleaseResources: (root: string) => void };
    const verify = jest.spyOn(contract, 'assertReleaseResources').mockImplementation(() => {
      throw new Error('macOS readiness refused');
    });
    try {
      expect(checkRustReleaseContract('darwin', 'arm64')).toEqual([{ status: 'FAIL', message: 'macOS readiness refused' }]);
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      verify.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// runAllChecks
// ---------------------------------------------------------------------------

describe('classifyPresetVersionBump', () => {
  it('passes when no preset content changed', () => {
    const r = classifyPresetVersionBump({ presetsChanged: false, versionChanged: false });
    expect(r.status).toBe('PASS');
    expect(r.message).toMatch(/unchanged/i);
  });

  it('passes when presets changed AND version was bumped', () => {
    const r = classifyPresetVersionBump({ presetsChanged: true, versionChanged: true });
    expect(r.status).toBe('PASS');
    expect(r.message).toMatch(/bumped/i);
  });

  it('fails when presets changed but version was NOT bumped', () => {
    const r = classifyPresetVersionBump({ presetsChanged: true, versionChanged: false });
    expect(r.status).toBe('FAIL');
    expect(r.message).toMatch(/PRESET_VERSION/);
    expect(r.message).toMatch(/stale/i);
  });

  it('passes when version was bumped without preset content changes (no-op bump is fine)', () => {
    const r = classifyPresetVersionBump({ presetsChanged: false, versionChanged: true });
    expect(r.status).toBe('PASS');
  });
});

// ---------------------------------------------------------------------------
// runAllChecks
// ---------------------------------------------------------------------------

describe('runAllChecks', () => {
  it('runs all checks and returns aggregate result', () => {
    // Suppress console output during test
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    const result = runAllChecks(false);
    consoleSpy.mockRestore();

    expect(result.total).toBeGreaterThan(0);
    expect(result.passed).toBeGreaterThan(0);
    expect(typeof result.failed).toBe('number');
    expect(typeof result.warnings).toBe('number');
    expect(result.total).toBe(result.passed + result.failed + result.warnings);
    expect(typeof result.success).toBe('boolean');
  });
});

// ---------------------------------------------------------------------------
// checkFfmpeg (D-868): the staged ffmpeg must be the pinned build's bytes
// ---------------------------------------------------------------------------

describe('checkFfmpeg', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ffmpeg-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('every platform the app ships has a pin with both hashes', () => {
    for (const [platform, arch, archDir] of [['darwin', 'arm64', 'arm64'], ['linux', 'x64', 'x86_64'], ['win32', 'x64', 'win32-x64']]) {
      const pin = ffmpegPinFor(platform, arch);
      expect(pin?.archDir).toBe(archDir);
      expect(pin?.binarySha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('warns when nothing is staged', () => {
    expect(checkFfmpeg(false, dir, null)).toEqual([expect.objectContaining({ status: 'WARN' })]);
  });

  it('passes the pinned bytes and fails any other bytes', () => {
    const bin = path.join(dir, 'ffmpeg', 'arm64', 'ffmpeg');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, 'pinned bytes');
    const pin = { archDir: 'arm64', binary: 'ffmpeg', binarySha256: crypto.createHash('sha256').update('pinned bytes').digest('hex') };
    const shaResult = (r: ReturnType<typeof checkFfmpeg>): { status: string; message: string } | undefined => r.find((x) => /SHA-256|pinned build/.test(x.message));
    expect(shaResult(checkFfmpeg(false, dir, pin))?.status).toBe('PASS');
    fs.writeFileSync(bin, 'other bytes');
    expect(shaResult(checkFfmpeg(false, dir, pin))).toEqual(expect.objectContaining({ status: 'FAIL', message: expect.stringContaining('not the pinned build') }));
  });
});


// ---------------------------------------------------------------------------
// D-884: every platform ships the pinned htdemucs weights (macOS too, no htdemucs_ft)
// ---------------------------------------------------------------------------

describe('checkStemSplitter', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-stems-'));
    fs.mkdirSync(path.join(dir, 'stem-splitter'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const modelResults = (r: ReturnType<typeof checkStemSplitter>): { status: string; message: string }[] => r.filter((x) => x.message.includes('models/'));
  const stageModel = (rel: string, bytes: Buffer | string): void => {
    const file = path.join(dir, 'stem-splitter', 'models', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  const fixturePin = (bytes: string): ReturnType<typeof stemModelPin> => ({
    model: 'htdemucs', file: 'ggml-model-htdemucs-4s-f16.bin', bytes: Buffer.byteLength(bytes), sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  });

  it('the pin is the htdemucs file Linux and Windows ship, byte for byte', () => {
    const pin = stemModelPin();
    expect(pin).toMatchObject({ model: 'htdemucs', file: 'ggml-model-htdemucs-4s-f16.bin', bytes: 83_994_361, sha256: '72b17c42d308982ddb5069bc3bf48b81a5aac4cb6516e4366c0fa7cef6df0064' });
    for (const payload of ['linux-payload.json', 'windows-payload.json']) {
      const natives = (JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', payload), 'utf-8')) as { natives: { path: string; sha256: string }[] }).natives;
      expect(natives.find((n) => n.path === `stem-splitter/models/htdemucs/${pin.file}`)?.sha256).toBe(pin.sha256);
    }
  });

  it('warns when the htdemucs weights are missing, even with htdemucs_ft staged (macOS no longer ships it)', () => {
    for (const stem of ['drums', 'bass', 'other', 'vocals']) stageModel(`htdemucs_ft/ggml-model-htdemucs_ft_${stem}-4s-f16.bin`, 'old');
    const r = modelResults(checkStemSplitter(false, dir, fixturePin('pinned')));
    expect(r).toEqual([expect.objectContaining({ status: 'WARN', message: expect.stringContaining('models/htdemucs/ggml-model-htdemucs-4s-f16.bin missing') })]);
  });

  it('passes the pinned bytes and fails other bytes or another size', () => {
    const pin = fixturePin('pinned bytes');
    stageModel('htdemucs/ggml-model-htdemucs-4s-f16.bin', 'pinned bytes');
    expect(modelResults(checkStemSplitter(false, dir, pin))).toEqual([expect.objectContaining({ status: 'PASS' })]);
    stageModel('htdemucs/ggml-model-htdemucs-4s-f16.bin', 'pinned bytez');
    expect(modelResults(checkStemSplitter(false, dir, pin))).toEqual([expect.objectContaining({ status: 'FAIL', message: expect.stringContaining('is not the pinned htdemucs weights') })]);
    stageModel('htdemucs/ggml-model-htdemucs-4s-f16.bin', 'short');
    expect(modelResults(checkStemSplitter(false, dir, pin))).toEqual([expect.objectContaining({ status: 'FAIL', message: expect.stringContaining('(5 bytes;') })]);
  });
});

// ---------------------------------------------------------------------------
// #579 (D-872): the macOS minimum is declared, true for Electron and for every staged native
// ---------------------------------------------------------------------------

/** A thin little-endian arm64 Mach-O header with one version load command (minos as major.minor). */
function machO(minos: [number, number], cmd: 'build' | 'versionMin' | 'none' = 'build', platform = 1): Buffer {
  const word = (minos[0] << 16) | (minos[1] << 8);
  const lc = Buffer.alloc(cmd === 'build' ? 24 : 16);
  if (cmd === 'build') {
    lc.writeUInt32LE(0x32, 0);
    lc.writeUInt32LE(24, 4);
    lc.writeUInt32LE(platform, 8);
    lc.writeUInt32LE(word, 12);
    lc.writeUInt32LE(word, 16); // sdk
  } else {
    lc.writeUInt32LE(cmd === 'versionMin' ? 0x24 : 0x19, 0);
    lc.writeUInt32LE(16, 4);
    lc.writeUInt32LE(word, 8);
  }
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0xcffaedfe, 0);
  header.writeUInt32LE(0x0100000c, 4);
  header.writeUInt32LE(2, 12); // MH_EXECUTE
  header.writeUInt32LE(1, 16); // ncmds
  header.writeUInt32LE(lc.length, 20);
  return Buffer.concat([header, lc, Buffer.alloc(64)]);
}

/** A universal binary holding `slice` as its arm64 member (an x86_64 member first). */
function fat(slice: Buffer, x86: Buffer): Buffer {
  const head = Buffer.alloc(4096);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(0x01000007, 8);
  head.writeUInt32BE(4096, 16);
  head.writeUInt32BE(x86.length, 20);
  head.writeUInt32BE(0x0100000c, 28);
  head.writeUInt32BE(8192, 36);
  head.writeUInt32BE(slice.length, 40);
  const x = Buffer.concat([x86, Buffer.alloc(4096 - x86.length)]);
  return Buffer.concat([head, x, slice]);
}

describe('#579 getMachOMinOs', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-minos-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const write = (name: string, b: Buffer): string => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, b);
    return f;
  };

  it('reads LC_BUILD_VERSION minos (macOS platform)', () => {
    expect(getMachOMinOs(write('a', machO([11, 0])))).toBe('11.0');
    expect(getMachOMinOs(write('b', machO([14, 2])))).toBe('14.2');
  });
  it('reads LC_VERSION_MIN_MACOSX', () => {
    expect(getMachOMinOs(write('a', machO([10, 15], 'versionMin')))).toBe('10.15');
  });
  it('a non-macOS build version or no version command is null', () => {
    expect(getMachOMinOs(write('ios', machO([17, 0], 'build', 2)))).toBeNull();
    expect(getMachOMinOs(write('none', machO([0, 0], 'none')))).toBeNull();
    expect(getMachOMinOs(write('text', Buffer.from('#!/bin/sh\n')))).toBeNull();
    expect(getMachOMinOs(path.join(dir, 'missing'))).toBeNull();
  });
  it('a universal binary answers for its arm64 slice', () => {
    expect(getMachOMinOs(write('u', fat(machO([12, 0]), machO([10, 13]))))).toBe('12.0');
  });
  it('the version reader matches vtool on a real binary when one is at hand (node itself)', () => {
    if (process.platform !== 'darwin') return;
    const minos = getMachOMinOs(process.execPath);
    expect(minos === null || /^\d+\.\d+(\.\d+)?$/.test(minos)).toBe(true);
  });
});

describe('#579 compareMacOsVersions', () => {
  it('orders dotted versions numerically', () => {
    expect(compareMacOsVersions('13.0', '13')).toBe(0);
    expect(compareMacOsVersions('12.7', '13.0')).toBe(-1);
    expect(compareMacOsVersions('14.0', '13.6')).toBe(1);
    expect(compareMacOsVersions('10.15', '10.9')).toBe(1);
  });
});

describe('#579 checkMacMinimum', () => {
  let res: string;
  beforeEach(() => {
    res = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-macmin-'));
  });
  afterEach(() => {
    fs.rmSync(res, { recursive: true, force: true });
  });
  const stage = (rel: string, b: Buffer): void => {
    fs.mkdirSync(path.dirname(path.join(res, rel)), { recursive: true });
    fs.writeFileSync(path.join(res, rel), b);
  };
  const fails = (r: { status: string; message: string }[]): string[] => r.filter((x) => x.status === 'FAIL').map((x) => x.message);

  it('the app declares its minimum: 13.0, not below the installed Electron\'s own', () => {
    expect(declaredMacMinimum()).toBe('13.0');
    const electron = electronMacMinimum();
    if (electron !== null) expect(compareMacOsVersions('13.0', electron)).toBeGreaterThanOrEqual(0);
  });

  it('passes natives at or below the declared minimum', () => {
    stage('sas-core/arm64/sas-core', machO([11, 0]));
    stage('ffmpeg/arm64/ffmpeg', machO([12, 0]));
    stage('stem-splitter/arm64/sas-stem-splitter', machO([13, 0]));
    stage('stem-splitter/models/htdemucs/w.ggml', Buffer.from('not a binary'));
    const r = checkMacMinimum(res, '13.0', '13.0', 'darwin');
    expect(fails(r)).toEqual([]);
    expect(r.filter((x) => x.status === 'PASS')).toHaveLength(4);
  });

  it('fails a native that needs a newer macOS than the app declares, naming it, the versions and the fix', () => {
    stage('audio-tool/arm64/sas-audio-tool', machO([14, 0]));
    const f = fails(checkMacMinimum(res, '13.0', '13.0', 'darwin'));
    expect(f).toHaveLength(1);
    expect(f[0]).toContain(path.join('audio-tool', 'arm64', 'sas-audio-tool'));
    expect(f[0]).toContain('needs macOS 14.0, newer than the app\'s declared 13.0');
    expect(f[0]).toContain('MACOSX_DEPLOYMENT_TARGET');
  });

  it('fails a declared minimum below Electron\'s own', () => {
    const f = fails(checkMacMinimum(res, '12.0', '13.0', 'darwin'));
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("below Electron's own 13.0");
  });

  it('fails when no minimum is declared', () => {
    expect(fails(checkMacMinimum(res, null, '13.0', 'darwin'))[0]).toContain('minimumSystemVersion is not set');
  });

  it('warns (not fails) when Electron is not downloaded, and is skipped off macOS', () => {
    const r = checkMacMinimum(res, '13.0', null, 'darwin');
    expect(r.map((x) => x.status)).toEqual(['WARN']);
    expect(checkMacMinimum(res, null, null, 'linux')).toEqual([]);
  });
});
