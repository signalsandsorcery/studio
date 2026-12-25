/** @jest-environment node */
/**
 * Every tool that changes something is called by a test that starts the app, or is on a list that says which test sees it
 * or why none can (tests/e2e-electron/cli-ui-parity/tools-unseen.ts). The tools are the really registered ones; those that
 * a panel brings are only there in the running app, and coverage-gate.spec.ts compares them too.
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { changing, gaps, NO_GAPS } from '../../../tests/e2e-electron/cli-ui-parity/coverage';
import { SEEN_ELSEWHERE, UNSEEN, UNSEEN_COUNT } from '../../../tests/e2e-electron/cli-ui-parity/tools-unseen';

const mockNever = jest.fn(() => { throw new Error('registering a tool does nothing else'); });
jest.mock('electron-store', () => ({ __esModule: true, default: jest.fn(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn(), has: jest.fn() })) }));
jest.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => process.env.HOME, getAppPath: () => process.env.HOME, getVersion: () => '0.0.0-test', on: jest.fn(), once: jest.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  safeStorage: {}, ipcMain: { on: jest.fn(), handle: jest.fn() }, shell: {}, dialog: {},
}));
jest.mock('better-sqlite3', () => mockNever);
// As in the app with a project open; which tools are offered depends on it.
jest.mock('../services/core-project-state', () => ({ ...jest.requireActual<object>('../services/core-project-state'), isCoreProjectOpen: () => true }));

const recording = process.env.SAS_STORE_RECORDING;
afterAll(() => { process.env.SAS_STORE_RECORDING = recording; });
const FOLDER = path.join(__dirname, '../../../tests/e2e-electron');

test('every tool that changes something has a test, or is on a list', () => {
  process.env.SAS_STORE_RECORDING = '1'; // the other units turn recording off
  const { registerAllTools } = require('../tools/register-all-tools') as typeof import('../tools/register-all-tools');
  const { ToolRegistry } = require('../services/tool-registry') as typeof import('../services/tool-registry');
  registerAllTools();
  const names = changing(ToolRegistry.getInstance().listTools({ includeDeferred: true }));
  expect(names.length).toBeGreaterThan(200);
  expect(gaps(names, name => !name.startsWith('plugin:'))).toEqual(NO_GAPS);
  expect(Object.values(UNSEEN).flat()).toHaveLength(UNSEEN_COUNT);
});

test('the tests named on the list are there and run', () => {
  for (const [spec, title] of SEEN_ELSEWHERE) {
    const text = readFileSync(path.join(FOLDER, `${spec}.spec.ts`), 'utf8');
    const at = text.indexOf(title.replace(/'/g, "\\'"));
    expect([spec, title, at > -1]).toEqual([spec, title, true]);
    expect([title, text.slice(text.lastIndexOf('\n', at), at)]).toEqual([title, expect.not.stringMatching(/\.(skip|fixme|only)\(/)]);
  }
});
