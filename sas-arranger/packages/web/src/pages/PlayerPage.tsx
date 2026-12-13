import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { ArrangementContract, FreshnessReport, ProjectDetail } from '@signalsandsorcery/arranger-contract';

import {
  useApplyDuels,
  useDuelPriors,
  useCreateDraft,
  useDraft,
  useEditDraft,
  useFeedbackDispositions,
  useFeedbackSender,
  useProject,
  useProjectHead,
  useRefreshDraft,
  useRemix,
  useSaveBrief,
} from '../api';
import { IS_EMBEDDED, hostSyncStore, notifyDraftSelected } from '../embed';
import { Player } from '../components/Player';
import { ProjectArrangementLink } from '../components/ProjectArrangementLink';
import { RenderProgress } from '../components/RenderProgress';
import { ThemeBoard } from '../components/ThemeBoard';
import {
  INITIAL_DRAFT_SELECTION,
  nextDraftSelection,
  selectDraft,
  type DraftSelectionState,
} from '../lib/draftSelection';
import { parseTargetId, type FeedbackTarget } from '../lib/feedbackTargets';
import { freshnessBannerCopy, newDraftBlockedReason } from '../lib/freshnessCopy';
import { createOutbox } from '../lib/outbox';
import { projectFactsLine } from '../lib/projectFacts';
import {
  composeInstruction,
  createPendingFeedback,
  INSTRUCTION_MAX_CHARS,
  type PendingItem,
  type PendingTargetRef,
  type PendingVerdict,
} from '../lib/pendingFeedback';

const outbox = createOutbox(window.localStorage);
const pendingStore = createPendingFeedback(window.localStorage);

const shortId = (id: string): string => id.slice(0, 8);

/**
 * The mix's precise handle: short UUID + provenance (llm-matrix vs
 * procedural brain). Click copies the FULL draft UUID — so "27ea6c7c has a
 * better breakdown than a11e5fb6" is a conversation anyone can have.
 */
function MixIdChip({
  draftId,
  generator,
}: {
  draftId: string;
  generator?: { llm?: unknown; version?: string };
}): JSX.Element {
  const [copied, setCopied] = useState(false);
  const provenance = generator ? (generator.llm ? 'llm' : (generator.version ?? 'proc')) : null;
  return (
    <button
      className="mix-id"
      title={`${draftId} — click to copy the full mix id`}
      onClick={() => {
        void navigator.clipboard?.writeText(draftId).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? 'copied!' : `#${shortId(draftId)}`}
      {!copied && provenance ? <span className="mix-provenance"> · {provenance}</span> : null}
    </button>
  );
}

/**
 * BPM · key · meter · rate · scenes, from the latest sealed manifest — the
 * musical ground truth the remix conversation happens over. Formatting
 * lives in lib/projectFacts.ts, where it is tested.
 */
function ProjectFacts({ music }: { music: ProjectDetail['music'] }): JSX.Element | null {
  const line = projectFactsLine(music);
  return line ? <p className="project-facts">{line}</p> : null;
}

/**
 * What the arranger was asked for and did not deliver on THIS mix — theme
 * brief violations, a BAD section that came back unchanged. The worker
 * retries once with these exact sentences; whatever survives is recorded on
 * the contract (plan.soft_violations) so the mix never silently ships as if
 * it had honored the brief.
 */
function SoftViolations({ contract }: { contract: ArrangementContract | undefined }): JSX.Element | null {
  const soft = contract?.plan?.soft_violations;
  if (!Array.isArray(soft) || soft.length === 0) return null;
  return (
    <p className="status soft-violations" title="The arranger tried twice; this is what the mix still does not honor">
      ⚠︎ Not fully honored in this mix: {soft.map(String).join(' · ')}
    </p>
  );
}

/**
 * Freshness banner. The words come from lib/freshnessCopy.ts (tested), which
 * knows whether we are embedded in the desktop app — where the SYNC button
 * sits in the host's bar right above this banner — and what that button is
 * currently doing (hostSyncStore), so the banner never tells someone who is
 * already in the app to "push from the desktop app", and while a sync runs
 * it shows the host's progress instead of asking for one.
 */
function FreshnessBanner({ freshness }: { freshness: FreshnessReport }): JSX.Element | null {
  const hostSync = useSyncExternalStore(hostSyncStore.subscribe, hostSyncStore.getSnapshot);
  const copy = freshnessBannerCopy(freshness, { embedded: IS_EMBEDDED, hostSync });
  if (!copy) return null;
  return (
    <div className={`banner ${copy.tone}`} role={copy.busy ? 'status' : undefined}>
      {copy.busy && <span className="banner-spinner" aria-hidden="true" />}
      {copy.text}
    </div>
  );
}

export function PlayerPage(): JSX.Element {
  const { projectId } = useParams<{ projectId: string }>();
  const project = useProject(projectId ?? '');
  const {
    create,
    isPending,
    lastDraftId,
    error: createError,
  } = useCreateDraft(projectId ?? '');
  // Selection rule lives in lib/draftSelection so it can be reasoned about
  // (and tested) on its own: a child mix from remix/edit/refresh must survive
  // the project refetch that its own creation triggers.
  const [selection, setSelection] = useState<DraftSelectionState>(INITIAL_DRAFT_SELECTION);
  const selectedDraftId = selection.selected;
  const setSelectedDraftId = useCallback(
    (draftId: string | null) => setSelection((state) => selectDraft(state, draftId)),
    []
  );

  // The project's desktop arrangement (the Local Arranger's synced replica —
  // ONE per project, D-051) opens on its own page; this page's draft list and
  // cloud tools stay on cloud drafts (every desktop lineage is kept out of them).
  const head = useProjectHead(projectId ?? '');
  const desktopLineages = head.data?.arrangements.filter((a) => a.origin === 'desktop') ?? [];
  const desktopIds = new Set(desktopLineages.map((a) => a.arrangement_id));
  const drafts =
    project.data?.arrangements.filter((a) => !desktopIds.has(a.arrangement_id)).flatMap((a) => a.drafts) ?? [];
  useEffect(() => {
    setSelection((state) =>
      nextDraftSelection({ ...state, drafts, createdDraftId: lastDraftId })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastDraftId, drafts.length]);

  // Desktop embed: the host's "→ ABLETON" button follows this selection.
  useEffect(() => {
    if (selectedDraftId) notifyDraftSelected(selectedDraftId);
  }, [selectedDraftId]);

  const draft = useDraft(selectedDraftId);
  const dispositions = useFeedbackDispositions(selectedDraftId);
  const sendFeedback = useFeedbackSender();
  const { remix, isPending: remixPending } = useRemix(projectId ?? '', (child) =>
    setSelectedDraftId(child)
  );
  const {
    refresh,
    isPending: refreshPending,
    error: refreshError,
  } = useRefreshDraft(projectId ?? '', (child) => setSelectedDraftId(child));
  // Duel winners become a child mix on Apply — selected like a remix child,
  // so its render progress is the receipt (draftSelection rule 2).
  const {
    applyDuels,
    isPending: applyingDuels,
    error: applyDuelsError,
  } = useApplyDuels(projectId ?? '', (child) => setSelectedDraftId(child));
  // Priors readback (P3): "what's winning for drops in this project" — shown
  // in the duel panel once a few picks exist; harmless 404/empty before the
  // gateway has anything to say.
  const duelPriors = useDuelPriors(projectId ?? '');
  const duelHighlights = duelPriors.data?.highlights.map((h) => h.text) ?? [];
  const [instruction, setInstruction] = useState('');
  const [style, setStyle] = useState('');
  // Theme brief (brain-0.18.0): per-project, saved from the board below the
  // facts line; applies to the next draft/remix/edit, never the mix playing.
  const saveBrief = useSaveBrief(projectId ?? '');
  const editMutation = useEditDraft(projectId ?? '', (child) => {
    setSelectedDraftId(child);
    setInstruction('');
  });
  const submitEdit = (): void => {
    const text = instruction.trim();
    if (!selectedDraftId || text.length < 3 || editMutation.isPending) return;
    editMutation.edit(selectedDraftId, text);
  };

  // Staged (not yet submitted) feedback for the mix on screen. The store is
  // the source of truth — localStorage-backed so a reload never loses what
  // the user said — and this mirror only exists to re-render on change.
  const [pending, setPending] = useState<PendingItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);

  const syncPending = useCallback((draftId: string | null): void => {
    setPending(draftId ? pendingStore.list(draftId) : []);
  }, []);

  useEffect(() => {
    syncPending(selectedDraftId);
    setSubmitError(null);
    setSubmitNotice(null);
  }, [selectedDraftId, syncPending]);

  // Flush any offline-queued verdicts when connectivity returns.
  useEffect(() => {
    const flush = (): void => void outbox.flush(sendFeedback);
    window.addEventListener('online', flush);
    flush();
    return () => window.removeEventListener('online', flush);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A zone-narrowed seam arrives as a pseudo-target whose id already carries
  // the zone ("seam_02:tail") — parse it back out so the staged item can say
  // which piece of the handoff it was about.
  const toTargetRef = (target: FeedbackTarget): PendingTargetRef => ({
    targetId: target.id,
    label: target.label,
    kind: target.kind,
    zone: parseTargetId(target.id).zone ?? undefined,
    atSec: target.startSec,
  });

  const stageVerdict = (target: FeedbackTarget, verdict: PendingVerdict): void => {
    if (!selectedDraftId) return;
    pendingStore.setVerdict(selectedDraftId, toTargetRef(target), verdict);
    syncPending(selectedDraftId);
    setSubmitNotice(null);
  };

  const stageNote = (target: FeedbackTarget, note: string): void => {
    if (!selectedDraftId) return;
    pendingStore.setNote(selectedDraftId, toTargetRef(target), note);
    syncPending(selectedDraftId);
    setSubmitNotice(null);
  };

  const removePending = (targetId: string): void => {
    if (!selectedDraftId) return;
    pendingStore.remove(selectedDraftId, targetId);
    syncPending(selectedDraftId);
  };

  /**
   * One submit, two destinations — because the gateway has two: ratings are
   * appended to the draft's feedback log (they steer the next Remix), and
   * notes compile into ONE verbal edit instruction that queues a child mix.
   * Ratings go first: if the edit spawns a child and we navigate away, the
   * ratings are already recorded against the mix they were about.
   */
  const submitFeedback = async (): Promise<void> => {
    if (!selectedDraftId || submitting) return;
    const items = pendingStore.list(selectedDraftId);
    if (items.length === 0) return;
    setSubmitting(true);
    setSubmitError(null);
    setSubmitNotice(null);
    try {
      const rated = items.filter((item) => item.verdict !== undefined);
      let queuedOffline = 0;
      if (rated.length > 0) {
        for (const item of rated) {
          outbox.enqueue({
            draftId: selectedDraftId,
            block_id: item.targetId,
            verdict: item.verdict as PendingVerdict,
            ...(item.atSec !== undefined
              ? { tap_time_seconds: Math.round(item.atSec * 100) / 100 }
              : {}),
          });
        }
        queuedOffline = (await outbox.flush(sendFeedback)).remaining;
      }

      const composed = composeInstruction(items);
      const spawnsChild = composed.length >= 3;
      if (spawnsChild) {
        await editMutation.editAsync(selectedDraftId, composed);
      }

      // Everything is either delivered or owned by the outbox — clear staging.
      pendingStore.clear(selectedDraftId);
      syncPending(selectedDraftId);
      // With notes, the edit selects the child draft and its render progress
      // IS the receipt — a notice here would be wiped by the draft switch
      // anyway (the selection effect clears it). Only speak up when we stayed.
      if (!spawnsChild) {
        setSubmitNotice(
          queuedOffline > 0
            ? `Saved. ${queuedOffline} rating${queuedOffline === 1 ? '' : 's'} will send when you're back online.`
            : 'Ratings recorded. Hit Remix when you want a new take on them.'
        );
      }
    } catch (error: unknown) {
      setSubmitError(
        error instanceof Error ? error.message : 'Could not submit feedback — try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (project.isLoading) return <p className="status">Loading project…</p>;
  if (project.error) return <p className="status error">{String(project.error)}</p>;
  const detail = project.data;
  if (!detail) return <p className="status">Not found.</p>;

  const newDraftBlocked = newDraftBlockedReason(detail.freshness, { embedded: IS_EMBEDDED });

  return (
    <div className="page">
      <p className="breadcrumb">
        <Link to="/">← Projects</Link>
      </p>
      <h1>{detail.title || detail.document_id}</h1>
      <ProjectFacts music={detail.music} />
      <FreshnessBanner freshness={detail.freshness} />
      {detail.scenes && detail.scenes.length > 0 && (
        <ThemeBoard
          scenes={detail.scenes}
          brief={detail.brief ?? null}
          onSave={saveBrief.save}
          saving={saveBrief.isPending}
          error={saveBrief.error}
        />
      )}

      <ProjectArrangementLink projectId={projectId ?? ''} head={head.data} />

      <div className="draft-controls">
        <button
          className="primary"
          disabled={isPending || newDraftBlocked !== null}
          title={newDraftBlocked ?? undefined}
          onClick={() => create(undefined, style)}
        >
          {isPending ? 'Requesting…' : '✨ New draft'}
        </button>
        <input
          type="text"
          className="style-input"
          value={style}
          maxLength={300}
          placeholder='style — e.g. "mostly instrumental, sparse drums"'
          onChange={(e) => setStyle(e.target.value)}
        />
        <select
          value={selectedDraftId ?? ''}
          onChange={(event) => setSelectedDraftId(event.target.value || null)}
        >
          {drafts.map((d) => (
            <option key={d.draft_id} value={d.draft_id}>
              {d.status === 'ready' ? '●' : '○'} #{shortId(d.draft_id)} ·{' '}
              {new Date(d.created_at).toLocaleTimeString()} — {d.status}
              {d.duration_seconds ? ` · ${Math.round(d.duration_seconds)}s` : ''}
              {d.from_latest_bundle === false ? ' · older sync' : ''}
            </option>
          ))}
        </select>
        {selectedDraftId && (
          <MixIdChip
            draftId={selectedDraftId}
            generator={draft.data?.contract?.generator}
          />
        )}
      </div>

      {/* A failed create leaves the page visually unchanged — say so. */}
      {createError && (
        <p className="status error">Could not create a draft: {createError.message}</p>
      )}

      {draft.data && draft.data.from_latest_bundle === false && (
        <p
          className="status"
          title="Mixes are never deleted by a sync — this one just predates the latest one. Updating keeps this arrangement (same structure, same seed); only what changed in the project lands differently, e.g. new mix assets get placed at the existing transitions."
        >
          ℹ️ The project's tracks/assets have changed since this mix was
          arranged. It stays playable as-is —{' '}
          <button
            type="button"
            className="link-button"
            disabled={refreshPending}
            onClick={() => selectedDraftId && refresh(selectedDraftId)}
          >
            {refreshPending ? 'updating…' : 'update this mix to the latest sync'}
          </button>{' '}
          (keeps the arrangement; places new assets), or create a fresh draft.
        </p>
      )}

      {/* A refresh that fails leaves the SAME mix and the SAME notice on
          screen — visually identical to the button doing nothing. Say so. */}
      {refreshError && (
        <p className="status error">
          Could not update this mix: {refreshError.message} — the mix above is unchanged.
        </p>
      )}

      {draft.data && draft.data.status === 'ready' && draft.data.audio_url ? (
        <>
          <Player
            draft={draft.data}
            projectTitle={detail.title || detail.document_id}
            dispositions={dispositions.data?.dispositions ?? {}}
            carry={dispositions.data?.carry ?? null}
            pending={pending}
            onStageVerdict={stageVerdict}
            onStageNote={stageNote}
            onRemovePending={removePending}
            onSubmit={() => void submitFeedback()}
            submitting={submitting || editMutation.isPending}
            submitError={submitError}
            onRemix={() => selectedDraftId && remix(selectedDraftId)}
            remixPending={remixPending}
            onApplyDuels={() => selectedDraftId && applyDuels(selectedDraftId)}
            applyingDuels={applyingDuels}
            duelHighlights={duelHighlights}
          />
          {submitNotice && <p className="status notice">{submitNotice}</p>}
          <SoftViolations contract={draft.data.contract} />
          {/* A failed apply leaves the same mix on screen — say so. */}
          {applyDuelsError && (
            <p className="status error">
              Could not apply the duel winners: {applyDuelsError.message} — the mix above is unchanged.
            </p>
          )}
          {/* Whole-mix instruction — deliberately separate from the panel
              above, which always names the ONE section or transition it is
              aimed at. This one is for changes with no single address. */}
          <div className="edit-bar">
            <label className="edit-bar-label" htmlFor="whole-mix-edit">
              Change the whole mix
            </label>
            <input
              id="whole-mix-edit"
              type="text"
              value={instruction}
              maxLength={INSTRUCTION_MAX_CHARS}
              placeholder='e.g. "remove the kick from the groove sections" or "make it two minutes shorter"'
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitEdit();
              }}
              disabled={editMutation.isPending}
            />
            <button
              className="primary"
              onClick={submitEdit}
              disabled={editMutation.isPending || instruction.trim().length < 3}
            >
              {editMutation.isPending ? 'Sending…' : 'Apply'}
            </button>
          </div>
          {editMutation.error && (
            <p className="status error">{editMutation.error.message}</p>
          )}
        </>
      ) : draft.data ? (
        draft.data.status === 'failed' ? (
          <p className="status error">
            Render failed: {draft.data.error ?? 'unknown error'}
          </p>
        ) : (
          <RenderProgress
            status={draft.data.status}
            createdAt={draft.data.created_at}
            pendingInstruction={
              (
                draft.data.contract as
                  | { plan?: { pending_edit?: { instruction?: string } } }
                  | undefined
              )?.plan?.pending_edit?.instruction ?? null
            }
          />
        )
      ) : selectedDraftId ? (
        <p className="status">Loading draft…</p>
      ) : (
        <p className="status">No drafts yet — create one.</p>
      )}
    </div>
  );
}
