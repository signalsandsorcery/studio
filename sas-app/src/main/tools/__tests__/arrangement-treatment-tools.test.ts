/**
 * @jest-environment node
 *
 * Placed treatments for agents (S-094): arrangement_place_treatment /
 * arrangement_remove_treatment over the real fixture DB and runtime, with the
 * real prerequisites helpers (names through the EntityResolver; only the
 * project gate is faked):
 *  - place by instance / track NAME, a type and a bar (a span for sweeps);
 *    an asset by name implies its asset type; linked copies play it too;
 *  - the contract's rules up front: unknown types, bad params, bars out of
 *    range, overlapping replacing treatments, asset types off an asset layer;
 *  - arrangement_get lists each lane's treatments (ids); remove by id or by
 *    the bar it covers (several → a clarification); undo restores;
 *  - the description lists every placeable type with its params;
 *  - the tools write only arrangement rows, never the composition (D-045).
 */
import type Database from 'better-sqlite3';
import { TREATMENT_SPECS } from '@signalsandsorcery/arranger-contract';

import type { OperationResult } from '../../../shared/types/tool-registry.types';

jest.mock('../lib/prerequisites', () => ({ ...jest.requireActual('../lib/prerequisites'), requireProjectAsync: jest.fn() }));

let mockOpenStore: ((action: string) => Promise<unknown>) | null = null;
jest.mock('../lib/core-shared-route', () => ({ ...jest.requireActual('../lib/core-shared-route'), isCoreSharedRoute: (): boolean => true }));
jest.mock('../../services/core-arrangement-store', () => ({
  ...jest.requireActual('../../services/core-arrangement-store'),
  openCoreArrangementStore: (action: string): Promise<unknown> => (mockOpenStore as (a: string) => Promise<unknown>)(action),
}));

import { requireProjectAsync } from '../lib/prerequisites';
import { workspaceEditStore, type WorkspaceEditStore } from './helpers/workspace-edit-store';
import { seedArrangerProject, type SeededArrangerProject } from '../../services/arranger/__tests__/arranger-stem-fixtures';
import {
  arrangement_duplicate_instance,
  arrangement_get,
  arrangement_place_treatment,
  arrangement_remove_treatment,
} from '../arrangement-edit-tools';

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;

let p: SeededArrangerProject;
let fx: WorkspaceEditStore;
const IMPACT = 'trk-impact-treat';

type Tool = { handler: (params: Record<string, unknown>) => Promise<OperationResult> };
const run = (tool: Tool, params: Record<string, unknown> = {}): Promise<OperationResult> => tool.handler(params);
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

interface LaneView {
  trackId: string;
  treatments?: Array<{ id: string; type: string; bar: number; bars: number; label: string; params?: Record<string, unknown> }>;
}
async function lanes(instanceIndex: number): Promise<Map<string, LaneView>> {
  const got = changes(await run(arrangement_get));
  const inst = (got.instances as Array<{ variantId: string }>)[instanceIndex];
  const variant = (got.variants as Array<{ variantId: string; layers: LaneView[] }>).find((v) => v.variantId === inst.variantId);
  return new Map((variant?.layers ?? []).map((l) => [l.trackId, l]));
}

function snapshotAll(db: Database.Database): Map<string, string> {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
  return new Map(tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all())]));
}

beforeEach(async () => {
  jest.clearAllMocks();
  p = await seedArrangerProject('treat-tools');
  // A mix-assets impact hit in the Hook (scene B).
  p.db
    .prepare(
      `INSERT INTO tracks (id, project_id, scene_id, display_name, engine_track_id, track_index, volume, pan, muted, midi_hash, preset_state, instrument_plugin_id, created_at, updated_at)
       VALUES (?, ?, ?, 'Impact', '{ENG-IMPACT}', 5, 0.75, 0, 0, 'midi-impact', 'preset-impact', 'surge-xt', datetime('now'), datetime('now'))`
    )
    .run(IMPACT, p.projectId, p.sceneB);
  p.db
    .prepare(`INSERT INTO plugin_data (plugin_id, project_id, scope, scope_id, key, value) VALUES ('@signalsandsorcery/mix-assets', ?, 'scene', ?, ?, ?)`)
    .run(p.projectId, p.sceneB, `track:${IMPACT}:mixAsset`, JSON.stringify({ kind: 'hit', sampleName: 'impact_01' }));
  fx = workspaceEditStore(p.db, p.projectId);
  mockOpenStore = fx.open;
  mockGate.mockResolvedValue({ ok: true, project: { id: p.projectId } } as never);
  fx.workspace.getOrCreateProjectArrangement(p.projectId);
});
afterEach(() => {
  p.destroy();
});

describe('arrangement_place_treatment / arrangement_remove_treatment (S-094)', () => {
  it('the description lists every placeable type with its params; the schema enumerates them', () => {
    for (const spec of Object.values(TREATMENT_SPECS)) expect(arrangement_place_treatment.description).toContain(`${spec.type} — ${spec.label}`);
    expect(arrangement_place_treatment.description).toContain('repeats (int 2–16, default 8)');
    expect(arrangement_place_treatment.description).toContain('curve (exp|linear, default exp)');
    const typeProp = (arrangement_place_treatment.inputSchema.properties as Record<string, { enum?: string[] }>).type;
    expect(typeProp.enum).toEqual(Object.keys(TREATMENT_SPECS));
  });

  it('places by names; a sweep spans bars; arrangement_get lists it; linked copies play it; undo removes it', async () => {
    await run(arrangement_duplicate_instance, { instance: 'Verse 1', linked: true });
    // Two verses now: "the verse" is ambiguous — a clarification, never first-match-wins.
    const which = await run(arrangement_place_treatment, { instance: 'the verse', track: 'kick', type: 'fill_roll16', bar: 4 });
    expect(which).toMatchObject({ success: false });
    expect(which.remediation?.category).toBe('clarification_needed');
    const placed = await run(arrangement_place_treatment, { instance: 'Verse 1', track: 'kick', type: 'fill_roll16', bar: 4 });
    expect(placed).toMatchObject({ success: true });
    expect(changes(placed)).toMatchObject({ applied: 1, dropped: [] });
    expect(changes(placed).alsoAffects).toHaveLength(1); // the linked copy
    expect(placed.events?.map((e) => e.type)).toEqual(['arrangement:edited']);
    const id = changes(placed).treatmentId as string;

    const sweep = await run(arrangement_place_treatment, { index: 0, track: 'pad', type: 'hp_sweep', bar: 1, bars: 3, params: { end_hz: 900 } });
    expect(sweep.success).toBe(true);

    const verse = await lanes(0);
    expect(verse.get(p.tracks.a1)?.treatments).toEqual([expect.objectContaining({ id, type: 'fill_roll16', bar: 4, bars: 1, label: 'Roll 1/16 bar 4' })]);
    expect(verse.get(p.tracks.a2)?.treatments).toEqual([
      expect.objectContaining({ type: 'hp_sweep', bar: 1, bars: 3, label: 'High-pass sweep bars 1–3', params: expect.objectContaining({ bars: 3, end_hz: 900 }) }),
    ]);
    expect((await lanes(1)).get(p.tracks.a1)?.treatments?.[0]?.id).toBe(id); // linked copy

    expect((await fx.undo()).success).toBe(true);
    expect((await lanes(0)).get(p.tracks.a2)?.treatments).toBeUndefined();
  });

  it('an asset by name implies its type; an asset type on a plain layer is refused with the asset layers', async () => {
    const hit = await run(arrangement_place_treatment, { instance: 'the hook', asset: 'impact', bar: 1 });
    expect(hit.success).toBe(true);
    expect((await lanes(1)).get(IMPACT)?.treatments?.[0]).toMatchObject({ type: 'asset_hit', bar: 1 });

    const wrong = await run(arrangement_place_treatment, { instance: 'the verse', track: 'kick', type: 'asset_riser', bar: 2 });
    expect(wrong).toMatchObject({ success: false, error: 'invalid' });
    expect(wrong.message).toMatch(/mix-assets stem/);
    expect(wrong.remediation?.fix).toMatch(/Impact \(hit\)/);
  });

  it('the contract rules up front: unknown type, bad params, bar out of range, bars on a non-span type, overlap', async () => {
    const unknown = await run(arrangement_place_treatment, { index: 0, track: 'kick', type: 'wobble', bar: 1 });
    expect(unknown).toMatchObject({ success: false, error: 'invalid' });
    expect(unknown.remediation?.category).toBe('clarification_needed');

    const badParam = await run(arrangement_place_treatment, { index: 0, track: 'kick', type: 'stutter', bar: 2, params: { repeats: 99 } });
    expect(badParam).toMatchObject({ success: false, error: 'invalid' });
    expect(badParam.message).toMatch(/Stutter/);

    const past = await run(arrangement_place_treatment, { index: 0, track: 'kick', type: 'reverse_bar', bar: 9 });
    expect(past.message).toMatch(/1\.\.4/);

    const bars = await run(arrangement_place_treatment, { index: 0, track: 'kick', type: 'reverse_bar', bar: 1, bars: 2 });
    expect(bars.message).toMatch(/bars applies to sweeps and bar loops/);

    expect((await run(arrangement_place_treatment, { index: 0, track: 'pad', type: 'lp_sweep', bar: 2, bars: 2 })).success).toBe(true);
    const clash = await run(arrangement_place_treatment, { index: 0, track: 'pad', type: 'gap', bar: 3 });
    expect(clash).toMatchObject({ success: false });
    expect(clash.message).toMatch(/overlaps Low-pass sweep bars 2–3/);
    // An ADD type doesn't carve: it may sit on top.
    expect((await run(arrangement_place_treatment, { index: 0, track: 'pad', type: 'crash_wash', bar: 3 })).success).toBe(true);
  });

  it('remove by the bar it covers, by id, and a clarification when several cover the bar', async () => {
    const sweep = changes(await run(arrangement_place_treatment, { index: 0, track: 'pad', type: 'hp_sweep', bar: 1, bars: 4 })).treatmentId as string;
    const wash = changes(await run(arrangement_place_treatment, { index: 0, track: 'pad', type: 'crash_wash', bar: 2 })).treatmentId as string;

    const which = await run(arrangement_remove_treatment, { index: 0, track: 'pad', bar: 2 });
    expect(which).toMatchObject({ success: false, error: 'invalid' });
    expect(which.remediation?.category).toBe('clarification_needed');
    expect(which.remediation?.fix).toContain(`${sweep} (High-pass sweep bars 1–4)`);
    expect(which.remediation?.fix).toContain(`${wash} (Crash wash bar 2)`);

    expect((await run(arrangement_remove_treatment, { index: 0, track: 'pad', bar: 2, type: 'crash_wash' })).success).toBe(true);
    expect((await run(arrangement_remove_treatment, { instance: 'Verse 1', track: 'pad', treatmentId: sweep })).success).toBe(true);
    expect((await lanes(0)).get(p.tracks.a2)?.treatments).toBeUndefined();

    const none = await run(arrangement_remove_treatment, { index: 0, track: 'pad', bar: 1 });
    expect(none.message).toMatch(/no treatments/);
  });

  it('writes only arrangement rows — never the composition (D-045)', async () => {
    const before = snapshotAll(p.db);
    expect((await run(arrangement_place_treatment, { index: 0, track: 'kick', type: 'stutter', bar: 3, params: { repeats: 4 } })).success).toBe(true);
    expect((await run(arrangement_remove_treatment, { index: 0, track: 'kick', bar: 3 })).success).toBe(true);
    const after = snapshotAll(p.db);
    const changed = [...after.keys()].filter((t) => before.get(t) !== after.get(t));
    expect(changed.every((t) => t.startsWith('arrangement'))).toBe(true);
    expect(changed).toContain('arrangement_ops');
  });
});
