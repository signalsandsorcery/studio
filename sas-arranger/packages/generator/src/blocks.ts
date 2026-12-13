/**
 * Stages D + E — per-block layer roster (mute matrix) and lane construction.
 *
 * Entry modes are the audible variation dimension, chosen per block by the
 * seeded RNG and REROLLABLE at any block length:
 *   all_in     — everything from bar 1 (drops/choruses)
 *   ladder     — additive bucket build across passes (needs repeats > 1)
 *   half_entry — late buckets enter at the block midpoint (audible even at
 *                repeats = 1 — the fix for single-pass rerolls)
 *   thin       — all_in minus one seeded color layer
 *
 * Emitted lane shape stays arrangement/0-compatible; `exit_bar` and
 * `fade_out_beats` are additive fields the compiler §E extension understands.
 */
import type { SceneProfile } from './profile';
import type { Rng } from './rng';
import type { FormRole } from './templates';
import { hasOpinion, weightFor, type PriorContext } from './priors';
import { isAccentStamp } from './rhythm';
import { bucketForRole, normalizeRole } from './theory';

export const ENTRY_MODES = ['all_in', 'ladder', 'half_entry', 'thin'] as const;
export type EntryMode = (typeof ENTRY_MODES)[number];

export interface GeneratedLane {
  stem_ref: string;
  enter_bar: number;
  fade_in_beats: number;
  exit_bar?: number;
  fade_out_beats?: number;
}

const EXCLUDED_ROLES: Record<FormRole, Set<string>> = {
  // 'vocals' (brain-0.15.0): the sung topline doesn't open the record — it
  // arrives once the bed is established.
  intro: new Set(['kicks', 'snares', '808s', 'bass', 'drums', 'vocals']),
  build: new Set(['lead', 'vocals']),
  drop: new Set(),
  breakdown: new Set(['kicks', 'snares', '808s', 'bass', 'drums']),
  verse: new Set(['lead']),
  chorus: new Set(),
  theme: new Set(['kicks', 'snares']),
  swell: new Set(),
  outro: new Set(['kicks', 'snares', 'drums', '808s']),
};

const FADE_IN_BEATS = 4;
const OUTRO_FADE_BEATS = 8;

export interface SectionPlan {
  lanes: GeneratedLane[];
  entryMode: EntryMode;
  roster: string[]; // stem_ref ids that play
}

export interface HandoffBlendLane {
  stem_ref: string;
  direction: 'in' | 'out' | 'hold';
  /**
   * Seam announcement on a held lane's FINAL bar (brain-0.3.0):
   *   stutter_roll — a half-beat slice of this lane rolled across the last
   *                  bar with a crescendo into the downbeat (the audio-domain
   *                  drum fill); applied to drum-family holds.
   *   gap          — the lane pulls out for the last half bar (silence slam
   *                  into the change); applied when no drums are held.
   */
  fill?: 'stutter_roll' | 'gap';
}

const FILL_ROLL_FAMILIES = new Set(['kicks', 'snares', 'drums', 'perc']);

/**
 * Layer-handoff seam (shared by the template brain and the LLM-matrix path —
 * ONE implementation so seams can't drift): outgoing groove+bass still alive
 * at the section's end 'hold' at full level to the bar line; outgoing color
 * fades 'out'; the incoming section's bar-1 color fades 'in'; the incoming
 * rhythm section arrives AT the downbeat (never inside the blend). The seam
 * announces itself (Steve, 2026-08-06: "needs a drum fill or something to
 * indicate a change is about to happen"): held drum lanes stutter-roll their
 * final bar; a drumless hold set gaps its last half bar instead.
 */
export function buildHandoffBlendLanes(
  outgoingLanes: GeneratedLane[],
  incomingLanes: GeneratedLane[],
  roleByRef: Map<string, string | null>,
  opts?: {
    /**
     * True when the outgoing section's final bar already carries an authored
     * treatment (LLM/verbal fill, sweep, tape stop …) — the seam is announced,
     * so the automatic fill must not stack on top.
     */
    suppressFill?: boolean;
    /**
     * FILL stems (layer_kind:'fill') among the holds — they hold fine (their
     * tail IS a natural announcement into the change) but must never be
     * stutter-roll carved (mostly-silent source).
     */
    fillKindRefs?: ReadonlySet<string>;
    /**
     * Gate 0.75's SCORED recipe (hybrid AI seam): the generated bed is the
     * ONLY non-percussion voice in the blend — real drums (bucket 0) hold
     * with their fills, and bass + color lanes are omitted entirely (no
     * hold, no crossfades; the bed owns the low end and the harmony).
     */
    hybridBed?: boolean;
  }
): HandoffBlendLane[] {
  const hybrid = opts?.hybridBed === true;
  const groove = (ref: string): boolean =>
    hybrid ? bucketForRole(roleByRef.get(ref)) === 0 : bucketForRole(roleByRef.get(ref)) <= 1;
  const aliveAtEnd = outgoingLanes.filter((l) => l.exit_bar === undefined);
  const holdRefs = aliveAtEnd.filter((l) => groove(l.stem_ref)).map((l) => l.stem_ref);
  const outRefs = hybrid
    ? []
    : aliveAtEnd.filter((l) => !groove(l.stem_ref)).map((l) => l.stem_ref);
  const inRefs = hybrid
    ? []
    : incomingLanes.filter((l) => l.enter_bar === 1 && !groove(l.stem_ref)).map((l) => l.stem_ref);
  const rollable = (ref: string): boolean =>
    FILL_ROLL_FAMILIES.has(normalizeRole(roleByRef.get(ref)) ?? '') &&
    opts?.fillKindRefs?.has(ref) !== true;
  const anyDrums = holdRefs.some(rollable);
  const suppress = opts?.suppressFill === true;
  const lanes: HandoffBlendLane[] = [
    ...holdRefs.map((ref) => {
      const lane: HandoffBlendLane = { stem_ref: ref, direction: 'hold' };
      if (!suppress) {
        if (anyDrums && rollable(ref)) lane.fill = 'stutter_roll';
        else if (!anyDrums && !hybrid) lane.fill = 'gap'; // the bed IS the gap-filler
      }
      return lane;
    }),
    ...outRefs.map((ref) => ({ stem_ref: ref, direction: 'out' as const })),
    ...inRefs.map((ref) => ({ stem_ref: ref, direction: 'in' as const })),
  ];
  if (lanes.length > 0) return lanes;
  // Floor (brain-0.15.1): a seam must never be an EMPTY block. The matrix
  // can exit every outgoing lane before the seam (a one-bar gap into a
  // breakdown, brostep 2026-08-28); the hybrid recipe then holds nothing,
  // and the bed it counted on is refused downstream precisely because the
  // outgoing edge bar is silent — the blend rendered as an empty mix and the
  // whole draft failed. Fall back to the incoming section's bar-1 lanes
  // fading in over the blend ("the next section swells in"): non-groove
  // first so the rhythm section still lands ON the downbeat where it can;
  // groove only when the incoming section has nothing else at bar 1.
  const atDownbeat = incomingLanes.filter((l) => l.enter_bar === 1).map((l) => l.stem_ref);
  const color = atDownbeat.filter((ref) => bucketForRole(roleByRef.get(ref)) > 0);
  return (color.length > 0 ? color : atDownbeat).map((ref) => ({
    stem_ref: ref,
    direction: 'in' as const,
  }));
}

/**
 * Seam hits (2026-08-08, Steve's ask): "more drum fills before transitioning
 * AND crash cymbals on beat one of transitions … thick echo and reverb on
 * those hits." Deterministic picks from REAL layers only:
 *   fillRef  — the best fill lane still alive at the outgoing section's end
 *              (snares > drums > kicks > perc > hats) → fill_roll16 on the
 *              final bar, escalating into the blend's own stutter_roll.
 *   crashRef — a cymbals-family layer (incoming scene first, else outgoing)
 *              → crash_wash on the arrival downbeat (reverb + echo taps).
 * Either is undefined when no suitable real layer exists — nothing synthetic.
 */
export function planSeamHits(
  outgoingLanes: GeneratedLane[],
  incomingRefs: string[],
  roleByRef: Map<string, string | null>,
  fillKindRefs?: ReadonlySet<string>,
  /**
   * Rhythm strengths (brain-0.20.0): within a family the STRONGEST stamped
   * layer is picked (the beat loop that carries the groove rolls into the
   * change). Absent ⇒ first in lane order, byte-identical.
   */
  strengthByRef?: ReadonlyMap<string, number>
): { fillRef?: string; crashRef?: string; stabRef?: string } {
  // FILL stems (layer_kind:'fill') are mostly silence — carving one into a
  // fill_roll would slice nothing (or garbage) AND replace its lane. They
  // announce boundaries by simply playing; exclude them from every pick.
  const isFillStem = (ref: string): boolean => fillKindRefs?.has(ref) === true;
  const aliveAtEnd = outgoingLanes
    .filter((l) => l.exit_bar === undefined)
    .map((l) => l.stem_ref)
    .filter((ref) => !isFillStem(ref));
  const eligibleIncoming = incomingRefs.filter((ref) => !isFillStem(ref));
  const family = (ref: string): string | null => normalizeRole(roleByRef.get(ref));
  const pick = (families: string[], pool: string[]): string | undefined => {
    for (const f of families) {
      const hits = pool.filter((r) => family(r) === f);
      if (hits.length === 0) continue;
      if (!strengthByRef) return hits[0];
      return hits.reduce(
        (best, r) => ((strengthByRef.get(r) ?? 0) > (strengthByRef.get(best) ?? 0) ? r : best),
        hits[0]
      );
    }
    return undefined;
  };
  return {
    fillRef: pick(['snares', 'drums', 'kicks', 'perc', 'hats'], aliveAtEnd),
    crashRef: pick(['cymbals'], eligibleIncoming) ?? pick(['cymbals'], aliveAtEnd),
    // Dub impact stab (Steve, 2026-08-08): sections open on their tonic, so
    // a harmonic layer's bar-1 downbeat slice is a tonally SAFE hit — crop
    // it, land it on the arrival downbeat, wash it in reverb + delay taps
    // (dub techno / dub reggae). Preference: stab-like families first.
    stabRef: pick(
      ['chords', 'keys', 'plucked', 'strings', 'bells', 'brass', 'leads', 'arps'],
      eligibleIncoming
    ),
  };
}

/**
 * Refs of the profile's FILL stems (layer_kind:'fill', brain-0.15.0) — the
 * tail-only punctuation lanes every groove-semantic path must special-case:
 * exempt from role exclusions, never thin-dropped, never a seam-roll source,
 * entered boundary-leaning instead of by bucket.
 */
/**
 * Refs of the profile's downbeat ACCENT stems (brain-0.20.0): generic-role
 * loops the waveform called fx_accent — one hit on the loop's downbeat, then
 * space. Arrival-leaning (the mirror of fills): the first loop pass of a
 * section, every pass at drop/chorus/swell (D-009).
 */
export function accentRefsFor(profile: SceneProfile, refBySha: Map<string, string>): Set<string> {
  const accents = new Set<string>();
  for (const stem of profile.stems) {
    if (!isAccentStamp(stem.rhythm_stamp)) continue;
    const ref = refBySha.get(stem.content_hash);
    if (ref) accents.add(ref);
  }
  return accents;
}

export function fillRefsFor(profile: SceneProfile, refBySha: Map<string, string>): Set<string> {
  const fills = new Set<string>();
  for (const stem of profile.stems) {
    if (stem.layer_kind !== 'fill') continue;
    const ref = refBySha.get(stem.content_hash);
    if (ref) fills.add(ref);
  }
  return fills;
}

/** Refs allowed by the form-role's exclusion rules (ref id = lookup key). */
export function rosterFor(
  profile: SceneProfile,
  formRole: FormRole,
  refBySha: Map<string, string>
): string[] {
  // LLM-matrix contracts may carry free-text section labels — an unknown
  // label means "no exclusions", never a crash on remix rerolls.
  const excluded = EXCLUDED_ROLES[formRole] ?? new Set<string>();
  const roster: string[] = [];
  for (const stem of profile.stems) {
    // Roles arrive RAW from the manifest ('kick', 'snare-standard') —
    // exclusion sets speak canonical family tokens. FILL stems are exempt:
    // their kit-piece role is the borrowed SOUND, not their job, and a fill
    // approaching a boundary is welcome even where snares are excluded.
    const family = normalizeRole(stem.role);
    if (family && excluded.has(family) && stem.layer_kind !== 'fill') continue;
    const ref = refBySha.get(stem.content_hash);
    if (ref) roster.push(ref);
  }
  return roster;
}

function entryModeFor(
  formRole: FormRole,
  repeats: number,
  rng: Rng,
  blockId: string,
  epoch: number | string,
  excludeMode: EntryMode | null,
  forceMode: EntryMode | null = null,
  prior?: PriorContext,
  policy?: SectionPolicy
): EntryMode {
  // Duel one-knob challenger (brain-0.16.0): the caller names the mode.
  if (forceMode) return forceMode;
  const isPeak = formRole === 'drop' || formRole === 'chorus' || formRole === 'swell';
  // Peak policy (brain-0.17.0): peaks never thin or stagger, reroll or not.
  if (isPeak && policy?.peakAllIn) return 'all_in';
  const pool = ENTRY_MODES.filter((mode) => (repeats > 1 ? true : mode !== 'ladder'));
  // Duel priors (P3): when Steve's picks say something about entries for
  // this form role, the peak hard-code yields to a weighted draw — on the
  // SAME path, so nothing else in the stream moves.
  if (prior && hasOpinion(prior.priors, 'entry', formRole, prior.prevFormRole)) {
    return rng.weightedPick(
      pool,
      excludeMode,
      (mode) => weightFor(prior.priors, 'entry', formRole, prior.prevFormRole, mode),
      'entry', blockId, epoch
    );
  }
  // Peaks slam in; everything else draws a seeded mode (ladder only earns a
  // slot when there are multiple passes to build across).
  if ((formRole === 'drop' || formRole === 'chorus' || formRole === 'swell') && excludeMode === null) {
    return 'all_in';
  }
  return rng.pick(pool, excludeMode, 'entry', blockId, epoch);
}

/**
 * Run-scoped rotation cursor for alt groups: groupId → the ref that owned the
 * PREVIOUS section. Passing one across a whole arrangement makes successive
 * sections alternate members (the point of alternatives); omitting it keeps
 * each block's pick independent, which is what a single-block reroll wants.
 */
export interface AltRotationState {
  lastByGroup: Map<string, string>;
}

/**
 * Drop every alt-group member outside ONE unit from the roster. Members are
 * the SAME part done differently — stacking them is exactly what the
 * grouping forbids; members sharing an order form a UNIT that survives (or
 * drops) together. The surviving unit is drawn with the seeded "avoid the
 * previous pick" rotation (the asset-palette pattern) so the part returns
 * CHANGED next section.
 */
function pickOneAlternativePerGroup(
  roster: string[],
  profile: SceneProfile,
  refBySha: Map<string, string>,
  rng: Rng,
  blockId: string,
  epoch: number | string,
  rotation?: AltRotationState,
  unitSalt?: string,
  prior?: PriorContext
): string[] {
  const altByRef = new Map<string, { groupId: string; order: number }>();
  for (const stem of profile.stems) {
    if (!stem.alt_group_id) continue;
    const ref = refBySha.get(stem.content_hash);
    if (ref) {
      altByRef.set(ref, { groupId: stem.alt_group_id, order: stem.alt_group_order ?? 0 });
    }
  }
  if (altByRef.size === 0) return roster;

  const byGroup = new Map<string, string[]>();
  for (const ref of roster) {
    const meta = altByRef.get(ref);
    if (!meta) continue;
    const list = byGroup.get(meta.groupId) ?? [];
    list.push(ref);
    byGroup.set(meta.groupId, list);
  }

  const dropped = new Set<string>();
  for (const [groupId, refs] of byGroup) {
    if (refs.length < 2) continue;
    const ordered = [...refs].sort(
      (a, b) => (altByRef.get(a)!.order - altByRef.get(b)!.order) || a.localeCompare(b)
    );
    // UNITS (brain-0.14.0): members sharing an alt_group_order sound
    // TOGETHER as one alternative (a multi-sound drum fill) — the draw is
    // between DISTINCT orders, each represented by its first ref. Unique
    // orders (every pre-unit group) make representatives === ordered, so the
    // rng call sequence and output stay byte-identical.
    const representatives: string[] = [];
    const repOrder = new Map<string, number>();
    for (const ref of ordered) {
      const order = altByRef.get(ref)!.order;
      const last = representatives[representatives.length - 1];
      if (last === undefined || repOrder.get(last) !== order) {
        representatives.push(ref);
        repOrder.set(ref, order);
      }
    }
    if (representatives.length < 2) continue; // a single unit — nothing to alternate
    const previous = rotation?.lastByGroup.get(groupId) ?? null;
    const unitCtx = `${profile.sceneId}/${groupId}`;
    const opinionated = prior ? hasOpinion(prior.priors, 'unit', unitCtx, prior.prevFormRole) : false;
    // Duel priors (P3): a unit Steve keeps picking (s ≥ 1 over ≥ 3 games)
    // is no longer rotated away from — alternating would fight him.
    const favourite = opinionated
      ? representatives.find((ref) => {
          const cell = prior!.priors.unit?.[`${unitCtx}|after:${prior!.prevFormRole ?? ''}`]?.[String(repOrder.get(ref))]
            ?? prior!.priors.unit?.[unitCtx]?.[String(repOrder.get(ref))];
          return cell !== undefined && cell.s >= 1 && cell.n >= 3;
        }) ?? null
      : null;
    const exclude = previous !== null && representatives.includes(previous) && previous !== favourite ? previous : null;
    // A duel 'units' challenger salts the path so the draw lands on a
    // DIFFERENT unit while every other decision keeps its stream.
    const path: Array<string | number> = ['altgroup', blockId, epoch, groupId, ...(unitSalt !== undefined ? [unitSalt] : [])];
    const owner = opinionated
      ? rng.weightedPick(
          representatives,
          exclude,
          (ref) => weightFor(prior!.priors, 'unit', unitCtx, prior!.prevFormRole, String(repOrder.get(ref))),
          ...path
        )
      : rng.pick(representatives, exclude, ...path);
    rotation?.lastByGroup.set(groupId, owner);
    const ownerOrder = repOrder.get(owner)!;
    for (const ref of ordered) {
      if (altByRef.get(ref)!.order !== ownerOrder) dropped.add(ref);
    }
  }
  return dropped.size > 0 ? roster.filter((ref) => !dropped.has(ref)) : roster;
}

/**
 * Duel challenger controls (brain-0.16.0) — every field optional; absent =
 * today's behaviour, byte for byte. `roster` replaces the form-role roster
 * (a matrix-authored section keeps the layers the LLM chose), `forceMode`
 * names the entry mode, `unitSalt` re-deals ONLY the alt-unit draw.
 */
export interface DuelControls {
  forceMode?: EntryMode | null;
  unitSalt?: string;
  roster?: string[];
}

/**
 * Peak policy (brain-0.17.0): a peak section (drop/chorus/swell) always
 * slams in -- `all_in`, never thinned -- even on a remix reroll, whose
 * variety then comes from re-dealing the alternative units instead.
 * Opt-in so library callers keep byte-identical output; cli.ts turns it on.
 */
export interface SectionPolicy {
  peakAllIn?: boolean;
}

export function buildSectionLanes(
  profile: SceneProfile,
  formRole: FormRole,
  lengthBars: number,
  refBySha: Map<string, string>,
  roleByRef: Map<string, string | null>,
  rng: Rng,
  blockId: string,
  epoch: number | string,
  excludeMode: EntryMode | null = null,
  altRotation?: AltRotationState,
  duel?: DuelControls,
  prior?: PriorContext,
  policy?: SectionPolicy
): SectionPlan {
  const bars = profile.bars;
  const repeats = Math.max(1, Math.floor(lengthBars / bars));
  const fillRefs = fillRefsFor(profile, refBySha);
  const accentRefs = accentRefsFor(profile, refBySha);
  let roster = duel?.roster ? [...duel.roster] : rosterFor(profile, formRole, refBySha);
  // Alternatives collapse to one member BEFORE the thin-drop, so a group
  // never occupies two of the section's layer slots.
  roster = pickOneAlternativePerGroup(
    roster, profile, refBySha, rng, blockId, epoch, altRotation, duel?.unitSalt, prior
  );
  const entryMode = entryModeFor(
    formRole, repeats, rng, blockId, epoch, excludeMode, duel?.forceMode ?? null, prior, policy
  );

  if (entryMode === 'thin' && roster.length > 2) {
    // Drop one seeded color/harmonic layer (never the groove foundation,
    // never a fill — punctuation isn't a texture slot — and the VOICE only
    // as a last resort: the sung topline is the focal element).
    const droppable = roster.filter(
      (ref) => bucketForRole(roleByRef.get(ref)) >= 2 && !fillRefs.has(ref)
    );
    const nonVoice = droppable.filter((ref) => normalizeRole(roleByRef.get(ref)) !== 'vocals');
    const pool = nonVoice.length > 0 ? nonVoice : droppable;
    if (pool.length > 0) {
      const dropped = rng.pick(pool, null, 'thin', blockId, epoch);
      roster = roster.filter((ref) => ref !== dropped);
    }
  }

  // Boundary-leaning fills: peaks keep the live-app behavior (the fill
  // answers EVERY loop pass); everywhere else the fill lane enters on the
  // section's FINAL loop repeat — one fill, right before the change.
  const highEnergy = formRole === 'drop' || formRole === 'chorus' || formRole === 'swell';
  const finalRepeatBar = (repeats - 1) * bars + 1;

  const halfBar = Math.floor(lengthBars / 2) + 1;
  const lanes: GeneratedLane[] = roster.map((ref, i) => {
    if (fillRefs.has(ref)) {
      // No fade: the stem is silent until its tail — fading would eat the
      // fill itself when the enter bar IS the tail.
      return {
        stem_ref: ref,
        enter_bar: highEnergy || repeats <= 1 ? 1 : finalRepeatBar,
        fade_in_beats: 0,
      };
    }
    if (accentRefs.has(ref)) {
      // Downbeat accent (brain-0.20.0): its hit IS bar 1 of the pass, so no
      // fade; peaks hear it every pass, elsewhere only the arrival pass.
      const lane: GeneratedLane = { stem_ref: ref, enter_bar: 1, fade_in_beats: 0 };
      if (!highEnergy && repeats > 1) lane.exit_bar = bars + 1;
      return lane;
    }
    const bucket = bucketForRole(roleByRef.get(ref));
    const isVoice = normalizeRole(roleByRef.get(ref)) === 'vocals';
    let enterBar = 1;
    if (entryMode === 'ladder' && repeats > 1) {
      const enterPass = Math.floor((bucket * repeats) / 4);
      enterBar = enterPass * bars + 1;
    } else if (entryMode === 'half_entry' && lengthBars >= 2) {
      // Groove + bass hold the floor; harmonic/color arrive at the midpoint.
      enterBar = bucket >= 2 ? halfBar : 1;
      // Seeded exception: one late layer may flip early for variety.
      if (bucket >= 2 && rng.float('flip', blockId, epoch, i) < 0.25) enterBar = 1;
    }
    // The VOICE enters on a phrase start, never mid-loop: snap a late entry
    // up to the next loop-repeat boundary (clamped to the final repeat).
    if (isVoice && enterBar > 1) {
      const snapped = (Math.ceil((enterBar - 1) / bars)) * bars + 1;
      enterBar = Math.min(snapped, finalRepeatBar);
    }
    const lane: GeneratedLane = {
      stem_ref: ref,
      enter_bar: enterBar,
      fade_in_beats: enterBar > 1 ? FADE_IN_BEATS : 0,
    };
    if (formRole === 'outro') {
      lane.fade_out_beats = OUTRO_FADE_BEATS;
      // Groove layers bow out at the midpoint; the rest ride to the end.
      if (bucket <= 1 && lengthBars >= 4) lane.exit_bar = halfBar;
    }
    return lane;
  });

  return { lanes, entryMode, roster };
}
