/** @jest-environment node */
/**
 * A spec that starts the app belongs to exactly one group of tests/e2e-electron/groups.json, so that none is left out
 * without anybody noticing. `first` and `second` run in any order; `plugins` with a real plug-in scan
 * (STUDIO_PLUGIN_FLOWS=1); `timing` with nothing else running, because it measures time or sound as it is played; `own`
 * names what a spec needs that no group has.
 */
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

const FOLDER = path.join(__dirname, '../../../tests/e2e-electron');
const { own, ...groups } = JSON.parse(readFileSync(path.join(FOLDER, 'groups.json'), 'utf8')) as { own: Record<string, string> } & Record<'first' | 'second' | 'plugins' | 'timing', string[]>;
const specs = (readdirSync(FOLDER, { recursive: true }) as string[]).filter(file => file.endsWith('.spec.ts')).map(file => file.slice(0, -'.spec.ts'.length).replace(/\\/g, '/')).sort();

test('every spec is in one group, and only what is there', () => {
  expect(specs.length).toBeGreaterThan(100);
  expect([...Object.values(groups).flat(), ...Object.keys(own)].sort()).toEqual(specs);
});

test('a spec with a group of its own says what it needs', () => {
  for (const [spec, needs] of Object.entries(own)) expect([spec, needs]).toEqual([spec, expect.stringMatching(/\w+ .+\.$/)]);
});

test('a spec that asks for the plug-in scan runs where there is one', () => {
  const asks = specs.filter(spec => !(spec in own) && /test\.skip\(!isolatedWithPlugins/.test(readFileSync(path.join(FOLDER, `${spec}.spec.ts`), 'utf8')));
  expect(asks.length).toBeGreaterThan(5);
  expect(asks.filter(spec => !groups.plugins.includes(spec))).toEqual([]);
});
