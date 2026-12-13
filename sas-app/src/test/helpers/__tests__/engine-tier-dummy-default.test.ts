/**
 * S-306 — the engine-core tier runs on the DUMMY audio device. A tier engine on the real default output plays its
 * test tones out loud (2026-10-09, during Steve's session). Source-level guard: EngineTestClient defaults to the
 * dummy device, no core-tier suite asks it for the real device, and every core-tier suite that spawns an engine
 * itself passes `--use-dummy-device`. (The opt-in stress tier is outside this rule: it spawns in its own global
 * setup, on the real device unless SAS_STRESS_DUMMY_DEVICE=1.)
 */
import * as fs from 'fs';
import * as path from 'path';

const TIER_DIR = path.resolve(__dirname, '../../../__tests__/integration/core');

/** A request for the real device: the client constructed with false (or a REAL_AUDIO_DEVICE constant). */
const REAL_DEVICE_REQUEST = /new EngineTestClient\([^,()]*,\s*(?:false|REAL_AUDIO_DEVICE)\b/;

function tierSuites(): string[] {
  return fs
    .readdirSync(TIER_DIR)
    .filter((f: string) => f.endsWith('.test.ts'))
    .map((f: string) => path.join(TIER_DIR, f));
}

describe('the engine-core tier defaults to the dummy audio device', () => {
  it('EngineTestClient defaults to the dummy device', () => {
    const client = fs.readFileSync(path.join(TIER_DIR, 'engine-test-client.ts'), 'utf8');
    expect(client).toMatch(/constructor\(port = DEFAULT_TEST_PORT, useDummyDevice = true,/);
  });

  it('no core-tier suite asks for the real device; every suite that spawns an engine passes --use-dummy-device', () => {
    const suites = tierSuites();
    expect(suites.length).toBeGreaterThanOrEqual(5);
    const realDevice = suites.filter((file: string) => REAL_DEVICE_REQUEST.test(fs.readFileSync(file, 'utf8')));
    expect(realDevice.map((file: string) => path.basename(file))).toEqual([]);
    const spawnsWithoutDummy = suites
      .filter((file: string) => {
        const src = fs.readFileSync(file, 'utf8');
        return /\bspawn(?:Sync)?\(/.test(src) && /CORE_BIN/.test(src) && !src.includes("'--use-dummy-device'");
      })
      .map((file: string) => path.basename(file));
    expect(spawnsWithoutDummy).toEqual([]);
  });

  it('the pattern catches the ways a suite can ask for hardware (and not the dummy calls)', () => {
    expect(REAL_DEVICE_REQUEST.test('client = new EngineTestClient(9986, false);')).toBe(true);
    expect(REAL_DEVICE_REQUEST.test('client = new EngineTestClient(PORT, REAL_AUDIO_DEVICE, CORE_BIN);')).toBe(true);
    expect(REAL_DEVICE_REQUEST.test('client = new EngineTestClient(PORT, true, CORE_BIN, extra);')).toBe(false);
    expect(REAL_DEVICE_REQUEST.test('client = new EngineTestClient(PORT);')).toBe(false);
  });
});
