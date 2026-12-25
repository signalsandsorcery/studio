/** @jest-environment node */
/**
 * A spec that starts the app belongs to one group of tests/e2e-electron/groups.json, so that none is left out without
 * anybody noticing. `first` and `second` run in any order; `timing` with nothing else running, because it measures time
 * or sound as it is played; `own` names what a spec needs that no group has. `plugins` runs with a real plug-in scan
 * (STUDIO_PLUGIN_FLOWS=1), the others without: a spec with tests of both kinds is in `plugins` and in one of the others.
 */
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

const FOLDER = path.join(__dirname, '../../../tests/e2e-electron');
const { own, ...groups } = JSON.parse(readFileSync(path.join(FOLDER, 'groups.json'), 'utf8')) as { own: Record<string, string> } & Record<'first' | 'second' | 'plugins' | 'timing', string[]>;
const specs = (readdirSync(FOLDER, { recursive: true }) as string[]).filter(file => file.endsWith('.spec.ts')).map(file => file.slice(0, -'.spec.ts'.length).replace(/\\/g, '/')).sort();

const text = (spec: string): string => readFileSync(path.join(FOLDER, `${spec}.spec.ts`), 'utf8').replace(/^import .*$/gm, '');
const withScan = (spec: string): boolean => /\bisolatedWithPlugins\b/.test(text(spec)), without = (spec: string): boolean => /\bisolated\b(?!['-])/.test(text(spec).replace(/'[^'\n]*'|\/\*[^]*?\*\//g, ''));
const { plugins, ...others } = groups;
const inOthers = [...Object.values(others).flat(), ...Object.keys(own)];

test('every spec is in a group, in one of those without plug-ins at most, and only what is there', () => {
  expect(specs.length).toBeGreaterThan(100);
  expect([...new Set([...inOthers, ...plugins])].sort()).toEqual(specs);
  expect(inOthers.filter((spec, i) => inOthers.indexOf(spec) !== i)).toEqual([]);
  expect(new Set(plugins).size).toBe(plugins.length);
});

test('a spec with a group of its own says what it needs', () => {
  for (const [spec, needs] of Object.entries(own)) expect([spec, needs]).toEqual([spec, expect.stringMatching(/\w+ .+\.$/)]);
});

test('each kind of test has a run that does not skip it: with the plug-in scan, and without', () => {
  const asks = specs.filter(spec => !(spec in own));
  expect(asks.filter(withScan).length).toBeGreaterThan(5);
  expect(asks.filter(spec => withScan(spec) && !plugins.includes(spec))).toEqual([]);
  expect(asks.filter(spec => without(spec) && !inOthers.includes(spec))).toEqual([]);
});
