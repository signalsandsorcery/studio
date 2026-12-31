import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const folder = join(__dirname, '../../../../tests/e2e-web');
const rows = [...readFileSync(join(folder, 'COVERAGE-MATRIX.md'), 'utf8').matchAll(/^\| (.+?) \| `(.+?\.spec\.ts)` \| (.+?) \|$/gm)];

test('the matrix has its rows', () => expect(rows.length).toBeGreaterThan(50));

test.each(rows.map(([, what, file, title]) => [what!, file!, title!]))('%s: %s has the test', (_, file, title) => {
  const path = join(folder, file);
  expect(existsSync(path)).toBe(true);
  const titles = [...readFileSync(path, 'utf8').matchAll(/^\s*test\((['"`])(.*?)(?<!\\)\1/gm)].map(([, , name]) => name!.replace(/\\(['"`])/g, '$1'));
  expect(titles.filter((name) => name.includes(title))).not.toEqual([]);
});
