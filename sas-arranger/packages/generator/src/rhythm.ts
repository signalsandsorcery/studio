/**
 * Rhythm roles (brain-0.20.0, S-010) — Steve 2026-09-26: "if a loop is the
 * rhythmic foundation of the arrangement it must be appropriately present. If
 * it's just a sound FX on the downbeat then it's probably less important."
 *
 * The desktop MEASURES each non-pitched stem at push (`stems[].rhythm`, rf-1
 * features on the stem's known grid — contract rhythm.ts); this module turns
 * the numbers into a JOB:
 *
 *   foundation    the beat — a kick on the downbeats of a repeating groove
 *   groove_top    hats / ride / shaker grooves riding over the beat
 *   perc_texture  sparse or irregular percussion colour
 *   fx_accent     one hit on the loop's downbeat, then space
 *
 * with a class-capped 0..1 strength. Decisions (D-009, Steve 2026-09-26):
 *
 *   - FOUNDATION FLOOR: every section except intros, breakdowns/breaks,
 *     bridges/interludes and outros keeps a beat (a foundation loop or a kick)
 *     for its whole length; a 1-2 bar dropout right before a drop is allowed.
 *     Several beat sources in one scene STACK as authored — either satisfies
 *     the floor, nothing rotates.
 *   - ACCENTS: every loop pass at drops / choruses / swells; elsewhere only
 *     the FIRST loop pass of a section (the hit lands on the arrival).
 *
 * Only stems KNOWN to be non-pitched are classified: family 'neutral' (the
 * desktop's structural tag) or a drum-family role. The rf-1 `tonal` field is
 * diagnostic — as a pitched-material guard it admitted melodic one-shots
 * (S-010 calibration), so the brain never uses it to admit a stem.
 *
 * Kit-piece roles ('kick', 'hat-closed' …) stay authoritative: they get a
 * stamp (strength, kick) but keep their role. GENERIC roles (none, 'drums',
 * 'perc', 'fx', 'loop' …) are arranged as the class's role — the cli fold
 * rewrites the brain-internal manifest's `role` so every bucket / seam /
 * roster path follows, and records the pushed role so `stem_refs[*].role`
 * stays exactly what the desktop sent (the arranged one rides the stamp).
 *
 * Absent features ⇒ nothing here runs: byte-identical pre-0.20 output.
 */
import {
  isRhythmFeatures,
  type RhythmClass,
  type RhythmFeatures,
  type RhythmStamp,
} from '@signalsandsorcery/arranger-contract';

import { isPeakLabel } from './alternatives';
import { isHarmonicStem } from './loops';
import type { BundleManifest, ManifestStem } from './manifest';
import { normalizeRole } from './theory';

/** Draft thresholds from the S-010 spike (135 Splice loops); frozen after Steve's ear pass. */
export const RHYTHM_THRESHOLDS = {
  /** fx_accent: normalised top-2-beat concentration at or above this … */
  accentConcentration: 0.55,
  /** … or a mostly-silent loop: activity below this AND density below the next. */
  accentActivity: 0.2,
  accentDensity: 0.75,
  /** foundation: real low end AND a kick on the downbeat of half the bars. */
  foundationLowShare: 0.1,
  foundationKickDownbeat: 0.5,
  /** groove_top: dense AND repeating (swing is fine — no straight-grid test). */
  topDensity: 1.5,
  topRegularity: 0.75,
} as const;

/** The canonical role each class is arranged as when the pushed role was generic. */
export const RHYTHM_ROLE: Readonly<Record<RhythmClass, string>> = {
  foundation: 'drums',
  groove_top: 'hats',
  perc_texture: 'perc',
  fx_accent: 'fx',
};

/** Handle base per class (beat1, top2 …) for generic-role stems. */
export const RHYTHM_HANDLE_BASE: Readonly<Record<RhythmClass, string>> = {
  foundation: 'beat',
  groove_top: 'top',
  perc_texture: 'perc',
  fx_accent: 'fx',
};

/** Canonical roles that are percussion (bucket 0). */
const DRUM_FAMILY: ReadonlySet<string> = new Set(['kicks', 'drums', 'snares', 'hats', 'perc', 'cymbals']);

/** RAW roles that say "percussion" without naming the job — the waveform decides. */
const GENERIC_ROLES: ReadonlySet<string> = new Set([
  'drums', 'drum', 'perc', 'percussion', 'fx', 'loop', 'loops',
]);

/** Section-label tokens where the beat may rest (D-009). */
export const REST_LABEL_TOKENS: ReadonlySet<string> = new Set([
  'intro', 'breakdown', 'break', 'bridge', 'interlude', 'outro',
]);

const round3 = (x: number): number => Math.round(x * 1000) / 1000;
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** rf features → class + class-capped strength + kick flag. Pure; deterministic. */
export function classifyRhythm(f: RhythmFeatures): RhythmStamp {
  const t = RHYTHM_THRESHOLDS;
  const kick = f.low_share >= t.foundationLowShare && f.kick_downbeat >= t.foundationKickDownbeat;
  let cls: RhythmClass;
  let strength: number;
  if (f.concentration >= t.accentConcentration || (f.activity < t.accentActivity && f.onset_density < t.accentDensity)) {
    cls = 'fx_accent';
    strength = Math.min(0.5, 0.3 + 0.4 * f.downbeat_share);
  } else if (kick) {
    cls = 'foundation';
    strength =
      0.35 * Math.min(1, f.low_share / 0.6) +
      0.25 * f.kick_downbeat +
      0.2 * Math.max(0, f.regularity) +
      0.2 * f.activity;
  } else if (f.onset_density >= t.topDensity && f.regularity >= t.topRegularity) {
    cls = 'groove_top';
    strength = 0.7 * (0.4 * Math.min(1, f.onset_density / 4) + 0.3 * f.regularity + 0.3 * f.activity);
  } else {
    cls = 'perc_texture';
    strength = 0.5 * (0.5 * Math.min(1, f.onset_density / 4) + 0.5 * f.activity);
  }
  return { class: cls, strength: round3(clamp01(strength)), kick, v: f.v };
}

/** A raw role that names "percussion" but not the job (or no role at all). */
export function isGenericRhythmRole(role: string | null | undefined): boolean {
  const raw = String(role ?? '').trim().toLowerCase();
  return raw === '' || GENERIC_ROLES.has(raw);
}

/** A stem the brain may classify: measured, known non-pitched, not a fill/asset. */
export function isRhythmCandidate(stem: ManifestStem): boolean {
  if (stem.asset_kind || stem.layer_kind === 'fill') return false;
  if (!isRhythmFeatures(stem.rhythm)) return false;
  if (isHarmonicStem(stem)) return false;
  if (stem.family === 'neutral') return true;
  const family = normalizeRole(stem.role);
  return family !== null && DRUM_FAMILY.has(family);
}

function hasCandidates(manifest: BundleManifest | null | undefined): boolean {
  return (manifest?.scenes ?? []).some((s) => (s.stems ?? []).some(isRhythmCandidate));
}

/**
 * The cli fold: stamp every candidate stem and arrange generic ones as their
 * class's role. Deep copy when anything changes; the input is untouched and
 * returned as-is when no stem carries usable features (byte identity).
 */
export function foldRhythm(manifest: BundleManifest): BundleManifest {
  if (!hasCandidates(manifest)) return manifest;
  const out = structuredClone(manifest);
  for (const scene of out.scenes ?? []) {
    for (const stem of scene.stems ?? []) {
      if (!isRhythmCandidate(stem)) continue;
      const stamp = classifyRhythm(stem.rhythm as RhythmFeatures);
      if (isGenericRhythmRole(stem.role)) {
        stamp.role = RHYTHM_ROLE[stamp.class];
        stem.pushed_role = stem.role ?? null;
        stem.role = stamp.role;
      }
      stem.rhythm_stamp = stamp;
    }
  }
  return out;
}

/** Kill switch (`rhythm:false`): drop the measured features so nothing is classified. */
export function stripRhythm(manifest: BundleManifest): BundleManifest {
  const any = (manifest?.scenes ?? []).some((s) => (s.stems ?? []).some((st) => 'rhythm' in st));
  if (!any) return manifest;
  const out = structuredClone(manifest);
  for (const scene of out.scenes ?? []) {
    for (const stem of scene.stems ?? []) delete (stem as { rhythm?: unknown }).rhythm;
  }
  return out;
}

/** The role the desktop pushed (a folded stem keeps it aside). */
export function pushedRole(stem: ManifestStem): string | null {
  return stem.pushed_role !== undefined ? stem.pushed_role : (stem.role ?? null);
}

/** Contract stem_ref → the role the brain arranged it as. */
export function arrangedRole(ref: { role?: string | null; rhythm?: RhythmStamp | null }): string | null {
  return ref.rhythm?.role ?? ref.role ?? null;
}

/** A generic-role stem the waveform called the beat. */
export function isFoundationStamp(stamp: RhythmStamp | null | undefined): boolean {
  return stamp?.class === 'foundation' && typeof stamp.role === 'string';
}

/** A generic-role stem the waveform called a downbeat accent. */
export function isAccentStamp(stamp: RhythmStamp | null | undefined): boolean {
  return stamp?.class === 'fx_accent' && typeof stamp.role === 'string';
}

/** stem ref ("s_<scene>_<i>") → stamp, for a FOLDED manifest. */
export function rhythmStampsByRef(manifest: BundleManifest): Map<string, RhythmStamp> {
  const stamps = new Map<string, RhythmStamp>();
  for (const scene of manifest.scenes ?? []) {
    (scene.stems ?? []).forEach((stem, i) => {
      if (stem.rhythm_stamp) stamps.set(`s_${scene.scene_id}_${i}`, stem.rhythm_stamp);
    });
  }
  return stamps;
}

/** stem ref → strength, or undefined when nothing is stamped (keeps seam-hit picks byte-identical). */
export function rhythmStrengths(
  stamps: ReadonlyMap<string, RhythmStamp | null | undefined>
): Map<string, number> | undefined {
  const out = new Map<string, number>();
  for (const [ref, stamp] of stamps) if (stamp) out.set(ref, stamp.strength);
  return out.size > 0 ? out : undefined;
}

/** A section label where the beat may rest (intro / breakdown / break / bridge / interlude / outro). */
export function isRestLabel(label: string | null | undefined): boolean {
  return String(label ?? '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((token) => REST_LABEL_TOKENS.has(token));
}

// ---------------------------------------------------------------------------
// Matrix prompt
// ---------------------------------------------------------------------------

/** Row tag for a generic-role stem the waveform classified ('' otherwise). */
export function rhythmRowTag(stamp: RhythmStamp | null | undefined): string {
  if (!stamp || typeof stamp.role !== 'string') return '';
  switch (stamp.class) {
    case 'foundation':
      return '  [BEAT — the rhythmic foundation; keep it in every main section]';
    case 'groove_top':
      return '  [TOP — hats/ride groove over the beat]';
    case 'perc_texture':
      return '  [PERC — percussion texture]';
    case 'fx_accent':
      return '  [ACCENT — a hit on the loop’s downbeat, then space; punctuation for arrivals]';
  }
}

/** Rule lines, emitted only for the classes the project actually has. */
export function rhythmPromptRules(stamps: Iterable<RhythmStamp>): string[] {
  const all = [...stamps];
  const lines: string[] = [];
  if (all.some(isFoundationStamp)) {
    lines.push(
      '- BEAT rows carry the groove: in every section except intros, breakdowns, ' +
        'bridges and outros, at least one BEAT (or kick) row plays the WHOLE section ' +
        '(a 1-2 bar dropout right before a drop is fine). Several BEAT rows in one ' +
        'scene may stack.'
    );
  }
  if (all.some(isAccentStamp)) {
    lines.push(
      '- ACCENT rows are punctuation — one hit on the loop’s downbeat, then ' +
        'space: in drops, choruses and swells they play every loop pass; everywhere ' +
        'else switch one on for the FIRST loop pass of a section only, so the hit ' +
        'lands on the arrival.'
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Matrix lowering: the enforced rules
// ---------------------------------------------------------------------------

export interface RhythmTile {
  label: string;
  sceneId: string;
  handle: string;
  bars: number;
  /** 1-based within the whole grid. */
  startBar: number;
}

export interface RhythmLayer {
  id: string;
  stemRef: string;
  sceneId: string;
  /** The brain-internal (arranged) role. */
  role: string | null;
  altGroupId: string | null;
  altGroupOrder: number;
  layerKind: 'fill' | null;
}

export interface RhythmRuleInput {
  tiles: RhythmTile[];
  layers: RhythmLayer[];
  /** Lnn → one '0'/'1' per bar of the whole arrangement; mutated in place. */
  grid: Map<string, string>;
  stamps: ReadonlyMap<string, RhythmStamp>;
  /** scene_id → the scene's loop length in bars (one loop pass). */
  sceneBars: ReadonlyMap<string, number>;
  /** 0-based tile indexes that must stay byte-identical (locks). */
  lockedTiles: ReadonlySet<number>;
}

function setCells(grid: Map<string, string>, id: string, from: number, to: number, value: '0' | '1'): void {
  if (to <= from) return;
  const cells = grid.get(id)!;
  grid.set(id, cells.slice(0, from) + value.repeat(to - from) + cells.slice(to));
}

/**
 * Foundation floor + accent pass rules over the validated grid. Runs after
 * alt-group exclusivity (so it never re-stacks alternatives) and before peak
 * fill. Returns repair notes; `grid` is mutated.
 */
export function enforceRhythmRules(input: RhythmRuleInput): string[] {
  const { tiles, layers, grid, stamps, sceneBars, lockedTiles } = input;
  const repairs: string[] = [];
  const strengthOf = (layer: RhythmLayer): number => stamps.get(layer.stemRef)?.strength ?? 0;
  const isFloorMember = (layer: RhythmLayer): boolean =>
    layer.layerKind !== 'fill' &&
    (isFoundationStamp(stamps.get(layer.stemRef)) || normalizeRole(layer.role) === 'kicks');

  tiles.forEach((tile, index) => {
    if (lockedTiles.has(index) || isRestLabel(tile.label)) return;
    const members = layers.filter((l) => l.sceneId === tile.sceneId && isFloorMember(l));
    if (members.length === 0) return;
    const start = tile.startBar - 1;
    const on = (layer: RhythmLayer, bar: number): boolean => grid.get(layer.id)![start + bar] === '1';
    const covered = Array.from({ length: tile.bars }, (_, b) => members.some((m) => on(m, b)));
    // A 1-2 bar dropout right before a DROP (D-009): a trailing uncovered run,
    // at most 2 bars (1 in a 4-7 bar section, none shorter), next tile a peak.
    let trailing = 0;
    while (trailing < tile.bars && !covered[tile.bars - 1 - trailing]) trailing += 1;
    const slack = tile.bars >= 8 ? 2 : tile.bars >= 4 ? 1 : 0;
    const next = tiles[index + 1];
    const keepTail = next && isPeakLabel(next.label) && trailing <= slack ? trailing : 0;
    const needed = tile.bars - keepTail;
    if (covered.slice(0, needed).every(Boolean)) return;
    // Alternatives own their tile: a member whose group plays a DIFFERENT
    // order here can't be switched on without stacking alternatives.
    const eligible = members.filter((m) => {
      if (!m.altGroupId) return true;
      return !layers.some(
        (o) =>
          o.altGroupId === m.altGroupId &&
          o.altGroupOrder !== m.altGroupOrder &&
          grid.get(o.id)!.slice(start, start + tile.bars).includes('1')
      );
    });
    if (eligible.length === 0) {
      repairs.push(`foundation floor: no free beat for "${tile.label}" (${tile.handle}) -- alternatives own it`);
      return;
    }
    const coverage = (m: RhythmLayer): number => {
      let n = 0;
      for (let b = 0; b < tile.bars; b++) if (on(m, b)) n += 1;
      return n;
    };
    // Least change: extend the beat that already plays most here, then the
    // strongest, then manifest order.
    const chosen = [...eligible].sort(
      (a, b) => coverage(b) - coverage(a) || strengthOf(b) - strengthOf(a) || a.id.localeCompare(b.id)
    )[0];
    const unit = chosen.altGroupId
      ? layers.filter((l) => l.altGroupId === chosen.altGroupId && l.altGroupOrder === chosen.altGroupOrder)
      : [chosen];
    for (const layer of unit) setCells(grid, layer.id, start, start + needed, '1');
    repairs.push(
      `foundation floor: ${chosen.id} switched on for "${tile.label}" (${tile.handle}) -- ` +
        'a beat carries every main section'
    );
  });

  tiles.forEach((tile, index) => {
    if (lockedTiles.has(index)) return;
    const start = tile.startBar - 1;
    const end = start + tile.bars;
    const peak = isPeakLabel(tile.label);
    const pass = Math.min(tile.bars, Math.max(1, sceneBars.get(tile.sceneId) ?? tile.bars));
    for (const layer of layers) {
      if (layer.sceneId !== tile.sceneId || !isAccentStamp(stamps.get(layer.stemRef))) continue;
      const cells = grid.get(layer.id)!.slice(start, end);
      if (!cells.includes('1')) continue; // free to come and go
      // A grouped accent is only ever switched OFF here (switching it on
      // could stack alternatives); peak fill still represents its group.
      if (peak) {
        if (!layer.altGroupId) setCells(grid, layer.id, start, end, '1');
      } else {
        if (!layer.altGroupId) setCells(grid, layer.id, start, start + pass, '1');
        setCells(grid, layer.id, start + pass, end, '0');
      }
      if (grid.get(layer.id)!.slice(start, end) === cells) continue;
      repairs.push(
        peak
          ? `accent: ${layer.id} plays every loop pass of "${tile.label}" (${tile.handle})`
          : `accent: ${layer.id} moved to the first loop pass of "${tile.label}" (${tile.handle})`
      );
    }
  });
  return repairs;
}
