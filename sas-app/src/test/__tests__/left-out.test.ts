/** @jest-environment node */
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { LEFT_OUT, here, ignoredHere } = require('../jest/left-out') as {
  LEFT_OUT: Record<string, string[]>; here(file: string): boolean; ignoredHere(): string[];
};
const APP = path.resolve(__dirname, '../../..');

describe('tests whose files this source is made without', () => {
  for (const [file, tests] of Object.entries(LEFT_OUT)) {
    for (const test of tests) {
      // Said once a run, so that nobody takes the file for tested.
      if (!here(file)) it.skip(`${test} [not in this source: ${file}]`, () => undefined);
      it(`${test} is there and names ${path.basename(file, '.ts')}`, () => {
        expect(existsSync(path.join(APP, test))).toBe(true);
        const loads = (from: string, seen = new Set<string>()): boolean => {
          if (seen.has(from) || !existsSync(from)) return false;
          seen.add(from);
          return [...readFileSync(from, 'utf8').matchAll(/from '(\.[^']+)'/g)].some(([, to]) => {
            const next = path.resolve(path.dirname(from), `${to}.ts`);
            return next === path.join(APP, file) || loads(next, seen);
          });
        };
        expect(loads(path.join(APP, test))).toBe(true);
      });
    }
  }

  it('ignores the test files of what is missing, and no other', () => {
    const paths = Object.values(LEFT_OUT).flat();
    const missing = Object.entries(LEFT_OUT).filter(([file]) => !here(file)).flatMap(([, tests]) => tests);
    const ignored = (test: string): boolean => ignoredHere().some((pattern) => new RegExp(pattern).test(path.join(APP, test)));
    expect(paths.filter(ignored)).toEqual(missing);
    expect(ignored('src/test/__tests__/left-out.test.ts')).toBe(false);
  });
});
