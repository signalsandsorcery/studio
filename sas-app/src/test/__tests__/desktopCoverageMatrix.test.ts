import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const folder = join(__dirname, '../../../tests/e2e-electron');
const rows = [...readFileSync(join(folder, 'COVERAGE-MATRIX.md'), 'utf8').matchAll(/^\| (.+?) \| `(.+?\.spec\.ts)` \| (.+?) \| (.+?) \|$/gm)];

test('the matrix has its rows', () => expect(rows.length).toBeGreaterThan(80));

test.each(rows.map(([, what, file, title, where]) => [what!, file!, title!, where!]))('%s: %s has the test', (_, file, title, where) => {
  const path = join(folder, file);
  expect(existsSync(path)).toBe(true);
  // A title may be a template string, in a loop, and a test that is switched off for good is none.
  const titles = [...readFileSync(path, 'utf8').matchAll(/^\s*test\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gm)].map(([, , name]) => name!.replace(/\\(['"`])/g, '$1'));
  expect(titles.filter((name) => name.includes(title))).not.toEqual([]);
  expect(where).toMatch(/^(all|(macOS|Windows|Linux)(, (macOS|Windows|Linux))*|with a plug-in (effect|instrument)|with Surge XT)$/);
});
