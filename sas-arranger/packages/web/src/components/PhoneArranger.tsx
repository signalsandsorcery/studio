/**
 * The arranger on a phone (S-197, D-084..D-087), approved design:
 * https://claude.ai/artifact/FYJgByyfSMLQqQmNCuVGMU — landscape only (held
 * upright it asks to be turned); a slim top bar (back, name, sync status,
 * play + time of the last synced mix, undo / redo, full screen); the shared
 * editor in its phone layout (`touchLayout`: long-press menus, one-finger
 * scroll, pinch zoom, M / S state on rows with the controls in the track
 * menu); and an action rail on the right edge — the touch path for the
 * keyboard shortcuts — that follows the selection. The palette is a side
 * sheet the rail's Add opens. One history (S-199): another device's changes
 * arrive as a toast with Undo and a brief outline. The top bar's ⋯ menu
 * opens History (the versions, each restorable as one undoable step) and
 * Share link… (S-202: the desktop page's opt-in / revoke flow, as a sheet
 * sized for a thumb).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { DraftDetail, Op, SceneCatalog, TrackId } from '@signalsandsorcery/arranger-contract';
import {
  ArrangerTimeline,
  type ArrangerAction,
  type ArrangerCapability,
  type ArrangerEditState,
  type ArrangerFlash,
  type ArrangerLoop,
  type ArrangerTimelineHandle,
  type PositionStore,
} from '@signalsandsorcery/arranger-ui';

import type { LivePlayback } from '../audio/useLivePlayback';
import type { Unavailable } from '../lib/availability';
import type { LoopRegion } from '../lib/loopRegion';
import { canFullscreen, enterLandscapeFullscreen, hintShown, markHintShown, wantsHomeScreenHint, type SyncChipState } from '../lib/phoneLayout';
import type { PlaybackPositionStore } from '../lib/playbackPosition';
import { KickLevelsPanel } from './KickLevelsPanel';
import { MixPlayer } from './MixPlayer';
import { RemoteToast } from './RemoteToast';
import { VersionsPanel, type VersionsPanelProps } from './VersionsPanel';

/** Rows and grips sized for a finger (≥ 44 px); the name column narrower to leave the lanes room. */
export const PHONE_THEME = { rowHeight: 44, groupHeight: 26, rulerHeight: 26, stripHeight: 40, gutterWidth: 96 };

export interface PhoneArrangerProps {
  projectId: string;
  title: string;
  doc: Parameters<typeof ArrangerTimeline>[0]['doc'];
  catalog: SceneCatalog;
  bpm: number;
  draft: DraftDetail | undefined;
  positionStore: PlaybackPositionStore;
  beatStore: PositionStore;
  timeline: ArrangerLoop;
  loop: Pick<LoopRegion, 'startSec' | 'endSec'> | null;
  onLoopChange: (next: ArrangerLoop) => void;
  onSeek: (beat: number) => void;
  canEdit: boolean;
  capabilities: Partial<Record<ArrangerCapability, boolean>>;
  onOps: (ops: Op[], label: string) => void;
  unavailable?: Unavailable;
  /** Rows the desktop composer silences (S-198), with the reason. */
  externallyMuted?: Partial<Record<TrackId, string>>;
  sync: { state: SyncChipState; text: string };
  /** Render the head's cloud preview now (S-198), when it has no audio yet. */
  render?: { request: () => void; busy: boolean; error: string | null };
  /** Live playback of this device's arrangement (S-198); absent / unavailable: the synced mix only. */
  live?: LivePlayback | null;
  /** Local edits the synced mix doesn't have yet. */
  outOfDate?: boolean;
  notes: string[];
  portrait: boolean;
  undo: { canUndo: boolean; canRedo: boolean; onUndo: () => void; onRedo: () => void };
  /** Another device's latest batch (S-199): "3 changes from your Mac · Undo". */
  remote?: { text: string; key: number; onUndo?: () => void; onDismiss: () => void } | null;
  /** What to outline for a moment (the sections and rows that just changed). */
  flash?: ArrangerFlash | null;
  /** The History sheet's versions. */
  versions?: VersionsPanelProps;
  /** The Share link sheet's content (the page's share controls, sheet layout). */
  share?: ReactNode;
  /** A finger (or the mouse) went down on the editor: sync pushes wait for the gesture's end. */
  onGestureStart?: () => void;
}

export function PhoneArranger(props: PhoneArrangerProps): JSX.Element {
  const timelineRef = useRef<ArrangerTimelineHandle | null>(null);
  const [edit, setEdit] = useState<ArrangerEditState | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [sheet, setSheet] = useState<'history' | 'share' | 'kick-levels' | null>(null);
  // Scene levels (S-270, S-321): offered when the arrangement has scene gains.
  const hasSceneGains = Object.keys(props.doc.sceneGains ?? {}).length > 0;
  const openSheet = (which: 'history' | 'share' | 'kick-levels'): void => {
    setMoreOpen(false);
    setSheet(which);
  };
  const [hint, setHint] = useState(() => wantsHomeScreenHint() && !hintShown());
  // What Play plays (S-198): this device's arrangement, live — or the synced mix.
  const liveReady = !!props.live?.available;
  const [source, setSource] = useState<'live' | 'mix'>(liveReady ? 'live' : 'mix');
  const chose = useRef(false);
  useEffect(() => {
    // Live is the default as soon as it's possible (unless the listener picked the mix); without it, the mix.
    if (!liveReady) setSource('mix');
    else if (!chose.current) setSource('live');
  }, [liveReady]);
  const playingLive = source === 'live' && liveReady;
  const run = (action: ArrangerAction): void => timelineRef.current?.run(action);

  if (props.portrait) {
    return (
      <div className="phone-arranger rotate" data-sas-part="rotate-prompt">
        <div className="rotate-icon" aria-hidden="true">
          ▯
        </div>
        <h1>Rotate your phone to arrange</h1>
        <p>The timeline needs the width. Your arrangement is saved and synced.</p>
        <SyncChip state={props.sync.state} text={props.sync.text} />
        {canFullscreen() && (
          <button type="button" className="primary" onClick={() => void enterLandscapeFullscreen()}>
            Full screen, sideways
          </button>
        )}
        <Link className="button" to={`/p/${props.projectId}`}>
          ‹ Back to the project
        </Link>
      </div>
    );
  }

  const selection = !!edit?.hasSelection;
  const rail: Array<{ action: ArrangerAction | 'add' | 'loop'; icon: string; label: string; enabled: boolean; pressed?: boolean }> = selection
    ? [
        { action: 'split', icon: '✂︎', label: 'Split', enabled: !!edit?.split },
        { action: 'join', icon: '⊕', label: 'Join', enabled: !!edit?.join },
        { action: 'copy', icon: '⧉', label: 'Copy', enabled: !!edit?.copy },
        { action: 'paste', icon: '⎘', label: 'Paste', enabled: !!edit?.paste },
        { action: 'duplicate', icon: '⿻', label: 'Duplicate', enabled: !!edit?.duplicate },
        { action: 'loopSelection', icon: '⟲', label: 'Loop this', enabled: !!edit?.loopSelection },
        { action: 'delete', icon: '⌫', label: 'Delete', enabled: !!edit?.delete },
      ]
    : [
        { action: 'tool:select', icon: '⬚', label: 'Select', enabled: true, pressed: edit?.tool !== 'draw' },
        { action: 'tool:draw', icon: '✎', label: 'Draw', enabled: props.canEdit, pressed: edit?.tool === 'draw' },
        { action: 'add', icon: '＋', label: 'Add', enabled: props.canEdit && !!props.capabilities.insert },
        { action: 'paste', icon: '⎘', label: 'Paste', enabled: !!edit?.paste },
        { action: 'loop', icon: '⟲', label: 'Loop', enabled: true, pressed: props.timeline.enabled },
        { action: 'fit', icon: '⤢', label: 'Fit', enabled: true },
      ];
  const onRail = (action: ArrangerAction | 'add' | 'loop'): void => {
    if (action === 'add') setPaletteOpen(true);
    else if (action === 'loop') props.onLoopChange({ ...props.timeline, enabled: !props.timeline.enabled });
    else run(action);
  };

  return (
    <div className="phone-arranger" data-sas-part="phone-arranger">
      <header className="phone-topbar">
        <Link className="phone-icon" to={`/p/${props.projectId}`} aria-label="Back to the project">
          ‹
        </Link>
        <strong className="phone-title">{props.title}</strong>
        <SyncChip state={props.sync.state} text={props.sync.text} />
        <span className="phone-spacer" />
        {playingLive ? (
          <span className="mix-player compact live">
            <button type="button" className="play-button" data-sas-part="live-play" onClick={props.live!.toggle} aria-label={props.live!.playing ? 'Pause' : 'Play'}>
              {props.live!.playing ? '❚❚' : '▶'}
            </button>
            <Clock store={props.positionStore} />
          </span>
        ) : props.draft ? (
          <MixPlayer draft={props.draft} positionStore={props.positionStore} loop={props.loop} compact />
        ) : null}
        {liveReady && (
          <span className="phone-source" role="group" aria-label="What Play plays">
            <button
              type="button"
              data-sas-part="source-live"
              aria-pressed={source === 'live'}
              title="Your arrangement as it is on this phone, edits included — played here (no bus FX)"
              onClick={() => {
                chose.current = true;
                setSource('live');
              }}
            >
              Live
            </button>
            <button
              type="button"
              data-sas-part="source-mix"
              aria-pressed={source === 'mix'}
              onClick={() => {
                chose.current = true;
                if (props.live?.playing) props.live.toggle();
                setSource('mix');
              }}
            >
              {mixLabel(props.draft)}
              {props.outOfDate ? ' · out of date' : ''}
            </button>
          </span>
        )}
        {!playingLive && <HeadAudio draft={props.draft} render={props.render} />}
        {(props.versions || props.share || hasSceneGains) && (
          <span className="phone-more">
            <button
              type="button"
              className="phone-icon"
              aria-label="More"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              data-sas-part="more"
              onClick={() => setMoreOpen((o) => !o)}
            >
              ⋯
            </button>
            {moreOpen && (
              <>
                <button type="button" className="phone-more-backdrop" aria-label="Close menu" tabIndex={-1} onClick={() => setMoreOpen(false)} />
                <div role="menu" aria-label="More" className="phone-more-menu">
                  {props.versions && (
                    <button type="button" role="menuitem" data-sas-part="open-history" onClick={() => openSheet('history')}>
                      History…
                    </button>
                  )}
                  {props.share && (
                    <button type="button" role="menuitem" data-sas-part="open-share" onClick={() => openSheet('share')}>
                      Share link…
                    </button>
                  )}
                  {hasSceneGains && (
                    <button type="button" role="menuitem" data-sas-part="open-kick-levels" onClick={() => openSheet('kick-levels')}>
                      Scene levels…
                    </button>
                  )}
                </div>
              </>
            )}
          </span>
        )}
        <button type="button" className="phone-icon" aria-label="Undo" disabled={!props.undo.canUndo} onClick={props.undo.onUndo}>
          ↶
        </button>
        <button type="button" className="phone-icon" aria-label="Redo" disabled={!props.undo.canRedo} onClick={props.undo.onRedo}>
          ↷
        </button>
        {canFullscreen() && (
          <button type="button" className="phone-icon" aria-label="Full screen" onClick={() => void enterLandscapeFullscreen()}>
            ⛶
          </button>
        )}
      </header>
      {hint && (
        <p className="phone-hint" role="note">
          For the full screen: tap Share, then <b>Add to Home Screen</b>, and open the arranger from there.
          <button
            type="button"
            className="phone-icon"
            aria-label="Dismiss"
            onClick={() => {
              markHintShown();
              setHint(false);
            }}
          >
            ✕
          </button>
        </p>
      )}
      {props.remote && <RemoteToast text={props.remote.text} toastKey={props.remote.key} onUndo={props.remote.onUndo} onDismiss={props.remote.onDismiss} />}
      {props.live?.note ? (
        <p className="phone-notes" role="note" data-sas-part="live-note">
          {props.live.note}
          <button type="button" className="phone-icon" aria-label="Dismiss" onClick={props.live.dismissNote}>
            ✕
          </button>
        </p>
      ) : (
        props.notes.length > 0 && <Notes notes={props.notes} />
      )}
      <div className="phone-body" onPointerDownCapture={props.onGestureStart}>
        <ArrangerTimeline
          ref={timelineRef}
          doc={props.doc}
          catalog={props.catalog}
          onOps={props.canEdit ? props.onOps : undefined}
          readOnly={!props.canEdit}
          capabilities={props.capabilities}
          touchLayout
          paletteOpen={paletteOpen}
          onPaletteOpenChange={setPaletteOpen}
          unavailable={props.unavailable}
          externallyMuted={props.externallyMuted}
          restoreMode="arrangement"
          onEditStateChange={setEdit}
          theme={PHONE_THEME}
          defaultZoom={8}
          tempo={{ bpm: props.bpm, sampleRate: 48000 }}
          playheadStore={props.beatStore}
          peaks={props.live?.peaks ?? null}
          flash={props.flash}
          loop={props.timeline}
          onLoopChange={props.onLoopChange}
          onSeek={props.onSeek}
          className="phone-editor"
          style={{ flex: 1, minWidth: 0, minHeight: 0 }}
        />
        <nav className="phone-rail" aria-label={selection ? 'Selection actions' : 'Tools'}>
          {rail.map((b) => (
            <button
              key={b.action}
              type="button"
              data-action={b.action}
              aria-label={b.label}
              aria-pressed={b.pressed}
              disabled={!b.enabled}
              onClick={() => onRail(b.action)}
            >
              <span aria-hidden="true">{b.icon}</span>
              <small>{b.label}</small>
            </button>
          ))}
        </nav>
      </div>
      {sheet === 'history' && props.versions && (
        <aside className="phone-sheet" aria-label="History" data-sas-part="history-sheet">
          <header>
            <strong>History</strong>
            <button type="button" className="phone-icon" aria-label="Close history" onClick={() => setSheet(null)}>
              ✕
            </button>
          </header>
          <VersionsPanel
            {...props.versions}
            onRestore={(v) => {
              setSheet(null);
              props.versions!.onRestore(v);
            }}
          />
        </aside>
      )}
      {sheet === 'kick-levels' && (
        <aside className="phone-sheet" aria-label="Scene levels" data-sas-part="kick-levels-sheet">
          <header>
            <strong>Scene levels</strong>
            <button type="button" className="phone-icon" aria-label="Close scene levels" onClick={() => setSheet(null)}>
              ✕
            </button>
          </header>
          <KickLevelsPanel doc={props.doc} catalog={props.catalog} />
        </aside>
      )}
      {sheet === 'share' && props.share && (
        <aside className="phone-sheet" aria-label="Share link" data-sas-part="share-sheet">
          <header>
            <strong>Share link</strong>
            <button type="button" className="phone-icon" aria-label="Close share link" onClick={() => setSheet(null)}>
              ✕
            </button>
          </header>
          {props.share}
        </aside>
      )}
    </div>
  );
}

/**
 * The synced mix, when Play plays it (the source switch's other side; Live
 * plays the stems on the phone itself, S-198): the desktop's own, or the
 * cloud preview — of the synced head. A head with no audio yet (just edited
 * here) offers to render it now.
 */
function HeadAudio({ draft, render }: { draft: DraftDetail | undefined; render?: PhoneArrangerProps['render'] }): JSX.Element | null {
  if (!draft) return null;
  if (draft.audio_url) {
    return (
      <span className="phone-chip muted" data-sas-part="head-audio" title="The last synced version of the arrangement">
        {draft.playback === 'desktop_master' ? 'Desktop mix' : 'Cloud preview'}
      </span>
    );
  }
  if (render?.busy || draft.preview_status === 'queued' || draft.preview_status === 'rendering') {
    return (
      <span className="phone-chip muted" data-sas-part="head-audio">
        Rendering your edits…
      </span>
    );
  }
  if (!render) return null;
  return (
    <button type="button" className="phone-chip" data-sas-part="render-edits" onClick={render.request} title={render.error ?? 'Render a cloud preview of the arrangement as it is now'}>
      {render.error ? 'Render failed — retry' : 'Render my edits'}
    </button>
  );
}

/** The synced mix's name: the desktop's own, or the cloud preview. */
function mixLabel(draft: DraftDetail | undefined): string {
  return draft?.playback === 'desktop_master' ? 'Desktop mix' : draft?.audio_url ? 'Cloud preview' : 'Synced mix';
}

/** m:ss of the playhead, from the position store (seconds) — updates without re-rendering the shell. */
function Clock({ store }: { store: PlaybackPositionStore }): JSX.Element {
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const show = (sec: number): void => {
      if (!ref.current) return;
      const s = Math.max(0, Math.floor(sec));
      ref.current.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    show(store.get());
    return store.subscribe(show);
  }, [store]);
  return <span className="time" ref={ref} data-sas-part="live-clock" />;
}

function SyncChip({ state, text }: { state: SyncChipState; text: string }): JSX.Element {
  return (
    <span className={`phone-chip sync ${state}`} role="status" data-sync={state}>
      <i aria-hidden="true" />
      {text}
    </span>
  );
}

function Notes({ notes }: { notes: string[] }): ReactNode {
  return <p className="phone-notes">{notes[notes.length - 1]}</p>;
}
