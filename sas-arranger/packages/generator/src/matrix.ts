/**
 * The LLM matrix interface — an arrangement as a labeled grid.
 *
 * Steve's framing (2026-08-06): "it should be like inputting a matrix of
 * layers and labels and getting back a matrix of layers and labels — not
 * chopped audio arranged by the LLM." The LLM makes MUSICAL decisions in the
 * one representation it is actually good at — a tracker-style grid of
 * labeled rows (layers) × columns (bars) — and everything mechanical stays
 * deterministic TypeScript/C++:
 *
 *   buildMatrixPrompt(manifest)  → the grid problem as text (deterministic)
 *   [the gateway worker makes ONE Gemini call, validate-and-repair]
 *   lowerMatrix(manifest, …)     → validated grid → arrangement/0 contract
 *                                  (runs→lanes, scene edges→handoff blends,
 *                                  frame math untouched downstream)
 *
 * The validated matrix is snapshotted into the contract (plan.matrix), so
 * determinism, LOCK carry-forward, and re-renders are exactly as strong as
 * the procedural path — the LLM call happens once, its OUTPUT is the record.
 */
import type { BundleManifest } from './manifest';
import { buildHandoffBlendLanes, planSeamHits, type GeneratedLane } from './blocks';
import { BRAIN_VERSION, computeStemGains, computeStemPans, stemSidecars } from './generate';
import { assignLayerHandles, assignSectionHandles } from './labels';
import { buildAssetPalette, pickPaletteVariant, type AssetKind, type AssetPalette } from './assets';
import { makeRng } from './rng';
import { cellFor, hasOpinion, weightFor, type Priors } from './priors';
import { hasAlternatives, isPeakLabel } from './alternatives';
import {
  DEFAULT_LOOP_BARS,
  enforceLoops,
  isHarmonicStem,
  MAX_LOOP_WINDOW_BARS,
  runsFromCells,
  runsFromLanes,
} from './loops';
import {
  briefPlanNode,
  briefPromptLines,
  briefViolations,
  type NormalizedBrief,
} from './brief';

export { assignSectionHandles } from './labels';
import {
  enforceRhythmRules,
  pushedRole,
  rhythmPromptRules,
  rhythmRowTag,
  rhythmStampsByRef,
  rhythmStrengths,
} from './rhythm';
import { bucketForRole, keyRelationship, normalizeRole } from './theory';

export const MATRIX_TEMPLATE_ID = 'llm-matrix-v1';
const BLEND_BARS = 4;
const MIN_SECTION_BARS = 2;
const MAX_SECTION_BARS = 64;
const MAX_TOTAL_BARS = 240;
const MIN_TOTAL_BARS = 8;
const MID_TILE_FADE_BEATS = 4;

export interface MatrixLayerInfo {
  id: string; // "L01"
  stemRef: string; // "s_<scene>_<i>"
  sceneKey: string; // "S1"
  sceneId: string;
  role: string | null;
  /** Friendly unique handle (kick1, bass2 …) — the shared naming vocabulary. */
  handle: string;
  /** Original track display name (often an engine id — secondary detail). */
  name: string;
  /**
   * Alt-track group id, or null. Members of one group are interchangeable
   * ALTERNATIVES: never simultaneous, alternated across sections for variety.
   */
  altGroupId: string | null;
  /** Stable order within the alt group (0-based). */
  altGroupOrder: number;
  /** 'fill' = tail-only drum-fill lane (layer_kind tag); null otherwise. */
  layerKind: 'fill' | null;
}

export interface MatrixSection {
  label: string;
  scene: string; // "S1" or a raw scene_id
  /** The user's own scene name (display + NL addressing); stamped at lowering. */
  scene_name?: string;
  /** Deterministic instance address (A1, B2 …); stamped at lowering. */
  handle?: string;
  bars: number;
}

/** A verbal-edit fade override: applied to a layer's runs within ONE section. */
export interface MatrixFade {
  layer: string; // "L03"
  section: number; // 1-based tile index
  fade: 'in' | 'out';
  beats: number;
}

/**
 * Transition tricks & techniques (brain-0.6.0) — per-layer, per-bar audio
 * treatments, all lowerable with the EXISTING C++ toolchain. Fills are
 * manufactured from the layer's OWN audio on the beat grid.
 */
export type TreatmentType =
  | 'fill_roll8'
  | 'fill_roll16'
  | 'fill_accel'
  | 'stutter'
  | 'reverse_bar'
  | 'gap'
  | 'hp_sweep'
  | 'lp_sweep'
  | 'tape_stop'
  /** ADDITIVE overlays (never carve the lane): a layer's own downbeat hit,
   *  reverb-washed and delay-tapped — cymbals (crash_wash) or a harmonic
   *  stab on the tonic (impact_hit, dub style). */
  | 'crash_wash'
  | 'impact_hit'
  /** Mix-asset placements (brain-0.11.0, ADDITIVE): real one-shot palette
   *  stems — asset_hit lands ON a downbeat, asset_riser is end-anchored so
   *  it resolves ON the next downbeat, asset_shot goes anywhere. The layer
   *  value is a PALETTE handle (hit1, riser2 …), not an Lnn id. */
  | 'asset_hit'
  | 'asset_riser'
  | 'asset_shot'
  /** Bar loops (brain-0.19.0, CARVING): the layer replays a 1-2 bar SOURCE
   *  window from a downbeat across params.bars bars instead of playing
   *  through; harmonic layers hold together automatically (loops.ts). */
  | 'loop';

/** The asset treatment types (placement of one-shot palette stems). */
export const ASSET_TREATMENT_TYPES = new Set<TreatmentType>([
  'asset_hit',
  'asset_riser',
  'asset_shot',
]);

const ASSET_KIND_BY_TYPE: Record<'asset_hit' | 'asset_riser' | 'asset_shot', AssetKind> = {
  asset_hit: 'hit',
  asset_riser: 'riser',
  asset_shot: 'shot',
};

export interface TreatmentParams {
  /** Sweeps: bar-range length (ends at `bar`'s range start + bars). */
  bars?: number;
  /** gap: silent tail beats; tape_stop: wind-down beats. */
  beats?: number;
  /** stutter: repeat count. */
  repeats?: number;
  start_hz?: number;
  end_hz?: number;
  curve?: 'exp' | 'linear';
  /** Wash hits (crash_wash / impact_hit): delay-tap count + decay + spacing. */
  taps?: number;
  decay?: number;
  spacing_beats?: number;
  /** Wash hits: reverb character + source slice length in beats. */
  room_size?: number;
  wet?: number;
  hit_beats?: number;
  /** Asset placements: per-placement trim in dB relative to unity (±12). */
  gain_db?: number;
  /** Loops: the repeated source window length in bars (params.bars = range). */
  window_bars?: number;
  /** Loops: 1-based bar inside the scene loop where the window starts. */
  src_bar?: number;
  /** Harmonic-hold mirror (block-only): the stem_ref whose loop this lane follows. */
  follows?: string;
}

export interface MatrixTreatment {
  layer: string; // Lnn OR friendly handle
  section: number | string; // 1-based tile index OR label
  /** 1-based bar within the section; absent = per-type default. */
  bar?: number;
  type: TreatmentType;
  params?: TreatmentParams;
}

export interface ArrangementMatrix {
  sections: MatrixSection[];
  grid: Record<string, string>; // layer id → '0'/'1' per bar
  /** Optional per-section fade overrides (added by verbal edits). */
  fades?: MatrixFade[];
  /** Optional per-layer mix trims in dB, RELATIVE to the auto-mix (±12). */
  gains?: Record<string, number>;
  /** Optional per-bar audio treatments (LLM-authored or verbal edits). */
  treatments?: MatrixTreatment[];
}

/** One structured edit the LLM may emit for a verbal instruction. */
export type MatrixOp =
  | { op: 'set_layer'; layer: string; sections: Array<number | string>; state: 'on' | 'off' }
  | { op: 'set_fade'; layer: string; section: number | string; fade: 'in' | 'out'; beats?: number }
  | { op: 'set_gain'; layer: string; db: number }
  | {
      op: 'set_treatment';
      layer: string;
      section: number | string;
      bar?: number;
      type: TreatmentType;
      params?: TreatmentParams;
    }
  | { op: 'clear_treatment'; layer?: string; section: number | string; bar?: number }
  /** Whole-arrangement restyle/restructure — intercepted upstream (routes to a
   *  full redesign); a no-op with a note if it ever reaches applyMatrixOps. */
  | { op: 'set_style'; style: string };

export interface MatrixPrompt {
  prompt: string;
  layers: MatrixLayerInfo[];
  sceneKeys: Record<string, string>; // "S1" → scene_id
}

export interface MatrixPromptOpts {
  /** Whole-arrangement character directive, verbatim from the user. */
  style?: string;
  /** Theme brief (brain-0.18.0): per-scene tier/pins/order. Absent ⇒ prior bytes. */
  brief?: NormalizedBrief | null;
}

/** Exported for refresh.ts (identity remap needs the exact Lnn assignment). */
export function layerTable(manifest: BundleManifest): {
  layers: MatrixLayerInfo[];
  sceneKeys: Record<string, string>;
} {
  const layers: MatrixLayerInfo[] = [];
  const sceneKeys: Record<string, string> = {};
  const handles = assignLayerHandles(manifest);
  let n = 0;
  manifest.scenes.forEach((scene, sceneIndex) => {
    const sceneKey = `S${sceneIndex + 1}`;
    sceneKeys[sceneKey] = scene.scene_id;
    scene.stems.forEach((stem, i) => {
      // Mix-asset stems are the placement palette, not grid layers — no Lnn
      // row, no grid cells, no lanes. They surface through the ONE-SHOT
      // ASSETS prompt block and the asset_* treatments instead.
      if (stem.asset_kind === 'hit' || stem.asset_kind === 'riser' || stem.asset_kind === 'shot') {
        return;
      }
      n += 1;
      const stemRef = `s_${scene.scene_id}_${i}`;
      layers.push({
        id: `L${String(n).padStart(2, '0')}`,
        stemRef,
        sceneKey,
        sceneId: scene.scene_id,
        role: stem.role ?? null,
        handle: handles.get(stemRef) ?? `layer${n}`,
        name: stem.name ?? `layer ${n}`,
        altGroupId: stem.alt_group_id ?? null,
        altGroupOrder: stem.alt_group_order ?? 0,
        layerKind: stem.layer_kind === 'fill' ? 'fill' : null,
      });
    });
  });
  return { layers, sceneKeys };
}

export function buildMatrixPrompt(
  manifest: BundleManifest,
  opts?: MatrixPromptOpts
): MatrixPrompt {
  const { layers, sceneKeys } = layerTable(manifest);
  // Rhythm roles (brain-0.20.0): tags + rules only when the push measured
  // something, so unanalysed projects keep their exact prompt bytes.
  const rhythmStamps = rhythmStampsByRef(manifest);
  const lines: string[] = [];
  lines.push(
    'You are arranging a full piece of music from pre-recorded loop layers ' +
      '(one artist project, already mixed per layer).'
  );
  lines.push('');
  lines.push(`PROJECT: "${manifest.project.title}" — ${manifest.project.bpm} BPM.`);
  if (opts?.style) {
    lines.push('');
    lines.push(
      `STYLE DIRECTIVE (binding — the whole arrangement must embody this): ` +
        `"${opts.style.slice(0, 300)}"`
    );
  }
  const stackOrder = manifest.performance_stack
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((node) => {
      const idx = manifest.scenes.findIndex((s) => s.scene_id === node.scene_id);
      return idx >= 0 ? `S${idx + 1}` : null;
    })
    .filter(Boolean);
  // The performance-stack prior yields to an explicit brief: the brief's
  // order is the artist's statement, the stack is only where they happened
  // to leave the scenes.
  if (stackOrder.length > 1 && !opts?.brief) {
    lines.push(`The artist's own scene order (a strong prior): ${stackOrder.join(' → ')}.`);
  }
  lines.push('');
  lines.push('SCENES (loop palettes) and their layers:');
  manifest.scenes.forEach((scene, sceneIndex) => {
    const key = scene.key ? `key ${scene.key}` : 'key unknown';
    const genre = scene.genre ? `, genre ${scene.genre}` : '';
    lines.push(`S${sceneIndex + 1} "${scene.name}" — ${key}, ${scene.bars}-bar loop${genre}:`);
    for (const layer of layers.filter((l) => l.sceneKey === `S${sceneIndex + 1}`)) {
      // Alt-group members carry a suffix naming their siblings, so the model
      // can see the constraint on the row it is filling in. Members sharing
      // an order are ONE UNIT that sounds together (brain-0.14.0) — they get
      // a "plays WITH" note instead of the rivalry note. Omitted entirely
      // when nothing is grouped — those prompts stay byte-identical (and
      // unique-order groups keep their exact pre-unit bytes).
      const groupSiblings = layer.altGroupId
        ? layers.filter((l) => l.altGroupId === layer.altGroupId && l.id !== layer.id)
        : [];
      const rivals = groupSiblings.filter((l) => l.altGroupOrder !== layer.altGroupOrder);
      const companions = groupSiblings.filter((l) => l.altGroupOrder === layer.altGroupOrder);
      const altNote =
        rivals.length > 0
          ? `  [ALTERNATIVE to ${rivals.map((l) => l.id).join(', ')} — same part, never together]`
          : '';
      const withNote =
        companions.length > 0
          ? `  [plays WITH ${companions.map((l) => l.id).join(', ')} — same alternative]`
          : '';
      // Semantic tags (brain-0.15.0), emitted only when the project has the
      // feature so untagged prompts keep their exact prior bytes.
      const fillNote =
        layer.layerKind === 'fill'
          ? '  [FILL — audio only in the loop\u2019s final bars; punctuation, not groove]'
          : '';
      const voiceNote =
        normalizeRole(layer.role) === 'vocals' ? '  [VOICE — the sung topline]' : '';
      const rhythmNote = rhythmRowTag(rhythmStamps.get(layer.stemRef));
      lines.push(
        `  ${layer.id} ${layer.handle} "${layer.name}"${fillNote}${voiceNote}${rhythmNote}${altNote}${withNote}`
      );
    }
  });
  // Theme brief (brain-0.18.0) — emitted only when the gateway sent one, so
  // brief-less projects keep their exact prior prompt bytes.
  if (opts?.brief) {
    lines.push('');
    lines.push(...briefPromptLines(opts.brief));
  }
  const palette = buildAssetPalette(manifest);
  if (!palette.isEmpty) {
    lines.push('');
    lines.push(
      'ONE-SHOT ASSETS (the artist’s own impact/riser/FX samples — NOT ' +
        'layers; place them as treatments; at most one of each kind can ' +
        'sound at a time):'
    );
    for (const v of palette.variants) {
      const label =
        v.kind === 'hit'
          ? 'impact — lands ON a downbeat'
          : v.kind === 'riser'
            ? 'riser — ends exactly ON the next downbeat'
            : 'FX one-shot — anywhere, sparingly';
      lines.push(`  ${v.handle}${v.sampleName ? ` "${v.sampleName}"` : ''} (${label})`);
    }
  }
  lines.push('');
  lines.push(
    'TASK: Design ONE sophisticated arrangement, 96-160 bars, as (1) a section ' +
      'list and (2) a play grid. This is the entire arrangement language: which ' +
      'layers play which bars. Tension is built by ADDING layers, released by ' +
      'REMOVING them.'
  );
  lines.push('');
  lines.push('RULES:');
  lines.push(
    '- Sections tile the timeline in order; each uses exactly ONE scene. ' +
      `Section length is in bars: prefer that scene's loop length or a ` +
      'multiple/half of it, minimum 4.'
  );
  lines.push(
    "- The grid has one row per layer (keyed by its Lnn id) and ONE character " +
      "per bar of the WHOLE arrangement: '1' = plays that bar, '0' = silent. " +
      'Every row must be exactly as long as the sum of your section bars.'
  );
  lines.push(
    "- A layer may only play during its own scene's sections — elsewhere it must be '0'."
  );
  // Only when the artist actually grouped something: an alternatives-free
  // project must produce a byte-identical prompt.
  if (layers.some((l) => l.altGroupId)) {
    lines.push(
      '- ALTERNATIVES (rows tagged "ALTERNATIVE to …"): those layers are the ' +
        'SAME part done differently — equally good, interchangeable, and NEVER ' +
        'to sound together. In any given bar at most ONE member of a group may ' +
        "be '1'. Use them for variety: pick one member for a section, then " +
        'switch to a sibling at a later section so the part comes back changed. ' +
        'Alternating them is a feature, not a compromise.'
    );
    // Only when some group actually contains a multi-row unit — unique-order
    // projects keep their exact pre-unit prompt bytes.
    const hasUnits = layers.some((a) =>
      layers.some(
        (b) =>
          a !== b &&
          a.altGroupId !== null &&
          a.altGroupId === b.altGroupId &&
          a.altGroupOrder === b.altGroupOrder
      )
    );
    if (hasUnits) {
      lines.push(
        '- Rows tagged "plays WITH" are ONE alternative spread across several ' +
          'rows (e.g. a multi-part drum fill): give them IDENTICAL 0/1 ' +
          'patterns — they sound together and count as a single member in ' +
          'the one-member-per-bar rule.'
      );
    }
  }
  // Gated on presence so fill-free / voice-free projects keep their exact
  // prior prompt bytes.
  if (layers.some((l) => l.layerKind === 'fill')) {
    lines.push(
      '- FILL rows: their audio lives ONLY in the final bar or two of each ' +
        'loop pass — silence elsewhere. Use them as PUNCTUATION, not texture: ' +
        "turn a fill on for the loop passes approaching a section change or " +
        "phrase boundary (commonly just the section's final pass), keep it on " +
        'every pass through drops and peaks for energy, and leave it silent ' +
        'in sparse openings. The ALTERNATIVES rule still applies — at most ' +
        'one fill of a group per section.'
    );
  }
  if (layers.some((l) => normalizeRole(l.role) === 'vocals')) {
    lines.push(
      '- VOICE rows are the sung topline — the focal element whenever they ' +
        'play. Feature them: bring the voice in on phrase starts (loop-pass ' +
        'boundaries), give it space by thinning competing melodic layers ' +
        'while it sings, rest it for instrumental sections, and never run it ' +
        'wall-to-wall from bar 1 to the end.'
    );
  }
  lines.push(...rhythmPromptRules(rhythmStamps.values()));
  lines.push(
    '- Arrange like a producer: open sparse, build by stacking layers phrase by ' +
      'phrase (change the set every 4 or 8 bars, not every bar), hit full density ' +
      'at peaks, strip near-empty for a breakdown, resolve at the end. ' +
      'A 1-2 bar full dropout right before a peak is a great move (use sparingly).'
  );
  lines.push(
    '- Keep at least one drums-family layer AND a bass layer playing through ' +
      'high-energy sections; drop groove only in intros/breakdowns/outros.'
  );
  if (hasAlternatives(manifest)) {
    // Emitted only when the project has alternatives (explicit or implicit)
    // so alternative-free prompts keep their exact prior bytes.
    lines.push(
      '- Peaks (drop / chorus / swell) play EVERY part: one member of each ' +
        'ALTERNATIVE group plus every ungrouped layer of that scene, from bar 1 -- ' +
        'the renderer enforces this, so plan the peak that way rather than holding parts back.'
    );
  }
  lines.push(
    '- A short transition is inserted automatically wherever the scene changes — ' +
      'do NOT author transitions; just butt sections against each other.'
  );
  lines.push(
    '- Section labels: short lowercase words (intro, build, drop, groove, lift, ' +
      'breakdown, bridge, outro, ...). Labels are display + feedback anchors.'
  );
  lines.push(
    '- TREATMENTS (you are also the DRUMMER — this is where arrangements come ' +
      'alive; use 8-20 across the piece): per-layer per-bar audio tricks, ' +
      '{"layer":"L01","section":2,"bar":8,"type":"fill_roll16"}. Types: ' +
      'fill_roll8 / fill_roll16 (drum rolls from the layer\'s own audio), ' +
      'fill_accel (8ths→16ths build), stutter (repeat the downbeat slice; ' +
      'params.repeats 2-16), reverse_bar (reversed bar — cymbal/pad riser), ' +
      'gap (drop the bar\'s tail; params.beats), hp_sweep / lp_sweep (filter ' +
      'sweep across params.bars bars ending there; params.start_hz/end_hz), ' +
      'tape_stop (wind-down; params.beats), crash_wash (a cymbal layer\'s own ' +
      'downbeat hit, reverb-washed with delay taps — land it ON arrival ' +
      'downbeats), impact_hit (a harmonic layer\'s bar-1 hit — the tonic — ' +
      'cropped and washed in big reverb + delay, dub-techno / dub-reggae ' +
      'style; params.taps/decay/wet/room_size). crash_wash and impact_hit are ' +
      'ADDITIVE overlays: the layer does NOT need to be playing there.'
  );
  lines.push(
    '  LOOPS (hold a moment instead of playing through — often the most ' +
      'powerful move you have): {"layer":"L04","section":3,"bar":13,"type":"loop",' +
      '"params":{"bars":4,"window_bars":1,"src_bar":1}} replaces that layer\'s ' +
      'bars 13-16 with repeats of ONE bar of its scene loop (src_bar = which bar, ' +
      'always from a downbeat; window_bars 1 or 2 = how much repeats). Harmony ' +
      'holds together automatically: when any harmonic layer loops, every harmonic ' +
      'layer playing those bars repeats the same source bar — loop the bass or ' +
      'the keys once and the whole chord holds. Drum layers loop independently. ' +
      'Use loops for builds (hold 2-4 bars, then release into the drop), hypnotic ' +
      'intros, breakdowns and the bars before an arrival; 2-6 per piece. The ' +
      'layer must be playing across those bars.'
  );
  if (!palette.isEmpty) {
    lines.push(
      '  ASSET TREATMENTS (real samples — prefer these over synthetic washes): ' +
        '{"layer":"hit1","section":3,"bar":1,"type":"asset_hit"} — the layer ' +
        'value is the ASSET handle from the ONE-SHOT ASSETS list. Types: ' +
        'asset_hit (impact ON a downbeat; params.hit_beats), asset_riser ' +
        '(end-anchored: it ENDS at the end of its bar — put it on a ' +
        'section’s LAST bar so it resolves into the next downbeat; ' +
        'params.beats = length), asset_shot (misc FX one-shot, any bar; use ' +
        'sparingly for ear candy). All additive; params.gain_db trims ±12. ' +
        'NEVER two of the same kind overlapping — one hit, one riser, one ' +
        'shot at a time, and vary WHICH variant you use across the piece.'
    );
  }
  lines.push(
    '  TRANSITION CRAFT (the simple clichés work — use them liberally): ' +
      'prepare EVERY section change with a build — fill_roll8 on the ' +
      'second-to-last bar escalating to fill_roll16 on the last (simple snare ' +
      'rolls and 8th-note builds are powerful; do not be shy); land every ' +
      'arrival with impact — crash_wash and/or impact_hit on bar 1' +
      (palette.isEmpty
        ? ''
        : ' (or better: a real asset_hit, with an asset_riser riding in on the outgoing last bar)') +
      '; a gap or ' +
      'tape_stop right before a drop hits hard; sweeps build INTO peaks. ' +
      'Between same-scene sections a fill alone carries the change.'
  );
  lines.push('');
  lines.push('OUTPUT: STRICT JSON only — no prose, no markdown fences — shaped exactly:');
  lines.push(
    '{"sections":[{"label":"intro","scene":"S1","bars":8},...],' +
      '"grid":{"L01":"0000111100001111...","L02":"...",...},' +
      '"treatments":[{"layer":"L01","section":3,"bar":16,"type":"fill_roll16"},...]}'
  );
  return { prompt: lines.join('\n'), layers, sceneKeys };
}

interface Tile {
  label: string;
  sceneId: string;
  sceneName: string;
  /** Deterministic instance address: letter=scene (manifest order), number=instance (A1, B2 …). */
  handle: string;
  bars: number;
  startBar: number; // 1-based within the whole grid
}


export interface LoweredMatrix {
  contract: Record<string, unknown>;
  repairs: string[];
  /** Theme-brief violations (brain-0.18.0); empty without a brief. */
  briefViolations: string[];
}

/** Quarter notes per bar — parity with packages/contract/src/time.ts. */
function qnPerBarLocal(timeSignature: string): number {
  const parts = timeSignature.split('/');
  if (parts.length !== 2) return 4;
  const num = Number(parts[0]);
  const den = Number(parts[1]);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) return 4;
  return (num * 4) / den;
}

/**
 * Treatment types that announce a section change on the outgoing bars —
 * the ones the automatic seam fill must yield to. Additive washes
 * (crash_wash / impact_hit) and asset placements are NOT announcements.
 */
const SEAM_ANNOUNCEMENT_TYPES = new Set<string>([
  'fill_roll8', 'fill_roll16', 'fill_accel', 'stutter', 'reverse_bar',
  'gap', 'hp_sweep', 'lp_sweep', 'tape_stop',
]);

function isSeamAnnouncement(type: string): boolean {
  return SEAM_ANNOUNCEMENT_TYPES.has(type);
}

const TREATMENT_TYPES = new Set<TreatmentType>([
  'fill_roll8', 'fill_roll16', 'fill_accel', 'stutter', 'reverse_bar',
  'gap', 'hp_sweep', 'lp_sweep', 'tape_stop', 'crash_wash', 'impact_hit',
  'asset_hit', 'asset_riser', 'asset_shot', 'loop',
]);
const MAX_TREATMENTS = 24;
/** Asset placements budget SEPARATELY — they never eat the layer-trick cap. */
const MAX_ASSET_TREATMENTS = 12;
const SWEEP_HZ_DEFAULTS: Record<'hp_sweep' | 'lp_sweep', { start: number; end: number }> = {
  hp_sweep: { start: 20, end: 1200 },
  lp_sweep: { start: 16000, end: 500 },
};

export interface NormalizedTreatment {
  layer: string; // canonical Lnn
  stemRef: string;
  section: number; // 1-based tile index
  bar: number; // resolved, 1-based within the tile
  type: TreatmentType;
  params: TreatmentParams; // fully defaulted + clamped
}

const clampInt = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
};
const clampNum = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
};

/**
 * Optimistic validation for treatments: every violation drops or clamps THAT
 * item with a note — one bad treatment never sinks a response. Output is
 * sorted (section, bar, layer, type) for snapshot determinism.
 */
function normalizeTreatments(
  raw: MatrixTreatment[] | undefined,
  tiles: Tile[],
  layers: MatrixLayerInfo[],
  grid: Map<string, string>,
  qpbByTile: number[],
  repairs: string[],
  palette?: AssetPalette,
  loopCtx?: LoopLoweringContext
): NormalizedTreatment[] {
  if (!raw || !Array.isArray(raw) || raw.length === 0) return [];
  const layerByKey = new Map<string, MatrixLayerInfo>();
  for (const l of layers) {
    layerByKey.set(l.id.toLowerCase(), l);
    layerByKey.set(l.handle.toLowerCase(), l);
  }
  const byPosition = new Map<string, NormalizedTreatment>(); // later wins
  let accepted = 0;
  let acceptedAssets = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type as TreatmentType;
    if (!TREATMENT_TYPES.has(type)) {
      repairs.push(`treatment: unknown type "${String(item?.type)}" — dropped`);
      continue;
    }

    // --- Asset placements: layer = PALETTE handle, no scene/audibility
    // checks (assets are additive and belong to the whole arrangement). ---
    if (ASSET_TREATMENT_TYPES.has(type)) {
      const variant = palette?.byHandle.get(String(item.layer ?? '').trim().toLowerCase());
      if (!variant) {
        repairs.push(
          `treatment ${type}: unknown asset "${String(item.layer)}" — dropped`
        );
        continue;
      }
      if (ASSET_KIND_BY_TYPE[type as 'asset_hit' | 'asset_riser' | 'asset_shot'] !== variant.kind) {
        repairs.push(
          `treatment ${type}: ${variant.handle} is a ${variant.kind}, not a ` +
            `${ASSET_KIND_BY_TYPE[type as 'asset_hit' | 'asset_riser' | 'asset_shot']} — dropped`
        );
        continue;
      }
      let aSectionIdx = -1;
      if (typeof item.section === 'number' && Number.isFinite(item.section)) {
        const idx = Math.floor(item.section) - 1;
        if (idx >= 0 && idx < tiles.length) aSectionIdx = idx;
      } else {
        const label = String(item.section ?? '').trim().toLowerCase();
        aSectionIdx = tiles.findIndex((t) => t.handle.toLowerCase() === label);
        if (aSectionIdx < 0) aSectionIdx = tiles.findIndex((t) => t.label === label);
      }
      if (aSectionIdx < 0) {
        repairs.push(
          `treatment ${type} on ${variant.handle}: unknown section "${String(item.section)}" — dropped`
        );
        continue;
      }
      const aTile = tiles[aSectionIdx];
      const params: TreatmentParams = {};
      if (type === 'asset_riser') {
        params.beats = clampNum(item.params?.beats, 2, 32, 8);
      } else if (type === 'asset_hit') {
        params.hit_beats = clampNum(item.params?.hit_beats, 1, 16, 8);
      } else {
        params.hit_beats = clampNum(item.params?.hit_beats, 1, 8, 4);
      }
      if (item.params?.gain_db !== undefined) {
        params.gain_db = clampNum(item.params.gain_db, -12, 12, 0);
      }
      // Bar default: risers end at the section's LAST bar; hits/shots at bar 1.
      const aDefault = type === 'asset_riser' ? aTile.bars : 1;
      let aBar = item.bar === undefined ? aDefault : Math.floor(Number(item.bar));
      if (!Number.isFinite(aBar)) aBar = aDefault;
      if (aBar < 1 || aBar > aTile.bars) {
        repairs.push(
          `treatment ${type} on ${variant.handle}: bar ${aBar} clamped into section ${aSectionIdx + 1}`
        );
        aBar = Math.max(1, Math.min(aTile.bars, aBar));
      }
      const aKey = `${variant.handle}|${aSectionIdx}|${aBar}`;
      if (byPosition.has(aKey)) {
        repairs.push(
          `treatment on ${variant.handle} s${aSectionIdx + 1} b${aBar}: replaced by a later entry`
        );
      } else {
        acceptedAssets += 1;
        if (acceptedAssets > MAX_ASSET_TREATMENTS) {
          repairs.push(
            `asset treatment cap ${MAX_ASSET_TREATMENTS} reached — extra entries dropped`
          );
          continue;
        }
      }
      byPosition.set(aKey, {
        layer: variant.handle,
        stemRef: variant.refId,
        section: aSectionIdx + 1,
        bar: aBar,
        type,
        params,
      });
      continue;
    }

    const layer = layerByKey.get(String(item.layer ?? '').toLowerCase());
    if (!layer) {
      repairs.push(`treatment ${type}: unknown layer "${String(item.layer)}" — dropped`);
      continue;
    }
    let sectionIdx = -1;
    if (typeof item.section === 'number' && Number.isFinite(item.section)) {
      const idx = Math.floor(item.section) - 1;
      if (idx >= 0 && idx < tiles.length) sectionIdx = idx;
    } else {
      const label = String(item.section ?? '').trim().toLowerCase();
      sectionIdx = tiles.findIndex((t) => t.handle.toLowerCase() === label);
      if (sectionIdx < 0) sectionIdx = tiles.findIndex((t) => t.label === label);
    }
    if (sectionIdx < 0) {
      repairs.push(`treatment ${type} on ${layer.handle}: unknown section "${String(item.section)}" — dropped`);
      continue;
    }
    const tile = tiles[sectionIdx];
    if (tile.sceneId !== layer.sceneId) {
      repairs.push(
        `treatment ${type}: ${layer.handle} belongs to another scene than section ${sectionIdx + 1} — dropped`
      );
      continue;
    }
    const qpb = qpbByTile[sectionIdx];
    const params: TreatmentParams = {};
    if (type === 'hp_sweep' || type === 'lp_sweep') {
      params.bars = clampInt(item.params?.bars, 1, Math.min(8, tile.bars), Math.min(4, tile.bars));
      const defaults = SWEEP_HZ_DEFAULTS[type];
      params.start_hz = clampNum(item.params?.start_hz, 20, 20000, defaults.start);
      params.end_hz = clampNum(item.params?.end_hz, 20, 20000, defaults.end);
      params.curve = item.params?.curve === 'linear' ? 'linear' : 'exp';
    } else if (type === 'gap') {
      params.beats = clampNum(item.params?.beats, 0.5, qpb, qpb / 2);
    } else if (type === 'tape_stop') {
      params.beats = clampNum(item.params?.beats, 0.5, qpb, Math.min(2, qpb));
    } else if (type === 'stutter') {
      params.repeats = clampInt(item.params?.repeats, 2, 16, 8);
    } else if (type === 'loop') {
      if (layer.layerKind === 'fill') {
        repairs.push(
          `treatment loop: ${layer.handle} is a fill layer — fills only sound in their ` +
            'final bars and cannot loop — dropped'
        );
        continue;
      }
      const stemBars = loopCtx?.stemBarsByTile[sectionIdx] ?? tile.bars;
      const windowBars = clampInt(
        item.params?.window_bars,
        1,
        Math.max(1, Math.min(MAX_LOOP_WINDOW_BARS, stemBars, tile.bars)),
        1
      );
      params.bars = clampInt(
        item.params?.bars,
        1,
        tile.bars,
        Math.min(tile.bars, Math.max(DEFAULT_LOOP_BARS, windowBars))
      );
      params.window_bars = windowBars;
    }
    // Bar default: end-of-section for punctuation types; sweeps and loops END
    // at the section's last bar (range reaches back params.bars).
    const defaultBar =
      type === 'hp_sweep' || type === 'lp_sweep' || type === 'loop'
        ? Math.max(1, tile.bars - (params.bars ?? 1) + 1)
        : tile.bars;
    let bar = item.bar === undefined ? defaultBar : Math.floor(Number(item.bar));
    if (!Number.isFinite(bar)) bar = defaultBar;
    if (bar < 1 || bar > tile.bars) {
      repairs.push(`treatment ${type} on ${layer.handle}: bar ${bar} clamped into section ${sectionIdx + 1}`);
      bar = Math.max(1, Math.min(tile.bars, bar));
    }
    if (type === 'hp_sweep' || type === 'lp_sweep') {
      // Keep the whole range inside the tile.
      bar = Math.min(bar, tile.bars - (params.bars ?? 1) + 1);
      if (bar < 1) bar = 1;
      if ((params.bars ?? 1) > tile.bars) params.bars = tile.bars;
    }
    if (type === 'loop') {
      // A loop's START is the authored intent: keep it, shorten the range.
      params.bars = Math.min(params.bars ?? 1, tile.bars - bar + 1);
    }
    // The layer must actually play there (sweeps: at least one on-bar in range).
    const cells = grid.get(layer.id) ?? '';
    const rangeBars = type === 'hp_sweep' || type === 'lp_sweep' ? (params.bars ?? 1) : 1;
    const additive = type === 'crash_wash' || type === 'impact_hit';
    let audible = additive;
    for (let b = bar; !audible && b < bar + rangeBars; b++) {
      if (cells[tile.startBar - 1 + (b - 1)] === '1') {
        audible = true;
      }
    }
    if (!audible) {
      repairs.push(
        `treatment ${type}: ${layer.handle} is silent at section ${sectionIdx + 1} bar ${bar} — dropped`
      );
      continue;
    }
    if (type === 'loop') {
      // A loop replaces audio — it never extends past the run it starts in.
      const wanted = params.bars ?? 1;
      let run = 0;
      while (run < wanted && cells[tile.startBar - 1 + (bar - 1) + run] === '1') run += 1;
      if (run < wanted) {
        repairs.push(
          `treatment loop on ${layer.handle}: bars ${bar}–${bar + wanted - 1} clamped to ` +
            `${bar}–${bar + run - 1} where it plays`
        );
        params.bars = run;
      }
      const stemBars = loopCtx?.stemBarsByTile[sectionIdx] ?? tile.bars;
      params.window_bars = Math.min(params.window_bars ?? 1, params.bars ?? 1);
      const maxSrc = Math.max(1, stemBars - params.window_bars + 1);
      const inPhase = Math.min(((bar - 1) % stemBars) + 1, maxSrc);
      params.src_bar = clampInt(item.params?.src_bar, 1, maxSrc, inPhase);
    }
    const key = `${layer.id}|${sectionIdx}|${bar}`;
    if (byPosition.has(key)) {
      repairs.push(`treatment on ${layer.handle} s${sectionIdx + 1} b${bar}: replaced by a later entry`);
    } else {
      accepted += 1;
      if (accepted > MAX_TREATMENTS) {
        // Skip, don't break: asset placements later in the list have their
        // own budget (MAX_ASSET_TREATMENTS) and must still be considered.
        if (accepted === MAX_TREATMENTS + 1) {
          repairs.push(`treatment cap ${MAX_TREATMENTS} reached — extra entries dropped`);
        }
        continue;
      }
    }
    byPosition.set(key, {
      layer: layer.id,
      stemRef: layer.stemRef,
      section: sectionIdx + 1,
      bar,
      type,
      params,
    });
  }
  const sorted = [...byPosition.values()].sort(
    (a, b) =>
      a.section - b.section || a.bar - b.bar || a.layer.localeCompare(b.layer) ||
      a.type.localeCompare(b.type)
  );
  const checked = loopCtx ? dropLoopConflicts(sorted, tiles, layers, grid, loopCtx, repairs) : sorted;
  return enforceAssetExclusivity(checked, tiles, qpbByTile, repairs);
}

/** What the loop rules need at the matrix level (brain-0.19.0). */
interface LoopLoweringContext {
  /** Each tile's scene loop length in bars. */
  stemBarsByTile: number[];
  harmonicRefs: ReadonlySet<string>;
  fillRefs: ReadonlySet<string>;
}

/**
 * Run the block-level loop rules (loops.ts) over each tile's authored
 * treatments so whatever they drop — a harmonic loop clashing with an earlier
 * hold, a second loop on one layer, a fill inside a loop — also leaves the
 * matrix snapshot, with a repair note. Mirrors are NOT recorded here: they are
 * regenerated from the authored loops every time the matrix is lowered.
 */
function dropLoopConflicts(
  items: NormalizedTreatment[],
  tiles: Tile[],
  layers: MatrixLayerInfo[],
  grid: Map<string, string>,
  loopCtx: LoopLoweringContext,
  repairs: string[]
): NormalizedTreatment[] {
  if (!items.some((t) => t.type === 'loop')) return items;
  const handleByRef = new Map(layers.map((l) => [l.stemRef, l.handle]));
  const dropped = new Set<NormalizedTreatment>();
  tiles.forEach((tile, tileIndex) => {
    const inTile = items.filter(
      (t) => t.section === tileIndex + 1 && !ASSET_TREATMENT_TYPES.has(t.type)
    );
    if (!inTile.some((t) => t.type === 'loop')) return;
    const runs = new Map<string, Array<[number, number]>>();
    for (const layer of layers) {
      if (layer.sceneId !== tile.sceneId) continue;
      const cells = (grid.get(layer.id) ?? '').slice(tile.startBar - 1, tile.startBar - 1 + tile.bars);
      const layerRuns = runsFromCells(cells);
      if (layerRuns.length > 0) runs.set(layer.stemRef, layerRuns);
    }
    const result = enforceLoops(
      inTile.map((t) => ({ stem_ref: t.stemRef, bar: t.bar, type: t.type, params: t.params, source: t })),
      {
        lengthBars: tile.bars,
        stemBars: loopCtx.stemBarsByTile[tileIndex] ?? tile.bars,
        runs,
        harmonicRefs: loopCtx.harmonicRefs,
        fillRefs: loopCtx.fillRefs,
        nameOf: (ref) => handleByRef.get(ref) ?? ref,
      }
    );
    for (const item of result.dropped) dropped.add(item.source);
    repairs.push(...result.repairs.map((r) => `section ${tileIndex + 1}: ${r}`));
  });
  return dropped.size === 0 ? items : items.filter((t) => !dropped.has(t));
}

/** Lnn ids of harmonic layers (loops.ts isHarmonicStem over the manifest stems). */
function harmonicLayerIds(manifest: BundleManifest, layers: MatrixLayerInfo[]): Set<string> {
  const sceneById = new Map(manifest.scenes.map((s) => [s.scene_id, s]));
  const ids = new Set<string>();
  for (const layer of layers) {
    const stemIndex = Number(layer.stemRef.slice(layer.stemRef.lastIndexOf('_') + 1));
    const stem = sceneById.get(layer.sceneId)?.stems[stemIndex];
    if (stem && isHarmonicStem(stem)) ids.add(layer.id);
  }
  return ids;
}

/** " (4 bars, window 1, src bar 1)" for a loop in prompt state lines; '' otherwise. */
function loopDetail(t: MatrixTreatment): string {
  if (t.type !== 'loop') return '';
  const bits: string[] = [];
  if (t.params?.bars !== undefined) bits.push(`${t.params.bars} bars`);
  if (t.params?.window_bars !== undefined) bits.push(`window ${t.params.window_bars}`);
  if (t.params?.src_bar !== undefined) bits.push(`src bar ${t.params.src_bar}`);
  return bits.length > 0 ? ` (${bits.join(', ')})` : '';
}

/**
 * Per-kind exclusivity — the mix-assets contract: at most ONE hit, ONE
 * riser, ONE shot sounding at any moment. Windows are computed on the
 * absolute bar axis (hits/shots extend forward from their bar; risers
 * reach BACK from the end of theirs); a later placement of the same kind
 * overlapping an accepted one is dropped with a repair note. Non-asset
 * treatments pass through untouched.
 */
function enforceAssetExclusivity(
  items: NormalizedTreatment[],
  tiles: Tile[],
  qpbByTile: number[],
  repairs: string[]
): NormalizedTreatment[] {
  const windows = new Map<AssetKind, Array<[number, number]>>();
  const out: NormalizedTreatment[] = [];
  for (const item of items) {
    if (!ASSET_TREATMENT_TYPES.has(item.type)) {
      out.push(item);
      continue;
    }
    const kind = ASSET_KIND_BY_TYPE[item.type as 'asset_hit' | 'asset_riser' | 'asset_shot'];
    const tile = tiles[item.section - 1];
    const qpb = qpbByTile[item.section - 1] || 4;
    const beats =
      item.type === 'asset_riser' ? item.params.beats ?? 8 : item.params.hit_beats ?? 1;
    const lenBars = Math.max(1, Math.ceil(beats / qpb));
    let start: number;
    if (item.type === 'asset_riser') {
      const endAbs = tile.startBar - 1 + item.bar; // exclusive end
      start = endAbs - lenBars;
    } else {
      start = tile.startBar - 1 + (item.bar - 1);
    }
    const end = start + lenBars; // exclusive
    const taken = windows.get(kind) ?? [];
    const overlaps = taken.some(([s, e]) => start < e && s < end);
    if (overlaps) {
      repairs.push(
        `asset exclusivity: ${item.layer} ${item.type} at s${item.section} b${item.bar} ` +
          `overlaps another ${kind} — dropped`
      );
      continue;
    }
    taken.push([start, end]);
    windows.set(kind, taken);
    out.push(item);
  }
  return out;
}

/**
 * Validate + repair the LLM's matrix, then lower it to an arrangement/0
 * contract. Pure and deterministic — every repair is recorded.
 */
export function lowerMatrix(
  manifest: BundleManifest,
  bundleHash: string,
  seed: number,
  matrix: ArrangementMatrix,
  llmInfo?: Record<string, unknown>,
  opts?: {
    style?: string;
    /** Emit hybrid AI-seam blends (bed_request + drums-and-fills-only lanes). */
    aiSeams?: boolean;
    /** Seam hits (pre-fill + crash wash) — default ON; false restores 0.8.0 output. */
    seamHits?: boolean;
    /** Mix-asset placement (real hits/risers) — default ON; assets stay
     *  excluded from lanes even when false. */
    assets?: boolean;
    /** Duel priors (P3) — absent ⇒ byte-identical output. */
    priors?: Priors | null;
    /**
     * Peak fill (brain-0.17.0): every peak tile (drop/chorus/swell) plays
     * one member of EVERY slot -- each alt group and each ungrouped layer of
     * its scene -- from bar 1. Opt-in here; cli.ts turns it on.
     */
    peakFill?: boolean;
    /**
     * Theme brief (brain-0.18.0): lead tiles own the peaks, accent tiles are
     * never peak-filled, and the section list is validated against the
     * tiers/pins/order (violations ride `plan.brief.violations`).
     */
    brief?: NormalizedBrief | null;
    /**
     * 1-based tiles restored from a locked baseline (cli lower-matrix). Peak
     * fill must not rewrite them: a lock promises byte-identical content, and
     * a pre-0.17 parent's locked drop was authored without peak fill.
     */
    lockedTiles?: number[];
    /**
     * Rhythm rules (brain-0.20.0): the foundation floor + accent passes over
     * measured stems (rhythm.ts). Default ON; a verbal edit (apply-ops) turns
     * them off — "take the beat out of the verse" must stick. No stamped
     * stems ⇒ nothing runs either way.
     */
    rhythmRules?: boolean;
  }
): LoweredMatrix {
  const repairs: string[] = [];
  const priors = opts?.priors ?? null;
  const { layers, sceneKeys } = layerTable(manifest);
  const layerById = new Map(layers.map((l) => [l.id, l]));
  const sceneById = new Map(manifest.scenes.map((s) => [s.scene_id, s]));
  const palette = buildAssetPalette(manifest);
  const assetsOn = opts?.assets !== false && !palette.isEmpty;
  const rng = makeRng(seed);

  // --- sections ---
  const tiles: Tile[] = [];
  let cursor = 1;
  for (const section of matrix.sections ?? []) {
    const sceneId = sceneKeys[section.scene] ?? (sceneById.has(section.scene) ? section.scene : null);
    if (!sceneId) {
      repairs.push(`dropped section with unknown scene "${String(section.scene)}"`);
      continue;
    }
    let bars = Math.floor(Number(section.bars));
    if (!Number.isFinite(bars) || bars < MIN_SECTION_BARS) {
      repairs.push(`section "${section.label}" bars ${String(section.bars)} → ${MIN_SECTION_BARS}`);
      bars = MIN_SECTION_BARS;
    }
    if (bars > MAX_SECTION_BARS) {
      repairs.push(`section "${section.label}" bars ${bars} → ${MAX_SECTION_BARS}`);
      bars = MAX_SECTION_BARS;
    }
    const label = String(section.label ?? 'part').trim().toLowerCase().slice(0, 24) || 'part';
    const sceneName = sceneById.get(sceneId)?.name ?? '';
    tiles.push({ label, sceneId, sceneName, handle: '', bars, startBar: cursor });
    cursor += bars;
    if (cursor - 1 > MAX_TOTAL_BARS) {
      repairs.push(`arrangement truncated at ${MAX_TOTAL_BARS} bars`);
      const last = tiles[tiles.length - 1];
      last.bars -= cursor - 1 - MAX_TOTAL_BARS;
      cursor = MAX_TOTAL_BARS + 1;
      if (last.bars < MIN_SECTION_BARS) tiles.pop();
      break;
    }
  }
  const totalBars = tiles.reduce((a, t) => a + t.bars, 0);
  if (tiles.length === 0 || totalBars < MIN_TOTAL_BARS) {
    throw new Error(`matrix has no usable sections (${totalBars} bars)`);
  }
  assignSectionHandles(manifest, tiles.map((t) => t.sceneId)).forEach((h, i) => {
    tiles[i].handle = h;
  });
  // Theme brief validation (brain-0.18.0): plain sentences the gateway quotes
  // back to the model on retry; whatever survives the last attempt is kept
  // on plan.brief so the SPA can say what was not honored.
  const brief = opts?.brief ?? null;
  const violations = brief
    ? briefViolations(tiles.map((t) => ({ sceneId: t.sceneId, bars: t.bars })), brief)
    : [];

  // --- grid ---
  const grid = new Map<string, string>();
  for (const layer of layers) {
    let cells = String((matrix.grid ?? {})[layer.id] ?? '');
    if (cells.length !== totalBars) {
      if (cells.length > 0) {
        repairs.push(`row ${layer.id} length ${cells.length} → ${totalBars}`);
      }
      cells = cells.slice(0, totalBars).padEnd(totalBars, '0');
    }
    // Zero cells outside the layer's own scene.
    let rebuilt = '';
    for (const tile of tiles) {
      const slice = cells.slice(tile.startBar - 1, tile.startBar - 1 + tile.bars);
      if (tile.sceneId === layer.sceneId) {
        rebuilt += slice.replace(/[^01]/g, '0');
      } else {
        if (slice.includes('1')) repairs.push(`row ${layer.id} zeroed outside its scene`);
        rebuilt += '0'.repeat(tile.bars);
      }
    }
    grid.set(layer.id, rebuilt);
  }
  for (const key of Object.keys(matrix.grid ?? {})) {
    if (!layerById.has(key)) repairs.push(`ignored unknown grid row "${key}"`);
  }

  // Empty-tile repair: a section where nothing plays would render silence —
  // bring in that scene's groove+bass (or everything if the scene has none).
  for (const tile of tiles) {
    const sceneLayers = layers.filter((l) => l.sceneId === tile.sceneId);
    const anyOn = sceneLayers.some((l) =>
      grid.get(l.id)!.slice(tile.startBar - 1, tile.startBar - 1 + tile.bars).includes('1')
    );
    if (anyOn) continue;
    const groove = sceneLayers.filter((l) => bucketForRole(l.role) <= 1);
    const enable = groove.length > 0 ? groove : sceneLayers;
    for (const layer of enable) {
      const cells = grid.get(layer.id)!;
      grid.set(
        layer.id,
        cells.slice(0, tile.startBar - 1) +
          '1'.repeat(tile.bars) +
          cells.slice(tile.startBar - 1 + tile.bars)
      );
    }
    repairs.push(`section "${tile.label}" was empty — enabled ${enable.length} floor layer(s)`);
  }

  // --- Alt-group exclusivity (brain-0.12.0) -------------------------------
  // Members of an alt group are the SAME part done differently: never
  // simultaneous. Like LOCK and asset exclusivity, compliance is NOT left to
  // the model — the prompt states the rule and this pass GUARANTEES it.
  //
  // Ordering matters twice: it runs AFTER the empty-tile repair (which can
  // force-enable every groove layer in a scene, including both members of a
  // group) and BEFORE stem_refs/treatments below (so a treatment can never
  // land on a row this pass silenced).
  //
  // Per tile, one member OWNS the section. The owner is drawn with
  // rng.pick(..., exclude: previous owner) — the same deterministic
  // "avoid the immediately-previous pick" rotation the asset palette uses —
  // so the part comes back CHANGED at the next section instead of always
  // falling back to the first member. Seeded and path-keyed: identical
  // inputs give an identical contract.
  const altGroups = new Map<string, MatrixLayerInfo[]>();
  for (const layer of layers) {
    if (!layer.altGroupId) continue;
    const members = altGroups.get(layer.altGroupId) ?? [];
    members.push(layer);
    altGroups.set(layer.altGroupId, members);
  }
  const lastAltOwner = new Map<string, string>();
  for (const [groupId, members] of altGroups) {
    if (members.length < 2) continue;
    const ordered = [...members].sort(
      (a, b) => a.altGroupOrder - b.altGroupOrder || a.id.localeCompare(b.id)
    );
    tiles.forEach((tile, tileIndex) => {
      const start = tile.startBar - 1;
      const end = start + tile.bars;
      const active = ordered.filter((m) => grid.get(m.id)!.slice(start, end).includes('1'));
      if (active.length === 0) return;
      // UNITS (brain-0.14.0): members sharing an altGroupOrder sound
      // together — the tile is owned by ONE ORDER, represented by its first
      // active member. Unique orders make reps === active, keeping the rng
      // sequence and every silencing byte-identical to pre-unit output.
      const reps: typeof active = [];
      const seenOrders = new Set<number>();
      for (const m of active) {
        if (!seenOrders.has(m.altGroupOrder)) {
          seenOrders.add(m.altGroupOrder);
          reps.push(m);
        }
      }
      // Duel priors (P3): a unit Steve keeps picking for this scene's group
      // (s ≥ 1 over ≥ 3 games) is favoured and no longer rotated away from;
      // same path, so absent priors keep the byte-identical stream.
      const unitCtx = `${tile.sceneId}/${groupId}`;
      const prevRole = tileIndex > 0 ? tiles[tileIndex - 1].label : null;
      const opinionated = hasOpinion(priors, 'unit', unitCtx, prevRole);
      const favourite = opinionated
        ? reps.find((m) => {
            const cell = cellFor(priors, 'unit', unitCtx, prevRole, String(m.altGroupOrder));
            return cell !== null && cell.s >= 1 && cell.n >= 3;
          }) ?? null
        : null;
      const previousOwner = reps.find((m) => m.id === lastAltOwner.get(groupId)) ?? null;
      const exclude = previousOwner && previousOwner !== favourite ? previousOwner : null;
      const owner =
        reps.length === 1
          ? reps[0]
          : opinionated
            ? rng.weightedPick(
                reps,
                exclude,
                (m) => weightFor(priors, 'unit', unitCtx, prevRole, String(m.altGroupOrder)),
                'altgroup', groupId, tileIndex
              )
            : rng.pick(reps, exclude, 'altgroup', groupId, tileIndex);
      lastAltOwner.set(groupId, owner.id);
      for (const member of active) {
        if (member.altGroupOrder === owner.altGroupOrder) continue;
        const cells = grid.get(member.id)!;
        grid.set(
          member.id,
          cells.slice(0, start) + '0'.repeat(tile.bars) + cells.slice(end)
        );
        repairs.push(
          `alt-group exclusivity: ${member.id} silenced in "${tile.label}" — ` +
            `${owner.id} plays that alternative there`
        );
      }
    });
  }

  // --- rhythm rules (brain-0.20.0, S-010) ---
  // A foundation loop (or a kick) plays every main section; downbeat accents
  // sound on the arrival pass (every pass at peaks). After exclusivity, so a
  // switched-on beat never stacks alternatives; before peak fill.
  const rhythmStamps = rhythmStampsByRef(manifest);
  if (opts?.rhythmRules !== false && rhythmStamps.size > 0) {
    repairs.push(
      ...enforceRhythmRules({
        tiles,
        layers,
        grid,
        stamps: rhythmStamps,
        sceneBars: new Map(manifest.scenes.map((s) => [s.scene_id, s.bars])),
        lockedTiles: new Set((opts?.lockedTiles ?? []).map((n) => n - 1)),
      })
    );
  }

  // --- peak fill (brain-0.17.0) ---
  // Steve 2026-08-28: "peaking intensity should have an instance of every
  // layer ... the arrangements very rarely reach peak intensity." The prompt
  // asks for full density at peaks; this makes it a rule. Per peak tile,
  // every SLOT of the tile's scene -- one alt group, or one ungrouped layer --
  // must be represented; an empty slot gets one member switched on for the
  // whole tile (grouped: a seeded pick; the exclusivity pass above already
  // guaranteed at most one). Present-but-partial members are left as the
  // model authored them. Never touches non-peak tiles.
  if (opts?.peakFill) {
    const lockedTiles = new Set((opts.lockedTiles ?? []).map((n) => n - 1));
    // Theme brief (brain-0.18.0): the LEAD theme owns the peaks. When none
    // of a lead's tiles carries a peak label, its densest tile is treated as
    // the peak anyway — otherwise the hook could sit at 60% density for the
    // whole piece while an accent labelled "drop" got the all-in treatment.
    // ACCENT tiles are never peak-filled, whatever the model labelled them.
    const leadPeakTiles = new Set<number>();
    if (brief) {
      for (const lead of brief.leads) {
        const own = tiles
          .map((t, i) => [t, i] as const)
          .filter(([t, i]) => t.sceneId === lead.sceneId && !lockedTiles.has(i));
        if (own.length === 0 || own.some(([t]) => isPeakLabel(t.label))) continue;
        const sceneLayers = layers.filter((l) => l.sceneId === lead.sceneId);
        let best: { index: number; density: number; bars: number } | null = null;
        for (const [t, i] of own) {
          const start = t.startBar - 1;
          let on = 0;
          for (const l of sceneLayers) {
            const cells = grid.get(l.id) ?? '';
            for (let b = start; b < start + t.bars; b++) if (cells[b] === '1') on += 1;
          }
          const density = sceneLayers.length > 0 ? on / (sceneLayers.length * t.bars) : 0;
          // Ties go to the longer tile, then the LATER one (a returning hook
          // peaks late, not early).
          if (
            !best ||
            density > best.density ||
            (density === best.density && t.bars >= best.bars)
          ) {
            best = { index: i, density, bars: t.bars };
          }
        }
        if (best) {
          leadPeakTiles.add(best.index);
          const tile = tiles[best.index];
          repairs.push(
            `brief: lead theme ${lead.sceneKey} "${lead.name}" has no peak-labelled section -- ` +
              `its densest section "${tile.label}" (${tile.handle}) is treated as the peak`
          );
        }
      }
    }
    const isPeakTile = (tile: Tile, index: number): boolean => {
      if (lockedTiles.has(index)) return false;
      if (brief && brief.byScene.get(tile.sceneId)?.priority === 'accent') return false;
      return isPeakLabel(tile.label) || leadPeakTiles.has(index);
    };
    tiles.forEach((tile, tileIndex) => {
      if (!isPeakTile(tile, tileIndex)) return;
      const start = tile.startBar - 1;
      const end = start + tile.bars;
      const sceneLayers = layers.filter((l) => l.sceneId === tile.sceneId);
      const slots = new Map<string, MatrixLayerInfo[]>();
      for (const layer of sceneLayers) {
        const key = layer.altGroupId ? `group:${layer.altGroupId}` : `layer:${layer.id}`;
        const members = slots.get(key) ?? [];
        members.push(layer);
        slots.set(key, members);
      }
      for (const [key, members] of slots) {
        const on = members.some((m) => grid.get(m.id)!.slice(start, end).includes('1'));
        if (on) continue;
        // Units: one order is one alternative; pick by first member of an order.
        const ordered = [...members].sort((a, b) => a.altGroupOrder - b.altGroupOrder || a.id.localeCompare(b.id));
        const reps: MatrixLayerInfo[] = [];
        const seen = new Set<number>();
        for (const m of ordered) {
          if (!seen.has(m.altGroupOrder)) { seen.add(m.altGroupOrder); reps.push(m); }
        }
        const owner = reps.length === 1 ? reps[0] : rng.pick(reps, null, 'peakfill', key, tileIndex);
        for (const m of ordered) {
          if (m.altGroupOrder !== owner.altGroupOrder) continue;
          const cells = grid.get(m.id)!;
          grid.set(m.id, cells.slice(0, start) + '1'.repeat(tile.bars) + cells.slice(end));
        }
        repairs.push(`peak fill: ${owner.id} switched on for "${tile.label}" -- every slot plays at a peak`);
      }
    });
  }

  // --- lower tiles → blocks ---
  const roleByRef = new Map<string, string | null>(layers.map((l) => [l.stemRef, l.role]));
  // FILL lanes (layer_kind:'fill') — excluded from seam-roll carving and
  // stutter-rolls (mostly-silent sources); they announce boundaries by
  // simply playing.
  const fillKindRefs = new Set<string>(
    layers.filter((l) => l.layerKind === 'fill').map((l) => l.stemRef)
  );
  const stemRefs: Record<string, unknown> = {};
  // Bar loops (brain-0.19.0): harmonic layers hold together under a loop.
  const harmonicRefs = new Set<string>();
  for (const layer of layers) {
    const scene = sceneById.get(layer.sceneId)!;
    const stemIndex = Number(layer.stemRef.slice(layer.stemRef.lastIndexOf('_') + 1));
    const stem = scene.stems[stemIndex];
    if (isHarmonicStem(stem)) harmonicRefs.add(layer.stemRef);
    stemRefs[layer.stemRef] = {
      content_hash: stem.content_hash,
      scene_id: layer.sceneId,
      track_id: stem.track_id,
      role: pushedRole(stem),
      family: stem.family ?? null,
      name: layer.handle,
      source_name: layer.name,
      bars: scene.bars,
      // Alt membership travels on the contract so downstream consumers
      // (remix's pseudo-profile, surfaces) keep the grouping.
      ...(layer.altGroupId
        ? { alt_group_id: layer.altGroupId, alt_group_order: layer.altGroupOrder }
        : {}),
      ...(stem.panel_id ? { panel_id: stem.panel_id } : {}),
      ...(layer.layerKind ? { layer_kind: layer.layerKind } : {}),
      ...(stem.rhythm_stamp ? { rhythm: stem.rhythm_stamp } : {}),
      ...stemSidecars(stem),
    };
  }
  // Asset stems are not layers, but the worker still needs their refs for
  // blob download + treatment lowering (and the web/export surfaces read
  // asset_kind to keep them off the lane grid).
  const assetHandleByHash = new Map(palette.variants.map((v) => [v.contentHash, v.handle]));
  for (const scene of manifest.scenes) {
    scene.stems.forEach((stem, i) => {
      const ref = `s_${scene.scene_id}_${i}`;
      if (!palette.assetRefIds.has(ref)) return;
      stemRefs[ref] = {
        content_hash: stem.content_hash,
        scene_id: scene.scene_id,
        track_id: stem.track_id,
        role: stem.role ?? null,
        family: stem.family ?? null,
        name: assetHandleByHash.get(stem.content_hash) ?? stem.name ?? null,
        source_name: stem.name ?? null,
        bars: scene.bars,
        asset_kind: stem.asset_kind,
        ...stemSidecars(stem),
      };
    });
  }

  const qpbByTile = tiles.map((t) => qnPerBarLocal(sceneById.get(t.sceneId)!.time_signature));
  const treatments = normalizeTreatments(
    matrix.treatments,
    tiles,
    layers,
    grid,
    qpbByTile,
    repairs,
    palette,
    {
      stemBarsByTile: tiles.map((t) => sceneById.get(t.sceneId)!.bars),
      harmonicRefs,
      fillRefs: fillKindRefs,
    }
  );

  interface SectionBlockOut {
    block_id: string;
    kind: 'section';
    scene_id: string;
    scene_name: string;
    section_handle: string;
    form_role: string;
    length_bars: number;
    time_signature: string;
    variation: string;
    lanes: GeneratedLane[];
    treatments?: Array<{
      stem_ref: string;
      bar: number;
      /** User vocabulary plus the seam-planned additive crash overlay. */
      type: TreatmentType | 'crash_wash' | 'impact_hit';
      params: TreatmentParams;
    }>;
  }
  // Per tile: stem_ref → bars a loop replaces (seam fills stand down there).
  const loopCoverageByTile: Array<Map<string, Set<number>> | undefined> = [];
  const sectionBlocks: SectionBlockOut[] = tiles.map((tile, tileIndex) => {
    const scene = sceneById.get(tile.sceneId)!;
    const lanes: GeneratedLane[] = [];
    for (const layer of layers) {
      if (layer.sceneId !== tile.sceneId) continue;
      const cells = grid.get(layer.id)!.slice(tile.startBar - 1, tile.startBar - 1 + tile.bars);
      const layerLanes: GeneratedLane[] = [];
      let run: number | null = null;
      for (let bar = 0; bar <= tile.bars; bar++) {
        const on = bar < tile.bars && cells[bar] === '1';
        if (on && run === null) run = bar;
        if (!on && run !== null) {
          const lane: GeneratedLane = {
            stem_ref: layer.stemRef,
            enter_bar: run + 1,
            fade_in_beats: run > 0 ? MID_TILE_FADE_BEATS : 0,
          };
          if (bar < tile.bars) {
            // exit_bar is EXCLUSIVE (first bar not played) — compiler contract.
            lane.exit_bar = bar + 1;
            lane.fade_out_beats = MID_TILE_FADE_BEATS;
          }
          layerLanes.push(lane);
          run = null;
        }
      }
      // Verbal-edit fade overrides for this layer in this section: 'in' rides
      // the first run (even from bar 1), 'out' the last (even to the tile
      // end — the compiler fades at the audible end without an exit).
      for (const fade of matrix.fades ?? []) {
        if (fade.layer !== layer.id || fade.section !== tileIndex + 1) continue;
        if (layerLanes.length === 0) continue;
        const beats = Math.max(1, Math.min(64, Math.floor(fade.beats)));
        if (fade.fade === 'in') layerLanes[0].fade_in_beats = beats;
        else layerLanes[layerLanes.length - 1].fade_out_beats = beats;
      }
      lanes.push(...layerLanes);
    }
    const authoredTreatments = treatments
      .filter((t) => t.section === tileIndex + 1)
      .map((t) => ({ stem_ref: t.stemRef, bar: t.bar, type: t.type, params: t.params }));
    // Bar loops: the harmonic hold mirrors onto every harmonic lane playing
    // under a harmonic loop (loops.ts). Mirrors live on the block only.
    let tileTreatments: Array<{
      stem_ref: string;
      bar: number;
      type: TreatmentType;
      params: TreatmentParams;
    }> = authoredTreatments;
    if (authoredTreatments.some((t) => t.type === 'loop')) {
      const looped = enforceLoops(authoredTreatments, {
        lengthBars: tile.bars,
        stemBars: scene.bars,
        runs: runsFromLanes(lanes, tile.bars),
        harmonicRefs,
        fillRefs: fillKindRefs,
      });
      tileTreatments = looped.treatments;
      loopCoverageByTile[tileIndex] = looped.coverage;
    }
    return {
      block_id: 'blk_00',
      kind: 'section',
      scene_id: tile.sceneId,
      scene_name: tile.sceneName,
      section_handle: tile.handle,
      form_role: tile.label,
      length_bars: tile.bars,
      time_signature: scene.time_signature,
      variation: 'matrix',
      lanes,
      ...(tileTreatments.length > 0 ? { treatments: tileTreatments } : {}),
    };
  });

  const blocks: Array<Record<string, unknown>> = [];
  const arrivalCounts = new Map<string, number>();
  const lastAssetHandle = new Map<AssetKind, string | null>();
  for (let i = 0; i < sectionBlocks.length; i++) {
    blocks.push(sectionBlocks[i] as unknown as Record<string, unknown>);
    const next = sectionBlocks[i + 1];
    if (!next || next.scene_id === sectionBlocks[i].scene_id) continue;
    const from = sceneById.get(sectionBlocks[i].scene_id)!;
    const to = sceneById.get(next.scene_id)!;
    const nthArrival = (arrivalCounts.get(next.scene_id) ?? 0) + 1;
    arrivalCounts.set(next.scene_id, nthArrival);
    // An authored treatment on the outgoing section's FINAL bar already
    // announces the change — suppress the automatic seam fill so they don't
    // stack (double-fill).
    const outgoing = sectionBlocks[i];
    // Only a treatment that IS a seam announcement counts — a drum trick,
    // sweep, gap or tape-stop on the final bar. Additive washes and real
    // asset placements (the prompt recommends "an asset_riser riding in on
    // the outgoing last bar") announce nothing on the drums, so they must
    // not silence the auto fill and leave the seam with a riser over flat
    // drums.
    const suppressFill = (outgoing.treatments ?? []).some(
      (t) => t.bar === outgoing.length_bars && isSeamAnnouncement(t.type)
    );
    // Seam hits: computed AFTER suppressFill so the auto pre-fill never
    // counts as a seam announcement (it escalates INTO the blend's own
    // stutter_roll, not instead of it). A user-authored final-bar treatment
    // (suppressFill) stands alone — no auto pre-fill stacks on it.
    // Real asset hit on the arrival downbeat. Authored asset placements win:
    // when the matrix already carries an asset_hit at the arrival's bar 1
    // (or ANY authored asset_riser into this seam), the auto placement
    // stands down — same one-per-arrival discipline as crash/stab.
    let assetHitPlaced = (next.treatments ?? []).some(
      (t) => t.type === 'asset_hit' && t.bar === 1
    );
    if (assetsOn && !assetHitPlaced) {
      const hit = pickPaletteVariant(
        palette, 'hit', rng, lastAssetHandle.get('hit') ?? null, next.scene_id, nthArrival
      );
      if (hit) {
        lastAssetHandle.set('hit', hit.handle);
        assetHitPlaced = true;
        next.treatments = [
          ...(next.treatments ?? []),
          { stem_ref: hit.refId, bar: 1, type: 'asset_hit', params: { hit_beats: 8 } },
        ];
      }
    }
    if (opts?.seamHits !== false) {
      const incomingRefs = [...roleByRef.keys()].filter((r) =>
        r.startsWith(`s_${next.scene_id}_`)
      );
      const hits = planSeamHits(
        outgoing.lanes, incomingRefs, roleByRef, fillKindRefs, rhythmStrengths(rhythmStamps)
      );
      if (hits.fillRef && !suppressFill) {
        // Escalating build (the cliché that works): 8th-note roll on the
        // second-to-last bar, 16th roll on the last, then the blend's own
        // stutter crescendo into the downbeat.
        // A loop on the fill layer IS that layer's audio across its bars —
        // the auto roll stands down there instead of doubling it.
        const fillRef = hits.fillRef;
        const loopHeld = (bar: number): boolean =>
          loopCoverageByTile[i]?.get(fillRef)?.has(bar) ?? false;
        const esc: Array<{ stem_ref: string; bar: number; type: TreatmentType | 'crash_wash' | 'impact_hit'; params: TreatmentParams }> = [];
        if (
          outgoing.length_bars >= 2 &&
          !loopHeld(outgoing.length_bars - 1) &&
          !(outgoing.treatments ?? []).some(
            (t) => t.bar === outgoing.length_bars - 1 && isSeamAnnouncement(t.type)
          )
        ) {
          esc.push({
            stem_ref: fillRef,
            bar: outgoing.length_bars - 1,
            type: 'fill_roll8',
            params: {},
          });
        }
        if (!loopHeld(outgoing.length_bars)) {
          esc.push({
            stem_ref: fillRef,
            bar: outgoing.length_bars,
            type: 'fill_roll16',
            params: {},
          });
        }
        if (esc.length > 0) outgoing.treatments = [...(outgoing.treatments ?? []), ...esc];
      }
      if (
        hits.crashRef &&
        !(next.treatments ?? []).some((t) => t.type === 'crash_wash' && t.bar === 1)
      ) {
        next.treatments = [
          ...(next.treatments ?? []),
          { stem_ref: hits.crashRef, bar: 1, type: 'crash_wash', params: {} },
        ];
      }
      if (
        hits.stabRef &&
        !assetHitPlaced &&
        !(next.treatments ?? []).some((t) => t.type === 'impact_hit' && t.bar === 1)
      ) {
        next.treatments = [
          ...(next.treatments ?? []),
          {
            stem_ref: hits.stabRef,
            bar: 1,
            type: 'impact_hit',
            params: { taps: 6, decay: 0.6, room_size: 0.9, wet: 0.7 },
          },
        ];
      }
    }
    // Real asset riser end-anchored on the blend — resolves exactly at the
    // arrival downbeat. Skipped when the matrix already authored ANY
    // asset_riser reaching into this seam (outgoing tile's tail).
    const blendBars = Math.min(BLEND_BARS, from.bars, to.bars);
    let riserTreatments:
      | Array<{ stem_ref: string; bar: number; type: TreatmentType; params: TreatmentParams }>
      | undefined;
    const authoredRiserIntoSeam = (outgoing.treatments ?? []).some(
      (t) => t.type === 'asset_riser' && t.bar >= Math.max(1, outgoing.length_bars - 1)
    );
    if (assetsOn && !authoredRiserIntoSeam) {
      const riser = pickPaletteVariant(
        palette, 'riser', rng, lastAssetHandle.get('riser') ?? null, next.scene_id, nthArrival
      );
      if (riser) {
        lastAssetHandle.set('riser', riser.handle);
        riserTreatments = [
          { stem_ref: riser.refId, bar: blendBars, type: 'asset_riser', params: { beats: 8 } },
        ];
      }
    }
    const hybridBed = opts?.aiSeams === true;
    blocks.push({
      kind: 'blend',
      block_id: 'blk_00',
      from_scene: from.scene_id,
      to_scene: to.scene_id,
      seam_label: `${tiles[i].handle}→${tiles[i + 1].handle}`,
      form_role: 'lift',
      key_relationship: keyRelationship(from.key, to.key),
      length_bars: blendBars,
      base_length_bars: blendBars,
      variation: 'wide',
      time_signature: from.time_signature,
      lanes: buildHandoffBlendLanes(outgoing.lanes, next.lanes, roleByRef, {
        suppressFill,
        hybridBed,
        fillKindRefs,
      }),
      ...(riserTreatments ? { treatments: riserTreatments } : {}),
      ...(hybridBed
        ? {
            bed_request: {
              context_bars: 8,
              prompt:
                `${to.genre ?? 'electronic'} transition, smooth harmonic bed, deep ` +
                `round low end, ${manifest.project.bpm} bpm, key of ${to.key}`,
              seed: (seed * 31 + (i + 1) * 7919) % 1_000_000_007,
              fade_ms: 12,
              target_key: to.key,
              // Bucket-0 refs of BOTH scenes — the worker builds the no-drum
              // conditioning submix by exclusion, with zero role logic.
              exclude_refs: [...roleByRef.keys()].filter(
                (r) =>
                  (r.startsWith(`s_${from.scene_id}_`) ||
                    r.startsWith(`s_${to.scene_id}_`)) &&
                  bucketForRole(roleByRef.get(r)) === 0
              ),
            },
          }
        : {}),
    });
  }
  blocks.forEach((b, i) => {
    b.block_id = `blk_${String(i + 1).padStart(2, '0')}`;
  });

  // Auto-mix plus any verbal-edit relative trims (clamped ±12 dB).
  const stemGainDb = computeStemGains(manifest);
  const stemPan = computeStemPans(manifest);
  for (const [layerId, db] of Object.entries(matrix.gains ?? {})) {
    const layer = layerById.get(layerId);
    if (!layer || !Number.isFinite(db)) continue;
    const clamped = Math.max(-12, Math.min(12, db));
    stemGainDb[layer.stemRef] =
      Math.round(((stemGainDb[layer.stemRef] ?? 0) + clamped) * 10000) / 10000;
  }

  const contract: Record<string, unknown> = {
    contract_version: 'arrangement/0',
    bundle_hash: bundleHash,
    project_bpm: manifest.project.bpm,
    sample_rate: manifest.project.canonical_sample_rate,
    generator: {
      name: 'sas-arranger-brain',
      version: BRAIN_VERSION,
      seed,
      ...(llmInfo ? { llm: llmInfo } : {}),
      ...(priors ? { priors_hash: priors.hash } : {}),
    },
    plan: {
      template_id: MATRIX_TEMPLATE_ID,
      ...(opts?.style ? { style: opts.style.slice(0, 300) } : {}),
      ...(brief ? { brief: briefPlanNode(brief, violations) } : {}),
      matrix: {
        sections: tiles.map((t) => ({
          label: t.label,
          scene: t.sceneId,
          scene_name: t.sceneName,
          handle: t.handle,
          bars: t.bars,
        })),
        grid: Object.fromEntries(grid),
        ...(matrix.fades && matrix.fades.length > 0 ? { fades: matrix.fades } : {}),
        ...(matrix.gains && Object.keys(matrix.gains).length > 0 ? { gains: matrix.gains } : {}),
        ...(treatments.length > 0
          ? {
              treatments: treatments.map((t) => ({
                layer: t.layer,
                section: t.section,
                bar: t.bar,
                type: t.type,
                params: t.params,
              })),
            }
          : {}),
      },
      ...(repairs.length > 0 ? { repairs } : {}),
      slots: tiles.map((t) => ({
        form_role: t.label,
        scene_id: t.sceneId,
        length_bars: t.bars,
      })),
    },
    stem_refs: stemRefs,
    blocks,
    mix: {
      stem_gain_db: stemGainDb,
      ...(Object.keys(stemPan).length > 0 ? { stem_pan: stemPan } : {}),
      master: { target_lufs_i: -14.0, limiter_ceiling_dbfs: -1.0 },
    },
  };
  return { contract, repairs, briefViolations: violations };
}

// ---------------------------------------------------------------------------
// Verbal edits — natural language → structured ops → surgical matrix change.
// The LLM's ONLY job is mapping fuzzy human references ("the kick drum",
// "sections x and y") onto layer ids + section indices and choosing among
// three verbs; applying the ops is deterministic TypeScript, so everything
// the user did NOT mention stays byte-identical.
// ---------------------------------------------------------------------------

function tileStates(
  matrix: ArrangementMatrix,
  layer: MatrixLayerInfo,
  sceneKeys: Record<string, string>
): string[] {
  const states: string[] = [];
  let cursor = 0;
  for (const section of matrix.sections) {
    const sceneId = sceneKeys[section.scene] ?? section.scene;
    const cells = (matrix.grid[layer.id] ?? '').slice(cursor, cursor + section.bars);
    cursor += section.bars;
    if (sceneId !== layer.sceneId) {
      states.push('-');
    } else if (!cells.includes('1')) {
      states.push('0');
    } else if (!cells.includes('0') && cells.length === section.bars) {
      states.push('1');
    } else {
      states.push('~');
    }
  }
  return states;
}

/** Deterministic prompt for one verbal edit over the current matrix. */
/**
 * Boundary-state lines shared by the edit and redesign prompts. Seam
 * feedback ("the A1→B1 transition was BAD") only lands well when the model
 * can see what each boundary currently does — blend vs hard cut, final-bar
 * treatments, entering fades.
 */
function transitionsStateLines(
  matrix: ArrangementMatrix,
  sceneKeys: Record<string, string>,
  handles: string[]
): string[] {
  if (matrix.sections.length < 2) return [];
  const lines: string[] = [];
  lines.push('TRANSITIONS (users thumb these as "the A1→B1 transition"):');
  for (let i = 0; i < matrix.sections.length - 1; i++) {
    const left = matrix.sections[i];
    const right = matrix.sections[i + 1];
    const leftScene = sceneKeys[left.scene] ?? left.scene;
    const rightScene = sceneKeys[right.scene] ?? right.scene;
    const bits: string[] = [
      leftScene !== rightScene ? 'scene change (auto blend + fill)' : 'same scene, hard cut',
    ];
    const ref = (t: MatrixTreatment): string => String(t.section).trim().toLowerCase();
    for (const t of matrix.treatments ?? []) {
      const secMatch =
        typeof t.section === 'number'
          ? t.section === i + 1
          : ref(t) === left.label.toLowerCase() || ref(t) === (handles[i] ?? '').toLowerCase();
      // A loop announces the boundary when its range reaches the final bar.
      const reachesFinalBar =
        t.bar === undefined ||
        t.bar === left.bars ||
        (t.type === 'loop' &&
          t.bar + Math.max(1, Math.floor(Number(t.params?.bars ?? 1)) || 1) - 1 >= left.bars);
      if (secMatch && reachesFinalBar) {
        bits.push(`${t.type} on ${t.layer}`);
      }
    }
    for (const f of matrix.fades ?? []) {
      if (f.section === i + 2 && f.fade === 'in') bits.push(`${f.layer} fades in ${f.beats}b`);
    }
    lines.push(`  ${handles[i]}→${handles[i + 1]}: ${bits.join(', ')}`);
  }
  lines.push(
    '  A transition marked BAD wants a different HANDOFF — add/remove a fill, ' +
      'sweep, gap, or tape_stop on the final bar, adjust entering fades, or ' +
      'thin the edge bars. Do not rewrite whole sections for a seam complaint.'
  );
  // Users can also thumb ONE side of a handoff ("the end of A2" / "the start
  // of A3"). Map those onto edge ops, never body rewrites. There is no
  // "remove fade" op: a grid run that reaches its section's last bar gets no
  // fade-out, so sustaining the runs IS the fix for an unwanted fade.
  lines.push(
    '  A complaint about the END of a section wants its outgoing edge changed: ' +
      'extend its layer runs to the final bar so they sustain to the boundary ' +
      '(a run reaching the last bar gets no fade-out), shorten the fade with ' +
      'set_fade, or change the final-bar treatment. Keep the body untouched.'
  );
  lines.push(
    '  A complaint about the START of a section wants its entrance changed: ' +
      'which layers sound at bar 1, entering fades (set_fade in), or an ' +
      'entrance hit/impact treatment on bar 1. Keep the rest untouched.'
  );
  return lines;
}

export function buildEditPrompt(
  manifest: BundleManifest,
  matrix: ArrangementMatrix,
  instruction: string
): string {
  const { layers, sceneKeys } = layerTable(manifest);
  const lines: string[] = [];
  lines.push(
    'You are editing an existing music arrangement. Apply the user instruction ' +
      'as a MINIMAL set of structured operations — change nothing the user did ' +
      'not ask for.'
  );
  lines.push('');
  const sceneNameById = new Map(manifest.scenes.map((s) => [s.scene_id, s.name]));
  const promptHandles = assignSectionHandles(
    manifest,
    matrix.sections.map((s) => sceneKeys[s.scene] ?? s.scene)
  );
  lines.push('SECTIONS (handle, 1-based index, label, source scene, bars):');
  matrix.sections.forEach((s, i) => {
    const sceneName =
      s.scene_name ?? sceneNameById.get(sceneKeys[s.scene] ?? s.scene) ?? s.scene;
    lines.push(
      `  ${s.handle ?? promptHandles[i]} (section ${i + 1}): "${s.label}" — ` +
        `scene "${sceneName}", bars=${s.bars}`
    );
  });
  lines.push(
    'Users address sections by HANDLE first — A1, B2 … (letter = source ' +
      'scene, number = instance; handles refer to the current state). Index ' +
      '("section 2"), label ("the drop"), and scene name ("scene ' +
      (manifest.scenes[0]?.name ?? 'A') +
      '" = every section from that scene) also work. Ops may use any of these ' +
      'as the "section"/"sections" value.'
  );
  lines.push('');
  lines.push(
    'LAYERS and their per-section state (1=plays whole section, 0=silent, ' +
      "~=plays part of it, -=belongs to a different scene so it CAN'T play there):"
  );
  for (const layer of layers) {
    const states = tileStates(matrix, layer, sceneKeys).join(' ');
    lines.push(`  ${layer.id} ${layer.handle} "${layer.name}" [${layer.sceneKey}]: ${states}`);
  }
  lines.push('');
  lines.push(
    'Users refer to layers by their handles (kick1, bass2, arp3, ...) — map ' +
      'those onto the Lnn ids above. Ops may also use the handle directly as ' +
      'the "layer" value.'
  );
  const fades = matrix.fades ?? [];
  if (fades.length > 0) {
    lines.push('');
    lines.push(
      'Existing fades: ' +
        fades.map((f) => `${f.layer} s${f.section} ${f.fade} ${f.beats}b`).join(', ')
    );
  }
  const treatments = matrix.treatments ?? [];
  if (treatments.length > 0) {
    lines.push('');
    lines.push(
      'Existing treatments: ' +
        treatments
          .map(
            (t) =>
              `${t.layer} s${String(t.section)}${t.bar !== undefined ? ` b${t.bar}` : ''} ${t.type}${loopDetail(t)}`
          )
          .join(', ')
    );
  }
  const editPalette = buildAssetPalette(manifest);
  if (!editPalette.isEmpty) {
    lines.push('');
    lines.push(
      'ONE-SHOT ASSETS (placed via set_treatment with the asset handle as ' +
        '"layer"; types asset_hit / asset_riser / asset_shot; at most one of ' +
        'each kind at a time): ' +
        editPalette.variants
          .map((v) => `${v.handle}${v.sampleName ? ` "${v.sampleName}"` : ''}`)
          .join(', ')
    );
  }
  const transitionLines = transitionsStateLines(matrix, sceneKeys, promptHandles);
  if (transitionLines.length > 0) {
    lines.push('');
    lines.push(...transitionLines);
  }
  lines.push('');
  lines.push('OPERATIONS available:');
  lines.push(
    '  {"op":"set_layer","layer":"L03","sections":[2,3],"state":"off"}   ' +
      '— layer silent (or "on": plays fully) in those sections; sections by index or label'
  );
  lines.push(
    '  {"op":"set_fade","layer":"L07","section":4,"fade":"in","beats":8}  ' +
      '— fade the layer in (or "out") over N beats within that section'
  );
  lines.push(
    '  {"op":"set_gain","layer":"L05","db":-3}                            ' +
      '— relative mix trim in dB (=/- 12 max)'
  );
  lines.push(
    '  {"op":"set_treatment","layer":"L01","section":2,"bar":8,"type":"fill_roll16"} ' +
      '— per-bar audio trick on that layer (bar optional: defaults to the section\'s last bar)'
  );
  lines.push(
    '    types: fill_roll8 / fill_roll16 (drum rolls from the layer\'s own audio), ' +
      'fill_accel (8ths→16ths build), stutter (repeat the downbeat slice; params.repeats 2-16), ' +
      'reverse_bar (reversed bar — cymbal/pad risers), gap (drop the bar\'s tail; params.beats), ' +
      'hp_sweep / lp_sweep (filter sweep over params.bars bars ending there; params.start_hz/end_hz), ' +
      'tape_stop (wind-down; params.beats), crash_wash (cymbal downbeat hit, ' +
      'reverb+delay washed), impact_hit (harmonic layer\'s tonic bar-1 hit, ' +
      'dub-style big reverb+delay; both ADDITIVE — layer need not be playing), ' +
      'asset_hit / asset_riser / asset_shot (real one-shot samples — "layer" ' +
      'is an asset handle like hit1; riser is end-anchored to its bar)'
  );
  lines.push(
    '    loop (HOLD instead of playing through: params.bars = bars it replaces, ' +
      'params.window_bars 1-2 = how much repeats, params.src_bar = which bar of the ' +
      'scene loop repeats, always from a downbeat; bar = where the hold starts, ' +
      'default the section\'s last params.bars bars; harmonic layers hold together ' +
      'automatically — loop one of them and every harmonic layer playing there follows)'
  );
  lines.push(
    '  {"op":"clear_treatment","section":2,"layer":"L01","bar":8}          ' +
      '— remove treatment(s); layer/bar optional wildcards'
  );
  lines.push(
    '  {"op":"set_style","style":"mostly instrumental with sparse drums"}     ' +
      '— ONLY when the user redefines the OVERALL arrangement (a new style, ' +
      '"start the arrangement with scene X", reorder/restructure everything): ' +
      'this triggers a full redesign honoring locks. Do not combine with ' +
      'micro-ops. Put the user\'s structural wish verbatim in "style".'
  );
  lines.push(
    '  Guidance: fills announce section changes; sweeps build INTO drops; ' +
      'treatments are seasoning, not the meal.'
  );
  lines.push('');
  lines.push(`USER INSTRUCTION: ${instruction}`);
  lines.push('');
  lines.push(
    'OUTPUT: STRICT JSON only, no prose: {"ops":[...]} — the minimal ops that ' +
      'realize the instruction. Use layer ids from the table. If the ' +
      'instruction names a layer/section that does not exist, pick the ' +
      'closest match by name.'
  );
  return lines.join('\n');
}

export interface AppliedOps {
  matrix: ArrangementMatrix;
  notes: string[];
  applied: number;
}

/** Apply structured ops to a matrix — pure, surgical, skips-with-notes. */
export function applyMatrixOps(
  manifest: BundleManifest,
  matrix: ArrangementMatrix,
  ops: MatrixOp[],
  opts?: { lockedSections?: number[] }
): AppliedOps {
  const locked = new Set(opts?.lockedSections ?? []);
  const { layers, sceneKeys } = layerTable(manifest);
  const opsPalette = buildAssetPalette(manifest);
  const harmonicIds = harmonicLayerIds(manifest, layers);
  const layerById = new Map<string, MatrixLayerInfo>();
  for (const l of layers) {
    layerById.set(l.id.toLowerCase(), l);
    layerById.set(l.handle.toLowerCase(), l);
  }
  // Asset handles resolve as pseudo-layers for the TREATMENT ops only —
  // assets have no grid row, so set_layer/set_fade/set_gain on them is a
  // noted no-op rather than a grid mutation.
  const assetLayerFor = (key: string): MatrixLayerInfo | undefined => {
    const variant = opsPalette.byHandle.get(key);
    if (!variant) return undefined;
    return {
      id: variant.handle,
      stemRef: variant.refId,
      sceneKey: '',
      sceneId: '',
      role: null,
      handle: variant.handle,
      name: variant.sampleName ?? variant.handle,
      // Assets are never alternatives — their one-per-kind exclusivity is
      // enforced separately (enforceAssetExclusivity).
      altGroupId: null,
      altGroupOrder: 0,
      layerKind: null,
    };
  };
  const notes: string[] = [];
  let applied = 0;

  const next: ArrangementMatrix = {
    sections: matrix.sections.map((s) => ({ ...s })),
    grid: { ...matrix.grid },
    fades: (matrix.fades ?? []).map((f) => ({ ...f })),
    gains: { ...(matrix.gains ?? {}) },
    treatments: (matrix.treatments ?? []).map((t) => ({ ...t, params: { ...(t.params ?? {}) } })),
  };

  const tileStarts: number[] = [];
  {
    let cursor = 0;
    for (const s of next.sections) {
      tileStarts.push(cursor);
      cursor += s.bars;
    }
  }

  // Sections resolve by handle (A1, B2 — the primary address), 1-based
  // index, theme label, or source-scene name ("scene a" matches EVERY
  // section sourced from that scene). Handles win, then labels. Handles are
  // recomputed here so snapshots that predate the field still resolve.
  const sceneIdByName = new Map<string, string>();
  for (const s of manifest.scenes) sceneIdByName.set(s.name.trim().toLowerCase(), s.scene_id);
  const sectionHandles = assignSectionHandles(
    manifest,
    next.sections.map((s) => sceneKeys[s.scene] ?? s.scene)
  );
  const resolveSections = (refs: Array<number | string>): number[] => {
    const found = new Set<number>();
    for (const ref of refs) {
      if (typeof ref === 'number' && Number.isFinite(ref)) {
        const idx = Math.floor(ref) - 1;
        if (idx >= 0 && idx < next.sections.length) found.add(idx);
        else notes.push(`no section ${ref}`);
      } else {
        const label = String(ref).trim().toLowerCase();
        let hit = false;
        const handleIdx = sectionHandles.findIndex((h) => h.toLowerCase() === label);
        if (handleIdx >= 0) {
          found.add(handleIdx);
          hit = true;
        }
        if (!hit) {
          next.sections.forEach((s, i) => {
            if (s.label.toLowerCase() === label) {
              found.add(i);
              hit = true;
            }
          });
        }
        if (!hit) {
          const token = label.replace(/^scene\s+/, '');
          const sceneId =
            sceneKeys[token.toUpperCase()] ?? sceneIdByName.get(token);
          if (sceneId) {
            next.sections.forEach((s, i) => {
              if (s.scene === sceneId || sceneKeys[s.scene] === sceneId) {
                found.add(i);
                hit = true;
              }
            });
          }
        }
        if (!hit) notes.push(`no section with handle, label, or scene name "${String(ref)}"`);
      }
    }
    const allowed: number[] = [];
    for (const idx of [...found].sort((a, b) => a - b)) {
      if (locked.has(idx + 1)) {
        notes.push(`section ${idx + 1} is locked — skipped`);
      } else {
        allowed.push(idx);
      }
    }
    return allowed;
  };

  // Treatment section refs may be an index OR a label; a treatment entry in
  // the matrix stores the section as its 1-based index (normalized shape).
  const sameSection = (stored: number | string, idx: number): boolean => {
    if (typeof stored === 'number') return stored === idx + 1;
    return String(stored).trim().toLowerCase() === next.sections[idx]?.label.toLowerCase();
  };

  for (const op of ops) {
    if (op.op === 'clear_treatment') {
      const targets = resolveSections([op.section]);
      let removed = 0;
      const filterKey = op.layer ? String(op.layer).toLowerCase() : undefined;
      const layerFilter = filterKey
        ? layerById.get(filterKey) ?? assetLayerFor(filterKey)
        : undefined;
      if (op.layer && !layerFilter) {
        notes.push(`clear_treatment: unknown layer "${String(op.layer)}"`);
        continue;
      }
      next.treatments = (next.treatments ?? []).filter((t) => {
        const layerHit =
          !layerFilter ||
          String(t.layer).toLowerCase() === layerFilter.id.toLowerCase() ||
          String(t.layer).toLowerCase() === layerFilter.handle.toLowerCase();
        const sectionHit = targets.some((idx) => sameSection(t.section, idx));
        // A loop is hit by any bar inside its range ("remove the loop at bar 14").
        const loopSpan = Math.max(1, Math.floor(Number(t.params?.bars ?? 1)) || 1);
        const barHit =
          op.bar === undefined ||
          t.bar === op.bar ||
          (t.type === 'loop' && t.bar !== undefined && op.bar >= t.bar && op.bar < t.bar + loopSpan);
        const match = layerHit && sectionHit && barHit;
        if (match) removed += 1;
        return !match;
      });
      if (removed > 0) applied += 1;
      else notes.push('clear_treatment matched nothing');
      continue;
    }
    if (op.op === 'set_style') {
      // Intercepted upstream (routes the edit to a full redesign) — if one
      // slips through, record it without failing the whole batch.
      notes.push('set_style is handled as a redesign upstream — no local change');
      continue;
    }
    const layerKey = String((op as { layer?: unknown }).layer ?? '').toLowerCase();
    const assetLayer = layerById.has(layerKey) ? undefined : assetLayerFor(layerKey);
    const layer = layerById.get(layerKey) ?? assetLayer;
    if (!layer) {
      notes.push(`unknown layer "${String((op as { layer?: unknown }).layer)}"`);
      continue;
    }
    if (assetLayer && op.op !== 'set_treatment') {
      notes.push(
        `${layer.handle} is a one-shot asset — place it with set_treatment ` +
          `(asset_hit / asset_riser / asset_shot), not ${op.op}`
      );
      continue;
    }
    if (op.op === 'set_layer') {
      const targets = resolveSections(op.sections ?? []);
      let touched = false;
      for (const idx of targets) {
        const section = next.sections[idx];
        const sceneId = sceneKeys[section.scene] ?? section.scene;
        if (op.state === 'on' && sceneId !== layer.sceneId) {
          notes.push(`${layer.id} belongs to another scene than section ${idx + 1}`);
          continue;
        }
        const cells = next.grid[layer.id] ?? '';
        const start = tileStarts[idx];
        next.grid[layer.id] =
          cells.slice(0, start).padEnd(start, '0') +
          (op.state === 'on' ? '1' : '0').repeat(section.bars) +
          cells.slice(start + section.bars);
        // Switching an ALTERNATIVE on means switching its rivals off in the
        // same sections — otherwise the exclusivity pass at lowering picks
        // the tile's owner by seed and may silence exactly the member the
        // user asked for ("use bass2 in the drop" → bass2 silenced, note).
        if (op.state === 'on' && layer.altGroupId) {
          for (const rival of layers) {
            if (
              rival.id === layer.id ||
              rival.altGroupId !== layer.altGroupId ||
              rival.altGroupOrder === layer.altGroupOrder
            ) {
              continue;
            }
            const rivalCells = next.grid[rival.id] ?? '';
            if (!rivalCells.slice(start, start + section.bars).includes('1')) continue;
            next.grid[rival.id] =
              rivalCells.slice(0, start).padEnd(start, '0') +
              '0'.repeat(section.bars) +
              rivalCells.slice(start + section.bars);
            notes.push(
              `${rival.id} switched off in section ${idx + 1} — it is an alternative to ${layer.id}`
            );
          }
        }
        touched = true;
      }
      if (touched) applied += 1;
    } else if (op.op === 'set_fade') {
      const targets = resolveSections([op.section]);
      for (const idx of targets) {
        const beats = Math.max(1, Math.min(64, Math.floor(op.beats ?? 8)));
        next.fades = (next.fades ?? []).filter(
          (f) => !(f.layer === layer.id && f.section === idx + 1 && f.fade === op.fade)
        );
        next.fades.push({ layer: layer.id, section: idx + 1, fade: op.fade, beats });
        applied += 1;
      }
    } else if (op.op === 'set_gain') {
      if (Number.isFinite(op.db)) {
        next.gains = next.gains ?? {};
        next.gains[layer.id] = Math.max(
          -12,
          Math.min(12, (next.gains[layer.id] ?? 0) + op.db)
        );
        applied += 1;
      } else {
        notes.push(`set_gain ${layer.id}: db not a number`);
      }
    } else if (op.op === 'set_treatment') {
      if (!TREATMENT_TYPES.has(op.type)) {
        notes.push(`set_treatment: unknown type "${String(op.type)}"`);
        continue;
      }
      const targets = resolveSections([op.section]);
      for (const idx of targets) {
        // Upsert by (layer, section, bar): full validation/clamping happens
        // at lowering (normalizeTreatments) so verbal edits and LLM-authored
        // treatments share ONE rulebook.
        next.treatments = (next.treatments ?? []).filter(
          (t) =>
            !(
              String(t.layer).toLowerCase() === layer.id.toLowerCase() ||
              String(t.layer).toLowerCase() === layer.handle.toLowerCase()
            ) ||
            !sameSection(t.section, idx) ||
            (op.bar !== undefined && t.bar !== undefined && t.bar !== op.bar)
        );
        if (op.type === 'loop') {
          // One loop per layer per bar, and harmony holds together: a new
          // loop replaces overlapping loops on this layer and — when it is
          // harmonic — on the section's other harmonic layers (the user's
          // newest hold leads; its mirrors are regenerated at lowering).
          const sectionBars = next.sections[idx].bars;
          const windowBars = Math.max(1, Math.floor(Number(op.params?.window_bars ?? 1)) || 1);
          const newBars = Math.max(
            1,
            Math.min(
              sectionBars,
              Math.floor(Number(op.params?.bars ?? Math.max(DEFAULT_LOOP_BARS, windowBars))) || 1
            )
          );
          const start = op.bar ?? Math.max(1, sectionBars - newBars + 1);
          const end = start + newBars - 1;
          const harmonicOp = harmonicIds.has(layer.id);
          next.treatments = next.treatments.filter((t) => {
            if (t.type !== 'loop' || !sameSection(t.section, idx)) return true;
            const other = layerById.get(String(t.layer).toLowerCase());
            if (!other) return true;
            const sameLayer = other.id === layer.id;
            if (!sameLayer && !(harmonicOp && harmonicIds.has(other.id))) return true;
            const otherBars = Math.max(
              1,
              Math.floor(Number(t.params?.bars ?? DEFAULT_LOOP_BARS)) || 1
            );
            const otherStart = t.bar ?? Math.max(1, sectionBars - otherBars + 1);
            const overlaps = otherStart <= end && start <= otherStart + otherBars - 1;
            if (overlaps && !sameLayer) {
              notes.push(
                `loop on ${other.id} in section ${idx + 1} replaced — harmonic layers hold ` +
                  `together and ${layer.id}'s loop leads now`
              );
            }
            return !overlaps;
          });
        }
        next.treatments.push({
          layer: layer.id,
          section: idx + 1,
          ...(op.bar !== undefined ? { bar: op.bar } : {}),
          type: op.type,
          ...(op.params ? { params: op.params } : {}),
        });
        applied += 1;
      }
    } else {
      notes.push(`unknown op "${String((op as { op?: unknown }).op)}"`);
    }
  }

  if (ops.length > 0 && applied === 0) {
    throw new Error(`edit applied nothing: ${notes.join('; ') || 'no valid ops'}`);
  }
  if ((next.fades ?? []).length === 0) delete next.fades;
  if (Object.keys(next.gains ?? {}).length === 0) delete next.gains;
  if ((next.treatments ?? []).length === 0) delete next.treatments;
  return { matrix: next, notes, applied };
}

// ---------------------------------------------------------------------------
// Locks + LLM redesign (brain-0.6.0, phase 4 of the 100% LLM program).
//
// LOCK is a GUARANTEE, not a preference: whatever the LLM returns, locked
// sections are mechanically REPAIRED from the parent baseline — shape
// (scene/bars/label) spliced back in place, column grid cells, fades, and
// treatments overwritten. Prompts also state the locks, but compliance is
// never left to the model (live 2026-08-06: Gemini moved a locked drop on
// both attempts of a redesign — reject-and-retry burned the whole edit;
// repair always succeeds). Per-layer gains are exempt (a mix trim is not an
// arrangement change). The only rejection left: the response has fewer
// sections than a locked index, so there is no position to splice into.
// ---------------------------------------------------------------------------

export interface LockEnforcement {
  matrix: ArrangementMatrix;
  notes: string[];
  rejected: boolean;
  rejection?: string;
}

const sectionSpanStart = (sections: MatrixSection[], idx: number): number => {
  let cursor = 0;
  for (let i = 0; i < idx; i++) cursor += sections[i].bars;
  return cursor;
};

export function enforceLocks(
  baseline: ArrangementMatrix,
  next: ArrangementMatrix,
  lockedSections: number[]
): LockEnforcement {
  const notes: string[] = [];
  // Mix trims and fades are verbal-edit state the redesign model never sees
  // (its output shape is sections + grid + treatments), so a response
  // carries none. They are NOT arrangement decisions — "hats down 3 dB"
  // must survive a remix that only rerolled the drop — so carry them from
  // the baseline: gains whole (per layer), fades per section wherever the
  // section kept its shape (same scene + bars at the same index). Locked
  // sections below still restore their own fades exactly.
  const carried = carryMixState(baseline, next, notes);
  if (lockedSections.length === 0) return { matrix: carried, notes, rejected: false };
  next = carried;

  const maxLocked = Math.max(...lockedSections);
  if (next.sections.length < maxLocked) {
    return {
      matrix: next,
      notes,
      rejected: true,
      rejection:
        `locked section ${maxLocked} does not exist in the response (only ` +
        `${next.sections.length} sections) — keep every locked section at its position`,
    };
  }

  // Decompose every grid row into per-section cell chunks (candidate spans),
  // repair/restore per locked section, then reassemble. Splicing chunks —
  // instead of offset math on the concatenated strings — keeps each unlocked
  // section's cells exactly where the model put them even when a locked
  // section's bar count had to be repaired.
  const sections = next.sections.map((s) => ({ ...s }));
  const layerIds = new Set([...Object.keys(next.grid), ...Object.keys(baseline.grid)]);
  const chunks = new Map<string, string[]>();
  for (const layerId of layerIds) {
    const row = next.grid[layerId] ?? '';
    const perSection: string[] = [];
    let cursor = 0;
    for (const s of sections) {
      perSection.push(row.slice(cursor, cursor + s.bars).padEnd(s.bars, '0'));
      cursor += s.bars;
    }
    chunks.set(layerId, perSection);
  }

  let fades = (next.fades ?? []).map((f) => ({ ...f }));
  let treatments = (next.treatments ?? []).map((t) => ({
    ...t,
    params: { ...(t.params ?? {}) },
  }));

  for (const oneBased of [...lockedSections].sort((a, b) => a - b)) {
    const idx = oneBased - 1;
    const base = baseline.sections[idx];
    if (!base) continue; // lock refers to a section the baseline lacks — ignore
    const cand = sections[idx];
    if (cand.scene !== base.scene || cand.bars !== base.bars) {
      sections[idx] = { ...base };
      notes.push(
        `locked section ${oneBased}: shape repaired back to "${base.label}" (${base.bars} bars)`
      );
    } else if (cand.label !== base.label) {
      sections[idx].label = base.label;
      notes.push(`locked section ${oneBased}: label restored to "${base.label}"`);
    }
    // Column cells always come from the baseline.
    const baseStart = sectionSpanStart(baseline.sections, idx);
    for (const layerId of layerIds) {
      const baseCells = (baseline.grid[layerId] ?? '')
        .slice(baseStart, baseStart + base.bars)
        .padEnd(base.bars, '0');
      const perSection = chunks.get(layerId);
      if (perSection && perSection[idx] !== baseCells) {
        perSection[idx] = baseCells;
        notes.push(`locked section ${oneBased}: ${layerId} column restored`);
      }
    }
    // …fades…
    const baseFades = (baseline.fades ?? []).filter((f) => f.section === oneBased);
    const candFades = fades.filter((f) => f.section === oneBased);
    if (JSON.stringify(candFades) !== JSON.stringify(baseFades)) {
      fades = [
        ...fades.filter((f) => f.section !== oneBased),
        ...baseFades.map((f) => ({ ...f })),
      ];
      notes.push(`locked section ${oneBased}: fades restored`);
    }
    // …and treatments.
    const inSection = (t: MatrixTreatment): boolean =>
      typeof t.section === 'number'
        ? t.section === oneBased
        : String(t.section).trim().toLowerCase() === base.label.toLowerCase();
    const baseTreat = (baseline.treatments ?? []).filter(inSection);
    const candTreat = treatments.filter(inSection);
    if (JSON.stringify(candTreat) !== JSON.stringify(baseTreat)) {
      treatments = [
        ...treatments.filter((t) => !inSection(t)),
        ...baseTreat.map((t) => ({ ...t, params: { ...(t.params ?? {}) } })),
      ];
      notes.push(`locked section ${oneBased}: treatments restored`);
    }
  }

  const out: ArrangementMatrix = {
    sections,
    grid: Object.fromEntries(
      [...chunks.entries()].map(([layerId, perSection]) => [layerId, perSection.join('')])
    ),
    ...(next.gains ? { gains: { ...next.gains } } : {}),
  };
  if (fades.length > 0) out.fades = fades;
  if (treatments.length > 0) out.treatments = treatments;
  return { matrix: out, notes, rejected: false };
}

function carryMixState(
  baseline: ArrangementMatrix,
  next: ArrangementMatrix,
  notes: string[]
): ArrangementMatrix {
  const out: ArrangementMatrix = { ...next };
  const baseGains = baseline.gains ?? {};
  if (Object.keys(baseGains).length > 0 && !(next.gains && Object.keys(next.gains).length > 0)) {
    out.gains = { ...baseGains };
    notes.push(`mix trims carried from the parent (${Object.keys(baseGains).length} layers)`);
  }
  const baseFades = baseline.fades ?? [];
  if (baseFades.length > 0) {
    const have = new Set((next.fades ?? []).map((f) => f.section));
    const carriedFades: MatrixFade[] = [];
    for (const fade of baseFades) {
      const idx = fade.section - 1;
      const base = baseline.sections[idx];
      const cand = next.sections[idx];
      if (!base || !cand || have.has(fade.section)) continue;
      if (cand.scene !== base.scene || cand.bars !== base.bars) continue;
      carriedFades.push({ ...fade });
    }
    if (carriedFades.length > 0) {
      out.fades = [...(next.fades ?? []), ...carriedFades];
      notes.push(`fades carried from the parent (${carriedFades.length})`);
    }
  }
  return out;
}

/**
 * Which of `sections` (1-based) came back from a redesign IDENTICAL to the
 * baseline — same shape, same cells for every layer, same fades and
 * treatments. The gateway asks this about the sections the user marked BAD:
 * a "remix" that returns the rejected section unchanged is not a remix, and
 * the model gets one more try with the exact complaint.
 */
export function unchangedSections(
  baseline: ArrangementMatrix,
  next: ArrangementMatrix,
  sections: number[]
): number[] {
  const out: number[] = [];
  const layerIds = new Set([...Object.keys(next.grid), ...Object.keys(baseline.grid)]);
  for (const oneBased of sections) {
    const idx = oneBased - 1;
    const base = baseline.sections[idx];
    const cand = next.sections[idx];
    if (!base || !cand) continue;
    if (cand.scene !== base.scene || cand.bars !== base.bars) continue;
    const baseStart = sectionSpanStart(baseline.sections, idx);
    const candStart = sectionSpanStart(next.sections, idx);
    let same = true;
    for (const layerId of layerIds) {
      const a = (baseline.grid[layerId] ?? '').slice(baseStart, baseStart + base.bars).padEnd(base.bars, '0');
      const b = (next.grid[layerId] ?? '').slice(candStart, candStart + cand.bars).padEnd(cand.bars, '0');
      if (a !== b) {
        same = false;
        break;
      }
    }
    if (!same) continue;
    const inSection = (t: MatrixTreatment): boolean =>
      typeof t.section === 'number'
        ? t.section === oneBased
        : String(t.section).trim().toLowerCase() === base.label.toLowerCase();
    const sortKey = (t: MatrixTreatment): string => JSON.stringify([t.layer, t.bar ?? 0, t.type, t.params ?? {}]);
    const baseTreat = (baseline.treatments ?? []).filter(inSection).map(sortKey).sort();
    const candTreat = (next.treatments ?? []).filter(inSection).map(sortKey).sort();
    if (JSON.stringify(baseTreat) !== JSON.stringify(candTreat)) continue;
    const fadeKey = (f: MatrixFade): string => JSON.stringify([f.layer, f.fade, f.beats]);
    const baseFades = (baseline.fades ?? []).filter((f) => f.section === oneBased).map(fadeKey).sort();
    const candFades = (next.fades ?? []).filter((f) => f.section === oneBased).map(fadeKey).sort();
    if (JSON.stringify(baseFades) !== JSON.stringify(candFades)) continue;
    out.push(oneBased);
  }
  return out;
}

export interface RedesignPromptOpts {
  style?: string;
  /** Theme brief (brain-0.18.0) — same block as the matrix prompt. */
  brief?: NormalizedBrief | null;
  /** Human feedback lines ("user said: …", "user marked 'drop' BAD"). */
  feedback?: string[];
  lockedSections?: number[];
  /** Sections the user explicitly rejected — prioritize changing these. */
  rerollSections?: number[];
  instruction?: string;
}

/** Full-redesign prompt: current state + constraints → a complete new matrix. */
export function buildRedesignPrompt(
  manifest: BundleManifest,
  matrix: ArrangementMatrix,
  opts: RedesignPromptOpts
): string {
  const base = buildMatrixPrompt(manifest, { style: opts.style, brief: opts.brief ?? null });
  const lines: string[] = [base.prompt];
  lines.push('');
  const { layers, sceneKeys } = base;
  const sceneNameById = new Map(manifest.scenes.map((s) => [s.scene_id, s.name]));
  const promptHandles = assignSectionHandles(
    manifest,
    matrix.sections.map((s) => sceneKeys[s.scene] ?? s.scene)
  );
  lines.push('THIS IS A REDESIGN of an existing arrangement. Current state:');
  matrix.sections.forEach((s, i) => {
    const sceneName =
      s.scene_name ?? sceneNameById.get(sceneKeys[s.scene] ?? s.scene) ?? s.scene;
    lines.push(
      `  ${s.handle ?? promptHandles[i]} (section ${i + 1}): "${s.label}" — ` +
        `scene "${sceneName}", bars=${s.bars}`
    );
  });
  lines.push('Per-layer per-section state (1 full, 0 silent, ~ partial, - other scene):');
  for (const layer of layers) {
    let cursor = 0;
    const states: string[] = [];
    for (const s of matrix.sections) {
      const sceneId =
        (Object.entries(sceneKeys).find(([k]) => k === s.scene)?.[1] ?? s.scene);
      const cells = (matrix.grid[layer.id] ?? '').slice(cursor, cursor + s.bars);
      cursor += s.bars;
      if (sceneId !== layer.sceneId) states.push('-');
      else if (!cells.includes('1')) states.push('0');
      else if (!cells.includes('0') && cells.length === s.bars) states.push('1');
      else states.push('~');
    }
    lines.push(`  ${layer.id} ${layer.handle}: ${states.join(' ')}`);
  }
  if ((matrix.treatments ?? []).length > 0) {
    lines.push(
      'Current treatments: ' +
        (matrix.treatments ?? [])
          .map(
            (t) =>
              `${t.layer} s${String(t.section)}${t.type === 'loop' && t.bar !== undefined ? ` b${t.bar}` : ''} ${t.type}${loopDetail(t)}`
          )
          .join(', ')
    );
  }
  const transitionLines = transitionsStateLines(matrix, sceneKeys, promptHandles);
  if (transitionLines.length > 0) {
    lines.push('');
    lines.push(...transitionLines);
  }
  if ((opts.lockedSections ?? []).length > 0) {
    lines.push('');
    lines.push(
      `LOCKED SECTIONS: ${opts.lockedSections!.join(', ')}. These are frozen — ` +
        'their exact content is restored automatically after your response, so ' +
        'do NOT redesign them. Keep the SAME total number of sections in the ' +
        'same order (change only the content of non-locked sections); anything ' +
        'you write inside a locked section is discarded.'
    );
  }
  if ((opts.rerollSections ?? []).length > 0) {
    lines.push(
      `REDESIGN PRIORITY: the user rejected section(s) ${opts.rerollSections!.join(', ')} — ` +
        'change those substantially; keep what works elsewhere.'
    );
  }
  if ((opts.feedback ?? []).length > 0) {
    lines.push('');
    lines.push('FEEDBACK so far:');
    for (const line of opts.feedback!) lines.push(`  - ${line}`);
  }
  if (opts.instruction) {
    lines.push('');
    lines.push(`USER INSTRUCTION for this redesign: ${opts.instruction}`);
  }
  lines.push('');
  lines.push('Return the SAME strict JSON shape as above (sections + grid + treatments).');
  return lines.join('\n');
}

/**
 * Duel apply (brain-0.16.0): write a section's WINNING lanes back into the
 * matrix — the inverse of the grid→lanes run-splitter in lowerMatrix — so
 * edit/remix/refresh, which re-lower from plan.matrix, keep the winner
 * instead of silently reverting it. Grid rows for the tile's scene layers
 * become '1' on [enter_bar, exit_bar) of each lane and '0' elsewhere within
 * the tile; the tile's matrix treatments and fade overrides are replaced by
 * the recipe's (mapped back to layer ids). Pure; other tiles untouched.
 * Returns null when the tile or a lane's layer cannot be resolved — the
 * caller then records matrix_patched:false rather than half-patching.
 */
export function patchMatrixSection(
  matrix: ArrangementMatrix,
  tileIndex: number,
  section: {
    scene_id: string;
    length_bars: number;
    lanes: Array<{ stem_ref: string; enter_bar: number; exit_bar?: number }>;
    treatments?: Array<{ stem_ref: string; bar: number; type: string; params?: TreatmentParams }>;
  },
  layers: MatrixLayerInfo[]
): ArrangementMatrix | null {
  const sections = matrix.sections ?? [];
  const tile = sections[tileIndex];
  if (!tile) return null;
  const bars = Math.floor(Number(tile.bars));
  if (!Number.isFinite(bars) || bars <= 0 || bars !== section.length_bars) return null;
  let startBar = 1;
  for (let i = 0; i < tileIndex; i++) startBar += Math.floor(Number(sections[i].bars));
  const layerByRef = new Map(layers.map((l) => [l.stemRef, l]));
  const grid: Record<string, string> = { ...matrix.grid };
  const rows = new Map<string, string[]>();
  for (const layer of layers) {
    if (layer.sceneId !== section.scene_id) continue;
    const cells = (grid[layer.id] ?? '').split('');
    while (cells.length < startBar - 1 + bars) cells.push('0');
    for (let b = 0; b < bars; b++) cells[startBar - 1 + b] = '0';
    rows.set(layer.id, cells);
  }
  for (const lane of section.lanes) {
    const layer = layerByRef.get(lane.stem_ref);
    if (!layer) return null;
    const cells = rows.get(layer.id);
    if (!cells) return null;
    const enter = Math.max(1, Math.floor(lane.enter_bar));
    const exit = lane.exit_bar === undefined ? bars + 1 : Math.min(bars + 1, Math.floor(lane.exit_bar));
    for (let b = enter; b < exit; b++) cells[startBar - 1 + (b - 1)] = '1';
  }
  for (const [id, cells] of rows) grid[id] = cells.join('');
  const sectionNo = tileIndex + 1;
  const isThisTile = (ref: number | string): boolean =>
    ref === sectionNo || String(ref) === String(sectionNo) || String(ref) === String(tile.label);
  const treatments = (matrix.treatments ?? []).filter((t) => !isThisTile(t.section));
  for (const t of section.treatments ?? []) {
    const layer = layerByRef.get(t.stem_ref);
    if (!layer || !TREATMENT_TYPES.has(t.type as TreatmentType)) continue; // seam-planned overlays live on blends
    // Harmonic-hold mirrors are regenerated from the authored loop at lowering.
    if (t.type === 'loop' && typeof t.params?.follows === 'string') continue;
    treatments.push({
      layer: layer.id,
      section: sectionNo,
      bar: t.bar,
      type: t.type as TreatmentType,
      ...(t.params ? { params: t.params } : {}),
    });
  }
  const fades = (matrix.fades ?? []).filter((f) => !isThisTile(f.section));
  return {
    ...matrix,
    grid,
    ...(treatments.length > 0 ? { treatments } : {}),
    ...(fades.length > 0 ? { fades } : {}),
  };
}
