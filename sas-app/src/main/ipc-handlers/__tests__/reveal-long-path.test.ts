import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const openPath = jest.fn(async () => '');
jest.mock('electron', () => ({ ipcMain: { handle: jest.fn() }, shell: { openPath, showItemInFolder: jest.fn() }, app: { getPath: () => '' } }));

import { revealPath } from '../app-paths';

describe('showing a folder whose path is longer than Explorer can show', () => {
  let root: string;
  let long: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'reveal-'));
    long = path.join(root, 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100));
    fs.mkdirSync(long, { recursive: true });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  beforeEach(() => openPath.mockClear());

  it('says so on Windows, and asks Explorer nothing', async () => {
    const r = await revealPath(long, 'win32');
    expect(r).toEqual({ success: false, error: expect.stringContaining('longer than 259 characters') });
    expect(openPath).not.toHaveBeenCalled();
  });

  it('opens a shorter one there, and a long one on the Mac', async () => {
    expect(await revealPath(root, 'win32')).toEqual({ success: true });
    expect(await revealPath(long, 'darwin')).toEqual({ success: true });
    expect(openPath.mock.calls).toEqual([[root], [long]]);
  });
});
