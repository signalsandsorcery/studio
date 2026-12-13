/**
 * A DESKTOP arrangement on the web (plan §5.5, S-066; web parity S-195..S-197,
 * D-079..D-087): the same arrangement, edited from anywhere by its owner.
 *
 * - Listen: the desktop's own master (the real mix) when uploaded, else the
 *   server preview, labelled "no bus FX"; a head with no audio yet (just
 *   edited here) can be rendered on demand (S-198).
 * - Edit the ARRANGEMENT as on the desktop (sections, layers, clips,
 *   regions, fades, treatments, M / S, restore, the loop) — the mix (gain,
 *   envelopes, FX) stays the desktop's and shows read-only. Edits apply
 *   locally with the contract's applyOps and are compare-and-swapped onto
 *   the head (lib/syncSession); on a collision the later push wins, per field.
 *   Undo is per device: this device's own edits, as new ops (lib/deviceUndo).
 *   Unsynced edits survive a reload (lib/pendingStore).
 * - One history (S-199, D-081): the head is polled every 5 s while the page is
 *   seen (60 s hidden); another device's changes arrive as a toast "3 changes
 *   from your Mac · Undo" and a brief outline; the versions list every
 *   device's bursts, each restorable as one undoable batch; a push that can't
 *   merge keeps this device's version as a proposal, then carries on.
 * - On a phone (the target, D-085): the landscape phone shell
 *   (components/PhoneArranger); desktop browsers keep this page.
 * - Proposals (cloud AI on this lineage) are listed and playable, labelled,
 *   and never applied here — adopting one is the desktop's call.
 * - Share: a stable link to this page, which always opens the latest synced mix.
 */
import { useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CONTRACT_VERSION, type Op, type TrackId } from '@signalsandsorcery/arranger-contract';
import { ArrangerTimeline, buildTimelineModel, composerSilencedRows, type ArrangerFlash } from '@signalsandsorcery/arranger-ui';

import {
  headPollMs,
  useArrangementVersions,
  useContractInfo,
  useDraft,
  useDraftDoc,
  useFetchDraftDoc,
  useProject,
  useProjectHead,
  useRequestPreview,
  useShare,
  useSnapshotPoster,
  useStemUrls,
  useShareMutations,
  useSyncTransport,
  type ArrangementVersion,
} from '../api';
import { CopyButton } from '../components/CopyButton';
import { MixPlayer } from '../components/MixPlayer';
import { PhoneArranger } from '../components/PhoneArranger';
import { RemoteToast } from '../components/RemoteToast';
import { KickLevelsPanel } from '../components/KickLevelsPanel';
import { ShareLinkPanel } from '../components/ShareLinkPanel';
import { VersionsPanel } from '../components/VersionsPanel';
import { useLivePlayback } from '../audio/useLivePlayback';
import { unavailableFrom, type DocAvailability } from '../lib/availability';
import { DeviceUndo } from '../lib/deviceUndo';
import { loadPending, savePending } from '../lib/pendingStore';
import { syncChip, usePhoneLayout } from '../lib/phoneLayout';
import { resolveCatalog } from '../lib/desktopCatalog';
import { DEFAULT_PAGE_LOOP, loopSeconds, pageLoop, timelineLoop, type PageLoop } from '../lib/loopRegion';
import { arrangementUrl, publicShareUrl } from '../lib/shareLink';
import { createPlaybackPositionStore } from '../lib/playbackPosition';
import { projectArrangement } from '../lib/projectArrangement';
import { changedTargets, describeOp, remoteChangeText, RemoteUndo } from '../lib/remoteChanges';
import { whoChanged, type Attribution } from '../lib/attribution';
import { syncCopy } from '../lib/syncCopy';
import { SyncSession, type SyncSnapshot } from '../lib/syncSession';

/**
 * The web edits the ARRANGEMENT like the desktop does (S-197, D-079/D-081):
 * sections, layers, clips (and their edges, S-286), regions, fades,
 * treatments, M / S, restore, the loop. The mix stays the desktop's — lane
 * gain and gain envelopes are shown, never edited here — and new-track
 * review is the composer's.
 */
const WEB_EDITS = {
  insert: true,
  library: true,
  copy: true,
  link: true,
  resize: true,
  delete: true,
  makeUnique: true,
  paint: true,
  trim: true,
  reorder: true,
  takes: true,
  move: true,
  fade: true,
  label: true,
  treatments: true,
  mute: true,
  restore: true,
  loop: true,
  gain: false,
  newLayers: false,
} as const;

const timers = (fn: () => void, ms: number): (() => void) => {
  const handle = window.setTimeout(fn, ms);
  return () => window.clearTimeout(handle);
};

function ProposalRow({ draftId, source, status, createdAt, from }: { draftId: string; source: string | null; status: string; createdAt: string; from?: Attribution }): JSX.Element {
  const [open, setOpen] = useState(false);
  const draft = useDraft(open ? draftId : null);
  // A device's own version, kept when its edits couldn't merge (S-199): say whose.
  const what = source === 'device-snapshot' ? `Saved from ${whoChanged(from)}` : `Proposal · ${source ?? 'cloud'}`;
  return (
    <li className="proposal-row" data-status={status}>
      <span className="proposal-label">
        {what} · {new Date(createdAt).toLocaleString()} — {status}
      </span>
      {status === 'ready' && (
        <button type="button" className="link-button" onClick={() => setOpen((o) => !o)}>
          {open ? 'hide' : 'listen'}
        </button>
      )}
      {open && draft.data?.audio_url && <audio controls src={draft.data.audio_url} className="proposal-audio" />}
    </li>
  );
}

const BASE = import.meta.env.BASE_URL;

/**
 * Sharing (J18): OPT-IN and revocable — the gateway half of the share panel
 * (components/ShareLinkPanel): the desktop toolbar's inline controls, or the
 * phone's sheet (S-202).
 */
function ShareControls({ projectId, arrangementId, layout = 'inline' }: { projectId: string; arrangementId: string; layout?: 'inline' | 'sheet' }): JSX.Element {
  const share = useShare(arrangementId);
  const mutations = useShareMutations(arrangementId);
  const active = share.data?.share ?? null;
  return (
    <ShareLinkPanel
      layout={layout}
      supported={!!share.data?.supported}
      active={!!active}
      url={active?.token ? publicShareUrl(window.location.origin, BASE, active.token) : null}
      deepLink={arrangementUrl(window.location.origin, BASE, projectId, arrangementId)}
      busy={mutations.isPending}
      error={mutations.error?.message ?? null}
      // The mutations reject into `mutations.error` (shown in the panel); swallow the promise.
      onCreate={(rotate) => void mutations.create(rotate).catch(() => undefined)}
      onRevoke={() => void mutations.revoke().catch(() => undefined)}
    />
  );
}

export function ArrangementPage(): JSX.Element {
  const { projectId = '', arrangementId: idParam } = useParams<{ projectId: string; arrangementId: string }>();
  const project = useProject(projectId);
  // The head poll (S-199): 5 s while the page is seen, 60 s while hidden (the ETag makes an unchanged one free).
  const head = useProjectHead(projectId, { pollMs: () => headPollMs() });
  const contractInfo = useContractInfo();
  // /p/:id/arrangement: the project's one desktop arrangement (D-051); /p/:id/a/:arrangementId: that lineage.
  const lineage = idParam
    ? (head.data?.arrangements.find((a) => a.arrangement_id === idParam) ?? null)
    : projectArrangement(head.data);
  const arrangementId = lineage?.arrangement_id ?? idParam ?? '';
  const headDraftId = lineage?.origin === 'desktop' ? lineage.head_draft_id : null;
  // The head's audio can land later on the same draft (a desktop master, a preview): refetch when the summary says so (B3).
  const draft = useDraft(headDraftId, lineage ? `${lineage.preview_status ?? ''}:${lineage.master_source ?? ''}` : undefined);
  const firstDoc = useDraftDoc(headDraftId);
  const { phone, portrait } = usePhoneLayout();
  const preview = useRequestPreview();
  const render = {
    request: () => {
      if (headDraftId) void preview.request(headDraftId).catch(() => undefined);
    },
    busy: preview.isPending,
    error: preview.error?.message ?? null,
  };
  const transport = useSyncTransport();
  const postSnapshot = useSnapshotPoster();
  const fetchDraftDoc = useFetchDraftDoc();

  const resolved = useMemo(
    () =>
      resolveCatalog({
        gateway: draft.data?.catalog ?? firstDoc.data?.catalog ?? null,
        scenes: project.data?.scenes ?? null,
        contract: draft.data?.contract ?? null,
      }),
    [draft.data?.catalog, firstDoc.data?.catalog, project.data?.scenes, draft.data?.contract]
  );

  // One sync session per lineage, seeded from the first head doc we read.
  // Creating it and listening to it are separate effects: the listener is
  // keyed to the session instance alone, so nothing else re-rendering (the
  // draft or catalog arriving later) can tear the subscription down.
  const [session, setSession] = useState<SyncSession | null>(null);
  const [snapshot, setSnapshot] = useState<SyncSnapshot | null>(null);
  useEffect(() => {
    const seed = firstDoc.data;
    if (!seed || session) return;
    // Validate against a catalog ONLY when it is the gateway's own: a derived
    // (partial) one would drop the desktop's ops on tracks this page can't see.
    const catalog = resolved.catalog;
    setSession(
      new SyncSession(
        { draftId: seed.draft_id, doc: seed.doc },
        {
          transport,
          schedule: timers,
          catalog: resolved.complete ? resolved.catalog : undefined,
          // Never a dead end (S-199): a push that can't merge keeps this device's version as a proposal first.
          snapshot: arrangementId ? (doc) => postSnapshot(arrangementId, doc) : undefined,
          describe: (op, doc) => describeOp(op, doc, catalog),
        }
      )
    );
  }, [firstDoc.data, session, transport, resolved, arrangementId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!session) return;
    setSnapshot(session.snapshot());
    const unsubscribe = session.subscribe(setSnapshot);
    const online = (): void => session.online();
    // A gesture's end (S-199): the push goes ~1.5 s later (the hold starts on the editor's pointerdown).
    const release = (): void => session.release();
    window.addEventListener('online', online);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      unsubscribe();
      window.removeEventListener('online', online);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      session.dispose();
    };
  }, [session]);
  // The poll saw the desktop move the head: fast-forward, or rebase our edits.
  useEffect(() => {
    if (headDraftId && session) void session.remoteHead(headDraftId);
  }, [headDraftId, session]);

  // Undo per device (S-197): this device's own edits, as new ops; the other device's later changes are kept.
  const undoRef = useRef(new DeviceUndo());
  const [, bumpUndo] = useReducer((n: number) => n + 1, 0);
  const [localNotes, setLocalNotes] = useState<string[]>([]);
  // Another device's batch (S-199): a toast with Undo (its inverse as new ops, field-filtered) and an outline.
  const remoteUndoRef = useRef(new RemoteUndo());
  const [toast, setToast] = useState<{ key: number; count: number; from: Attribution | null; headDraftId: string } | null>(null);
  const [flash, setFlash] = useState<ArrangerFlash | null>(null);
  const flashCount = useRef(0);
  const outline = (targets: Omit<ArrangerFlash, 'key'>): void => setFlash({ ...targets, key: ++flashCount.current });
  useEffect(() => {
    if (!session) return;
    return session.subscribeRemote((ops, change) => {
      undoRef.current.remote(ops);
      remoteUndoRef.current.touched(ops);
      if (change && change.ops.length > 0) {
        remoteUndoRef.current.arm(change.inverse);
        setToast((t) => ({ key: (t?.key ?? 0) + 1, count: change.ops.length, from: change.from, headDraftId: change.headDraftId }));
        outline(changedTargets(change.ops, session.snapshot().doc));
      }
      bumpUndo();
    });
  }, [session]);

  // Unsynced edits survive a reload (B2): kept per arrangement, replayed onto the head on the next open.
  const restoredRef = useRef<SyncSession | null>(null);
  useEffect(() => {
    if (!session || restoredRef.current === session || !arrangementId) return;
    restoredRef.current = session;
    const stored = loadPending(arrangementId);
    if (!stored) return;
    const dropped = session.edit(stored.ops);
    setLocalNotes((n) => [
      ...n,
      `Picked up ${stored.ops.length - dropped.length} unsynced change(s) from before${dropped.length > 0 ? ` (${dropped.length} no longer applied)` : ''}.`,
    ]);
  }, [session, arrangementId]);
  useEffect(() => {
    if (snapshot && arrangementId && restoredRef.current === session) savePending(arrangementId, snapshot.baseDraftId, snapshot.pending);
  }, [snapshot, arrangementId, session]);

  // What the bundle can't play yet (S-197): greyed in the palette with the reason.
  const availability = (firstDoc.data as (typeof firstDoc.data & { availability?: DocAvailability }) | undefined)?.availability;
  const unavailable = useMemo(() => unavailableFrom(availability, resolved.catalog), [availability, resolved.catalog]);
  // Rows the desktop composer silences (S-198): shown silenced, with the reason.
  const externallyMuted = useMemo(() => composerSilencedRows(resolved.catalog), [resolved.catalog]);
  const composerSilenced = useMemo(() => Object.keys(externallyMuted ?? {}) as TrackId[], [externallyMuted]);

  const versionMismatch =
    !!contractInfo.data && contractInfo.data.contract_version !== null && contractInfo.data.contract_version !== CONTRACT_VERSION;
  const [editing, setEditing] = useState(false);
  const canEdit = !!snapshot && snapshot.status !== 'update_required' && !versionMismatch;

  // The playhead in seconds (the audio) and in beats (the timeline).
  const positionStore = useMemo(() => createPlaybackPositionStore(), []);
  const bpm = draft.data?.contract?.project_bpm ?? 120;
  const beatStore = useMemo(
    () => ({
      get: () => (positionStore.get() * bpm) / 60,
      subscribe: (fn: (beat: number) => void) => positionStore.subscribe((sec) => fn((sec * bpm) / 60)),
    }),
    [positionStore, bpm]
  );

  // The loop (S-177, D-074): on by default over the whole arrangement; the
  // ruler's markers, a drag across it, the toggle / L, a section's ⟲ change it.
  const [loopState, setLoopState] = useState<PageLoop>(DEFAULT_PAGE_LOOP);
  const totalBeats = useMemo(() => (snapshot ? buildTimelineModel(snapshot.doc, resolved.catalog).totalBeats : 0), [snapshot, resolved.catalog]);
  const timeline = useMemo(() => timelineLoop(loopState, totalBeats), [loopState, totalBeats]);
  const loop = useMemo(() => loopSeconds(timeline, bpm), [timeline, bpm]);

  // Live playback (S-198): this device's arrangement, edits included, through Web Audio.
  const stemUrls = useStemUrls(headDraftId, !!snapshot);
  const stemSources = useMemo(
    () => (stemUrls.data ? { wav: stemUrls.data.urls, sidecars: stemUrls.data.sidecars ?? null } : null),
    [stemUrls.data]
  );
  const live = useLivePlayback({
    enabled: !!snapshot,
    doc: snapshot?.doc ?? null,
    catalog: resolved.catalog,
    bpm,
    stemRefs: draft.data?.contract?.stem_refs,
    mix: draft.data?.contract?.mix,
    sources: stemSources,
    composerSilenced,
    loop: timeline,
    positionStore,
  });

  // The history (S-199): every device's bursts, newest first; Restore = one batch of new ops.
  const versions = useArrangementVersions(arrangementId, headDraftId, !!snapshot);
  const [restoring, setRestoring] = useState<string | null>(null);

  const status = syncCopy(snapshot, { versionMismatch });
  const onOps = (ops: Op[], label: string): void => {
    if (!session) return;
    remoteUndoRef.current.touched(ops);
    undoRef.current.record(label, session.apply(ops).inverse);
    bumpUndo();
  };
  // Who made the toast's batch: the batches say when the gateway attributes them; else the head's version does.
  const newest = versions.data?.versions[0];
  const toastFrom = toast ? (toast.from ?? (newest && newest.draft_id === toast.headDraftId ? newest : null)) : null;
  const remote = toast
    ? {
        text: remoteChangeText(toast.count, toastFrom),
        key: toast.key,
        onDismiss: () => setToast(null),
        onUndo:
          canEdit && remoteUndoRef.current.armed
            ? () => {
                if (!session) return;
                const { ops, skipped } = remoteUndoRef.current.take();
                const label = `Undo ${remoteChangeText(toast.count, toastFrom).replace(/^\d+ /, '')}`;
                if (ops.length > 0) {
                  const { inverse } = session.apply(ops);
                  undoRef.current.record(label, inverse);
                  outline(changedTargets(ops, session.snapshot().doc));
                }
                if (skipped > 0) setLocalNotes((n) => [...n, `${label}: kept ${skipped} change(s) made since.`]);
                setToast(null);
                bumpUndo();
              }
            : undefined,
      }
    : null;
  const restoreVersion = async (version: ArrangementVersion): Promise<void> => {
    if (!session) return;
    setRestoring(version.draft_id);
    try {
      const got = await fetchDraftDoc(version.draft_id);
      const result = session.restore(got.doc);
      if (result.ops.length === 0) {
        setLocalNotes((n) => [...n, `The arrangement is already ${version.label}.`]);
        return;
      }
      remoteUndoRef.current.touched(result.ops);
      undoRef.current.record(`Restore ${version.label}`, result.inverse);
      outline(changedTargets(result.ops, session.snapshot().doc));
      if (result.dropped.length > 0) {
        const what = [...new Set(result.dropped.map((d) => describeOp(d.op, session.snapshot().doc, resolved.catalog)))].join('; ');
        setLocalNotes((n) => [...n, `Restored ${version.label}; ${result.dropped.length} part(s) of it no longer apply here: ${what}.`]);
      }
      bumpUndo();
    } catch (error) {
      setLocalNotes((n) => [...n, `Couldn’t restore ${version.label}: ${error instanceof Error ? error.message : String(error)}`]);
    } finally {
      setRestoring(null);
    }
  };
  const versionsPanel = {
    versions: versions.data?.versions,
    loading: versions.isLoading,
    error: versions.error ? String(versions.error) : null,
    headDraftId: snapshot && snapshot.pending.length === 0 ? snapshot.baseDraftId : null,
    canRestore: canEdit,
    restoring,
    onRestore: (v: ArrangementVersion) => void restoreVersion(v),
  };
  const step = (direction: 'undo' | 'redo'): void => {
    if (!session) return;
    const next = direction === 'undo' ? undoRef.current.undo() : undoRef.current.redo();
    if (!next) return;
    remoteUndoRef.current.touched(next.ops);
    const { inverse } = next.ops.length > 0 ? session.apply(next.ops) : { inverse: [] };
    if (direction === 'undo') undoRef.current.undone(next.label, inverse);
    else undoRef.current.redone(next.label, inverse);
    if (next.skipped > 0) {
      setLocalNotes((n) => [...n, `${next.title}: kept ${next.skipped} change(s) made on your other device since.`]);
    }
    bumpUndo();
  };
  const undo = { canUndo: canEdit && undoRef.current.canUndo(), canRedo: canEdit && undoRef.current.canRedo(), onUndo: () => step('undo'), onRedo: () => step('redo') };
  const onUndoKeys = (event: ReactKeyboardEvent): void => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z' || !editing) return;
    event.preventDefault();
    step(event.shiftKey ? 'redo' : 'undo');
  };
  const notes = [...(snapshot?.notes ?? []), ...localNotes];
  const onSeek = (beat: number): void => {
    positionStore.set((beat * 60) / bpm);
    live.seek(beat);
  };
  const onLoopChange = (next: { startBeat: number; endBeat: number; enabled: boolean }): void => setLoopState(pageLoop(next, totalBeats));

  if (head.isLoading || project.isLoading) return <p className="status">Loading…</p>;
  if (head.error) {
    return (
      <p className="status error">
        {String(head.error)} <CopyButton text={String(head.error)} />
      </p>
    );
  }
  if (!lineage || lineage.origin !== 'desktop') {
    return (
      <div className="page">
        <p className="breadcrumb">
          <Link to={`/p/${projectId}`}>← Project</Link>
        </p>
        <p className="status">
          {idParam
            ? 'This arrangement isn’t a synced desktop arrangement (or no longer exists).'
            : 'No arrangement yet — arrange this project in the desktop app; it appears here once it syncs.'}
        </p>
      </div>
    );
  }

  if (phone && snapshot) {
    return (
      <PhoneArranger
        projectId={projectId}
        title={lineage.title ?? snapshot.doc.name ?? 'Arrangement'}
        doc={snapshot.doc}
        catalog={resolved.catalog}
        bpm={bpm}
        draft={draft.data}
        positionStore={positionStore}
        beatStore={beatStore}
        timeline={timeline}
        loop={loop}
        onLoopChange={onLoopChange}
        onSeek={onSeek}
        canEdit={canEdit}
        capabilities={WEB_EDITS}
        onOps={onOps}
        unavailable={unavailable}
        externallyMuted={externallyMuted}
        sync={syncChip(snapshot, versionMismatch)}
        render={render}
        live={live}
        outOfDate={(snapshot?.pending.length ?? 0) > 0}
        notes={notes}
        portrait={portrait}
        undo={undo}
        remote={remote}
        flash={flash}
        versions={versionsPanel}
        share={<ShareControls projectId={projectId} arrangementId={arrangementId} layout="sheet" />}
        onGestureStart={() => session?.hold()}
      />
    );
  }

  return (
    <div className="page arrangement-page" onKeyDown={onUndoKeys}>
      <p className="breadcrumb">
        <Link to={`/p/${projectId}`}>← {project.data?.title || 'Project'}</Link>
      </p>
      <h1>{lineage.title ?? snapshot?.doc.name ?? 'Desktop arrangement'}</h1>
      <p className={`sync-status ${status.tone}`} role="status">
        {status.text}
        {(status.tone === 'error' || status.tone === 'warn') && (
          <>
            {' '}
            <CopyButton text={status.text} />
          </>
        )}
      </p>

      {live.available && (
        <p className="live-transport">
          <button type="button" className="primary" data-sas-part="live-play" onClick={live.toggle}>
            {live.playing ? '❚❚ Pause' : '▶ Play live'}
          </button>
          <span className="status">Your arrangement as it is here, edits included — no bus FX.</span>
          {live.note && <span className="status">{live.note}</span>}
        </p>
      )}
      {draft.data ? <MixPlayer draft={draft.data} positionStore={positionStore} loop={loop} /> : <p className="status">Loading the mix…</p>}
      {draft.data && !draft.data.audio_url && draft.data.preview_status !== 'queued' && draft.data.preview_status !== 'rendering' && (
        <p className="status">
          No audio for the latest version yet.{' '}
          <button type="button" onClick={render.request} disabled={render.busy}>
            Render my edits
          </button>
          {render.error && <span className="status error"> {render.error}</span>}
        </p>
      )}
      {editing && snapshot && snapshot.baseDraftId !== headDraftId && (
        <p className="status">You are hearing the last synced checkpoint; your newer edits play once they sync and the preview re-renders.</p>
      )}

      <div className="arrangement-toolbar">
        <button type="button" className={editing ? 'primary' : undefined} disabled={!canEdit} onClick={() => setEditing((e) => !e)} aria-pressed={editing}>
          {editing ? 'Done editing' : 'Edit'}
        </button>
        {editing && (
          <>
            <button type="button" disabled={!undo.canUndo} onClick={undo.onUndo} title="Undo your last edit here (⌘Z)">
              Undo
            </button>
            <button type="button" disabled={!undo.canRedo} onClick={undo.onRedo} title="Redo (⇧⌘Z)">
              Redo
            </button>
          </>
        )}
        <ShareControls projectId={projectId} arrangementId={arrangementId} />
      </div>

      {remote && <RemoteToast text={remote.text} toastKey={remote.key} onUndo={remote.onUndo} onDismiss={remote.onDismiss} />}
      {!resolved.complete && (
        <p className="status">Tracks that are silent everywhere may be hidden until the server sends the full catalog.</p>
      )}
      {snapshot && (
        <div onPointerDownCapture={() => session?.hold()}>
        <ArrangerTimeline
          doc={snapshot.doc}
          catalog={resolved.catalog}
          onOps={editing && canEdit ? onOps : undefined}
          readOnly={!editing || !canEdit}
          capabilities={WEB_EDITS}
          showPalette={editing && canEdit}
          unavailable={unavailable}
          externallyMuted={externallyMuted}
          restoreMode="arrangement"
          tempo={{ bpm, sampleRate: 48000 }}
          peaks={live.peaks}
          playheadStore={beatStore}
          loop={timeline}
          onLoopChange={onLoopChange}
          onSeek={onSeek}
          className="arrangement-editor"
          style={{ height: 380 }}
          flash={flash}
        />
        </div>
      )}
      {notes.length > 0 && (
        <ul className="sync-notes">
          {notes.map((note, i) => (
            <li key={i}>
              {note} <CopyButton text={note} />
            </li>
          ))}
        </ul>
      )}

      {snapshot && Object.keys(snapshot.doc.sceneGains ?? {}).length > 0 && (
        <details className="kick-levels-details">
          <summary>Scene levels</summary>
          <KickLevelsPanel doc={snapshot.doc} catalog={resolved.catalog} />
        </details>
      )}
      {snapshot && (
        <details className="versions">
          <summary>History</summary>
          <VersionsPanel {...versionsPanel} />
        </details>
      )}

      {(lineage.proposals ?? []).length > 0 && (
        <section className="proposals">
          <h2>Proposals</h2>
          <p className="status">Cloud AI results, and versions a device saved when its edits couldn’t merge. They are never applied here — adopt one on the desktop.</p>
          <ul>
            {(lineage.proposals ?? []).map((p) => (
              <ProposalRow key={p.draft_id} draftId={p.draft_id} source={p.proposal_source} status={p.status} createdAt={p.created_at} from={p as Attribution} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
