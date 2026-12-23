import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-request-logger-'));
const own = path.join(root, 'own-home');
const real = path.join(root, 'real-home');
const folders: Record<string, string> = { home: real, userData: '' };
jest.mock('electron', () => ({ app: { getPath: (name: string) => folders[name] } }));
jest.mock('os', () => ({ ...jest.requireActual<typeof import('os')>('os'), homedir: () => own }));

const logDir = (userData: string): string => {
  folders.userData = userData;
  let dir = '';
  jest.isolateModules(() => {
    dir = (require('../llm-request-logger') as typeof import('../llm-request-logger')).getLLMRequestLogger().getLogDir();
  });
  return dir;
};

describe('where the language-model log is written', () => {
  const platform = process.platform;
  beforeEach(() => {
    // On Windows, Electron's 'home' is the real profile, even in a run with its own home folder.
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    jest.restoreAllMocks();
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('is the app data folder', () => {
    expect(logDir(path.join(root, 'data'))).toBe(path.join(root, 'data', 'llm-logs'));
  });

  it('is the home folder of this run, never the one Electron names, when the app data folder is inside an archive', () => {
    expect(logDir(path.join(root, 'app.asar', 'data'))).toBe(path.join(own, '.signals-and-sorcery', 'llm-logs'));
    expect(fs.existsSync(real)).toBe(false);
  });
});
