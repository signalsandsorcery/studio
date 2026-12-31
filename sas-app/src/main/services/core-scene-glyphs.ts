/**
 * The 3D Glyphs of the open project's scenes, on Desktop: one compiler (shared/glyphs), fed with every scene of the engine's
 * document and the tracks of all panels. The scene cards show them and a published song carries them, so both are the same.
 */
import type { Scene } from '../../music-engine/models/LoopProject';
import { compileLabSceneGlyph, serializePublishedSceneGlyphRecipe, type BrowserGlyphTrackInput, type CompiledLabGlyph, type PublishedSceneGlyphRecipe } from '../../shared/glyphs/glyph-compiler';
import { pieceName } from '../../shared/sasplay/player-song';
import { coreSceneCatalog } from './core-arrangement-doc';
import { coreScenes, type CoreDocument, type CoreScene, type CoreTrack } from './core-document';
import { activeCoreDocument } from './core-document-runtime';
import { coreChordProgression } from './core-dto-adapter';
import { coreSceneColor, coreTrackRole, META_REGISTRY } from './core-meta';
import { corePanelDataPort } from './core-panel-data-port';
import { getCurrentCoreProject } from './core-project-state';

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const ownerOf = (track: CoreTrack): string => text(track.meta[META_REGISTRY.track.owner]) ?? '';

/** The name of a track's sound, by what the document has for it: a new sound has a new entry there. */
const presetNames = new Map<string, string | undefined>();
const MOST_NAMES = 2_000;

async function presetName(scene: CoreScene, track: CoreTrack): Promise<string | undefined> {
  const owner = ownerOf(track);
  const entry = track.data[`${owner}/presetName`];
  const port = corePanelDataPort();
  if (!owner || entry === undefined || !port) return undefined;
  const projectRef = getCurrentCoreProject()?.id ?? '';
  const key = JSON.stringify([projectRef, track.id, entry]);
  if (presetNames.has(key)) return presetNames.get(key);
  try {
    const name = text(await port.get({ pluginId: owner, actor: 'app', projectRef }, { kind: 'scene', sceneId: scene.id }, `track:${track.id}:presetName`));
    if (presetNames.size >= MOST_NAMES) presetNames.clear();
    presetNames.set(key, name);
    return name;
  } catch {
    return undefined;
  }
}

/** What an audio track plays: what its clip or its sample is called. */
function soundName(track: CoreTrack): string | undefined {
  const sample = track.meta[META_REGISTRY.track.sample] as { filename?: unknown } | null | undefined;
  return text(track.audioClips[0]?.meta?.[META_REGISTRY.audioClip.description]) ?? text(sample?.filename);
}

async function glyphTracks(doc: CoreDocument): Promise<BrowserGlyphTrackInput[]> {
  const places = coreScenes(doc.project).flatMap(({ scene }) => scene.tracks.map((track) => ({ scene, track })));
  const read = await activeCoreDocument()?.store.getClips(places.map(({ track }) => track.clipId)).catch(() => null);
  const notes = new Map(read?.ok ? read.data.map((clip) => [clip.id, clip.notes.length]) : []);
  return Promise.all(places.map(async ({ scene, track }) => {
    const count = notes.get(track.clipId);
    return {
      id: track.id, sceneId: scene.id, pluginId: ownerOf(track), name: track.name, role: coreTrackRole(track), bars: scene.lengthBars,
      presetHint: track.audioClips.length ? soundName(track) : await presetName(scene, track),
      // Sound from a file has no notes, which says nothing about how full it is.
      noteCount: track.audioClips.length && !count ? undefined : count,
    };
  }));
}

function glyphScene(scene: CoreScene, position: number, name: string): Scene {
  const { progression } = coreChordProgression(scene);
  const transition = scene.kind.type === 'transition' ? scene.kind : null;
  return {
    id: scene.id, name, displayName: name, position, color: coreSceneColor(scene) ?? '#3B82F6',
    chordProgression: {
      // Without a key the compiler takes a hue from the scene's id.
      key: progression.key as Scene['chordProgression']['key'],
      chords: progression.chords.map(({ root, quality }) => `${root}:${quality || 'maj'}`) as Scene['chordProgression']['chords'],
      barsPerChord: progression.barsPerChord, locked: progression.locked,
    },
    bars: scene.lengthBars, startBar: 0, engineFolderId: null, collapsed: false, timeSignature: `${scene.meter.num}/${scene.meter.den}`, createdAt: new Date(0),
    ...(transition ? { sceneType: 'transition' as const, transitionFromSceneId: transition.from, transitionToSceneId: transition.to } : {}),
  };
}

/** Every scene of the project, by its id. */
export async function coreSceneGlyphs(doc: CoreDocument | undefined = activeCoreDocument()?.doc): Promise<Record<string, CompiledLabGlyph>> {
  if (!doc) return {};
  const names = new Map(coreSceneCatalog(doc.project).scenes.map(({ id, name }) => [String(id), name]));
  const scenes = coreScenes(doc.project).map(({ scene, position }) => glyphScene(scene, position, names.get(scene.id) ?? scene.name));
  const tracks = await glyphTracks(doc);
  return Object.fromEntries(scenes.map((scene) => [scene.id, compileLabSceneGlyph(scene, [], [], scenes, [], tracks)]));
}

/** Each scene that the song plays, once, by the name of its first section. */
export async function publishedCoreSceneGlyphs(doc: CoreDocument, sections: readonly { sceneId?: string | null; label: string; lengthBars: number }[]): Promise<PublishedSceneGlyphRecipe[]> {
  const glyphs = await coreSceneGlyphs(doc);
  const recipes = new Map<string, PublishedSceneGlyphRecipe>();
  for (const { sceneId, label, lengthBars } of sections) {
    const glyph = sceneId ? glyphs[sceneId] : undefined;
    if (!sceneId || !glyph || lengthBars <= 0 || recipes.has(sceneId)) continue;
    recipes.set(sceneId, serializePublishedSceneGlyphRecipe({ ...glyph, label: pieceName(label, glyph.label) || glyph.label }));
  }
  return [...recipes.values()];
}
