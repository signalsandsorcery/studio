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
    expect(calls[0]).toBe('setPath:userData=/lab/userData');
    expect(calls.indexOf('requestSingleInstanceLock')).toBe(calls.length - 1);
  });

  describe('Windows: a run with its own userData never reaches the installed app\'s folder in %APPDATA%', () => {
    const home = 'C:\\Users\\someone';
    const apply = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = 'win32'): { calls: string[]; env: NodeJS.ProcessEnv } => {
      const { app, calls } = fakeApp();
      applyStartupPathOverrides(app, env, quiet, platform, () => home);
      return { calls, env };
    };

    it.each([['the real folders', `${home}\\AppData\\Roaming`, `${home}\\AppData\\Local`], ['no folders', undefined, undefined]])(
      'moves appData and both variables into the run, given %s', (_what, roaming, local) => {
        const { calls, env } = apply({ ELECTRON_USER_DATA_PATH: 'D:\\run', APPDATA: roaming, LOCALAPPDATA: local });
        expect(calls).toEqual(['setPath:userData=D:\\run', 'setPath:appData=D:\\run\\AppData\\Roaming']);
        expect([env.APPDATA, env.LOCALAPPDATA]).toEqual(['D:\\run\\AppData\\Roaming', 'D:\\run\\AppData\\Local']);
      });

    it('keeps the folders that the run named itself, also when they lie elsewhere in the same home', () => {
      const own = { APPDATA: `${home}\\lab\\h\\Roaming`, LOCALAPPDATA: `${home}\\lab\\h\\Local` };
      const { calls, env } = apply({ ELECTRON_USER_DATA_PATH: 'D:\\run', ...own });
      expect(calls[1]).toBe(`setPath:appData=${own.APPDATA}`);
      expect(env).toMatchObject(own);
    });

    it('changes nothing in production, nor on another system', () => {
      const real = { APPDATA: `${home}\\AppData\\Roaming` };
      expect(apply({ ...real })).toEqual({ calls: [], env: real });
      expect(apply({ ELECTRON_USER_DATA_PATH: '/run' }, 'darwin').calls).toEqual(['setPath:userData=/run']);
    });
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
