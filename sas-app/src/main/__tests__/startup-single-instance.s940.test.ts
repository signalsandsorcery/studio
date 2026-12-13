/**
 * S-940: the userData override (ELECTRON_USER_DATA_PATH) is applied BEFORE the single-instance lock is requested, so a
 * lab or test run never takes the lock in the real Signals & Sorcery userData folder. Without the env var nothing is
 * overridden and the lock is requested exactly as before.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  applyStartupPathOverrides,
  requestSingleInstanceLockAfterPathOverrides,
  type SingleInstanceApp,
} from '../startup-single-instance';

function fakeApp(lock = true): { app: SingleInstanceApp; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    app: {
      setPath: (name, value) => { calls.push(`setPath:${name}=${value}`); },
      requestSingleInstanceLock: () => { calls.push('requestSingleInstanceLock'); return lock; },
    },
  };
}
const quiet = (): void => undefined;

describe('S-940 startup order: path overrides before the single-instance lock', () => {
  it('with ELECTRON_USER_DATA_PATH set, setPath(userData) is called before requestSingleInstanceLock', () => {
    const { app, calls } = fakeApp();
    const got = requestSingleInstanceLockAfterPathOverrides(app, { ELECTRON_USER_DATA_PATH: '/lab/userData' }, quiet);
    expect(got).toBe(true);
    expect(calls).toEqual(['setPath:userData=/lab/userData', 'requestSingleInstanceLock']);
  });

  it('without the env var (production), only the lock is requested; no path is overridden', () => {
    const { app, calls } = fakeApp();
    expect(requestSingleInstanceLockAfterPathOverrides(app, {}, quiet)).toBe(true);
    expect(calls).toEqual(['requestSingleInstanceLock']);
    expect(applyStartupPathOverrides(app, { ELECTRON_USER_DATA_PATH: '' }, quiet)).toEqual([]);
  });

  it('passes a refused lock through (a second instance still quits)', () => {
    const { app, calls } = fakeApp(false);
    expect(requestSingleInstanceLockAfterPathOverrides(app, { ELECTRON_USER_DATA_PATH: '/lab/u' }, quiet)).toBe(false);
    expect(calls[calls.length - 1]).toBe('requestSingleInstanceLock');
  });

  it('main/index.ts requests the lock only through the helper, after dotenv, and sets no path itself', () => {
    const source = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/\.requestSingleInstanceLock\(/);
    expect(code).not.toMatch(/\.setPath\(/);
    const lockAt = code.indexOf('requestSingleInstanceLockAfterPathOverrides(app, process.env)');
    expect(lockAt).toBeGreaterThan(-1);
    const dotenvAt = code.indexOf('dotenv.config()');
    expect(dotenvAt).toBeGreaterThan(-1);
    expect(dotenvAt).toBeLessThan(lockAt);
  });
});
