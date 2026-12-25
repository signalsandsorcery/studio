/**
 * The Ableton bundle of a scene or a whole project, made from the open document.
 *
 * - What is sent is what is heard. Each track is rendered by itself with its fader and pan in it (the per-track bounce:
 *   no normalising, no limiter), then its bus's and its scene's fader are put on. The manifest carries no `mix`: Live
 *   takes every track at 0 dB, centred, so nothing is applied twice.
 * - A render plays a muted track and a resting alternative too, and a Session row has no mute. So the audio of a track
 *   that is not heard is left out, and `warnings` names it; its notes are sent.
 * - Effects on a bus work on the sum of its tracks and cannot be rebuilt from single tracks: `warnings` says so.
 * - A track that cannot be rendered is named with the reason, and the rest is sent. What would stop every other track
 *   too (another project, a stopped engine, a full disk) ends the export, and nothing is written.
 */
import type { AbletonExportResult, AbletonLayer, AbletonSceneEntry } from '../../shared/types/ableton-export.types';
import { diskSpaceMessage } from '../../shared/disk-space-message';
import { DEFAULT_TIME_SIGNATURE } from '../../shared/utils/time-signature';
import type { MidiClipInput } from '../utils/midi-file-writer';
import {
  abletonBundlePath,
  bundleAppVersion,
  errMsg,
  isDiskFull,
  makeManifest,
  publishBundle,
  runUnderAbletonExportLock,
  sceneFolderName,
  writeBundleScene,
  writeManifest,
  type BundleTrackInput,
} from './ableton-bundle';
import type { CoreDocument, CoreScene, CoreTrack } from './core-document';
import { META_REGISTRY } from './core-meta';
import { LOOPS_PLUGIN_ID } from './loops-plugin-id';

/** The generator panels with their own Live layer. */
const OWNER_TO_LAYER: Readonly<Record<string, AbletonLayer>> = {
  '@signalsandsorcery/drum-generator': 'drums',
  '@signalsandsorcery/instrument-generator': 'instruments',
  '@signalsandsorcery/synth-generator': 'synths',
  '@signalsandsorcery/bass-generator': 'bass',
  '@signalsandsorcery/ensemble-generator': 'ensemble',
  '@signalsandsorcery/arp-generator': 'arps',
  '@signalsandsorcery/pad-generator': 'pads',
  [LOOPS_PLUGIN_ID]: 'loops',
};

/** What the export reads from the running app (a seam for its tests). */
export interface AbletonCoreSource {
  /** The open project's document, or null when none is open. */
  document(): CoreDocument | null;
  /** Throws, in words for the user, when the project or the engine is no longer the one the export began with. */
  assertCurrent(): void;
  /** The scene's tracks that a render of the whole scene holds (all but the resting alternatives). */
  bakedTracks(scene: CoreScene): Promise<ReadonlySet<string>>;
  /** One track with its fader and pan in it. The caller holds the render lock. */
  renderTrack(trackId: string): Promise<{ wavPath: string; warnings?: string[] }>;
  /** A track's notes in quarter notes from the scene's start, or null when it has none. */
  trackNotes(track: CoreTrack, scene: CoreScene, bpm: number): Promise<MidiClipInput[] | null>;
}

export interface CoreAbletonOptions {
  outputDir: string;
  appVersion: string;
  /** What is being done, and how far the export is (0 to 1). */
  onProgress?: (detail: string, done: number) => void;
}

/** A track's Live layer: its panel's; `stems` for audio that no panel owns. */
export function abletonLayerOf(track: CoreTrack): AbletonLayer {
  const owner = track.meta[META_REGISTRY.track.owner];
  const known = typeof owner === 'string' ? OWNER_TO_LAYER[owner] : undefined;
  return known ?? (track.audioClips.length > 0 && track.chain.length === 0 ? 'stems' : 'synths');
}

/** Names that are unique in the scene: Live would put two tracks of one name into one column. */
export function uniqueTrackNames(sceneName: string, names: readonly string[]): { names: string[]; warnings: string[] } {
  const taken = new Set(names.map((n) => (n.trim() || 'Track').toLowerCase()));
  const seen = new Set<string>();
  const warnings: string[] = [];
  const unique = names.map((raw) => {
    const base = raw.trim() || 'Track';
    let name = base;
    for (let n = 2; seen.has(name.toLowerCase()) || (name !== base && taken.has(name.toLowerCase())); n++) name = `${base} (${n})`;
    seen.add(name.toLowerCase());
    if (name !== base) warnings.push(`Scene "${sceneName}": another track is named "${base}" too; this one is sent as "${name}".`);
    return name;
  });
  return { names: unique, warnings };
}

const beatsPerBar = (meter: { num: number; den: number }): number => (meter.num > 0 && meter.den > 0 ? (meter.num * 4) / meter.den : 4);

/** Why a track is not heard in its scene, or null when it is. */
function unheard(track: CoreTrack, scene: CoreScene, baked: ReadonlySet<string>): string | null {
  if (!baked.has(track.id)) return 'is an alternative that is not chosen';
  if (track.muted) return 'is muted';
  return scene.buses.some((b) => b.id === track.busId && b.muted) ? 'is on a muted bus' : null;
}

async function buildScene(
  source: AbletonCoreSource,
  doc: CoreDocument,
  scene: CoreScene,
  position: number,
  staging: string,
  warnings: string[],
  onTrack: (name: string) => void
): Promise<AbletonSceneEntry> {
  const say = (words: string): void => void warnings.push(`Scene "${scene.name}": ${words}`);
  const { tempo, meter } = doc.project;
  const named = uniqueTrackNames(scene.name, scene.tracks.map((t) => t.name));
  warnings.push(...named.warnings);
  const baked = await source.bakedTracks(scene);
  const tracks: BundleTrackInput[] = [];
  for (const [i, track] of scene.tracks.entries()) {
    const name = named.names[i];
    onTrack(name);
    let audioSrc: string | null = null;
    const silent = unheard(track, scene, baked);
    if (silent) {
      say(`"${name}" ${silent}, so its audio is not sent.`);
    } else {
      try {
        const render = await source.renderTrack(track.id);
        audioSrc = render.wavPath;
        for (const w of render.warnings ?? []) say(`"${name}": ${w}`);
      } catch (err: unknown) {
        source.assertCurrent();
        if (isDiskFull(err)) throw err;
        say(`the audio of "${name}" is not sent: ${errMsg(err)}`);
      }
    }
    const clips = ((await source.trackNotes(track, scene, tempo)) ?? []).filter((c) => c.notes.length > 0);
    const bus = scene.buses.find((b) => b.id === track.busId);
    tracks.push({
      name,
      layer: abletonLayerOf(track),
      role: track.role,
      audioSrc,
      gainDb: (bus?.levelDb ?? 0) + scene.levelDb,
      midiClips: clips.length > 0 ? clips : null,
      mix: null,
    });
  }
  if (scene.buses.some((b) => b.chain.some((slot) => slot.enabled))) say('the effects on its buses are not sent; each track is sent as it is before them.');
  const [own, set] = [beatsPerBar(scene.meter) * scene.lengthBars, beatsPerBar(meter) * scene.lengthBars];
  if (own !== set && tracks.some((t) => t.midiClips)) {
    say(`it is in ${scene.meter.num}/${scene.meter.den} and the project in ${meter.num}/${meter.den}, so Live makes its MIDI clips ${set} beats long instead of ${own}. Set their end to ${own} beats.`);
  }
  return writeBundleScene(
    staging,
    {
      folder: sceneFolderName(position, scene.name),
      name: scene.name,
      bars: scene.lengthBars,
      tempoBpm: tempo,
      timeSig: [meter.num, meter.den],
      timeSignature: scene.meter.num > 0 && scene.meter.den > 0 ? `${scene.meter.num}/${scene.meter.den}` : DEFAULT_TIME_SIGNATURE,
      key: scene.key?.tonic ? [scene.key.tonic, scene.key.mode].filter(Boolean).join(' ') : null,
      tracks,
    },
    warnings
  );
}

/** Write the bundle of one scene (`sceneId`) or of every scene of the open project. The caller holds the render lock. */
export async function writeAbletonBundle(source: AbletonCoreSource, sceneId: string | null, opts: CoreAbletonOptions): Promise<AbletonExportResult> {
  const warnings: string[] = [];
  const refuse = (error: string): AbletonExportResult => ({ success: false, warnings, error });
  const doc = source.document();
  if (!doc) return refuse('No project is open.');
  const all = scenesOf(doc).map((scene, position) => ({ scene, position }));
  const scenes = sceneId === null ? all : all.filter((s) => s.scene.id === sceneId);
  if (scenes.length === 0) return refuse(sceneId === null ? 'The project has no scenes to export.' : 'This scene is no longer in the project.');
  const total = Math.max(1, scenes.reduce((n, s) => n + s.scene.tracks.length, 0));
  let begun = 0;
  try {
    return await publishBundle(opts.outputDir, async (staging) => {
      const entries: AbletonSceneEntry[] = [];
      for (const { scene, position } of scenes) {
        entries.push(await buildScene(source, doc, scene, position, staging, warnings, (name) => {
          opts.onProgress?.(`${scene.name}: ${name}`, begun / total);
          begun += 1;
        }));
      }
      const trackCount = entries.reduce((n, e) => n + e.tracks.length, 0);
      if (trackCount === 0) throw new Error(['Nothing was exported: no track is heard or has notes.', ...warnings].join(' '));
      source.assertCurrent();
      const now = source.document();
      if (!now || now.openEpoch !== doc.openEpoch || now.seq !== doc.seq) throw new Error('The project was changed while the export ran, so nothing was exported. Try again.');
      await writeManifest(staging, makeManifest(doc.project, entries, opts.appVersion));
      return { success: true, outputDir: opts.outputDir, sceneCount: entries.length, trackCount, warnings };
    });
  } catch (err: unknown) {
    return refuse(isDiskFull(err) ? diskSpaceMessage('export to Ableton Live') : errMsg(err));
  }
}

const scenesOf = (doc: CoreDocument): CoreScene[] => doc.project.decks.find((d) => d.id === 'loop-a')?.scenes ?? [];

/** The running app: the open document, the per-track bounce and the document's notes. */
async function runningSource(): Promise<AbletonCoreSource> {
  const { activeCoreDocument } = await import('./core-document-runtime');
  const { coreBounceTrack, coreMidiBundleTracks, exportIncludeList } = await import('./core-scene-export');
  const { assertCoreOperationCurrent } = await import('./core-operation-guard');
  return {
    document: () => activeCoreDocument()?.doc ?? null,
    assertCurrent: assertCoreOperationCurrent,
    bakedTracks: async (scene) => new Set(scene.tracks.length > 0 ? await exportIncludeList(scene, new Set()) : []),
    renderTrack: async (trackId) => {
      const r = await coreBounceTrack(trackId, { lockHeld: true });
      return { wavPath: r.renderedPath, warnings: (r.renderWarnings ?? []).map((w) => w.replace(/^[A-Z_]+: /, '')) };
    },
    trackNotes: async (track, scene, bpm) => (await coreMidiBundleTracks([track], scene, bpm)).tracks[0]?.clips ?? null,
  };
}

/**
 * Send a scene (`sceneId`), or with null the whole open project, to the folder where Ableton Live finds it. The buttons
 * and the agent tools both run this, under the render lock from the first track to the last.
 */
export async function sendToAbleton(sceneId: string | null, onProgress?: (detail: string, done: number) => void): Promise<AbletonExportResult> {
  const { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, runInCoreOperationGuard } = await import('./core-operation-guard');
  const { enginesEnded } = await import('./engine-gone');
  const { getCurrentCoreProject } = await import('./core-project-state');
  if (!getCurrentCoreProject()) return { success: false, warnings: [], error: 'No project is open.' };
  const engine = enginesEnded();
  const guard = composeCoreOperationGuards(
    currentCoreOperationGuard(),
    captureCoreOperationGuard('Another project was opened while the export ran, so nothing was exported.'),
    () => {
      if (enginesEnded() !== engine) throw new Error('The audio engine stopped while the export ran, so nothing was exported. Try again.');
    }
  );
  return runInCoreOperationGuard(guard, () =>
    runUnderAbletonExportLock(async (report) => {
      const source = await runningSource();
      const doc = source.document();
      const scene = sceneId === null || !doc ? null : scenesOf(doc).find((s) => s.id === sceneId);
      const name = [doc?.project.name || 'Project', ...(scene ? [scene.name] : [])].join(' - ');
      return writeAbletonBundle(source, sceneId, {
        outputDir: await abletonBundlePath(name),
        appVersion: await bundleAppVersion(),
        onProgress: (detail, done) => {
          report('render', detail);
          onProgress?.(detail, done);
        },
      });
    })
  );
}
