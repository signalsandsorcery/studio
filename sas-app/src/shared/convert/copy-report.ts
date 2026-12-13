/**
 * S-550 slice A5 (note §3, G8): the dry-run sheet's words, pure (main and renderer share them).
 *   - complete when nothing will fail to come across (mgmt 11-12, after E1: a difference is not a loss, and "the decks
 *     start empty" is in every report): "Complete copy" when every list is empty, else "Complete copy: some things
 *     will be different";
 *   - otherwise "Partial copy: N things will not come across" (N: the items that will not come across, counted).
 * The action is always "Make the copy": never "convert", "upgrade", "migrate" or "replace".
 */

export interface CopyReportItem {
  what: string;
  count: number;
  detail?: string;
}

export interface CopyReportLike {
  source: { nameShown: string };
  notCarried: readonly CopyReportItem[];
  different: readonly CopyReportItem[];
}

export interface CopyVerdict {
  complete: boolean;
  /** "Complete copy" / "Partial copy: …". */
  label: string;
  /** "Copy of <name> (new engine)". */
  header: string;
  notComing: CopyReportItem[];
  different: CopyReportItem[];
}

/** A copy run's answer over IPC (main/ipc-handlers/convert-copy.ts), as the sheet reads it. */
export type ConvertCopyUiAnswer =
  | {
      ok: true;
      mode: 'dry-run' | 'make';
      dest: string;
      openNow: boolean;
      verdict: CopyVerdict;
      /** S-627: how many tracks stage B marks as Animate fades (`stageB.lanesDerived`); null when stage B did not say. */
      lanesDerived?: number | null;
      /** S-677 / D-527: frozen tracks that stay frozen but can't be fully unfrozen (stage B's `freezes[i].unrestorable`). */
      unrestorable?: UnrestorableItem[];
      /** S-685: why stored parts of large panel values were not carried (stage B's `dataNotCarried`, `convert.putData`). */
      dataPartsNotCarried?: string[];
    }
  | { ok: false; errorCode: string; error: string };

/**
 * S-627 / S-628: the track ids stage B marked `app.sasLaneDerived` (convert-report/1 `stageB.lanesDerived`, the
 * plan's fresh ids), or null when the report has no such list (stage A only, or a stage B before S-628).
 */
export function lanesDerivedOf(report: unknown): string[] | null {
  if (!report || typeof report !== 'object') return null;
  const sb = (report as { stageB?: unknown }).stageB;
  if (!sb || typeof sb !== 'object') return null;
  const l = (sb as { lanesDerived?: unknown }).lanesDerived;
  return Array.isArray(l) && l.every((x) => typeof x === 'string') ? (l as string[]) : null;
}

/** S-627: the sheet's line for the lanes kept as Animate fades (null: nothing to say). */
export function lanesDerivedLine(n: number | null | undefined): string | null {
  if (typeof n !== 'number' || n <= 0) return null;
  return `${n} volume ${n === 1 ? 'lane comes' : 'lanes come'} from Animate fades: Animate keeps ${n === 1 ? 'it' : 'them'} up to date in the copy`;
}

/** S-677 / D-527: one plugin of a frozen track that an unfreeze cannot bring back as v1 had it. */
export interface UnrestorableItem {
  song: string;
  track: string;
  plugin: string;
  why: string;
}

/** The names stage A kept for each carried freeze (plan-builder.ts FrozenTrackName, restated: this module is shared). */
export interface FrozenTrackNames {
  trackId: string;
  name: string;
  slots: Record<string, string>;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/**
 * S-677 / D-527: stage B's `freezes[i].unrestorable` (convert-report/1) in plain words, by song, track and plugin. Each
 * entry may name its slot (`slotId`), its plugin (`plugin` / `name` / `identifier`) and `why`; a bare string is a why.
 * The track and slot names come from stage A's own names; the song is the v1 project's. Empty when stage B said nothing.
 */
export function unrestorableOf(stageB: unknown, song: string, frozen: readonly FrozenTrackNames[]): UnrestorableItem[] {
  const sb = stageB && typeof stageB === 'object' ? (stageB as { stageB?: unknown }).stageB ?? stageB : null;
  const list = sb && typeof sb === 'object' ? (sb as { freezes?: unknown }).freezes : null;
  if (!Array.isArray(list)) return [];
  const byId = new Map(frozen.map((f) => [f.trackId, f]));
  const out: UnrestorableItem[] = [];
  for (const f of list) {
    if (!f || typeof f !== 'object') continue;
    const fr = f as { trackId?: unknown; unrestorable?: unknown };
    if (!Array.isArray(fr.unrestorable)) continue;
    const names = typeof fr.trackId === 'string' ? byId.get(fr.trackId) : undefined;
    const track = names?.name ?? 'a frozen track';
    for (const u of fr.unrestorable) {
      if (typeof u === 'string') {
        out.push({ song, track, plugin: 'a plugin', why: u });
        continue;
      }
      if (!u || typeof u !== 'object') continue;
      const e = u as Record<string, unknown>;
      const slot = str(e.slotId);
      const plugin = str(e.plugin) ?? str(e.name) ?? (slot ? names?.slots[slot] ?? null : null) ?? str(e.identifier) ?? 'a plugin';
      out.push({ song, track, plugin, why: str(e.why) ?? str(e.reason) ?? 'its state could not be carried' });
    }
  }
  return out;
}

/** The sheet's line for one: the track stays frozen (D-527), and says what an unfreeze cannot restore. */
export function unrestorableLine(i: UnrestorableItem): string {
  return `${i.song}, ${i.track}: ${i.plugin} can't be fully unfrozen (${i.why}). The track stays frozen on its v1 sound.`;
}

/**
 * S-685: stage B's `dataNotCarried` entries for `convert.putData` (a stored part of a large panel value, S-655):
 * each one's `why`. A value naming a part the copy does not hold is dropped too (its own entry). Empty when none.
 */
export function dataPartsNotCarriedOf(stageB: unknown): string[] {
  const sb = stageB && typeof stageB === 'object' ? (stageB as { stageB?: unknown }).stageB ?? stageB : null;
  const list = sb && typeof sb === 'object' ? (sb as { dataNotCarried?: unknown }).dataNotCarried : null;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || (e as { command?: unknown }).command !== 'convert.putData') continue;
    const why = (e as { why?: unknown }).why;
    out.push(typeof why === 'string' && why.trim() !== '' ? why.trim() : 'no reason given');
  }
  return out;
}

/** The sheet's line for them (null: nothing to say). */
export function dataPartsNotCarriedLine(whys: readonly string[] | undefined): string | null {
  if (!whys || whys.length === 0) return null;
  const n = whys.length;
  const first = [...new Set(whys)].slice(0, 2).join('; ');
  return `${n} stored ${n === 1 ? 'part' : 'parts'} of large panel values (sound histories) could not be carried, so ${n === 1 ? 'its value is' : 'their values are'} left out: ${first}`;
}

export const MAKE_THE_COPY = 'Make the copy';
export const OPEN_THE_COPY = 'Open the copy';
export const COPY_MENU_LABEL = 'Open a Copy in the New Engine...';

export function copyVerdict(r: CopyReportLike): CopyVerdict {
  const notComing = r.notCarried.filter((i) => i.count > 0);
  const different = r.different.filter((i) => i.count > 0);
  const lost = notComing.reduce((n, i) => n + i.count, 0);
  const complete = notComing.length === 0;
  const label = !complete
    ? `Partial copy: ${lost} ${lost === 1 ? 'thing' : 'things'} will not come across`
    : different.length > 0
      ? 'Complete copy: some things will be different'
      : 'Complete copy';
  return { complete, label, header: `Copy of ${r.source.nameShown} (new engine)`, notComing, different };
}
