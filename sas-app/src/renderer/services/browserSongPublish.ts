/**
 * The arrangement on the music site: the song is made as Export makes its streaming master, written as the player's file
 * (shared/sasplay/player-song.ts), and sent (shared/sasplay/song-publisher.ts). What was published is kept with the project
 * in this browser. Its scenes are whole ones, whatever the arrangement makes of them (browserFullScenes.ts).
 * On the way from one scene to another it can have a transition that the account's service made (the Transitions tab); the
 * Arranger itself does not play those. The player has no code for alternatives, so nothing here writes them.
 */
import { silentTracks, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { makeMaster } from '../../shared/audio/master';
import { fitPieces, pieceName, writePlayerSong, type SongPiece } from '../../shared/sasplay/player-song';
import { SongPublisher } from '../../shared/sasplay/song-publisher';
import { hasDrums, isSinging, singingOf, type TransitionScene } from '../../shared/sasplay/scene-pairs';
import { songCuts, TransitionBook, type TransitionSong, type TransitionStore } from '../../shared/sasplay/transition-book';
import type { ArrangementIpcReply } from '../../shared/types/arrangement-editor.types';
import { barsToQn, parseTimeSignature, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { PRESET_VALUES } from '../components/arranger/arrangement-export-form';
import {
  compileBrowserSceneRecordGlyph,
  serializePublishedSceneGlyphRecipe,
  type BrowserGlyphTrackInput,
  type PublishedSceneGlyphRecipe,
} from '../glyphs/glyph-compiler';
import { getBrowserPluginStateStore } from './browserPluginState';
import type { BrowserProjectState } from './browserProjectPersistence';
import { hasNoSceneLevels, withFullScenes } from './browserFullScenes';
import { browserStorageKey } from './browserClerkLoader';
import { browserTransitionStore } from './browserTransitionStore';
import { stemInputs } from './browserFreezeRender';
import { matchScenes } from './browserSceneMatch';
import { renderSong } from './browserSongExport';
import { breathe, planSong, type SongPlan } from './browserSongMix';

const RATE = 48_000;
const STRETCH_MS = 12;

const meterOf = (meter: string): SongPiece['meter'] => { const { num, den } = parseTimeSignature(meter); return { num, den }; };

/** The song's sections as the player's scenes. What rings on after the last one belongs to it. */
export function songPieces(plan: Pick<SongPlan, 'project' | 'lowered' | 'bpm' | 'frames'>, soundFrames: number): SongPiece[] {
  const beat = (60 * RATE) / plan.bpm;
  const { markers } = plan.lowered;
  const starts = markers.map(({ startBeat }, index) => (index ? Math.round(startBeat * beat) : 0));
  return markers.map((marker, index) => {
    return { name: pieceName(marker.label, plan.project.scenes[marker.sceneId]?.name ?? ''), enter: marker.sceneId, leave: marker.sceneId, start: starts[index], end: starts[index + 1] ?? soundFrames, bar: barsToQn(1, marker.meter) * beat, meter: meterOf(marker.meter) };
  });
}

const to16Bit = (sound: Float32Array): Int16Array => Int16Array.from(sound, (value) => Math.max(-32768, Math.min(32767, Math.round(value * 32768))));

export interface PublishHost {
  /** The open project's id, its arrangement as it is now, and its name. */
  read(): Promise<ArrangementIpcReply<{ project: BrowserProjectState; catalog: SceneCatalog; bpm: number; name: string }>>;
  signedIn(): Promise<boolean>;
  /** A signed request to the account's service. */
  request(path: string, init: RequestInit): Promise<Response>;
  /** Where the links lead. */
  origin(): string;
}

const storageKey = (projectId: string): string => browserStorageKey(`sas-published-songs:${projectId}`);

type Sound = [Int16Array, Int16Array];

interface SongFile { bytes: Uint8Array<ArrayBuffer>; seconds: number; changed: boolean; scenes: number; large: boolean; frames: number; transitions: number }

const named = ({ pluginId, role, name }: SongPlan['layers'][number]['track']): { panelId: string; role?: string | null; name: string } => ({ panelId: pluginId, role, name });
/** These scenes without the tracks that sing. As with one panel alone, what the others duck to stays. */
const withoutSinging = (plan: SongPlan, scenes: ReadonlySet<string>): SongPlan =>
  ({ ...plan, layers: plan.layers.filter(({ track }) => !scenes.has(track.sceneId) || !isSinging(named(track))) });

/** What the song is, for its transitions. */
export function transitionSong(plan: SongPlan, { scenes, tracks }: SceneCatalog): Omit<TransitionSong, 'sound'> {
  const { markers } = plan.lowered;
  // Silent in the Arranger: not in the song.
  const silent = new Set<string>(plan.project.arrangement ? silentTracks(plan.project.arrangement, { tracks }) : []);
  return {
    projectId: plan.project.projectId, bpm: plan.bpm,
    sections: songPieces(plan, plan.frames).map(({ start, end, bar }, index) => ({ sceneId: markers[index].sceneId, meter: markers[index].meter, start, end: Math.min(end, plan.frames), bar })),
    scenes: scenes.map(({ id, name, meter }): TransitionScene => {
      const [scene, own] = [plan.project.scenes[id], tracks.filter(({ homeSceneId }) => homeSceneId === id)];
      // The project has a chord for each beat.
      const beats = tryParseTimeSignature(meter)?.slotsPerBar ?? 4;
      return {
        id, name, layers: own.length, drums: hasDrums(own), key: scene?.key ? `${scene.key.tonic} ${scene.key.mode}` : 'C major',
        chords: (scene?.chords ?? []).filter((_, beat) => beat % beats === 0),
        ...singingOf(plan.layers.filter(({ track }) => track.sceneId === id && !silent.has(track.id)).map(({ track }) => ({ ...named(track), file: track.contentType !== 'midi' }))),
        content: JSON.stringify([scene, plan.layers.filter(({ track }) => track.sceneId === id).map(({ track }) => [track, stemInputs(track)])]),
      };
    }),
  };
}

/** Compiles the exact authored 3D Glyph recipe for each unique played scene in the song's arrangement. */
export function buildPublishedSceneGlyphs(plan: Pick<SongPlan, 'project' | 'lowered' | 'layers'>): PublishedSceneGlyphRecipe[] {
  const pluginStore = getBrowserPluginStateStore();
  const storeTracks = pluginStore.listAllTracks();
  const sourceTracks = storeTracks.length > 0 ? storeTracks : (plan.layers ?? []).map((l) => l.track);
  const browserTracks: BrowserGlyphTrackInput[] = sourceTracks.map((bt) => {
    const clip = pluginStore.get(bt.pluginId, `track:${bt.id}:midi`, bt.sceneId) as { notes?: unknown[] } | null;
    const noteCount = Array.isArray(clip?.notes) ? clip.notes.length : undefined;
    const presetHint = typeof bt.meta?.presetName === 'string' && bt.meta.presetName
      ? bt.meta.presetName
      : typeof bt.meta?.presetId === 'string'
        ? bt.meta.presetId
        : undefined;
    return {
      id: bt.id,
      sceneId: bt.sceneId,
      pluginId: bt.pluginId,
      name: bt.name,
      role: bt.role,
      presetHint,
      noteCount,
    };
  });

  const seen = new Set<string>();
  const out: PublishedSceneGlyphRecipe[] = [];
  for (const marker of plan.lowered.markers) {
    if (seen.has(marker.sceneId)) continue;
    seen.add(marker.sceneId);
    const rec = plan.project.scenes?.[marker.sceneId];
    const displayName = pieceName(marker.label, rec?.name ?? '');
    const glyph = compileBrowserSceneRecordGlyph(
      marker.sceneId,
      {
        ...rec,
        name: displayName || rec?.name || marker.sceneId,
        timeSignature: rec?.timeSignature || marker.meter || '4/4',
      },
      browserTracks,
    );
    out.push(serializePublishedSceneGlyphRecipe(glyph));
  }
  return out;
}

export class BrowserSongPublish extends SongPublisher {
  /** What the Transitions tab and the agent's tools work with. */
  readonly transitions: TransitionBook;
  /** The levels that were worked out last, and for what. */
  private balance?: { of: string; levels: ReadonlyMap<string, number> };

  constructor(
    private readonly hostRef: PublishHost,
    private readonly render: typeof renderSong = renderSong,
    private readonly planFn: typeof planSong = planSong,
    store: TransitionStore = browserTransitionStore(),
    private readonly match: typeof matchScenes = matchScenes,
  ) {
    super({
      ...hostRef,
      online: () => navigator.onLine !== false,
      list: {
        read: async (projectId) => localStorage.getItem(storageKey(projectId)),
        write: async (projectId, text) => localStorage.setItem(storageKey(projectId), text),
        putAside: async (projectId) => localStorage.setItem(`${storageKey(projectId)}.damaged`, localStorage.getItem(storageKey(projectId)) ?? ''),
      },
      song: async () => {
        const read = await hostRef.read();
        if (!read.ok) return read;
        const { project, catalog, bpm, name } = read.data;
        const planned = (): SongPlan => this.planned(project, catalog, bpm);
        return { ok: true, data: {
          projectId: project.projectId, name,
          length: async () => {
            const song = planned();
            const { count, frames } = await this.transitions.chosen(transitionSong(song, catalog));
            return { seconds: (song.frames + frames) / RATE, transitions: count };
          },
          make: (progress, signal) => this.make(planned(), catalog, progress, signal),
          glyphs: async () => buildPublishedSceneGlyphs(planned()),
        } };
      },
    });
    this.transitions = new TransitionBook({
      signedIn: () => hostRef.signedIn(), store,
      request: (path, init) => hostRef.request(path, init),
      song: async () => {
        const read = await hostRef.read();
        if (!read.ok) return read;
        const { project, catalog, bpm } = read.data;
        const song = this.planned(project, catalog, bpm);
        return { ok: true, data: { ...transitionSong(song, catalog), state: JSON.stringify([project, catalog, bpm]), sound: (cuts, progress, signal, unsung) => this.sound(song, catalog, cuts, (_, message) => progress(message), signal, unsung) } };
      },
    });
    const basePublish = this.publish;
    this.publish = async (request, progress, signal) => {
      if (!(await hostRef.signedIn())) return basePublish(request, progress, signal);
      const read = await hostRef.read();
      if (!read.ok) return read;
      let enough: boolean;
      try {
        const song = this.planned(read.data.project, read.data.catalog, read.data.bpm);
        const { count } = await this.transitions.chosen(transitionSong(song, read.data.catalog));
        enough = song.lowered.markers.length >= 2 && count >= 1;
      } catch {
        // What is wrong with the song is told by the publisher, in the words that Desktop has too.
        return basePublish(request, progress, signal);
      }
      if (!enough) {
        return {
          ok: false,
          errorCode: 'TRANSITIONS_REQUIRED',
          error: 'Generate and select at least one transition between two scenes before publishing to Minstrel.',
        };
      }
      return basePublish(request, progress, signal);
    };
  }

  /** What plays when, in the song that the player gets. */
  private planned(project: BrowserProjectState, catalog: SceneCatalog, bpm: number): SongPlan {
    return this.planFn(withFullScenes(project, catalog), catalog, bpm, RATE);
  }

  /** The song mixed and as loud as other songs, as 16-bit sound. At each of the `cuts` it begins anew. */
  private async sound(
    whole: SongPlan, catalog: SceneCatalog, cuts: readonly number[], progress: (percent: number, message: string) => void, signal: AbortSignal, unsung?: ReadonlySet<string>,
  ): Promise<Sound> {
    // Measured with its singing, so that a transition is made from the scenes as loud as the song has them.
    const balanced = await this.balanced(whole, catalog, progress, signal);
    const plan = unsung ? withoutSinging(balanced, unsung) : balanced;
    const { audio, from, frames } = await this.render(plan, null, signal, (share, message) => progress(60 * share, `Mixing the song: ${message}`), cuts);
    const { targetLufs, ceilingDbtp } = PRESET_VALUES.streaming;
    const mixed = [0, 1].map((c) => audio.getChannelData(c).subarray(from, from + frames));
    const { channels } = await makeMaster(mixed, RATE, { targetLufs, ceilingDbtp, bitDepth: 32 }, this.pace(progress, signal, 60, 75, 'Making it as loud as other songs'));
    return channels.map(to16Bit) as Sound;
  }

  /** A song whose scenes have no levels of their own gets them equally loud, as on Desktop. The project is not changed. */
  private async balanced(plan: SongPlan, catalog: SceneCatalog, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<SongPlan> {
    const { project, bpm, layers } = plan;
    if (!hasNoSceneLevels(project)) return plan;
    const of = JSON.stringify([project.projectId, project.scenes, project.arrangement, bpm, layers.map(({ track }) => [track, stemInputs(track)])]);
    if (this.balance?.of !== of) {
      progress(0, 'Measuring how loud the scenes are');
      const { rows } = await this.match(project, catalog, bpm, { matchOn: 'overall', apply: false }, async () => undefined);
      signal.throwIfAborted();
      this.balance = { of, levels: new Map(rows.flatMap(({ sceneId, gainDb }) => (gainDb === null ? [] : [[sceneId, gainDb] as const]))) };
    }
    const { levels } = this.balance;
    const scenes = Object.fromEntries(Object.entries(project.scenes).map(([id, scene]) => [id, levels.has(id) ? { ...scene, levelDb: levels.get(id) } : scene]));
    return { ...plan, project: { ...project, scenes } };
  }

  /** Lets the page draw and hears Cancel. */
  private pace(progress: (percent: number, message: string) => void, signal: AbortSignal, from: number, to: number, message: string): (share: number) => Promise<void> {
    let rested = performance.now();
    return async (share) => {
      if (performance.now() - rested < STRETCH_MS) return;
      progress(from + (to - from) * share, message);
      await breathe();
      signal.throwIfAborted();
      rested = performance.now();
    };
  }

  private async make(plan: SongPlan, catalog: SceneCatalog, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<{ bytes: Uint8Array<ArrayBuffer>; seconds: number; changed: boolean; sceneGlyphs?: PublishedSceneGlyphRecipe[] }> {
    const made = await this.write(plan, catalog, progress, signal);
    let sceneGlyphs: PublishedSceneGlyphRecipe[] | undefined;
    try {
      sceneGlyphs = buildPublishedSceneGlyphs(plan);
    } catch (error) {
      // As on Desktop: a song without its Glyphs is still a song.
      console.warn('[publish] the scene Glyphs could not be made', error);
    }
    return { bytes: made.bytes, changed: made.changed, seconds: made.seconds, sceneGlyphs };
  }

  /** The same file for Export, which plans the song as it is arranged. */
  makeSongBytes({ project, bpm }: SongPlan, catalog: SceneCatalog, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<SongFile> {
    return this.write(this.planned(project, catalog, bpm), catalog, progress, signal);
  }

  /** The planned song and its chosen transitions as the player's file. */
  private async write(plan: SongPlan, catalog: SceneCatalog, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<SongFile> {
    const song = transitionSong(plan, catalog);
    const { bridges, inSong, changed } = await this.transitions.bridges(song);
    // As on Desktop: what the player cannot carry is refused before minutes of mixing.
    fitPieces(songPieces(plan, plan.frames), bridges);
    const channels = await this.sound(plan, catalog, songCuts(song.sections, inSong), progress, signal);
    const { bytes, scenes, large } = await writePlayerSong({ channels, pieces: songPieces(plan, channels[0].length), frames: plan.frames, bpm: plan.bpm, bridges }, this.pace(progress, signal, 75, 95, 'Writing the song'));
    signal.throwIfAborted();
    return {
      bytes,
      changed,
      scenes,
      large,
      frames: channels[0].length,
      transitions: [...bridges.values()].flat().length,
      seconds: (plan.frames + inSong.reduce((sum, { frames, times }) => sum + frames * times, 0)) / RATE,
    };
  }
}
