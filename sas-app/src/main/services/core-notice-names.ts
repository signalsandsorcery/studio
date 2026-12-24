/**
 * The names of the open song for a notice: a plug-in by the name it had when it was loaded. The engine's slot holds only
 * a class id, and a plug-in that is not on this computer is in no list that could name it.
 */
import type { CoreProjectModel, CoreSlot, CoreTrack } from './core-document';
import { noticeNamesOf, type CoreNoticeNames } from './core-playback-notices';
import { activeCoreDocument } from './core-document-runtime';
import { corePluginRecords, type CorePluginRecord } from './core-plugin-hosting';
import { defaultSlotName } from '../tools/lib/resolver-source';

const isClassId = (name: string): boolean => /^[0-9a-f]{32}$/i.test(name);

/** By document: a change makes a new one, and notices come in bursts. */
const known = new WeakMap<CoreProjectModel, CoreNoticeNames>();

export function coreNoticeNames(model: CoreProjectModel): CoreNoticeNames {
  let names = known.get(model);
  if (!names) known.set(model, (names = readNames(model)));
  return names;
}

function readNames(model: CoreProjectModel): CoreNoticeNames {
  const bySlot = new Map<string, CorePluginRecord>();
  const byClass = new Map<string, CorePluginRecord>();
  const tracks: CoreTrack[] = model.decks.flatMap((deck) => deck.scenes.flatMap((scene) => scene.tracks));
  for (const track of tracks) {
    for (const [slotId, record] of corePluginRecords(track)) {
      bySlot.set(slotId, record);
      if (record.classId) byClass.set(record.classId.toLowerCase(), record);
    }
  }
  const recordOf = (slot: CoreSlot): CorePluginRecord | undefined =>
    slot.type === 'external' ? bySlot.get(slot.id) ?? byClass.get(String(slot.fields.identifier ?? '').toLowerCase()) : undefined;
  // Without a record, the first plug-in of a track that holds no audio is what makes its sound.
  const first = new Set(tracks.filter((track) => track.audioClips.length === 0).map((track) => track.chain[0]?.id));
  return noticeNamesOf(model, (slot) => {
    const name = recordOf(slot)?.name ?? defaultSlotName(slot);
    return isClassId(name) ? '' : name;
  }, (slot) => slot.type === 'external' && (bySlot.get(slot.id)?.kind ?? (first.has(slot.id) ? 'instrument' : 'fx')) === 'instrument');
}

/** What the logs scramble, as it was before that, and the name to read there: the open song and the plug-ins in it. */
export function openSongLogNames(): Record<string, string> {
  const model = activeCoreDocument()?.doc.project;
  if (!model) return {};
  const names: Record<string, string> = model.name ? { [model.name]: model.name } : {};
  for (const track of model.decks.flatMap((deck) => deck.scenes.flatMap((scene) => scene.tracks))) {
    for (const record of corePluginRecords(track).values()) if (record.classId) names[record.classId] = record.name;
  }
  return names;
}
