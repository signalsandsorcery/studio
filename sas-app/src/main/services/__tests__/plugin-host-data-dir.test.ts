/**
 * @jest-environment node
 *
 * A plugin's data folder is under the plugins folder (plugin-loader getPluginsDirectory's definition): on Linux the
 * XDG data folder (`$XDG_DATA_HOME/<app>/plugins/<id>/data`), never the config folder the code moved out of.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type Database from 'better-sqlite3';

let testDb: Database.Database;

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));
jest.mock('../debounced-project-save', () => ({ scheduleProjectSave: jest.fn() }));
// Off Linux the plugins folder is under the app's own profile: point that at this test's temporary folder.
let mockUserData = '';
jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual('../../../shared/paths'),
  getConsistentUserDataPath: () => mockUserData,
}));
jest.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) } }));

import { PluginHostImpl } from '../plugin-host-impl';
import { getPluginsDirectory } from '../plugin-loader';
import { createTestDatabase } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

describe('PluginHostImpl.getDataDirectory', () => {
  let dataHome: string;
  beforeEach(async () => {
    testDb = await createTestDatabase();
    dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-data-home-'));
    process.env.XDG_DATA_HOME = dataHome;
    mockUserData = path.join(dataHome, 'profile');
  });
  afterEach(() => {
    delete process.env.XDG_DATA_HOME;
    testDb.close();
    fs.rmSync(dataHome, { recursive: true, force: true });
  });

  it('is <plugins folder>/<id>/data, made on first use', () => {
    const host = new PluginHostImpl('@sas/my-plugin', { projectId: 'p', generatorType: 'midi' });
    const dir = host.getDataDirectory();
    expect(dir).toBe(path.join(getPluginsDirectory(), '@sas_my-plugin', 'data'));
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(dir.startsWith(dataHome + path.sep)).toBe(true);
    if (process.platform === 'linux') {
      expect(dir).toBe(path.join(dataHome, 'signals-and-sorcery', 'plugins', '@sas_my-plugin', 'data'));
      expect(dir).not.toContain(`${path.sep}.config${path.sep}`);
    }
  });
});
