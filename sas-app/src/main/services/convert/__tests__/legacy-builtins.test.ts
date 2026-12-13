/**
 * @jest-environment node
 *
 * S-558: the legacy engine built-ins as the core's D22 slot. Each Edit attribute is the CachedValue's IDs:: name; absent is
 * the default; out of range / wrong kind is not carried (never clamped). The tables equal the core's (l2-package
 * 4a262f7 crates/model/src/types.rs) when the lab is on this machine.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUILTINS, builtinSlot } from '../legacy-builtins';

const ID = '11111111-2222-4333-8444-555555555555';

describe('builtinSlot', () => {
  it.each(BUILTINS.map((b) => [b.xmlType, b] as const))('%s with no attributes is a fresh plugin (the defaults)', (xmlType, spec) => {
    const r = builtinSlot({ type: xmlType }, ID);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.slot).toMatchObject({ type: 'tracktion', id: ID, enabled: true, builtin: spec.builtin });
    expect(r.slot.params).toEqual(spec.params.map((p) => Math.fround(p.default)));
    expect(Object.keys(r.slot.settings)).toEqual(spec.settings.map((s) => s.attr));
  });

  it('the caller may own the enabled flag (B1: a frozen chain)', () => {
    expect(builtinSlot({ type: 'reverb', enabled: '0' }, ID, true)).toMatchObject({ ok: true, slot: { enabled: true } });
    expect(builtinSlot({ type: 'reverb', enabled: '1' }, ID, false)).toMatchObject({ ok: true, slot: { enabled: false } });
  });

  it("a compressor's attributes map to its params in the legacy engine's index order, as f32, in the legacy engine's units", () => {
    const r = builtinSlot({ type: 'compressor', threshold: '0.25', ratio: '0.75', attack: '10', release: '50', outputDb: '3', inputDb: '-2', sidechainTrigger: '1', enabled: '0' }, ID);
    expect(r).toEqual({ ok: true, slot: { type: 'tracktion', id: ID, enabled: false, builtin: 'compressor', params: [0.25, 0.75, 10, 50, 3, -2].map(Math.fround), settings: { sidechainTrigger: true } } });
  });

  it('the 4-band EQ is xmlType 4bandEq, builtin eq4; the delay length is an integer setting; chorus and phaser are settings only', () => {
    const eq = builtinSlot({ type: '4bandEq', loGain: '3.5', hiFreq: '12000', phaseInvert: '0' }, ID);
    expect(eq.ok && eq.slot.builtin).toBe('eq4');
    expect(eq.ok && eq.slot.params[1]).toBe(Math.fround(3.5));
    expect(builtinSlot({ type: 'delay', length: '375', feedback: '-12', mix: '0.4' }, ID)).toMatchObject({ ok: true, slot: { settings: { length: 375 }, params: [-12, Math.fround(0.4)] } });
    expect(builtinSlot({ type: 'chorus', mixProportion: '0.8' }, ID)).toMatchObject({ ok: true, slot: { params: [], settings: { mixProportion: Math.fround(0.8) } } });
    expect(builtinSlot({ type: 'phaser', feedback: '-0.5' }, ID)).toMatchObject({ ok: true, slot: { settings: { feedback: -0.5 } } });
  });

  it.each([
    [{ type: 'compressor', ratio: '0.99' }, /ratio 0.99 is outside/],
    [{ type: 'delay', length: '0' }, /length 0 is not an integer in/],
    [{ type: 'delay', length: '12.5' }, /not an integer/],
    [{ type: 'phaser', feedback: '1' }, /feedback 1 is outside/],
    [{ type: 'reverb', roomSize: 'big' }, /roomSize big is outside/],
    [{ type: 'compressor', sidechainTrigger: 'yes' }, /not a boolean/],
    [{ type: 'pitchShifter' }, /does not have \(pitchShifter\)/],
    [{ type: 'compressor', attack: '0x10' }, /attack 0x10 is outside/], // NIT: decimal only
    [{ type: 'compressor', attack: '1e2' }, /attack 1e2 is outside/],
  ])('%j is not carried (%s), never clamped', (attrs: Record<string, string>, why: RegExp) => {
    const r = builtinSlot(attrs, ID);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.why).toMatch(why);
  });
});

const CORE = path.join(os.userInfo().homedir, 'sas-lab', 'sas-engine-core');
(fs.existsSync(path.join(CORE, '.git')) ? describe : describe.skip)("the tables are the core's (4a262f7 sas_model::types)", () => {
  const src = (): string => execFileSync('git', ['-C', CORE, 'show', '4a262f7:crates/model/src/types.rs']).toString();
  const block = (text: string, name: string): string => {
    const i = text.indexOf(`const ${name}: &[`);
    expect(i).toBeGreaterThan(0);
    return text.slice(i, text.indexOf('];', i));
  };
  const num = (s: string): number => (s.includes('/') ? Number(s.split('/')[0]) / Number(s.split('/')[1]) : Number(s.replace(/_/g, '')));
  it.each([['reverb', 'REVERB_PARAMS'], ['delay', 'DELAY_PARAMS'], ['compressor', 'COMPRESSOR_PARAMS'], ['eq4', 'EQ4_PARAMS']])('%s params: attr, range and default in order', (builtin, name) => {
    const text = src();
    const core = [...block(text, name).matchAll(/fxp\("[^"]+",\s*"([^"]+)",\s*([-\d.]+),\s*([-\d.]+),\s*([^)]+)\)/g)].map((m) => {
      const def = (m[4] as string).trim();
      return { attr: m[1], min: Number(m[2]), max: Number(m[3]), default: def === 'COMPRESSOR_THRESHOLD' ? 0.5011872 : num(def.replace(/\.0 \/ /, '/').replace(/ /g, '')) };
    });
    const mine = BUILTINS.find((b) => b.builtin === builtin)?.params.map((p) => ({ ...p, default: Math.fround(p.default) }));
    expect(mine).toEqual(core.map((c) => ({ ...c, default: Math.fround(c.default) })));
  });
  it.each([['delay', 'DELAY_SETTINGS'], ['chorus', 'CHORUS_SETTINGS'], ['phaser', 'PHASER_SETTINGS'], ['compressor', 'COMPRESSOR_SETTINGS'], ['eq4', 'EQ4_SETTINGS']])('%s settings: attr names in order', (builtin, name) => {
    const b = block(src(), name);
    const attrs = [...b.matchAll(/(?:fxs|fxb)\("([^"]+)"|attr:\s*"([^"]+)"/g)].map((m) => m[1] ?? m[2]);
    expect(BUILTINS.find((x) => x.builtin === builtin)?.settings.map((s) => s.attr)).toEqual(attrs);
  });
  it('the xml types are the core xml_type()s', () => {
    const text = src();
    for (const b of BUILTINS) expect(text).toContain(`TracktionFx::${b.builtin === 'eq4' ? 'Eq4' : b.builtin[0]?.toUpperCase() + b.builtin.slice(1)} => "${b.xmlType}",`);
  });
});
