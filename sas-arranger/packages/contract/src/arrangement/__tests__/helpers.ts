/**
 * Shared test helpers for the arrangement suites: fixture I/O (goldens are
 * rewritten with UPDATE_GOLDEN=1), deep-freeze for immutability checks, a
 * seeded RNG, and the "what you paint / what plays" bar maps.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect } from 'vitest';

import { qnPerBar } from '../../time';
import { applyOps, barsOn, resolveLayerPlay } from '../apply';
import { laneSpanQn, MISSING_SCENE_METER } from '../lower';
import { orderedInstances } from '../order';
import { beatsOf, beatsPerBar } from '../subBar';
import type {
  ApplyContext,
  ApplyResult,
  ArrangementDoc,
  LoweredArrangement,
  Op,
  SceneCatalog,
  TrackId,
} from '../types';

export const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../../fixtures');

export function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(resolve(FIXTURES, rel), 'utf8')) as T;
}

/** Compare `value` with a committed golden JSON file; UPDATE_GOLDEN=1 rewrites it. */
export function expectGolden(rel: string, value: unknown): void {
  const file = resolve(FIXTURES, rel);
  const json = `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN === '1') {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, json);
  }
  expect(json, rel).toBe(readFileSync(file, 'utf8'));
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** mulberry32: a tiny deterministic PRNG for the property tests. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** applyOps that must not drop anything. */
export function applyOk(doc: ArrangementDoc | null, ops: readonly Op[], ctx?: ApplyContext): ApplyResult {
  const result = applyOps(doc, ops, ctx);
  expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
  return result;
}

/** What the user painted: per track, one flag per absolute bar (missing scenes silent). */
export function paintedBars(doc: ArrangementDoc, catalog: SceneCatalog): Map<TrackId, boolean[]> {
  const scenes = new Set(catalog.scenes.map((s) => s.id));
  const out = new Map<TrackId, boolean[]>();
  for (const track of catalog.tracks) {
    const bars: boolean[] = [];
    for (const instance of orderedInstances(doc)) {
      const variant = doc.variants[instance.variantId];
      if (!scenes.has(variant.sceneId)) bars.push(...new Array<boolean>(variant.lengthBars).fill(false));
      else bars.push(...barsOn(resolveLayerPlay(variant, track).play, variant.lengthBars));
    }
    out.set(track.id, bars);
  }
  return out;
}

/** What plays: per track, one flag per absolute bar, read back from the lowered lanes. */
export function audibleBars(lowered: LoweredArrangement, catalog: SceneCatalog): Map<TrackId, boolean[]> {
  const out = new Map<TrackId, boolean[]>();
  const refToTrack = new Map(catalog.tracks.map((t) => [t.stemRef ?? t.id, t.id]));
  for (const track of catalog.tracks) out.set(track.id, new Array<boolean>(lowered.totalBars).fill(false));
  let cursor = 0;
  for (const block of lowered.blocks) {
    const qpb = qnPerBar(block.time_signature);
    // No two lanes of a stem overlap in time (S-373: in beats — two lanes can share a bar, one ending and one starting inside it).
    const spans = new Map<string, Array<[number, number]>>();
    for (const lane of block.lanes) {
      const [start, stop] = laneSpanQn(lane, qpb, block.length_bars);
      const list = spans.get(lane.stem_ref) ?? [];
      for (const [a, b] of list) expect(start < b - 1e-9 && a < stop - 1e-9, `${lane.stem_ref} beats [${start}, ${stop}) of block ${cursor} lowered twice`).toBe(false);
      list.push([start, stop]);
      spans.set(lane.stem_ref, list);
      const bars = out.get(refToTrack.get(lane.stem_ref)!)!;
      const end = lane.exit_bar ? lane.exit_bar - 1 : block.length_bars;
      for (let b = lane.enter_bar; b <= end; b++) bars[cursor + b - 1] = true;
    }
    cursor += block.length_bars;
  }
  return out;
}

/** What the user painted, by the beat (S-373): per track, one flag per beat of the song (the meter's beat), missing scenes silent. */
export function paintedBeats(doc: ArrangementDoc, catalog: SceneCatalog): Map<TrackId, boolean[]> {
  const scenes = new Map(catalog.scenes.map((s) => [s.id, s]));
  const out = new Map<TrackId, boolean[]>();
  for (const track of catalog.tracks) {
    const cells: boolean[] = [];
    for (const instance of orderedInstances(doc)) {
      const variant = doc.variants[instance.variantId];
      const scene = scenes.get(variant.sceneId);
      const perBar = beatsPerBar(scene?.meter ?? MISSING_SCENE_METER);
      if (!scene) cells.push(...new Array<boolean>(variant.lengthBars * perBar).fill(false));
      else {
        const play = resolveLayerPlay(variant, track).play;
        cells.push(...beatsOf(barsOn(play, variant.lengthBars), play === 'off' ? undefined : variant.layers[track.id]?.subBar?.play, perBar));
      }
    }
    out.set(track.id, cells);
  }
  return out;
}

/** What plays, by the beat (S-373): per track, one flag per beat of the song, read back from the lowered lanes' spans. */
export function audibleBeats(lowered: LoweredArrangement, catalog: SceneCatalog): Map<TrackId, boolean[]> {
  const refToTrack = new Map(catalog.tracks.map((t) => [t.stemRef ?? t.id, t.id]));
  const sizes = lowered.blocks.map((b) => b.length_bars * beatsPerBar(b.time_signature));
  const total = sizes.reduce((n, x) => n + x, 0);
  const out = new Map<TrackId, boolean[]>();
  for (const track of catalog.tracks) out.set(track.id, new Array<boolean>(total).fill(false));
  let cursor = 0;
  lowered.blocks.forEach((block, k) => {
    const qpb = qnPerBar(block.time_signature);
    const beat = qpb / beatsPerBar(block.time_signature);
    for (const lane of block.lanes) {
      const [start, stop] = laneSpanQn(lane, qpb, block.length_bars);
      const cells = out.get(refToTrack.get(lane.stem_ref)!)!;
      for (let c = 0; c < sizes[k]; c++) {
        const mid = (c + 0.5) * beat;
        if (mid > start && mid < stop) cells[cursor + c] = true;
      }
    }
    cursor += sizes[k];
  });
  return out;
}
