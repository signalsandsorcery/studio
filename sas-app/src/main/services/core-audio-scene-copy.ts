import { randomUUID } from 'crypto';
import { parseCoreClips, parseCoreSnapshot } from './core-document';
import type { CoreIntent } from './core-intents';

type Row = Record<string, unknown>;
function row(v: unknown): Row {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid scene copy data');
  return v as Row;
}
function rows(v: unknown): Row[] {
  if (!Array.isArray(v)) throw new Error('Missing scene copy data');
  return v.map(row);
}

function known(value: Row, fields: string): void {
  const allowed = new Set(fields.split(' '));
  if (Object.keys(value).some(key => !allowed.has(key))) throw new Error('This scene contains unsupported fields.');
}

/** A single scene.insert on a verified revision. Keep the complete wire values,
 * including mix and plug-in state. Never rebuild a project from the UI projection. */
export function buildAudioSceneCopy(snapshot: unknown, clipReply: unknown, expected: {
  projectId: string; epoch: string; seq: number; sourceId: string; deckId: string; index: number; name: string;
}): CoreIntent {
  const parsed = parseCoreSnapshot(snapshot, 0);
  const clips = parseCoreClips(clipReply);
  if (!parsed.ok || !clips.ok) throw new Error('Unreadable scene or MIDI clips');
  const doc = parsed.value;
  if (!doc.openEpoch || doc.openEpoch !== expected.epoch || doc.project.id !== expected.projectId ||
      doc.seq !== expected.seq || doc.stale || doc.readOnly || doc.warnings.length) {
    throw new Error('Project changed or is unavailable');
  }
  const deck = rows(row(row(snapshot).project).decks).find(d => d.id === expected.deckId);
  const source = rows(deck?.scenes).find(s => s.id === expected.sourceId);
  if (!source) throw new Error('Source scene unavailable');
  const scene = structuredClone(source);
  known(scene, 'id name lengthBars meter levelDb muted buses tracks meta chords key kind data');
  const tracks = rows(scene.tracks);
  for (const track of tracks) {
    known(track, 'id name role kind busId levelDb pan muted soloed clipId chain audioClips meta data volumeAutomation dormant');
    if (track.kind !== 'midi' || 'app.sasLaneDerived' in row(track.meta ?? {})) {
      throw new Error('This track requires native remapping.');
    }
    for (const clip of rows(track.audioClips)) {
      known(clip, 'id source rate startFrames offsetFrames lengthFrames gainDb meta provenance');
    }
  }
  for (const clip of rows(row(clipReply).clips)) {
    known(clip, 'id notes');
    for (const note of rows(clip.notes)) known(note, 'start dur pitch vel');
  }
  const buses = rows(scene.buses);
  const notes = new Map(clips.value.map(c => [c.id, c.notes]));
  if (notes.size !== tracks.length || clips.value.length !== tracks.length) throw new Error('Incomplete MIDI clips');

  const ids = new Map<string, string>();
  function renew(v: Row, key = 'id'): void {
    const old = v[key];
    if (typeof old !== 'string' || !old || ids.has(old)) throw new Error('Ambiguous source identity');
    const id = randomUUID();
    ids.set(old, id);
    v[key] = id;
  }
  for (const entity of [scene, ...tracks]) {
    const meta = row(entity.meta ?? {});
    if ('app.freeze' in meta || 'app.sasDeckClone' in meta || entity.dormant ||
        Object.keys(row(entity.data ?? {})).length) throw new Error('Scene requires native panel or freeze remapping');
  }
  renew(scene);
  scene.name = expected.name;
  for (const bus of buses) {
    known(bus, 'id generatorType levelDb muted soloed chain');
    renew(bus);
    for (const slot of rows(bus.chain)) renew(slot);
  }
  const busIds = new Set(buses.map(bus => bus.id));
  const bodies = tracks.reverse().map(t => {
    const body = notes.get(String(t.clipId));
    if (!body) throw new Error('Missing MIDI clip');
    renew(t);
    renew(t, 'clipId');
    t.name = String(t.name) + ' (copy)';
    if (t.busId !== null) {
      const target = ids.get(String(t.busId));
      if (!target || !busIds.has(target)) throw new Error('Missing source bus');
      t.busId = target;
    }
    for (const slot of rows(t.chain)) renew(slot);
    for (const clip of rows(t.audioClips)) {
      renew(clip);
      delete clip.provenance;
    }
    return { id: t.clipId, notes: body };
  });
  // Rewrite references only in metadata, never in audio paths, names or plug-in state.
  const swap = (s: string): string => s.replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, id => ids.get(id) ?? id);
  function remap(v: unknown): unknown {
    if (typeof v === 'string') return swap(v);
    if (Array.isArray(v)) return v.map(remap);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [swap(k), remap(x)]));
    return v;
  }
  for (const entity of [scene, ...tracks, ...tracks.flatMap(t => rows(t.audioClips))]) {
    if (entity.meta) entity.meta = remap(entity.meta);
  }
  scene.tracks = tracks;
  return { command: 'scene.insert', params: { deckId: expected.deckId, index: expected.index, scene, clips: bodies } };
}
