/**
 * @jest-environment node
 *
 * A project that came from another computer names its sounds under that computer's data folder. The converter finds them
 * in this computer's sample folders, as the old app does when it opens such a project.
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clonePass } from '../clone-pass';
import { collectCloneRequests, collectZoneRequests, panelSampleCloneKey, type EditJson } from '../plan-builder';
import type { ReadonlyLegacyStore } from '../readonly-store';

const OLD = '/Users/someone-else/Library/Application Support/old-app';
let userData: string;
let run: string;
let kick: string;
let take: string;

beforeAll(() => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sample-root-')));
  userData = path.join(root, 'data');
  run = path.join(root, 'run');
  fs.mkdirSync(run);
  kick = path.join(userData, 'sample-packs', 'kit-1', 'kick.wav');
  take = path.join(userData, 'user-samples', 'take.wav');
  for (const f of [kick, take]) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `sound ${path.basename(f)}`);
  }
});
afterAll(() => fs.rmSync(path.dirname(run), { recursive: true, force: true }));

/** A store that holds drum tracks with these stored sounds, and nothing else. */
function storeWith(sounds: Record<string, string>): ReadonlyLegacyStore {
  const select = (sql: string, ...args: unknown[]): unknown[] => {
    if (sql.startsWith('SELECT id, scene_id, instrument_plugin_id')) {
      return Object.keys(sounds).map((id) => ({ id, scene_id: 'scene', instrument_plugin_id: 'sas.drum-sampler' }));
    }
    const id = sql.startsWith('SELECT value FROM plugin_data') ? /^track:(.+):samplePath$/.exec(String(args[2]))?.[1] : undefined;
    return id !== undefined && sounds[id] !== undefined ? [{ value: JSON.stringify(sounds[id]) }] : [];
  };
  return { select } as unknown as ReadonlyLegacyStore;
}
const panelSources = (sounds: Record<string, string>, root?: string): Record<string, string> =>
  Object.fromEntries(collectCloneRequests(storeWith(sounds), 'p', root === undefined ? {} : { userData: root }).map((r) => [r.key, r.source]));
const editWith = (...sources: string[]): EditJson =>
  ({ schema: 'edit-json/1', tracks: [{ plugins: [{ position: 0, attrs: { type: 'sampler' }, other: sources.map((source) => ({ name: 'SOUND', attrs: { source } })) }] }] }) as unknown as EditJson;

describe('a drum panel sound of another computer', () => {
  it('is read from the sample folders of this one', () => {
    expect(panelSources({ a: `${OLD}/sample-packs/kit-1/kick.wav`, b: 'C:\\Users\\x\\old-app\\user-samples\\take.wav' }, userData)).toEqual({
      [panelSampleCloneKey('a')]: kick,
      [panelSampleCloneKey('b')]: take,
    });
  });

  it('keeps its stored path when this computer does not have it, or when the file is where it says', async () => {
    const gone = `${OLD}/sample-packs/kit-1/gone.wav`;
    const other = path.join(run, 'elsewhere.wav');
    fs.writeFileSync(other, 'x');
    expect(Object.values(panelSources({ a: gone, b: other }, userData))).toEqual([gone, other]);
    const [outcome] = await clonePass([{ key: 'a', source: gone }], run);
    expect(outcome).toMatchObject({ status: 'missing', source: gone });
  });

  it('is left as stored when no data folder is named', () => {
    expect(Object.values(panelSources({ a: `${OLD}/sample-packs/kit-1/kick.wav` }))).toEqual([`${OLD}/sample-packs/kit-1/kick.wav`]);
  });
});

it("a sampler sound of another computer keeps its key, which the plan looks it up by", () => {
  const stored = [`${OLD}/sample-packs/kit-1/kick.wav`, 'C:\\old-app\\user-samples\\take.wav', 'not-a-path.wav'];
  expect(collectZoneRequests(editWith(...stored), { userData })).toEqual([
    { key: `zone:${stored[0]}`, source: kick },
    { key: `zone:${stored[1]}`, source: take },
  ]);
});
