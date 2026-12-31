/** The log's folder is asked for when a line is written: at import, a test run's own folders are not set yet. */
const file: { resolvePathFn?: () => string } = {};
let folder = '/before';

jest.mock('electron', () => ({ app: { getVersion: () => '0' } }));
jest.mock('electron-store', () => jest.fn(() => ({ get: () => true, set: () => undefined })));
jest.mock('electron-log', () => ({ __esModule: true, default: { transports: { file, console: {} } } }));
jest.mock('../../shared/paths', () => ({ getLogsPath: () => folder }));

it('follows a path override made after the import', () => {
  const { getLogsDirectory } = jest.requireActual<typeof import('../logger')>('../logger');
  folder = '/after';
  expect(file.resolvePathFn!().replace(/\\/g, '/')).toBe('/after/main.log');
  expect(getLogsDirectory()).toBe('/after');
});
