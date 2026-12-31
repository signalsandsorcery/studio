/**
 * Linux: the stem splitter and the audio tool install beside the rest of the app's data, which `$XDG_CONFIG_HOME` moves.
 * An install removes what is there first, so a run with folders of its own must never reach the ones in the home directory.
 */
jest.mock('os', () => ({ ...jest.requireActual<typeof import('os')>('os'), homedir: () => '/home/someone' }));
jest.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'home' ? '/home/someone' : '/tmp'), isPackaged: false, getVersion: () => '0.0.0' },
}));
jest.mock('electron-store', () => jest.fn());

const platform = process.platform;
const config = process.env.XDG_CONFIG_HOME;
Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

const { StemSplitterInstallerService } = require('../stem-splitter-installer') as typeof import('../stem-splitter-installer');
const { AudioToolInstallerService } = require('../audio-tool-installer') as typeof import('../audio-tool-installer');

const posix = (p: string): string => p.replace(/\\/g, '/');

afterEach(() => {
  if (config === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = config;
});

afterAll(() => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
});

describe.each([
  ['stem-splitter', StemSplitterInstallerService],
  ['audio-tool', AudioToolInstallerService],
])('where Linux installs the %s', (folder, service) => {
  it('is under ~/.config by default', () => {
    delete process.env.XDG_CONFIG_HOME;
    expect(posix(service.getInstallPath())).toBe(`/home/someone/.config/signals-and-sorcery/bin/${folder}`);
  });

  it('follows XDG_CONFIG_HOME, and leaves the home directory alone', () => {
    process.env.XDG_CONFIG_HOME = '/tmp/isolated/config';
    expect(posix(service.getInstallPath())).toBe(`/tmp/isolated/config/signals-and-sorcery/bin/${folder}`);
  });

  it('ignores a relative XDG_CONFIG_HOME, as the rest of the app does', () => {
    process.env.XDG_CONFIG_HOME = 'config';
    expect(posix(service.getInstallPath())).toBe(`/home/someone/.config/signals-and-sorcery/bin/${folder}`);
  });
});
