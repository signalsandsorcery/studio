/**
 * S-643 (Q2, Q6): the pure pieces of the core render cache's app half: the derived version numbers (incl. the declared
 * -1 after undoing the first set of a mastered scene), D23's number rule, the measurement history, the reply parse.
 */

import { describe, it, expect } from '@jest/globals';
import { DEFAULT_SCENE_RENDER_CONFIG } from '../../../shared/types/scene-render-config.types';
import type { Measurement } from '../../../shared/types/measurement.types';
import {
  CORE_MEASUREMENT_HISTORY,
  coreRenderConfigSnapshot,
  metaSafeRenderConfig,
  parseRenderList,
  storedEnvelopes,
  withEnvelope,
  type CoreRenderEntry,
} from '../core-render-records';

const LOUDER = { version: 1 as const, master_gain_db: 2, limiter: { enabled: true, ceiling_dbfs: -0.3, soft_knee: 0.9 } };

function entry(mastering: unknown): CoreRenderEntry {
  return {
    name: 'a.wav',
    sceneId: 's',
    outputPath: '/c/a.wav',
    basis: 'b',
    fresh: true,
    stale: false,
    sampleRate: 48_000,
    bitDepth: 24,
    bars: 4,
    bpm: 120,
    durationSeconds: 8,
    fileSizeBytes: 10,
    renderedAtMs: 1,
    mastering,
    token: 't',
  };
}

describe('S-643 Q2: the derived version numbers', () => {
  it('match today\'s semantics in every case, incl. the declared -1', () => {
    expect(coreRenderConfigSnapshot({ meta: {} }, null)).toMatchObject({ isDefault: true, configVersion: 0, appliedVersion: 0, pending: false, appliedConfig: null });
    expect(coreRenderConfigSnapshot({ meta: { 'app.renderConfig': LOUDER } }, null)).toMatchObject({ configVersion: 1, appliedVersion: 0, pending: true });
    expect(coreRenderConfigSnapshot({ meta: { 'app.renderConfig': LOUDER } }, entry(LOUDER))).toMatchObject({ configVersion: 1, appliedVersion: 1, pending: false });
    expect(coreRenderConfigSnapshot({ meta: { 'app.renderConfig': LOUDER } }, entry(DEFAULT_SCENE_RENDER_CONFIG))).toMatchObject({ configVersion: 1, appliedVersion: 0, pending: true });
    // Undo of the first set after a mastered render: the default staged, LOUDER applied.
    expect(coreRenderConfigSnapshot({ meta: {} }, entry(LOUDER))).toMatchObject({ isDefault: true, configVersion: 0, appliedVersion: -1, pending: true });
    // The default applied and staged by default: nothing waits.
    expect(coreRenderConfigSnapshot({ meta: {} }, entry(DEFAULT_SCENE_RENDER_CONFIG))).toMatchObject({ configVersion: 0, appliedVersion: 0, pending: false });
    // Key order and 1 vs 1.0 never make a change pending.
    const reordered = { limiter: { soft_knee: 0.9, ceiling_dbfs: -0.3, enabled: true }, master_gain_db: 2.0, version: 1 };
    expect(coreRenderConfigSnapshot({ meta: { 'app.renderConfig': LOUDER } }, entry(reordered)).pending).toBe(false);
  });

  it('a corrupt staged value throws, as a corrupt row does today', () => {
    expect(() => coreRenderConfigSnapshot({ meta: { 'app.renderConfig': { version: 2 } } }, null)).toThrow();
  });

  it('a number D23 refuses is stored as 0', () => {
    expect(metaSafeRenderConfig({ ...LOUDER, master_gain_db: 1e-7 }).master_gain_db).toBe(0);
    expect(metaSafeRenderConfig({ ...LOUDER, master_gain_db: -3.5 }).master_gain_db).toBe(-3.5);
  });
});

describe('S-643 Q6: the measurement history', () => {
  it('keeps the newest per content hash, at most 8', () => {
    const m = (hash: string, v: number): Measurement =>
      ({ id: 'lufs-1', subject: { contentHash: hash }, status: 'ok', values: { v } }) as unknown as Measurement;
    let stored: Measurement[] = [];
    for (let i = 0; i < 12; i++) stored = withEnvelope(stored, m(`h${i}`, i)).envelopes;
    expect(stored).toHaveLength(CORE_MEASUREMENT_HISTORY);
    expect(stored[0].subject.contentHash).toBe('h11');
    stored = withEnvelope(stored, m('h5', 99)).envelopes;
    expect(stored.filter((x) => x.subject.contentHash === 'h5')).toHaveLength(1);
    expect(stored[0].values).toEqual({ v: 99 });
    expect(storedEnvelopes({ schema: 'other', envelopes: stored })).toEqual([]);
  });
});

describe('S-643: render.list replies', () => {
  it('parses entries and refuses a wrong shape', () => {
    const r = parseRenderList({ ok: true, data: { entries: [{ ...entry(null) }], stats: { totalCount: 1, staleCount: 0, totalSizeBytes: 10, staleSizeBytes: 0 } } });
    expect(r.ok && r.data.entries[0].name).toBe('a.wav');
    expect(parseRenderList({ ok: true, data: { entries: [{ name: 1 }], stats: {} } })).toMatchObject({ ok: false, errorCode: 'REPLY_SHAPE' });
  });
});
