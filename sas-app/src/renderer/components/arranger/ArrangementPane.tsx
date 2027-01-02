/**
 * ArrangementPane (S-061) — the bottom row of the workstation: the local
 * arrangement editor. Hosts the shared `ArrangerTimeline`
 * (@signalsandsorcery/arranger-ui) over `useArrangementEditor`:
 *
 *   header  the project's arrangement (one per project, S-105) · compose ⇄ arrange ·
 *           play / stop + position · "arrangement up to date" | "Render stale (N)" ·
 *           the busy indicator ("Preparing 3/12…", "Building 2/5…", S-115) · undo / redo (labelled) · save to library ·
 *           Export… (arrange mode: ArrangementExportDialog, S-062) ·
 *           Arrangement | Cloud | Lyrics tabs (the cloud arranger iframe stays optional, D8/J11; S-406 the song's words)
 *   body    the timeline (palette + lanes), controlled: every gesture is one
 *           labelled op batch → the workspace (undo lives there, Cmd-Z here)
 *
 * Opening an instance (double-click) jumps the composition to that scene in
 * compose mode and names the layers that instance plays (§4.5).
 */
import { orderedInstances, effectiveLayerPlay, instanceOrdinals, barsOn, keysBetween, type Op } from '@signalsandsorcery/arranger-contract';
import { ArrangerTimeline, saveToLibraryOps, type ArrangerEditState, type ArrangerTheme, type ArrangerTimelineHandle } from '@signalsandsorcery/arranger-ui';
import React, { useCallback, useEffect, useMemo, useState, useRef } from 'react';

import { isBrowserShimActive } from '../../services/browserModeAuth';
import { useDeck } from '../../contexts/DeckContext';
import { ArrangementExportDialog } from './ArrangementExportDialog';
import { SongPublishDialog } from './SongPublishDialog';
import { usePublishing } from './use-publishing';
import { useArrangementClipboard, useSessionTool } from './useArrangementClipboard';
import { useArrangementEditor } from './useArrangementEditor';
import { KickLevelsControl } from './KickLevels';
import { AssignTakesControl } from './AssignTakes';
import { FingerTools } from './FingerTools';
import { MoreMenu } from './MoreMenu';
import { TransitionsTab } from './TransitionsTab';
import { LyricsTab } from './lyrics/LyricsTab';
import { VideoTab } from './VideoTab';
import { useSongHasWords } from './lyrics/useSongHasWords';
import { useFingerPage, useNarrowPage } from '../../utils/fingerPage';
import { useFreezeOperationState } from '../../hooks/useFreezeOperationState';
import { describeFreezeOperation } from '../../../shared/types/freeze-operation.types';
import { useLanePeaks } from './useLanePeaks';
import { composeReveal, type ComposeRevealTarget } from '../../services/compose-reveal';
import { isComposingKey, isTextField } from '../../services/edit-command-router';
import { commandTargets, useCommandTarget } from '../../commands/registry';
import { useSceneLevels } from '../scene-level/useSceneLevels';
import { withSceneLevelBadges } from '../scene-level/scene-level-badges';
import { ArcaneSpinner } from '../ArcaneSpinner';

export interface ArrangementPaneProps {
  boundProjectId: string | null;
  /** True while BindingContext is still hydrating the initial project on reload. */
  projectLoading?: boolean;
  /** The optional cloud arranger (S-065 replaces it); rendered under the Cloud tab. */
  cloudPanel?: React.ReactNode;
  /** Arrange mode on/off (the page sizes its rows from it). */
  onModeChange?(arrangeMode: boolean): void;
  /** S-095: the composer row is needed (an instance opened for editing): reopen it when folded. */
  onShowComposer?(): void;
  /** S-095: the arranger row is needed (arrangement playback started): reopen it when folded. */
  onShowArranger?(): void;
  expandButton?: React.ReactNode;
  /** External request (e.g. mobile top bar) to switch the active arranger tab. */
  tabRequest?: { tab: 'arrangement' | 'transitions'; seq: number } | null;
}

/** The app palette (tailwind sas-* tokens) over the editor's default theme. */
/** The editor's corner Select / Draw button and its notice line, in the app's look. */
const ARRANGER_CLASSNAMES = {
  root: 'arranger-timeline',
  toolToggle: 'text-[11px] uppercase tracking-wider',
  notice: 'text-[11px]',
};

/** Opt-in editor gestures the desktop plays: placed treatments (S-063b). */
// S-167: the row M/S buttons are live only when the main process applies them (`view.rowMuteLive`);
// a renderer hot-reloaded over an older main keeps them disabled — never a button that does nothing.
const ARRANGER_CAPABILITIES = { treatments: true, mute: false } as const;
const ARRANGER_CAPABILITIES_LIVE = { treatments: true, mute: true } as const;
/** S-180: what a copy names in its toast (the ui's ArrangerCopyKind; notices are the host's banners too). */
const COPY_WHAT: Record<string, string> = {
  'track-id': 'Track ID',
  'track-name': 'Track name',
  'section-id': 'Section ID',
  'section-name': 'Section name',
  notice: 'Message',
};
/** S-167: the hint on a row the COMPOSER silences (its own state stays separate; its M stays unlit). */


const THEME: Partial<ArrangerTheme> = {
  background: '#050608',
  surface: '#0C1016',
  surfaceRaised: '#121822',
  text: '#AAB8C7',
  textMuted: '#6B7A8C',
  textStrong: '#F7FFFB',
  accent: '#E0A958',
  playhead: '#E0A958',
};
/** Rows a finger can hit, and a narrower column of names. */
const FINGER_THEME: Partial<ArrangerTheme> = { ...THEME, rowHeight: 40, groupHeight: 30, rulerHeight: 28, stripHeight: 40, gutterWidth: 112 };

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function newId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

type Editing = { kind: 'library'; value: string; instanceId?: string } | null;

export const ArrangementPane: React.FC<ArrangementPaneProps> = ({ boundProjectId, projectLoading = false, cloudPanel, onModeChange, onShowComposer, onShowArranger, expandButton, tabRequest }) => {
  const isBrowserMode = typeof window !== 'undefined' && isBrowserShimActive(window.electronAPI);
  const editor = useArrangementEditor(boundProjectId);
  // S-255 (Steve, D-104): a freeze operation blocks Play from its first track to its last.
  const freezeOperation = useFreezeOperationState();
  // S-097 (D-048): the session clipboard (shared with the agents, across this
  // project's arrangements), the Select / Draw tool kept for the session, and
  // the editor's one-line notices as a quiet status that fades.
  const [clipNotice, setClipNotice] = useState<string | null>(null);
  const [clipboard, setClipboard] = useArrangementClipboard(boundProjectId, (label: string) => setClipNotice(`Copied by an agent: ${label}`));
  const [tool, setTool] = useSessionTool();
  const finger = useFingerPage();
  const narrow = useNarrowPage();
  const timeline = useRef<ArrangerTimelineHandle>(null);
  const [edit, setEdit] = useState<ArrangerEditState | null>(null);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!clipNotice) return undefined;
    const timer = setTimeout(() => setClipNotice(null), 4000);
    return (): void => clearTimeout(timer);
  }, [clipNotice]);
  const deck = useDeck();
  const { view } = editor;
  const [tab, setTab] = useState<'arrangement' | 'cloud' | 'lyrics' | 'transitions' | 'video'>('arrangement');
  useEffect(() => {
    if (tabRequest) setTab(tabRequest.tab);
  }, [tabRequest?.seq]);
  // The deck context is a new object whenever a deck changes, and a stop changes the decks: a callback that depended on it
  // ran the effect below again and again, and the engine got one stop after another without end.
  const stopAllDecks = useRef(deck.stopAllDecks);
  stopAllDecks.current = deck.stopAllDecks;
  const stopScenePlayback = useCallback((): void => {
    void Promise.resolve(stopAllDecks.current?.())
      .then(() => window.electronAPI?.deck?.stopAll?.())
      .then(() => window.electronAPI?.deck?.releaseAudioFocus?.());
  }, []);
  // Stop Scene playback whenever switching to the Transitions view so previews & generation run cleanly.
  useEffect(() => {
    if (tab === 'transitions') stopScenePlayback();
  }, [tab, stopScenePlayback]);
  const [selection, setSelection] = useState<string[]>([]);
  // S-390: ui_view_state reads the arranger selection (presence) through the command layer.
  useCommandTarget('arranger', { selection: (): unknown => ({ instanceIds: selection }) });
  const [editing, setEditing] = useState<Editing>(null);
  const [opened, setOpened] = useState<string | null>(null);
  /** What the export dialog is about: it stays to its end when another project is opened meanwhile. */
  const sceneTransitions = window.electronAPI?.arrangement?.transitions;
  // Song films are made by the desktop app's own tools: Web Studio has no Video tab.
  const songVisuals = isBrowserMode ? undefined : window.electronAPI?.songVisuals;
  /** On Web only. */
  const songPublishing = usePublishing();
  const [publishingSong, setPublishingSong] = useState<{ projectId: string | null; name: string } | null>(null);
  const closePublishing = useCallback((): void => setPublishingSong(null), []);
  const [exporting, setExporting] = useState<{ projectId: string | null; id: string | null; name: string; stale: number; song?: boolean } | null>(null);
  const [transitionsSummary, setTransitionsSummary] = useState<{ pairs: number; chosen: number; busy: boolean }>({ pairs: 0, chosen: 0, busy: false });

  // Desktop's Export and Publish are there without the tab, so what they wait for is read without it too.
  useEffect(() => {
    if (isBrowserMode || !sceneTransitions || !boundProjectId) return undefined;
    let gone = false;
    const count = async (): Promise<void> => {
      const reply = await sceneTransitions.list().catch(() => null);
      if (gone || !reply?.ok || reply.data.projectId !== boundProjectId) return;
      const { pairs, making } = reply.data;
      setTransitionsSummary((now) => ({ busy: now.busy || making.length > 0, pairs: pairs.length, chosen: pairs.filter((pair) => pair.chosen.length).length }));
    };
    setTransitionsSummary({ pairs: 0, chosen: 0, busy: false });
    void count();
    const off = sceneTransitions.onChanged(() => void count());
    return () => { gone = true; off(); };
  }, [isBrowserMode, sceneTransitions, boundProjectId]);

  // Whoever asked for them, and also when the tab is closed meanwhile: Export and Publish wait until the last one has ended.
  useEffect(() => sceneTransitions?.onProgress(({ making }) => {
    setTransitionsSummary((now) => (now.busy === making.length > 0 ? now : { ...now, busy: making.length > 0 }));
  }), [sceneTransitions]);

  /** The scenes that lead from one scene to another: they are not put in the song by themselves. Null: not known yet. */
  const [bridges, setBridges] = useState<ReadonlySet<string> | null>(null);
  const catalogScenes = view?.catalog.scenes;
  useEffect(() => {
    if (isBrowserMode || tab !== 'transitions' || !boundProjectId) return undefined;
    let gone = false;
    void Promise.resolve(window.electronAPI?.projectBinding?.getCurrentProject?.()).then((reply) => {
      if (!gone) setBridges(new Set((reply?.project?.scenes ?? []).filter((scene) => scene.scene_type === 'transition').map(({ id }) => id)));
    }, () => { if (!gone) setBridges(new Set()); });
    return () => { gone = true; };
  }, [isBrowserMode, tab, boundProjectId, catalogScenes]);

  const arrangeMode = !!view?.arrangeMode;
  useEffect(() => onModeChange?.(arrangeMode), [arrangeMode, onModeChange]);
  // Arrangement playback started (here, a shortcut or an agent's tool): show the arranger.
  const playing = !!view?.playing;
  useEffect(() => {
    if (playing) onShowArranger?.();
  }, [playing, onShowArranger]);
  useEffect(() => setSelection([]), [view?.selectedId]);

  const doc = view?.doc ?? null;
  const videoKey = useMemo(() => (doc ? orderedInstances(doc).map((one) => `${one.id}=${String(doc.variants[one.variantId]?.sceneId)}`).join(' ') : ''), [doc]);
  // S-419: the row's transport for Space and the ui.arrangement.* commands — exactly its Play/Stop button's handlers.
  useCommandTarget('arrangement-transport', {
    isPlaying: (): boolean => view?.playing === true,
    isPending: (): boolean => editor.playPending,
    justEnded: (): boolean => editor.justEnded(),
    freezeBusy: (): boolean => freezeOperation.busy,
    canPlay: (): boolean => doc !== null,
    play: (): Promise<void> => editor.play(),
    stop: (): Promise<void> => editor.stop(),
    playButton: (): Element | null => document.querySelector('[data-testid="arrangement-play"]'),
  });
  // S-406: Takes in order warns first when the song has words (its pins keep the words with their sections).
  const songHasWords = useSongHasWords(boundProjectId, doc);
  // S-374 / D-167: each section's level badge shows its scene's one level (the card's fader).
  const { gains: sceneLevelGains } = useSceneLevels(boundProjectId);
  const shownDoc = useMemo(() => withSceneLevelBadges(doc, sceneLevelGains), [doc, sceneLevelGains]);
  // The lanes' waveforms (S-101): refetched when the stems or the playable layers change.
  const peaks = useLanePeaks(boundProjectId, doc, view?.stems);
  // S-169: the engine's real rate (a 44.1 kHz device), 48 kHz only when an older main doesn't say.
  const tempo = useMemo(() => (view ? { bpm: view.bpm, sampleRate: view.sampleRate ?? 48000 } : undefined), [view?.bpm, view?.sampleRate]); // eslint-disable-line react-hooks/exhaustive-deps

  // S-296: keyed on the editor's STABLE callbacks, never on `editor` — that object is new on every render, and
  // the meters re-render this pane ~11×/s while the arrangement plays. A new `onOps` changes the timeline's
  // `can`, and `can` re-runs its full-canvas paint (lanes, every waveform column, the ruler) on each meter tick.
  const { applyOps, setLoopRange } = editor;
  const onOps = useCallback((ops: Op[], label: string): void => void applyOps(ops, label), [applyOps]);
  // S-180: ids, names and messages go to the clipboard with a small toast (Steve pastes them into reports).
  const copyText = useCallback(async (text: string, kind: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      window.showToast?.({ type: 'success', title: `${COPY_WHAT[kind] ?? 'Text'} copied`, message: text.length > 80 ? `${text.slice(0, 77)}…` : text, duration: 2000 });
    } catch {
      window.showToast?.({ type: 'error', title: "Couldn't copy", message: 'The clipboard refused the text — select it and press ⌘C.', duration: 4000 });
    }
  }, []);
  const onCopy = useCallback((text: string, kind: string): void => void copyText(text, kind), [copyText]);

  const onOpenInstance = useCallback(
    (instanceId: string): void => {
      if (!doc || !view) return;
      const inst = doc.instances[instanceId as keyof typeof doc.instances];
      const variant = inst ? doc.variants[inst.variantId] : undefined;
      if (!variant) return;
      const sceneId = String(variant.sceneId);
      // What plays in THIS instance (S-319: a resting alternatives take is silent here).
      const ordinal = (inst ? instanceOrdinals(doc).get(inst.id) : undefined) ?? 1;
      const playing = view.catalog.tracks
        .filter((t) => inst !== undefined && barsOn(effectiveLayerPlay(variant, t, inst, ordinal, view.catalog), variant.lengthBars).some(Boolean))
        .map((t) => t.name ?? String(t.id));
      // As a click on the scene: the project takes it too. Set on the deck alone, the deck went back to the project's scene.
      const compose = commandTargets().get('compose');
      void editor.leaveMode().finally(() => void compose?.selectScene(sceneId));
      onShowComposer?.(); // S-095: the scene opens in the composer — reopen it when folded
      const scene = view.catalog.scenes.find((s) => String(s.id) === sceneId);
      setOpened(`${inst?.label ?? scene?.name ?? 'Instance'} → composing ${scene?.name ?? sceneId}. Plays: ${playing.join(', ') || 'nothing'}`);
    },
    [doc, view, editor, onShowComposer]
  );

  const onLoopChange = useCallback(
    (loop: { startBeat: number; endBeat: number; enabled: boolean }): void => void setLoopRange(loop),
    [setLoopRange]
  );
  const onLoopInstance = useCallback(
    (instanceId: string): void => void editor.setLoop(view?.loopInstanceId === instanceId ? null : instanceId),
    [editor, view?.loopInstanceId]
  );

  // Cmd-Z here undoes the ARRANGEMENT, or on the Lyrics tab the words. Space is the global transport key (`ui.arrangement.toggle` through
  // the window's keyboard hook): the S-192 / S-255 rules it used to apply here live in that command.
  const lyricsUndo = useRef<((redo: boolean) => void) | null>(null);
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent): void => {
      const target = e.target as HTMLElement;
      if (isTextField(target)) return; // its own undo
      const key = e.key.toLowerCase();
      const again = key === 'y' && e.ctrlKey && !e.metaKey && !e.shiftKey; // Ctrl+Y, Redo off the Mac
      if (((e.metaKey || e.ctrlKey) && key === 'z') || again) {
        e.preventDefault();
        const redo = again || e.shiftKey;
        if (tab === 'lyrics') lyricsUndo.current?.(redo);
        else if (tab === 'arrangement') void (redo ? editor.redo() : editor.undo());
      }
    },
    [editor, tab]
  );

  const commitEditing = (): void => {
    if (!editing) return;
    const value = editing.value.trim();
    if (editing.kind === 'library' && value && doc && editing.instanceId) {
      void editor.applyOps(saveToLibraryOps(doc, editing.instanceId as never, value), `Save "${value}" to the library`);
    }
    setEditing(null);
  };

  const selectedInstance = selection.length === 1 && doc ? doc.instances[selection[0] as keyof typeof doc.instances] : undefined;
  const stems = view?.stemCounts;
  const total = doc ? orderedInstances(doc).length : 0;

  /** Everything that sounds stops for a preview: the decks, and the Arranger's own playback, also one that is about to start. */
  const stopEverything = (): void => {
    stopScenePlayback();
    if (view?.playing || editor.playPending) void editor.stop();
  };
  // A transition stands between two sections. Who comes straight from Compose has the scenes and no sections yet.
  const placed = new Set(doc ? orderedInstances(doc).map((one) => String(doc.variants[one.variantId]?.sceneId)) : []);
  const songScenes = !isBrowserMode && tab === 'transitions' && view && bridges && total < 2 ? view.catalog.scenes.filter((scene) => !bridges.has(String(scene.id))) : [];
  const unplaced = songScenes.length > 1 ? songScenes.filter((scene) => !placed.has(String(scene.id))) : [];
  const arrangeScenes = !unplaced.length ? undefined : (): void => {
    if (!doc) { void editor.enterMode(); return; } // it starts with every scene once, in order
    const keys = keysBetween(orderedInstances(doc).at(-1)?.orderKey ?? null, null, unplaced.length);
    void editor.applyOps(unplaced.map((scene, i): Op => ({
      op: 'insert_instance', instanceId: newId() as never, orderKey: keys[i],
      newVariant: { variantId: newId() as never, sceneId: scene.id, lengthBars: scene.loopBars, newLayers: 'on' },
    })), 'Arrange scenes in order');
  };

  // The menu's "Export Song for the Player…", from any view: the same dialog, with the song ticked.
  const exportSong = (): void => {
    if (exporting) return;
    const missing = boundProjectId === null ? 'Open a project first.'
      : !view ? 'The song is still being opened. Try again in a moment.'
        : !doc || total === 0 ? 'The arrangement is empty. Add a scene to it in the Arranger, then export the song.' : null;
    if (boundProjectId !== null) onShowArranger?.();
    if (missing) window.showToast?.({ type: 'info', title: 'There is no song to export yet', message: missing, duration: 8000 });
    else setExporting({ projectId: boundProjectId, id: view?.selectedId ?? null, name: doc?.name ?? '', stale: stems ? stems.stale : 0, song: true });
  };
  const onExportSong = useRef(exportSong);
  onExportSong.current = exportSong;
  useEffect(() => window.electronAPI?.fileMenu?.onExportSong?.(() => onExportSong.current()), []);

  const btn = 'px-2 py-0.5 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40 disabled:hover:border-sas-border';

  if (isBrowserMode) {
    const canOut = Boolean(doc && total > 0);
    const canPublish = Boolean(canOut && !transitionsSummary.busy && transitionsSummary.pairs > 0 && transitionsSummary.chosen > 0);
    return (
      <div
        className="flex flex-col h-full min-h-0 bg-sas-bg border-t border-sas-border outline-none"
        data-testid="arrangement-pane"
        data-own-shortcuts="arrangement"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div
          className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-2 min-h-9 py-1.5 sm:py-0 sm:h-9 px-2 sm:px-3 border-b border-sas-border flex-shrink-0 min-w-0"
          data-testid="arrangement-header"
        >
          {onShowComposer && (
            <button
              type="button"
              data-testid="transitions-back-compose"
              onClick={onShowComposer}
              className="sm:hidden min-h-[36px] px-2 py-1 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent whitespace-nowrap"
            >
              ← Compose
            </button>
          )}
          <span className="text-[11px] font-mono uppercase tracking-wider text-sas-accent px-1 whitespace-nowrap">
            {narrow ? 'Transitions' : 'Transitions & Minstrel'}
          </span>
          <span className="hidden md:inline text-[11px] text-sas-muted truncate">
            Scenes play in order · Full timeline Arranger in Desktop Lab
          </span>
          <div className="ml-auto flex items-center gap-1.5 flex-shrink-0">
            {!narrow && songPublishing && (
              <button
                type="button"
                className="min-h-[36px] sm:min-h-0 px-2.5 py-1 sm:py-0.5 rounded text-[11px] bg-sas-accent text-sas-bg font-medium hover:bg-sas-accent-hover disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                data-testid="arrangement-publish"
                disabled={!canPublish}
                title={
                  !canOut
                    ? 'Create scenes with tracks above first, then publish to Minstrel'
                    : transitionsSummary.pairs === 0
                      ? 'Add at least 2 scenes before generating transitions and publishing'
                      : transitionsSummary.chosen === 0
                        ? 'Generate and select at least 1 transition to publish to Minstrel'
                        : 'Publish interactive .sasplay song to Minstrel and get its share link'
                }
                onClick={(): void => setPublishingSong({ projectId: boundProjectId, name: doc?.name ?? '' })}
              >
                Publish to Minstrel…
              </button>
            )}
            {!narrow && (
              <button
                type="button"
                className="min-h-[36px] sm:min-h-0 px-2 py-1 sm:py-0.5 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40 whitespace-nowrap"
                data-testid="arrangement-export"
                disabled={!canOut || transitionsSummary.busy}
                title={
                  !canOut
                    ? 'Create scenes with tracks above first, then export .sasplay for Minstrel'
                    : 'Export a playable .sasplay song (or WAVs) for Minstrel'
                }
                onClick={(): void =>
                  setExporting({ projectId: boundProjectId, id: view?.selectedId ?? null, name: doc?.name ?? '', stale: 0, song: true })
                }
              >
                Export .sasplay…
              </button>
            )}
            {expandButton && (
              <span className={onShowComposer ? 'hidden sm:inline-flex' : 'inline-flex'}>
                {expandButton}
              </span>
            )}
          </div>
        </div>

        {exporting && (
          <ArrangementExportDialog
            arrangementId={exporting.id}
            arrangementName={exporting.name}
            staleStems={0}
            withSong={exporting.song}
            projectClosed={exporting.projectId !== boundProjectId}
            onClose={(): void => setExporting(null)}
          />
        )}
        {publishingSong && songPublishing && (
          <SongPublishDialog
            publishing={songPublishing}
            arrangementName={publishingSong.name}
            projectClosed={publishingSong.projectId !== boundProjectId}
            onClose={closePublishing}
          />
        )}

        <div className="flex-1 min-h-0 flex flex-col">
          {!boundProjectId ? (
            projectLoading
              ? <Empty text="Loading project…" />
              : <Empty text="Open a project to generate transitions and publish to Minstrel." />
          ) : !view ? (
            editor.unavailable ? (
              <Empty text="Transitions are unavailable right now.">
                <button className="px-3 py-1 rounded bg-sas-accent text-sas-bg text-[12px]" data-testid="arrangement-retry" onClick={(): void => editor.retry()}>
                  Retry
                </button>
              </Empty>
            ) : (
              <Empty text="Loading…" />
            )
          ) : !doc || total === 0 ? (
            <Empty text="Create scenes with tracks above, then generate transitions and publish to Minstrel." />
          ) : sceneTransitions ? (
            <TransitionsTab
              transitions={sceneTransitions}
              boundProjectId={boundProjectId}
              arrangement={doc}
              onSummaryChange={setTransitionsSummary}
              onStopScenePlayback={stopScenePlayback}
              onShowComposer={onShowComposer}
              canExport={narrow ? canOut : undefined}
              onPublish={
                narrow && songPublishing
                  ? (): void => setPublishingSong({ projectId: boundProjectId, name: doc?.name ?? '' })
                  : undefined
              }
              onExport={
                narrow
                  ? (): void =>
                      setExporting({ projectId: boundProjectId, id: view?.selectedId ?? null, name: doc?.name ?? '', stale: 0, song: true })
                  : undefined
              }
            />
          ) : (
            <Empty text="Generate transitions in Web Lab, then publish or export .sasplay for Minstrel." />
          )}
        </div>
      </div>
    );
  }

  const matchLevels = <KickLevelsControl disabled={!doc} onApplied={(): void => void editor.reload()} />;
  const openExport = (): void => setExporting({ projectId: boundProjectId, id: view?.selectedId ?? null, name: doc?.name ?? '', stale: stems ? stems.stale : 0, song: tab === 'transitions' });
  const openPublish = (): void => setPublishingSong({ projectId: boundProjectId, name: doc?.name ?? '' });
  const songOut = (
    <>
      {(arrangeMode || tab === 'transitions') && (
        <button
          className={btn}
          data-testid="arrangement-export"
          disabled={!doc || total === 0 || transitionsSummary.busy}
          title={transitionsSummary.busy ? 'A transition is being made. Export when it is ready.' : 'Export the Mix, a master or stems (rendered offline)'}
          onClick={openExport}
        >
          Export…
        </button>
      )}
      {songPublishing && (
        <button
          className={btn}
          data-testid="arrangement-publish"
          disabled={!doc || total === 0 || transitionsSummary.busy}
          title={
            transitionsSummary.busy ? 'A transition is being made. Publish when it is ready.'
              : !doc || total === 0
              ? 'Add scenes to the Arrangement timeline first, then publish to Minstrel'
              : 'Publish interactive .sasplay song to Minstrel and get its share link'
          }
          onClick={openPublish}
        >
          Publish…
        </button>
      )}
    </>
  );

  return (
    <div
      className="flex flex-col h-full min-h-0 bg-sas-bg border-t border-sas-border outline-none"
      data-testid="arrangement-pane"
      data-own-shortcuts="arrangement"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-2 min-h-9 py-1.5 sm:py-0 sm:h-9 px-2 sm:px-3 border-b border-sas-border flex-shrink-0 min-w-0" data-testid="arrangement-header">
        <div className="flex rounded overflow-hidden border border-sas-border flex-shrink-0">
          {(['arrangement', ...(sceneTransitions ? ['transitions' as const] : []), ...(songVisuals ? ['video' as const] : []), 'cloud', 'lyrics'] as const).map((t) => (
            <button
              key={t}
              data-testid={`arrangement-tab-${t}`}
              onClick={(): void => setTab(t)}
              className={`min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 sm:py-0.5 text-[11px] uppercase tracking-wider ${tab === t ? 'bg-sas-panel text-sas-accent' : 'text-sas-muted hover:text-sas-text'}`}
            >
              {{ arrangement: 'Arrangement', transitions: 'Transitions', video: 'Video', cloud: 'Cloud', lyrics: 'Lyrics' }[t]}
            </button>
          ))}
        </div>

        {tab === 'arrangement' && view && (
          <>

            <button
              data-testid="arrangement-mode"
              className={`px-2 py-0.5 rounded text-[11px] uppercase tracking-wider border ${arrangeMode ? 'border-sas-accent text-sas-accent' : 'border-sas-border text-sas-muted hover:text-sas-text'}`}
              title={arrangeMode ? 'Back to composing (the arrangement stops)' : 'Arrange: the composition stops; stale stems refresh in the background'}
              onClick={(): void => void (arrangeMode ? editor.leaveMode() : editor.enterMode())}
            >
              {arrangeMode ? 'Arranging' : 'Arrange'}
            </button>
            <button
              data-testid="arrangement-play"
              data-pending={editor.playPending ? 'true' : undefined}
              data-freezing={freezeOperation.busy && !view.playing && !editor.playPending ? 'true' : undefined}
              disabled={!doc || (freezeOperation.busy && !view.playing && !editor.playPending)}
              title={
                editor.playPending && !view.playing
                  ? 'Playback starts automatically when the audio is ready — click to cancel'
                  : freezeOperation.busy && !view.playing
                    ? `${describeFreezeOperation(freezeOperation)} Play works again when the freeze ends.`
                    : undefined
              }
              className={`px-2 py-0.5 rounded text-[11px] disabled:opacity-40 ${
                view.playing
                  ? 'bg-sas-danger text-sas-bg hover:bg-sas-danger/80'
                  : editor.playPending
                    ? 'bg-sas-brass/80 text-sas-bg hover:bg-sas-brass animate-pulse'
                    : 'bg-sas-accent text-sas-bg hover:bg-sas-accent-hover'
              }`}
              onClick={(): void => {
                if (view.playing || editor.playPending) void editor.stop();
                else if (!editor.justEnded()) void editor.play();
              }}
            >
              {/* S-192: a queued Play shows itself, with its cancel */}
              {view.playing
                ? 'Stop'
                : editor.playPending
                  ? 'Starting… (cancel)'
                  : freezeOperation.busy
                    ? describeFreezeOperation(freezeOperation)
                    : 'Play'}
            </button>
            <PositionReadout editor={editor} bpm={view.bpm} />
            {clipboard && (
              <span
                className="text-[11px] text-sas-muted truncate max-w-[14rem] flex-shrink"
                data-testid="arrangement-clipboard"
                title="On the clipboard: ⌘V pastes it at the caret (⌥⌘V: linked copies of sections), anywhere in this project's arrangement"
              >
                ⧉ {clipboard.label}
              </span>
            )}
            {clipNotice && (
              <span className="text-[11px] text-sas-muted truncate flex-shrink" data-testid="arrangement-clip-notice">
                {clipNotice}
              </span>
            )}

            <span className="w-px h-5 bg-sas-border flex-shrink-0" />

            {editor.busy ? (
              // S-115: calm and small — what the arranger is doing, never an error.
              <span
                className="flex items-center gap-1.5 text-[11px] text-sas-muted flex-shrink-0 tabular-nums"
                data-testid="arrangement-busy"
                role="status"
                aria-live="polite"
                title="The arranger is rendering what the arrangement needs; playback and edits aren't blocked"
              >
                <span className="inline-block w-2.5 h-2.5 rounded-full border border-sas-muted border-t-transparent animate-spin" aria-hidden="true" />
                {editor.busy.text}
                {editor.busy.total ? (
                  <span className="relative w-10 h-0.5 rounded bg-sas-border overflow-hidden" aria-hidden="true">
                    <span
                      className="absolute inset-y-0 left-0 bg-sas-accent/70"
                      style={{ width: `${Math.round((100 * Math.min(editor.busy.done ?? 0, editor.busy.total)) / editor.busy.total)}%` }}
                    />
                  </span>
                ) : null}
              </span>
            ) : stems && stems.total > 0 && (
              stems.upToDate ? arrangeMode && ( // while composing nobody looks whether an edit made a layer old; Play does
                <span className="text-[11px] text-sas-accent flex-shrink-0" data-testid="arrangement-stems" title="Every layer's stem matches the composition">
                  ● arrangement up to date
                </span>
              ) : view.playing ? (
                // S-912 r2: only while the ARRANGEMENT plays. A deck playing (or the core's owner left at
                // 'composition' after one played) never hides Render: the render stops the decks itself.
                <span
                  className="text-[11px] text-sas-brass flex-shrink-0"
                  data-testid="arrangement-stems"
                  title="Stems render only while the arrangement is stopped; the changed layers play their previous render until then"
                >
                  {stems.stale > 0 ? `${stems.stale} stale — will refresh when stopped` : `${stems.renders ?? 0} render(s) pending — when stopped`}
                </span>
              ) : stems.stale > 0 ? (
                <button className={btn} data-testid="arrangement-stems" title="Refresh the layers changed since their last render" onClick={(): void => void editor.renderStale()}>
                  Render stale ({stems.stale})
                </button>
              ) : (
                <button
                  className={btn}
                  data-testid="arrangement-stems"
                  title="Render the exact entries and exits of layers that start or stop mid-loop, and the placed treatments (until then: approximate edges, no treatments)"
                  onClick={(): void => void editor.renderStale()}
                >
                  Render pending ({stems.renders ?? 0})
                </button>
              )
            )}

            {/* S-270 / S-321 (D-129): one button — every scene equally loud (overall, or on the kick); Details (D-167: it sets the scene levels — not undoable). */}
            {!narrow && matchLevels}

            {/* S-318 / S-320 (lyrics per verse): takes play in order by themselves; this clears pinned takes — shown only when one is pinned. */}
            <AssignTakesControl doc={doc} songHasWords={songHasWords} onUndo={(): void => void editor.undo()} onApplied={(): void => void editor.reload()} />

            <div className="ml-auto flex items-center gap-1 flex-shrink-0">
              {selectedInstance && (
                editing?.kind === 'library' ? (
                  <input
                    autoFocus
                    data-testid="arrangement-library-input"
                    aria-label="Name in the library"
                    className="w-36 px-1 py-0.5 text-[11px] bg-sas-panel border border-sas-accent rounded text-sas-text"
                    value={editing.value}
                    onChange={(e): void => setEditing({ ...editing, value: e.target.value })}
                    onBlur={commitEditing}
                    onKeyDown={(e): void => {
                      if (isComposingKey(e.nativeEvent)) return;
                      if (e.key === 'Enter') commitEditing();
                      if (e.key === 'Escape') setEditing(null);
                    }}
                  />
                ) : (
                  <button
                    className={btn}
                    data-testid="arrangement-save-library"
                    title="Save this instance's variant in the library (◆ in the palette)"
                    onClick={(): void => setEditing({ kind: 'library', value: selectedInstance.label ?? 'Variant', instanceId: String(selectedInstance.id) })}
                  >
                    ◆ Save
                  </button>
                )
              )}
              <button className={btn} data-testid="arrangement-undo" disabled={!view.undo.canUndo} title={view.undo.undoLabel ? `Undo ${view.undo.undoLabel}` : 'Undo'} aria-label={view.undo.undoLabel ? `Undo ${view.undo.undoLabel}` : 'Undo'} onClick={(): void => void editor.undo()}>
                ↶
              </button>
              <button className={btn} data-testid="arrangement-redo" disabled={!view.undo.canRedo} title={view.undo.redoLabel ? `Redo ${view.undo.redoLabel}` : 'Redo'} aria-label={view.undo.redoLabel ? `Redo ${view.undo.redoLabel}` : 'Redo'} onClick={(): void => void editor.redo()}>
                ↷
              </button>
              {narrow ? (
                <MoreMenu className={btn}>
                  {matchLevels}
                  {songOut}
                </MoreMenu>
              ) : songOut}
              {expandButton}
            </div>
          </>
        )}
        {tab !== 'arrangement' && (
          <div className="ml-auto flex items-center gap-1 flex-shrink-0">
            {tab === 'transitions' && !(narrow && doc) && songOut}
            {expandButton}
          </div>
        )}
      </div>

      {editor.saving && (
        <div className="px-3 py-1 text-[11px] text-sas-muted bg-sas-panel border-b border-sas-border" role="status" data-testid="arrangement-saving">
          Saving your last change…
        </div>
      )}
      {editor.error && (
        <div className="flex items-start gap-2 px-3 py-1 text-[11px] text-sas-danger bg-sas-danger/10 border-b border-sas-border" data-testid="arrangement-error">
          {/* S-168: wraps — the notice names the silent layers and what it means; never cut off. */}
          <span className="whitespace-normal leading-snug">{editor.error}</span>
          <button
            className="ml-auto shrink-0 text-sas-muted hover:text-sas-text"
            title="Copy this message"
            data-testid="arrangement-error-copy"
            onClick={(): void => onCopy(editor.error ?? '', 'notice')}
          >
            Copy
          </button>
          <button className="text-sas-muted hover:text-sas-text" aria-label="Close" onClick={editor.clearError}>
            ×
          </button>
        </div>
      )}
      {editor.notice && (
        <div className="flex items-center gap-2 px-3 py-1 text-[11px] text-sas-brass bg-sas-panel border-b border-sas-border" data-testid="arrangement-notice">
          <span className="truncate" title={editor.notice}>{editor.notice}</span>
          <button
            className="ml-auto shrink-0 text-sas-muted hover:text-sas-text"
            title="Copy this message"
            data-testid="arrangement-notice-copy"
            onClick={(): void => onCopy(editor.notice ?? '', 'notice')}
          >
            Copy
          </button>
          {editor.noticeUndoLabel && view?.undo.undoLabel === editor.noticeUndoLabel && (
            // S-210: the switch-over's batch, while it is still the latest step.
            <button
              className="shrink-0 text-sas-accent hover:underline"
              data-testid="arrangement-notice-undo"
              onClick={(): void => {
                void editor.undo();
                editor.clearNotice();
              }}
            >
              Undo
            </button>
          )}
          <button className="text-sas-muted hover:text-sas-text" aria-label="Close" onClick={editor.clearNotice}>
            ×
          </button>
        </div>
      )}
      {exporting && (
        <ArrangementExportDialog
          arrangementId={exporting.id}
          arrangementName={exporting.name}
          staleStems={exporting.stale}
          withSong={exporting.song}
          projectClosed={exporting.projectId !== boundProjectId}
          onClose={(): void => setExporting(null)}
        />
      )}
      {publishingSong && songPublishing && (
        <SongPublishDialog
          publishing={songPublishing}
          arrangementName={publishingSong.name}
          projectClosed={publishingSong.projectId !== boundProjectId}
          onClose={closePublishing}
        />
      )}
      {opened && (
        <div className="flex items-center gap-2 px-3 py-1 text-[11px] text-sas-text bg-sas-panel border-b border-sas-border" data-testid="arrangement-opened">
          <span className="truncate">{opened}</span>
          <button className="ml-auto text-sas-muted hover:text-sas-text" aria-label="Close" onClick={(): void => setOpened(null)}>
            ×
          </button>
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col">
        {tab === 'cloud' ? (
          <div className="flex-1 min-h-0 flex flex-col">{cloudPanel}</div>
        ) : tab === 'transitions' && sceneTransitions && boundProjectId && doc ? (
          <TransitionsTab
            transitions={sceneTransitions}
            boundProjectId={boundProjectId}
            arrangement={doc}
            onSummaryChange={setTransitionsSummary}
            onStopScenePlayback={stopEverything}
            onArrangeScenes={arrangeScenes}
            canExport={total > 0}
            publishWithout
            // On a narrow page they stand below the list, as on Web; on a wide one in the header.
            onExport={narrow ? openExport : undefined}
            onPublish={narrow && songPublishing ? openPublish : undefined}
          />
        ) : tab === 'video' && songVisuals && boundProjectId ? (
          // The film of the song: read again when the tab opens and when the arrangement's parts change.
          <VideoTab api={songVisuals} refreshKey={`${boundProjectId}:${videoKey}`} />
        ) : tab === 'lyrics' && boundProjectId && doc ? (
          // S-406: the song's words, one card per section in song order (the third tab, design §3.2).
          <LyricsTab
            boundProjectId={boundProjectId}
            arrangementDoc={doc}
            selection={selection}
            onSelectSection={(id: string): void => setSelection([id])}
            onOpenSection={(id: string): void => onOpenInstance(id)}
            undoRef={lyricsUndo}
          />
        ) : !boundProjectId ? (
          <Empty text="Open a project to arrange it." />
        ) : !view ? (
          // S-372: "Loading…" while the view is asked for (retried through the bind window after a
          // restart or a switch); unavailable only once the retries ran out — with a Retry.
          editor.unavailable ? (
            <Empty text="The arrangement is unavailable.">
              <button className="px-3 py-1 rounded bg-sas-accent text-sas-bg text-[12px]" data-testid="arrangement-retry" onClick={(): void => editor.retry()}>
                Retry
              </button>
            </Empty>
          ) : (
            <Empty text="Loading…" />
          )
        ) : !doc ? (
          <Empty text={tab === 'transitions' && arrangeScenes ? 'A transition needs two scenes in the arrangement.' : 'No arrangement yet.'}>
            <button className="px-3 py-1 rounded bg-sas-accent text-sas-bg text-[12px]" data-testid={tab === 'transitions' && arrangeScenes ? 'transitions-arrange-scenes' : 'arrangement-start'} onClick={(): void => void editor.enterMode()}>
              {tab === 'transitions' && arrangeScenes ? 'Arrange scenes in order' : 'Start arrangement'}
            </button>
          </Empty>
        ) : (
          <div className={`flex-1 min-h-0 flex flex-col ${finger ? 'landscape:flex-row' : ''}`}>
          <ArrangerTimeline
            ref={timeline}
            doc={shownDoc ?? doc}
            catalog={view.catalog}
            onOps={onOps}
            newId={newId}
            selection={selection as never}
            onSelectionChange={(ids): void => setSelection(ids.map(String))}
            // S-216 (D-091): a selected clip / lane span brings its track into focus in Compose (at idle).
            onRegionSelectionChange={(region): void => composeReveal().request(revealTargetOf(region, view.catalog))}
            playheadStore={editor.playhead}
            tempo={tempo}
            onSeek={(beat: number): void => void editor.seekBeat(beat)}
            stemStatus={view.stems as never}
            peaks={peaks}
            levelsStore={editor.levelsStore}
            newTrackIds={view.newLayers as never}
            onReviewNewTrack={(trackId): void => void editor.acknowledgeNewLayer(String(trackId))}
            onOpenInstance={(id): void => onOpenInstance(String(id))}
            onLoopInstance={(id): void => onLoopInstance(String(id))}
            loopInstanceId={(view.loopInstanceId ?? null) as never}
            // S-178: the ruler loop (markers; looping the whole arrangement by default). An older
            // main sends no `loop` — the legacy loop-this-section stays.
            {...(view.loop !== undefined ? { loop: view.loop, onLoopChange: onLoopChange } : {})}
            // Placed treatments play on the desktop (S-063b: carved lanes + pre-rendered jobs).
            capabilities={view.rowMuteLive === true ? ARRANGER_CAPABILITIES_LIVE : ARRANGER_CAPABILITIES}
            flash={null}
            onCopy={onCopy}
            tool={tool}
            onToolChange={setTool}
            clipboard={clipboard}
            onClipboardChange={setClipboard}
            onNotice={setClipNotice}
            classNames={ARRANGER_CLASSNAMES}
            theme={finger ? FINGER_THEME : THEME}
            {...(finger ? { touchLayout: true, paletteOpen: adding, onPaletteOpenChange: setAdding, onEditStateChange: setEdit } : {})}
            style={{ flex: 1, minWidth: 0, minHeight: 0 }}
          />
          {finger && <FingerTools edit={edit} run={(action): void => timeline.current?.run(action)} onAdd={(): void => setAdding(true)} />}
          </div>
        )}
        {view && doc && total === 0 && (
          <div className="px-3 py-1 text-[11px] text-sas-muted">
            {finger
              ? 'Press Add to add scenes to your arrangement, optionally generate Transitions, then Publish or Export for Minstrel.'
              : 'Drag a scene from the palette onto the timeline, optionally generate Transitions, then Publish or Export for Minstrel.'}
          </div>
        )}
      </div>
    </div>
  );
};

const Empty: React.FC<{ text: string; children?: React.ReactNode }> = ({ text, children }) => {
  const isLoading = /^loading\b/i.test(text);
  return (
    <div className="flex-1 flex flex-col items-center justify-center p-4 text-[12px] text-sas-muted" data-testid="arrangement-empty">
      <div className="sas-modal-frame rounded-lg px-6 py-5 max-w-md w-full text-center flex flex-col items-center gap-2.5">
        {isLoading ? (
          <ArcaneSpinner size="sm" />
        ) : (
          <div className="w-9 h-9 rounded-full bg-sas-bg/85 border border-sas-border flex items-center justify-center text-sas-accent">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
            </svg>
          </div>
        )}
        <span className="leading-relaxed text-sas-muted">{text}</span>
        {children}
      </div>
    </div>
  );
};

/**
 * S-216: the track a region selection focuses in Compose — the lane touched last (a Cmd-click adds
 * lanes at the end), with its home scene and owning panel from the catalog. Null clears the focus.
 */
export function revealTargetOf(
  region: { spans: ReadonlyArray<{ trackId: unknown }> } | null,
  catalog: { tracks: ReadonlyArray<{ id: unknown; homeSceneId: unknown; panelId?: string | null }> }
): ComposeRevealTarget | null {
  const span = region?.spans[region.spans.length - 1];
  if (!span) return null;
  const trackDbId = String(span.trackId);
  const track = catalog.tracks.find((t) => String(t.id) === trackDbId);
  return { trackDbId, sceneId: track ? String(track.homeSceneId) : null, panelId: track?.panelId ?? null };
}

/** Position readout that follows the playhead store (its own tiny render loop, not the pane's). */
const PositionReadout: React.FC<{ editor: ReturnType<typeof useArrangementEditor>; bpm: number }> = ({ editor, bpm }) => {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    let last = -1;
    const update = (beat: number): void => {
      const s = Math.floor((beat * 60) / bpm);
      if (s !== last) {
        last = s;
        setSeconds(s);
      }
    };
    update(editor.playhead.get());
    return editor.playhead.subscribe(update);
  }, [editor.playhead, bpm]);
  return (
    <span className="text-[11px] text-sas-muted tabular-nums flex-shrink-0" data-testid="arrangement-position">
      {clock(seconds)}
    </span>
  );
};
