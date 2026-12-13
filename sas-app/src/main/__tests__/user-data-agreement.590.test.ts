/**
 * @jest-environment node
 *
 * #590: on Linux the app's userData must be the app folder the engine core keeps its recording store in.
 */
import { describe, expect, it } from '@jest/globals';
import { userDataDisagreement } from '../user-data-agreement';

describe('userData against the core\'s app folder (Linux)', () => {
  it('agrees by default and with an absolute XDG_CONFIG_HOME', () => {
    expect(userDataDisagreement('/home/u/.config/signals-and-sorcery', '/home/u', 'linux', {})).toBeNull();
    expect(userDataDisagreement('/x/config/signals-and-sorcery', '/home/u', 'linux', { XDG_CONFIG_HOME: '/x/config' })).toBeNull();
  });

  it('a relative XDG_CONFIG_HOME taken as it is by Electron is named, with where recordings go', () => {
    const w = userDataDisagreement('rel/config/signals-and-sorcery', '/home/u', 'linux', { XDG_CONFIG_HOME: 'rel/config' });
    expect(w).toContain('/home/u/.config/signals-and-sorcery');
    expect(w).toContain('rel/config/signals-and-sorcery');
    expect(w).toMatch(/recording will be refused/);
  });

  it('a different userData is named', () => {
    expect(userDataDisagreement('/elsewhere/sas', '/home/u', 'linux', {})).toMatch(/^userData is \/elsewhere\/sas/);
  });

  it('a run that names its own userData, and macOS or Windows, are never warned', () => {
    expect(userDataDisagreement('/lab/userData', '/home/u', 'linux', { ELECTRON_USER_DATA_PATH: '/lab/userData' })).toBeNull();
    expect(userDataDisagreement('/anything', '/Users/u', 'darwin', {})).toBeNull();
    expect(userDataDisagreement('C:\\anything', 'C:\\Users\\u', 'win32', {})).toBeNull();
  });
});
