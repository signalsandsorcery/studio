/**
 * The one rule for the plugin SDK's version. The contract is PLUGIN_SDK_VERSION (the SDK's constant and the app's copy;
 * `sdk-copies.test.ts` keeps them the same). The package shares its major and minor, and its patch may run ahead: CI adds
 * one on each publish. The changelog's newest number is the contract. No bundled plugin asks for more than that.
 */
import * as fs from 'fs';
import * as path from 'path';
import { PLUGIN_SDK_VERSION } from '../constants/sdk-version';

const ROOT = path.resolve(__dirname, '../../../..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const parts = (version: string): number[] => {
  const found = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!found) throw new Error(`Not a version: ${version}`);
  return found.slice(1).map(Number);
};
const atMost = (version: string, limit: string): boolean => {
  const a = parts(version);
  const b = parts(limit);
  const first = a.findIndex((n, i) => n !== b[i]);
  return first < 0 || a[first] < b[first];
};

const manifests = fs.readdirSync(ROOT)
  .filter((dir) => dir.startsWith('sas-'))
  .flatMap((dir) => [`${dir}/plugin.json`, `${dir}/src/plugin.json`])
  .filter((file) => fs.existsSync(path.join(ROOT, file)));

describe('the version of the plugin SDK', () => {
  test('the package has the major and minor of the contract, and is not behind it', () => {
    const { version } = JSON.parse(read('sas-plugin-sdk/package.json')) as { version: string };
    expect(parts(version).slice(0, 2)).toEqual(parts(PLUGIN_SDK_VERSION).slice(0, 2));
    expect(atMost(PLUGIN_SDK_VERSION, version)).toBe(true);
  });

  test('the newest number in the changelog is the contract', () => {
    const newest = /^## (\d+\.\d+\.\d+)\b/m.exec(read('sas-plugin-sdk/CHANGELOG.md'))?.[1];
    expect(newest).toBe(PLUGIN_SDK_VERSION);
  });

  test('the bundled plugins are found', () => {
    expect(manifests.length).toBeGreaterThanOrEqual(16);
  });

  test.each(manifests)('%s asks for no newer host than this one', (file) => {
    const { minHostVersion } = JSON.parse(read(file)) as { minHostVersion?: string };
    if (minHostVersion !== undefined) expect([minHostVersion, atMost(minHostVersion, PLUGIN_SDK_VERSION)]).toEqual([minHostVersion, true]);
  });
});
