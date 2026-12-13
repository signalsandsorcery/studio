/**
 * S-917: the migration repair pass. A migrated project (stage A + stage B, the copy converter) can carry gaps the
 * converter has since closed; each gap is ONE named check here, run over a project of the engine core, that either
 * proposes writes (`changes`, intents the core applies through its normal ops) or only reports (`findings`, for a
 * gap whose fix changes what is heard and so waits on Steve's ear). Pure: no I/O; the album CLI
 * (album-repair-cli.ts) and any in-app caller feed it a parsed document.
 *
 * Every check is idempotent: run on its own output it proposes nothing. Add later gaps as more entries of
 * {@link MIGRATION_REPAIR_CHECKS} (an id, the ticket, a title, `applies`), never as a one-off script per song.
 *
 * Checks:
 *   - `loops-owner` (S-917, applies): v1 kept a loop's owner by convention (every `sample_tracks` row is the loops
 *     panel's; that table has no plugin_id column), and stage A carried the album's loops with no `app.owner`, so the
 *     core Loops panel (which lists only the tracks it owns) showed none. A loop is recognised by what the converter
 *     made of a sample row: no owner, audio of its own (an audio clip, or the clips a freeze keeps), and a MIDI clip
 *     with no notes. The write is `app.owner = @signalsandsorcery/loops`; audio, routing and everything else stay.
 *   - `loops-bus` (S-917, report only): v1's loops bus routed the scene's loops; the copy left them off it. Joining
 *     the bus would put them under its fader and FX, which changes the sound: reported, never applied here.
 */

import type { CoreProjectModel, CoreScene, CoreTrack } from '../core-document';
import { META_REGISTRY, metaPatchIntent } from '../core-meta';
import { LOOPS_PLUGIN_ID } from '../loops-plugin-id';

/** The meta key a freeze keeps a track's audio clips under (core-track-freeze.ts CORE_FREEZE_CLIPS_META_KEY). */
export const FREEZE_CLIPS_META_KEY = 'app.freezeClips';

export interface RepairIntent {
  command: string;
  params: Record<string, unknown>;
}

export interface RepairPlace {
  sceneId: string;
  sceneName: string;
  trackId: string;
  trackName: string;
}

/** A write a check proposes, with the words a dry run prints. */
export interface RepairChange extends RepairPlace {
  check: string;
  summary: string;
  intent: RepairIntent;
}

/** What a check reports and does not change. */
export interface RepairFinding extends Partial<RepairPlace> {
  check: string;
  summary: string;
}

export interface RepairInput {
  project: CoreProjectModel;
  /** How many notes the MIDI clip holds; null when the clip could not be read (a check then leaves the track be). */
  notesOf(clipId: string): number | null;
}

export interface MigrationRepairCheck {
  id: string;
  ticket: string;
  title: string;
  /** false: the check only reports (its fix waits on a person). */
  applies: boolean;
  run(input: RepairInput): { changes: RepairChange[]; findings: RepairFinding[] };
}

export interface MigrationRepairPlan {
  checks: string[];
  changes: RepairChange[];
  findings: RepairFinding[];
}

function placeOf(scene: CoreScene, track: CoreTrack): RepairPlace {
  return { sceneId: scene.id, sceneName: scene.name, trackId: track.id, trackName: track.name };
}

function hasOwner(track: CoreTrack): boolean {
  const o = track.meta[META_REGISTRY.track.owner];
  return typeof o === 'string' && o.length > 0;
}

/** Audio of the track's own: an audio clip, or a non-empty list of the clips a freeze keeps aside. */
function hasOwnAudio(track: CoreTrack): boolean {
  if (track.audioClips.length > 0) return true;
  const kept = track.meta[FREEZE_CLIPS_META_KEY];
  return Array.isArray(kept) && kept.length > 0;
}

function* tracksOf(project: CoreProjectModel): Generator<{ scene: CoreScene; track: CoreTrack }> {
  for (const deck of project.decks) for (const scene of deck.scenes) for (const track of scene.tracks) yield { scene, track };
}

type LoopVerdict = 'loop' | 'not-loop' | 'notes-unknown';

/** Is this track a v1 loop the converter carried without its owner? */
function unownedLoopVerdict(track: CoreTrack, input: RepairInput): LoopVerdict {
  if (hasOwner(track) || !hasOwnAudio(track)) return 'not-loop';
  const notes = input.notesOf(track.clipId);
  if (notes === null) return 'notes-unknown';
  return notes === 0 ? 'loop' : 'not-loop';
}

export const LOOPS_OWNER_CHECK: MigrationRepairCheck = {
  id: 'loops-owner',
  ticket: 'S-917',
  title: 'loop tracks carried without their owner (the Loops panel showed none)',
  applies: true,
  run(input) {
    const changes: RepairChange[] = [];
    const findings: RepairFinding[] = [];
    for (const { scene, track } of tracksOf(input.project)) {
      const v = unownedLoopVerdict(track, input);
      if (v === 'notes-unknown') {
        findings.push({ check: 'loops-owner', ...placeOf(scene, track), summary: `left as it is: its MIDI clip ${track.clipId} could not be read` });
        continue;
      }
      if (v !== 'loop') continue;
      const p = metaPatchIntent({ kind: 'track', id: track.id }, { [META_REGISTRY.track.owner]: LOOPS_PLUGIN_ID });
      if (!p.ok) {
        findings.push({ check: 'loops-owner', ...placeOf(scene, track), summary: `left as it is: ${p.error}` });
        continue;
      }
      changes.push({ check: 'loops-owner', ...placeOf(scene, track), summary: `set app.owner = ${LOOPS_PLUGIN_ID}`, intent: p.intent });
    }
    return { changes, findings };
  },
};

export const LOOPS_BUS_CHECK: MigrationRepairCheck = {
  id: 'loops-bus',
  ticket: 'S-917',
  title: "loop tracks off their scene's Loops bus (v1 routed them through it; joining changes the sound)",
  applies: false,
  run(input) {
    const findings: RepairFinding[] = [];
    for (const deck of input.project.decks) {
      for (const scene of deck.scenes) {
        const bus = scene.buses.find((b) => b.generatorType === LOOPS_PLUGIN_ID);
        if (!bus) continue;
        for (const track of scene.tracks) {
          const owner = track.meta[META_REGISTRY.track.owner];
          const loop = owner === LOOPS_PLUGIN_ID ? hasOwnAudio(track) : unownedLoopVerdict(track, input) === 'loop';
          if (!loop || track.busId === bus.id) continue;
          const fx = bus.chain.filter((s) => s.enabled).length;
          findings.push({
            check: 'loops-bus',
            ...placeOf(scene, track),
            summary: `plays off the scene's Loops bus ${bus.id} (bus ${round2(bus.levelDb)} dB${bus.muted ? ', muted' : ''}, ${fx} enabled FX); not changed: needs a listen`,
          });
        }
      }
    }
    return { changes: [], findings };
  },
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Every check, in the order they run. Add later migration gaps here. */
export const MIGRATION_REPAIR_CHECKS: readonly MigrationRepairCheck[] = [LOOPS_OWNER_CHECK, LOOPS_BUS_CHECK];

/** Run the named checks (all of them when `only` is absent); an unknown name throws. */
/** The check ids to run (all when `only` is absent or empty); an unknown name throws. */
export function resolveCheckIds(only?: readonly string[]): string[] {
  const known = MIGRATION_REPAIR_CHECKS.map((c) => c.id);
  const ids = only && only.length > 0 ? [...only] : known;
  const unknown = ids.filter((id) => !known.includes(id));
  if (unknown.length > 0) throw new Error(`unknown migration repair check(s): ${unknown.join(', ')} (known: ${known.join(', ')})`);
  return ids;
}

export function planMigrationRepair(input: RepairInput, only?: readonly string[]): MigrationRepairPlan {
  const known = new Map(MIGRATION_REPAIR_CHECKS.map((c) => [c.id, c]));
  const ids = resolveCheckIds(only);
  const changes: RepairChange[] = [];
  const findings: RepairFinding[] = [];
  for (const id of ids) {
    const r = (known.get(id) as MigrationRepairCheck).run(input);
    changes.push(...r.changes);
    findings.push(...r.findings);
  }
  return { checks: ids, changes, findings };
}
