/**
 * S-481 (doc 12 §1.2 packaging, K7): verify-resources and the engine core. `resources/sas-core/` is optional until
 * it is staged (WARN, never FAIL, so a release without it still verifies); once staged it must be a production
 * build. Temp dirs only; the real resources tree is never read here.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CORE_LAB_MARKER,
  CORE_PRODUCTION_MARKER,
  OPTIONAL_EXTRA_RESOURCES,
  checkEngineCore,
  coreBinaryBuild,
  runAllChecks,
} from '../verify-resources';

const posix = process.platform === 'win32' ? describe.skip : describe;

function fakeMachO(file: string, marker: string | null): void {
  const body = Buffer.alloc(1_100_000);
  body[0] = 0xcf;
  body[1] = 0xfa;
  body[2] = 0xed;
  body[3] = 0xfe;
  if (marker) body.write(marker, 4096, 'latin1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
}

describe('verify-resources: the engine core (S-481)', () => {
  let tmp: string;
  const arch = os.arch() === 'arm64' ? 'arm64' : 'x86_64';

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's481-verify-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('requires resources/sas-core/ as a release extraResources source', () => {
    expect(OPTIONAL_EXTRA_RESOURCES).not.toContain('resources/sas-core/');
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')) as {
      build: { extraResources: Array<{ from: string; to: string }> };
    };
    expect(pkg.build.extraResources).toContainEqual(expect.objectContaining({ from: 'resources/sas-core/', to: 'sas-core/' }));
  });

  it('WARNs (never FAILs) when the core is not staged', () => {
    const results = checkEngineCore(false, tmp);
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('WARN');
  });

  posix('staged', () => {
    const ID = '8ce8ec85d59f-20261105T000000Z';
    const SHIP = { SAS_SHIP_ENGINE_CORE: '1' };
    const prodMarker = `${CORE_PRODUCTION_MARKER} (S-469 C-1 D-292, C-3 D-293) ${ID}`;

    function stageProd(rel = path.join(arch, 'sas-core'), id = ID, marker = prodMarker): string {
      const bin = path.join(tmp, 'sas-core', rel);
      fakeMachO(bin, marker);
      fs.writeFileSync(`${bin}.build-id`, `${id}\n`);
      return bin;
    }

    it('S4a: a staged core FAILs unless SAS_SHIP_ENGINE_CORE=1 says it may ship', () => {
      stageProd();
      expect(checkEngineCore(false, tmp, {}).some((r) => r.status === 'FAIL' && r.message.includes('would ship'))).toBe(true);
      expect(checkEngineCore(false, tmp, SHIP).filter((r) => r.status === 'FAIL')).toEqual([]);
    });

    it('PASSes a production core whose binary contains its build id', () => {
      stageProd();
      const results = checkEngineCore(false, tmp, SHIP);
      expect(results.some((r) => r.message.includes('production build'))).toBe(true);
      expect(results.some((r) => r.status === 'PASS' && r.message.includes(ID))).toBe(true);
    });

    it('S4b: FAILs a stale .build-id the binary does not contain', () => {
      stageProd(path.join(arch, 'sas-core'), 'aaaaaaaaaaaa-20261105T000000Z');
      expect(checkEngineCore(false, tmp, SHIP).some((r) => r.status === 'FAIL' && r.message.includes('stale'))).toBe(true);
    });

    it('S4b: FAILs a missing .build-id once staged', () => {
      const bin = stageProd();
      fs.rmSync(`${bin}.build-id`);
      expect(checkEngineCore(false, tmp, SHIP).some((r) => r.status === 'FAIL' && r.message.includes('.build-id missing'))).toBe(true);
    });

    it('S4c: FAILs a build id of the wrong shape (mutant, lab)', () => {
      for (const bad of ['mutant', 'lab', '8ce8ec85-20261105T000000Z']) {
        fs.rmSync(path.join(tmp, 'sas-core'), { recursive: true, force: true });
        stageProd(path.join(arch, 'sas-core'), bad, `${prodMarker} ${bad}`);
        expect(checkEngineCore(false, tmp, SHIP).some((r) => r.status === 'FAIL' && r.message.includes('not a production build id'))).toBe(true);
      }
    });

    it('S4d: marker-checks every sas-core in the folder (another arch, the legacy root)', () => {
      stageProd();
      fakeMachO(path.join(tmp, 'sas-core', 'x86_64', 'sas-core'), `${CORE_LAB_MARKER} (D-229 rings 2, 3 and 5 enforced)`);
      fakeMachO(path.join(tmp, 'sas-core', 'sas-core'), `${CORE_LAB_MARKER} (D-229 rings 2, 3 and 5 enforced)`);
      const fails = checkEngineCore(false, tmp, SHIP).filter((r) => r.status === 'FAIL' && r.message.includes('LAB build'));
      expect(fails).toHaveLength(2);
    });

    it('FAILs a lab core (doc 12 K7)', () => {
      fakeMachO(path.join(tmp, 'sas-core', arch, 'sas-core'), `${CORE_LAB_MARKER} (D-229 rings 2, 3 and 5 enforced)`);
      expect(checkEngineCore(false, tmp, SHIP).some((r) => r.status === 'FAIL' && r.message.includes('LAB build'))).toBe(true);
    });

    it('FAILs a binary that names no build', () => {
      fakeMachO(path.join(tmp, 'sas-core', arch, 'sas-core'), null);
      expect(checkEngineCore(false, tmp, SHIP).some((r) => r.status === 'FAIL' && r.message.includes('no sas-guard build marker'))).toBe(true);
    });

    it('FAILs a staged folder without the binary', () => {
      fs.mkdirSync(path.join(tmp, 'sas-core', arch), { recursive: true });
      expect(checkEngineCore(false, tmp, SHIP).some((r) => r.status === 'FAIL')).toBe(true);
    });

    it('N9: FAILs a symlink under resources/sas-core (it would ship whatever it points to)', () => {
      const real = path.join(tmp, 'elsewhere', 'sas-core');
      fakeMachO(real, prodMarker);
      fs.mkdirSync(path.join(tmp, 'sas-core', arch), { recursive: true });
      fs.symlinkSync(real, path.join(tmp, 'sas-core', arch, 'sas-core'));
      expect(checkEngineCore(false, tmp, SHIP).some((r) => r.status === 'FAIL' && r.message.includes('symlink'))).toBe(true);
    });

    it('NIT 10: VERIFY_STRICT_ARCH never requires a second core arch (Intel is retired)', () => {
      stageProd();
      expect(checkEngineCore(true, tmp, SHIP).filter((r) => r.status === 'FAIL')).toEqual([]);
    });
  });

  it('S5c: runAllChecks runs the mandatory Rust Release Contract section', () => {
    const lines: string[] = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(' '));
    });
    try {
      runAllChecks(false);
    } finally {
      spy.mockRestore();
    }
    expect(lines.some((l) => l.includes('-- Rust Release Contract --'))).toBe(true);
  });

  it('coreBinaryBuild reads the compiled marker', () => {
    const p = path.join(tmp, 'b');
    fs.writeFileSync(p, `xx${CORE_PRODUCTION_MARKER}yy`);
    expect(coreBinaryBuild(p)).toBe('production');
    fs.writeFileSync(p, `xx${CORE_LAB_MARKER}yy`);
    expect(coreBinaryBuild(p)).toBe('lab');
    fs.writeFileSync(p, `${CORE_LAB_MARKER}${CORE_PRODUCTION_MARKER}`);
    expect(coreBinaryBuild(p)).toBeNull();
    expect(coreBinaryBuild(path.join(tmp, 'missing'))).toBeNull();
  });

  describe('N1: the DMG gate is the Rust release contract (the old engine-core-ship-gate.js is deleted, P2)', () => {
    it('the ship-gate script is gone; checkEngineCore still refuses a staged core without the word', () => {
      expect(fs.existsSync(path.join(__dirname, '..', 'engine-core-ship-gate.js'))).toBe(false);
      fs.mkdirSync(path.join(tmp, 'sas-core', arch), { recursive: true });
      expect(checkEngineCore(false, tmp, {}).some((r) => r.status === 'FAIL' && r.message.includes('would ship'))).toBe(true);
    });

    it('the Rust release path replaces the legacy opt-in with readiness and integrity', () => {
      const release = fs.readFileSync(path.join(__dirname, '..', 'release.js'), 'utf-8');
      const body = release.slice(release.indexOf('async buildDMG()'));
      const gateAt = body.indexOf('contract.assertReleaseResources(');
      expect(gateAt).toBeGreaterThan(0);
      expect(gateAt).toBeLessThan(body.indexOf("npm run dist:mac:dmg"));
      expect(body.slice(gateAt, body.indexOf("npm run build:deps"))).toContain("contract.assertReleaseResources(APP_ROOT)");
      expect(release).not.toContain("SAS_SHIP_ENGINE_CORE");
      const dmg = fs.readFileSync(path.join(__dirname, '..', 'build-dmg-alt.sh'), 'utf-8');
      expect(dmg.indexOf('node scripts/rust-release-contract.js || exit 1')).toBeGreaterThan(0);
      expect(dmg.indexOf('node scripts/rust-release-contract.js')).toBeLessThan(dmg.indexOf('npx electron-builder'));
    });

    it('resources/sas-core/ is gitignored', () => {
      const gi = fs.readFileSync(path.join(__dirname, '..', '..', '.gitignore'), 'utf-8');
      expect(gi.split('\n')).toContain('resources/sas-core/');
    });
  });
});
