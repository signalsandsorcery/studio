/**
 * S-871 P12: the packaged-smoke launch gate. A PASSED smoke-sandbox review lifts PACKAGED_SMOKE_CUTOVER_PENDING;
 * a "proposed" draft, a missing/unsafe copy or any failed control keeps it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPassedSmokeReview, requirePassedSmokeReview, SMOKE_REVIEW_FILE, SMOKE_REVIEW_PENDING, SMOKE_SANDBOX_CONTROLS } from '../packaged-smoke-review';
import { notOnWindows } from '../../test/helpers/not-on-windows';

const itOnMac = notOnWindows('the packaged smoke is a macOS tool');

// main-entry runs enter() on import; the ordinary (non-smoke) path imports ./index, which these tests never boot.
jest.mock('../index', () => ({}));
jest.mock('electron', () => ({ app: { isPackaged: false } }));

const hex = (c: string): string => c.repeat(64);
function passed(): Record<string, unknown> {
  return {
    schema: 1, kind: 'smoke-sandbox-review', status: 'passed', appSourceSha256: hex('a'), inventorySha256: hex('b'), osRelease: os.release(),
    controls: Object.fromEntries(SMOKE_SANDBOX_CONTROLS.map(name => [name, { status: 'passed', file: `release-evidence/smoke-control-${name}.json`, sha256: hex('c') }])),
  };
}
const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
function control(value: unknown, mode = 0o400): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's871-review-'));
  roots.push(dir);
  const file = path.join(dir, SMOKE_REVIEW_FILE);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
  fs.chmodSync(file, mode);
  return dir;
}
const uid = (): number => (process.getuid ? process.getuid() : 0);

describe('isPassedSmokeReview', () => {
  it('accepts only a passed review with all seven passed controls for this OS', () => {
    expect(isPassedSmokeReview(passed(), os.release())).toBe(true);
  });
  it('refuses the proposed draft (the receipt Mac B writes)', () => {
    const draft = { ...passed(), status: 'proposed' };
    expect(isPassedSmokeReview(draft, os.release())).toBe(false);
  });
  it('refuses proposed controls under a passed top-level status', () => {
    const r = passed();
    (r.controls as Record<string, Record<string, unknown>>)['electron-temp-cache'].status = 'proposed';
    expect(isPassedSmokeReview(r, os.release())).toBe(false);
  });
  it.each([
    ['wrong kind', { kind: 'headless' }], ['wrong schema', { schema: 2 }], ['other OS', { osRelease: '0.0.0' }],
    ['null inventory', { inventorySha256: null }], ['bad source hash', { appSourceSha256: 'x' }],
  ])('refuses %s', (_name: string, change: Record<string, unknown>) => {
    expect(isPassedSmokeReview({ ...passed(), ...change }, os.release())).toBe(false);
  });
  it('refuses a missing, extra or malformed control', () => {
    const missing = passed(); delete (missing.controls as Record<string, unknown>)['cfprefsd-mach'];
    expect(isPassedSmokeReview(missing, os.release())).toBe(false);
    const extra = passed(); (extra.controls as Record<string, unknown>).other = { status: 'passed', file: 'release-evidence/o.json', sha256: hex('d') };
    expect(isPassedSmokeReview(extra, os.release())).toBe(false);
    const bad = passed(); (bad.controls as Record<string, Record<string, unknown>>)['protected-files'].file = '../escape.json';
    expect(isPassedSmokeReview(bad, os.release())).toBe(false);
    expect(isPassedSmokeReview(null, os.release())).toBe(false);
    expect(isPassedSmokeReview([], os.release())).toBe(false);
  });
});

describe('requirePassedSmokeReview (control-dir copy)', () => {
  itOnMac('lifts the refusal for a passed 0400 copy', () => {
    expect(() => requirePassedSmokeReview(control(passed()), uid())).not.toThrow();
  });
  it('keeps PACKAGED_SMOKE_CUTOVER_PENDING for a proposed receipt', () => {
    expect(() => requirePassedSmokeReview(control({ ...passed(), status: 'proposed' }), uid())).toThrow(SMOKE_REVIEW_PENDING);
  });
  it('keeps the refusal when no copy exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's871-review-')); roots.push(dir);
    expect(() => requirePassedSmokeReview(dir, uid())).toThrow(/^PACKAGED_SMOKE_CUTOVER_PENDING/);
  });
  it('keeps the refusal for a writable copy, a foreign owner, a symlink or invalid JSON', () => {
    expect(() => requirePassedSmokeReview(control(passed(), 0o600), uid())).toThrow(SMOKE_REVIEW_PENDING);
    expect(() => requirePassedSmokeReview(control(passed()), uid() + 1)).toThrow(SMOKE_REVIEW_PENDING);
    expect(() => requirePassedSmokeReview(control('{not json'), uid())).toThrow(SMOKE_REVIEW_PENDING);
    const real = control(passed());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's871-review-')); roots.push(dir);
    fs.symlinkSync(path.join(real, SMOKE_REVIEW_FILE), path.join(dir, SMOKE_REVIEW_FILE));
    expect(() => requirePassedSmokeReview(dir, uid())).toThrow(SMOKE_REVIEW_PENDING);
  });
});

describe('main-entry requireReviewedSmokeLaunch', () => {
  itOnMac('is gated on the receipt: proposed refuses, passed proceeds', async () => {
    const { requireReviewedSmokeLaunch } = await import('../main-entry');
    expect(() => requireReviewedSmokeLaunch(control({ ...passed(), status: 'proposed' }), uid())).toThrow(/^PACKAGED_SMOKE_CUTOVER_PENDING/);
    expect(() => requireReviewedSmokeLaunch(control(passed()), uid())).not.toThrow();
  });
  it('main-entry checks the review after contract validation and before importing the smoke runtime', () => {
    const source = fs.readFileSync(path.join(__dirname, '../main-entry.ts'), 'utf8');
    const validate = source.indexOf('readSmokeContract(process.env');
    const gate = source.indexOf('requireReviewedSmokeLaunch(validated.contract.control');
    const runtime = source.indexOf("import('./packaged-smoke-runtime')");
    expect(validate).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(validate);
    expect(runtime).toBeGreaterThan(gate);
  });
});
