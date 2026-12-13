/**
 * @jest-environment node
 *
 * S-550 stage A x S-538: `tracks.preset_state` and the freeze snapshot as the core's {blob, encoding}, by v1's own
 * rules. Each case is a shape one of the app's writers stores (instrument-state-capture.ts, project-binding-service.ts,
 * the plugin host) or an old row v1 still reads (bare base64, the preset choice). Anything else is not carried.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifyPresetState, classifySnapshotState, looksBase64, STATE_ENCODINGS } from '../legacy-state-encodings';
import planSchema from '../../../../shared/convert/convert-plan-1.schema.json';

const B64 = Buffer.from('<PLUGIN type="vst" state="5.abc"/>').toString('base64');

describe('tracks.preset_state (v1: apply-plugin-state.ts)', () => {
  it.each([
    ['the raw capture (instrument-state-capture: a third-party synth)', JSON.stringify({ pluginState: B64, stateType: 'raw', synth: { category: 'custom', name: 'Diva' }, pluginVersion: '1.4', version: 1, updated_at: 'x' }), { kind: 'state', text: B64, encoding: 'raw' }],
    ['the ValueTree capture (instrument-state-capture)', JSON.stringify({ pluginState: B64, stateType: 'valuetree', synth: { category: 'captured', name: 'captured-sound' }, version: 1, updated_at: 'x' }), { kind: 'state', text: B64, encoding: 'valuetree' }],
    ['a wrapper with no stateType (v1: the ValueTree path)', JSON.stringify({ pluginState: B64, version: 1 }), { kind: 'state', text: B64, encoding: 'valuetree' }],
    ['a legacy bare-base64 row (v1: not JSON, the ValueTree path)', B64, { kind: 'state', text: B64, encoding: 'valuetree' }],
    ['empty', '', { kind: 'none' }],
    ['an empty wrapper', '{}', { kind: 'none' }],
  ])('%s', (_n: string, column: string, want: unknown) => {
    expect(classifyPresetState(column)).toEqual(want);
  });

  it.each([
    ['an unknown stateType', JSON.stringify({ pluginState: B64, stateType: 'vst3-chunk' }), /unknown type \(vst3-chunk\)/],
    ['an old preset choice (TrackPresetState {synth, eq, …}: v1 restores nothing)', JSON.stringify({ synth: { category: 'lead', name: 'Sky' }, eq: null, last_prompt: 'x' }), /preset choice with no plugin state/],
    ['a pluginState that is not base64', JSON.stringify({ pluginState: '<xml>not base64</xml>', stateType: 'valuetree' }), /not base64/],
    ['a pluginState that is not text', JSON.stringify({ pluginState: 42, stateType: 'raw' }), /not text/],
    ['JSON of another shape', '[1,2]', /unknown shape/],
    ['neither JSON nor base64', 'DBSTATE!', /neither the wrapper nor base64/],
  ])('%s is not carried, never guessed', (_n: string, column: string, why: RegExp) => {
    const c = classifyPresetState(column);
    expect(c.kind).toBe('not-carried');
    if (c.kind === 'not-carried') expect(c.why).toMatch(why);
  });

  it('the blob is the state text, never the wrapper', () => {
    const c = classifyPresetState(JSON.stringify({ pluginState: B64, stateType: 'raw', synth: { name: 'x' } }));
    expect(c.kind === 'state' && c.text).toBe(B64);
  });
});

describe('the freeze snapshot (v1: freeze-chain-snapshot.ts)', () => {
  it('raw (an external) and valuetree (a built-in) carry; none is none; anything else is not carried', () => {
    expect(classifySnapshotState('raw', B64)).toEqual({ kind: 'state', text: B64, encoding: 'raw' });
    expect(classifySnapshotState('valuetree', B64)).toEqual({ kind: 'state', text: B64, encoding: 'valuetree' });
    expect(classifySnapshotState('none', undefined)).toEqual({ kind: 'none' });
    expect(classifySnapshotState('chunk', B64).kind).toBe('not-carried');
    expect(classifySnapshotState('raw', 'not base64!').kind).toBe('not-carried');
  });
});

describe("the encoding words are the core's", () => {
  it("equal the pinned convert-plan/1 schema's state.encoding enum (e1ef92b)", () => {
    // $defs.$external.properties.$external.properties.state.oneOf[*].properties.encoding.enum
    const at = (v: unknown, k: string): unknown => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined);
    const oneOf = at(at(at(at(at(at(planSchema, '$defs'), '$external'), 'properties'), '$external'), 'properties'), 'state');
    const options = (at(oneOf, 'oneOf') as unknown[]) ?? [];
    const state = options.map((o) => at(at(at(o, 'properties'), 'encoding'), 'enum')).find((e): e is string[] => Array.isArray(e));
    expect([...(state ?? [])].sort()).toEqual([...STATE_ENCODINGS].sort());
  });
  const C1 = path.join(os.userInfo().homedir, 'sas-lab', 'wt', 'c1-prod');
  (fs.existsSync(path.join(C1, '.git')) ? it : it.skip)("equal sas_legacy_state::ENCODINGS (S-538 branch s538-presets 227f161)", () => {
    const src = execFileSync('git', ['-C', C1, 'show', '227f161:crates/legacy-state/src/lib.rs']).toString();
    const m = /pub const ENCODINGS: &\[&str\] = &\[([^\]]*)\];/.exec(src);
    expect(m).not.toBeNull();
    const words = [...((m as RegExpExecArray)[1] as string).matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(words).toEqual([...STATE_ENCODINGS]);
  });
  it('base64 means RFC 4648 text', () => {
    expect(looksBase64(B64)).toBe(true);
    expect(looksBase64('abc')).toBe(false);
    expect(looksBase64('ab$=')).toBe(false);
  });
});
