/**
 * @jest-environment node
 *
 * What Studio hands to the system: only a web address goes to the browser, and a folder's name reaches a program as it is.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockOpenExternal = jest.fn(async (_address: string) => undefined);
const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
jest.mock('electron', () => ({
  shell: { openExternal: (address: string) => mockOpenExternal(address) },
  dialog: {},
  BrowserWindow: {},
  app: { getPath: () => '' },
  ipcMain: { handle: (name: string, run: never) => mockHandlers.set(name, run) },
}));
jest.mock('electron-store', () => jest.fn(() => ({ get: () => undefined, set: () => undefined })));
jest.mock('../surge-manager', () => ({ surgeManager: {} }));
jest.mock('../services/analytics', () => ({}));

import { registerSetupSystemHandlers } from '../handlers/setup-system';
import { SamplePackDownloadService } from '../services/sample-pack-download-service';

it('opens a web address in the browser, and nothing else', async () => {
  registerSetupSystemHandlers();
  const open = (address: string): Promise<unknown> => mockHandlers.get('open:external')!({}, address);
  const web = ['https://signalsandsorcery.com/a?b=c&d', 'HTTP://localhost:1'];
  for (const address of web) await open(address);
  for (const address of ['file:///C:/a/program', 'C:\\a\\program', '\\\\server\\share\\program', 'other:thing', '']) {
    await expect(open(address)).rejects.toThrow('Only a web address');
  }
  expect(mockOpenExternal.mock.calls).toEqual(web.map((address) => [address]));
});

(process.platform === 'win32' ? it : it.skip)("unpacks the sample pack where the folder's name has signs that a shell reads", async () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-names-'));
  const tmpdir = jest.spyOn(jest.requireActual<typeof os>('os'), 'tmpdir');
  try {
    for (const name of ["O'Brien & Söhne", 'O’Brien', '%OS% 50%', 'a $HOME b']) {
      const temp = path.join(top, name);
      fs.mkdirSync(temp);
      const [from, zip] = [path.join(temp, 'kick.txt'), path.join(temp, 'pack.zip')];
      fs.writeFileSync(from, name);
      execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Compress-Archive -LiteralPath $env:FROM -DestinationPath $env:TO'], {
        env: { ...process.env, FROM: from, TO: zip },
      });
      tmpdir.mockReturnValue(temp);
      const service = SamplePackDownloadService as unknown as { extractZip(zip: string): Promise<string> };
      const out = await service.extractZip(zip);
      expect(path.dirname(out)).toBe(temp);
      expect(fs.readFileSync(path.join(out, 'kick.txt'), 'utf8')).toBe(name);
    }
  } finally {
    tmpdir.mockRestore();
    fs.rmSync(top, { recursive: true, force: true });
  }
}, 60_000);
