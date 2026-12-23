/**
 * @jest-environment node
 *
 * Two people signed in on one computer, each with the app open: the second copy finds the tool port taken, knows by
 * whom, and leaves the discovery file alone. Real servers, a real port.
 */
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

let mockRuntimeDir = '';
jest.mock('../../../shared/paths', () => ({
  ...(jest.requireActual('../../../shared/paths') as object),
  getRuntimeDir: () => mockRuntimeDir,
}));
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn() },
  app: { getPath: jest.fn().mockReturnValue('/mock/path'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test' },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));

import { SasMcpServer } from '../../mcp-server';
import { toolPortNotice } from '../../../shared/types/tool-port';
import { openToolPort, toolPortStatus } from '../tool-port';

const closers: Array<() => Promise<unknown>> = [];
const listen = (s: http.Server, port = 0): Promise<number> =>
  new Promise((r) => s.listen(port, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
const close = (s: http.Server): Promise<unknown> => new Promise((r) => s.close(r));

async function freePort(): Promise<number> {
  const s = http.createServer();
  const port = await listen(s);
  await close(s);
  return port;
}

beforeEach(() => {
  mockRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-port-'));
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  jest.restoreAllMocks();
  fs.rmSync(mockRuntimeDir, { recursive: true, force: true });
});

it('the first copy has the port; the second says that another copy of Studio has it', async () => {
  const port = await freePort();
  const first = new SasMcpServer({ port });
  closers.push(() => first.stop());
  await openToolPort(first);
  expect(toolPortStatus()).toEqual({ state: 'open', port });
  expect(toolPortNotice(toolPortStatus())).toBeNull();

  const second = new SasMcpServer({ port });
  await expect(openToolPort(second)).rejects.toThrow('EADDRINUSE');
  expect(toolPortStatus()).toEqual({ state: 'taken', port, byStudio: true });
  // it neither writes nor, at its end, removes the discovery file of the one that has the port
  const file = SasMcpServer.getDiscoveryFilePath();
  fs.writeFileSync(file, 'the first copy\'s');
  await second.stop();
  expect(fs.readFileSync(file, 'utf8')).toBe("the first copy's");
  expect(toolPortNotice(toolPortStatus())).toBe(
    `Another copy of Studio on this computer has the tool port (${port}). Assistants set to it work in that one.`,
  );
});

it('a port held by some other program is not called a copy of Studio', async () => {
  const other = http.createServer((_q, r) => r.end('hello'));
  const port = await listen(other);
  closers.push(() => close(other));
  await expect(openToolPort(new SasMcpServer({ port }))).rejects.toThrow('EADDRINUSE');
  expect(toolPortStatus()).toEqual({ state: 'taken', port, byStudio: false });
  expect(toolPortNotice(toolPortStatus())).toBe(
    `Another program on this computer has the tool port (${port}). Assistants set to it cannot reach Studio.`,
  );
});

it('any other failure to start is not told as a taken port', async () => {
  await expect(openToolPort({ getPort: () => 1, start: async () => { throw new Error('no'); } })).rejects.toThrow('no');
  expect(toolPortStatus()).toEqual({ state: 'closed' });
  expect(toolPortNotice(toolPortStatus())).toBeNull();
});
