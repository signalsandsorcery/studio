/**
 * Stages B–F — the generation orchestrator: manifest → arrangement contract.
 * Deterministic given (manifest, seed); every choice draws from the path RNG.
 */
import type { RhythmStamp, StemSidecar } from '@signalsandsorcery/arranger-contract';

import type { BundleManifest, ManifestStem } from './manifest';
import { profileBundle, type SceneProfile } from './profile';
import type { Priors } from './priors';
import { makeRng, type Rng } from './rng';
import {
  buildHandoffBlendLanes,
  buildSectionLanes,
  planSeamHits,
  type AltRotationState,
  type GeneratedLane,
} from './blocks';
import { scoreTemplate, TEMPLATES, type FormRole, type FormTemplate } from './templates';
import { assignLayerHandles, assignSectionHandles } from './labels';
import { buildAssetPalette, pickPaletteVariant, type AssetKind, type AssetPalette } from './assets';
import { pushedRole, rhythmStampsByRef, rhythmStrengths } from './rhythm';
import { bucketForRole, keyRelationship, lufsTargetForRole } from './theory';
import {
  ACCENT_MAX_SECTIONS,
  briefPlanNode,
  briefViolations,
  type NormalizedBrief,
} from './brief';

export const BRAIN_VERSION = 'brain-0.24.0';
const BLEND_BARS = 4;
const MAX_TOTAL_BARS = 160;

interface StemRefEntry {
  content_hash: string;
  scene_id: string;
  track_id: string;
  role: string | null;
  family: string | null;
  /** Friendly unique handle (kick1, bass2 …) shared by every surface. */
  name: string | null;
  /** Original track display name (secondary detail). */
  source_name: string | null;
  bars: number;
  /** Mix-asset tagging (brain-0.11.0): palette stems, never loop-tiled. */
  asset_kind?: AssetKind;
  /**
   * Alt-track group (brain-0.12.0): refs sharing an id are interchangeable
   * ALTERNATIVES of one part — exactly one of them plays in any bar, and
   * WHICH one rotates across sections.
   */
  alt_group_id?: string;
  alt_group_order?: number;
  /** Lanes of one part share it (brain-0.24.0): a remix of this draft keeps them one unit. */
  panel_id?: string;
  /** Rhythm stamp (brain-0.20.0): the brain's class/strength for a measured percussive stem. */
  rhythm?: RhythmStamp;
  /** Run-edge sidecars (J14, brain-0.21.0): copied from the manifest stem. */
  cold?: StemSidecar;
  tail?: StemSidecar;
}

/**
 * A manifest stem's run-edge sidecars (J14, brain-0.21.0) in the pinned
 * {content_hash, frames} shape — the fields stem_refs carry them as. Anything
 * else on the manifest entry stays behind; a malformed one is skipped.
 */
export function stemSidecars(stem: ManifestStem): { cold?: StemSidecar; tail?: StemSidecar } {
  const out: { cold?: StemSidecar; tail?: StemSidecar } = {};
  for (const key of ['cold', 'tail'] as const) {
    const sidecar = stem[key];
    if (sidecar && typeof sidecar.content_hash === 'string' && typeof sidecar.frames === 'number') {
      out[key] = { content_hash: sidecar.content_hash, frames: sidecar.frames };
    }
  }
  return out;
}

interface SectionBlockOut {
  block_id: string;
  kind: 'section';
  scene_id: string;
  scene_name: string;
  section_handle: string;
  form_role: FormRole;
  length_bars: number;
  time_signature: string;
  variation: string;
  lanes: GeneratedLane[];
  /** Seam hits: auto pre-fill (outgoing final bar) + crash_wash (arrival bar 1). */
  treatments?: Array<{
    stem_ref: string;
    bar: number;
    type: string;
    params: Record<string, number | string>;
  }>;
}

interface BlendBlockOut {
  block_id: string;
  kind: 'blend';
  from_scene: string;
  to_scene: string;
  seam_label: string;
  form_role: 'lift';
  key_relationship: string;
  length_bars: number;
  base_length_bars: number;
  variation: string;
  time_signature: string;
  lanes: Array<{ stem_ref: string; direction: 'in' | 'out' | 'hold' }>;
  /** Asset riser end-anchored to the blend (resolves on the arrival downbeat). */
  treatments?: Array<{
    stem_ref: string;
    bar: number;
    type: string;
    params: Record<string, number | string>;
  }>;
  /** Hybrid AI seam (Gate 0.75): ask the worker to inpaint the no-drum bed. */
  bed_request?: {
    context_bars: number;
    prompt: string;
    seed: number;
    fade_ms: number;
    target_key: string | null;
    exclude_refs: string[];
  };
}

function buildStemRefs(
  manifest: BundleManifest,
  palette: AssetPalette
): {
  stemRefs: Record<string, StemRefEntry>;
  refBySha: Map<string, string>;
  roleByRef: Map<string, string | null>;
  refsByScene: Map<string, string[]>;
  fillKindRefs: Set<string>;
} {
  const stemRefs: Record<string, StemRefEntry> = {};
  const refBySha = new Map<string, string>();
  const roleByRef = new Map<string, string | null>();
  const refsByScene = new Map<string, string[]>();
  // FILL lanes (layer_kind:'fill') — tail-only punctuation; excluded from
  // seam-roll carving and stutter-rolls (mostly-silent sources).
  const fillKindRefs = new Set<string>();
  const handles = assignLayerHandles(manifest);
  const assetHandleByHash = new Map(palette.variants.map((v) => [v.contentHash, v.handle]));
  for (const scene of manifest.scenes) {
    const sceneRefs: string[] = [];
    scene.stems.forEach((stem, i) => {
      const ref = `s_${scene.scene_id}_${i}`;
      const isAsset = palette.assetRefIds.has(ref);
      stemRefs[ref] = {
        content_hash: stem.content_hash,
        scene_id: scene.scene_id,
        track_id: stem.track_id,
        role: pushedRole(stem),
        family: stem.family ?? null,
        name: isAsset
          ? assetHandleByHash.get(stem.content_hash) ?? stem.name ?? null
          : handles.get(ref) ?? stem.name ?? null,
        source_name: stem.name ?? null,
        bars: scene.bars,
        ...(isAsset && stem.asset_kind ? { asset_kind: stem.asset_kind } : {}),
        ...(!isAsset && stem.alt_group_id
          ? { alt_group_id: stem.alt_group_id, alt_group_order: stem.alt_group_order ?? 0 }
          : {}),
        ...(!isAsset && stem.panel_id ? { panel_id: stem.panel_id } : {}),
        ...(!isAsset && stem.layer_kind === 'fill' ? { layer_kind: 'fill' as const } : {}),
        ...(!isAsset && stem.rhythm_stamp ? { rhythm: stem.rhythm_stamp } : {}),
        ...stemSidecars(stem),
      };
      refBySha.set(stem.content_hash, ref);
      roleByRef.set(ref, stem.role ?? null);
      if (!isAsset && stem.layer_kind === 'fill') fillKindRefs.add(ref);
      // Asset stems stay OUT of scene rosters: never seam-hit sources, never
      // bed exclusions, never lanes — placement is treatments-only.
      if (!isAsset) sceneRefs.push(ref);
    });
    refsByScene.set(scene.scene_id, sceneRefs);
  }
  return { stemRefs, refBySha, roleByRef, refsByScene, fillKindRefs };
}

function pickTemplate(manifest: BundleManifest, rng: Rng): FormTemplate {
  const genres = manifest.scenes.map((s) => s.genre ?? '').filter(Boolean);
  const weights = TEMPLATES.map((t) => scoreTemplate(t, genres));
  const total = weights.reduce((a, b) => a + b, 0);
  let roll = rng.float('template') * total;
  for (let i = 0; i < TEMPLATES.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return TEMPLATES[i];
  }
  return TEMPLATES[0];
}

/**
 * Peak slots take the hottest scene, low slots the coolest, mids alternate.
 *
 * With a theme brief (brain-0.18.0) the tiers decide instead of energy:
 * LEAD themes take the peak slots (round-robin in brief order), SUPPORT
 * themes rotate through the mid slots and supply the low slots, an ACCENT
 * theme gets at most one mid slot (never a peak), and `open`/`close` pins
 * take the first/last slot outright. Brief-less projects draw exactly as
 * before (same RNG path, byte-identical output).
 */
function assignScenes(
  template: FormTemplate,
  profiles: SceneProfile[],
  rng: Rng,
  brief?: NormalizedBrief | null
): SceneProfile[] {
  const byEnergy = [...profiles].sort((a, b) => b.energy - a.energy);
  const hottest = byEnergy[0];
  const coolest = byEnergy[byEnergy.length - 1];
  const mids = byEnergy.length > 2 ? byEnergy.slice(1, -1) : byEnergy;
  let midIndex = rng.int(mids.length, 'mid-start');
  if (!brief) {
    return template.slots.map((slot) => {
      if (slot.wants === 'peak') return hottest;
      if (slot.wants === 'low') return coolest;
      const pick = mids[midIndex % mids.length];
      midIndex += 1;
      return pick;
    });
  }
  const byId = new Map(profiles.map((p) => [p.sceneId, p]));
  const pick = (ids: string[]): SceneProfile[] =>
    ids.map((id) => byId.get(id)).filter((p): p is SceneProfile => p !== undefined);
  const leads = pick(brief.leads.map((t) => t.sceneId));
  const supports = pick(
    brief.themes.filter((t) => t.priority === 'support').map((t) => t.sceneId)
  );
  const accents = pick(brief.accents.map((t) => t.sceneId));
  const peakPool = leads.length > 0 ? leads : [hottest];
  // Mid rotation: supports in brief order; a lead-only project rotates its
  // leads; an accent-only remainder is the last resort.
  const midPool = supports.length > 0 ? supports : leads.length > 0 ? leads : mids;
  const lowPick =
    [...(supports.length > 0 ? supports : midPool)].sort((a, b) => a.energy - b.energy)[0] ??
    coolest;
  const opener = brief.opener ? byId.get(brief.opener.sceneId) : undefined;
  const closer = brief.closer ? byId.get(brief.closer.sceneId) : undefined;
  const midSlots = template.slots
    .map((s, i) => (s.wants === 'mid' ? i : -1))
    .filter((i) => i >= 0);
  // One accent appearance when the form has room for it (≥ 2 mid slots);
  // the LAST mid slot so the contrast lands late, as the tier intends.
  const accentSlots = new Map<number, SceneProfile>();
  if (accents.length > 0 && midSlots.length >= 2) {
    accentSlots.set(midSlots[midSlots.length - 1], accents[0]);
  }
  let peakIndex = 0;
  let midRotation = midIndex % Math.max(1, midPool.length);
  const last = template.slots.length - 1;
  return template.slots.map((slot, i) => {
    if (i === 0 && opener) return opener;
    if (i === last && closer) return closer;
    if (slot.wants === 'peak') {
      const chosen = peakPool[peakIndex % peakPool.length];
      peakIndex += 1;
      return chosen;
    }
    if (slot.wants === 'low') return lowPick;
    const accent = accentSlots.get(i);
    if (accent && accentSlots.size <= ACCENT_MAX_SECTIONS) return accent;
    const chosen = midPool[midRotation % midPool.length];
    midRotation += 1;
    return chosen;
  });
}

function slotLengthBars(
  policy: 'x1' | 'x2' | 'half',
  profile: SceneProfile,
  repeatCount: number
): number {
  const unit = profile.bars * Math.max(1, repeatCount);
  const raw = policy === 'x2' ? unit * 2 : policy === 'half' ? unit / 2 : unit;
  // Section lengths must tile the scene loop exactly.
  return Math.max(profile.bars, Math.round(raw / profile.bars) * profile.bars);
}

/**
 * Per-layer pan from the manifest (stems freeze pan-NEUTRAL by design; the
 * arranger re-applies the artist's pan at mix time — balance law, matching
 * the engine). Only nonzero pans are emitted, so all-centre projects keep
 * byte-identical contracts.
 */
export function computeStemPans(manifest: BundleManifest): Record<string, number> {
  const pans: Record<string, number> = {};
  for (const scene of manifest.scenes) {
    scene.stems.forEach((stem, i) => {
      const raw = typeof stem.pan === 'number' && Number.isFinite(stem.pan) ? stem.pan : 0;
      const pan = Math.max(-1, Math.min(1, Math.round(raw * 10000) / 10000));
      if (pan !== 0) pans[`s_${scene.scene_id}_${i}`] = pan;
    });
  }
  return pans;
}

/**
 * Stage F starting mix.
 *
 * Artist mix carryover (2026-08-12): when a stem carries `artist_gain_db`,
 * that value IS the starting mix — the desktop computed it as the exact
 * offset reproducing the artist's local mix from the bit-honest stem
 * (−clip-safety trim + fader dB + panel-bus dB), and it replaces the
 * role-LUFS auto-mix trim wholesale. The master normalize (−14 LUFS-I) +
 * limiter chain, unchanged, still owns absolute loudness, so respecting the
 * artist's PROPORTIONS costs nothing in delivery level.
 *
 * Legacy fallback (stems without the field): role LUFS targets vs
 * freeze-time measurements → trims.
 */
export function computeStemGains(manifest: BundleManifest): Record<string, number> {
  const stemGainDb: Record<string, number> = {};
  for (const scene of manifest.scenes) {
    scene.stems.forEach((stem, i) => {
      const ref = `s_${scene.scene_id}_${i}`;
      // Mix-asset stems: BS.1770 LUFS-I of a mostly-silent scene-length
      // one-shot is gate-dependent and untrustworthy — role targeting could
      // swing the trim wildly. Predictable 0 dB; per-placement params.gain_db
      // is the trim knob. Artist gain still applies when present: a hit the
      // artist mixed 6 dB down should stay 6 dB down.
      if (stem.asset_kind === 'hit' || stem.asset_kind === 'riser' || stem.asset_kind === 'shot') {
        stemGainDb[ref] =
          typeof stem.artist_gain_db === 'number' && Number.isFinite(stem.artist_gain_db)
            ? Math.round(stem.artist_gain_db * 10000) / 10000
            : 0;
        return;
      }
      if (typeof stem.artist_gain_db === 'number' && Number.isFinite(stem.artist_gain_db)) {
        stemGainDb[ref] = Math.round(stem.artist_gain_db * 10000) / 10000;
        return;
      }
      const target = lufsTargetForRole(stem.role);
      if (target !== undefined && typeof stem.lufs_i === 'number' && Number.isFinite(stem.lufs_i)) {
        stemGainDb[ref] = Math.round(Math.max(-12, Math.min(6, target - stem.lufs_i)) * 10000) / 10000;
      } else {
        stemGainDb[ref] = 0;
      }
    });
  }
  return stemGainDb;
}

export function buildContract(
  manifest: BundleManifest,
  bundleHash: string,
  seed: number,
  options?: {
    /** Emit hybrid AI-seam blends (bed_request + drums-and-fills-only lanes). */
    aiSeams?: boolean;
    /** Seam hits (pre-fill + crash wash) — default ON; false restores 0.8.0 output. */
    seamHits?: boolean;
    /** Mix-asset placement (real hits/risers) — default ON; assets are still
     *  excluded from lanes when false (exclusion is safety, placement is the
     *  feature). */
    assets?: boolean;
    /** Duel priors (P3) — absent ⇒ byte-identical output. */
    priors?: Priors | null;
    /** Theme brief (brain-0.18.0) — tiers/pins drive scene assignment; absent ⇒ prior bytes. */
    brief?: NormalizedBrief | null;
  }
): Record<string, unknown> {
  const rng = makeRng(seed);
  const priors = options?.priors ?? null;
  const brief = options?.brief ?? null;
  const palette = buildAssetPalette(manifest);
  const assetsOn = options?.assets !== false && !palette.isEmpty;
  const { stemRefs, refBySha, roleByRef, refsByScene, fillKindRefs } = buildStemRefs(manifest, palette);
  const profiles = profileBundle(manifest);
  const profileList = manifest.scenes.map((s) => profiles.get(s.scene_id) as SceneProfile);
  const repeatByScene = new Map(
    manifest.performance_stack.map((n) => [n.scene_id, n.repeat_count ?? 1])
  );

  const template = pickTemplate(manifest, rng);
  const assignments = assignScenes(template, profileList, rng, brief);

  // Build all section plans first (blends need the NEXT section's bar-1 set).
  let blockIndex = 0;
  const nextBlockId = (): string => `blk_${String(++blockIndex).padStart(2, '0')}`;

  interface PlannedSection {
    block: SectionBlockOut;
    profile: SceneProfile;
  }
  const planned: PlannedSection[] = [];
  // Run-scoped so successive sections ALTERNATE alt-group members instead of
  // re-picking the same one — the variety alternatives exist for.
  const altRotation: AltRotationState = { lastByGroup: new Map<string, string>() };
  let totalBars = 0;
  for (let i = 0; i < template.slots.length; i++) {
    const slot = template.slots[i];
    const profile = assignments[i];
    let lengthBars = slotLengthBars(slot.lengthPolicy, profile, repeatByScene.get(profile.sceneId) ?? 1);
    if (totalBars + lengthBars > MAX_TOTAL_BARS) {
      lengthBars = profile.bars; // clamp runaway forms to one loop per slot
    }
    totalBars += lengthBars;
    const blockId = nextBlockId();
    const plan = buildSectionLanes(
      profile, slot.formRole, lengthBars, refBySha, roleByRef, rng, blockId, 0,
      null, altRotation, undefined,
      priors ? { priors, prevFormRole: template.slots[i - 1]?.formRole ?? null } : undefined
    );
    planned.push({
      profile,
      block: {
        block_id: blockId,
        kind: 'section',
        scene_id: profile.sceneId,
        scene_name: profile.name,
        section_handle: '', // assigned after the planning loop (needs full order)
        form_role: slot.formRole,
        length_bars: lengthBars,
        time_signature: profile.timeSignature,
        variation: plan.entryMode,
        lanes: plan.lanes,
      },
    });
  }

  // Interleave blend blocks between differing consecutive scenes.
  //
  // Layer HANDOFF, not a global crossfade (the v0.1 everything-fades-both-ways
  // blend collapsed to near-silence mid-seam — Steve's jazz-funk verdict):
  //   hold — outgoing groove + bass keep playing at FULL level to the bar
  //          line, phase-continuous; the incoming rhythm section replaces
  //          them exactly at the next section's downbeat (never overlapping
  //          kicks/basses by construction).
  //   out  — only the outgoing harmonic/color layers fade away.
  //   in   — the incoming section's bar-1 harmonic/color layers fade in
  //          over the held groove.
  // Tension/release lives in layer count; the floor never drops out.
  assignSectionHandles(
    manifest,
    planned.map((p) => p.profile.sceneId)
  ).forEach((h, i) => {
    planned[i].block.section_handle = h;
  });
  const blocks: Array<SectionBlockOut | BlendBlockOut> = [];
  const arrivalCounts = new Map<string, number>();
  const lastAssetHandle = new Map<AssetKind, string | null>();
  for (let i = 0; i < planned.length; i++) {
    blocks.push(planned[i].block);
    const next = planned[i + 1];
    if (!next || next.profile.sceneId === planned[i].profile.sceneId) continue;
    const from = planned[i].profile;
    const to = next.profile;
    const base = Math.min(BLEND_BARS, from.bars, to.bars);
    const nthArrival = (arrivalCounts.get(to.sceneId) ?? 0) + 1;
    arrivalCounts.set(to.sceneId, nthArrival);
    // Real asset hit on the arrival downbeat — when one lands, the
    // synthesized dub stab (impact_hit) stands down: the stab was always
    // the FAKE version of exactly this sound.
    let assetHitPlaced = false;
    if (assetsOn) {
      const hit = pickPaletteVariant(
        palette, 'hit', rng, lastAssetHandle.get('hit') ?? null, to.sceneId, nthArrival
      );
      if (hit) {
        lastAssetHandle.set('hit', hit.handle);
        assetHitPlaced = true;
        next.block.treatments = [
          ...(next.block.treatments ?? []),
          { stem_ref: hit.refId, bar: 1, type: 'asset_hit', params: { hit_beats: 8 } },
        ];
      }
    }
    // Seam hits: pre-fill on the outgoing final bar + crash on the arrival
    // downbeat (see planSeamHits). Procedural sections carry no authored
    // treatments, so there is no suppress interaction here.
    if (options?.seamHits !== false) {
      const hits = planSeamHits(
        planned[i].block.lanes,
        refsByScene.get(to.sceneId) ?? [],
        roleByRef,
        fillKindRefs,
        rhythmStrengths(rhythmStampsByRef(manifest))
      );
      if (hits.fillRef) {
        const esc = [];
        if (planned[i].block.length_bars >= 2) {
          esc.push({
            stem_ref: hits.fillRef,
            bar: planned[i].block.length_bars - 1,
            type: 'fill_roll8',
            params: {},
          });
        }
        esc.push({
          stem_ref: hits.fillRef,
          bar: planned[i].block.length_bars,
          type: 'fill_roll16',
          params: {},
        });
        planned[i].block.treatments = [...(planned[i].block.treatments ?? []), ...esc];
      }
      if (hits.crashRef) {
        next.block.treatments = [
          ...(next.block.treatments ?? []),
          { stem_ref: hits.crashRef, bar: 1, type: 'crash_wash', params: {} },
        ];
      }
      if (hits.stabRef && !assetHitPlaced) {
        next.block.treatments = [
          ...(next.block.treatments ?? []),
          {
            stem_ref: hits.stabRef,
            bar: 1,
            type: 'impact_hit',
            params: { taps: 6, decay: 0.6, room_size: 0.9, wet: 0.7 },
          },
        ];
      }
    }
    // Real asset riser INTO the seam: end-anchored on the blend, so the
    // riser resolves exactly at the arrival downbeat by block geometry.
    let riserTreatments: BlendBlockOut['treatments'];
    if (assetsOn) {
      const riser = pickPaletteVariant(
        palette, 'riser', rng, lastAssetHandle.get('riser') ?? null, to.sceneId, nthArrival
      );
      if (riser) {
        lastAssetHandle.set('riser', riser.handle);
        riserTreatments = [
          { stem_ref: riser.refId, bar: base, type: 'asset_riser', params: { beats: 8 } },
        ];
      }
    }
    const hybridBed = options?.aiSeams === true;
    blocks.push({
      block_id: nextBlockId(),
      kind: 'blend',
      from_scene: from.sceneId,
      to_scene: to.sceneId,
      seam_label: `${planned[i].block.section_handle}→${next.block.section_handle}`,
      ...(hybridBed
        ? {
            bed_request: {
              context_bars: 8,
              prompt:
                `${manifest.scenes.find((s) => s.scene_id === to.sceneId)?.genre ?? 'electronic'} ` +
                `transition, smooth harmonic bed, deep round low end, ` +
                `${manifest.project.bpm} bpm, key of ${to.key ?? 'the incoming scene'}`,
              seed: (seed * 31 + (i + 1) * 7919) % 1_000_000_007,
              fade_ms: 12,
              target_key: to.key ?? null,
              exclude_refs: [
                ...(refsByScene.get(from.sceneId) ?? []),
                ...(refsByScene.get(to.sceneId) ?? []),
              ].filter((r) => bucketForRole(roleByRef.get(r)) === 0),
            },
          }
        : {}),
      form_role: 'lift',
      key_relationship: keyRelationship(from.key, to.key),
      length_bars: base,
      base_length_bars: base,
      variation: 'wide',
      time_signature: from.timeSignature,
      lanes: buildHandoffBlendLanes(planned[i].block.lanes, next.block.lanes, roleByRef, {
        hybridBed,
        fillKindRefs,
      }),
      ...(riserTreatments ? { treatments: riserTreatments } : {}),
    });
  }
  // Renumber for timeline order (blends were appended out of sequence).
  blocks.forEach((b, i) => {
    b.block_id = `blk_${String(i + 1).padStart(2, '0')}`;
  });

  const stemGainDb = computeStemGains(manifest);
  const stemPan = computeStemPans(manifest);
  void refsByScene;

  return {
    contract_version: 'arrangement/0',
    bundle_hash: bundleHash,
    project_bpm: manifest.project.bpm,
    sample_rate: manifest.project.canonical_sample_rate,
    generator: {
      name: 'sas-arranger-brain',
      version: BRAIN_VERSION,
      seed,
      ...(priors ? { priors_hash: priors.hash } : {}),
    },
    plan: {
      template_id: template.id,
      ...(brief
        ? {
            brief: briefPlanNode(
              brief,
              briefViolations(
                planned.map((p) => ({ sceneId: p.profile.sceneId, bars: p.block.length_bars })),
                brief
              )
            ),
          }
        : {}),
      slots: planned.map((p) => ({
        form_role: p.block.form_role,
        scene_id: p.profile.sceneId,
        length_bars: p.block.length_bars,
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
}
