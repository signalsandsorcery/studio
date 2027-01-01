/**
 * A web test that waits for an element to be absent passes for ever once nothing has its id any more, and
 * nobody sees it. So every id that the web tests name has to be in the source of the page.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO = resolve(__dirname, '../../../../..');
/** Gone on purpose: the tests say that these do not come back. */
const GONE = new Set(['desktop-metronome-toggle']);

function files(folder: string, wanted: RegExp): string[] {
  return readdirSync(folder).flatMap((name) => {
    if (['node_modules', 'dist', '__tests__', 'tests', 'vendor'].includes(name)) return [];
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return files(path, wanted);
    return wanted.test(name) ? [path] : [];
  });
}

/** The ids in a text, and the beginnings of those that end in a value. */
function named(text: string): { whole: string[]; begun: string[] } {
  const whole: string[] = [];
  const begun: string[] = [];
  for (const [, , id] of text.matchAll(/getByTestId\(\s*(['"])([^'"]+)\1/g)) whole.push(id);
  for (const [, how, id] of text.matchAll(/data-testid([\^$*]?)=\\?["']([^"'\]$\\]+)/g)) (how ? begun : whole).push(id);
  return { whole, begun };
}

const panels = readdirSync(REPO).filter((name) => /^sas-(.+-plugin|plugin-sdk|recorder|mix-assets)$/.test(name));
const source = [join(REPO, 'sas-app/src'), ...panels.map((name) => join(REPO, name))]
  .flatMap((folder) => files(folder, /\.(tsx?|html)$/)).map((path) => readFileSync(path, 'utf8')).join('\n');
const words = new Set(source.match(/[\w:-]{3,}/g));
/** Ids that the source puts together, such as `accordion-header-${id}`. */
const patterns = [...new Set([...source.matchAll(/`([\w:-]*\$\{[^`\n]*)`/g)].map(([, text]) => text))]
  .map((text) => text.split(/\$\{[^}]*\}/)).filter((parts) => parts.join('').length > 3 && parts.every((part) => /^[\w:-]*$/.test(part)))
  .map((parts) => new RegExp(`^${parts.join('.+')}$`));
const known = (id: string): boolean => words.has(id) || patterns.some((pattern) => pattern.test(id));

describe('the ids that the web tests look for', () => {
  const tests = files(join(REPO, 'sas-app/tests/e2e-web'), /\.ts$/);

  it('are in the source of the page', () => {
    const unknown = tests.flatMap((path) => {
      const { whole, begun } = named(readFileSync(path, 'utf8'));
      return [...whole.filter((id) => !GONE.has(id) && !known(id)), ...begun.filter((id) => !source.includes(id))]
        .map((id) => `${path.split('e2e-web/').pop()}: ${id}`);
    });
    expect([...new Set(unknown)]).toEqual([]);
  });

  it('are found at all, and a made-up one is noticed', () => {
    expect(tests.length).toBeGreaterThan(100);
    expect(named(`page.getByTestId('arrangement-publish'); '[data-testid^="drum-fill-row-"]'`)).toEqual({ whole: ['arrangement-publish'], begun: ['drum-fill-row-'] });
    expect(known('arrangement-publish')).toBe(true);
    expect(known('no-such-thing-here')).toBe(false);
  });
});
