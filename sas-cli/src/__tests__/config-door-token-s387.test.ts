/**
 * S-387: the CLI sends the app's door token from ~/.signals-and-sorcery/api.json (SAS_API_DISCOVERY_FILE in tests).
 * Precedence: SAS_API_TOKEN env → the door file → the legacy ~/.sas/token; none → no token (compat mode).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { discoveryFilePath, getConfig, readDoorToken, runtimeDirUnder } from '../config';

describe('door token (S-387)', () => {
  const saved = { file: process.env.SAS_API_DISCOVERY_FILE, token: process.env.SAS_API_TOKEN };
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-door-'));
    process.env.SAS_API_DISCOVERY_FILE = path.join(dir, 'api.json');
    delete process.env.SAS_API_TOKEN;
  });

  afterEach(() => {
    process.env.SAS_API_DISCOVERY_FILE = saved.file;
    if (saved.token === undefined) delete process.env.SAS_API_TOKEN;
    else process.env.SAS_API_TOKEN = saved.token;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resolves the discovery path from SAS_API_DISCOVERY_FILE, else api.json in the runtime folder', () => {
    expect(discoveryFilePath({ SAS_API_DISCOVERY_FILE: '/x/api.json' })).toBe('/x/api.json');
    expect(discoveryFilePath({})).toBe(path.join(runtimeDirUnder(os.homedir(), process.platform, {}), 'api.json'));
    if (process.platform !== 'linux') expect(discoveryFilePath({})).toBe(path.join(os.homedir(), '.signals-and-sorcery', 'api.json'));
    else expect(discoveryFilePath({ XDG_RUNTIME_DIR: '/run/user/7' })).toBe('/run/user/7/signals-and-sorcery/api.json');
  });

  it('without the override: api.json in the runtime folder, then (Linux) the XDG state fallback', () => {
    const runtime = path.join(dir, 'runtime');
    const state = path.join(dir, 'state');
    const env = { XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: state };
    if (process.platform !== 'linux') {
      expect(discoveryFilePath(env)).toBe(path.join(os.homedir(), '.signals-and-sorcery', 'api.json'));
      return;
    }
    expect(discoveryFilePath(env)).toBe(path.join(runtime, 'signals-and-sorcery', 'api.json'));
    expect(readDoorToken({ ...env })).toBeUndefined();
    // Only the fallback holds a file (the app ran with another XDG_RUNTIME_DIR): it is read.
    fs.mkdirSync(path.join(state, 'signals-and-sorcery', 'run'), { recursive: true });
    fs.writeFileSync(path.join(state, 'signals-and-sorcery', 'run', 'api.json'), JSON.stringify({ token: 'sas_fallback' }));
    expect(readDoorToken({ ...env })).toBe('sas_fallback');
    // A runtime file whose writer is gone (a crashed app; a pid past any pid_max) is skipped for the live fallback.
    fs.mkdirSync(path.join(runtime, 'signals-and-sorcery'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'signals-and-sorcery', 'api.json'), JSON.stringify({ token: 'sas_dead', pid: 2147483646 }));
    fs.writeFileSync(path.join(state, 'signals-and-sorcery', 'run', 'api.json'), JSON.stringify({ token: 'sas_fallback', pid: process.pid }));
    expect(readDoorToken({ ...env })).toBe('sas_fallback');
    // The runtime folder's file wins when both exist and its writer runs.
    fs.writeFileSync(path.join(runtime, 'signals-and-sorcery', 'api.json'), JSON.stringify({ token: 'sas_runtime', pid: process.pid }));
    expect(readDoorToken({ ...env })).toBe('sas_runtime');
  });

  it('no door file → no door token', () => {
    expect(readDoorToken()).toBeUndefined();
  });

  it('reads the token the app wrote', () => {
    fs.writeFileSync(process.env.SAS_API_DISCOVERY_FILE as string, JSON.stringify({ version: 1, token: 'sas_abc', port: 7655 }));
    expect(readDoorToken()).toBe('sas_abc');
    expect(getConfig().token).toBe('sas_abc');
  });

  it('a malformed door file is ignored', () => {
    fs.writeFileSync(process.env.SAS_API_DISCOVERY_FILE as string, '{not json');
    expect(readDoorToken()).toBeUndefined();
  });

  it('SAS_API_TOKEN wins over the door file', () => {
    fs.writeFileSync(process.env.SAS_API_DISCOVERY_FILE as string, JSON.stringify({ token: 'sas_file' }));
    process.env.SAS_API_TOKEN = 'sas_env';
    expect(getConfig().token).toBe('sas_env');
  });
});
