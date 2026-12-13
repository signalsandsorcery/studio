/**
 * @jest-environment node
 *
 * S-550 E1 (stage A only, the copy tool not staged): the driver over every SYNTHETIC project (D-456), T1 around each
 * run, the summary written. The real E1 (stage B with sas-convert) uses the same driver with --sas-convert.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runE1, summaryMarkdown, type E1Row } from '../convert-e1/e1';
import { withGeneratedE1Clones } from './helpers/e1-generated-clones';

jest.setTimeout(120_000);

let out: string;
let rows: E1Row[];
const reasons = (r: E1Row | undefined): string[] => (r?.notCarried ?? []).map((n) => n.what);
const detailOf = (r: E1Row | undefined, what: string): string => r?.notCarried.find((n) => n.what === what)?.detail ?? '';

beforeAll(async () => {
  out = fs.mkdtempSync(path.join(os.tmpdir(), 's550-e1-'));
  rows = await withGeneratedE1Clones(out, 'fixture', () => runE1({ out, noProcessScan: true }));
  if (process.env.SAS_E1_SUMMARY_TO) fs.copyFileSync(path.join(out, 'e1-summary.md'), process.env.SAS_E1_SUMMARY_TO);
});
afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

describe('E1 stage A dry run over the synthetic projects', () => {
  it('every project runs; T1 stays green around each run (no v1 byte changes)', () => {
    expect(rows.map((r) => [r.project, r.ok, r.error ?? ''])).toEqual([
      ['Synthetic Beat', true, ''],
      ['Synthetic Frozen', true, ''],
      ['Synthetic Edge', true, ''],
    ]);
    for (const r of rows) expect(r.t1).toEqual([]);
  });

  it('Synthetic Beat: what carries and what is reported', () => {
    const beat = rows[0];
    expect(beat?.carried).toMatchObject({ scenes: 2, tracks: 4, audioTracks: 1, buses: 1, arrangements: 1 });
    const nc = reasons(beat);
    expect(nc).toContain('sampler sounds not carried'); // Hat Loud (gainDb -6)
    expect(detailOf(beat, 'sampler sounds not carried')).toContain('Drums: Hat Loud: gainDb not 0');
    expect(nc).toContain('plugin Dry/Wet settings the new engine cannot hold yet (hostNotCarried, S-539)');
    expect(nc).toContain('bus effects missing from the Edit copy (not carried)');
    expect(nc).toContain('plugin parameter automation (deferred, D-436)');
    expect((beat?.different ?? []).map((d) => d.what)).toContain('tracks matched to the Edit by their name (no stamp), as v1 does');
    expect((beat?.different ?? []).map((d) => d.what)).toContain('track effects rebuilt from their FX blob, as v1 does (at the chain end)');
  });

  it('Synthetic Frozen and Edge: the zone, freeze, stale-sampler, AU, preset and orphan paths are each reported', () => {
    const [, frozen, edge] = rows;
    expect(detailOf(frozen, 'sampler sounds not carried')).toMatch(/Overlap: keys 38-38 overlap/);
    expect(detailOf(frozen, 'sampler sounds not carried')).toMatch(/Backwards: minNote 60 is above maxNote 50 \(silent in v1/);
    expect(reasons(frozen)).toContain('built-in effects of the older project format not carried'); // the pitch shifter
    expect(reasons(frozen)).toContain("samplers left in the Edit behind the track's instrument (not carried)");
    // S-569 AU9: the AU named by identifier is carried; the one named by its .component bundle path stays a drop
    expect(detailOf(frozen, 'plugins that are not VST3 or AU (another format: dropped, D-454)')).toBe('Diva Stale: Old Bundle');
    expect(reasons(edge)).toContain('Edit tracks no row claims (their plugins are not carried)');
    expect(reasons(edge)).toContain('deleted or orphaned rows (not carried)');
    expect(reasons(edge)).toContain('audio files that are missing');
    expect(reasons(edge)).toContain('plugin states not carried (unrecognised)'); // the old preset choice
  });

  it('the summary is written (json + markdown table)', () => {
    expect(fs.existsSync(path.join(out, 'e1-summary.json'))).toBe(true);
    expect(summaryMarkdown(rows)).toMatch(/^\| Project \| Verdict/);
  });
});
