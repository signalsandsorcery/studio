/** @jest-environment node */
import * as fs from 'fs';
import * as path from 'path';
import { refuseSmokeInOrdinaryEntry, SMOKE_WRONG_ENTRY } from '../packaged-smoke-guard';

const source = (name: string): string => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

describe('a packaged smoke never starts through the ordinary entry', () => {
  it('an ordinary start passes', () => {
    expect(() => refuseSmokeInOrdinaryEntry({})).not.toThrow();
  });
  it('a smoke request is refused, and the refusal says where a smoke starts', () => {
    expect(() => refuseSmokeInOrdinaryEntry({ SAS_PACKAGED_SMOKE: '1' })).toThrow(`${SMOKE_WRONG_ENTRY}: a packaged smoke starts through main-entry`);
  });
  it.each([{ SAS_PACKAGED_SMOKE: '0' }, { SAS_PACKAGED_SMOKE: '' }, { SAS_RELEASE_SMOKE: '1' }])('the malformed request %j is not taken for an ordinary start', (env) => {
    expect(() => refuseSmokeInOrdinaryEntry(env)).toThrow('PACKAGED_SMOKE_ISOLATION_REFUSED');
  });
  it('the refusal is the first thing index.ts loads', () => {
    expect(source('index.ts').split('\n')[0]).toBe("import './packaged-smoke-bootstrap';");
    expect(source('packaged-smoke-bootstrap.ts')).toMatch(/^refuseSmokeInOrdinaryEntry\(\);$/m);
  });
  it('the packaged entry loads index.ts only when no smoke is requested', () => {
    const entry = source('main-entry.ts');
    const ordinary = entry.indexOf('if (!smokeRequested(process.env)) {');
    const index = entry.indexOf("import('./index')");
    expect(ordinary).toBeGreaterThan(0);
    expect(index).toBeGreaterThan(ordinary);
    expect(index).toBeLessThan(entry.indexOf('readSmokeContract(process.env'));
    expect(entry.split("import('./index')")).toHaveLength(2);
  });
});
