/**
 * @jest-environment node
 *
 * S-387: the in-tree `sas` CLI sends the app's door token (SAS_API_TOKEN, else the discovery file) and nothing when
 * there is none (compat mode, exactly as before).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { discoveryFilePath, readDoorToken } from '../door';
import { ApiClient } from '../api-client';

describe('CLI door token (S-387)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-door-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('reads env first, then the discovery file; malformed or missing → none', () => {
    const file = path.join(dir, 'api.json');
    expect(readDoorToken({ SAS_API_DISCOVERY_FILE: file })).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ token: 'sas_file' }));
    expect(readDoorToken({ SAS_API_DISCOVERY_FILE: file })).toBe('sas_file');
    expect(readDoorToken({ SAS_API_DISCOVERY_FILE: file, SAS_API_TOKEN: 'sas_env' })).toBe('sas_env');
    fs.writeFileSync(file, 'nope');
    expect(readDoorToken({ SAS_API_DISCOVERY_FILE: file })).toBeUndefined();
    if (process.platform !== 'linux') expect(discoveryFilePath({})).toBe(path.join(os.homedir(), '.signals-and-sorcery', 'api.json'));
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
    expect(readDoorToken(env)).toBeUndefined();
    // Only the fallback holds a file (the app ran with another XDG_RUNTIME_DIR): it is read.
    fs.mkdirSync(path.join(state, 'signals-and-sorcery', 'run'), { recursive: true });
    fs.writeFileSync(path.join(state, 'signals-and-sorcery', 'run', 'api.json'), JSON.stringify({ token: 'sas_fallback' }));
    expect(readDoorToken(env)).toBe('sas_fallback');
    // A runtime file whose writer is gone (a crashed app; a pid past any pid_max) is skipped for the live fallback.
    fs.mkdirSync(path.join(runtime, 'signals-and-sorcery'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'signals-and-sorcery', 'api.json'), JSON.stringify({ token: 'sas_dead', pid: 2147483646 }));
    fs.writeFileSync(path.join(state, 'signals-and-sorcery', 'run', 'api.json'), JSON.stringify({ token: 'sas_fallback', pid: process.pid }));
    expect(readDoorToken(env)).toBe('sas_fallback');
    // The runtime folder's file wins when both exist and its writer runs.
    fs.writeFileSync(path.join(runtime, 'signals-and-sorcery', 'api.json'), JSON.stringify({ token: 'sas_runtime', pid: process.pid }));
    expect(readDoorToken(env)).toBe('sas_runtime');
  });

  it('ApiClient sends Authorization only when it has a token', async () => {
    const calls: Headers[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ success: true, data: { status: 'ok', timestamp: 't' } }), { status: 200 });
    });
    await new ApiClient('http://127.0.0.1:1').health();
    await new ApiClient('http://127.0.0.1:1', 'sas_tok').execute('x', {});
    expect(calls[0].get('Authorization')).toBeNull();
    expect(calls[1].get('Authorization')).toBe('Bearer sas_tok');
    expect(calls[1].get('Content-Type')).toBe('application/json');
  });
});
