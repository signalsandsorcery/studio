/**
 * S-406 (D-206 #4): the chorus default, as one pure rule the writers (the `lyrics_*` tools) and the Lyrics tab share.
 *
 * "Repeated placements of one scene with the same role share words (`sameAs` the first placement) unless 'vary'."
 * Structural only: the rule reads the scene id, the role the model or the user SET, and song order. It never reads a
 * label or a word (no word list: a role is whatever was written, `chorus` or `hook` or `refrain` alike).
 *
 * When it links: a later placement P of scene S whose role equals the role of the FIRST placement F of S with that
 * role, when P has no `sameAs` and no words of its own. A placement with its own words keeps them: writing words
 * there, or clearing its `sameAs` (the mirrored lines stay as its own), is how "vary" persists without a new field.
 * The one case that would need a stored "vary" flag is an EMPTY placement the user wants left empty while its role
 * matches; today a later role write links it again (reported, not added: the SDK shape has no such field).
 */
import type { SongLyrics, SongLyricsSection } from '../types/song-lyrics.types';

/** A placement in song order (the outline's `{ instanceId, sceneId }`). */
export interface ChorusPlacement {
  instanceId: string;
  sceneId: string;
}

export interface RepeatPatch {
  instanceId: string;
  /** The placement it now repeats (the first of its scene with its role). */
  sameAs: string;
}

function roleOf(section: SongLyricsSection | undefined): string | null {
  const r = section?.role?.trim().toLowerCase();
  return r ? r : null;
}

function hasOwnWords(section: SongLyricsSection | undefined): boolean {
  return !!section && !section.sameAs && section.lines.some((l: string) => l.trim() !== '');
}

/**
 * The `sameAs` links the rule asks for, in song order. `scope` limits it to the groups (scene + role) of those
 * placements (the sections a write just gave a role); absent = every group.
 */
export function chorusRepeatPatches(
  placements: readonly ChorusPlacement[],
  doc: SongLyrics | null | undefined,
  scope?: readonly string[]
): RepeatPatch[] {
  if (!doc) return [];
  const firstOf = new Map<string, string>(); // `${sceneId}\u0000${role}` → the first placement's id
  const groupOf = (p: ChorusPlacement): string | null => {
    const role = roleOf(doc.sections[p.instanceId]);
    return role ? `${p.sceneId}\u0000${role}` : null;
  };
  const scoped = scope ? new Set(scope.map((id: string) => placements.find((p) => p.instanceId === id)).filter((p): p is ChorusPlacement => !!p).map(groupOf)) : null;
  const out: RepeatPatch[] = [];
  for (const p of placements) {
    const group = groupOf(p);
    if (!group) continue;
    const first = firstOf.get(group);
    if (!first) {
      firstOf.set(group, p.instanceId);
      continue;
    }
    if (scoped && !scoped.has(group)) continue;
    const section = doc.sections[p.instanceId];
    if (!section || section.sameAs || hasOwnWords(section)) continue;
    out.push({ instanceId: p.instanceId, sameAs: first });
  }
  return out;
}

/**
 * The placement a section could repeat ("Repeat <section>" in the tab): the first EARLIER placement of the same
 * scene with the same role (any earlier one of the scene when the section has no role). Null when there is none or
 * it already repeats it.
 */
export function repeatTargetFor(placements: readonly ChorusPlacement[], doc: SongLyrics | null | undefined, instanceId: string): string | null {
  const at = placements.findIndex((p: ChorusPlacement) => p.instanceId === instanceId);
  if (at <= 0) return null;
  const me = placements[at];
  const myRole = roleOf(doc?.sections[instanceId]);
  for (let i = 0; i < at; i += 1) {
    const p = placements[i];
    if (p.sceneId !== me.sceneId) continue;
    if (myRole !== null && roleOf(doc?.sections[p.instanceId]) !== myRole) continue;
    return doc?.sections[instanceId]?.sameAs === p.instanceId ? null : p.instanceId;
  }
  return null;
}
