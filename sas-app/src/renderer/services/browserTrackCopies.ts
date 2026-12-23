/**
 * A panel's tracks beyond its own list on Web: the parts of other scenes and panels it can take over, the copy itself,
 * and its notes as MIDI files.
 *
 * What may be imported, the reasons shown when it may not, and the MIDI files are Desktop's own code
 * (music-engine/services/track-import-gate.ts, main/utils/midi-file-writer.ts).
 */
import {
  DRUM_NEEDS_PERCUSSION, evaluateTrackImport, importFamilyOfPanel, importedTrackName, sameScenePartBlocked, type ImportGateResult,
} from '../../music-engine/services/track-import-gate';
import {
  PluginError, type ExportMidiBundleResult, type ImportCandidateScene, type ImportCandidateTrack, type ListImportableTracksOptions,
  type PluginTrackHandle, type SceneFamilyTrack,
} from '../../shared/types/plugin-sdk.types';
import { barsToQn, barsToSeconds, DEFAULT_TIME_SIGNATURE } from '../../shared/utils/time-signature';
import { clipLoopBeats } from './browserGrimoireControl';
import type { BrowserPluginStateStore, BrowserPluginTrack } from './browserPluginState';
import type { BrowserProjectState, BrowserSceneRecord } from './browserProjectPersistence';
import { buildStoreZip } from './browserSasplayExport';
import { readSasplayMidi, type SasplayMidiClip } from './browserSasplayMidi';

const LOOPS = '@signalsandsorcery/loops';
const STEMS = '@signalsandsorcery/stems';

export interface TrackCopiesHost {
  store: BrowserPluginStateStore;
  project(): BrowserProjectState;
  bpm(): number;
  write<T>(apply: () => T): Promise<T>;
  /** The copy is in the project: note it for Undo and tell the panels. */
  copied(track: BrowserPluginTrack): void;
}

const METHODS = new Set(['listImportableTracks', 'listSceneFamilyTracks', 'importTrack', 'readImportableTrackMidi', 'exportTracksAsMidiBundle']);

const barsOf = (scene: BrowserSceneRecord): number => scene.bars ?? 4;
const meterOf = (scene: BrowserSceneRecord): string => scene.timeSignature ?? DEFAULT_TIME_SIGNATURE;
const beatsOf = (scene: BrowserSceneRecord): number => barsToQn(barsOf(scene), meterOf(scene));
const roleOf = (track: BrowserPluginTrack): { role?: string } => (track.contentType === 'midi' && track.role ? { role: track.role } : {});

function download(name: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/zip' }));
  const link = document.createElement('a');
  Object.assign(link, { href: url, download: name, rel: 'noopener' });
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export class BrowserTrackCopies {
  constructor(private readonly host: TrackCopiesHost) {}

  handles(method: string): boolean { return METHODS.has(method); }

  async invoke(pluginId: string, method: string, [first]: readonly unknown[], sceneId: string | null | undefined): Promise<unknown> {
    switch (method) {
      case 'listImportableTracks': return this.importable(pluginId, sceneId, (first ?? {}) as ListImportableTracksOptions);
      case 'listSceneFamilyTracks': return this.family(pluginId, String(first));
      case 'importTrack': return this.importTrack(pluginId, sceneId, (first ?? {}) as { sourceSceneId?: unknown; sourceTrackId?: unknown });
      // Any panel's part, in any scene: this is how a panel plays another panel's notes.
      case 'readImportableTrackMidi': {
        const track = this.host.store.listAllTracks().find(t => t.id === first);
        return { notes: (track && this.clipOf(track)?.notes) ?? [] };
      }
      default: return this.exportMidi(pluginId, sceneId, (first as { defaultName?: unknown } | undefined)?.defaultName);
    }
  }

  private scene(id: string | null | undefined): BrowserSceneRecord | undefined {
    const { scenes } = this.host.project();
    return id && Object.hasOwn(scenes, id) ? scenes[id] : undefined;
  }

  private clipOf(track: BrowserPluginTrack): SasplayMidiClip | null {
    return readSasplayMidi(this.host.store.get(track.pluginId, `track:${track.id}:midi`, track.sceneId));
  }

  private gate(track: BrowserPluginTrack, from: BrowserSceneRecord, to: BrowserSceneRecord): ImportGateResult {
    const kind = track.contentType;
    const key = ({ key }: BrowserSceneRecord): { key: string } => ({ key: key?.tonic ? `${key.tonic} ${key.mode || 'major'}` : 'C major' });
    const tempo = this.host.bpm();
    return evaluateTrackImport({
      source: {
        role: kind === 'midi' ? track.role ?? null : null,
        pluginId: kind === 'sample' ? LOOPS : kind === 'audio' ? STEMS : track.pluginId,
        layerFamily: kind === 'sample' ? 'neutral' : null,
        kind: kind === 'sample' ? 'sample' : 'synth',
        contentType: kind,
        bars: barsOf(from),
      },
      sourceScene: key(from),
      destScene: { ...key(to), bars: barsOf(to), tempo },
      sourceTempo: tempo,
    });
  }

  /** The tracks of a scene that this panel could hold: its own MIDI tracks, any loops for Loops, any audio for Stems. */
  private candidates(pluginId: string, sceneId: string, family = importFamilyOfPanel(pluginId)): BrowserPluginTrack[] {
    return this.host.store.listAllTracks()
      .filter(t => t.sceneId === sceneId && t.contentType === family && (family !== 'midi' || t.pluginId === pluginId));
  }

  private importable(pluginId: string, sceneId: string | null | undefined, opts: ListImportableTracksOptions): ImportCandidateScene[] {
    const dest = this.scene(sceneId);
    if (!dest) return [];
    const here = this.host.store.listAllTracks().filter(t => t.sceneId === dest.id);
    const already = new Set(here.map(t => t.meta?.importedFrom));
    const out = Object.values(this.host.project().scenes).filter(s => s.id !== dest.id).map((scene): ImportCandidateScene => ({
      sceneId: scene.id,
      sceneName: scene.name ?? 'Scene',
      tracks: this.candidates(pluginId, scene.id, opts.family).map((t): ImportCandidateTrack => {
        const { allowed, reason } = already.has(t.id) ? { allowed: false, reason: 'Already imported' } : this.gate(t, scene, dest);
        return { trackId: t.id, dbId: t.id, name: t.name, ...roleOf(t), importable: allowed, ...(allowed ? {} : { disabledReason: reason }) };
      }),
    })).filter(s => s.tracks.length > 0);
    const others = here.filter(t => t.contentType === 'midi' && t.pluginId !== pluginId);
    if (opts.includeSameScene === true && (opts.family ?? importFamilyOfPanel(pluginId)) === 'midi' && others.length > 0) {
      out.unshift({
        sceneId: dest.id,
        sceneName: 'This scene — other panels',
        sameScene: true,
        tracks: others.map((t): ImportCandidateTrack => {
          const blocked = sameScenePartBlocked(pluginId, { owner: t.pluginId, layerFamily: null, role: t.role ?? null });
          return { trackId: t.id, dbId: t.id, name: t.name, ...roleOf(t), importable: !blocked, ...(blocked ? { disabledReason: DRUM_NEEDS_PERCUSSION } : {}) };
        }),
      });
    }
    return out;
  }

  private family(pluginId: string, sceneId: string): SceneFamilyTrack[] {
    return this.candidates(pluginId, sceneId).map((t) => {
      const prompt = this.host.store.get(t.pluginId, `track:${t.id}:prompt`, sceneId);
      return { dbId: t.id, name: t.name, ...roleOf(t), ...(typeof prompt === 'string' && prompt ? { prompt } : {}) };
    });
  }

  private async importTrack(
    pluginId: string, sceneId: string | null | undefined, { sourceSceneId, sourceTrackId }: { sourceSceneId?: unknown; sourceTrackId?: unknown },
  ): Promise<PluginTrackHandle> {
    if (!sceneId) throw new PluginError('NO_ACTIVE_SCENE', 'No active scene selected. Select a scene before importing a track.', { pluginId });
    if (typeof sourceSceneId !== 'string' || typeof sourceTrackId !== 'string' || !sourceSceneId || !sourceTrackId) {
      throw new PluginError('VALIDATION_ERROR', 'importTrack: sourceSceneId and sourceTrackId are required', { reason: 'MISSING_SOURCE' });
    }
    // Read at the write, so an edit that waited its turn is copied as it is now.
    const copy = await this.host.write(() => {
      const [from, to] = [this.scene(sourceSceneId), this.scene(sceneId)];
      const track = this.candidates(pluginId, sourceSceneId).find(t => t.id === sourceTrackId);
      if (!from || !to || !track || from === to) throw new PluginError('TRACK_NOT_FOUND', `importTrack: there is no such track in scene ${sourceSceneId}`);
      const gate = this.gate(track, from, to);
      if (!gate.allowed) throw new PluginError('VALIDATION_ERROR', gate.reason ?? 'This track cannot be imported here', { reason: 'IMPORT_BLOCKED' });
      const taken = new Set(this.host.store.listAllTracks().filter(t => t.sceneId === sceneId).map(t => t.name));
      return this.host.store.copyTrackInto(
        track, sceneId, importedTrackName(track.name, taken), { importedFrom: track.id }, this.tiled(track, beatsOf(from), beatsOf(to)),
      );
    });
    this.host.copied(copy);
    return { id: copy.id, dbId: copy.id, name: copy.name, ...(copy.role ? { role: copy.role } : {}) };
  }

  /** The notes repeated to fill a longer scene, or undefined when they already do. */
  private tiled(track: BrowserPluginTrack, span: number, room: number): SasplayMidiClip | undefined {
    const clip = track.contentType === 'midi' && span < room ? this.clipOf(track) : null;
    if (!clip) return undefined;
    // A clip that is shorter than its scene repeats by itself.
    const loop = clipLoopBeats(clip, clip.notes);
    if (loop > 0 && loop < span) return undefined;
    const times = Math.floor(room / span);
    const start = clip.startTime ?? 0;
    return {
      ...clip,
      ...(clip.endTime === undefined ? {} : { endTime: start + (clip.endTime - start) * times }),
      notes: Array.from({ length: times }, (_, i) => clip.notes.map(n => ({ ...n, startBeat: n.startBeat + i * span }))).flat(),
    };
  }

  private async exportMidi(pluginId: string, sceneId: string | null | undefined, defaultName: unknown): Promise<ExportMidiBundleResult> {
    const scene = this.scene(sceneId);
    const tracks = scene ? this.host.store.listAllTracks().filter(t => t.sceneId === scene.id && t.pluginId === pluginId) : [];
    if (!scene || tracks.length === 0) return { success: false, error: 'No tracks to export in the active scene' };
    const parts = tracks.flatMap((track) => {
      const notes = track.contentType === 'midi' ? this.clipOf(track)?.notes ?? [] : [];
      return notes.length ? [{ trackName: track.name, notes: notes.map(n => ({ ...n, channel: 0 })).sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch) }] : [];
    });
    if (parts.length === 0) return { success: false, error: 'No tracks contain MIDI data to export' };
    try {
      const { assignUniqueFilenames, encodeTrackToSMF } = await import('../../main/utils/midi-file-writer');
      const [bpm, timeSignature] = [this.host.bpm(), meterOf(scene)];
      const names = assignUniqueFilenames(parts.map(p => p.trackName));
      const endTime = barsToSeconds(barsOf(scene), bpm, timeSignature);
      const fileName = `${(typeof defaultName === 'string' ? defaultName : 'midi-tracks').replace(/[<>:"/\\|?*]/g, '_')}.zip`;
      download(fileName, buildStoreZip(parts.map(({ trackName, notes }, i) => ({
        name: names[i], data: encodeTrackToSMF({ trackName, clips: [{ startTime: 0, endTime, notes }], bpm, timeSignature }),
      }))));
      return { success: true, filePath: fileName, trackCount: parts.length, skippedCount: tracks.length - parts.length };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
