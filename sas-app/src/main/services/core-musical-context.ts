import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, type CoreOperationGuard } from './core-operation-guard';
import { coreSceneContractSnapshot, requireCoreSceneContract } from './core-scene-contract-service';
/**
 * S-497 r2 (red team B3): a core project's musical context and scene meter, read from the S3 document. One place,
 * used by the routed `getMusicalContext` AND by the host's own implementation (`PluginHostImpl.getMusicalContext`,
 * `assertSceneMeterSupported`), so every internal caller (`generateWithLLM`'s context prefix, `postProcessMidi`'s
 * scale enforcement, the meter gate) reads the core document on a core project instead of the legacy fallback
 * (C major, 4/4, 4 bars, no chords).
 *
 * Leaf-ish on purpose (the store, the adapter, the chord helpers): `plugin-host-impl.ts` imports it statically.
 */

import type { MusicalContext } from '../../shared/types/plugin-sdk.types';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreScene, type CoreDocument, type CoreScene } from './core-document';
import { coreChordProgression } from './core-dto-adapter';
import { coreSceneGenre } from './core-meta';
import { collapseChordTiming, expandStoredChordsToTiming } from './chord-timing';

/** The scene a host call is about: the one named, else loop-a's active one; null when neither is in the document. */
export function coreSceneFor(doc: CoreDocument, sceneId: string | null | undefined): CoreScene | null {
  // N3: a document without a loop-a session entry reads as "no active scene", never a TypeError.
  const id = sceneId ?? doc.session.decks?.['loop-a']?.activeSceneId ?? null;
  return id ? (findCoreScene(doc.project, id)?.scene ?? null) : null;
}

/** The musical context of `sceneId` (or loop-a's active scene) on the open core project; null when none is open. */
export function coreMusicalContextFor(sceneId: string | null | undefined): MusicalContext | null {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return null;
  const scene = coreSceneFor(doc, sceneId);
  const bpm = doc.project.tempo;
  if (!scene) {
    return { key: 'C', mode: 'major', bpm, bars: 4, genre: null, timeSignature: `${doc.project.meter.num}/${doc.project.meter.den}`, chordProgression: [], contractPrompt: null };
  }
  const { progression } = coreChordProgression(scene);
  return {
    key: scene.key?.tonic ?? 'C',
    mode: scene.key?.mode ?? 'major',
    bpm,
    bars: scene.lengthBars,
    // r3: the genre is the scene's `app.genre` meta (S6, core-meta.ts); the contract prompt has no home yet.
    genre: coreSceneGenre(scene),
    timeSignature: `${scene.meter.num}/${scene.meter.den}`,
    chordProgression: collapseChordTiming(expandStoredChordsToTiming(progression.chords, 4 / scene.meter.den)),
    contractPrompt: coreSceneContractSnapshot(scene).prompt,
  };
}

/** The `N/D` meter of a scene of the open core project, or null (no core project, or no such scene). */
export function coreSceneMeter(sceneId: string | null | undefined): string | null {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return null;
  const scene = coreSceneFor(doc, sceneId);
  return scene ? `${scene.meter.num}/${scene.meter.den}` : null;
}

/** Capture a concrete scene before hydration; later async assembly can revalidate this exact prompt/session. */
export async function readCoreMusicalContextSnapshotFor(sceneId: string | null | undefined): Promise<{ sceneId: string | null; context: MusicalContext; check: CoreOperationGuard } | null> {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return null;
  const scene = coreSceneFor(doc, sceneId);
  const capturedId = scene?.id ?? null;
  const session = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('Project changed while reading musical context.'));
  if (capturedId) await requireCoreSceneContract(capturedId);
  session();
  const current = activeCoreDocument()?.doc;
  const now = capturedId && current ? findCoreScene(current.project, capturedId)?.scene : null;
  if (capturedId && !now) throw new Error('CONTRACT_PROMPT_UNAVAILABLE: scene removed');
  const signature = (): string => {
    const d = activeCoreDocument()?.doc;
    const s = capturedId && d ? findCoreScene(d.project, capturedId)?.scene : null;
    if (!capturedId) return '';
    if (!s) throw new Error('CONTRACT_PROMPT_UNAVAILABLE: scene removed');
    const view = coreSceneContractSnapshot(s);
    if (!['ready', 'absent'].includes(view.status)) throw new Error(`CONTRACT_PROMPT_UNAVAILABLE: ${view.status}`);
    return JSON.stringify([view.ref, view.status, view.prompt]);
  };
  const expected = signature();
  const check = (): void => { session(); if (signature() !== expected) throw new Error('CONTRACT_PROMPT_UNAVAILABLE: prompt changed during context assembly'); };
  // An explicitly missing scene must not fall back to a newly focused scene after the await.
  const context = coreMusicalContextFor(capturedId ?? '__no_core_scene__');
  if (!context) return null;
  check(); return { sceneId: capturedId, context, check };
}
export async function readCoreMusicalContextFor(sceneId: string | null | undefined): Promise<MusicalContext | null> {
  const read = await readCoreMusicalContextSnapshotFor(sceneId);
  read?.check(); return read?.context ?? null;
}
