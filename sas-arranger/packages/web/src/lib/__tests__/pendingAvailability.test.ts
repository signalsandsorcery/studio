/**
 * Saved unsynced edits (S-197, B2) and the scenes / tracks the web can't use
 * yet (S-197, from the gateway's `availability`).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';

import { NOT_UPLOADED, unavailableFrom } from '../availability';
import { clearPending, loadPending, savePending, type KeyValueStorage } from '../pendingStore';

const CATALOG = JSON.parse(readFileSync(resolve(__dirname, '../../../../contract/fixtures/literal/catalog.json'), 'utf8')) as SceneCatalog;

function memory(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

describe('pending edits survive a reload', () => {
  it('saved per arrangement; empty clears; junk or a refusing storage reads as nothing', () => {
    const store = memory();
    const ops = [{ op: 'set_track_mute', trackId: 't_a_kick', muted: true }] as never;
    savePending('a1', 'd3', ops, store);
    expect(loadPending('a1', store)).toMatchObject({ baseDraftId: 'd3', ops });
    expect(loadPending('a2', store)).toBeNull();
    clearPending('a1', store);
    expect(loadPending('a1', store)).toBeNull();
    store.setItem('sas-arranger:pending:a1', '{not json');
    expect(loadPending('a1', store)).toBeNull();
    const refusing: KeyValueStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); }, removeItem: () => undefined };
    expect(() => savePending('a1', 'd3', ops, refusing)).not.toThrow();
    expect(loadPending('a1', refusing)).toBeNull();
  });
});

describe('what the web can use yet', () => {
  it('a scene the bundle lacks, or whose tracks lack stems, is greyed with the reason; no availability greys nothing', () => {
    const all = CATALOG.tracks.map((t) => t.id);
    const u = unavailableFrom({ scene_ids: ['sc_a', 'sc_b'], track_ids_with_stems: all.filter((id) => id !== 't_b_lead') }, CATALOG)!;
    expect(u.scenes).toEqual({ sc_b: 'lead1 not uploaded yet', sc_c: NOT_UPLOADED });
    expect(u.tracks).toEqual({ t_b_lead: 'not uploaded yet' });
    expect(unavailableFrom(undefined, CATALOG)).toBeUndefined();
    expect(unavailableFrom({ scene_ids: CATALOG.scenes.map((s) => s.id), track_ids_with_stems: all }, CATALOG)).toEqual({ scenes: {}, tracks: {} });
  });
});
