/**
 * Implicit alternatives (brain-0.17.0) — Steve 2026-08-28: "most tracks/
 * layers have the concept of alternatives … three different tracks serving
 * the role melody; in theory they can play at the same time but only one
 * should be chosen — bake this into the model."
 *
 * The app's explicit alt-track tags (`alt_group_id`) stay authoritative. On
 * top of them, same-role stems of a SLOT-shaped role in one scene become an
 * alternative group by default: several tracks competing for ONE musical
 * job (melody, comp, low end). Stackable roles (kit pieces, textures)
 * thicken each other and are never grouped implicitly.
 *
 *   one-of / slot : lead, arp, bass, 808s, keys, chords, plucked, brass,
 *                   winds, bells
 *   stackable     : kicks, snares, hats, perc, cymbals, drums, pads,
 *                   strings, atmospheres, fx, vocals (+ anything unknown)
 *
 * Vocals stack (brain-0.22.0, S-313, Steve's D-125): a lead and its
 * harmonies — every lane of a vocal panel is role "vocals" — sing TOGETHER;
 * grouping them played one voice per bar. Vocal takes that really compete
 * are tagged as alternatives by the user (the explicit tag still rules).
 *
 * Each untagged stem becomes its OWN unit (distinct alt_group_order), so
 * exactly one of them plays per bar and they rotate across sections — the
 * machinery that already exists for tagged groups (pickOneAlternativePerGroup,
 * lowerMatrix's exclusivity repair, duels' `units` knob, the `unit|` prior).
 * Lanes of one panel are one unit (brain-0.24.0, S-316, Steve's D-125): the
 * lanes a multi-lane panel made for ONE part (an arpeggiator's voices, a lead
 * with its harmony) carry the same `panel_id`. They get the same
 * alt_group_order, so they play together and alternate with the other tracks
 * of that role as one. When they are the only ones there is nothing to choose
 * from, so no group is made and all of them play.
 *
 * Group ids are `auto:<scene_id>:<family>` so features/priors stay stable.
 *
 * Pure and additive: a stem that already carries a tag, a fill, or an asset
 * is never touched; a family with a single untagged stem is left alone.
 * Applied in cli.ts before any mode dispatches (kill switch
 * `implicit_alts:false`; `alt_tracks:false` implies it) — library entry
 * points keep their byte-identical behaviour when called directly.
 */
import type { BundleManifest, ManifestStem } from './manifest';
import { normalizeRole } from './theory';

export const SLOT_FAMILIES: ReadonlySet<string> = new Set([
  'lead', 'arp', 'bass', '808s', 'keys', 'chords', 'plucked', 'brass', 'winds', 'bells',
]);

/** Section labels that mean "peak intensity" — every slot must be filled. */
export const PEAK_LABELS: ReadonlySet<string> = new Set(['drop', 'chorus', 'swell', 'peak', 'climax']);

export function isPeakLabel(label: string | null | undefined): boolean {
  return PEAK_LABELS.has(String(label ?? '').trim().toLowerCase());
}

export function slotFamilyOf(role: string | null | undefined): string | null {
  const family = normalizeRole(role);
  return family && SLOT_FAMILIES.has(family) ? family : null;
}

export function autoGroupId(sceneId: string, family: string): string {
  return `auto:${sceneId}:${family}`;
}

interface Groupable {
  role?: string | null;
  alt_group_id?: string | null;
  alt_group_order?: number | null;
  layer_kind?: string | null;
  asset_kind?: string | null;
  panel_id?: string | null;
}

function eligible(stem: Groupable): boolean {
  return !stem.alt_group_id && !stem.asset_kind && stem.layer_kind !== 'fill';
}

/**
 * The unit number of each stem: lanes of one panel share one, every other stem has its own, counted in the given order.
 * Null when all of them are one unit: nothing alternates.
 */
function unitOrders(stems: readonly Groupable[]): number[] | null {
  const byPanel = new Map<string, number>();
  let units = 0;
  const orders = stems.map(({ panel_id }) => {
    const known = panel_id ? byPanel.get(panel_id) : undefined;
    if (known !== undefined) return known;
    if (panel_id) byPanel.set(panel_id, units);
    return units++;
  });
  return units < 2 ? null : orders;
}

/** Manifest → manifest with implicit groups (deep copy; input untouched). */
export function implicitAlternatives(manifest: BundleManifest): BundleManifest {
  const out = structuredClone(manifest);
  for (const scene of out.scenes ?? []) {
    const byFamily = new Map<string, ManifestStem[]>();
    for (const stem of scene.stems ?? []) {
      if (!eligible(stem as Groupable)) continue;
      const family = slotFamilyOf(stem.role);
      if (!family) continue;
      const list = byFamily.get(family) ?? [];
      list.push(stem);
      byFamily.set(family, list);
    }
    for (const [family, stems] of byFamily) {
      const orders = unitOrders(stems);
      if (!orders) continue;
      stems.forEach((stem, i) => {
        stem.alt_group_id = autoGroupId(scene.scene_id, family);
        stem.alt_group_order = orders[i]; // manifest order — the desktop's bake order
      });
    }
  }
  return out;
}

/**
 * An implicit group whose family is no longer a slot (`auto:<scene>:vocals`
 * since brain-0.22.0): an older draft carries it on its stem_refs.
 */
function isRetiredAutoGroup(groupId: string | null | undefined): boolean {
  if (!groupId || !groupId.startsWith('auto:')) return false;
  return !SLOT_FAMILIES.has(groupId.slice(groupId.lastIndexOf(':') + 1));
}

/**
 * Contract → contract with implicit groups on stem_refs (remix/duel of
 * pre-0.17 drafts). An older draft's implicit groups of a family that no
 * longer groups are dropped first (brain-0.22.0: its vocals stop
 * alternating too); explicit tags are never touched.
 */
export function implicitAlternativesOnContract<T extends Record<string, any>>(contract: T): T {
  const out = structuredClone(contract);
  const refs = (out.stem_refs ?? {}) as Record<string, Groupable & { scene_id?: string }>;
  for (const ref of Object.values(refs)) {
    if (!isRetiredAutoGroup(ref.alt_group_id)) continue;
    delete ref.alt_group_id;
    delete ref.alt_group_order;
  }
  const byKey = new Map<string, string[]>();
  for (const refId of Object.keys(refs).sort()) {
    const ref = refs[refId];
    if (!ref.scene_id || !eligible(ref)) continue;
    const family = slotFamilyOf(ref.role);
    if (!family) continue;
    const key = `${ref.scene_id} ${family}`;
    const list = byKey.get(key) ?? [];
    list.push(refId);
    byKey.set(key, list);
  }
  for (const [key, refIds] of byKey) {
    const orders = unitOrders(refIds.map((refId) => refs[refId]));
    if (!orders) continue;
    const [sceneId, family] = key.split(' ');
    refIds.forEach((refId, i) => {
      refs[refId].alt_group_id = autoGroupId(sceneId, family);
      refs[refId].alt_group_order = orders[i];
    });
  }
  return out;
}

/** True when any stem in the manifest carries a group (explicit or implicit). */
export function hasAlternatives(manifest: BundleManifest): boolean {
  return (manifest.scenes ?? []).some((s) => (s.stems ?? []).some((st) => !!st.alt_group_id));
}
