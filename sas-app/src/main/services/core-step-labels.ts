/**
 * What an Undo or Redo step is called when it is answered: in the Undo button's toast, in the undo tools' answers.
 *
 * The engine answers a step with the sequence numbers it moved and nothing about what they were, so a step of
 * several writes reads "<n> changes" and a single one "1 change". A writer that knows what its write means to
 * the musician names it here when the engine acknowledges it, and the step that holds that write is called by the
 * name. An ordinary edit is named by what it does ({@link nameOfIntents}), in the words Web uses; such a name is the
 * step's only when every write of the step has the same one, as the values of one slider press have, or when one of
 * them made or deleted what the others belong to: a new track with its sound and level is "Add track". Names live as long as this process and are kept per open of a project (the open epoch the document store
 * holds, read the same way when naming and when labelling), so a number from another project never borrows one; a
 * step made before a restart reads as it did before.
 */
import type { CoreIntent, CoreStepReply } from './core-intents';
import type { CoreProjectModel } from './core-document';
import { findCoreTrack } from './core-document';
import { coreSceneById } from './core-alt-groups';
import { currentCoreWrite } from './core-write-store';
import { peekCoreDocumentStore } from './core-document-runtime';

/** The name of the step that stores a scene's description, the same words on every host. */
export const DESCRIBE_SCENE_STEP = 'Describe scene';

/** The name of the step that puts the takes of one recording on their tracks. */
export const RECORD_TAKES_STEP = 'Record takes';

/** What one edit of a strip is called: a track's or a scene's, by the id it names. */
const STRIP_EDITS: Readonly<Record<string, { track: string; scene?: string }>> = {
  'mix.setLevel': { track: 'Change track volume', scene: 'Change scene level' },
  'mix.setPan': { track: 'Change track pan' },
  'mix.setMute': { track: 'Mute track', scene: 'Mute scene' },
  'mix.setSolo': { track: 'Solo track' },
};
const EDITS: Readonly<Record<string, string>> = {
  'track.insert': 'Add track',
  'track.remove': 'Delete track',
  'track.rename': 'Rename track',
  'track.move': 'Move track',
  'track.setAltGroup': 'Change alternatives',
  'track.setDormant': 'Unfreeze track',
  'audioClip.insert': 'Add audio',
  'audioClip.remove': 'Delete audio',
  'clip.editNotes': 'Write notes',
  'scene.insert': 'Add scene',
  'scene.remove': 'Delete scene',
  'scene.move': 'Move scene',
  'scene.setKind': 'Change scene type',
  'scene.setKey': 'Change key',
  'scene.rename': 'Rename scene',
  'scene.setLength': 'Change scene bars',
  'scene.setMeter': 'Change time signature',
  'scene.setChords': 'Change chords',
  'project.setTempo': 'Change tempo',
  'project.setMeter': 'Change time signature',
  'mix.setVolumeAutomation': 'Change volume curve',
  'arrangement.insert': 'Start arrangement',
};
/** What an edit is called when only its command is known, not the track or scene it was made on. */
const WITHOUT_ITS_PLACE: Readonly<Record<string, string>> = {
  'mix.setLevel': 'Change volume',
  'mix.setPan': 'Change pan',
  'mix.setMute': 'Mute',
  'mix.setSolo': 'Solo',
  'meta.patch': 'Change details',
  'entity.setData': 'Change details',
  'slot.setEnabled': 'Switch plug-in',
  'slot.setParams': 'Change sound',
  'plugin.setStateRef': 'Change sound',
  'plugin.foldStateRef': 'Change sound',
  'sampler.setZones': 'Change sound',
  'slot.insert': 'Add plug-in',
  'slot.remove': 'Delete plug-in',
  'slot.move': 'Move plug-in',
  'bus.insert': 'Add bus',
  'bus.remove': 'Delete bus',
  'intent.batch': 'Several changes at once',
  'intent.undo': 'Undo',
  'intent.redo': 'Redo',
};
export const nameOfCommand = (command: string): string => WITHOUT_ITS_PLACE[command] ?? EDITS[command] ?? 'Another change';

/** The bookkeeping that travels with an edit and does not change what the musician did. */
const BESIDE = new Set(['meta.patch', 'entity.setData']);

/** What makes or deletes the thing the other edits of its step belong to, the largest first. */
const MAKES = ['Duplicate scene', 'Add scene', 'Copy track', 'Add track', 'Unfreeze track'];
const DELETES = ['Delete scene', 'Delete track'];

/** A mark that is an edit of its own when nothing else is in its step. */
const MARKS: Readonly<Record<string, string>> = {
  'app.role': 'Change role',
  'app.color': 'Change color',
  'app.genre': 'Change genre',
  'app.busDuck': 'Change sidechain',
  'app.renderConfig': 'Change export settings',
};
function nameOfMarks(intents: readonly CoreIntent[]): string | null {
  const keys = intents.flatMap(({ params }) => [...Object.keys(params.set ?? {}), ...(Array.isArray(params.remove) ? params.remove as string[] : [])]);
  return oneName(new Set(keys.map((key) => MARKS[key]).filter((name) => name !== undefined)));
}

/** One name for edits of several names, or null: never that of a new thing when another one was deleted. */
function oneName(found: ReadonlySet<string | null | undefined>): string | null {
  if (found.size === 1) return [...found][0] ?? null;
  const made = MAKES.find((name) => found.has(name));
  const deleted = DELETES.find((name) => found.has(name));
  if (made || deleted) return made && deleted ? null : made ?? deleted ?? null;
  const changed = [...found].map((name) => /^Change (.+)$/.exec(name ?? '')?.[1]);
  if (changed.length < 2 || changed.length > 3 || changed.includes(undefined)) return null;
  return `Change ${changed.slice(0, -1).join(', ')} and ${changed.at(-1)}`;
}

/** What these writes are called together, or null. */
export function nameOfIntents(intents: readonly CoreIntent[], project: CoreProjectModel | null): string | null {
  const found = new Set(intents.filter(({ command }) => !BESIDE.has(command)).map(({ command, params }) => {
    const strip = STRIP_EDITS[command];
    if (!strip) return EDITS[command] ?? null;
    if (!project || typeof params.strip !== 'string') return null;
    if (findCoreTrack(project, params.strip)) return strip.track;
    return (coreSceneById(project, params.strip) && strip.scene) || null;
  }));
  return oneName(found);
}

/** The calls the engine answers without a sequence number: plug-ins, freezing, copies, and the panel strip. */
const PANEL_EDITS: Readonly<Record<string, string | null>> = {
  'panelBus.setVolume': 'Change panel volume',
  'panelBus.setMute': 'Mute panel',
  'panelBus.setSolo': 'Solo panel',
  'panelBus.loadFx': 'Add panel effect',
  'panelBus.removeFx': 'Delete panel effect',
  'panelBus.setFxEnabled': 'Switch panel effect',
  'panelBus.reorderFx': 'Move panel effect',
  'panelBus.setSidechain': 'Change sidechain',
  'panelBus.setMotion': 'Change panel movement',
  'plugin.load': 'Add plug-in',
  'plugin.loadBuiltIn': 'Add plug-in',
  'plugin.remove': 'Delete plug-in',
  'plugin.setEnabled': 'Switch plug-in',
  'plugin.move': 'Move plug-in',
  'sampler.setSingleSound': 'Change sound',
  'sampler.setMultiZone': 'Change sound',
  'track.copyToScene': 'Copy track',
  'track.freezeSwap': 'Freeze track',
  'track.unfreezeSwap': 'Unfreeze track',
  'scene.duplicate': 'Duplicate scene',
  'panelBus.create': null,
  'panelBus.routeTrack': null,
};

const KEPT = 512;
/** `name` null: bookkeeping, which never changes what the rest of its step is called. */
type Entry = { name: string | null; given: boolean; mark?: string | null; knobs?: Knobs };
const names = new Map<string, Entry>();
const keyOf = (seq: number): string => `${peekCoreDocumentStore()?.basePoint()?.openEpoch ?? ''}#${seq}`;

function keep(seq: number, entry: Entry): void {
  names.delete(keyOf(seq));
  names.set(keyOf(seq), entry);
  while (names.size > KEPT) {
    const oldest = names.keys().next();
    if (oldest.done) break;
    names.delete(oldest.value);
  }
}

/** The knobs of one plug-in that were turned and whose step the engine has not made yet; it makes it by itself, a moment after the last one. */
interface Knobs {
  /** By the clock that never goes back (`performance.now`). */
  at: number; turned: Set<number>; plugin: string; on: string; nameOf(index: number): string | undefined;
  /** The larger step the values are part of, and the writes of its call: the engine's own line is one of them. */
  partOf?: { group: string; seqs: number[] };
}
const turning = new Map<string, Knobs>();
const STEP_COMES_WITHIN_MS = 10_000;

/** A knob of the plug-in in this slot was turned by a tool or a panel. `nameOf` is asked when the step is called. */
export function noteKnob(slotId: string, index: number, words: Pick<Knobs, 'plugin' | 'on' | 'nameOf' | 'partOf'>): void {
  const before = turning.get(slotId);
  const open = before && performance.now() - before.at <= STEP_COMES_WITHIN_MS;
  turning.set(slotId, { ...words, at: performance.now(), turned: new Set([...(open ? before.turned : []), index]) });
}

/**
 * What a musician calls the plug-in in this slot, or null. The engine's slot holds only the plug-in's class id: the name
 * is the scan's, or the one the app kept when it loaded the plug-in.
 */
function pluginIn(slotId: string | undefined): string | null {
  const scenes = peekCoreDocumentStore()?.getDocument()?.project.decks.flatMap((deck) => deck.scenes) ?? [];
  const slot = scenes.flatMap((scene) => [...scene.tracks, ...(scene.buses ?? [])]).flatMap(({ chain }) => chain ?? []).find(({ id }) => id === slotId);
  if (slot === undefined) return null;
  // Loaded here: both reach this file again.
  const { pluginScanCache } = require('./plugin-scan-cache') as typeof import('./plugin-scan-cache');
  const scanned = typeof slot.fields.identifier === 'string' ? pluginScanCache.peekByClassId(slot.fields.identifier)?.descriptor.name : undefined;
  if (scanned) return scanned;
  const { corePluginRecords } = require('./core-plugin-hosting') as typeof import('./core-plugin-hosting');
  const track = scenes.flatMap(({ tracks }) => tracks).find(({ chain }) => chain?.includes(slot));
  return (track && corePluginRecords(track).get(slot.id)?.name) || null;
}

/**
 * Name the steps the engine makes itself, from its event: knobs turned by a tool or a panel, and a plug-in's whole
 * sound, as a knob turned in the plug-in's own window stores it ("Change sound in <plug-in>").
 */
export function nameCoreEvent(seq: number, command: unknown, scope: readonly string[]): void {
  if (command !== 'plugin.setStateRef' || names.has(keyOf(seq))) return;
  const slotId = scope.map((key) => /^slot:([^:]+)/.exec(key)?.[1]).find((id) => id !== undefined);
  const knobs = slotId === undefined ? undefined : turning.get(slotId);
  if (slotId !== undefined) turning.delete(slotId);
  knobs?.partOf?.seqs.push(seq);
  const plugin = pluginIn(slotId);
  keep(seq, { name: plugin === null ? 'Change sound' : `Change sound in ${plugin}`, given: false, ...(knobs && performance.now() - knobs.at <= STEP_COMES_WITHIN_MS ? { knobs } : {}) });
}

/** Until the engine made the lines of the knobs this step turned: at most a second, for one set to where it was makes none. */
export async function knobsLanded(group: string): Promise<void> {
  const end = performance.now() + 1_000;
  while (performance.now() < end && [...turning.values()].some(({ partOf }) => partOf?.group === group)) await new Promise((next) => setTimeout(next, 20));
}

/** "Cutoff on Lead"; several knobs of one plug-in are called by the plug-in. */
function nameOfEntry(entry: Entry | undefined): string | null | undefined {
  if (!entry?.knobs) return entry?.name;
  const { turned, nameOf, plugin, on } = entry.knobs;
  return `${(turned.size === 1 ? nameOf([...turned][0]!) : undefined) ?? plugin} on ${on}`;
}

/** Name the step that holds the write the engine acknowledged as `seq`. */
export function nameCoreStep(seq: number, name: string): void {
  keep(seq, { name, given: true });
}

/** The newest write of each step a page or a call named by its group, for a name that is known only later. */
const newestOf = new Map<string, number>();

export function noteCoreGroupWrite(group: string, seq: number): void {
  newestOf.delete(group);
  newestOf.set(group, seq);
  if (newestOf.size > 64) newestOf.delete(newestOf.keys().next().value!);
}

/** Name the step of this group, once one of its writes was acknowledged. */
export function nameCoreGroup(group: string, name: string): void {
  const seq = newestOf.get(group);
  if (seq !== undefined) nameCoreStep(seq, name);
}

/** Name an ordinary edit the engine acknowledged as `seq` by what it does. */
export function nameCoreEdit(seq: number, intents: readonly CoreIntent[]): void {
  if (names.get(keyOf(seq))?.given) return;
  const name = nameOfIntents(intents, peekCoreDocumentStore()?.getDocument()?.project ?? null);
  if (name !== null) keep(seq, { name, given: false });
  else if (intents.every(({ command }) => BESIDE.has(command))) keep(seq, { name: null, given: false, mark: nameOfMarks(intents) });
  else names.delete(keyOf(seq));
}

/** The same for a call of the panel strip, once the document holds it as `seq`. */
export function nameCorePanelEdit(seq: number, method: string): void {
  const { group, asked } = currentCoreWrite() ?? {};
  if (group !== undefined && asked?.request !== undefined) noteCoreGroupWrite(group, seq);
  const name = PANEL_EDITS[method];
  if (name !== undefined && !names.get(keyOf(seq))?.given) keep(seq, { name, given: false });
}

/**
 * The label of an answered step: the name one of its writes was given (the newest wins), else what its writes are,
 * else the count.
 */
export function coreStepLabel(step: Pick<CoreStepReply, 'steps'>): string {
  const known = [...step.steps].sort((a, b) => b - a).map((seq) => names.get(keyOf(seq)));
  const given = known.find((entry) => entry?.given);
  if (given?.name) return given.name;
  const found = new Set(known.map(nameOfEntry).filter((name) => name !== null));
  // An edit of a frozen track also lifts the freeze: the step is called by the edit.
  if (found.size > 1) found.delete('Unfreeze track');
  const together = oneName(found);
  const marks = known.every((entry) => entry?.name === null) ? oneName(new Set(known.map((entry) => entry?.mark).filter((mark) => mark))) : null;
  return together ?? marks ?? (step.steps.length > 1 ? `${step.steps.length} changes` : '1 change');
}

/** Tests only. */
export function forgetCoreStepNames(): void {
  names.clear();
  turning.clear();
  newestOf.clear();
}
