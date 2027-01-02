/**
 * @jest-environment node
 *
 * MIT asks that its text goes with every copy. People copy a single plug-in's folder to begin one of their own, so each
 * MIT package of this repository has the text beside it, or in the folder that holds it.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim());
/** Published as a repository of its own, whose LICENSE is in packages/contract/export/repo. */
const elsewhere = new Set(['sas-arranger/packages/contract/export/reader']);

function isMit(file: string): boolean {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  return file.endsWith('.json') ? (JSON.parse(text) as { license?: string }).license === 'MIT' : /^license = "MIT"$/m.test(text);
}

function hasText(folder: string): boolean {
  for (let at = folder; at !== '.'; at = path.posix.dirname(at)) {
    const file = path.join(root, at, 'LICENSE');
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').startsWith('MIT License');
  }
  return false; // the one at the top is Lab's own: GPL-3.0
}

test('every MIT package has the text of its licence', () => {
  const packages = execFileSync('git', ['ls-files', '*package.json', '*Cargo.toml'], { cwd: root, encoding: 'utf8' }).split('\n')
    .filter(file => file.includes('/') && !/__fixtures__|\/fixtures\//.test(file) && fs.existsSync(path.join(root, file)) && isMit(file))
    .map(file => path.posix.dirname(file));
  expect(packages.length).toBeGreaterThan(15);
  expect(packages.filter(folder => !elsewhere.has(folder) && !hasText(folder))).toEqual([]);
});
