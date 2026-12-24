/**
 * Studio without a window. On Linux it needs Chromium's headless platform; nowhere does it start with the API token
 * optional or the API off loopback, and it sets the environment the API and the engine read at start.
 */
import * as fs from 'fs';
import * as path from 'path';
import { answerUnseenDialogs, enterServerMode, isServerMode, serverModeProblem, serverModeRequested } from '../server-mode';

describe('the headless server mode (E12)', () => {
  it('is asked for by --server or SAS_SERVER=1', () => {
    expect(serverModeRequested(['/opt/x/signals-and-sorcery', '--ozone-platform=headless', '--server'], {})).toBe(true);
    expect(serverModeRequested(['x'], { SAS_SERVER: '1' })).toBe(true);
    expect(serverModeRequested(['x', '--serverless'], { SAS_SERVER: '0' })).toBe(false);
  });

  it('starts on every system with the token required and the API on loopback, on Linux with the headless platform', () => {
    expect(serverModeProblem('linux', {}, 'headless')).toBeNull();
    expect(serverModeProblem('linux', { SAS_API_AUTH: 'strict', SAS_API_BIND_HOST: '127.0.0.1' }, 'headless')).toBeNull();
    expect(serverModeProblem('linux', { SAS_API_BIND_HOST: '::1' }, 'headless')).toBeNull();
    for (const system of ['darwin', 'win32'] as const) {
      expect(serverModeProblem(system, {}, '')).toBeNull();
      expect(serverModeProblem(system, { SAS_API_AUTH: 'compat' }, '')).toContain('SAS_API_AUTH=compat is refused');
      expect(serverModeProblem(system, { SAS_API_BIND_HOST: '0.0.0.0' }, '')).toContain('is refused');
    }
    expect(serverModeProblem('linux', {}, '')).toContain('/opt/signals-and-sorcery/sas-server');
    expect(serverModeProblem('linux', {}, 'x11')).toContain('--ozone-platform=headless');
    expect(serverModeProblem('linux', { SAS_API_AUTH: 'compat' }, 'headless')).toContain('SAS_API_AUTH=compat is refused');
    expect(serverModeProblem('linux', { SAS_API_BIND_HOST: '0.0.0.0' }, 'headless')).toContain('SAS_API_BIND_HOST=0.0.0.0 is refused');
    expect(serverModeProblem('linux', { SAS_API_BIND_HOST: '192.168.1.5' }, 'headless')).toContain('SSH tunnel');
  });

  it('requires the token, sounds on the device except on Linux unless told otherwise, and marks the process', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(isServerMode()).toBe(false);
    enterServerMode(env, 'linux');
    expect(env).toEqual({ SAS_API_AUTH: 'strict', SAS_ENGINE_DUMMY_DEVICE: '1' });
    expect(isServerMode()).toBe(true);
    const device: NodeJS.ProcessEnv = { SAS_SERVER_AUDIO: 'device' };
    enterServerMode(device, 'linux');
    expect(device.SAS_ENGINE_DUMMY_DEVICE).toBeUndefined();
    expect(device.SAS_API_AUTH).toBe('strict');
    for (const system of ['darwin', 'win32'] as const) {
      const own: NodeJS.ProcessEnv = {}, none: NodeJS.ProcessEnv = { SAS_SERVER_AUDIO: 'none' };
      enterServerMode(own, system);
      enterServerMode(none, system);
      expect([own.SAS_ENGINE_DUMMY_DEVICE, none.SAS_ENGINE_DUMMY_DEVICE]).toEqual([undefined, '1']);
    }
  });

  it('a dialog nobody can see is answered at once as if closed; with a window it is the ordinary one', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const shown: string[] = [];
    const dialog = {
      showMessageBox: async () => { shown.push('ask'); return { response: 0, checkboxChecked: false }; },
      showOpenDialog: async () => { shown.push('open'); return { canceled: false, filePaths: ['/a'] }; },
      showSaveDialog: async () => { shown.push('save'); return { canceled: false, filePath: '/a' }; },
      showErrorBox: () => { shown.push('tell'); },
    } as unknown as Electron.Dialog;
    let looks = false;
    answerUnseenDialogs(dialog, () => looks);
    const askAll = async (): Promise<unknown[]> => {
      dialog.showErrorBox('Bad', 'thing');
      return [await dialog.showMessageBox({ message: 'Delete?', buttons: ['Delete', 'Keep'] }), await dialog.showMessageBox({ message: 'Delete?', buttons: ['Keep', 'Delete'], cancelId: 0 }),
        await dialog.showOpenDialog({}), await dialog.showSaveDialog({})];
    };
    expect(await askAll()).toEqual([{ response: 1, checkboxChecked: false }, { response: 0, checkboxChecked: false }, { canceled: true, filePaths: [] }, { canceled: true, filePath: '' }]);
    expect([shown, warn.mock.calls.length]).toEqual([[], 5]);
    looks = true;
    await askAll();
    expect(shown).toEqual(['tell', 'ask', 'ask', 'open', 'save']);
    warn.mockRestore();
  });

  it('main-entry checks the server mode after the AppImage guard and before ./index loads; index skips MCP and updates', () => {
    const entry = fs.readFileSync(path.join(__dirname, '../main-entry.ts'), 'utf8');
    const guard = entry.indexOf('if (refusal) { await refuseStart(refusal); return; }');
    const problem = entry.indexOf('serverModeProblem(process.platform');
    const refuse = entry.indexOf('if (problem) { await refuseStart(problem); return; }');
    const enter = entry.indexOf('enterServerMode(process.env)');
    const index = entry.indexOf("import('./index')");
    expect(guard).toBeGreaterThan(0);
    expect(problem).toBeGreaterThan(guard);
    expect(refuse).toBeGreaterThan(problem);
    expect(enter).toBeGreaterThan(refuse);
    expect(index).toBeGreaterThan(enter);
    const main = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf8');
    expect(main).toContain("if (!isServerMode()) Promise.all([import('./mcp-server')");
    expect(main).toContain("if (!isServerMode()) import('./services/update-checker')");
  });
});
