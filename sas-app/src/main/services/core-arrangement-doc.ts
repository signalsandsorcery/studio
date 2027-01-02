/**
 * S-502 (L5 slice S7; doc 12 §2.3 arrangement row, §2.6, §5.2 S7; ADR 0008 D2/D3 and its amendment; S-486 D12/D13):
 * a core project's arrangement, as the app reads and writes it.
 *
 *   - **Which arrangement.** S-516 (KI-7; core `parity-1` acc3950): `project.snapshot.arrangements` lists them
 *     (`{id, name, headSeq, readOnly, addedSeq}`), read from the S3 document store; S7's read of the package's
 *     `manifest.json` is gone. One listed arrangement is the project's (S-105: one per project); none means "no
 *     arrangement yet"; more than one is refused rather than guessed; a core that lists none at all (before acc3950)
 *     reads as unreadable.
 *   - **Create.** S-516 (KI-7): `intent.submit {command: 'arrangement.insert', params: {arrangementId, doc}}`, alone
 *     (never a batch member, never `applyOps`' `create_arrangement`, which the core refuses there): the document is
 *     the contract's own, "Start arrangement" seeded from the core catalog (every scene once, scene-list order).
 *   - **Reads** are `arrangement.getDoc` through the ONE arrangement client of the engine connection
 *     (arrangement-doc-client.ts), built with this launch's batch-id minter (D12), so every step it sends is exact on a
 *     re-send.
 *   - **The catalog** is built from the S3 document store exactly as the core builds the one it validates ops against
 *     (`arr_ops.rs` `catalog_of`): every scene of every deck in document order, "Scene N" for an unnamed (or uuid-named)
 *     scene, the meter as "num/den", and each track's panel = its owning panel (`app.owner`; S-522: core `parity-2`
 *     a4533fe's `catalog_of` reads the same, so the app's catalog and the core's agree).
 *   - **Session.** At open and close the client forgets its heads (`noteArrangementSessionChanged`). After an open:
 *     the arrangement's in-flight remote chunk, if any, is re-sent exactly (obligation 8), and the song lyrics are
 *     reconciled with the arrangement's placements (ADR 0006 D28: side files are not rolled back with an undo or a
 *     replayed tail, so the open repairs the document), written with `ifSha` so a concurrent writer is never
 *     overwritten.
 *
 * With no core project open nothing here runs (the legacy pin: the C++ engine serves none of these methods).
 */

import { randomUUID } from 'crypto';
import {
  asArrangementId,
  asSceneId,
  asTrackId,
  seedDoc,
  emptyDoc,
  type ArrangementDoc,
  type CatalogScene,
  type CatalogTrack,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';

import type { ArrangementDocClient, ArrangementDocTransport } from '../../audio-engine/arrangement-doc-client';
import { arrangementDocClientOf, noteArrangementSessionChanged } from '../../audio-engine/arrangement-doc-client';
import { launchBatchIdMinter } from '../../audio-engine/arrangement-batch-ids';
import type { ArrangementUndoTop } from '../../audio-engine/arrangement-doc-rpc';
import { coreAssetKinds, type CoreAssetKinds } from './core-mix-assets';
import { coreScenes, type CoreArrangementListing, type CoreDocument, type CoreProjectModel, type CoreTrack } from './core-document';
import type { Song } from './core-arrangement-ahead';
import type { CoreArrangementState } from './core-arrangement-transport';
import { activeCoreDocument } from './core-document-runtime';
import { getCurrentCoreProject, type CoreProjectState } from './core-project-state';
import type { CoreWriteResult } from './core-intents';
import { summarizeArrangement, type ArrangementSummaryView, type InstanceSummary } from './arranger/arrangement-editing';
import { placementsOf, reconcileSongLyrics } from './arranger/song-lyrics-store';
import type { ChorusPlacement } from '../../shared/song-lyrics/chorus-rule';
import { coreTrackRole } from './core-meta';

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Why a core project has no arrangement the app can use. */
export type CoreArrangementAbsence = 'none' | 'several' | 'unreadable' | 'no-project';

export const CORE_ARRANGEMENT_ABSENCE_WORDS: Readonly<Record<CoreArrangementAbsence, string>> = {
  none: 'This project has no arrangement yet: arrangement_start makes one',
  several: 'This project holds more than one arrangement; the app uses one per project and will not guess which',
  unreadable: "The engine did not list this project's arrangements (it is older than this app)",
  'no-project': 'No project made with the new engine is open',
};

// ---------------------------------------------------------------------------------------------------------------
// Which arrangement (S-516: the snapshot's list)
// ---------------------------------------------------------------------------------------------------------------

/** The arrangement ids a core document lists (sorted); null when the core lists none (a core before acc3950). */
export function coreArrangementIdsOf(doc: Pick<CoreDocument, 'arrangements'> | null | undefined): string[] | null {
  const list = doc?.arrangements;
  if (list === undefined || list === null) return null;
  return [...new Set(list.map((a) => a.id).filter((id) => id.length > 0))].sort();
}

let listingOverride: (() => CoreArrangementListing[] | null) | null = null;

/** Test seam: the arrangements the open project lists (null: the held snapshot's). */
export function _setCoreArrangementListingForTests(next: (() => CoreArrangementListing[] | null) | null): void {
  listingOverride = next;
}

/** A listing entry, for tests and fakes. */
export function arrangementListing(id: string, extra: Partial<CoreArrangementListing> = {}): CoreArrangementListing {
  return { id, name: 'Arrangement', headSeq: 0, readOnly: null, addedSeq: 0, ...extra };
}

/** The open core project's arrangement id, or why there is none (from `doc`, default: the held document). */
export function coreProjectArrangementId(
  doc?: Pick<CoreDocument, 'arrangements' | 'project'> | null
): { ok: true; arrangementId: string } | { ok: false; absence: CoreArrangementAbsence } {
  let ids: string[] | null;
  if (listingOverride) {
    if (!getCurrentCoreProject()) return { ok: false, absence: 'no-project' };
    ids = coreArrangementIdsOf({ arrangements: listingOverride() });
  } else {
    const held = doc === undefined ? activeCoreDocument()?.doc : doc;
    if (!held) return { ok: false, absence: 'no-project' };
    ids = coreArrangementIdsOf(held);
  }
  if (ids === null) return { ok: false, absence: 'unreadable' };
  if (ids.length === 0) return { ok: false, absence: 'none' };
  if (ids.length > 1) return { ok: false, absence: 'several' };
  return { ok: true, arrangementId: ids[0] };
}

// ---------------------------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------------------------

let clientOverride: (() => Promise<ArrangementDocClient>) | null = null;

/** Test seam: the arrangement client (null: the shared engine's, with this launch's minter). */
export function _setCoreArrangementClientForTests(next: (() => Promise<ArrangementDocClient>) | null): void {
  clientOverride = next;
}

/** The engine connection's ONE arrangement client, sending D12 batch ids. */
export async function coreArrangementClient(): Promise<ArrangementDocClient> {
  if (clientOverride) return clientOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  const engine: ArrangementDocTransport = await getSharedEngine();
  return arrangementDocClientOf(engine, { batchIds: launchBatchIdMinter() });
}

// ---------------------------------------------------------------------------------------------------------------
// The catalog (the core's own rule)
// ---------------------------------------------------------------------------------------------------------------

/** S5's ownership on core projects: the panel that owns a track is its `meta['app.owner']`. */
function ownerOf(t: CoreTrack): string | null {
  const v = t.meta['app.owner'];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * The scene catalog of a core project. Scenes as the core builds them (`arr_ops.rs` `catalog_of`: every scene of every
 * deck in document order, "Scene N" for an unnamed or uuid-named scene, the meter as "num/den"). r2 (B1, mgmt ruling):
 * a track's `panelId` is its owning panel's plugin id (`app.owner`), as the legacy catalog's is, NOT the bus's
 * `generatorType` (`midi` / `audio` / ..., shared by many panels). S-522: the core's own `catalog_of` does the same
 * since `parity-2` a4533fe (S-503 (6), KI-14 closed): no app-side workaround remains. Pure.
 */
export function coreSceneCatalog(p: CoreProjectModel, assets?: CoreAssetKinds): SceneCatalog {
  const scenes: CatalogScene[] = [];
  const tracks: CatalogTrack[] = [];
  for (const { scene: s, position } of coreScenes(p)) {
    const name = s.name === '' || UUID_LIKE.test(s.name) || s.name === s.id ? `Scene ${position + 1}` : s.name;
    scenes.push({ id: asSceneId(s.id), name, loopBars: s.lengthBars, meter: `${s.meter.num}/${s.meter.den}` });
    for (const t of s.tracks) {
      tracks.push({
        id: asTrackId(t.id),
        homeSceneId: asSceneId(s.id),
        panelId: ownerOf(t),
        role: coreTrackRole(t),
        name: t.name,
        // Hits, risers and shots, which the arrangement places as assets ({@link coreAssetKinds}).
        ...(assets?.has(t.id) ? { assetKind: assets.get(t.id)! } : {}),
        // `catalog_of` carries the typed alt-group pair (ADR 0008 Q4 built), absent when none
        ...(t.altGroupId !== undefined && t.altOrder !== undefined ? { altGroupId: t.altGroupId, altOrder: t.altOrder } : {}),
      });
    }
  }
  return { scenes, tracks };
}

/** The tracks that Compose does not play: muted there, by themselves or with their bus. */
export function mutedInCompose(p: CoreProjectModel): Set<string> {
  return new Set(coreScenes(p).flatMap(({ scene: { tracks, buses } }) =>
    tracks.filter(({ muted, busId }) => muted || buses.some((bus) => bus.id === busId && bus.muted)).map(({ id }) => id)));
}

// ---------------------------------------------------------------------------------------------------------------
// The read
// ---------------------------------------------------------------------------------------------------------------

export interface CoreArrangementRead {
  arrangementId: string;
  doc: ArrangementDoc;
  /** The arrangement's head seq (the next step's base). */
  seq: number;
  undoTop: ArrangementUndoTop | null;
  catalog: SceneCatalog;
  summary: ArrangementSummaryView;
  /** Song order (instances whose variant or scene is gone are not placements), as `getArrangementOutline` has it. */
  placements: ChorusPlacement[];
}

export type CoreArrangementReadResult =
  | { ok: true; data: CoreArrangementRead }
  | { ok: false; absence: CoreArrangementAbsence; error: string; errorCode: string };

function absent(absence: CoreArrangementAbsence): CoreArrangementReadResult {
  return { ok: false, absence, error: CORE_ARRANGEMENT_ABSENCE_WORDS[absence], errorCode: absence === 'no-project' ? 'NO_PROJECT' : 'NO_ARRANGEMENT' };
}

/** Song order from a summary (pure; the legacy `songLyricsTarget` rule). */
export function placementsFromSummary(doc: ArrangementDoc, summary: ArrangementSummaryView): ChorusPlacement[] {
  return summary.instances
    .filter((i) => i.sceneId !== '' && !!doc.variants[i.variantId as keyof typeof doc.variants])
    .map((i) => ({ instanceId: i.instanceId, sceneId: i.sceneId }));
}

/** Where a section ends, in quarter notes from the song's start. */
export function sectionEndQn(i: Pick<InstanceSummary, 'startQn' | 'lengthBars' | 'meter'>): number {
  const [num, den] = i.meter.split('/').map((x) => Number(x));
  const qnPerBar = Number.isFinite(num) && Number.isFinite(den) && den > 0 ? (num * 4) / den : 4;
  return i.startQn + i.lengthBars * qnPerBar;
}

/** Where the song ends, in quarter notes: the end of its last section. What rings on after it is not in it. */
export function songEndQn(summary: Pick<ArrangementSummaryView, 'instances'>): number {
  return Math.max(0, ...summary.instances.map(sectionEndQn));
}

/** The open core project's arrangement: its document from the core, the catalog from the S3 store. */
export async function readCoreArrangement(): Promise<CoreArrangementReadResult> {
  const active = activeCoreDocument();
  if (!active) return absent('no-project');
  const which = coreProjectArrangementId(active.doc);
  if (!which.ok) return absent(which.absence);
  const client = await coreArrangementClient();
  const r = await client.getDoc(which.arrangementId);
  if (!r.ok || !r.data) {
    return { ok: false, absence: 'unreadable', error: r.error ?? 'arrangement.getDoc failed', errorCode: r.errorCode ?? 'ENGINE_ERROR' };
  }
  if (!r.data.doc) return absent('none');
  const assets = await coreAssetKinds((activeCoreDocument() ?? active).doc.project);
  // The project may have changed while the reads ran: never answer with another project's catalog.
  const now = activeCoreDocument();
  if (!now || now.state.id !== active.state.id) return absent('no-project');
  const catalog = coreSceneCatalog(now.doc.project, assets);
  const summary = summarizeArrangement(r.data.doc, catalog);
  return {
    ok: true,
    data: {
      arrangementId: which.arrangementId,
      doc: r.data.doc,
      seq: r.data.seq,
      undoTop: client.knownUndoTop(which.arrangementId) ?? null,
      catalog,
      summary,
      placements: placementsFromSummary(r.data.doc, summary),
    },
  };
}

/** Where the open project's sections lie, for the order in which its layers are heard; null when it cannot be read. */
export async function readArrangedSong(s: Pick<CoreArrangementState, 'sampleRate' | 'loopRange'>): Promise<Song | null> {
  // Without it the layers are rendered all the same, in the order they came.
  const read = await readCoreArrangement().catch(() => null);
  const bpm = activeCoreDocument()?.doc.project.tempo;
  if (!read?.ok || !bpm) return null;
  const { loopRange: loop, sampleRate } = s;
  return { sections: read.data.summary, bpm, loop: loop && sampleRate > 0 ? { start: loop.startFrame / sampleRate, end: loop.endFrame / sampleRate } : null };
}

// ---------------------------------------------------------------------------------------------------------------
// Create (S-516, KI-7)
// ---------------------------------------------------------------------------------------------------------------

export type CoreArrangementCreateResult =
  | { ok: true; arrangementId: string; created: boolean; seq: number | null; instanceCount: number }
  | { ok: false; errorCode: string; error: string; retryable: boolean };

/** How long "Start arrangement" waits for a save that is under way. */
const SAVE_WAIT_MS = 30_000;

/**
 * The core counterpart of the workspace's `createArrangement`: the project's ONE arrangement (S-105), added by
 * `intent.submit {command: 'arrangement.insert', params: {arrangementId, doc}}`. `seed` (default true) is "Start
 * arrangement": every scene once, in the core's scene order, each a fresh all-on variant (the contract's `seedDoc`,
 * deterministic, never AI; `newId` makes the arrangement's id only). A project that already lists one answers it
 * (`created: false`); several, or a core that lists none at all, are refused rather than guessed. Waits (bounded) for
 * the store to list it.
 */
export async function createCoreArrangement(
  opts: { name?: string; seed?: boolean; newId?: () => string } = {}
): Promise<CoreArrangementCreateResult> {
  const active = activeCoreDocument();
  if (!active) return { ok: false, errorCode: 'NO_PROJECT', error: CORE_ARRANGEMENT_ABSENCE_WORDS['no-project'], retryable: false };
  const which = coreProjectArrangementId(active.doc);
  if (which.ok) return { ok: true, arrangementId: which.arrangementId, created: false, seq: null, instanceCount: 0 };
  if (which.absence !== 'none') {
    return { ok: false, errorCode: which.absence === 'several' ? 'NO_ARRANGEMENT' : 'ENGINE_ERROR', error: CORE_ARRANGEMENT_ABSENCE_WORDS[which.absence], retryable: false };
  }
  const newId = opts.newId ?? ((): string => randomUUID());
  const arrangementId = asArrangementId(newId());
  const name = opts.name ?? 'Arrangement';
  const init = { arrangementId, projectId: active.state.uuid, name };
  // The seed's instance and variant ids are the contract's own (`<arrangementId>:i<n>` / `:v<n>`, deterministic).
  const doc: ArrangementDoc = opts.seed === false ? emptyDoc(init) : seedDoc(coreSceneCatalog(active.doc.project), null, init);
  const { submitCoreIntents } = await import('./core-write-context');
  // The project may have changed while the catalog was read: never insert into another project.
  if (activeCoreDocument()?.state.id !== active.state.id) {
    return { ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING', error: 'The project changed before the arrangement was made; nothing was added.', retryable: false };
  }
  const insert = () => submitCoreIntents([{ command: 'arrangement.insert', params: { arrangementId, doc } }]);
  let r = await insert();
  // A slow disk is still at the save before this one: nothing was added, and the same request goes through once that is done.
  for (const until = Date.now() + SAVE_WAIT_MS; !r.ok && r.errorCode === 'WRITER_BUSY' && Date.now() < until; r = await insert()) {
    await new Promise((next) => setTimeout(next, 250));
    if (activeCoreDocument()?.state.id !== active.state.id) break;
  }
  if (!r.ok) return { ok: false, errorCode: r.errorCode, error: r.error, retryable: r.retryable };
  return { ok: true, arrangementId, created: true, seq: r.data.seq, instanceCount: Object.keys(doc.instances ?? {}).length };
}

// ---------------------------------------------------------------------------------------------------------------
// The session: resume the in-flight chunk, reconcile the lyrics (D28)
// ---------------------------------------------------------------------------------------------------------------

export interface CoreArrangementSessionDeps {
  read(): Promise<CoreArrangementReadResult>;
  /** The persisted in-flight remote chunk of this arrangement re-sent exactly (obligation 8). */
  resumeInFlight(documentId: string, arrangementId: string, packagePath: string, stillOpen: () => boolean): Promise<{ kind: string }>;
  readLyrics(arrangementId: string): Promise<CoreWriteResult<{ doc: import('../../shared/types/song-lyrics.types').SongLyrics | null; sha: string | null }>>;
  writeLyrics(arrangementId: string, doc: import('../../shared/types/song-lyrics.types').SongLyrics, ifSha: string | null): Promise<CoreWriteResult<unknown>>;
  emitLyricsChanged(projectId: string, arrangementId: string, instanceIds: string[]): void;
  stillOpen(projectId: string): boolean;
  now(): number;
  warn(m: string): void;
}

export type CoreArrangementOpenOutcome =
  | { kind: 'no-arrangement'; absence: CoreArrangementAbsence }
  | { kind: 'done'; resumed: string; lyrics: 'none' | 'unchanged' | 'reconciled' | 'conflict' | 'failed' }
  | { kind: 'superseded' }
  | { kind: 'read-only' };

/**
 * After a core open: re-send the in-flight chunk, then reconcile the song lyrics with the arrangement's placements.
 * Never throws; a failure is logged and the open stands.
 */
export async function afterCoreArrangementOpen(
  state: Pick<CoreProjectState, 'id' | 'uuid' | 'path' | 'readOnly'> & { identity?: CoreProjectState['identity'] },
  d: CoreArrangementSessionDeps
): Promise<CoreArrangementOpenOutcome> {
  try {
    // r2 (N10): a read-only open takes no writes; nothing to resume or reconcile.
    if (state.readOnly) return { kind: 'read-only' };
    const first = await d.read();
    if (!first.ok) {
      // r2 (N11): say why the session's follow-up did not run (a document never adopted reads as no project).
      if (first.absence === 'no-project' || first.absence === 'unreadable') d.warn(`[CoreArrangement] after-open step skipped: ${first.error}`);
      return { kind: 'no-arrangement', absence: first.absence };
    }
    if (!d.stillOpen(state.id)) return { kind: 'superseded' };
    // r2 (S5): only a settled identity resumes: a copy still pending re-identification carries the original's
    // `project.id`, so the original's chunk would land in the copy.
    const identityOk = state.identity?.state === 'ok';
    const resumed = identityOk ? await d.resumeInFlight(state.uuid, first.data.arrangementId, state.path, () => d.stillOpen(state.id)) : { kind: 'identity-not-settled' };
    if (!d.stillOpen(state.id)) return { kind: 'superseded' };
    // A resumed chunk moves the arrangement: reconcile against the document as it is now.
    // r3 (R2-N4): `blocked` committed a chunk too: re-read whenever the resume may have moved the arrangement.
    const cur = resumed.kind === 'applied' || resumed.kind === 'resynced' || resumed.kind === 'blocked' ? await d.read() : first;
    if (!cur.ok) return { kind: 'done', resumed: resumed.kind, lyrics: 'failed' };
    const lyrics = await d.readLyrics(cur.data.arrangementId);
    if (!lyrics.ok) {
      d.warn(`[CoreArrangement] the song lyrics could not be read at open: ${lyrics.errorCode}: ${lyrics.error}`);
      return { kind: 'done', resumed: resumed.kind, lyrics: 'failed' };
    }
    if (!lyrics.data.doc) return { kind: 'done', resumed: resumed.kind, lyrics: 'none' };
    const next = reconcileSongLyrics(lyrics.data.doc, placementsOf(cur.data.doc), d.now());
    if (!next) return { kind: 'done', resumed: resumed.kind, lyrics: 'unchanged' };
    if (!d.stillOpen(state.id)) return { kind: 'superseded' };
    const w = await d.writeLyrics(cur.data.arrangementId, next.doc, lyrics.data.sha);
    if (!w.ok) {
      // SIDE_CONFLICT: another writer moved the document since the read; its write already reflects the placements
      // it saw, and the next arrangement change reconciles again. Never overwritten.
      const conflict = w.errorCode === 'SIDE_CONFLICT';
      d.warn(`[CoreArrangement] the song lyrics reconcile at open was not written: ${w.errorCode}: ${w.error}`);
      return { kind: 'done', resumed: resumed.kind, lyrics: conflict ? 'conflict' : 'failed' };
    }
    d.emitLyricsChanged(state.id, cur.data.arrangementId, next.instanceIds);
    return { kind: 'done', resumed: resumed.kind, lyrics: 'reconciled' };
  } catch (err) {
    d.warn(`[CoreArrangement] after-open step failed (the open stands): ${err instanceof Error ? err.message : String(err)}`);
    return { kind: 'done', resumed: 'failed', lyrics: 'failed' };
  }
}

/** The app's deps of {@link afterCoreArrangementOpen}. */
export function defaultCoreArrangementSessionDeps(): CoreArrangementSessionDeps {
  return {
    read: readCoreArrangement,
    resumeInFlight: async (documentId: string, arrangementId: string, packagePath: string, stillOpen: () => boolean): Promise<{ kind: string }> => {
      const { CoreRemoteApplier, inFlightChunkStore } = await import('./core-arrangement-remote');
      const client = await coreArrangementClient();
      // No cloud lineage on a core project yet (the push needs renders, core ask S7-3): a resync stays due.
      // r3 (R2-S1): resume runs only once the identity is ok, so the documentId is the authority (a moved package's
      // record is re-homed).
      return new CoreRemoteApplier({ client, store: inFlightChunkStore(), packagePath, stillOpen, identityOk: true }).resume(documentId, arrangementId);
    },
    readLyrics: async (arrangementId) => (await import('./core-song-lyrics')).readCoreSongLyrics(arrangementId),
    writeLyrics: async (arrangementId, doc, ifSha) => (await import('./core-song-lyrics')).writeCoreSongLyrics(arrangementId, doc, ifSha),
    emitLyricsChanged: (projectId: string, arrangementId: string, instanceIds: string[]): void => {
      void (async (): Promise<void> => {
        const [{ DomainEventBus }, { songLyricsChangedEvent }] = await Promise.all([
          import('./domain-event-bus'),
          import('./arranger/song-lyrics-service'),
        ]);
        DomainEventBus.getInstance().emit(songLyricsChangedEvent(projectId, arrangementId, { instanceIds }, 'arrangement'));
      })();
    },
    stillOpen: (projectId: string): boolean => getCurrentCoreProject()?.id === projectId,
    now: (): number => Date.now(),
    warn: (m: string): void => console.warn(m),
  };
}

/**
 * The lifecycle's hook (core-project-session.ts): every open and close moves the arrangement session (the client
 * forgets its heads); an open then runs {@link afterCoreArrangementOpen} in the background.
 */
export function onCoreArrangementSession(kind: 'opened' | 'closed', state?: CoreProjectState): void {
  noteArrangementSessionChanged();
  // S-661: the pane's session state (arrange mode, redo depth) belongs to the project that was open.
  void import('./core-arrangement-pane').then((m) => m.noteCorePaneSessionChanged()).catch(() => undefined);
  if (kind !== 'opened' || !state) return;
  void afterCoreArrangementOpen(state, defaultCoreArrangementSessionDeps());
}
