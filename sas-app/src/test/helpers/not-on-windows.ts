/**
 * For a test of something that Studio does not have on Windows, or cannot do there yet. The reason stands behind the
 * test's name wherever the list of tests is shown.
 *
 *   const itOnMac = notOnWindows('the packaged smoke is a macOS tool');
 *   itOnMac('launches the core', () => { … });
 */
type Test = Pick<jest.It, 'each'> & ((name: string, run: jest.ProvidesCallback, timeout?: number) => void);

function onWindows(how: jest.It, reason: string): Test {
  if (process.platform !== 'win32') return it;
  const named: Test = ((name, run, timeout) => how(`${name} (${reason})`, run, timeout)) as Test;
  named.each = ((...rows: Parameters<jest.Each>) => (name: string, run: jest.ProvidesCallback, timeout?: number) =>
    (how.each(...rows) as unknown as jest.It)(`${name} (${reason})`, run, timeout)) as unknown as jest.Each;
  return named;
}

/** Not run on Windows. */
export const notOnWindows = (reason: string): Test => onWindows(it.skip, `not on Windows: ${reason}`);

/** Run on Windows too, and red there on the day it passes: then the fault is mended and this can go. */
export const failsOnWindows = (reason: string): Test => onWindows(it.failing as unknown as jest.It, `fails on Windows: ${reason}`);

/** The same for a group of tests. */
export const groupNotOnWindows = (reason: string): ((name: string, run: () => void) => void) =>
  (name, run) => (process.platform === 'win32' ? describe.skip(`${name} (not on Windows: ${reason})`, run) : describe(name, run));

/** Run on one system only, and named with the reason on the others. */
export const onlyOn = (platform: NodeJS.Platform, reason: string): ((name: string, run: jest.ProvidesCallback, timeout?: number) => void) =>
  (name, run, timeout) => (process.platform === platform ? it(name, run, timeout) : it.skip(`${name} (only on ${platform}: ${reason})`, run, timeout));
