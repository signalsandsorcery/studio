/**
 * S-496 (L5 slice S6, doc 12 §2.3 C-8 rows; ADR 0006 D24, D25): a scene's chords, key and kind on a project of the
 * engine core, converted between the app's stored shape and the core's typed fields. Pure: no I/O.
 *
 * The app's shape (`chord_progressions.chords`, shared/utils/chord-grid.ts): `{key: {tonic, mode}, chords: [{root,
 * quality, position}], barsPerChord, locked, seed}`, one entry per SLOT (a slot is one meter denominator beat), each
 * entry spanning exactly `[position, position + 1)`. Legacy rows may be sparse; a gap is "no chord".
 *
 * The core's shape (`crates/model/src/app_data.rs`, D24):
 *   - `chords: {locked, seed, segments: [{start, end, root, quality}]}` in ticks; a slot is `192,000 / den` ticks,
 *     every start/end is a multiple of it and `0 <= start < end <= lengthBars x num x slot`; sorted, no overlap, gaps
 *     allowed; touching neighbours with the same root and quality merge (the core merges too, so the app sends them
 *     merged and `{changed: false}` compares like with like); at most 1,024 segments a scene;
 *   - `root` `^[A-G](#|b)?$`; `quality` 0-16 bytes of printable ASCII, not interpreted;
 *   - `seed` an integer |n| <= 2^53 - 1 or null (a seed of 0 stays 0: the app's `seed || null` is not copied);
 *   - `key: {tonic, mode} | null`: `tonic` `^[A-G](#|b)?$`, `mode` `[a-z]{1,16}`; the app's mode `'none'` is `null`,
 *     and a null or `''` mode is `major` (as the app reads it), so "no key" has one encoding;
 *   - `kind: {type: "scene"} | {type: "transition", from, to}` (D25), set with `scene.setKind`.
 *
 * The adapter's rules (D24): duplicate legacy positions are dropped and reported; non-integer or negative positions
 * are refused; a position past the scene's length is dropped and reported (the core refuses a segment past the end).
 * The grid <-> segment mapping is exact both ways for every valid grid, so {@link legacyFromCore} reconstitutes the
 * legacy slot JSON (the cloud bundle's `chords`) exactly.
 */

import { WHOLE_TICKS, type CoreChords, type CoreChordSegment, type CoreKey, type CoreMeter, type CoreSceneKind } from './core-document';

export const CHORD_ROOT = /^[A-G](#|b)?$/;
export const KEY_MODE = /^[a-z]{1,16}$/;
/** D24 caps. */
export const SEGMENTS_MAX_SCENE = 1024;
const QUALITY_MAX_BYTES = 16;
const SEED_MAX = Number.MAX_SAFE_INTEGER;

/** The app's stored entry and progression (the IPC and DB shape). */
export interface LegacyChordEntry {
  root: string;
  quality: string;
  position: number;
}

export interface LegacyProgression {
  key: { tonic: string; mode: string | null } | null;
  chords: LegacyChordEntry[];
  barsPerChord?: number;
  locked?: boolean;
  seed?: number | null;
}

export type ChordConversion =
  | { ok: true; chords: CoreChords; key: CoreKey | null; dropped: string[] }
  | { ok: false; error: string; pointer: string };

/** One slot in ticks for a meter (`app_data.rs` `slot_ticks`). */
export function slotTicks(meter: CoreMeter): number {
  return WHOLE_TICKS / meter.den;
}

/** The scene's slot count (`lengthBars x num`). */
export function sceneSlots(lengthBars: number, meter: CoreMeter): number {
  return lengthBars * meter.num;
}

export const EMPTY_CHORDS: CoreChords = Object.freeze({ locked: false, seed: null, segments: [] }) as CoreChords;

function printableAscii(s: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(s);
}

/**
 * The app's key -> the core's key (D24, re-read n3): `'none'` -> null; a null or `''` mode -> `major`; the tonic as
 * written (it must match the root grammar); the mode lower-cased (the app's 11 modes are lower case; a stray capital is
 * not a different mode).
 */
export function coreKeyFromLegacy(key: { tonic: string; mode: string | null } | null | undefined): { ok: true; key: CoreKey | null } | { ok: false; error: string } {
  if (!key) return { ok: true, key: null };
  const rawMode = (key.mode ?? '').trim().toLowerCase();
  if (rawMode === 'none') return { ok: true, key: null };
  const tonic = (key.tonic ?? '').trim();
  if (tonic === '' && rawMode === '') return { ok: true, key: null };
  if (!CHORD_ROOT.test(tonic)) return { ok: false, error: `the key's tonic '${tonic}' is not a note name (A-G, optionally # or b)` };
  const mode = rawMode === '' ? 'major' : rawMode;
  if (!KEY_MODE.test(mode)) return { ok: false, error: `the key's mode '${key.mode ?? ''}' is not 1-16 lower-case letters` };
  return { ok: true, key: { tonic, mode } };
}

/**
 * The app's progression -> the core's `{chords, key}` for a scene of `lengthBars` bars in `meter`. Refuses what the
 * core would refuse (a bad root or quality, a bad seed, too many segments) with a JSON pointer into the legacy value.
 */
export function coreChordsFromLegacy(prog: LegacyProgression, scene: { lengthBars: number; meter: CoreMeter }): ChordConversion {
  const k = coreKeyFromLegacy(prog.key);
  if (!k.ok) return { ok: false, error: k.error, pointer: '/key' };
  const seed = prog.seed ?? null;
  if (seed !== null && (!Number.isInteger(seed) || Math.abs(seed) > SEED_MAX)) {
    return { ok: false, error: `seed ${String(seed)} is not an integer within 2^53 - 1`, pointer: '/seed' };
  }
  const slots = sceneSlots(scene.lengthBars, scene.meter);
  const dropped: string[] = [];
  // N1: ADR 0006 n3 maps the app's mode 'none' to "no key", which drops its tonic: say so.
  if (prog.key && (prog.key.mode ?? '').trim().toLowerCase() === 'none' && (prog.key.tonic ?? '').trim() !== '') {
    dropped.push(`the key's tonic ${prog.key.tonic.trim()} (mode 'none' is stored as no key)`);
  }
  const slot = slotTicks(scene.meter);
  const seen = new Set<number>();
  const entries: LegacyChordEntry[] = [];
  for (const [i, c] of (prog.chords ?? []).entries()) {
    if (typeof c.position !== 'number' || !Number.isInteger(c.position) || c.position < 0) {
      return { ok: false, error: `chord ${i} has position ${String(c.position)}: a position is a whole, non-negative slot index`, pointer: `/chords/${i}/position` };
    }
    if (!CHORD_ROOT.test(c.root ?? '')) return { ok: false, error: `chord ${i} has root '${String(c.root)}': not a note name`, pointer: `/chords/${i}/root` };
    const quality = c.quality ?? '';
    if (!printableAscii(quality) || Buffer.byteLength(quality, 'utf8') > QUALITY_MAX_BYTES) {
      return { ok: false, error: `chord ${i} has quality '${quality}': at most 16 printable ASCII characters`, pointer: `/chords/${i}/quality` };
    }
    if (seen.has(c.position)) {
      dropped.push(`chord ${i} (${c.root}${quality} at slot ${c.position}): a second chord on the same slot`);
      continue;
    }
    if (c.position >= slots) {
      dropped.push(`chord ${i} (${c.root}${quality} at slot ${c.position}): past the scene's ${slots} slots`);
      continue;
    }
    seen.add(c.position);
    entries.push({ root: c.root, quality, position: c.position });
  }
  entries.sort((a, b) => a.position - b.position);
  const segments: CoreChordSegment[] = [];
  for (const e of entries) {
    const start = e.position * slot;
    const end = start + slot;
    const prev = segments[segments.length - 1];
    if (prev && prev.end === start && prev.root === e.root && prev.quality === e.quality) prev.end = end;
    else segments.push({ start, end, root: e.root, quality: e.quality });
  }
  if (segments.length > SEGMENTS_MAX_SCENE) {
    return { ok: false, error: `${segments.length} chord changes: a scene holds at most ${SEGMENTS_MAX_SCENE}`, pointer: '/chords' };
  }
  return { ok: true, chords: { locked: prog.locked === true, seed, segments }, key: k.key, dropped };
}

/**
 * The core's typed fields -> the app's legacy progression JSON (D24 "The cloud bundle": `{key, chords: [{root,
 * quality, position}], barsPerChord: 1, locked, seed}`), one entry per covered slot. Null when the scene holds no
 * chords and no key. A segment off the grid (a newer core's value) is skipped: the caller gets only whole slots.
 */
export function legacyFromCore(scene: { chords: CoreChords; key: CoreKey | null; meter: CoreMeter }): LegacyProgression | null {
  if (scene.chords.segments.length === 0 && scene.key === null) return null;
  const slot = slotTicks(scene.meter);
  const chords: LegacyChordEntry[] = [];
  for (const s of scene.chords.segments) {
    if (s.start % slot !== 0 || s.end % slot !== 0) continue;
    for (let p = s.start / slot; p < s.end / slot; p++) chords.push({ root: s.root, quality: s.quality, position: p });
  }
  return {
    key: scene.key ? { tonic: scene.key.tonic, mode: scene.key.mode } : null,
    chords,
    barsPerChord: 1,
    locked: scene.chords.locked,
    seed: scene.chords.seed,
  };
}

/** Same value (the core's `{changed: false}` rule, on merged segments). */
export function sameChords(a: CoreChords, b: CoreChords): boolean {
  if (a.locked !== b.locked || a.seed !== b.seed || a.segments.length !== b.segments.length) return false;
  return a.segments.every((s, i) => {
    const t = b.segments[i] as CoreChordSegment;
    return s.start === t.start && s.end === t.end && s.root === t.root && s.quality === t.quality;
  });
}

export function sameKey(a: CoreKey | null, b: CoreKey | null): boolean {
  if (a === null || b === null) return a === b;
  return a.tonic === b.tonic && a.mode === b.mode;
}

/** The intents that set a scene's chords and key, skipping what already holds that value (no empty undo step). */
export function chordIntents(
  sceneId: string,
  now: { chords: CoreChords; key: CoreKey | null },
  next: { chords: CoreChords; key: CoreKey | null }
): Array<{ command: string; params: Record<string, unknown> }> {
  const out: Array<{ command: string; params: Record<string, unknown> }> = [];
  if (!sameKey(now.key, next.key)) out.push({ command: 'scene.setKey', params: { sceneId, key: next.key } });
  if (!sameChords(now.chords, next.chords)) {
    out.push({ command: 'scene.setChords', params: { sceneId, chords: { locked: next.chords.locked, seed: next.chords.seed, segments: next.chords.segments } } });
  }
  return out;
}

/** `scene.setKind {sceneId, kind}` (D25). A transition's endpoints are hard references and never the scene itself. */
export function kindIntent(sceneId: string, kind: CoreSceneKind): { ok: true; intent: { command: string; params: Record<string, unknown> } } | { ok: false; error: string } {
  if (kind.type === 'transition') {
    if (kind.from === sceneId || kind.to === sceneId) return { ok: false, error: 'a transition never names itself as an endpoint' };
    return { ok: true, intent: { command: 'scene.setKind', params: { sceneId, kind: { type: 'transition', from: kind.from, to: kind.to } } } };
  }
  return { ok: true, intent: { command: 'scene.setKind', params: { sceneId, kind: { type: 'scene' } } } };
}
