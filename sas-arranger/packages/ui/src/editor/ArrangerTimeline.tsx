/**
 * ArrangerTimeline — the manual arrangement editor (plan §9, J17): a scene
 * palette + variant library, an instance strip, and song-length layer lanes
 * grouped by home scene. Pure and controlled: it never mutates the document;
 * every gesture becomes ONE contract op batch through `onOps(ops, label)`
 * (see gestures.ts for the table) and the host applies it — the desktop
 * through its workspace, the web through applyOps + CAS sync.
 *
 * Rendering: the lanes and the ruler are viewport-sized canvases repainted
 * from content coordinates (bounded by what is on screen); the instance
 * strip and the gutter are DOM. Drags are hand-rolled pointer code with
 * window listeners: feedback repaints on the next animation frame from refs
 * (no React render per move), and ops are emitted once, on drop.
 *
 * CSS-free: colours and sizes from `theme`, structure from inline styles,
 * `classNames` + `data-sas-*` attributes for a host's own skin.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { flushSync } from 'react-dom';
import {
  altGroupUnits,
  assetTreatmentType,
  chosenUnit,
  clipEdgeLimits,
  clipEdgeOps,
  copyRegion,
  copySections,
  deleteRegionOps,
  formatGainDb,
  pasteRegionOps,
  pasteSectionOps,
  clipEditOps,
  clipRegion,
  restoreTrackOps,
  splitBoundaries,
  joinOps,
  moveSceneOps,
  moveTrackOps,
  splitOps,
  TREATMENT_SPECS,
  TREATMENT_TYPES,
  treatmentParamDefault,
  type ArrangementClipboard,
  type ArrangementDoc,
  type CatalogTrack,
  type ClipEdgeLimits,
  type InstanceId,
  type LayerPhase,
  type Op,
  type RegionSelection,
  type SceneCatalog,
  type SceneGain,
  type SceneId,
  type TrackId,
  type TreatmentType,
  type VariantId,
  type RegionSpan,
} from '@signalsandsorcery/arranger-contract';

import { cx, resolveTheme, type ArrangerTheme, type PositionStore } from '../theme';
import { beatAt, beatAtLine, caretLineAt, snapToGrid, spanBeats, spanFromBeats, STICKY_BAR_PX, type BarBeat } from './beatGrid';
import { clipEdgeBeatReadout, clipEdgeLines, clipEdgeNear, clipEdgeTarget, type ClipEdgeHit } from './clipEdge';
import { drawLanes, drawRuler, type DragPreview, type StemStatus } from './draw';
import { rowDropAt, rowStep, type RowDrop, type RowMove } from './reorder';
import {
  DOUBLE_TAP_MS,
  DOUBLE_TAP_PX,
  hapticTick,
  isTouch,
  isTouchContextMenu,
  LONG_PRESS_MS,
  momentumStep,
  pinchOf,
  pinchZoom,
  isKeyContextMenu,
  pointAsMouseEvent,
  releaseVelocity,
  TOUCH_SLOP_PX,
  wheelZoom,
  type PinchStart,
  type TouchPointer,
} from './touch';
import { barLines, loopEdgeReadout, loopedSection, loopFromDrag, moveLoopEdge, sameRange, sectionLoop, type ArrangerLoop, type LoopRange } from './loop';
import {
  clearLayerOps,
  deleteInstancesOps,
  deleteTreatmentOps,
  duplicateInstancesOps,
  fadeOps,
  gainOps,
  idSource,
  insertSceneOps,
  insertVariantOps,
  labelOps,
  makeUniqueOps,
  pickupBarsOps,
  moveInstancesOps,
  moveTreatmentOps,
  newLayerOffInCarvedOps,
  paintOps,
  phaseOps,
  placeAssetOps,
  placeTreatmentOps,
  resizeOps,
  clipAt,
  runClips,
  runFadeOps,
  runGainOps,
  sectionFadeOps,
  toggleLayerOps,
  treatmentParamsOps,
  unlinkResizeOps,
  type FadeAmount,
  type IdSource,
} from './gestures';
import {
  absoluteBarAt,
  barBeats,
  beatToX,
  boundaryBeat,
  buildRowLayout,
  buildTimelineModel,
  findTreatment,
  frameToBeat,
  insertionIndexAt,
  instanceBars,
  locateBeat,
  rowAt,
  treatmentAt,
  xToBeat,
  type CellRef,
  type LaneRun,
  type RowLayout,
  type Tempo,
  type TimelineInstance,
  type TimelineModel,
  type TimelineTreatment,
  type TreatmentRef,
} from './model';
import { fadeHandleHit, formatFadeLength, type LanePeaks, type WaveScale } from './waveform';
import { WaveEditor, type WaveEditTarget } from './WaveEditor';
import { SUBMENU_CLOSE_MS, SUBMENU_OPEN_MS, THUMB_GAP, useDockInView, useKeepInView, usePopupAt, useSubmenuPlacement } from './placement';
import { sectionTimeRange, timeReadout } from './timecode';

/**
 * The pointer tool. 'select' (default): click a run to select it (the whole
 * continuous run — a "16-bar kick"), click an empty cell for the paste caret,
 * drag a bar-snapped marquee over one or more lanes; Shift extends, Cmd/Ctrl
 * adds a lane. 'draw': click toggles a layer in an instance, drag paints. B
 * toggles; holding Cmd/Ctrl while dragging paints from Select.
 */
export type ArrangerTool = 'select' | 'draw';

/** Where a region paste lands when nothing is selected: a lane and an absolute bar. */
export interface ArrangerCaret {
  trackId: TrackId;
  bar: number;
  /** The beat in that bar (S-373: 1-based, the meter's beat); absent = its downbeat. */
  beat?: number;
}

/**
 * Gestures a host can switch off (all on by default; `readOnly` switches every
 * one off) — except `treatments`, which is OPT-IN (`capabilities.treatments:
 * true`): offer it only where placed treatments are rendered (the desktop's
 * treatment path, S-063b). Placed treatments are always drawn.
 */
export type ArrangerCapability =
  | 'insert'
  | 'library'
  | 'move'
  | 'copy'
  | 'link'
  | 'resize'
  | 'delete'
  | 'makeUnique'
  | 'paint'
  | 'fade'
  | 'gain'
  | 'label'
  | 'newLayers'
  | 'treatments'
  /** The rows' M / S buttons (S-166). */
  | 'mute'
  /**
   * Changing the loop (S-177): its markers, a drag across the ruler, the
   * toggle, L. Playback state, not the document — `readOnly` doesn't switch it
   * off; it needs `onLoopChange`.
   */
  | 'loop'
  /** The row menu's "Restore <track>" (S-181): every lane of the row back to a fresh seed's. */
  | 'restore'
  /**
   * Dragging a clip's start or end edge to extend or trim it (S-286), and
   * Alt+⇧+← / → · Alt+← / → on a selected clip. The play mask, like `paint`.
   */
  | 'trim'
  /**
   * Reordering the Arrange view's rows (S-284 / S-285): drag a scene group's
   * header or a track's name, the menus' Move up / down, Alt+↑ / ↓ (⇧: the
   * group), the phone's "Reorder rows…". View state, saved in the arrangement.
   */
  | 'reorder'
  /**
   * The section menu's "Take ▸" (S-319): which unit (take) of each
   * alternatives group of its scene plays there — by position (the default)
   * or picked. An `onOps` edit (`set_instance_alt_pick`).
   */
  | 'takes'
  /**
   * The song's pickup bars (S-385): the corner's "+ Bar" / "−" buttons, pinned
   * left of bar 1 — bars 0, −1 … before the first section, filled by its loop.
   * An `onOps` edit (`set_pickup_bars`).
   */
  | 'pickup';

export interface ArrangerTimelineClassNames {
  root?: string;
  palette?: string;
  paletteScene?: string;
  paletteVariant?: string;
  paletteTreatment?: string;
  header?: string;
  strip?: string;
  instance?: string;
  instanceButton?: string;
  gutter?: string;
  groupHeader?: string;
  trackLabel?: string;
  badge?: string;
  lanes?: string;
  inspector?: string;
  tooltip?: string;
  /** The instance context menu (right-click an instance). */
  contextMenu?: string;
  /** The Select / Draw tool button (corner). */
  toolToggle?: string;
  /** The transient notice line (clipped at the end, linked copies changed…). */
  notice?: string;
  /** The wave edit view (double-click a run): a drawer under the timeline. */
  waveEditor?: string;
  /** The loop on / off button by the ruler (S-177). */
  loopToggle?: string;
}

/** The actions a host's rail runs through the handle (S-197): the touch path for the keyboard shortcuts. */
export type ArrangerAction =
  | 'split'
  | 'join'
  | 'copy'
  | 'cut'
  | 'paste'
  | 'pasteLinked'
  | 'duplicate'
  | 'delete'
  | 'loopSelection'
  | 'selectAll'
  | 'clearSelection'
  | 'fit'
  | 'tool:select'
  | 'tool:draw';

/** What the current selection allows (S-197): a host's rail dims what can't run. */
export interface ArrangerEditState {
  hasSelection: boolean;
  tool: ArrangerTool;
  split: boolean;
  join: boolean;
  copy: boolean;
  cut: boolean;
  paste: boolean;
  duplicate: boolean;
  delete: boolean;
  loopSelection: boolean;
}

/** What a copy is of (S-180), for a host's "Copied …" toast. */
export type ArrangerCopyKind = 'track-id' | 'track-name' | 'section-id' | 'section-name' | 'notice';

/**
 * The gutter's meter levels as an OUTSIDE-React store (S-331), like
 * `PositionStore` for the playhead: the host writes it as levels arrive and
 * notifies; the timeline reads `get()` in the next animation frame and moves
 * each meter's bar by a compositor-only transform — no React render, no
 * layout, no paint per tick. A host's own store (any `subscribe` whose
 * listener takes the new value) fits as it is.
 */
export interface LevelsStore {
  /** The latest per-track levels, 0…1; a track with no entry shows no meter. Reading never subscribes. */
  get(): Partial<Record<TrackId, number>>;
  /** Called when the levels change (any argument is ignored: `get()` is read in the frame). Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface ArrangerTimelineProps {
  doc: ArrangementDoc;
  catalog: SceneCatalog;
  /** Every edit, as ONE batch with a human label (the undo entry). Absent ⇒ read-only. */
  onOps?: (ops: Op[], label: string) => void;
  /** Id factory for new instances / variants (default: crypto.randomUUID). */
  newId?: () => string;
  readOnly?: boolean;
  capabilities?: Partial<Record<ArrangerCapability, boolean>>;
  /**
   * Show the palette's treatment row (S-302, Steve's D-116): the layer
   * treatment chips (Roll ⅛, Stutter, Reverse…) and the riser / hit asset
   * chips, under the scene chips — desktop and the phone's sheet alike.
   * Hidden unless true ("keep the functionality for now, but it needs love
   * or needs to go"): placed treatments still draw, play, select, edit, move
   * and delete (`capabilities.treatments`), and tools still place them.
   */
  showTreatmentPalette?: boolean;
  /** Horizontal zoom in px per quarter note (controlled), or its initial value. */
  zoom?: number;
  defaultZoom?: number;
  onZoomChange?: (pxPerBeat: number) => void;
  /** Selected instances (controlled), or uncontrolled when absent. */
  selection?: InstanceId[];
  onSelectionChange?: (ids: InstanceId[]) => void;
  collapsedScenes?: SceneId[];
  onCollapsedScenesChange?: (ids: SceneId[]) => void;
  /** Playhead: in beats, or in frames with the tempo (J15), or a store of beats for per-frame updates. */
  playheadBeat?: number | null;
  playheadFrame?: number | null;
  tempo?: Tempo;
  playheadStore?: PositionStore;
  /** A click on the ruler (beats). */
  onSeek?: (beat: number) => void;
  stemStatus?: Partial<Record<TrackId, StemStatus>>;
  /** Per-track meter level, 0…1 (a new object per change re-renders the timeline; prefer `levelsStore` while playing). */
  levels?: Partial<Record<TrackId, number>>;
  /**
   * The same levels as a store (S-331): the meters follow it without
   * re-rendering the timeline (see `LevelsStore`). Given, it wins over
   * `levels`; absent, `levels` works as before.
   */
  levelsStore?: LevelsStore;
  /** Tracks new to their scene since the host last reviewed them (J4). */
  newTrackIds?: TrackId[];
  onReviewNewTrack?: (trackId: TrackId) => void;
  /** Double-click an instance: open its scene in compose mode (§4.5). */
  onOpenInstance?: (instanceId: InstanceId) => void;
  /**
   * The loop (S-177, D-074), controlled: markers on the ruler at its bounds,
   * its range shaded across the lanes (dimmer while off), a toggle by the
   * ruler. The host owns it — its default (on, the whole arrangement) and
   * where it's kept. Absent ⇒ no loop UI (the legacy props below still work).
   */
  loop?: ArrangerLoop | null;
  /**
   * A new loop, ONCE per gesture (a marker drag, a drag across the ruler, the
   * toggle or L, ⇧L for the selected sections, a ruler double-click or ⟲ for a
   * section); a drag previews live meanwhile. Absent ⇒ the loop is shown only.
   */
  onLoopChange?: (loop: ArrangerLoop) => void;
  /**
   * Loop-this-instance (Phase 6): the ⟲ button on an instance, or L with one
   * instance selected. The host owns the loop: calling it again for the
   * looped instance is the host's cue to stop.
   * @deprecated Pass `loop` / `onLoopChange` (S-177); ignored once `loop` is passed.
   */
  onLoopInstance?: (instanceId: InstanceId) => void;
  /**
   * The instance the host is looping: its ⟲ is pressed and its span tinted on the ruler.
   * @deprecated Pass `loop` (S-177); ignored once `loop` is passed.
   */
  loopInstanceId?: InstanceId | null;
  /** The pointer tool (controlled), or its initial value ('select'). */
  tool?: ArrangerTool;
  defaultTool?: ArrangerTool;
  onToolChange?: (tool: ArrangerTool) => void;
  /** The region selection (controlled), or uncontrolled when absent. Selecting regions clears the section selection. */
  regionSelection?: RegionSelection | null;
  onRegionSelectionChange?: (selection: RegionSelection | null) => void;
  /**
   * The clipboard (controlled — the host keeps it, e.g. across arrangements),
   * or an internal one when absent. Plain JSON (contract clipboard.ts).
   */
  clipboard?: ArrangementClipboard | null;
  onClipboardChange?: (clipboard: ArrangementClipboard | null) => void;
  /** One-line notices from edits (clipped at the end, linked copies changed…); also shown briefly in the editor. */
  onNotice?: (text: string) => void;
  /**
   * Copying an id, a name or a notice (S-180, D-075): present ⇒ the host
   * copies (its clipboard, its "Copied" toast) and the editor does nothing
   * more; absent ⇒ navigator.clipboard, with a short notice. Copying never
   * edits, so read-only copies too.
   */
  onCopy?: (text: string, kind: ArrangerCopyKind) => void;
  /**
   * The phone layout (S-197, D-084..D-087), for a touch-first host: rows show
   * M / S state (the controls are in the track menu, with Solo alone), a tap
   * on a track name opens its menu, menus are sized and placed for a thumb,
   * no fade corner handles (fades come from the run menu and the wave editor),
   * wider section and loop-marker grips, the wave editor as a full-screen
   * sheet, the palette as a side sheet (`paletteOpen`), no corner tool button
   * (the host's rail switches tools — `run('tool:draw')`). Touch GESTURES
   * (long-press = right-click, one finger scrolls, pinch zooms) work for touch
   * pointers either way; a mouse never gets them.
   */
  touchLayout?: boolean;
  /** The palette as a side sheet (with `touchLayout`): whether it's open, and its close. */
  paletteOpen?: boolean;
  onPaletteOpenChange?: (open: boolean) => void;
  /**
   * Scenes and tracks the host can't use yet — e.g. their stems aren't
   * uploaded (S-197): greyed in the palette with the reason, and never inserted.
   */
  unavailable?: { scenes?: Partial<Record<SceneId, string>>; tracks?: Partial<Record<TrackId, string>> };
  /**
   * "Restore <track>": 'all' (default) resets the whole lane; 'arrangement'
   * keeps its gain and gain envelope (the web, which never edits the mix).
   */
  restoreMode?: 'all' | 'arrangement';
  /** What the selection allows, whenever that changes — for a host's action rail (S-197). */
  onEditStateChange?: (state: ArrangerEditState) => void;
  /**
   * Stems' waveforms, per track (S-100): each run draws its stem's loop pass
   * tiled from its loop position, through its fades and gain. Pass a new
   * object when they change; a track without peaks draws the flat run.
   */
  peaks?: LanePeaks | null;
  /**
   * Rows the HOST silences outside the arrangement (S-166, D-060): e.g. the
   * composer's mute, which arrangement playback follows too. The value is the
   * reason shown on the row ("muted in Compose"); the row is dimmed, its M
   * stays unlit (it's not the arrangement's mute).
   */
  externallyMuted?: Partial<Record<TrackId, string>>;
  /**
   * Briefly outline what just changed (S-199): the sections and rows another
   * device edited. A new `key` plays it again (the same ids twice in a row
   * flash twice); ids not in the arrangement are ignored. Absent: nothing.
   */
  flash?: ArrangerFlash | null;
  /**
   * How waveforms are drawn (S-116): 'normalized' (default) scales each stem
   * to its own peak (at most +24 dB of visual gain) so quiet layers read;
   * 'linear' draws the true level. Purely visual.
   */
  waveScale?: WaveScale;
  showPalette?: boolean;
  theme?: Partial<ArrangerTheme>;
  classNames?: ArrangerTimelineClassNames;
  className?: string;
  style?: CSSProperties;
}

/** What to outline for a moment (the `flash` prop). */
export interface ArrangerFlash {
  instanceIds?: readonly InstanceId[];
  trackIds?: readonly TrackId[];
  /** A new key replays the flash. */
  key: string | number;
}

/** How long a flash stays lit, then fades (ms). */
export const FLASH_ON_MS = 900;
export const FLASH_FADE_MS = 700;

/** Imperative handle for hosts: scroll a beat into view, read the layout, run an action (a rail's buttons). */
export interface ArrangerTimelineHandle {
  scrollToBeat(beat: number): void;
  model(): TimelineModel;
  run(action: ArrangerAction): void;
}

const DRAG_THRESHOLD = 3;
const HANDLE_PX = 7;
/** The phone's reorder targets (S-284): every row at least a thumb's 44 px tall. */
const THUMB_PX = 44;
/** A dragged row this near the names column's top / bottom scrolls it (S-284), up to this many px a frame. */
const ROW_EDGE_PX = 32;
const ROW_EDGE_STEP = 12;
/** The phone's clip-edge grips (S-286): a 44 px touch target, centred on the edge. */
const GRIP_PX = 44;
/** Bar lines' pull on a finger (S-373): half a grip, so phone selections land on bars unless zoomed in to beats. */
const TOUCH_STICKY_PX = GRIP_PX / 2;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 240;

/** Write one inline style property only when it changes (S-331): a per-frame writer never dirties style for nothing. */
function setStyle(el: HTMLElement, property: 'display' | 'transform', value: string): void {
  if (el.style[property] !== value) el.style[property] = value;
}

/** A gutter meter a `levelsStore` drives (S-331): its track, its box (shown / hidden) and its bar (scaled). */
interface LevelMeter {
  trackId: TrackId;
  meter: HTMLElement;
  bar: HTMLElement;
}

/** The track rows' meters under the gutter. */
function findLevelMeters(gutter: HTMLElement): LevelMeter[] {
  const out: LevelMeter[] = [];
  for (const meter of gutter.querySelectorAll<HTMLElement>('[data-sas-part="track"] > [data-sas-part="level"]')) {
    const trackId = meter.parentElement?.dataset.trackId as TrackId | undefined;
    const bar = meter.firstElementChild as HTMLElement | null;
    if (trackId && bar) out.push({ trackId, meter, bar });
  }
  return out;
}

/** A level's bar as a scaleX (0…1 in 1 % steps, the `levels` bar's width) — a non-number reads as silence. */
function meterScale(level: number): number {
  return Number.isFinite(level) ? Math.round(Math.max(0, Math.min(1, level)) * 100) / 100 : 0;
}

/** Show each meter with a level (its bar scaled to it) and hide the rest — writing only what changed. */
function writeLevels(meters: readonly LevelMeter[], levels: Partial<Record<TrackId, number>>): void {
  for (const { trackId, meter, bar } of meters) {
    const level = levels[trackId];
    setStyle(meter, 'display', level === undefined ? 'none' : '');
    if (level !== undefined) setStyle(bar, 'transform', `scaleX(${meterScale(level)})`);
  }
}

type Drag =
  | { kind: 'palette-scene'; sceneId: SceneId; x: number; y: number; moved: boolean }
  | { kind: 'palette-variant'; variantId: VariantId; x: number; y: number; moved: boolean }
  | { kind: 'instance'; instanceId: InstanceId; ids: InstanceId[]; x: number; y: number; moved: boolean; additive: boolean; range: boolean }
  | { kind: 'resize'; instanceId: InstanceId; instanceIndex: number; x: number; baseBars: number; lengthBars: number }
  | {
      kind: 'paint';
      trackId: TrackId;
      from: CellRef;
      to: CellRef;
      value: boolean;
      x: number;
      y: number;
      moved: boolean;
      /** Cmd/Ctrl in Select: a click (no drag) adds / toggles this run in the region selection instead. */
      toggleOnClick?: ArrangerCaret;
    }
  /** `at0` / `at1`: the press and the pointer in timeline beats (S-373: the selection's edges snap to the beat grid). */
  | { kind: 'marquee'; anchor: ArrangerCaret; to: ArrangerCaret; at0?: number; at1?: number; finger?: true; x: number; y: number; moved: boolean; shift: boolean; additive: boolean }
  | { kind: 'section-marquee'; beat0: number; beat1: number; x: number; moved: boolean }
  /** A loop marker (S-177): `range` is the live preview. */
  | { kind: 'loop-edge'; edge: 'start' | 'end'; x: number; moved: boolean; range: LoopRange }
  /** A drag across the ruler: a new loop range (null until it moves). */
  | { kind: 'loop-range'; beat0: number; x: number; moved: boolean; range: LoopRange | null }
  | { kind: 'fade'; run: LaneRun; edge: 'in' | 'out'; x: number; beats: number; moved: boolean; free: boolean }
  /** A clip's start / end edge (S-286; S-373 by the beat): `line` is the grid line it would land on, `to` the clip's beat there, held inside `limits`. */
  | { kind: 'clip-edge'; trackId: TrackId; edge: 'start' | 'end'; limits: ClipEdgeLimits; line: number; to: BarBeat | null; x: number; moved: boolean }
  | {
      kind: 'palette-treatment';
      type: TreatmentType;
      /** An asset chip: the mix-assets track whose stem it places. */
      assetTrackId?: TrackId;
      x: number;
      y: number;
      moved: boolean;
      at: { trackId: TrackId; instanceIndex: number; bar: number } | null;
    }
  | { kind: 'treatment'; item: TimelineTreatment; x: number; y: number; moved: boolean; to: CellRef | null }
  /** A scene group's header or a track's name being dragged up / down the Arrange view (S-284 / S-285). */
  | { kind: 'row'; move: RowMove; name: string; x: number; y: number; moved: boolean; drop: RowDrop | null; lastY: number };

function defaultNewId(): string {
  const random = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID;
  return random ? random.call((globalThis as { crypto?: unknown }).crypto) : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const plural = (n: number, one: string): string => (n === 1 ? one : `${n} instances`);

/** "Copied …" per kind (S-180). */
const COPIED: Record<ArrangerCopyKind, string> = {
  'track-id': 'track ID',
  'track-name': 'track name',
  'section-id': 'section ID',
  'section-name': 'section name',
  notice: 'the message',
};

/** The loop markers' width (px): the hit area, centred on the loop's bound — wider for a finger (touchLayout). */
const LOOP_MARKER_PX = 9;
const LOOP_MARKER_TOUCH_PX = 28;
/** How long a tapped lane's info chip (treatment, guest, phase jump) stays. */
const INFO_CHIP_MS = 2000;

/** A finger on the timeline (S-197): what it pressed, and what it's doing now. */
interface TouchSession {
  target: 'lanes' | 'strip' | 'gutter' | 'instance';
  pointers: Map<number, TouchPointer>;
  start: TouchPointer;
  mode: 'pending' | 'pan' | 'held' | 'pinch' | 'handoff';
  timer: ReturnType<typeof setTimeout> | null;
  last: { x: number; y: number };
  samples: Array<{ x: number; y: number; t: number }>;
  pinch?: { start: PinchStart; zoom: number; beat: number; scrollTop: number; left: number };
  trackId?: TrackId;
  instanceId?: InstanceId;
  /** Where a long-press-drag selection anchors. */
  heldAt?: ArrangerCaret;
  /** Where the hold landed, in timeline beats (S-373: the selection box snaps from there). */
  heldBeat?: number;
  /** Pan along these axes only (the strip scrolls sideways, the names column up and down). */
  axes: { x: boolean; y: boolean };
}
/** How long a loop sent to the host stays shown without its `loop` prop catching up. */
const PENDING_LOOP_MS = 1000;

const loopKey = (loop: ArrangerLoop | null | undefined): string => (loop ? `${loop.startBeat}:${loop.endBeat}:${loop.enabled}` : '');

/** The loop to draw: a drag's live preview, else one just sent to the host, else the host's. */
function shownLoop(drag: Drag | null, pending: ArrangerLoop | null, loop: ArrangerLoop | null | undefined): ArrangerLoop | null {
  if (!loop) return null;
  if (drag?.kind === 'loop-edge' && drag.moved) return { ...drag.range, enabled: loop.enabled };
  if (drag?.kind === 'loop-range' && drag.moved && drag.range) return { ...drag.range, enabled: true };
  return pending ?? loop;
}

/** Read out, not shown. */
const SPOKEN_ONLY: CSSProperties = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' };

export const ArrangerTimeline = forwardRef<ArrangerTimelineHandle, ArrangerTimelineProps>(function ArrangerTimeline(props, handleRef) {
  const {
    doc,
    catalog,
    onOps,
    newId,
    readOnly = false,
    capabilities,
    showPalette = true,
    classNames = {},
  } = props;
  const theme = useMemo(() => resolveTheme(props.theme), [props.theme]);
  const model = useMemo(() => buildTimelineModel(doc, catalog), [doc, catalog]);
  const ids: IdSource = useMemo(() => idSource(newId ?? defaultNewId), [newId]);

  const [zoomState, setZoomState] = useState(props.defaultZoom ?? 12);
  const pxPerBeat = props.zoom ?? zoomState;
  const setZoom = (value: number): void => {
    const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
    if (props.zoom === undefined) setZoomState(next);
    props.onZoomChange?.(next);
  };

  const [selectionState, setSelectionState] = useState<InstanceId[]>([]);
  const selection = props.selection ?? selectionState;
  const selectionSet = useMemo(() => new Set(selection), [selection]);
  const setSelection = (next: InstanceId[]): void => {
    if (props.selection === undefined) setSelectionState(next);
    props.onSelectionChange?.(next);
    if (next.length > 0) {
      // One selection kind at a time: sections clear the regions and the caret.
      if (props.regionSelection === undefined) setRegionState(null);
      else if (props.regionSelection) props.onRegionSelectionChange?.(null);
      setCaret(null);
    }
  };

  const [collapsedState, setCollapsedState] = useState<SceneId[]>([]);
  const collapsed = props.collapsedScenes ?? collapsedState;
  const collapsedSet = useMemo(() => new Set(collapsed), [collapsed]);
  const toggleCollapsed = (sceneId: SceneId): void => {
    const next = collapsedSet.has(sceneId) ? collapsed.filter((s) => s !== sceneId) : [...collapsed, sceneId];
    if (props.collapsedScenes === undefined) setCollapsedState(next);
    props.onCollapsedScenesChange?.(next);
  };

  /** The phone's "Reorder rows…" mode (S-284): a finger on a row drags it instead of scrolling; every row a thumb tall. */
  const [reorderingState, setReordering] = useState(false);
  const reordering = !!props.touchLayout && reorderingState;
  const groupHeight = reordering ? Math.max(theme.groupHeight, THUMB_PX) : theme.groupHeight;
  const layout: RowLayout = useMemo(
    () => buildRowLayout(model, collapsedSet, { rowHeight: theme.rowHeight, groupHeight }),
    [model, collapsedSet, theme.rowHeight, groupHeight]
  );

  const can = useCallback(
    (cap: ArrangerCapability): boolean =>
      !readOnly && onOps !== undefined && (cap === 'treatments' ? capabilities?.treatments === true : capabilities?.[cap] !== false),
    [readOnly, onOps, capabilities]
  );
  const emit = useCallback(
    (ops: Op[], label: string): void => {
      if (ops.length > 0 && onOps) onOps(ops, label);
    },
    [onOps]
  );
  /** The loop can be changed here (S-177): playback state, so not gated by readOnly. */
  const canLoop = !!props.loop && !!props.onLoopChange && capabilities?.loop !== false;
  /** The section the loop is exactly (its ⟲ reads pressed). */
  const loopedId = props.loop ? (loopedSection(model, props.loop)?.id ?? null) : (props.loopInstanceId ?? null);

  const [inspector, setInspector] = useState<{ instanceId: InstanceId; trackId: TrackId } | null>(null);
  const [selectedTreatment, setSelectedTreatment] = useState<TreatmentRef | null>(null);
  // A selection whose treatment is gone (deleted, undone, its variant resized) clears itself.
  const selectedItem = findTreatment(model, selectedTreatment);
  useEffect(() => {
    if (selectedTreatment && !selectedItem) setSelectedTreatment(null);
  }, [selectedTreatment, selectedItem]);
  const [renaming, setRenaming] = useState<InstanceId | null>(null);
  // The flash (S-199): lit, then fading (the outline transitions away), then gone. Reduced motion: no fade.
  const [flashing, setFlashing] = useState<{ instances: Set<string>; tracks: Set<string>; phase: 'on' | 'fade' } | null>(null);
  const flashKey = props.flash?.key ?? null;
  useEffect(() => {
    const flash = props.flash;
    if (!flash || ((flash.instanceIds?.length ?? 0) === 0 && (flash.trackIds?.length ?? 0) === 0)) return;
    const instances = new Set<string>(flash.instanceIds ?? []);
    const tracks = new Set<string>(flash.trackIds ?? []);
    setFlashing({ instances, tracks, phase: 'on' });
    const still = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let fadeTimer: ReturnType<typeof setTimeout> | undefined;
    const onTimer = setTimeout(() => {
      if (still) return setFlashing(null);
      setFlashing({ instances, tracks, phase: 'fade' });
      fadeTimer = setTimeout(() => setFlashing(null), FLASH_FADE_MS);
    }, FLASH_ON_MS);
    return () => {
      clearTimeout(onTimer);
      if (fadeTimer) clearTimeout(fadeTimer);
    };
    // Only a new key replays it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flashKey]);
  /** A flash's inline style for a section or row (none at all unless one is playing: the desktop is untouched). */
  const flashStyle = (lit: boolean | undefined, inset: boolean): CSSProperties | undefined =>
    !lit || !flashing
      ? undefined
      : flashing.phase === 'on'
        ? { boxShadow: `${inset ? 'inset ' : ''}0 0 0 2px ${theme.flash}` }
        : { boxShadow: `${inset ? 'inset ' : ''}0 0 0 2px transparent`, transition: `box-shadow ${FLASH_FADE_MS}ms ease-out` };
  /** The instance context menu: which instance, where (root-relative px). */
  const [instanceMenu, setInstanceMenu] = useState<{ instanceId: InstanceId; x: number; y: number; byKey?: true } | null>(null);
  /** The run context menu (right-click a run or a selected region): its runs, where, and the cell for the settings. */
  const [runMenu, setRunMenu] = useState<{
    runs: LaneRun[];
    clicked?: LaneRun;
    /** The absolute bar right-clicked, and the region the menu acts on (S-117 split / join). */
    bar: number;
    target: RegionSelection | null;
    instanceId: InstanceId;
    trackId: TrackId;
    x: number;
    y: number;
    byKey?: boolean;
  } | null>(null);
  /** The wave edit view (S-102): which run it shows. */
  const [waveEdit, setWaveEdit] = useState<WaveEditTarget | null>(null);
  // The phone's sheets follow what can be seen of the editor (S-269).
  /** A chip is being pulled out of the sheet: the sheet is out of sight, but stays until the finger is up, for the browser sends the finger's moves to it. */
  const [pulling, setPulling] = useState(false);
  const paletteSheetRef = useRef<HTMLDivElement | null>(null);
  const waveSheetRef = useRef<HTMLDivElement | null>(null);
  useDockInView(paletteSheetRef, !!(props.touchLayout && props.paletteOpen));
  useDockInView(waveSheetRef, !!(props.touchLayout && waveEdit));

  // --- tool, region selection, caret, clipboard, notices (S-096) ---
  const [toolState, setToolState] = useState<ArrangerTool>(props.defaultTool ?? 'select');
  const tool = props.tool ?? toolState;
  const setTool = (next: ArrangerTool): void => {
    if (props.tool === undefined) setToolState(next);
    props.onToolChange?.(next);
  };
  const [regionState, setRegionState] = useState<RegionSelection | null>(null);
  const region = props.regionSelection !== undefined ? props.regionSelection : regionState;
  /** The phone's grips (S-286) sit on the selected clip — one selected span that is a whole clip. */
  const gripClip = useMemo(() => {
    if (!props.touchLayout || !region || region.spans.length !== 1) return null;
    const span = region.spans[0];
    const clip = clipRegion(doc, catalog, span.trackId, span.fromBar);
    return clip && clip.fromBar === span.fromBar && clip.toBar === span.toBar ? clip : null;
  }, [props.touchLayout, region, doc, catalog]);
  const [caret, setCaret] = useState<ArrangerCaret | null>(null);
  /** Shift-click extends from here (regions) … */
  const regionAnchorRef = useRef<ArrangerCaret | null>(null);
  /** … and from here (sections). */
  const sectionAnchorRef = useRef<InstanceId | null>(null);
  /** The section the arrow keys stepped to last. */
  const sectionCursorRef = useRef<InstanceId | null>(null);
  const hintId = useId();
  /** The editor was reached with the keyboard: its edge shows that. */
  const [keyFocus, setKeyFocus] = useState(false);
  const [clipboardState, setClipboardState] = useState<ArrangementClipboard | null>(null);
  const clipboard = props.clipboard !== undefined ? props.clipboard : clipboardState;
  /** The notice line: an edit's note (copyable), or the editor's own "Copied …" (not). */
  const [notice, setNotice] = useState<{ text: string; copyable: boolean } | null>(null);
  /** The notice the pointer is on: it stays until the pointer leaves (S-180). */
  const [heldNotice, setHeldNotice] = useState<object | null>(null);
  useEffect(() => {
    if (!notice || heldNotice === notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice, heldNotice]);
  /** The track row menu (S-180 / S-181): which row, where (root-relative px). */
  const [trackMenu, setTrackMenu] = useState<{ trackId: TrackId; x: number; y: number; byKey?: boolean } | null>(null);
  /** A scene group header's menu (S-284): Move up / down, collapse. */
  const [groupMenu, setGroupMenu] = useState<{ sceneId: SceneId; x: number; y: number; byKey?: boolean } | null>(null);

  // --- refs ---------------------------------------------------------------
  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const headerInnerRef = useRef<HTMLDivElement | null>(null);
  const gutterInnerRef = useRef<HTMLDivElement | null>(null);
  const laneCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rulerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const laneMarkerRef = useRef<HTMLDivElement | null>(null);
  /** Where a dragged row would land (S-284): a line across the names column. */
  const rowMarkerRef = useRef<HTMLDivElement | null>(null);
  /** A group header drag just ended: its click must not collapse the group. */
  const suppressHeaderClickRef = useRef(false);
  /** The frame of a row drag's edge scroll (S-284). */
  const rowScrollFrameRef = useRef<number | null>(null);
  const headerMarkerRef = useRef<HTMLDivElement | null>(null);
  const lanePlayheadRef = useRef<HTMLDivElement | null>(null);
  const headerPlayheadRef = useRef<HTMLDivElement | null>(null);
  /** The gutter meters a `levelsStore` drives (S-331): found after every commit, written in an animation frame. */
  const levelMetersRef = useRef<LevelMeter[]>([]);
  const levelFrameRef = useRef<number | null>(null);
  /** Time readouts (S-169): under the pointer on the ruler, and beside the playhead while it moves. */
  const rulerReadoutRef = useRef<HTMLDivElement | null>(null);
  const playheadReadoutRef = useRef<HTMLDivElement | null>(null);
  const readoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The loop markers on the ruler (S-177), placed imperatively (they follow a drag without a render). */
  const loopStartRef = useRef<HTMLDivElement | null>(null);
  const loopEndRef = useRef<HTMLDivElement | null>(null);
  /** A loop just sent to the host, shown until its `loop` prop catches up (no snap-back while it round-trips). */
  const pendingLoopRef = useRef<ArrangerLoop | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loopKeyRef = useRef<string>('');
  /** The click that ends a drag across the ruler doesn't seek. */
  const suppressRulerClickRef = useRef(false);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef({ left: 0, top: 0 });
  const dragRef = useRef<Drag | null>(null);
  /** The last press on the lanes (a second one close by in time and place is a double-click). */
  const lastPressRef = useRef<{ t: number; x: number; y: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const zoomAnchorRef = useRef<{ beat: number; offset: number } | null>(null);

  // The latest render's values, for window listeners (stable identities).
  const latest = useRef({ model, layout, doc, catalog, pxPerBeat, selection, theme, can, emit, ids, props, selectedTreatment, tool, region, caret, clipboard });
  latest.current = { model, layout, doc, catalog, pxPerBeat, selection, theme, can, emit, ids, props, selectedTreatment, tool, region, caret, clipboard };

  // --- painting ---------------------------------------------------------------
  /** The loop markers at a range's bounds (dimmer while it's off), or hidden. */
  const placeLoopMarkers = useCallback((loop: ArrangerLoop | null): void => {
    const ppb = latest.current.pxPerBeat;
    for (const [el, beat] of [
      [loopStartRef.current, loop?.startBeat],
      [loopEndRef.current, loop?.endBeat],
    ] as const) {
      if (!el) continue;
      if (!loop || beat === undefined) {
        el.style.display = 'none';
        continue;
      }
      el.style.display = 'block';
      el.style.transform = `translateX(${beatToX(beat, ppb) - (latest.current.props.touchLayout ? LOOP_MARKER_TOUCH_PX : LOOP_MARKER_PX) / 2}px)`;
      el.style.opacity = loop.enabled ? '1' : '0.45';
      el.dataset.beat = String(beat);
    }
  }, []);

  const paintNow = useCallback((): void => {
    frameRef.current = null;
    const { model: m, layout: l, pxPerBeat: ppb, theme: t, selection: sel, selectedTreatment: picked, props: p, region: reg, caret: car } = latest.current;
    const viewport = viewportRef.current;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const { left, top } = scrollRef.current;
    const drag = dragRef.current;
    const preview: DragPreview = {};
    if (drag?.kind === 'paint' && drag.moved) preview.paint = { trackId: drag.trackId, from: drag.from, to: drag.to, value: drag.value };
    if (drag?.kind === 'resize') preview.resize = { instanceIndex: drag.instanceIndex, lengthBars: drag.lengthBars };
    if (drag?.kind === 'fade' && drag.moved) preview.fade = { run: drag.run, edge: drag.edge, beats: drag.beats };
    if (drag?.kind === 'clip-edge' && drag.moved) {
      const span = spanBeats(m, drag.limits.clip);
      if (span) {
        preview.clipEdge = {
          trackId: drag.trackId,
          edge: drag.edge,
          clip: span,
          to: drag.edge === 'start' ? [drag.line, span[1]] : [span[0], drag.line],
        };
      }
    }
    if (drag?.kind === 'palette-treatment' && drag.moved && drag.at) {
      const inst = m.instances[drag.at.instanceIndex];
      const start = inst.startBeat + (drag.at.bar - 1) * inst.qpb;
      preview.treatment = { trackId: drag.at.trackId, startBeat: start, endBeat: start + inst.qpb };
    }
    if (drag?.kind === 'treatment' && drag.moved && drag.to) {
      const inst = m.instances[drag.to.instanceIndex];
      const start = inst.startBeat + (drag.to.bar - 1) * inst.qpb;
      const span = Math.max(inst.qpb, drag.item.endBeat - drag.item.startBeat);
      preview.treatment = { trackId: drag.item.trackId, startBeat: start, endBeat: Math.min(inst.startBeat + inst.lengthBeats, start + span) };
    }
    const loop = shownLoop(drag, pendingLoopRef.current, p.loop);
    placeLoopMarkers(loop);
    const width = viewport?.clientWidth ?? 0;
    const height = viewport?.clientHeight ?? 0;
    const lanes = laneCanvasRef.current;
    if (lanes && width > 0 && height > 0) {
      lanes.width = Math.floor(width * dpr);
      lanes.height = Math.floor(height * dpr);
      lanes.style.width = `${width}px`;
      lanes.style.height = `${height}px`;
      const ctx = lanes.getContext('2d');
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawLanes(ctx, {
          model: m,
          layout: l,
          pxPerBeat: ppb,
          theme: t,
          viewport: { x: left, y: top, width, height },
          selection: new Set(sel),
          preview,
          selectedTreatment: picked,
          region: drag?.kind === 'marquee' && drag.moved ? regionRect(drag.anchor, drag.to) : reg,
          caret: car,
          peaks: p.peaks ?? null,
          waveScale: p.waveScale,
          dimmed: dimmedRows(m, p.externallyMuted),
          fadeHandles: latest.current.can('fade') && !p.touchLayout,
          loop,
        });
      }
    }
    const ruler = rulerCanvasRef.current;
    if (ruler && width > 0) {
      ruler.width = Math.floor(width * dpr);
      ruler.height = Math.floor(t.rulerHeight * dpr);
      ruler.style.width = `${width}px`;
      ruler.style.height = `${t.rulerHeight}px`;
      const ctx = ruler.getContext('2d');
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawRuler(ctx, m, ppb, t, { x: left, width, height: t.rulerHeight }, p.loop ? null : (p.loopInstanceId ?? null), loop);
      }
    }
  }, []);

  const repaint = useCallback((): void => {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      paintNow();
      return;
    }
    if (frameRef.current === null) frameRef.current = window.requestAnimationFrame(paintNow);
  }, [paintNow]);

  useEffect(() => () => {
    if (frameRef.current !== null && typeof window !== 'undefined') window.cancelAnimationFrame(frameRef.current);
  }, []);

  // Header and gutter follow the lane viewport's scroll by transform (no render).
  const applyScroll = useCallback((): void => {
    const { left, top } = scrollRef.current;
    if (headerInnerRef.current) headerInnerRef.current.style.transform = `translateX(${-left}px)`;
    if (gutterInnerRef.current) gutterInnerRef.current.style.transform = `translateY(${-top}px)`;
  }, []);

  const onScroll = (): void => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    scrollRef.current = { left: viewport.scrollLeft, top: viewport.scrollTop };
    applyScroll();
    repaint();
  };

  useLayoutEffect(() => {
    // A zoom around the pointer keeps that beat under it.
    const anchor = zoomAnchorRef.current;
    const viewport = viewportRef.current;
    if (anchor && viewport) {
      viewport.scrollLeft = Math.max(0, anchor.beat * pxPerBeat - anchor.offset);
      scrollRef.current.left = viewport.scrollLeft;
      zoomAnchorRef.current = null;
      applyScroll();
    }
    // A new loop from the host replaces the one pending.
    const key = loopKey(props.loop);
    if (key !== loopKeyRef.current) {
      loopKeyRef.current = key;
      pendingLoopRef.current = null;
    }
    paintNow();
  }, [model, layout, pxPerBeat, theme, selection, selectedTreatment, props.loopInstanceId, loopKey(props.loop), props.peaks, props.waveScale, props.externallyMuted, can, region, caret, paintNow, applyScroll]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () => () => {
      if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
    },
    []
  );

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => repaint());
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [repaint]);

  // --- playhead -------------------------------------------------------------
  const placePlayhead = useCallback((beat: number | null): void => {
    const ppb = latest.current.pxPerBeat;
    for (const el of [lanePlayheadRef.current, headerPlayheadRef.current]) {
      if (!el) continue;
      if (beat === null || !Number.isFinite(beat)) {
        setStyle(el, 'display', 'none');
        continue;
      }
      // S-331: a tick changes only the transform, and each playhead is its own compositor layer (no paint).
      setStyle(el, 'display', 'block');
      setStyle(el, 'transform', `translateX(${beatToX(beat, ppb)}px)`);
    }
  }, []);

  const propBeat =
    props.playheadBeat ?? (props.playheadFrame != null && props.tempo ? frameToBeat(props.playheadFrame, props.tempo) : null);
  useLayoutEffect(() => {
    if (!props.playheadStore) placePlayhead(propBeat);
  }, [propBeat, pxPerBeat, props.playheadStore, placePlayhead]);
  /**
   * The time beside the playhead (S-169) while the store moves it: bar.beat ·
   * m:ss.s, as DOM text (no render); it hides once updates stop (stopped).
   */
  const showPlayheadReadout = useCallback((beat: number | null): void => {
    const el = playheadReadoutRef.current;
    const bpm = latest.current.props.tempo?.bpm;
    if (!el) return;
    if (readoutTimerRef.current) clearTimeout(readoutTimerRef.current);
    if (beat === null || !Number.isFinite(beat) || !bpm) {
      setStyle(el, 'display', 'none');
      return;
    }
    // S-331: new text (a layout of this small layer) only when the time reads differently — ~10×/s, not every frame.
    const text = timeReadout(latest.current.model, beat, bpm);
    if (el.textContent !== text) el.textContent = text;
    setStyle(el, 'display', 'block');
    setStyle(el, 'transform', `translateX(${beatToX(beat, latest.current.pxPerBeat) + 4}px)`);
    readoutTimerRef.current = setTimeout(() => {
      if (playheadReadoutRef.current) playheadReadoutRef.current.style.display = 'none';
    }, 600);
  }, []);
  useEffect(
    () => () => {
      if (readoutTimerRef.current) clearTimeout(readoutTimerRef.current);
    },
    []
  );
  useEffect(() => {
    const store = props.playheadStore;
    if (!store) return;
    placePlayhead(store.get());
    return store.subscribe((beat) => {
      placePlayhead(beat);
      showPlayheadReadout(beat);
    });
  }, [props.playheadStore, pxPerBeat, placePlayhead, showPlayheadReadout]);

  // --- meters (S-331) --------------------------------------------------------
  // With a `levelsStore`, every track row renders its meter hidden and React
  // never touches its display or bar again: after each commit the meters are
  // re-found and set from the store, and each store change writes them once,
  // in the next animation frame (show / hide, and the bar's scaleX).
  useLayoutEffect(() => {
    const store = props.levelsStore;
    const gutter = gutterInnerRef.current;
    if (!store || !gutter) {
      levelMetersRef.current = [];
      return;
    }
    levelMetersRef.current = findLevelMeters(gutter);
    writeLevels(levelMetersRef.current, store.get());
  });
  useEffect(() => {
    const store = props.levelsStore;
    if (!store) return;
    const frame = (): void => {
      levelFrameRef.current = null;
      writeLevels(levelMetersRef.current, store.get());
    };
    const unsubscribe = store.subscribe(() => {
      if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') frame();
      else if (levelFrameRef.current === null) levelFrameRef.current = window.requestAnimationFrame(frame);
    });
    writeLevels(levelMetersRef.current, store.get()); // a change between the commit and this subscription
    return () => {
      unsubscribe();
      if (levelFrameRef.current !== null && typeof window !== 'undefined') window.cancelAnimationFrame(levelFrameRef.current);
      levelFrameRef.current = null;
    };
  }, [props.levelsStore]);

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToBeat(beat: number) {
        const viewport = viewportRef.current;
        if (!viewport) return;
        viewport.scrollLeft = Math.max(0, beatToX(beat, latest.current.pxPerBeat) - viewport.clientWidth / 3);
        onScroll();
      },
      model: () => latest.current.model,
      run: (action: ArrangerAction) => actionsRef.current[action]?.(),
    }),
    [] // eslint-disable-line react-hooks/exhaustive-deps
  );
  /** The rail's actions (S-197), refreshed every render so they act on the current selection. */
  const actionsRef = useRef<Partial<Record<ArrangerAction, () => void>>>({});

  // --- geometry of pointer events ---------------------------------------------
  /** Content coordinates (x in timeline px, y in lane px) of a client point. */
  const contentPoint = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = viewportRef.current?.getBoundingClientRect();
    return {
      x: clientX - (rect?.left ?? 0) + scrollRef.current.left,
      y: clientY - (rect?.top ?? 0) + scrollRef.current.top,
    };
  };
  /** The tooltip as a readout at a content point (a fade's length while hovering or dragging its handle). */
  const showReadout = (text: string, point: { x: number; y: number }): void => {
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    tooltip.textContent = text;
    tooltip.style.display = 'block';
    tooltip.style.transform = `translate(${point.x + 10}px, ${point.y + 12}px)`;
  };
  const isDropTarget = (target: EventTarget | null): boolean =>
    target instanceof Element && !!rootRef.current?.contains(target) && !!target.closest('[data-sas-drop]');

  const showMarker = (index: number | null): void => {
    const { model: m, pxPerBeat: ppb } = latest.current;
    for (const el of [laneMarkerRef.current, headerMarkerRef.current]) {
      if (!el) continue;
      if (index === null) {
        el.style.display = 'none';
        continue;
      }
      el.style.display = 'block';
      el.style.transform = `translateX(${beatToX(boundaryBeat(m, index), ppb) - 1}px)`;
      el.dataset.sasIndex = String(index);
    }
  };

  /** The ruler readout at a loop marker (S-177): "Loop start 5.1 · 0:08.0". */
  const showLoopReadout = (edge: 'start' | 'end', beat: number): void => {
    const el = rulerReadoutRef.current;
    if (!el) return;
    const { model: m, props: p, pxPerBeat: ppb } = latest.current;
    el.textContent = `Loop ${edge} ${loopEdgeReadout(m, beat, p.tempo?.bpm)}`;
    el.style.display = 'block';
    el.style.transform = `translateX(${beatToX(beat, ppb) - scrollRef.current.left + 6}px)`;
  };
  /** Send the host a new loop (once per gesture); it stays drawn until the host's `loop` catches up. */
  const commitLoop = (next: ArrangerLoop): void => {
    const { props: p } = latest.current;
    if (!p.loop || !p.onLoopChange || (sameRange(next, p.loop) && next.enabled === p.loop.enabled)) return;
    pendingLoopRef.current = next;
    if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
    pendingTimerRef.current = setTimeout(() => {
      if (pendingLoopRef.current === next) {
        pendingLoopRef.current = null;
        repaint();
      }
    }, PENDING_LOOP_MS);
    p.onLoopChange(next);
    placeLoopMarkers(next);
    repaint();
  };

  // --- drags ----------------------------------------------------------------------
  const onWindowMove = useCallback((event: PointerEvent): void => {
    const drag = dragRef.current;
    if (!drag) return;
    if ((drag.kind === 'palette-scene' || drag.kind === 'palette-variant' || drag.kind === 'palette-treatment') && !drag.moved) {
      // A finger pulls a chip out sideways; up and down scrolls the sheet, and a tap may tremble.
      const [dx, dy] = [Math.abs(event.clientX - drag.x), Math.abs(event.clientY - drag.y)];
      if (event.pointerType === 'touch' && (dx < TOUCH_SLOP_PX || dx < dy)) return;
      // The phone's palette sheet gets out of the way once a chip is being dragged onto the timeline.
      const p = latest.current.props;
      if (p.touchLayout && p.paletteOpen && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= DRAG_THRESHOLD) {
        setPulling(true);
        p.onPaletteOpenChange?.(false);
      }
    }
    const { model: m, pxPerBeat: ppb } = latest.current;
    const point = contentPoint(event.clientX, event.clientY);
    switch (drag.kind) {
      case 'palette-scene':
      case 'palette-variant':
      case 'instance': {
        if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < DRAG_THRESHOLD) return;
        drag.moved = true;
        showMarker(isDropTarget(event.target) ? insertionIndexAt(m, xToBeat(point.x, ppb)) : null);
        return;
      }
      case 'marquee': {
        if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < DRAG_THRESHOLD) return;
        drag.moved = true;
        const row = rowAt(latest.current.layout, point.y);
        const at = xToBeat(point.x, ppb);
        const cell = beatAt(m, at);
        const trackId = row?.kind === 'track' ? row.track.id : drag.to.trackId;
        if (cell && (Math.abs((drag.at1 ?? -1) - at) > 1e-9 || trackId !== drag.to.trackId)) {
          drag.to = { trackId, bar: cell.bar, beat: cell.beat };
          drag.at1 = at;
          repaint();
        }
        return;
      }
      case 'section-marquee': {
        if (!drag.moved && Math.abs(event.clientX - drag.x) < DRAG_THRESHOLD) return;
        drag.moved = true;
        drag.beat1 = xToBeat(point.x, ppb);
        return;
      }
      case 'loop-edge': {
        const loop = latest.current.props.loop;
        if (!loop || (!drag.moved && Math.abs(event.clientX - drag.x) < DRAG_THRESHOLD)) return;
        drag.moved = true;
        drag.range = moveLoopEdge(barLines(m), loop, drag.edge, xToBeat(point.x, ppb));
        showLoopReadout(drag.edge, drag.edge === 'start' ? drag.range.startBeat : drag.range.endBeat);
        placeLoopMarkers({ ...drag.range, enabled: loop.enabled });
        repaint();
        return;
      }
      case 'loop-range': {
        if (!drag.moved && Math.abs(event.clientX - drag.x) < DRAG_THRESHOLD) return;
        drag.moved = true;
        const beat = xToBeat(point.x, ppb);
        drag.range = loopFromDrag(barLines(m), drag.beat0, beat);
        if (drag.range) {
          const forward = beat >= drag.beat0;
          showLoopReadout(forward ? 'end' : 'start', forward ? drag.range.endBeat : drag.range.startBeat);
          placeLoopMarkers({ ...drag.range, enabled: true });
        }
        repaint();
        return;
      }
      case 'resize': {
        const inst = m.instances[drag.instanceIndex];
        const bars = Math.max(1, drag.baseBars + Math.round(xToBeat(event.clientX - drag.x, ppb) / inst.qpb));
        if (bars !== drag.lengthBars) {
          drag.lengthBars = bars;
          repaint();
        }
        return;
      }
      case 'paint': {
        if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < DRAG_THRESHOLD) return;
        drag.moved = true;
        const hit = locateBeat(m, xToBeat(point.x, ppb));
        if (hit && (hit.instanceIndex !== drag.to.instanceIndex || hit.bar !== drag.to.bar)) {
          drag.to = { instanceIndex: hit.instanceIndex, bar: hit.bar };
        }
        repaint();
        return;
      }
      case 'palette-treatment': {
        if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < DRAG_THRESHOLD) return;
        drag.moved = true;
        drag.at = treatmentDropAt(m, event.target, point, drag.assetTrackId);
        repaint();
        return;
      }
      case 'treatment': {
        if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < DRAG_THRESHOLD) return;
        drag.moved = true;
        const hit = locateBeat(m, xToBeat(point.x, ppb));
        drag.to = hit && !m.instances[hit.instanceIndex].missing ? { instanceIndex: hit.instanceIndex, bar: hit.bar } : null;
        repaint();
        return;
      }
      case 'fade': {
        if (!drag.moved && Math.abs(event.clientX - drag.x) < DRAG_THRESHOLD) return;
        drag.moved = true;
        const runBeats = drag.run.endBeat - drag.run.startBeat;
        const edgeX = beatToX(drag.edge === 'in' ? drag.run.startBeat : drag.run.endBeat, ppb);
        const beats = xToBeat(drag.edge === 'in' ? point.x - edgeX : edgeX - point.x, ppb);
        // Snap to 1/4 beat; Alt = free.
        drag.free = event.altKey;
        drag.beats = Math.max(0, Math.min(runBeats, drag.free ? Number(beats.toFixed(3)) : Math.round(beats * 4) / 4));
        showReadout(fadeReadout(m, drag.run, drag.edge, drag.beats), point);
        repaint();
        return;
      }
      case 'row': {
        if (!drag.moved && Math.abs(event.clientY - drag.y) < DRAG_THRESHOLD) return;
        if (!drag.moved && drag.move.what === 'group') suppressHeaderClickRef.current = true;
        drag.moved = true;
        drag.lastY = event.clientY;
        placeRowDrop(drag);
        if (rowScrollFrameRef.current === null) rowEdgeScroll();
        return;
      }
      case 'clip-edge': {
        if (!drag.moved && Math.abs(event.clientX - drag.x) < DRAG_THRESHOLD) return;
        drag.moved = true;
        // By the beat (S-373): the edge snaps to the nearest beat line (bar lines sticky), held at the section, the next clip, and 1 beat.
        const target = clipEdgeTarget(m, drag.limits, xToBeat(point.x, ppb), ppb, latest.current.props.touchLayout ? TOUCH_STICKY_PX : undefined);
        if (!target) return;
        drag.line = target.line;
        drag.to = target.to;
        showReadout(clipEdgeBeatReadout(m.trackById.get(drag.trackId)?.name ?? drag.trackId, m, drag.limits, target.line, target.held), point);
        repaint();
        return;
      }
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const endDrag = useCallback((): void => {
    if ((dragRef.current?.kind === 'fade' || dragRef.current?.kind === 'clip-edge') && tooltipRef.current) tooltipRef.current.style.display = 'none';
    if (dragRef.current?.kind === 'row') placeRowMarker(null);
    if (rowScrollFrameRef.current !== null && typeof window !== 'undefined') window.cancelAnimationFrame(rowScrollFrameRef.current);
    rowScrollFrameRef.current = null;
    setPulling(false);
    const loopDrag = dragRef.current?.kind === 'loop-edge' || dragRef.current?.kind === 'loop-range';
    dragRef.current = null;
    if (loopDrag) {
      // The markers leave the preview now, not on the next frame.
      if (rulerReadoutRef.current) rulerReadoutRef.current.style.display = 'none';
      placeLoopMarkers(shownLoop(null, pendingLoopRef.current, latest.current.props.loop));
    }
    window.removeEventListener('pointermove', onWindowMove);
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    window.removeEventListener('pointerup', onWindowUp);
    window.removeEventListener('pointercancel', endDrag);
    showMarker(null);
    repaint();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onWindowUp = useCallback((event: PointerEvent): void => {
    const drag = dragRef.current;
    endDrag();
    if (!drag) return;
    const { model: m, doc: d, catalog: c, pxPerBeat: ppb, selection: sel, can: allowed, emit: send, ids: idSrc } = latest.current;
    const point = contentPoint(event.clientX, event.clientY);
    const dropIndex = (): number => insertionIndexAt(m, xToBeat(point.x, ppb));
    switch (drag.kind) {
      case 'palette-scene': {
        const scene = c.scenes.find((s) => s.id === drag.sceneId);
        if (!allowed('insert') || !scene) return;
        // A click (no drag) appends; a drag inserts where it lands.
        if (drag.moved && !isDropTarget(event.target)) return;
        send(insertSceneOps(d, c, drag.sceneId, drag.moved ? dropIndex() : m.instances.length, idSrc), `Insert ${scene.name}`);
        return;
      }
      case 'palette-variant': {
        const variant = d.variants[drag.variantId];
        if (!allowed('library') || !variant) return;
        if (drag.moved && !isDropTarget(event.target)) return;
        const linked = event.altKey && allowed('link');
        send(
          insertVariantOps(d, drag.variantId, drag.moved ? dropIndex() : m.instances.length, { linked }, idSrc),
          `Insert ${variant.name ?? 'variant'}${linked ? ' (linked)' : ''}`
        );
        return;
      }
      case 'instance': {
        const inst = m.byId.get(drag.instanceId);
        if (!drag.moved) {
          // A click selects; Shift extends from the last clicked; Cmd / Ctrl adds or removes.
          const anchor = sectionAnchorRef.current ? m.byId.get(sectionAnchorRef.current) : undefined;
          if (drag.range && anchor && inst) {
            const [a, b] = anchor.index <= inst.index ? [anchor.index, inst.index] : [inst.index, anchor.index];
            setSelectionLatest(m.instances.slice(a, b + 1).map((x) => x.id));
          } else if (drag.additive) {
            setSelectionLatest(sel.includes(drag.instanceId) ? sel.filter((s) => s !== drag.instanceId) : [...sel, drag.instanceId]);
            sectionAnchorRef.current = drag.instanceId;
          } else {
            setSelectionLatest([drag.instanceId]);
            sectionAnchorRef.current = drag.instanceId;
          }
          return;
        }
        if (!isDropTarget(event.target) || !inst) return;
        const mode = event.altKey ? 'link' : event.metaKey || event.ctrlKey ? 'copy' : 'move';
        if (!allowed(mode)) return;
        const what = drag.ids.length === 1 ? (m.byId.get(drag.ids[0])?.label ?? 'instance') : `${drag.ids.length} instances`;
        if (mode === 'move') send(moveInstancesOps(d, drag.ids, dropIndex()), `Move ${what}`);
        else send(duplicateInstancesOps(d, drag.ids, dropIndex(), { linked: mode === 'link' }, idSrc), `${mode === 'link' ? 'Link' : 'Copy'} ${what}`);
        return;
      }
      case 'resize': {
        const inst = m.instances[drag.instanceIndex];
        if (!allowed('resize') || !inst) return;
        // Alt on release: resize just this one — a linked instance is unlinked first.
        if (event.altKey && inst.linked && allowed('makeUnique')) {
          send(unlinkResizeOps(d, inst.id, drag.lengthBars, idSrc), `Resize ${inst.label} to ${drag.lengthBars} bars (unlinked)`);
          return;
        }
        send(resizeOps(d, inst.id, drag.lengthBars), `Resize ${inst.label} to ${drag.lengthBars} bars`);
        return;
      }
      case 'paint': {
        const track = m.trackById.get(drag.trackId);
        const name = track?.name ?? drag.trackId;
        if (!drag.moved && drag.toggleOnClick) {
          toggleRunInRegion(drag.toggleOnClick);
          return;
        }
        if (!drag.moved) {
          const inst = m.instances[drag.from.instanceIndex];
          send(toggleLayerOps(d, c, inst.id, drag.trackId), `Toggle ${name} in ${inst.label}`);
          return;
        }
        send(paintOps(d, c, drag.trackId, drag.from, drag.to, drag.value), `Paint ${name} ${drag.value ? 'on' : 'off'}`);
        return;
      }
      case 'marquee': {
        if (drag.moved) {
          regionAnchorRef.current = drag.anchor;
          selectRegion(regionRect(drag.anchor, drag.to, drag.at0 !== undefined && drag.at1 !== undefined ? [drag.at0, drag.at1] : undefined, drag.finger));
          return;
        }
        if (drag.shift && regionAnchorRef.current) {
          selectRegion(regionRect(regionAnchorRef.current, drag.anchor));
          return;
        }
        if (drag.additive) {
          toggleRunInRegion(drag.anchor);
          return;
        }
        // A click: the CLIP under it (the run, bounded by clip boundaries — S-117), or — on an empty cell — the paste caret
        // on the nearest beat line (S-373; bar lines sticky).
        regionAnchorRef.current = drag.anchor;
        const run = clipRegion(d, c, drag.anchor.trackId, drag.anchor.bar, drag.anchor.beat);
        if (run) selectRegion({ spans: [run] });
        else {
          selectRegion(null);
          setSelectionLatest([]);
          // S-382: on the bar line when one is near, else the beat clicked — never the beat after it.
          const line = drag.at0 !== undefined ? beatAtLine(m, caretLineAt(m, drag.at0, ppb, stickyPx(drag.finger)), 'start') : null;
          setCaret(line ? { trackId: drag.anchor.trackId, bar: line.bar, beat: line.beat } : drag.anchor);
        }
        return;
      }
      case 'loop-edge':
      case 'loop-range': {
        const loop = latest.current.props.loop;
        if (!drag.moved || !drag.range || !loop) return;
        if (drag.kind === 'loop-range') suppressRulerClickRef.current = true;
        // A new range drawn on the ruler turns the loop on; moving a marker keeps it as it was.
        commitLoop({ ...drag.range, enabled: drag.kind === 'loop-range' ? true : loop.enabled });
        return;
      }
      case 'section-marquee': {
        if (!drag.moved) {
          setSelectionLatest([]);
          return;
        }
        const [a, b] = drag.beat0 <= drag.beat1 ? [drag.beat0, drag.beat1] : [drag.beat1, drag.beat0];
        selectRegion(null);
        setSelectionLatest(m.instances.filter((x) => x.startBeat < b && x.startBeat + x.lengthBeats > a).map((x) => x.id));
        return;
      }
      case 'palette-treatment': {
        if (!allowed('treatments')) return;
        const spec = TREATMENT_SPECS[drag.type];
        const assetName = drag.assetTrackId ? (m.trackById.get(drag.assetTrackId)?.name ?? drag.assetTrackId) : null;
        const header = event.target instanceof Element && !!event.target.closest('[data-sas-part="header"]');
        if (drag.moved && header && drag.assetTrackId) {
          // An asset on an instance header: a hit on its downbeat, a riser into its end.
          const hit = locateBeat(m, xToBeat(point.x, ppb), { clamp: false });
          const inst = hit ? m.instances[hit.instanceIndex] : undefined;
          if (inst && !inst.missing) send(placeAssetOps(d, c, inst.id, drag.assetTrackId, idSrc), `Place ${assetName} in ${inst.label}`);
          return;
        }
        const at = drag.moved ? treatmentDropAt(m, event.target, point, drag.assetTrackId) : null;
        if (!at) return;
        const inst = m.instances[at.instanceIndex];
        send(
          placeTreatmentOps(d, c, { instanceId: inst.id, trackId: at.trackId, bar: at.bar }, drag.type, idSrc),
          `${spec.label}${assetName ? ` (${assetName})` : ''} in ${inst.label} bar ${at.bar}`
        );
        return;
      }
      case 'treatment': {
        const ref: TreatmentRef = { instanceId: drag.item.instanceId, trackId: drag.item.trackId, treatmentId: drag.item.treatment.id };
        if (!drag.moved) {
          selectTreatmentLatest(ref);
          return;
        }
        if (!allowed('treatments') || !drag.to) return;
        const inst = m.instances[drag.to.instanceIndex];
        const ops = moveTreatmentOps(d, ref, { instanceId: inst.id, bar: drag.to.bar }, idSrc);
        send(ops, `Move ${drag.item.spec.label} to ${inst.label} bar ${drag.to.bar}`);
        const placed = ops.find((op) => op.op === 'set_treatment');
        if (placed?.op === 'set_treatment') selectTreatmentLatest({ instanceId: inst.id, trackId: ref.trackId, treatmentId: placed.treatment.id });
        return;
      }
      case 'fade': {
        if (!drag.moved) return;
        const inst = m.instances[drag.run.instanceIndex];
        const name = m.trackById.get(drag.run.trackId)?.name ?? drag.run.trackId;
        const at = clipAt(m, drag.run);
        if (!at) return;
        // The dragged clip's own fade (S-381); ¼ beat steps unless Alt (to 1/1000).
        const beats = drag.free ? Number(drag.beats.toFixed(3)) : Number((Math.round(drag.beats / 0.25) * 0.25).toFixed(6));
        const edit = clipEditOps(d, c, [{ ...at, [drag.edge === 'in' ? 'fadeIn' : 'fadeOut']: { beats: beats > 0 ? beats : null } }]);
        const linked = edit.notes.find((n) => n.startsWith('also changes'));
        send(
          edit.ops,
          `${beats > 0 ? `Fade ${drag.edge} ${name}: ${formatFadeLength(beats, inst.qpb)}` : `Remove fade ${drag.edge} ${name}`}${linked ? ` — ${linked}` : ''}`
        );
        return;
      }
      case 'row': {
        if (!drag.moved || !allowed('reorder') || !drag.drop || drag.drop.unchanged) return;
        const move = drag.move;
        const ops = move.what === 'group' ? moveSceneOps(d, c, move.sceneId, drag.drop.toIndex) : moveTrackOps(d, c, move.trackId, drag.drop.toIndex);
        send(ops, move.what === 'group' ? `Move ${drag.name} group` : `Move ${drag.name}`);
        return;
      }
      case 'clip-edge': {
        const { clip } = drag.limits;
        if (!drag.moved) {
          // A click on the edge picks the clip, as a click inside it does.
          regionAnchorRef.current = { trackId: clip.trackId, bar: clip.fromBar };
          selectRegion({ spans: [clip] });
          return;
        }
        const lines = clipEdgeLines(m, drag.limits);
        if (!allowed('trim') || !drag.to || !lines || Math.abs(drag.line - lines.at) < 1e-9) return;
        const at = drag.limits.beats?.at;
        const edit = clipEdgeOps(d, c, { trackId: drag.trackId, bar: at?.bar ?? drag.limits.at, ...(at ? { beat: at.beat } : {}), edge: drag.edge, toBar: drag.to.bar, toBeat: drag.to.beat });
        if (edit.ops.length === 0) return;
        send(edit.ops, edit.label);
        if (edit.span) selectRegion({ spans: [edit.span] });
        return;
      }
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const selectTreatmentLatest = (ref: TreatmentRef | null): void => {
    setSelectedTreatment(ref);
    if (ref) setInspector(null);
  };

  /**
   * Where a treatment dragged from the palette would land: the lane cell under
   * the pointer (a layer type needs a track row), or — for an asset chip — its
   * asset track's lane at the bar under the pointer, whatever row it is over.
   */
  const treatmentDropAt = (
    m: TimelineModel,
    target: EventTarget | null,
    point: { x: number; y: number },
    assetTrackId?: TrackId
  ): { trackId: TrackId; instanceIndex: number; bar: number } | null => {
    if (!(target instanceof Element) || !target.closest('[data-sas-part="lanes"]')) return null;
    const hit = locateBeat(m, xToBeat(point.x, latest.current.pxPerBeat), { clamp: false });
    if (!hit || m.instances[hit.instanceIndex].missing) return null;
    if (assetTrackId) return { trackId: assetTrackId, instanceIndex: hit.instanceIndex, bar: hit.bar };
    const row = rowAt(latest.current.layout, point.y);
    return row?.kind === 'track' ? { trackId: row.track.id, instanceIndex: hit.instanceIndex, bar: hit.bar } : null;
  };

  const setSelectionLatest = (next: InstanceId[]): void => {
    const p = latest.current.props;
    if (p.selection === undefined) setSelectionState(next);
    p.onSelectionChange?.(next);
    if (next.length > 0) {
      // One selection kind at a time: sections clear the regions.
      if (p.regionSelection === undefined) setRegionState(null);
      else if (latest.current.region) p.onRegionSelectionChange?.(null);
      setCaret(null);
    }
  };

  /** Select regions (null clears); one kind at a time, so the sections clear. */
  const selectRegion = (next: RegionSelection | null): void => {
    const p = latest.current.props;
    const value = next && next.spans.length > 0 ? next : null;
    if (p.regionSelection === undefined) setRegionState(value);
    p.onRegionSelectionChange?.(value);
    if (value) {
      setCaret(null);
      if (latest.current.selection.length > 0) {
        if (p.selection === undefined) setSelectionState([]);
        p.onSelectionChange?.([]);
      }
    }
  };

  const setClipboardLatest = (next: ArrangementClipboard | null): void => {
    const p = latest.current.props;
    if (p.clipboard === undefined) setClipboardState(next);
    p.onClipboardChange?.(next);
  };

  const notify = (notes: readonly string[]): void => {
    if (notes.length === 0) return;
    const text = notes.join(' · ');
    setNotice({ text, copyable: true });
    latest.current.props.onNotice?.(text);
  };

  /** Copy an id, a name or a notice (S-180): the host's onCopy, else the clipboard and a short notice. */
  const copyText = (text: string, kind: ArrangerCopyKind): void => {
    if (props.onCopy) {
      props.onCopy(text, kind);
      return;
    }
    const failed = (): void => setNotice({ text: `Couldn’t copy — select it here: ${text}`, copyable: false });
    const clipboardApi = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (!clipboardApi?.writeText) {
      failed();
      return;
    }
    clipboardApi.writeText(text).then(() => setNotice({ text: `Copied ${COPIED[kind]}`, copyable: false }), failed);
  };
  const turnNewTrackOff = (trackId: TrackId): void => {
    const track = model.trackById.get(trackId);
    emit(newLayerOffInCarvedOps(doc, catalog, trackId), `${track?.name ?? trackId} off in arranged sections`);
  };
  /**
   * The section menu's "Take ▸" (S-319): one per alternatives group of the
   * section's scene with two or more units — "Auto (by position)" and each
   * take, the one that plays here checked.
   */
  const takeMenus = (instanceId: InstanceId): MenuEntry[] => {
    const inst = model.byId.get(instanceId);
    if (!inst || inst.missing || !can('takes')) return [];
    const groups = new Map<string, CatalogTrack[]>();
    for (const t of catalog.tracks) {
      if (t.altGroupId && t.homeSceneId === inst.sceneId) groups.set(t.altGroupId, [...(groups.get(t.altGroupId) ?? []), t]);
    }
    const units = altGroupUnits(catalog);
    const menus: MenuEntry[] = [];
    for (const [groupId, members] of groups) {
      const orders = units.get(groupId) ?? [];
      if (orders.length < 2) continue;
      const pick = inst.altPicks?.[groupId];
      const picked = pick !== undefined && orders.includes(pick) ? pick : undefined;
      const byPosition = chosenUnit(orders, undefined, inst.ordinal);
      const nameOf = (order: number): string => members.filter((m) => (m.altOrder ?? 0) === order).map((m) => m.name ?? m.id).join(' + ');
      const set = (order: number | null, label: string): void => emit([{ op: 'set_instance_alt_pick', instanceId, groupId, order }], label);
      menus.push({
        label: groups.size === 1 ? 'Take' : `Take: ${nameOf(orders[0])}`,
        submenu: [
          {
            label: `${picked === undefined ? '✓ ' : ''}Auto (by position): ${orders.indexOf(byPosition) + 1}`,
            disabled: picked === undefined,
            run: () => set(null, `${inst.label}: take by position`),
          },
          'separator',
          ...orders.map((order, k): MenuEntry => ({
            label: `${picked === order ? '✓ ' : ''}${k + 1} · ${nameOf(order)}`,
            disabled: picked === order,
            run: () => set(order, `${inst.label}: take ${k + 1}`),
          })),
        ],
      });
    }
    return menus;
  };

  /** A scene's handle letter (A, B…): the catalog's, whatever the Arrange view's order (S-284). */
  const letterOf = (sceneId: SceneId): string => model.groups.find((g) => g.sceneId === sceneId)?.letter ?? '';

  /** The insertion line for a dragged row (S-284), or hidden. */
  const placeRowMarker = (drop: RowDrop | null): void => {
    const marker = rowMarkerRef.current;
    if (!marker) return;
    marker.style.display = drop ? 'block' : 'none';
    if (drop) marker.style.top = `${drop.lineY - 1}px`;
  };
  /** A press on a group header or a track's name: a reorder drag once it moves (S-284 / S-285). */
  const startRowDrag = (event: ReactPointerEvent, move: RowMove, name: string): void => {
    event.preventDefault();
    suppressHeaderClickRef.current = false;
    startDrag({ kind: 'row', move, name, x: event.clientX, y: event.clientY, moved: false, drop: null, lastY: event.clientY });
  };
  /** Where the dragged row would land under the finger / pointer now, and its line. */
  const placeRowDrop = (drag: Extract<Drag, { kind: 'row' }>): void => {
    const top = gutterInnerRef.current?.getBoundingClientRect().top ?? 0;
    drag.drop = rowDropAt(latest.current.layout, drag.move, drag.lastY - top);
    placeRowMarker(drag.drop && !drag.drop.unchanged ? drag.drop : null);
  };
  /**
   * A row dragged to the names column's top or bottom edge scrolls it, faster
   * the further in (S-284): a sideways phone shows only a few rows, and the
   * place a row is going may be out of view.
   */
  const rowEdgeScroll = (): void => {
    rowScrollFrameRef.current = null;
    const drag = dragRef.current;
    const viewport = viewportRef.current;
    const box = gutterInnerRef.current?.parentElement?.getBoundingClientRect();
    if (drag?.kind !== 'row' || !drag.moved || !viewport || !box || box.height <= 0) return;
    const zone = Math.min(ROW_EDGE_PX, box.height / 4);
    const into = drag.lastY < box.top + zone ? drag.lastY - (box.top + zone) : drag.lastY > box.bottom - zone ? drag.lastY - (box.bottom - zone) : 0;
    if (into === 0) return;
    const before = viewport.scrollTop;
    viewport.scrollTop = before + Math.max(-ROW_EDGE_STEP, Math.min(ROW_EDGE_STEP, into / 2));
    if (viewport.scrollTop === before) return; // the end of the rows: nothing more to show
    onScroll();
    placeRowDrop(drag);
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') rowScrollFrameRef.current = window.requestAnimationFrame(rowEdgeScroll);
  };
  /** Move a row one step up (-1) or down (+1) in its list (S-284 / S-285): the menus and Alt+↑ / ↓. */
  const moveRow = (move: RowMove, step: -1 | 1): void => {
    if (!can('reorder')) return;
    const way = step < 0 ? 'up' : 'down';
    if (move.what === 'group') {
      const ids = model.groups.map((g) => g.sceneId);
      const to = rowStep(ids.indexOf(move.sceneId), ids.length, step);
      const name = model.groups.find((g) => g.sceneId === move.sceneId)?.name ?? move.sceneId;
      if (to !== null) emit(moveSceneOps(doc, catalog, move.sceneId, to), `Move ${name} group ${way}`);
      return;
    }
    const ids = (model.groups.find((g) => g.sceneId === move.sceneId)?.tracks ?? []).map((t) => t.id);
    const to = rowStep(ids.indexOf(move.trackId), ids.length, step);
    const name = model.trackById.get(move.trackId)?.name ?? move.trackId;
    if (to !== null) emit(moveTrackOps(doc, catalog, move.trackId, to), `Move ${name} ${way}`);
  };
  const onGroupContextMenu = (event: React.MouseEvent, sceneId: SceneId): void => {
    event.preventDefault();
    if (fromFinger(event)) return;
    const rect = rootRef.current?.getBoundingClientRect();
    setInstanceMenu(null);
    setRunMenu(null);
    setTrackMenu(null);
    setGroupMenu({ sceneId, x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0), byKey: isKeyContextMenu(event) });
  };

  const onTrackContextMenu = (event: React.MouseEvent, trackId: TrackId): void => {
    event.preventDefault();
    if (fromFinger(event)) return;
    const rect = rootRef.current?.getBoundingClientRect();
    setInstanceMenu(null);
    setRunMenu(null);
    setGroupMenu(null);
    setTrackMenu({ trackId, x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0), byKey: isKeyContextMenu(event) });
  };

  /** How close a bar line pulls an edge (S-373): a few px with a mouse, half a grip under a finger. */
  const stickyPx = (finger?: boolean): number => (finger || latest.current.props.touchLayout ? TOUCH_STICKY_PX : STICKY_BAR_PX);

  /**
   * A rectangle: every track row between two cells, the beats between them
   * (S-373). A drag (`lines`: the press and the pointer) spans the grid lines
   * they snap to — beat lines, bar lines sticky; a shift-click spans the two
   * cells' beats, inclusive.
   */
  const regionRect = (a: ArrangerCaret, b: ArrangerCaret, lines?: [number, number], finger?: boolean): RegionSelection => {
    const { layout: l, model: m, pxPerBeat: ppb } = latest.current;
    const rows = l.rows.filter((r): r is Extract<typeof r, { kind: 'track' }> => r.kind === 'track');
    const ia = rows.findIndex((r) => r.track.id === a.trackId);
    const ib = rows.findIndex((r) => r.track.id === b.trackId);
    const [r0, r1] = ia <= ib ? [ia, ib] : [ib, ia];
    let start: number | null = null;
    let end: number | null = null;
    // A finger selects the cells it touches: whole bars, unless zoomed in so a beat is a finger's pull wide (S-373).
    const fingerBars = !!finger && !!lines && (() => {
      const cell = beatAt(m, lines[0]);
      return !cell || (cell.endBeat - cell.startBeat) * ppb < TOUCH_STICKY_PX;
    })();
    if (fingerBars) {
      lines = undefined;
      a = { trackId: a.trackId, bar: a.bar };
      b = { trackId: b.trackId, bar: b.bar };
    }
    if (lines) {
      const p = snapToGrid(m, lines[0], ppb, stickyPx(finger));
      const q = snapToGrid(m, lines[1], ppb, stickyPx(finger));
      [start, end] = p <= q ? [p, q] : [q, p];
      if (end - start < 1e-9) {
        const cell = beatAt(m, lines[0]);
        if (cell) [start, end] = [cell.startBeat, cell.endBeat];
      }
    } else {
      const sa = spanBeats(m, { fromBar: a.bar, toBar: a.bar, fromBeat: a.beat ?? 1, toBeat: a.beat });
      const sb = spanBeats(m, { fromBar: b.bar, toBar: b.bar, fromBeat: b.beat ?? 1, toBeat: b.beat });
      if (sa && sb) [start, end] = [Math.min(sa[0], sb[0]), Math.max(sa[1], sb[1])];
    }
    const spanOn = (trackId: TrackId): RegionSpan => {
      const span = start !== null && end !== null ? spanFromBeats(m, trackId, start, end) : null;
      const [fromBar, toBar] = a.bar <= b.bar ? [a.bar, b.bar] : [b.bar, a.bar];
      return span ?? { trackId, fromBar, toBar };
    };
    if (r0 < 0) return { spans: [spanOn(a.trackId)] };
    return { spans: rows.slice(r0, r1 + 1).map((r) => spanOn(r.track.id)) };
  };

  /** Cmd/Ctrl-click: the clip under the cell joins the selection (its lane's span widens), or leaves it. */
  const toggleRunInRegion = (cell: ArrangerCaret): void => {
    const { doc: d, catalog: c, region: reg } = latest.current;
    const run = clipRegion(d, c, cell.trackId, cell.bar, cell.beat) ?? { trackId: cell.trackId, fromBar: cell.bar, toBar: cell.bar };
    const spans = [...(reg?.spans ?? [])];
    const at = spans.findIndex((s) => s.trackId === cell.trackId);
    const m = latest.current.model;
    const a = at >= 0 ? spanBeats(m, spans[at]) : null;
    const b = spanBeats(m, run);
    if (at < 0) spans.push(run);
    else if (a && b && Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) spans.splice(at, 1);
    else if (a && b) spans[at] = spanFromBeats(m, cell.trackId, Math.min(a[0], b[0]), Math.max(a[1], b[1])) ?? run;
    regionAnchorRef.current = cell;
    selectRegion({ spans });
  };

  const startDrag = (drag: Drag): void => {
    if (dragRef.current) endDrag();
    dragRef.current = drag;
    window.addEventListener('pointermove', onWindowMove);
    window.addEventListener('pointerup', onWindowUp);
    window.addEventListener('pointercancel', endDrag); // the browser took the finger, to scroll: nothing is dropped
  };

  useEffect(() => () => {
    window.removeEventListener('pointermove', onWindowMove);
    window.removeEventListener('pointerup', onWindowUp);
    window.removeEventListener('pointercancel', endDrag);
  }, [onWindowMove, onWindowUp, endDrag]);

  // --- handlers -----------------------------------------------------------------------
  /** A finger's moves belong to what it pressed; let go, they tell what lies under it. */
  const letGo = (event: ReactPointerEvent): void => {
    if (event.pointerType === 'touch') (event.target as Element).releasePointerCapture?.(event.pointerId);
  };
  const onPaletteScenePointerDown = (event: ReactPointerEvent, sceneId: SceneId): void => {
    if (event.button !== 0 || !can('insert')) return;
    event.preventDefault();
    letGo(event);
    startDrag({ kind: 'palette-scene', sceneId, x: event.clientX, y: event.clientY, moved: false });
  };
  const onPaletteVariantPointerDown = (event: ReactPointerEvent, variantId: VariantId): void => {
    if (event.button !== 0 || !can('library')) return;
    event.preventDefault();
    letGo(event);
    startDrag({ kind: 'palette-variant', variantId, x: event.clientX, y: event.clientY, moved: false });
  };

  const onPaletteTreatmentPointerDown = (event: ReactPointerEvent, type: TreatmentType, assetTrackId?: TrackId): void => {
    if (event.button !== 0 || !can('treatments')) return;
    event.preventDefault();
    letGo(event);
    startDrag({ kind: 'palette-treatment', type, assetTrackId, x: event.clientX, y: event.clientY, moved: false, at: null });
  };

  const onInstancePointerDown = (event: ReactPointerEvent, instanceId: InstanceId): void => {
    if (event.button !== 0) return;
    const additive = event.metaKey || event.ctrlKey;
    const group = selectionSet.has(instanceId) && selection.length > 1 ? selection : [instanceId];
    rootRef.current?.focus({ preventScroll: true });
    if (isTouch(event)) {
      // A finger moves the section as a mouse would; held still, it opens the section's menu instead.
      beginTouch(event, 'instance', { instanceId });
      const session = touchRef.current;
      if (session && session.mode === 'pinch') return;
      if (session) session.mode = 'handoff';
    }
    startDrag({ kind: 'instance', instanceId, ids: group, x: event.clientX, y: event.clientY, moved: false, additive, range: event.shiftKey });
  };

  const onInstanceContextMenu = (event: React.MouseEvent, instanceId: InstanceId): void => {
    event.preventDefault();
    if (fromFinger(event)) return;
    const rect = rootRef.current?.getBoundingClientRect();
    if (!selectionSet.has(instanceId)) setSelection([instanceId]);
    setInspector(null);
    setInstanceMenu({ instanceId, x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) });
  };

  const onResizePointerDown = (event: ReactPointerEvent, instanceId: InstanceId): void => {
    event.stopPropagation();
    if (event.button !== 0 || !can('resize')) return;
    const inst = model.byId.get(instanceId);
    if (!inst) return;
    event.preventDefault();
    startDrag({ kind: 'resize', instanceId, instanceIndex: inst.index, x: event.clientX, baseBars: inst.lengthBars, lengthBars: inst.lengthBars });
  };

  /**
   * The fade handle under a point in a track row, if any: the drawn handle
   * (a square at the run's top corner, with a little slack), else — a run too
   * narrow to draw them — the upper part of the fade's end.
   */
  const fadeHandleAt = (trackId: TrackId, x: number, yInRow: number, rowHeight: number): { run: LaneRun; edge: 'in' | 'out' } | null => {
    // No corner handles on the phone (D-087): fades come from the run menu and the wave editor.
    if (yInRow > rowHeight * 0.5 || props.touchLayout) return null;
    // Every clip's own handles (S-381), grabbed only INSIDE the clip (S-382: outside, the grid wins).
    for (const run of model.clips.get(trackId) ?? []) {
      const edge = fadeHandleHit(run, x, yInRow, pxPerBeat);
      if (edge) return { run, edge };
    }
    return null;
  };

  /**
   * The clip edge under a point in a track row (S-286): on the desktop, a
   * clip's start or end in the row's LOWER half (the fade handles keep the
   * top corners); on the phone, the selected clip's grips, 44 px wide.
   */
  const clipEdgeAt = (trackId: TrackId, x: number, yInRow: number, rowHeight: number): ClipEdgeHit | null => {
    if (!can('trim') || tool !== 'select') return null;
    if (props.touchLayout) {
      if (!gripClip || gripClip.trackId !== trackId) return null;
      const a = barBeats(model, gripClip.fromBar);
      const b = barBeats(model, gripClip.toBar);
      if (!a || !b) return null;
      const toStart = Math.abs(x - beatToX(a.startBeat, pxPerBeat));
      const toEnd = Math.abs(x - beatToX(b.endBeat, pxPerBeat));
      if (Math.min(toStart, toEnd) > GRIP_PX / 2) return null;
      return toStart <= toEnd ? { edge: 'start', bar: gripClip.fromBar, beat: a.startBeat } : { edge: 'end', bar: gripClip.toBar, beat: b.endBeat };
    }
    if (yInRow <= rowHeight * 0.5) return null;
    return clipEdgeNear(model, trackId, x, pxPerBeat, HANDLE_PX);
  };
  /** A press on a clip edge starts its drag; false when the point isn't on one. */
  const startClipEdgeDrag = (trackId: TrackId, hit: ClipEdgeHit, clientX: number): boolean => {
    // The clip's beat at the edge (S-373: an edge can sit on any beat line).
    const cell = beatAtLine(model, hit.beat, hit.edge);
    const limits = clipEdgeLimits(doc, catalog, trackId, cell?.bar ?? hit.bar, hit.edge, cell?.beat);
    if (!limits) return false;
    const lines = clipEdgeLines(model, limits);
    if (!lines) return false;
    rootRef.current?.focus({ preventScroll: true });
    startDrag({ kind: 'clip-edge', trackId, edge: hit.edge, limits, line: lines.at, to: limits.beats?.at ?? null, x: clientX, moved: false });
    return true;
  };
  /** Alt+⇧+← / → (the start) · Alt+← / → (the end): move the selected clip's edge one bar (S-286). */
  const nudgeClipEdge = (edge: 'start' | 'end', bars: number): void => {
    if (!region || !can('trim')) return;
    if (region.spans.length !== 1) {
      notify(['Select one clip to move its edges']);
      return;
    }
    const span = region.spans[0];
    // A bar the edit keeps: the end side for the start edge, and back.
    const bar = edge === 'start' ? span.toBar : span.fromBar;
    const limits = clipEdgeLimits(doc, catalog, span.trackId, bar, edge);
    if (!limits) return;
    const edit = clipEdgeOps(doc, catalog, { trackId: span.trackId, bar, edge, toBar: limits.at + bars });
    if (runEdit(edit) && edit.span) selectRegion({ spans: [edit.span] });
  };

  const onLanesPointerDown = (event: ReactPointerEvent): void => {
    if (isTouch(event)) {
      onLanesTouchDown(event);
      return;
    }
    onLanesMousePointerDown(event);
  };
  const onLanesMousePointerDown = (event: ReactPointerEvent): void => {
    if (event.button !== 0) return;
    const point = contentPoint(event.clientX, event.clientY);
    const row = rowAt(layout, point.y);
    if (!row) return;
    if (row.kind === 'group' || row.kind === 'summary') return;
    // A plain double press on a run (Select tool) opens its wave edit view — drags preventDefault the
    // pointer, so no dblclick event comes. Modified clicks (Cmd/Shift/Alt) stay selection gestures.
    const last = lastPressRef.current;
    const plain = tool === 'select' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
    lastPressRef.current = plain ? { t: event.timeStamp, x: event.clientX, y: event.clientY } : null;
    if (plain && last && event.timeStamp - last.t < 400 && Math.hypot(event.clientX - last.x, event.clientY - last.y) < 5 && (can('fade') || can('gain'))) {
      const beat = xToBeat(point.x, pxPerBeat);
      const run = (model.runs.get(row.track.id) ?? []).find((r) => beat >= r.startBeat && beat < r.endBeat);
      if (run) {
        event.preventDefault();
        lastPressRef.current = null;
        openWaveEdit(run);
        return;
      }
    }
    // A clip's edge (S-286): drag it to extend or trim the clip.
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      const edge = clipEdgeAt(row.track.id, point.x, point.y - row.top, row.height);
      if (edge && startClipEdgeDrag(row.track.id, edge, event.clientX)) {
        event.preventDefault();
        return;
      }
    }
    const hit = locateBeat(model, xToBeat(point.x, pxPerBeat), { clamp: false });
    if (!hit) return;
    const inst = model.instances[hit.instanceIndex];
    // A placed treatment (drawn in the lower half of the row): select it, or drag it along its lane.
    const placed = point.y - row.top >= row.height * 0.45 ? treatmentAt(model, row.track.id, xToBeat(point.x, pxPerBeat)) : null;
    if (placed) {
      event.preventDefault();
      rootRef.current?.focus({ preventScroll: true });
      startDrag({ kind: 'treatment', item: placed, x: event.clientX, y: event.clientY, moved: false, to: null });
      return;
    }
    if (selectedTreatment) setSelectedTreatment(null);
    if (can('fade')) {
      const handle = fadeHandleAt(row.track.id, point.x, point.y - row.top, row.height);
      if (handle) {
        event.preventDefault();
        startDrag({ kind: 'fade', run: handle.run, edge: handle.edge, x: event.clientX, beats: handle.edge === 'in' ? handle.run.fadeInBeats : handle.run.fadeOutBeats, moved: false, free: false });
        return;
      }
    }
    const pressed = xToBeat(point.x, pxPerBeat);
    const beatHit = beatAt(model, pressed);
    const at: ArrangerCaret = { trackId: row.track.id, bar: inst.startBar + hit.bar - 1, ...(beatHit && beatHit.bar === inst.startBar + hit.bar - 1 ? { beat: beatHit.beat } : {}) };
    const cmd = event.metaKey || event.ctrlKey;
    event.preventDefault();
    rootRef.current?.focus({ preventScroll: true });
    if (tool === 'draw' || (cmd && can('paint'))) {
      // Draw: the brush paints the opposite of the bar pressed; a click (no drag)
      // toggles the whole instance (Draw) or the run's place in the selection (Cmd in Select).
      if (!can('paint') || inst.missing) return;
      const on = instanceBars(model, row.track, hit.instanceIndex)[hit.bar - 1];
      const cell = { instanceIndex: hit.instanceIndex, bar: hit.bar };
      startDrag({
        kind: 'paint',
        trackId: row.track.id,
        from: cell,
        to: cell,
        value: !on,
        x: event.clientX,
        y: event.clientY,
        moved: false,
        ...(tool === 'draw' ? {} : { toggleOnClick: at }),
      });
      return;
    }
    // Select: a click picks the run (or sets the caret), a drag draws a marquee.
    startDrag({ kind: 'marquee', anchor: at, to: at, at0: pressed, at1: pressed, x: event.clientX, y: event.clientY, moved: false, shift: event.shiftKey, additive: cmd });
  };

  /** A press on the strip's empty space: a marquee over sections. */
  const onStripPointerDown = (event: ReactPointerEvent): void => {
    if (event.button !== 0 || event.target !== event.currentTarget) return;
    if (isTouch(event)) {
      beginTouch(event, 'strip'); // one finger on empty space scrolls
      return;
    }
    const beat = xToBeat(contentPoint(event.clientX, event.clientY).x, pxPerBeat);
    rootRef.current?.focus({ preventScroll: true });
    startDrag({ kind: 'section-marquee', beat0: beat, beat1: beat, x: event.clientX, moved: false });
  };

  // --- clipboard (S-096): ⌘C / ⌘X / ⌘V / ⌥⌘V / ⌘D / Delete, for regions or sections ---
  const runEdit = (edit: { ops: Op[]; notes: string[]; label: string }): boolean => {
    if (edit.ops.length === 0) {
      notify(edit.notes.length > 0 ? edit.notes : ['Nothing to change']);
      return false;
    }
    emit(edit.ops, edit.label);
    notify(edit.notes.filter((n) => !edit.label.includes(n)));
    return true;
  };
  /** Where a paste lands on the timeline (S-373: a bar and a beat): the caret, else the selection's start, else the playhead (its beat line). */
  const pasteAt = (): BarBeat | null => {
    if (caret) return { bar: caret.bar, beat: caret.beat ?? 1 };
    if (region) {
      const starts = region.spans.map((sp) => spanBeats(model, sp)?.[0]).filter((x): x is number => x !== undefined);
      const line = starts.length > 0 ? beatAtLine(model, Math.min(...starts), 'start') : null;
      return line ?? { bar: Math.min(...region.spans.map((sp) => sp.fromBar)), beat: 1 };
    }
    const beat = props.playheadStore?.get() ?? propBeat;
    if (beat == null) return null;
    return beatAtLine(model, snapToGrid(model, beat, pxPerBeat, stickyPx()), 'start');
  };
  /** The section index a paste lands before: after the selection, else after the caret's instance, else the playhead's boundary, else the end. */
  const pasteIndex = (): number => {
    const selected = selection.map((id) => model.byId.get(id)?.index ?? -1).filter((i) => i >= 0);
    if (selected.length > 0) return Math.max(...selected) + 1;
    if (caret) {
      const inst = model.instances.find((x) => caret.bar >= x.startBar && caret.bar < x.startBar + x.lengthBars);
      if (inst) return inst.index + 1;
    }
    const beat = props.playheadStore?.get() ?? propBeat;
    return beat != null ? insertionIndexAt(model, beat) : model.instances.length;
  };
  const copySelection = (): boolean => {
    if (region) {
      const clip = copyRegion(doc, catalog, region);
      if (clip) setClipboardLatest(clip);
      return !!clip;
    }
    if (selection.length > 0) {
      const clip = copySections(doc, catalog, selection);
      if (clip) setClipboardLatest(clip);
      return !!clip;
    }
    return false;
  };
  const deleteSelection = (verb = 'Delete'): void => {
    if (region && can('paint')) {
      const edit = deleteRegionOps(doc, catalog, region, { treatments: can('treatments') });
      runEdit({ ...edit, label: edit.label.replace(/^Delete/, verb) });
      return;
    }
    if (selection.length > 0 && can('delete')) {
      emit(deleteInstancesOps(doc, selection), `${verb} ${plural(selection.length, model.byId.get(selection[0])?.label ?? 'instance')}`);
      setSelection([]);
    }
  };
  const paste = (linked: boolean): void => {
    if (!clipboard) return;
    if (clipboard.kind === 'region') {
      if (!can('paint')) return;
      const at = pasteAt();
      if (at === null) {
        notify([`${props.touchLayout ? 'Tap' : 'Click'} a bar to paste at`]);
        return;
      }
      const edit = pasteRegionOps(doc, catalog, clipboard, at.bar, { newId: () => ids.treatment(), treatments: can('treatments'), atBeat: at.beat });
      if (runEdit(edit)) selectRegion(edit.selection);
      return;
    }
    if (!can(linked ? 'link' : 'copy')) return;
    const edit = pasteSectionOps(doc, clipboard, pasteIndex(), { linked }, ids);
    if (runEdit(edit)) setSelection(edit.instanceIds);
  };
  /**
   * ⌘E (S-117): split at the caret; with a selection, at the playhead where it
   * runs through a selected span, else at the selection's edges (DAW-style
   * "split at selection").
   */
  const splitHere = (): void => {
    // S-373: points are beats — the caret's, the playhead's beat line, a selection's edges.
    const points: Array<{ trackId: TrackId; bar: number; beat?: number }> = [];
    if (caret) points.push({ trackId: caret.trackId, bar: caret.bar, ...(caret.beat && caret.beat > 1 ? { beat: caret.beat } : {}) });
    else if (region) {
      const beat = props.playheadStore?.get() ?? props.playheadBeat ?? null;
      const line = beat != null ? snapToGrid(model, beat, pxPerBeat, stickyPx()) : null;
      const point = (trackId: TrackId, at: number): void => {
        const pos = beatAtLine(model, at, 'start');
        if (pos) points.push({ trackId, bar: pos.bar, ...(pos.beat > 1 ? { beat: pos.beat } : {}) });
      };
      for (const sp of region.spans) {
        const span = spanBeats(model, sp);
        if (!span) continue;
        if (line !== null && line > span[0] + 1e-9 && line < span[1] - 1e-9) point(sp.trackId, line);
        else {
          point(sp.trackId, span[0]);
          point(sp.trackId, span[1]);
        }
      }
    }
    if (points.length === 0) {
      notify([`Select a clip or ${props.touchLayout ? 'tap' : 'click'} a bar to split at`]);
      return;
    }
    runEdit(splitOps(doc, catalog, points));
  };
  const duplicate = (): void => {
    if (region && can('paint')) {
      const clip = copyRegion(doc, catalog, region);
      if (!clip) return;
      // Right after the copy: the beat line where the selection ends (S-373: a selection can end inside a bar).
      const ends = region.spans.map((sp) => spanBeats(model, sp)?.[1]).filter((x): x is number => x !== undefined);
      const after =
        clip.v === 1
          ? { bar: Math.min(...region.spans.map((sp) => sp.fromBar)) + clip.lengthBars, beat: 1 }
          : ends.length > 0 && Math.max(...ends) < model.totalBeats - 1e-9
            ? beatAtLine(model, Math.max(...ends), 'start')
            : null;
      if (!after) {
        notify(['clipped at the end of the arrangement']);
        return;
      }
      const edit = pasteRegionOps(doc, catalog, clip, after.bar, { newId: () => ids.treatment(), treatments: can('treatments'), atBeat: after.beat });
      if (runEdit({ ...edit, label: edit.label.replace(/^Paste/, 'Duplicate') })) selectRegion(edit.selection);
      return;
    }
    if (selection.length > 0 && can('copy')) {
      const created: InstanceId[] = [];
      const recording = { ...ids, instance: () => { const id = ids.instance(); created.push(id); return id; } };
      const at = Math.max(...selection.map((id) => model.byId.get(id)?.index ?? -1)) + 1;
      emit(duplicateInstancesOps(doc, selection, at, { linked: false }, recording), `Duplicate ${plural(selection.length, model.byId.get(selection[0])?.label ?? 'instance')}`);
      setSelection(created);
    }
  };

  const onLanesPointerMoveHover = (event: ReactPointerEvent): void => {
    const tooltip = tooltipRef.current;
    if (!tooltip) return;
    if (dragRef.current?.kind === 'fade') return; // the drag keeps its readout
    if (dragRef.current || event.pointerType === 'touch') {
      tooltip.style.display = 'none';
      return;
    }
    const point = contentPoint(event.clientX, event.clientY);
    const row = rowAt(layout, point.y);
    const beat = xToBeat(point.x, pxPerBeat);
    let text: string | null = null;
    const overHandle = row?.kind === 'track' && can('fade') ? fadeHandleAt(row.track.id, point.x, point.y - row.top, row.height) : null;
    const overEdge = row?.kind === 'track' && !overHandle ? clipEdgeAt(row.track.id, point.x, point.y - row.top, row.height) : null;
    const lanes = viewportRef.current;
    if (lanes) lanes.style.cursor = overHandle ? 'ew-resize' : overEdge ? 'col-resize' : tool === 'draw' ? 'crosshair' : 'default';
    if (overHandle) {
      const current = overHandle.edge === 'in' ? overHandle.run.fadeInBeats : overHandle.run.fadeOutBeats;
      showReadout(fadeReadout(model, overHandle.run, overHandle.edge, current), point);
      return;
    }
    if (overEdge && row?.kind === 'track') {
      showReadout(`${row.track.name}: drag to extend or trim the clip's ${overEdge.edge}`, point);
      return;
    }
    if (row?.kind === 'track') {
      const jump = model.phaseJumps.find(
        (j) => j.trackId === row.track.id && Math.abs(beatToX(j.beat, pxPerBeat) - point.x) <= 5
      );
      const run = (model.runs.get(row.track.id) ?? []).find((r) => beat >= r.startBeat && beat < r.endBeat);
      const placed = point.y - row.top >= row.height * 0.45 ? treatmentAt(model, row.track.id, beat) : null;
      if (placed) text = `${placed.spec.label} · bar ${placed.treatment.bar}${can('treatments') ? ' — drag to move' : ''}`;
      else if (jump) text = 'phase jump: the loop picks up at another point here';
      else if (run?.guest) text = `from ${model.sceneById.get(row.track.homeSceneId)?.name ?? row.track.homeSceneId}`;
    }
    if (!text) {
      tooltip.style.display = 'none';
      return;
    }
    tooltip.textContent = text;
    tooltip.style.display = 'block';
    tooltip.style.transform = `translate(${point.x + 10}px, ${point.y + 12}px)`;
  };

  /**
   * Right-click a lane: on a run (or inside the selected region) the run menu
   * — fades on the runs' edges, and the lane's settings; on an empty cell,
   * the lane's settings as before.
   */
  const onLanesContextMenu = (event: React.MouseEvent, byKey = false): void => {
    if (fromFinger(event)) {
      event.preventDefault();
      return;
    }
    if (!can('gain') && !can('fade')) return;
    const point = contentPoint(event.clientX, event.clientY);
    const row = rowAt(layout, point.y);
    const hit = locateBeat(model, xToBeat(point.x, pxPerBeat), { clamp: false });
    if (row?.kind !== 'track' || !hit) return;
    event.preventDefault();
    const inst = model.instances[hit.instanceIndex];
    const trackId = row.track.id;
    const bar = inst.startBar + hit.bar - 1;
    const beat = xToBeat(point.x, pxPerBeat);
    setInstanceMenu(null);
    let target = region;
    if (!region?.spans.some((sp) => sp.trackId === trackId && bar >= sp.fromBar && bar <= sp.toBar)) {
      const onRun = (model.runs.get(trackId) ?? []).some((r) => beat >= r.startBeat && beat < r.endBeat);
      const span = onRun ? clipRegion(doc, catalog, trackId, bar) : null;
      target = span ? { spans: [span] } : null;
      if (span) selectRegion(target);
    }
    const runs = target ? runsInRegion(target) : [];
    if (runs.length === 0) {
      setInspector({ instanceId: inst.id, trackId });
      return;
    }
    setInspector(null);
    const rect = rootRef.current?.getBoundingClientRect();
    const clicked = (model.runs.get(trackId) ?? []).find((r) => beat >= r.startBeat && beat < r.endBeat);
    setRunMenu({ runs, clicked, bar, target, instanceId: inst.id, trackId, x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0), byKey });
  };

  /** Double-click a lane RUN: the wave edit view for it (the section header's double-click stays "edit scene"). */
  const onLanesDoubleClick = (event: React.MouseEvent): void => {
    if ((!can('fade') && !can('gain')) || tool !== 'select' || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const point = contentPoint(event.clientX, event.clientY);
    const row = rowAt(layout, point.y);
    if (row?.kind !== 'track') return;
    const beat = xToBeat(point.x, pxPerBeat);
    const run = (model.runs.get(row.track.id) ?? []).find((r) => beat >= r.startBeat && beat < r.endBeat);
    if (!run) return;
    event.preventDefault();
    openWaveEdit(run);
  };
  const openWaveEdit = (run: LaneRun): void => {
    setInspector(null);
    setWaveEdit({ instanceId: model.instances[run.instanceIndex].id, trackId: run.trackId, startBeat: run.startBeat });
  };

  /** The model runs a region selection touches. */
  const runsInRegion = (sel: RegionSelection): LaneRun[] => {
    const out: LaneRun[] = [];
    for (const span of sel.spans) {
      const a = barBeats(model, span.fromBar);
      const b = barBeats(model, span.toBar);
      if (!a || !b) continue;
      for (const run of model.runs.get(span.trackId) ?? []) {
        if (run.endBeat > a.startBeat && run.startBeat < b.endBeat && !out.includes(run)) out.push(run);
      }
    }
    return out;
  };

  /** The fade presets (a submenu): 1 beat … 4 bars, or a custom length in beats. */
  const fadePresets = (apply: (amount: FadeAmount) => void): MenuEntry[] => [
    { label: '1 beat', run: () => apply({ beats: 1 }) },
    { label: '2 beats', run: () => apply({ beats: 2 }) },
    { label: '1 bar', run: () => apply({ bars: 1 }) },
    { label: '2 bars', run: () => apply({ bars: 2 }) },
    { label: '4 bars', run: () => apply({ bars: 4 }) },
    { label: 'Custom…', custom: { unit: 'beats', apply: (beats) => apply({ beats }) } },
  ];

  // React's own wheel handlers cannot keep a browser from zooming the whole page as well.
  useEffect(() => {
    const root = rootRef.current;
    const keep = (event: WheelEvent): void => {
      if (event.ctrlKey || event.metaKey) event.preventDefault();
    };
    root?.addEventListener('wheel', keep, { passive: false });
    return () => root?.removeEventListener('wheel', keep);
  }, []);

  const onLanesWheel = (event: ReactWheelEvent): void => {
    if (event.ctrlKey || event.metaKey) {
      // Zoom around the pointer.
      const rect = viewportRef.current?.getBoundingClientRect();
      const offset = event.clientX - (rect?.left ?? 0);
      const beat = xToBeat(offset + scrollRef.current.left, pxPerBeat);
      zoomAnchorRef.current = { beat, offset };
      setZoom(pxPerBeat * wheelZoom(event));
      return;
    }
    if (event.altKey && can('gain')) {
      // Alt + wheel: the gain of the clip under the pointer (S-381), 0.5 dB a notch.
      const point = contentPoint(event.clientX, event.clientY);
      const row = rowAt(layout, point.y);
      const beat = xToBeat(point.x, pxPerBeat);
      if (row?.kind !== 'track') return;
      const clip = (model.clips.get(row.track.id) ?? []).find((r) => beat >= r.startBeat && beat < r.endBeat);
      const at = clip ? clipAt(model, clip) : null;
      if (!clip || !at) return;
      const next = Math.round(Math.max(-24, Math.min(24, clip.gainDb + (event.deltaY < 0 ? 0.5 : -0.5))) * 10) / 10;
      emit(clipEditOps(doc, catalog, [{ ...at, gainDb: next }]).ops, `Gain ${row.track.name ?? row.track.id}: ${next > 0 ? '+' : ''}${next} dB`);
    }
  };

  /** The time under the pointer on the ruler (S-169): bar.beat · m:ss.s. */
  const onRulerPointerMove = (event: ReactPointerEvent): void => {
    const el = rulerReadoutRef.current;
    const bpm = props.tempo?.bpm;
    if (!el || !bpm || dragRef.current?.kind === 'loop-edge' || dragRef.current?.kind === 'loop-range') return;
    const point = contentPoint(event.clientX, event.clientY);
    const beat = xToBeat(point.x, pxPerBeat);
    if (beat < 0 || beat > model.totalBeats) {
      el.style.display = 'none';
      return;
    }
    el.textContent = timeReadout(model, beat, bpm);
    el.style.display = 'block';
    el.style.transform = `translateX(${point.x - scrollRef.current.left + 6}px)`;
  };
  const hideRulerReadout = (): void => {
    if (rulerReadoutRef.current) rulerReadoutRef.current.style.display = 'none';
  };

  const onRulerClick = (event: React.MouseEvent): void => {
    if (suppressRulerClickRef.current) {
      suppressRulerClickRef.current = false;
      return;
    }
    if (!props.onSeek) return;
    const point = contentPoint(event.clientX, event.clientY);
    props.onSeek(Math.max(0, Math.min(model.totalBeats, xToBeat(point.x, pxPerBeat))));
  };

  /** A press on the ruler (S-177): a drag makes a new loop range; a click (no drag) seeks. */
  const onRulerPointerDown = (event: ReactPointerEvent): void => {
    suppressRulerClickRef.current = false;
    if (event.button !== 0 || !canLoop) return;
    rootRef.current?.focus({ preventScroll: true });
    const beat = xToBeat(contentPoint(event.clientX, event.clientY).x, pxPerBeat);
    startDrag({ kind: 'loop-range', beat0: beat, x: event.clientX, moved: false, range: null });
  };
  /** A double-click on the ruler: loop the section under it. */
  const onRulerDoubleClick = (event: React.MouseEvent): void => {
    if (!canLoop) return;
    const hit = locateBeat(model, xToBeat(contentPoint(event.clientX, event.clientY).x, pxPerBeat), { clamp: false });
    if (hit) commitLoop({ ...sectionLoop(model.instances[hit.instanceIndex]), enabled: true });
  };
  const onLoopMarkerPointerDown = (event: ReactPointerEvent, edge: 'start' | 'end'): void => {
    event.stopPropagation();
    if (event.button !== 0 || !canLoop || !props.loop) return;
    event.preventDefault();
    rootRef.current?.focus({ preventScroll: true });
    startDrag({ kind: 'loop-edge', edge, x: event.clientX, moved: false, range: { startBeat: props.loop.startBeat, endBeat: props.loop.endBeat } });
  };
  /** ⟲ on a section, or its menu (with `loop`): loop it — or, when it's the loop already, the whole arrangement. */
  const loopSection = (instanceId: InstanceId): void => {
    const inst = model.byId.get(instanceId);
    if (!inst || !canLoop) return;
    commitLoop(loopedId === instanceId ? { startBeat: 0, endBeat: model.totalBeats, enabled: true } : { ...sectionLoop(inst), enabled: true });
  };
  const toggleLoop = (): void => {
    if (canLoop && props.loop) commitLoop({ ...props.loop, enabled: !props.loop.enabled });
  };

  // --- touch (S-197, D-084..D-087): TOUCH pointers only — a mouse never comes here ---------
  const touchRef = useRef<TouchSession | null>(null);
  const lastTouchAtRef = useRef(0);
  const lastTapRef = useRef<{ t: number; x: number; y: number } | null>(null);
  const momentumRef = useRef<number | null>(null);
  const chipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Menus a finger opened are placed and sized for a thumb. */
  const [menuThumb, setMenuThumb] = useState(false);

  /** A real contextmenu event a finger made (Android's echo of a long-press): ignore it. A mouse's right-click opens as before. */
  const fromFinger = (event: React.MouseEvent | ReturnType<typeof pointAsMouseEvent>): boolean => {
    if (!('nativeEvent' in event)) return false; // our own long-press, already decided
    if (isTouchContextMenu(event, lastTouchAtRef.current, Date.now())) return true;
    if (menuThumb) setMenuThumb(false);
    return false;
  };
  const stopMomentum = (): void => {
    if (momentumRef.current !== null && typeof window !== 'undefined') window.cancelAnimationFrame(momentumRef.current);
    momentumRef.current = null;
  };
  /** Scroll the lanes by a finger's movement (content follows the finger). */
  const panBy = (dx: number, dy: number): void => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (dx) viewport.scrollLeft = Math.max(0, viewport.scrollLeft - dx);
    if (dy) viewport.scrollTop = Math.max(0, viewport.scrollTop - dy);
    onScroll();
  };
  const fling = (v: { vx: number; vy: number }): void => {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return;
    let vel = { vx: Math.max(-4, Math.min(4, v.vx)), vy: Math.max(-4, Math.min(4, v.vy)) };
    let last = performance.now();
    const step = (now: number): void => {
      const s = momentumStep(vel, Math.min(48, now - last));
      last = now;
      vel = s;
      panBy(s.dx, s.dy);
      momentumRef.current = s.done ? null : window.requestAnimationFrame(step);
    };
    momentumRef.current = window.requestAnimationFrame(step);
  };
  /** The tapped lane's hover text (a treatment, a guest's home, a phase jump), shown briefly. */
  const showInfoChip = (point: { x: number; y: number }): void => {
    const tooltip = tooltipRef.current;
    const row = rowAt(layout, point.y);
    if (!tooltip || row?.kind !== 'track') return;
    const beat = xToBeat(point.x, pxPerBeat);
    const jump = model.phaseJumps.find((j) => j.trackId === row.track.id && Math.abs(beatToX(j.beat, pxPerBeat) - point.x) <= 12);
    const run = (model.runs.get(row.track.id) ?? []).find((r) => beat >= r.startBeat && beat < r.endBeat);
    const placed = treatmentAt(model, row.track.id, beat);
    const text = placed
      ? `${placed.spec.label} · bar ${placed.treatment.bar}`
      : jump
        ? 'phase jump: the loop picks up at another point here'
        : run?.guest
          ? `from ${model.sceneById.get(row.track.homeSceneId)?.name ?? row.track.homeSceneId}`
          : null;
    if (!text) return;
    showReadout(text, point);
    if (chipTimerRef.current) clearTimeout(chipTimerRef.current);
    chipTimerRef.current = setTimeout(() => {
      if (tooltipRef.current) tooltipRef.current.style.display = 'none';
    }, INFO_CHIP_MS);
  };
  const endTouch = (): void => {
    const session = touchRef.current;
    if (session?.timer) clearTimeout(session.timer);
    touchRef.current = null;
    window.removeEventListener('pointermove', onTouchWindowMove);
    window.removeEventListener('pointerup', onTouchWindowUp);
    window.removeEventListener('pointercancel', onTouchWindowUp);
  };
  /** A finger goes down on `target`. Returns false when the press isn't the touch layer's (another finger's mouse-path drag). */
  const beginTouch = (event: ReactPointerEvent, target: TouchSession['target'], extra: Partial<TouchSession> = {}): void => {
    lastTouchAtRef.current = Date.now();
    stopMomentum();
    const finger = { id: event.pointerId, x: event.clientX, y: event.clientY };
    const session = touchRef.current;
    if (session && session.pointers.size === 1 && !session.pointers.has(finger.id)) {
      // A second finger: pinch (and two-finger pan), whatever the first one was doing.
      session.pointers.set(finger.id, finger);
      if (session.timer) clearTimeout(session.timer);
      session.timer = null;
      if (dragRef.current) endDrag();
      const [a, b] = [...session.pointers.values()];
      const start = pinchOf(a, b);
      const rect = viewportRef.current?.getBoundingClientRect();
      const left = rect?.left ?? 0;
      session.pinch = { start, zoom: latest.current.pxPerBeat, beat: xToBeat(start.midX - left + scrollRef.current.left, latest.current.pxPerBeat), scrollTop: scrollRef.current.top, left };
      session.mode = 'pinch';
      return;
    }
    if (session) endTouch();
    const next: TouchSession = {
      target,
      pointers: new Map([[finger.id, { ...finger }]]),
      start: finger,
      mode: 'pending',
      timer: null,
      last: { x: finger.x, y: finger.y },
      samples: [{ x: finger.x, y: finger.y, t: event.timeStamp }],
      axes: { x: target !== 'gutter', y: target !== 'strip' },
      ...extra,
    };
    touchRef.current = next;
    next.timer = setTimeout(() => touchHandlers.current.hold(), LONG_PRESS_MS);
    window.addEventListener('pointermove', onTouchWindowMove);
    window.addEventListener('pointerup', onTouchWindowUp);
    window.addEventListener('pointercancel', onTouchWindowUp);
  };
  const touchHandlers = useRef({ hold: () => undefined as void, move: (_e: PointerEvent) => undefined as void, up: (_e: PointerEvent) => undefined as void });
  touchHandlers.current = {
    // Held still for LONG_PRESS_MS: the same menu a right-click opens, placed for a thumb.
    hold: () => {
      const session = touchRef.current;
      if (!session || session.mode === 'pan' || session.mode === 'pinch') return;
      session.timer = null;
      const { x, y } = session.start;
      const at = pointAsMouseEvent(x, y) as unknown as React.MouseEvent;
      if (session.target === 'instance') {
        const drag = dragRef.current;
        if (drag && (drag.kind !== 'instance' || drag.moved)) return; // it's being moved
        if (drag) endDrag();
        setMenuThumb(true);
        if (session.instanceId) onInstanceContextMenu(at, session.instanceId);
      } else if (session.target === 'gutter') {
        if (session.mode !== 'pending') return;
        setMenuThumb(true);
        if (session.trackId) onTrackContextMenu(at, session.trackId);
      } else if (session.target === 'lanes') {
        if (session.mode !== 'pending') return;
        const point = contentPoint(x, y);
        const row = rowAt(layout, point.y);
        const bar = absoluteBarAt(model, xToBeat(point.x, pxPerBeat));
        if (row?.kind === 'track' && bar > 0) {
          session.heldAt = { trackId: row.track.id, bar };
          session.heldBeat = xToBeat(point.x, pxPerBeat);
        }
        setMenuThumb(true);
        onLanesContextMenu(at);
      } else return;
      session.mode = 'held';
      hapticTick();
    },
    move: (event: PointerEvent) => {
      const session = touchRef.current;
      const finger = session?.pointers.get(event.pointerId);
      if (!session || !finger) return;
      finger.x = event.clientX;
      finger.y = event.clientY;
      const far = Math.hypot(event.clientX - session.start.x, event.clientY - session.start.y) > TOUCH_SLOP_PX;
      switch (session.mode) {
        case 'pending':
          if (!far) return;
          if (session.timer) clearTimeout(session.timer);
          session.timer = null;
          session.mode = 'pan';
        // falls through: the first move past the slop already scrolls
        case 'pan': {
          panBy(session.axes.x ? event.clientX - session.last.x : 0, session.axes.y ? event.clientY - session.last.y : 0);
          session.last = { x: event.clientX, y: event.clientY };
          session.samples.push({ x: event.clientX, y: event.clientY, t: event.timeStamp });
          if (session.samples.length > 12) session.samples.shift();
          return;
        }
        case 'held': {
          // Long-press then drag: the menu gives way to a selection box from the pressed cell.
          if (!far || session.target !== 'lanes' || !session.heldAt) return;
          setRunMenu(null);
          setInspector(null);
          session.mode = 'handoff';
          startDrag({
            kind: 'marquee',
            anchor: session.heldAt,
            to: session.heldAt,
            ...(session.heldBeat !== undefined ? { at0: session.heldBeat, at1: session.heldBeat } : {}),
            finger: true,
            x: session.start.x,
            y: session.start.y,
            moved: false,
            shift: false,
            additive: false,
          });
          onWindowMove(event);
          return;
        }
        case 'pinch': {
          const pinch = session.pinch;
          if (!pinch || session.pointers.size < 2) return;
          const [a, b] = [...session.pointers.values()];
          const now = pinchOf(a, b);
          zoomAnchorRef.current = { beat: pinch.beat, offset: now.midX - pinch.left };
          setZoom(pinchZoom(pinch.zoom, pinch.start, now));
          const viewport = viewportRef.current;
          if (viewport) {
            viewport.scrollTop = Math.max(0, pinch.scrollTop - (now.midY - pinch.start.midY));
            onScroll();
          }
          return;
        }
        case 'handoff':
          if (far && session.timer) {
            clearTimeout(session.timer); // a section header being moved: no menu
            session.timer = null;
          }
          return;
      }
    },
    up: (event: PointerEvent) => {
      const session = touchRef.current;
      if (!session || !session.pointers.has(event.pointerId)) return;
      session.pointers.delete(event.pointerId);
      if (session.mode === 'pinch') {
        const rest = [...session.pointers.values()][0];
        if (!rest) return endTouch();
        // One finger left: it pans from here.
        session.mode = 'pan';
        session.start = { ...rest };
        session.last = { x: rest.x, y: rest.y };
        session.samples = [];
        return;
      }
      if (session.pointers.size > 0) return;
      const mode = session.mode;
      const { x, y } = session.start;
      endTouch();
      if (event.type === 'pointercancel') return;
      if (mode === 'pan') {
        const v = releaseVelocity(session.samples, event.timeStamp);
        const span = session.samples.length > 1 ? session.samples[session.samples.length - 1].t - session.samples[0].t : 0;
        // The content carries on the way the finger moved it.
        if (span >= 8) fling({ vx: session.axes.x ? v.vx : 0, vy: session.axes.y ? v.vy : 0 });
        return;
      }
      if (mode !== 'pending') return;
      // A tap.
      if (session.target === 'gutter') {
        if (latest.current.props.touchLayout && session.trackId) {
          setMenuThumb(true);
          onTrackContextMenu(pointAsMouseEvent(x, y) as unknown as React.MouseEvent, session.trackId);
        }
        return;
      }
      if (session.target === 'strip') {
        setSelectionLatest([]);
        return;
      }
      if (session.target !== 'lanes') return;
      const point = contentPoint(x, y);
      const row = rowAt(layout, point.y);
      if (row?.kind !== 'track') return;
      const beat = xToBeat(point.x, pxPerBeat);
      const now = Date.now();
      const prev = lastTapRef.current;
      const run = (model.runs.get(row.track.id) ?? []).find((r) => beat >= r.startBeat && beat < r.endBeat);
      if (prev && now - prev.t < DOUBLE_TAP_MS && Math.hypot(x - prev.x, y - prev.y) < DOUBLE_TAP_PX && run && (can('fade') || can('gain'))) {
        lastTapRef.current = null;
        openWaveEdit(run);
        return;
      }
      lastTapRef.current = { t: now, x, y };
      showInfoChip(point);
      const bar = absoluteBarAt(model, beat);
      if (bar <= 0) return;
      const at: ArrangerCaret = { trackId: row.track.id, bar };
      regionAnchorRef.current = at;
      const clip = clipRegion(doc, catalog, at.trackId, at.bar);
      if (clip) selectRegion({ spans: [clip] });
      else {
        selectRegion(null);
        setSelectionLatest([]);
        setCaret(at);
      }
    },
  };
  const onTouchWindowMove = useCallback((event: PointerEvent): void => touchHandlers.current.move(event), []);
  const onTouchWindowUp = useCallback((event: PointerEvent): void => touchHandlers.current.up(event), []);
  useEffect(
    () => () => {
      const session = touchRef.current;
      if (session?.timer) clearTimeout(session.timer);
      if (chipTimerRef.current) clearTimeout(chipTimerRef.current);
      if (momentumRef.current !== null && typeof window !== 'undefined') window.cancelAnimationFrame(momentumRef.current);
      window.removeEventListener('pointermove', onTouchWindowMove);
      window.removeEventListener('pointerup', onTouchWindowUp);
      window.removeEventListener('pointercancel', onTouchWindowUp);
    },
    [onTouchWindowMove, onTouchWindowUp]
  );

  /** A finger on the lanes: Draw paints and a placed treatment (or a fade handle off-phone) moves as with a mouse; otherwise the touch layer decides. */
  const onLanesTouchDown = (event: ReactPointerEvent): void => {
    const session = touchRef.current;
    if (session && session.pointers.size === 1 && !session.pointers.has(event.pointerId)) {
      beginTouch(event, 'lanes'); // the second finger: pinch
      return;
    }
    const point = contentPoint(event.clientX, event.clientY);
    const row = rowAt(layout, point.y);
    const beat = xToBeat(point.x, pxPerBeat);
    const onTreatment = row?.kind === 'track' && point.y - row.top >= row.height * 0.45 && !!treatmentAt(model, row.track.id, beat);
    const onHandle = row?.kind === 'track' && can('fade') && !!fadeHandleAt(row.track.id, point.x, point.y - row.top, row.height);
    const onGrip = row?.kind === 'track' && !!clipEdgeAt(row.track.id, point.x, point.y - row.top, row.height);
    beginTouch(event, 'lanes');
    if (tool === 'draw' || onTreatment || onHandle || onGrip) {
      const mine = touchRef.current;
      if (mine) {
        if (mine.timer) clearTimeout(mine.timer);
        mine.timer = null;
        mine.mode = 'handoff';
      }
      onLanesMousePointerDown(event);
    }
  };

  // --- the host's rail (S-197): what the selection allows, and the actions behind the shortcuts ---
  const regionJoinable = !!region && region.spans.some((sp) => [...splitBoundaries(doc, catalog, sp.trackId)].some((b) => b > sp.fromBar && b <= sp.toBar));
  const hasSections = selection.length > 0;
  const editState: ArrangerEditState = {
    hasSelection: !!region || hasSections || !!selectedItem || !!caret,
    tool,
    split: can('paint') && (!!caret || !!region),
    join: can('paint') && regionJoinable,
    copy: !!region || hasSections,
    cut: region ? can('paint') : hasSections && can('delete'),
    paste: !!clipboard && (clipboard.kind === 'region' ? can('paint') : can('copy')),
    duplicate: region ? can('paint') : hasSections && can('copy'),
    delete: (!!region && can('paint')) || (hasSections && can('delete')) || (!!selectedItem && can('treatments')),
    loopSelection: canLoop && (!!region || hasSections),
  };
  const editKey = JSON.stringify(editState);
  useEffect(() => {
    props.onEditStateChange?.(editState);
  }, [editKey]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Loop what's selected: the sections' span, or the region's bars. */
  const loopSelection = (): void => {
    if (!canLoop) return;
    let range: LoopRange | null = null;
    if (region) {
      const a = barBeats(model, Math.min(...region.spans.map((sp) => sp.fromBar)));
      const b = barBeats(model, Math.max(...region.spans.map((sp) => sp.toBar)));
      if (a && b) range = { startBeat: a.startBeat, endBeat: b.endBeat };
    } else if (hasSections) {
      const picked = model.instances.filter((x) => selectionSet.has(x.id));
      if (picked.length > 0) range = { startBeat: Math.min(...picked.map((x) => x.startBeat)), endBeat: Math.max(...picked.map((x) => x.startBeat + x.lengthBeats)) };
    }
    if (range) commitLoop({ ...range, enabled: true });
  };
  actionsRef.current = {
    split: () => {
      if (can('paint')) splitHere();
    },
    join: () => {
      if (can('paint') && region) runEdit(joinOps(doc, catalog, region));
    },
    copy: () => void copySelection(),
    cut: () => {
      if (copySelection()) deleteSelection('Cut');
    },
    paste: () => paste(false),
    pasteLinked: () => paste(true),
    duplicate: () => duplicate(),
    delete: () => {
      if (selectedItem && can('treatments')) {
        emit(deleteTreatmentOps(doc, selectedTreatment!), `Delete ${selectedItem.spec.label}`);
        setSelectedTreatment(null);
        return;
      }
      deleteSelection();
      if (region) selectRegion(null);
    },
    loopSelection,
    selectAll: () => setSelection(model.instances.map((x) => x.id)),
    clearSelection: () => {
      setSelection([]);
      selectRegion(null);
      setCaret(null);
      setSelectedTreatment(null);
    },
    fit: () => {
      const width = viewportRef.current?.clientWidth ?? 0;
      if (model.totalBeats > 0) setZoom(width > 0 ? (width - 24) / model.totalBeats : MIN_ZOOM);
      const viewport = viewportRef.current;
      if (viewport) {
        viewport.scrollLeft = 0;
        onScroll();
      }
    },
    'tool:select': () => setTool('select'),
    'tool:draw': () => setTool('draw'),
  };

  const onKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (event.key === 'Escape') {
      setInstanceMenu(null);
      setRunMenu(null);
      setTrackMenu(null);
      setGroupMenu(null);
      setReordering(false);
      if (dragRef.current) endDrag();
      else if (selectedTreatment) setSelectedTreatment(null);
      else {
        setSelection([]);
        selectRegion(null);
        setCaret(null);
      }
      setInspector(null);
      return;
    }
    if (!mod && !event.altKey && key === 'b') {
      setTool(tool === 'draw' ? 'select' : 'draw');
      return;
    }
    if (mod && key === 'a') {
      event.preventDefault();
      setSelection(model.instances.map((x) => x.id));
      return;
    }
    if (mod && key === 'c') {
      if (copySelection()) event.preventDefault();
      return;
    }
    if (mod && key === 'x') {
      event.preventDefault();
      if (copySelection()) deleteSelection('Cut');
      return;
    }
    if (mod && key === 'v') {
      event.preventDefault();
      paste(event.altKey);
      return;
    }
    if (mod && key === 'd') {
      event.preventDefault();
      duplicate();
      return;
    }
    if (mod && key === 'e' && can('paint')) {
      event.preventDefault();
      splitHere();
      return;
    }
    if (mod && key === 'j' && can('paint')) {
      event.preventDefault();
      if (region) runEdit(joinOps(doc, catalog, region));
      return;
    }
    if (event.altKey && !mod && (event.key === 'ArrowUp' || event.key === 'ArrowDown') && can('reorder')) {
      // Alt+↑ / ↓: the selected row's track within its group; Alt+⇧+↑ / ↓: its scene group (S-284 / S-285).
      const trackId = region?.spans[0]?.trackId ?? caret?.trackId;
      const track = trackId ? model.trackById.get(trackId) : undefined;
      if (!track) return;
      event.preventDefault();
      const step = event.key === 'ArrowUp' ? -1 : 1;
      moveRow(event.shiftKey ? { what: 'group', sceneId: track.homeSceneId } : { what: 'track', sceneId: track.homeSceneId, trackId: track.id }, step);
      return;
    }
    if (event.altKey && !mod && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && region && can('trim')) {
      event.preventDefault();
      nudgeClipEdge(event.shiftKey ? 'start' : 'end', event.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && selectedItem && can('treatments')) {
      event.preventDefault();
      emit(deleteTreatmentOps(doc, selectedTreatment!), `Delete ${selectedItem.spec.label}`);
      setSelectedTreatment(null);
      return;
    }
    if (!mod && !event.altKey && key === 'l' && props.loop) {
      // L: the loop on / off; ⇧L: loop the selected sections' span (S-177).
      if (!canLoop) return;
      if (!event.shiftKey) toggleLoop();
      else {
        const picked = model.instances.filter((x) => selectionSet.has(x.id));
        if (picked.length > 0) {
          commitLoop({ startBeat: Math.min(...picked.map((x) => x.startBeat)), endBeat: Math.max(...picked.map((x) => x.startBeat + x.lengthBeats)), enabled: true });
        }
      }
      return;
    }
    if (!mod && event.key.toLowerCase() === 'l' && selection.length === 1 && props.onLoopInstance) {
      props.onLoopInstance(selection[0]);
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && (region || selection.length > 0)) {
      event.preventDefault();
      deleteSelection();
      if (region) selectRegion(null);
      return;
    }
    if (event.key === 'F2' && selection.length === 1 && can('label')) {
      setRenaming(selection[0]);
      return;
    }
    // Keys that a button, a menu or a slider inside the editor has for itself.
    if (mod || !(event.target instanceof Element) || event.target.closest('button, textarea, [role="menu"], [role="slider"]')) return;
    // The menu key (Windows, Linux) and Shift+F10: the menu of the chosen clip, or of the chosen section under its
    // header. A track row or a group header needs nothing here: the browser sends its button a contextmenu event.
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      const span = region?.spans[0];
      const row = span && layout.rows.find((r) => r.kind === 'track' && r.track.id === span.trackId);
      const beats = span && barBeats(model, span.fromBar);
      const view = viewportRef.current?.getBoundingClientRect();
      if (row && beats && view) {
        event.preventDefault();
        const x = Math.max(scrollRef.current.left, beatToX(beats.startBeat, pxPerBeat)) + 1;
        const at = pointAsMouseEvent(view.left + x - scrollRef.current.left, view.top + row.top + row.height / 2 - scrollRef.current.top);
        onLanesContextMenu(at as unknown as React.MouseEvent, true);
        return;
      }
      const id = sectionCursorRef.current && selectionSet.has(sectionCursorRef.current) ? sectionCursorRef.current : selection[0];
      const header = id && [...(rootRef.current?.querySelectorAll('[data-instance-id]') ?? [])].find((x) => x.getAttribute('data-instance-id') === id);
      if (!id || !header) return;
      event.preventDefault();
      const [box, own] = [header.getBoundingClientRect(), rootRef.current!.getBoundingClientRect()];
      setInspector(null);
      setInstanceMenu({ instanceId: id, x: Math.max(0, box.left - own.left), y: box.bottom - own.top, byKey: true });
      return;
    }
    if (event.key === 'Enter' && selection.length === 1 && props.onOpenInstance) {
      event.preventDefault();
      props.onOpenInstance(selection[0]);
      return;
    }
    if (!event.altKey && (event.key === 'Home' || event.key === 'End') && model.instances.length > 0) {
      event.preventDefault();
      stepSections(event.key === 'Home' ? -Infinity : Infinity, event.shiftKey ? 'extend' : 'select');
      return;
    }
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && model.instances.length > 0) {
      event.preventDefault();
      stepSections(event.key === 'ArrowLeft' ? -1 : 1, event.altKey ? 'move' : event.shiftKey ? 'extend' : 'select');
    }
  };

  /** ← / →: the section before or after, Home / End (±Infinity): the first or last; ⇧ takes them along; Alt moves the selected sections one place. */
  const stepSections = (step: number, how: 'select' | 'extend' | 'move'): void => {
    const all = model.instances;
    const picked = all.filter((x) => selectionSet.has(x.id));
    if (how === 'move') {
      if (picked.length === 0 || !can('move')) return;
      const beside = step < 0 ? picked[0].index - 1 : picked[picked.length - 1].index + 2;
      if (beside < 0 || beside > all.length) return;
      emit(moveInstancesOps(doc, picked.map((x) => x.id), beside), `Move ${picked.length === 1 ? picked[0].label : `${picked.length} instances`}`);
      return;
    }
    const last = sectionCursorRef.current ? model.byId.get(sectionCursorRef.current) : undefined;
    const from = last && selectionSet.has(last.id) ? last : step < 0 ? picked[0] : picked[picked.length - 1];
    const start = from?.index ?? (step === -1 ? all.length : -1);
    const to = all[Math.min(all.length - 1, Math.max(0, start + step))];
    const anchor = sectionAnchorRef.current ? model.byId.get(sectionAnchorRef.current) : undefined;
    if (how === 'extend' && anchor && picked.length > 0) {
      setSelection(all.slice(Math.min(anchor.index, to.index), Math.max(anchor.index, to.index) + 1).map((x) => x.id));
    } else {
      setSelection([to.id]);
      sectionAnchorRef.current = to.id;
    }
    sectionCursorRef.current = to.id;
    const viewport = viewportRef.current;
    if (!viewport) return;
    const left = beatToX(to.startBeat, pxPerBeat);
    const right = beatToX(to.startBeat + to.lengthBeats, pxPerBeat);
    if (left < viewport.scrollLeft || right - left > viewport.clientWidth) viewport.scrollLeft = left;
    else if (right > viewport.scrollLeft + viewport.clientWidth) viewport.scrollLeft = right - viewport.clientWidth;
    onScroll();
  };
  const spokenSelection = ((): string => {
    const picked = model.instances.filter((x) => selectionSet.has(x.id));
    if (picked.length === 0) return '';
    const bars = picked.reduce((sum, x) => sum + x.lengthBars, 0);
    const what = picked.length === 1 ? `${picked[0].label}, section ${picked[0].index + 1}` : `${picked.length} sections, up to ${picked[picked.length - 1].index + 1}`;
    return `${what} of ${model.instances.length}, ${bars} ${bars === 1 ? 'bar' : 'bars'}`;
  })();

  // --- render -----------------------------------------------------------------------------
  const contentWidth = Math.max(beatToX(model.totalBeats, pxPerBeat) + 240, 0);
  const headerHeight = theme.rulerHeight + theme.stripHeight;
  const newTracks = useMemo(() => new Set(props.newTrackIds ?? []), [props.newTrackIds]);

  const rootStyle: CSSProperties = {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    background: theme.background,
    color: theme.text,
    fontFamily: theme.fontFamily,
    fontSize: 12,
    minHeight: 0,
    outline: 'none',
    ...(props.touchLayout ? { WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' } : {}),
    ...props.style,
  };
  /** The palette's chips, at the top (desktop) or in the phone's side sheet (bigger, one per line). */
  const paletteItems = (sheet: boolean): JSX.Element => {
    const sheetChip: CSSProperties = sheet ? { display: 'flex', alignItems: 'center', gap: 6, width: '100%', minHeight: 44, margin: '0 0 6px', fontSize: 14, boxSizing: 'border-box', touchAction: 'pan-y' } : {};
    return (
      <>
          {catalog.scenes.map((scene) => (
            <button
              key={scene.id}
              type="button"
              className={classNames.paletteScene}
              data-sas-part="palette-scene"
              data-scene-id={scene.id}
              disabled={!can('insert')}
              aria-disabled={props.unavailable?.scenes?.[scene.id] ? true : undefined}
              title={
                props.unavailable?.scenes?.[scene.id]
                  ? `${letterOf(scene.id)} ${scene.name}: ${props.unavailable.scenes[scene.id]}`
                  : `Drag ${scene.name} onto the timeline (click to append)`
              }
              onPointerDown={(event) => {
                const reason = props.unavailable?.scenes?.[scene.id];
                if (reason) notify([`${scene.name}: ${reason}`]);
                else onPaletteScenePointerDown(event, scene.id);
              }}
              onKeyDown={(event) => {
                if ((event.key === 'Enter' || event.key === ' ') && can('insert') && !props.unavailable?.scenes?.[scene.id]) {
                  event.preventDefault();
                  emit(insertSceneOps(doc, catalog, scene.id, model.instances.length, ids), `Insert ${scene.name}`);
                }
              }}
              style={{ ...chip(theme.on), ...sheetChip, ...(props.unavailable?.scenes?.[scene.id] ? { opacity: 0.4 } : {}) }}
            >
              <strong>{letterOf(scene.id)}</strong> {scene.name}
              {sheet && props.unavailable?.scenes?.[scene.id] && <span style={{ marginLeft: 'auto', fontSize: 11, color: theme.stale }}>{props.unavailable.scenes[scene.id]}</span>}
            </button>
          ))}
          {model.library.map((variant) => (
            <button
              key={variant.id}
              type="button"
              className={classNames.paletteVariant}
              data-sas-part="palette-variant"
              data-variant-id={variant.id}
              disabled={!can('library')}
              aria-disabled={props.unavailable?.scenes?.[variant.sceneId] ? true : undefined}
              title={props.unavailable?.scenes?.[variant.sceneId] ? `${variant.name ?? variant.id}: ${props.unavailable.scenes[variant.sceneId]}` : 'Drag in as a copy (Alt: linked)'}
              onPointerDown={(event) => {
                const reason = props.unavailable?.scenes?.[variant.sceneId];
                if (reason) notify([`${variant.name ?? variant.id}: ${reason}`]);
                else onPaletteVariantPointerDown(event, variant.id);
              }}
              style={{ ...chip(theme.linkBadge), ...sheetChip, ...(props.unavailable?.scenes?.[variant.sceneId] ? { opacity: 0.4 } : {}) }}
            >
              ◆ {variant.name ?? variant.id}
            </button>
          ))}
          {props.showTreatmentPalette === true && can('treatments') && (
            <div data-sas-part="treatment-palette" role="group" aria-label="Treatments" style={{ marginTop: 4 }}>
              {TREATMENT_TYPES.filter((type) => TREATMENT_SPECS[type].source === 'layer').map((type) => (
                <button
                  key={type}
                  type="button"
                  className={classNames.paletteTreatment}
                  data-sas-part="palette-treatment"
                  data-treatment-type={type}
                  title={`Drag ${TREATMENT_SPECS[type].label} onto a layer's bar`}
                  onPointerDown={(event) => onPaletteTreatmentPointerDown(event, type)}
                  style={{ ...chip(TREATMENT_SPECS[type].mode === 'replace' ? theme.treatment : theme.treatmentAdd), ...sheetChip }}
                >
                  {TREATMENT_SPECS[type].label}
                </button>
              ))}
              {catalog.tracks
                .filter((t) => t.assetKind)
                .map((track) => (
                  <button
                    key={`asset:${track.id}`}
                    type="button"
                    className={classNames.paletteTreatment}
                    data-sas-part="palette-asset"
                    data-track-id={track.id}
                    aria-disabled={props.unavailable?.tracks?.[track.id] ? true : undefined}
                    title={
                      props.unavailable?.tracks?.[track.id]
                        ? `${track.name ?? track.id}: ${props.unavailable.tracks[track.id]}`
                        : `Drag ${track.name ?? track.id} onto a bar, or onto an instance (${track.assetKind === 'riser' ? 'a riser into its end' : 'a hit on its downbeat'})`
                    }
                    onPointerDown={(event) => {
                      const reason = props.unavailable?.tracks?.[track.id];
                      if (reason) notify([`${track.name ?? track.id}: ${reason}`]);
                      else onPaletteTreatmentPointerDown(event, assetTreatmentType(track.assetKind!), track.id);
                    }}
                    style={{ ...chip(theme.treatmentAdd), ...sheetChip, ...(props.unavailable?.tracks?.[track.id] ? { opacity: 0.4 } : {}) }}
                  >
                    {track.assetKind === 'riser' ? '↗' : '✦'} {track.name ?? track.id}
                  </button>
                ))}
            </div>
          )}
      </>
    );
  };
  const chip = (color: string): CSSProperties => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    padding: '2px 8px',
    marginRight: 6,
    borderRadius: 4,
    border: `1px solid ${color}`,
    background: theme.surfaceRaised,
    color: theme.textStrong,
    font: 'inherit',
    cursor: 'grab',
    userSelect: 'none',
    touchAction: 'none',
  });

  return (
    <div
      ref={rootRef}
      className={cx(classNames.root, props.className)}
      data-sas-part="arranger"
      data-sas-readonly={readOnly || !onOps ? '' : undefined}
      role="application"
      aria-label="Arrangement"
      aria-describedby={hintId}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={(event) => setKeyFocus(event.target === event.currentTarget && event.currentTarget.matches(':focus-visible'))}
      onBlur={() => setKeyFocus(false)}
      style={keyFocus ? { ...rootStyle, outline: `1px solid ${theme.accent}`, outlineOffset: -1 } : rootStyle}
    >
      <span id={hintId} style={SPOKEN_ONLY}>
        Left and right choose a section, with Shift more than one, with Alt they move it. Enter opens it, F2 renames it, Delete removes it.
      </span>
      <span aria-live="polite" data-sas-part="spoken-selection" style={SPOKEN_ONLY}>{spokenSelection}</span>
      {showPalette && !props.touchLayout && (
        <div className={classNames.palette} data-sas-part="palette" style={{ padding: '6px 8px', background: theme.surface, borderBottom: `1px solid ${theme.boundary}` }}>
          {paletteItems(false)}
        </div>
      )}
      {/* The phone's palette (S-197, D-087): a side sheet, so the timeline stays visible to drop onto; tap adds at the end. */}
      {showPalette && props.touchLayout && (props.paletteOpen || pulling) && (
        <div
          ref={paletteSheetRef}
          className={classNames.palette}
          data-sas-part="palette-sheet"
          role="dialog"
          aria-label="Add to the arrangement"
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, width: 'min(340px, 86%)', zIndex: 6, boxSizing: 'border-box', padding: '10px 14px', overflowY: 'auto', background: theme.surfaceRaised, borderLeft: `1px solid ${theme.boundary}`, boxShadow: '-12px 0 32px rgba(0,0,0,0.45)', ...(props.paletteOpen ? {} : { opacity: 0, pointerEvents: 'none' }) }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <strong style={{ color: theme.textStrong, fontSize: 15 }}>Add</strong>
            <span style={{ color: theme.textMuted, fontSize: 11 }}>tap to add at the end · drag onto the timeline to place</span>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              data-sas-part="palette-close"
              aria-label="Close"
              onClick={() => props.onPaletteOpenChange?.(false)}
              style={{ minWidth: 44, height: 44, border: 'none', borderRadius: 10, background: 'transparent', color: theme.text, font: 'inherit', fontSize: 18, cursor: 'pointer' }}
            >
              ✕
            </button>
          </div>
          {paletteItems(true)}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: `${theme.gutterWidth}px 1fr`, gridTemplateRows: `${headerHeight}px 1fr`, flex: 1, minHeight: 0 }}>
        {/* Corner: the pointer tool (B toggles) */}
        <div style={{ position: 'relative', background: theme.surface, borderRight: `1px solid ${theme.boundary}`, borderBottom: `1px solid ${theme.boundary}`, display: 'flex', alignItems: 'flex-end', padding: 4, boxSizing: 'border-box' }}>
          {props.loop && (
            <button
              type="button"
              className={classNames.loopToggle}
              data-sas-part="loop-toggle"
              aria-label="Loop"
              aria-pressed={props.loop.enabled}
              disabled={!canLoop}
              title={props.loop.enabled ? 'Loop on — click or L to turn it off' : 'Loop off — click or L to turn it on'}
              onClick={toggleLoop}
              style={{
                position: 'absolute',
                top: 1,
                right: 4,
                height: theme.rulerHeight - 2,
                font: 'inherit',
                fontSize: 10,
                lineHeight: 1,
                cursor: canLoop ? 'pointer' : 'default',
                padding: '0 6px',
                borderRadius: 3,
                border: `1px solid ${props.loop.enabled ? theme.loopMarker : theme.boundary}`,
                background: props.loop.enabled ? theme.loopRegion : 'transparent',
                color: props.loop.enabled ? theme.textStrong : theme.textMuted,
              }}
            >
              ⟲ Loop
            </button>
          )}
          {!props.touchLayout && <button
            type="button"
            className={classNames.toolToggle}
            data-sas-part="tool-toggle"
            data-tool={tool}
            aria-pressed={tool === 'draw'}
            title={tool === 'draw' ? 'Draw: click toggles, drag paints — B for Select' : 'Select: click a run, drag a marquee — B for Draw (or hold Cmd/Ctrl to paint)'}
            onClick={() => setTool(tool === 'draw' ? 'select' : 'draw')}
            style={{ font: 'inherit', fontSize: 10, cursor: 'pointer', padding: '1px 6px', borderRadius: 3, border: `1px solid ${tool === 'draw' ? theme.accent : theme.boundary}`, background: tool === 'draw' ? theme.selection : 'transparent', color: theme.textStrong }}
          >
            {tool === 'draw' ? '✎ Draw' : '⬚ Select'}
          </button>}
          {/* Pickup bars (S-385): pinned left of bar 1, never scrolled away — each click adds (or removes) one bar before the first section. */}
          {can('pickup') && (
            <span data-sas-part="pickup-controls" style={{ position: 'absolute', right: 4, bottom: 4, display: 'inline-flex', gap: 2 }}>
              {(doc?.pickupBars ?? 0) > 0 && (
                <button
                  type="button"
                  data-sas-part="pickup-remove"
                  aria-label="Remove a pickup bar"
                  title="Remove a pickup bar"
                  onClick={() => doc && emit(pickupBarsOps(doc, -1), 'Remove a pickup bar')}
                  style={pickupButton(theme, props.touchLayout)}
                >
                  −
                </button>
              )}
              <button
                type="button"
                data-sas-part="pickup-add"
                aria-label="Add a pickup bar"
                title={'Add a pickup bar before bar 1: the first section\'s loop leads in to its downbeat (bars 0, −1 …)'}
                disabled={!doc || pickupBarsOps(doc, 1).length === 0}
                onClick={() => doc && emit(pickupBarsOps(doc, 1), (doc.pickupBars ?? 0) > 0 ? `Add a pickup bar (${(doc.pickupBars ?? 0) + 1})` : 'Add a pickup bar')}
                style={pickupButton(theme, props.touchLayout)}
              >
                + Bar
              </button>
            </span>
          )}
        </div>

        {/* Header: ruler (canvas) + instance strip (DOM), following the viewport's horizontal scroll */}
        <div ref={headerRef} className={classNames.header} data-sas-part="header" data-sas-drop="" style={{ position: 'relative', overflow: 'hidden', borderBottom: `1px solid ${theme.boundary}` }}>
          <canvas
            ref={rulerCanvasRef}
            data-sas-part="ruler"
            onClick={onRulerClick}
            onPointerDown={onRulerPointerDown}
            onDoubleClick={onRulerDoubleClick}
            onPointerMove={onRulerPointerMove}
            onPointerLeave={hideRulerReadout}
            title={canLoop ? 'Click to move the playhead · drag to set the loop · double-click a section to loop it' : undefined}
            style={{ display: 'block', cursor: props.onSeek || canLoop ? 'pointer' : 'default', touchAction: canLoop ? 'none' : undefined }}
          />
          <div
            ref={rulerReadoutRef}
            data-sas-part="ruler-readout"
            style={{ position: 'absolute', top: 1, left: 0, display: 'none', pointerEvents: 'none', padding: '0 4px', borderRadius: 2, background: theme.surfaceRaised, color: theme.textMuted, fontFamily: theme.monoFontFamily, fontSize: 9, lineHeight: `${theme.rulerHeight - 2}px`, whiteSpace: 'nowrap', zIndex: 2 }}
          />
          <div
            ref={headerInnerRef}
            className={classNames.strip}
            data-sas-part="strip"
            onPointerDown={onStripPointerDown}
            style={{ position: 'absolute', left: 0, top: theme.rulerHeight, height: theme.stripHeight, width: contentWidth }}
          >
            {model.pickup && (
              <div
                data-sas-part="pickup"
                data-empty={model.pickup.instanceId ? undefined : ''}
                title={
                  model.pickup.instanceId
                    ? `Pickup: ${model.pickup.bars} bar${model.pickup.bars === 1 ? '' : 's'} (${1 - model.pickup.bars} … 0) — ${model.byId.get(model.pickup.instanceId)?.handle ?? ''}'s loop leading in to bar 1`
                    : `Pickup: ${model.pickup.bars} empty bar${model.pickup.bars === 1 ? '' : 's'} — the first section you add fills ${model.pickup.bars === 1 ? 'it' : 'them'}`
                }
                style={{
                  position: 'absolute',
                  left: 0,
                  width: Math.max(2, beatToX(model.pickup.beats, pxPerBeat)),
                  top: 2,
                  bottom: 2,
                  boxSizing: 'border-box',
                  padding: '2px 4px',
                  overflow: 'hidden',
                  whiteSpace: 'nowrap',
                  borderRadius: 3,
                  border: `1px dashed ${theme.boundary}`,
                  color: theme.textMuted,
                  fontSize: 10,
                  userSelect: 'none',
                  pointerEvents: 'auto',
                }}
              >
                Pickup{model.pickup.instanceId ? ` → ${model.byId.get(model.pickup.instanceId)?.handle ?? ''}` : ''}
              </div>
            )}
            {model.instances.map((inst) => {
              const selected = selectionSet.has(inst.id);
              return (
                <div
                  key={inst.id}
                  className={classNames.instance}
                  data-sas-part="instance"
                  data-instance-id={inst.id}
                  data-selected={selected ? '' : undefined}
                  data-linked={inst.linked ? '' : undefined}
                  data-missing={inst.missing ? '' : undefined}
                  data-flash={flashing?.instances.has(inst.id) ? flashing.phase : undefined}
                  title={`${inst.handle} · ${inst.label}${props.tempo?.bpm ? ` · ${sectionTimeRange(inst, props.tempo.bpm)}` : ''} · ${inst.lengthBars} bars · ${inst.meter}${inst.linked ? ' · linked' : ''}${inst.missing ? ' · scene missing' : ''}\nID ${inst.id}${props.onOpenInstance ? '\nDouble-click to edit this scene · right-click for more' : '\nRight-click for more'}`}
                  onPointerDown={(event) => onInstancePointerDown(event, inst.id)}
                  onDoubleClick={() => (props.onOpenInstance ? props.onOpenInstance(inst.id) : can('label') && setRenaming(inst.id))}
                  onContextMenu={(event) => onInstanceContextMenu(event, inst.id)}
                  style={{
                    position: 'absolute',
                    left: beatToX(inst.startBeat, pxPerBeat),
                    width: Math.max(2, beatToX(inst.lengthBeats, pxPerBeat)),
                    top: 2,
                    bottom: 2,
                    boxSizing: 'border-box',
                    padding: '2px 4px',
                    overflow: 'hidden',
                    whiteSpace: 'nowrap',
                    borderRadius: 3,
                    border: `1px solid ${selected ? theme.accent : theme.boundary}`,
                    ...flashStyle(flashing?.instances.has(inst.id), false),
                    background: inst.missing ? theme.missing : (inst.color ?? theme.surfaceRaised),
                    color: theme.textStrong,
                    cursor: can('move') ? 'grab' : 'default',
                    userSelect: 'none',
                    touchAction: 'none',
                    textDecoration: inst.missing ? 'line-through' : undefined,
                  }}
                >
                  {renaming === inst.id ? (
                    <input
                      autoFocus
                      aria-label="Instance name"
                      defaultValue={doc.instances[inst.id]?.label ?? ''}
                      onPointerDown={(event) => event.stopPropagation()}
                      onBlur={(event) => {
                        emit(labelOps(doc, inst.id, event.currentTarget.value.trim() || null), `Rename ${inst.label}`);
                        setRenaming(null);
                      }}
                      onKeyDown={(event) => {
                        // An input method's own Enter and Escape: Safari says so by the key code alone.
                        const { isComposing, keyCode } = event.nativeEvent;
                        // Android's keyboard counts every word as one until a space follows: its Enter (13) is meant for the field.
                        if (keyCode === 229 || (isComposing && !(keyCode === 13 && /Android/.test(navigator.userAgent)))) return;
                        if (event.key === 'Enter') event.currentTarget.blur();
                        if (event.key === 'Escape') setRenaming(null);
                      }}
                      style={{ width: '100%', font: 'inherit', background: theme.background, color: theme.textStrong, border: 'none' }}
                    />
                  ) : (
                    <>
                      <strong>{inst.handle}</strong>{' '}
                      <span
                        data-sas-part="instance-label"
                        title={can('label') ? 'Double-click to rename' : undefined}
                        onDoubleClick={(event) => {
                          if (!can('label')) return;
                          event.stopPropagation(); // the body's double-click opens the scene; the label's renames
                          setRenaming(inst.id);
                        }}
                      >
                        {inst.label}
                      </span>
                      {props.tempo?.bpm ? (
                        <span data-sas-part="instance-time" style={{ marginLeft: 4, fontSize: 10, color: theme.textMuted, fontWeight: 400 }}>
                          · {sectionTimeRange(inst, props.tempo.bpm)}
                        </span>
                      ) : null}
                      {sceneGainBadge(doc.sceneGains?.[inst.sceneId], classNames.badge, theme)}
                      {inst.linked && (
                        <span className={classNames.badge} data-sas-part="link-badge" title="Linked: edits change every linked copy" style={{ color: theme.linkBadge, marginLeft: 4 }}>
                          🔗
                        </span>
                      )}
                      {inst.missing && (
                        <span className={classNames.badge} data-sas-part="missing-badge" style={{ marginLeft: 4 }}>
                          scene missing
                        </span>
                      )}
                      {inst.linked && selected && can('makeUnique') && (
                        <button
                          type="button"
                          className={classNames.instanceButton}
                          data-sas-part="make-unique"
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={() => emit(makeUniqueOps(doc, inst.id, ids), `Make ${inst.label} unique`)}
                          style={{ marginLeft: 6, font: 'inherit', fontSize: 10, cursor: 'pointer' }}
                        >
                          Make unique
                        </button>
                      )}
                      {(props.loop ? canLoop : props.onLoopInstance) && (
                        <button
                          type="button"
                          className={classNames.instanceButton}
                          data-sas-part="loop-instance"
                          title={
                            props.loop
                              ? loopedId === inst.id
                                ? 'Looping this section — click to loop the whole arrangement'
                                : 'Loop this section'
                              : loopedId === inst.id
                                ? 'Looping — click to stop'
                                : 'Loop this instance (L)'
                          }
                          aria-label={
                            props.loop
                              ? loopedId === inst.id
                                ? 'Looping this section — click to loop the whole arrangement'
                                : 'Loop this section'
                              : loopedId === inst.id
                                ? 'Looping — click to stop'
                                : 'Loop this instance (L)'
                          }
                          aria-pressed={loopedId === inst.id}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={() => (props.loop ? loopSection(inst.id) : props.onLoopInstance?.(inst.id))}
                          style={{
                            marginLeft: 4,
                            font: 'inherit',
                            fontSize: 10,
                            cursor: 'pointer',
                            ...(loopedId === inst.id ? { background: theme.loopRegion, color: theme.textStrong } : {}),
                          }}
                        >
                          ⟲
                        </button>
                      )}
                    </>
                  )}
                  {can('resize') && (
                    <div
                      data-sas-part="resize-handle"
                      title={
                        inst.linked
                          ? 'Drag to resize — its linked copies resize too.' + (can('makeUnique') ? ' Hold Alt to resize just this one (unlinks it).' : '')
                          : 'Drag to resize'
                      }
                      onPointerDown={(event) => onResizePointerDown(event, inst.id)}
                      style={{ position: 'absolute', top: 0, right: 0, bottom: 0, width: props.touchLayout ? 20 : 6, cursor: 'ew-resize', touchAction: 'none' }}
                    />
                  )}
                </div>
              );
            })}
            <div ref={headerMarkerRef} data-sas-part="insertion-marker" style={{ position: 'absolute', top: 0, left: 0, width: 2, height: '100%', background: theme.insertion, display: 'none', pointerEvents: 'none' }} />
            {/* Inside the scrolled layer (it must follow horizontal scroll), reaching up over the ruler. */}
            <div ref={headerPlayheadRef} data-sas-part="playhead" style={{ position: 'absolute', top: -theme.rulerHeight, left: 0, width: 1.5, height: theme.rulerHeight + theme.stripHeight, background: theme.playhead, display: 'none', pointerEvents: 'none', willChange: 'transform' }} />
            <div
              ref={playheadReadoutRef}
              data-sas-part="playhead-readout"
              style={{ position: 'absolute', top: -theme.rulerHeight + 1, left: 0, display: 'none', pointerEvents: 'none', padding: '0 4px', borderRadius: 2, background: theme.surfaceRaised, color: theme.textStrong, fontFamily: theme.monoFontFamily, fontSize: 9, lineHeight: `${theme.rulerHeight - 2}px`, whiteSpace: 'nowrap', zIndex: 2, willChange: 'transform' }}
            />
            {/* The loop markers (S-177): brackets on the ruler, placed by the painter. */}
            {props.loop &&
              (['start', 'end'] as const).map((edge) => (
                <div
                  key={edge}
                  ref={edge === 'start' ? loopStartRef : loopEndRef}
                  data-sas-part={`loop-${edge}`}
                  title={canLoop ? `Loop ${edge} — drag to move (snaps to bars)` : `Loop ${edge}`}
                  onPointerDown={(event) => onLoopMarkerPointerDown(event, edge)}
                  onPointerMove={(event) => {
                    if (!dragRef.current) showLoopReadout(edge, Number(event.currentTarget.dataset.beat));
                  }}
                  onPointerLeave={() => {
                    if (!dragRef.current) hideRulerReadout();
                  }}
                  style={{ position: 'absolute', top: -theme.rulerHeight, left: 0, width: props.touchLayout ? LOOP_MARKER_TOUCH_PX : LOOP_MARKER_PX, height: theme.rulerHeight, display: 'none', cursor: canLoop ? 'ew-resize' : 'default', touchAction: 'none', zIndex: 1 }}
                >
                  <div
                    style={{
                      position: 'absolute',
                      top: 1,
                      bottom: 1,
                      width: 4,
                      boxSizing: 'border-box',
                      [edge === 'start' ? 'left' : 'right']: Math.floor((props.touchLayout ? LOOP_MARKER_TOUCH_PX : LOOP_MARKER_PX) / 2),
                      borderTop: `2px solid ${theme.loopMarker}`,
                      borderBottom: `2px solid ${theme.loopMarker}`,
                      [edge === 'start' ? 'borderLeft' : 'borderRight']: `2px solid ${theme.loopMarker}`,
                    }}
                  />
                </div>
              ))}
          </div>
        </div>

        {/* Gutter: group headers and track labels, following the viewport's vertical scroll */}
        <div className={classNames.gutter} data-sas-part="gutter" style={{ position: 'relative', overflow: 'hidden', background: theme.surface, borderRight: `1px solid ${theme.boundary}` }}>
          <div ref={gutterInnerRef} style={{ position: 'absolute', left: 0, right: 0, top: 0, height: layout.height }}>
            <div ref={rowMarkerRef} data-sas-part="row-insertion" style={{ position: 'absolute', left: 0, right: 0, top: 0, height: 2, background: theme.insertion, display: 'none', pointerEvents: 'none', zIndex: 2 }} />
            {layout.rows.map((row) =>
              row.kind === 'group' ? (
                <button
                  key={`g:${row.group.sceneId}`}
                  type="button"
                  className={classNames.groupHeader}
                  data-sas-part="group-header"
                  data-scene-id={row.group.sceneId}
                  aria-expanded={!row.collapsed}
                  onClick={() => {
                    if (suppressHeaderClickRef.current) {
                      suppressHeaderClickRef.current = false; // it was dragged, not clicked
                      return;
                    }
                    toggleCollapsed(row.group.sceneId);
                  }}
                  onContextMenu={(event) => onGroupContextMenu(event, row.group.sceneId)}
                  onPointerDown={(event) => {
                    // A drag moves the group, its tracks with it (S-284); a finger only in "Reorder rows…".
                    if (can('reorder') && (isTouch(event) ? reordering : event.button === 0)) startRowDrag(event, { what: 'group', sceneId: row.group.sceneId }, row.group.name);
                  }}
                  style={{
                    position: 'absolute',
                    top: row.top,
                    height: row.height,
                    left: 0,
                    right: 0,
                    textAlign: 'left',
                    font: 'inherit',
                    fontWeight: 600,
                    color: theme.textStrong,
                    background: theme.surfaceRaised,
                    border: 'none',
                    padding: '0 6px',
                    cursor: 'pointer',
                    // The phone's narrow names column: one line, cut short.
                    ...(props.touchLayout ? { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } : {}),
                    ...(reordering ? { touchAction: 'none', paddingRight: 22 } : {}),
                  }}
                >
                  {row.collapsed ? '▸' : '▾'} {row.group.letter} · {row.group.name} <span style={{ color: theme.textMuted }}>({row.group.tracks.length})</span>
                  {reordering && <RowHandle theme={theme} />}
                </button>
              ) : row.kind === 'summary' ? (
                <div key={`s:${row.group.sceneId}`} data-sas-part="guest-summary" style={{ position: 'absolute', top: row.top, height: row.height, left: 8, color: theme.textMuted, fontSize: 9 }}>
                  guests
                </div>
              ) : (
                <div
                  key={`t:${row.track.id}`}
                  className={classNames.trackLabel}
                  data-sas-part="track"
                  data-track-id={row.track.id}
                  data-stem-status={props.stemStatus?.[row.track.id]}
                  data-new={newTracks.has(row.track.id) ? '' : undefined}
                  data-audible={model.silent.has(row.track.id) || props.externallyMuted?.[row.track.id] ? 'false' : undefined}
                  data-flash={flashing?.tracks.has(row.track.id) ? flashing.phase : undefined}
                  onContextMenu={(event) => onTrackContextMenu(event, row.track.id)}
                  onPointerDown={(event) => {
                    // A drag moves the track within its group (S-285): a mouse on the name, a finger only in "Reorder rows…".
                    const move: RowMove = { what: 'track', sceneId: row.group.sceneId, trackId: row.track.id };
                    if (isTouch(event)) {
                      if (reordering && can('reorder')) startRowDrag(event, move, row.track.name ?? row.track.id);
                      else beginTouch(event, 'gutter', { trackId: row.track.id });
                      return;
                    }
                    const onControl = event.target instanceof Element && !!event.target.closest('button');
                    if (event.button === 0 && can('reorder') && !onControl) startRowDrag(event, move, row.track.name ?? row.track.id);
                  }}
                  onPointerEnter={(event) => revealCopy(event.currentTarget, true)}
                  onPointerLeave={(event) => revealCopy(event.currentTarget, false)}
                  style={{ position: 'absolute', top: row.top, height: row.height, left: 0, right: 0, display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px', boxSizing: 'border-box', borderBottom: `1px solid ${theme.gridLine}`, ...flashStyle(flashing?.tracks.has(row.track.id), true), ...(reordering ? { touchAction: 'none' } : {}) }}
                >
                  <span
                    data-sas-part="stem-status"
                    title={props.stemStatus?.[row.track.id] ?? 'fresh'}
                    style={{ width: 6, height: 6, borderRadius: 3, flex: 'none', flexShrink: 0, background: statusColor(theme, props.stemStatus?.[row.track.id]) }}
                  />
                  <span
                    data-sas-part="track-name"
                    title={row.track.name && row.track.name !== row.track.id ? `${row.track.name} · ${row.track.id}` : row.track.id}
                    style={{
                      position: 'relative',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      flex: 1,
                      minWidth: 32, // the name stays readable beside its badges and M / S
                      fontFamily: theme.monoFontFamily,
                      opacity: model.silent.has(row.track.id) || props.externallyMuted?.[row.track.id] ? 0.45 : 1,
                    }}
                  >
                    {row.track.name ?? row.track.id}
                    {/* Copy the exact id (S-180): over the name's end, shown on hover / focus. */}
                    <button
                      type="button"
                      data-sas-part="copy-track-id"
                      aria-label={`Copy track ID of ${row.track.name ?? row.track.id}`}
                      title={`Copy track ID (${row.track.id})`}
                      onClick={() => copyText(row.track.id, 'track-id')}
                      onFocus={(event) => (event.currentTarget.style.opacity = '1')}
                      onBlur={(event) => (event.currentTarget.style.opacity = '0')}
                      style={{ ...iconButton(theme), position: 'absolute', right: 0, top: '50%', transform: 'translateY(-50%)', background: theme.surface, opacity: 0 }}
                    >
                      <CopyIcon />
                    </button>
                  </span>
                  {props.externallyMuted?.[row.track.id] && !model.silent.has(row.track.id) && (
                    <span
                      data-sas-part="external-mute"
                      title={props.externallyMuted[row.track.id]}
                      style={{ fontSize: 9, color: theme.textMuted, flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    >
                      {props.externallyMuted[row.track.id]}
                    </span>
                  )}
                  {props.touchLayout ? (
                    // The phone shows the state; the controls are in the track menu (D-087).
                    <TrackStateBadges trackId={row.track.id} doc={doc} theme={theme} />
                  ) : (
                    <TrackToggles
                      trackId={row.track.id}
                      name={row.track.name ?? row.track.id}
                      doc={doc}
                      theme={theme}
                      enabled={can('mute')}
                      emit={emit}
                    />
                  )}
                  {newTracks.has(row.track.id) && (
                    <>
                      <span className={classNames.badge} data-sas-part="new-badge" style={{ color: theme.newBadge, fontSize: 9, flex: 'none', flexShrink: 0, whiteSpace: 'nowrap' }}>
                        new
                      </span>
                      {/* Icon buttons (S-185): a row never grows past its height; the row menu has them in words. */}
                      {can('newLayers') && (
                        <button
                          type="button"
                          data-sas-part="new-off-carved"
                          aria-label="Turn off in arranged sections"
                          title="Turn this new track off in the sections you have already arranged (fresh drops keep it)"
                          onClick={() => turnNewTrackOff(row.track.id)}
                          style={{ ...iconButton(theme), color: theme.newBadge, flex: 'none', flexShrink: 0, whiteSpace: 'nowrap' }}
                        >
                          <OffInSectionsIcon />
                        </button>
                      )}
                      {props.onReviewNewTrack && (
                        <button
                          type="button"
                          data-sas-part="new-reviewed"
                          aria-label="Mark reviewed"
                          title="Mark reviewed (no longer new)"
                          onClick={() => props.onReviewNewTrack?.(row.track.id)}
                          style={{ ...iconButton(theme), fontSize: 10, flex: 'none', flexShrink: 0, whiteSpace: 'nowrap' }}
                        >
                          ✓
                        </button>
                      )}
                    </>
                  )}
                  {props.levelsStore ? (
                    // S-331: the store's frame writer owns `display` and the bar's transform (React sets them once, at mount).
                    // No `will-change` on the bar: one promoted layer per track re-layerizes the gutter every frame
                    // (40 tracks: Layerize +9.5 ms/s); only the playheads, which move every frame, get their own layer.
                    <span data-sas-part="level" style={{ width: 28, height: 4, background: theme.gridLine, flex: 'none', flexShrink: 0, display: 'none' }}>
                      <span style={{ display: 'block', height: '100%', width: '100%', background: theme.accent, transform: 'scaleX(0)', transformOrigin: '0 50%' }} />
                    </span>
                  ) : (
                    props.levels?.[row.track.id] !== undefined && (
                      <span data-sas-part="level" style={{ width: 28, height: 4, background: theme.gridLine, flex: 'none', flexShrink: 0 }}>
                        <span style={{ display: 'block', height: '100%', width: `${Math.round(Math.max(0, Math.min(1, props.levels[row.track.id] ?? 0)) * 100)}%`, background: theme.accent }} />
                      </span>
                    )
                  )}
                  {reordering && <RowHandle theme={theme} />}
                </div>
              )
            )}
          </div>
        </div>

        {/* Lanes: the one real scroller */}
        <div
          ref={viewportRef}
          className={classNames.lanes}
          data-sas-part="lanes"
          data-sas-drop=""
          onScroll={onScroll}
          onPointerDown={onLanesPointerDown}
          onPointerMove={onLanesPointerMoveHover}
          onPointerLeave={() => tooltipRef.current && (tooltipRef.current.style.display = 'none')}
          onContextMenu={(event) => onLanesContextMenu(event)}
          onDoubleClick={onLanesDoubleClick}
          onWheel={onLanesWheel}
          data-tool={tool}
          style={{ position: 'relative', overflow: 'auto', minHeight: 0, touchAction: 'none', cursor: tool === 'draw' ? 'crosshair' : 'default' }}
        >
          <div style={{ position: 'sticky', top: 0, left: 0, width: 0, height: 0, overflow: 'visible', zIndex: 0 }}>
            <canvas ref={laneCanvasRef} style={{ position: 'absolute', top: 0, left: 0, pointerEvents: 'none' }} />
          </div>
          <div style={{ position: 'relative', width: contentWidth, height: Math.max(layout.height, 1) }}>
            <div ref={laneMarkerRef} data-sas-part="insertion-marker" style={{ position: 'absolute', top: 0, left: 0, width: 2, height: '100%', background: theme.insertion, display: 'none', pointerEvents: 'none' }} />
            <div ref={lanePlayheadRef} data-sas-part="playhead" style={{ position: 'absolute', top: 0, left: 0, width: 1.5, height: '100%', background: theme.playhead, display: 'none', pointerEvents: 'none', willChange: 'transform' }} />
            {gripClip && can('trim') && tool === 'select' && (() => {
              // The selected clip's edge grips (S-286): drawn here, grabbed through the lanes' touch handling.
              const row = layout.byTrack.get(gripClip.trackId);
              const a = barBeats(model, gripClip.fromBar);
              const b = barBeats(model, gripClip.toBar);
              if (!row || !a || !b) return null;
              return (['start', 'end'] as const).map((edge) => (
                <div
                  key={edge}
                  data-sas-part="clip-grip"
                  data-edge={edge}
                  aria-hidden
                  style={{
                    position: 'absolute',
                    left: beatToX(edge === 'start' ? a.startBeat : b.endBeat, pxPerBeat) - GRIP_PX / 2,
                    top: row.top,
                    width: GRIP_PX,
                    height: row.height,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    pointerEvents: 'none',
                    zIndex: 1,
                  }}
                >
                  <div style={{ width: 6, height: Math.max(12, Math.min(28, row.height - 8)), borderRadius: 3, background: theme.accent, boxShadow: `0 0 0 1.5px ${theme.background}` }} />
                </div>
              ));
            })()}
            <div
              ref={tooltipRef}
              className={classNames.tooltip}
              data-sas-part="tooltip"
              role="tooltip"
              style={{ position: 'absolute', top: 0, left: 0, display: 'none', pointerEvents: 'none', padding: '2px 6px', borderRadius: 3, background: theme.surfaceRaised, color: theme.textStrong, fontSize: 10, whiteSpace: 'nowrap', zIndex: 2 }}
            />
          </div>
        </div>
      </div>

      {waveEdit && props.touchLayout && (
        <div ref={waveSheetRef} data-sas-part="wave-sheet" style={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, zIndex: 7, display: 'flex', flexDirection: 'column', justifyContent: 'center', background: theme.background }}>
          <WaveEditor
            key={`${waveEdit.instanceId}|${waveEdit.trackId}|${waveEdit.startBeat}`}
            doc={doc}
            model={model}
            target={waveEdit}
            theme={theme}
            peaks={props.peaks}
            waveScale={props.waveScale}
            canFade={can('fade')}
            canGain={can('gain')}
            emit={emit}
            onClose={() => {
              setWaveEdit(null);
              rootRef.current?.focus({ preventScroll: true });
            }}
            playheadBeat={props.playheadBeat}
            playheadStore={props.playheadStore}
            className={classNames.waveEditor}
          />
        </div>
      )}
      {waveEdit && !props.touchLayout && (
        <WaveEditor
          key={`${waveEdit.instanceId}|${waveEdit.trackId}|${waveEdit.startBeat}`}
          doc={doc}
          model={model}
          target={waveEdit}
          theme={theme}
          peaks={props.peaks}
          waveScale={props.waveScale}
          canFade={can('fade')}
          canGain={can('gain')}
          emit={emit}
          onClose={() => {
            setWaveEdit(null);
            rootRef.current?.focus({ preventScroll: true });
          }}
          playheadBeat={props.playheadBeat}
          playheadStore={props.playheadStore}
          className={classNames.waveEditor}
        />
      )}
      {reordering && (
        // The phone's "Reorder rows…" (S-284): drag rows by a finger until Done. Over the lanes, never over the rows it moves.
        <div
          data-sas-part="reorder-bar"
          style={{ position: 'absolute', right: 8, bottom: 8, zIndex: 5, display: 'flex', alignItems: 'center', gap: 10, padding: '4px 4px 4px 12px', borderRadius: 6, background: theme.surfaceRaised, color: theme.textStrong, border: `1px solid ${theme.boundary}`, fontSize: 13 }}
        >
          <span>Drag rows to reorder</span>
          <button
            type="button"
            data-sas-part="reorder-done"
            onClick={() => setReordering(false)}
            style={{ minWidth: THUMB_PX, minHeight: THUMB_PX, padding: '0 14px', font: 'inherit', fontWeight: 600, color: theme.background, background: theme.accent, border: 'none', borderRadius: 4, cursor: 'pointer' }}
          >
            Done
          </button>
        </div>
      )}
      {notice && (
        <div
          className={classNames.notice}
          data-sas-part="notice"
          onPointerEnter={() => setHeldNotice(notice)}
          onPointerLeave={() => setHeldNotice(null)}
          style={{ position: 'absolute', left: theme.gutterWidth + 8, bottom: 8, zIndex: 4, display: 'flex', alignItems: 'center', gap: 6, padding: '3px 8px', borderRadius: 3, background: theme.surfaceRaised, color: theme.textStrong, border: `1px solid ${theme.boundary}`, fontSize: 11 }}
        >
          <span role="status" style={{ userSelect: 'text' }}>
            {notice.text}
          </span>
          {notice.copyable && (
            <button type="button" data-sas-part="copy-notice" aria-label="Copy this message" title="Copy this message" onClick={() => copyText(notice.text, 'notice')} style={iconButton(theme)}>
              <CopyIcon />
            </button>
          )}
        </div>
      )}
      {trackMenu && model.trackById.get(trackMenu.trackId) && (() => {
        const track = model.trackById.get(trackMenu.trackId)!;
        const name = track.name ?? track.id;
        const restore = can('restore') ? restoreTrackOps(doc, catalog, track.id, { keepMix: props.restoreMode === 'arrangement' }) : null;
        const state = doc.trackStates?.[track.id];
        return (
          <ContextMenu
            part="track-menu"
            label={name}
            header={
              (track.name && track.name !== track.id ? `${track.name} · ${track.id}` : track.id) +
              // On the phone the row's reason is too narrow to read: the menu says it (S-198).
              (props.touchLayout && props.externallyMuted?.[track.id] ? ` · ${props.externallyMuted[track.id]}` : '')
            }
            at={trackMenu}
            byKey={trackMenu.byKey}
            theme={theme}
            className={classNames.contextMenu}
            onClose={() => setTrackMenu(null)}
            thumb={menuThumb}
            items={[
              // The phone's M / S controls live here (D-087).
              props.touchLayout &&
                can('mute') && {
                  label: `${state?.muted ? 'Unmute' : 'Mute'} ${name}`,
                  run: () => emit([{ op: 'set_track_mute', trackId: track.id, muted: !state?.muted }], `${state?.muted ? 'Unmute' : 'Mute'} ${name}`),
                },
              props.touchLayout &&
                can('mute') && {
                  label: `${state?.soloed ? 'Unsolo' : 'Solo'} ${name}`,
                  run: () => emit([{ op: 'set_track_solo', trackId: track.id, soloed: !state?.soloed }], `${state?.soloed ? 'Unsolo' : 'Solo'} ${name}`),
                },
              props.touchLayout &&
                can('mute') &&
                !state?.soloed && { label: `Solo ${name} alone`, run: () => emit(soloAloneOps(doc, track.id), `Solo ${name} alone`) },
              props.touchLayout && can('mute') && 'separator',
              // Its place in its scene group (S-285). The phone: one item, its drag mode (S-284) — a sideways
              // phone is short, and every item more pushes the rest past the fold.
              ...(!can('reorder')
                ? []
                : props.touchLayout
                  ? [{ label: 'Reorder rows…', run: () => setReordering(true) }, 'separator' as const]
                  : (() => {
                      const siblings = model.groups.find((g) => g.sceneId === track.homeSceneId)?.tracks ?? [];
                      const at = siblings.findIndex((t) => t.id === track.id);
                      const move: RowMove = { what: 'track', sceneId: track.homeSceneId, trackId: track.id };
                      return [
                        { label: 'Move up', disabled: at <= 0, run: () => moveRow(move, -1) },
                        { label: 'Move down', disabled: at < 0 || at >= siblings.length - 1, run: () => moveRow(move, 1) },
                        'separator' as const,
                      ];
                    })()),
              { label: 'Copy track ID', run: () => copyText(track.id, 'track-id') },
              !!track.name && track.name !== track.id && { label: 'Copy track name', run: () => copyText(track.name!, 'track-name') },
              'separator',
              newTracks.has(track.id) && can('newLayers') && { label: 'Turn off in arranged sections', run: () => turnNewTrackOff(track.id) },
              newTracks.has(track.id) && !!props.onReviewNewTrack && { label: 'Mark reviewed', run: () => props.onReviewNewTrack?.(track.id) },
              'separator',
              restore && {
                label: `Restore ${name}`,
                disabled: restore.length === 0,
                title:
                  restore.length === 0
                    ? 'Nothing to restore: it plays as it did when the arrangement started'
                    : 'Clear every edit to this track — deletions, clips, gain, fades, treatments — so its stem plays again in every section of its scene. Sections you deleted are not brought back.',
                run: () => emit(restore, `Restore ${name}`),
              },
            ]}
          />
        );
      })()}
      {groupMenu && model.groups.some((g) => g.sceneId === groupMenu.sceneId) && (() => {
        // A scene group's header menu (S-284): its place in the Arrange view, and collapse.
        const index = model.groups.findIndex((g) => g.sceneId === groupMenu.sceneId);
        const group = model.groups[index];
        const move: RowMove = { what: 'group', sceneId: group.sceneId };
        return (
          <ContextMenu
            part="group-menu"
            label={`${group.letter} · ${group.name}`}
            at={groupMenu}
            byKey={groupMenu.byKey}
            theme={theme}
            className={classNames.contextMenu}
            onClose={() => setGroupMenu(null)}
            thumb={menuThumb}
            items={[
              can('reorder') && { label: 'Move up', disabled: index === 0, run: () => moveRow(move, -1) },
              can('reorder') && { label: 'Move down', disabled: index === model.groups.length - 1, run: () => moveRow(move, 1) },
              can('reorder') && props.touchLayout && { label: 'Reorder rows…', run: () => setReordering(true) },
              can('reorder') && 'separator',
              { label: collapsedSet.has(group.sceneId) ? 'Expand' : 'Collapse', run: () => toggleCollapsed(group.sceneId) },
            ]}
          />
        );
      })()}
      {runMenu && (
        <ContextMenu
          part="run-menu"
          label={runMenuLabel(model, runMenu.runs)}
          at={runMenu}
          byKey={runMenu.byKey}
          thumb={menuThumb}
          theme={theme}
          className={classNames.contextMenu}
          onClose={() => setRunMenu(null)}
          items={(() => {
            const fade = (change: { in?: FadeAmount | null; out?: FadeAmount | null }): void => {
              runEdit(runFadeOps(model, runMenu.runs, change, { within: runMenu.target }));
            };
            const clips = runMenu.runs.flatMap((r) => runClips(model, r));
            const hasIn = clips.some((c) => c.fadeInBeats > 0);
            const hasOut = clips.some((c) => c.fadeOutBeats > 0);
            return [
              can('fade') && { label: 'Fade in', submenu: fadePresets((amount) => fade({ in: amount })) },
              can('fade') && { label: 'Fade out', submenu: fadePresets((amount) => fade({ out: amount })) },
              can('fade') && hasIn && { label: 'Remove fade in', run: () => fade({ in: null }) },
              can('fade') && hasOut && { label: 'Remove fade out', run: () => fade({ out: null }) },
              can('fade') && hasIn && hasOut && { label: 'Remove fades', run: () => fade({ in: null, out: null }) },
              // Clip gain (S-381): the selected clips only.
              can('gain') && {
                label: 'Gain',
                submenu: [-12, -6, -3, 0, 3, 6].map((db) => ({
                  label: db === 0 ? '0 dB' : `${db > 0 ? '+' : ''}${db} dB`,
                  run: () => runEdit(runGainOps(model, runMenu.runs, db === 0 ? null : db, { within: runMenu.target })),
                })),
              },
              'separator',
              // Clips (S-117): split the clip at the bar you clicked; join the clips inside the selection.
              can('paint') &&
                (() => {
                  const clip = clipRegion(doc, catalog, runMenu.trackId, runMenu.bar);
                  return clip && runMenu.bar > clip.fromBar ? { label: `Split at bar ${runMenu.bar}`, run: () => runEdit(splitOps(doc, catalog, [{ trackId: runMenu.trackId, bar: runMenu.bar }])) } : null;
                })(),
              can('paint') &&
                runMenu.target &&
                runMenu.target.spans.some((sp) => [...splitBoundaries(doc, catalog, sp.trackId)].some((b) => b > sp.fromBar && b <= sp.toBar)) && {
                  label: 'Join clips',
                  run: () => runEdit(joinOps(doc, catalog, runMenu.target!)),
                },
              'separator',
              runMenu.clicked && (can('fade') || can('gain')) && { label: 'Edit fades & gain…', run: () => openWaveEdit(runMenu.clicked!) },
              { label: 'Fade & gain settings…', run: () => setInspector({ instanceId: runMenu.instanceId, trackId: runMenu.trackId }) },
            ];
          })()}
        />
      )}
      {instanceMenu && model.byId.get(instanceMenu.instanceId) && (
        <ContextMenu
          part="instance-menu"
          label={`${model.byId.get(instanceMenu.instanceId)!.handle} ${model.byId.get(instanceMenu.instanceId)!.label}`}
          at={instanceMenu}
          byKey={instanceMenu.byKey}
          thumb={menuThumb}
          header={menuThumb ? sectionSummary(model.byId.get(instanceMenu.instanceId)!, props.tempo?.bpm) : undefined}
          theme={theme}
          className={classNames.contextMenu}
          onClose={() => setInstanceMenu(null)}
          items={[
            can('label') && { label: 'Rename', run: () => setRenaming(instanceMenu.instanceId) },
            props.onOpenInstance && { label: 'Edit this scene', run: () => props.onOpenInstance?.(instanceMenu.instanceId) },
            props.loop
              ? canLoop && {
                  label: loopedId === instanceMenu.instanceId ? 'Loop the whole arrangement' : 'Loop this section',
                  run: () => loopSection(instanceMenu.instanceId),
                }
              : props.onLoopInstance && {
                  label: props.loopInstanceId === instanceMenu.instanceId ? 'Stop looping' : 'Loop this instance',
                  run: () => props.onLoopInstance?.(instanceMenu.instanceId),
                },
            model.byId.get(instanceMenu.instanceId)!.linked &&
              can('makeUnique') && {
                label: 'Make unique',
                run: () => emit(makeUniqueOps(doc, instanceMenu.instanceId, ids), `Make ${model.byId.get(instanceMenu.instanceId)!.label} unique`),
              },
            ...takeMenus(instanceMenu.instanceId),
            can('fade') && {
              label: 'Fade in section',
              submenu: fadePresets((amount) => runEdit(sectionFadeOps(model, instanceMenu.instanceId, 'in', amount))),
            },
            can('fade') && {
              label: 'Fade out section',
              submenu: fadePresets((amount) => runEdit(sectionFadeOps(model, instanceMenu.instanceId, 'out', amount))),
            },
            'separator',
            { label: 'Copy section name', run: () => copyText(model.byId.get(instanceMenu.instanceId)!.label, 'section-name') },
            { label: 'Copy section ID', run: () => copyText(instanceMenu.instanceId, 'section-id') },
            'separator',
            can('delete') && {
              label: 'Delete',
              run: () => {
                emit(deleteInstancesOps(doc, [instanceMenu.instanceId]), `Delete ${model.byId.get(instanceMenu.instanceId)!.label}`);
                setSelection(selection.filter((id) => id !== instanceMenu.instanceId));
              },
            },
          ]}
        />
      )}
      {selectedItem && (
        <TreatmentInspector
          key={`${selectedItem.instanceId}|${selectedItem.trackId}|${selectedItem.treatment.id}`}
          doc={doc}
          model={model}
          item={selectedItem}
          theme={theme}
          className={classNames.inspector}
          editable={can('treatments')}
          onClose={() => setSelectedTreatment(null)}
          emit={emit}
        />
      )}
      {inspector && !selectedItem && (
        <LaneInspector
          key={`${inspector.instanceId}|${inspector.trackId}`}
          doc={doc}
          model={model}
          instanceId={inspector.instanceId}
          trackId={inspector.trackId}
          theme={theme}
          className={classNames.inspector}
          can={can}
          onClose={() => setInspector(null)}
          emit={emit}
        />
      )}
    </div>
  );
});

/**
 * A scene's gain on its sections' headers (S-270): "+2.0 dB", with what it is in
 * the tooltip — a level match (S-321: on the scenes' overall loudness; or on
 * the kicks — a scene's kick, or its overall loudness without a clear one;
 * stopped by a limit) or a hand-set level. Nothing when the scene has none.
 */
/** The corner's pickup buttons (S-385). */
function pickupButton(theme: ArrangerTheme, touch?: boolean): CSSProperties {
  return {
    font: 'inherit',
    fontSize: touch ? 13 : 10,
    minWidth: touch ? 32 : undefined,
    minHeight: touch ? 32 : undefined,
    cursor: 'pointer',
    padding: '1px 6px',
    borderRadius: 3,
    border: `1px solid ${theme.boundary}`,
    background: 'transparent',
    color: theme.textStrong,
  };
}

function sceneGainBadge(gain: SceneGain | undefined, className: string | undefined, theme: ArrangerTheme): ReactNode {
  if (!gain) return null;
  const amount = formatGainDb(gain.gainDb);
  const m = gain.match;
  const lufs = (n: number): string => n.toFixed(1).replace('-', '−');
  const why = !m
    ? `Scene level ${amount}${gain.source === 'manual' ? ' (set by hand)' : ''}`
    : (m.matchOn === 'overall'
        ? `Scene levels matched: ${amount} — overall loudness ${lufs(m.measuredLufs)} → ${lufs(m.targetLufs)} LUFS`
        : `Kick levels normalized: ${amount} — matched on its ${m.basis === 'kick' ? 'kick' : `overall loudness (${m.reason === 'low-confidence' ? 'kick unclear' : 'no kick'})`}, ${lufs(m.measuredLufs)} → ${lufs(m.targetLufs)} LUFS`) +
      (m.capped ? `; stopped by the ${m.capped === 'cut' ? 'cut limit' : m.capped === 'boost' ? 'boost limit' : 'headroom'}${m.residualDb !== undefined ? ` (${Math.abs(m.residualDb).toFixed(1)} dB ${m.residualDb > 0 ? 'under' : 'over'})` : ''}` : '');
  return (
    <span className={className} data-sas-part="scene-gain" data-source={gain.source} title={why} style={{ marginLeft: 4, fontSize: 10, fontWeight: 400, color: theme.textMuted, fontFamily: theme.monoFontFamily }}>
      {amount}
    </span>
  );
}

function statusColor(theme: ArrangerTheme, status: StemStatus | undefined): string {
  switch (status) {
    case 'stale':
      return theme.stale;
    case 'rendering':
      return theme.rendering;
    case 'missing':
      return theme.paintOff;
    default:
      return theme.fresh;
  }
}

/** The per-lane popover (right-click a cell): fades, gain, phase, back to defaults. */
function LaneInspector(props: {
  doc: ArrangementDoc;
  model: TimelineModel;
  instanceId: InstanceId;
  trackId: TrackId;
  theme: ArrangerTheme;
  className?: string;
  can: (cap: ArrangerCapability) => boolean;
  onClose: () => void;
  emit: (ops: Op[], label: string) => void;
}): JSX.Element | null {
  const { doc, model, instanceId, trackId, theme, can, emit } = props;
  // Kept in sight of the editor (S-269): nudged in, scrolling when taller than the room.
  const boxRef = useRef<HTMLDivElement | null>(null);
  useKeepInView(boxRef, () => boxRef.current?.offsetParent ?? null);
  const inst = model.byId.get(instanceId);
  const track = model.trackById.get(trackId);
  if (!inst || !track) return null;
  const lane = inst.variant.layers[trackId];
  const name = track.name ?? track.id;
  const numberField = (label: string, value: number | undefined, commit: (v: number | null) => void, disabled: boolean) => (
    <label style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
      {label}
      <input
        type="number"
        step="0.25"
        aria-label={label}
        defaultValue={value ?? 0}
        disabled={disabled}
        onBlur={(event) => commit(event.currentTarget.value === '' ? null : Number(event.currentTarget.value))}
        onKeyDown={(event) => event.key === 'Enter' && event.currentTarget.blur()}
        style={{ width: 64, font: 'inherit', background: theme.background, color: theme.textStrong, border: `1px solid ${theme.boundary}` }}
      />
    </label>
  );
  return (
    <div
      ref={boxRef}
      className={props.className}
      data-sas-part="inspector"
      role="dialog"
      aria-label={`${name} in ${inst.label}`}
      style={{ position: 'absolute', right: 8, top: 8, zIndex: 5, width: 220, padding: 8, borderRadius: 4, background: theme.surfaceRaised, color: theme.text, border: `1px solid ${theme.boundary}`, fontSize: 11 }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, color: theme.textStrong }}>
        <strong>
          {name} · {inst.handle}
        </strong>
        <button type="button" aria-label="Close" onClick={props.onClose} style={{ font: 'inherit', cursor: 'pointer' }}>
          ×
        </button>
      </div>
      {/* The lane's defaults (S-381): what a clip without its own fades or gain plays. A clip's own: its handles and menu. */}
      {numberField('Lane fade in (beats)', lane?.fadeInBeats, (v) => emit(fadeOps(doc, instanceId, trackId, { fadeInBeats: v }), `Fade in ${name}`), !can('fade'))}
      {numberField('Lane fade out (beats)', lane?.fadeOutBeats, (v) => emit(fadeOps(doc, instanceId, trackId, { fadeOutBeats: v }), `Fade out ${name}`), !can('fade'))}
      {numberField('Lane gain (dB)', lane?.gainDb, (v) => emit(gainOps(doc, instanceId, trackId, v), `Gain ${name}`), !can('gain'))}
      <label style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
        Phase
        <select
          aria-label="Phase"
          defaultValue={lane?.phase ?? ''}
          disabled={!can('paint')}
          onChange={(event) =>
            emit(phaseOps(doc, instanceId, trackId, (event.currentTarget.value || null) as LayerPhase | null), `Phase ${name}`)
          }
          style={{ font: 'inherit' }}
        >
          <option value="">default</option>
          <option value="host">with the instance</option>
          <option value="run">continue the run</option>
        </select>
      </label>
      <button
        type="button"
        disabled={!lane || !can('paint')}
        onClick={() => {
          emit(clearLayerOps(doc, instanceId, trackId), `Reset ${name} in ${inst.label}`);
          props.onClose();
        }}
        style={{ font: 'inherit', cursor: 'pointer' }}
      >
        Back to defaults
      </button>
    </div>
  );
}

/** The selected treatment's popover: its params (per its type), where it sits, delete. */
function TreatmentInspector(props: {
  doc: ArrangementDoc;
  model: TimelineModel;
  item: TimelineTreatment;
  theme: ArrangerTheme;
  className?: string;
  editable: boolean;
  onClose: () => void;
  emit: (ops: Op[], label: string) => void;
}): JSX.Element | null {
  const { doc, model, item, theme, editable, emit } = props;
  const boxRef = useRef<HTMLDivElement | null>(null);
  useKeepInView(boxRef, () => boxRef.current?.offsetParent ?? null);
  const inst = model.instances[item.instanceIndex];
  const track = model.trackById.get(item.trackId);
  const ref: TreatmentRef = { instanceId: item.instanceId, trackId: item.trackId, treatmentId: item.treatment.id };
  const label = `${item.spec.label} · ${track?.name ?? item.trackId}`;
  const commit = (key: string, value: number | string | null): void =>
    emit(treatmentParamsOps(doc, ref, { [key]: value }), `${item.spec.label}: ${key}`);
  return (
    <div
      ref={boxRef}
      className={props.className}
      data-sas-part="treatment-inspector"
      role="dialog"
      aria-label={label}
      style={{ position: 'absolute', right: 8, top: 8, zIndex: 5, width: 230, padding: 8, borderRadius: 4, background: theme.surfaceRaised, color: theme.text, border: `1px solid ${theme.boundary}`, fontSize: 11 }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4, color: theme.textStrong }}>
        <strong>{label}</strong>
        <button type="button" aria-label="Close" onClick={props.onClose} style={{ font: 'inherit', cursor: 'pointer' }}>
          ×
        </button>
      </div>
      <div style={{ color: theme.textMuted, marginBottom: 6 }}>
        {inst.handle} · bar {item.treatment.bar} · {item.mode === 'replace' ? "replaces the layer's audio" : 'plays on top'}
        {inst.linked ? ' · linked: every copy' : ''}
      </div>
      {Object.entries(item.spec.params).map(([key, spec]) => {
        const current = item.treatment.params?.[key];
        const fallback = treatmentParamDefault(item.treatment.type, key, inst.qpb);
        return (
          <label key={key} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
            {spec.label}
            {spec.kind === 'enum' ? (
              <select
                aria-label={spec.label}
                defaultValue={String(current ?? spec.default)}
                disabled={!editable}
                onChange={(event) => commit(key, event.currentTarget.value)}
                style={{ font: 'inherit' }}
              >
                {spec.values.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="number"
                aria-label={spec.label}
                min={spec.min}
                max={spec.max}
                step={spec.kind === 'int' ? 1 : (spec.step ?? 0.25)}
                defaultValue={current ?? ''}
                placeholder={fallback === null ? 'auto' : String(fallback)}
                disabled={!editable}
                onBlur={(event) => commit(key, event.currentTarget.value === '' ? null : Number(event.currentTarget.value))}
                onKeyDown={(event) => event.key === 'Enter' && event.currentTarget.blur()}
                style={{ width: 64, font: 'inherit', background: theme.background, color: theme.textStrong, border: `1px solid ${theme.boundary}` }}
              />
            )}
          </label>
        );
      })}
      {editable && (
        <button
          type="button"
          onClick={() => {
            emit(deleteTreatmentOps(doc, ref), `Delete ${item.spec.label}`);
            props.onClose();
          }}
          style={{ font: 'inherit', cursor: 'pointer', marginTop: 2 }}
        >
          Delete
        </button>
      )}
    </div>
  );
}

/** Rows drawn dimmed: the arrangement's silent rows plus the host's (S-166). */
function dimmedRows(model: TimelineModel, external: Partial<Record<TrackId, string>> | undefined): ReadonlySet<TrackId> {
  if (!external || Object.keys(external).length === 0) return model.silent;
  const out = new Set(model.silent);
  for (const [id, reason] of Object.entries(external)) if (reason) out.add(id as TrackId);
  return out;
}

/**
 * A row's M and S buttons (S-166, D-071): mute / solo the row across the
 * arrangement, ONE op each. Alt- or Cmd/Ctrl-click S: solo this row alone
 * (the other solos off, one batch). Lit when on.
 */
function TrackToggles(props: {
  trackId: TrackId;
  name: string;
  doc: ArrangementDoc;
  theme: ArrangerTheme;
  enabled: boolean;
  emit: (ops: Op[], label: string) => void;
}): JSX.Element {
  const { trackId, name, doc, theme, enabled, emit } = props;
  const state = doc.trackStates?.[trackId];
  // Solo alone: Alt- or ⌘-click on macOS (a Ctrl-click there is the context menu), Alt- or Ctrl-click elsewhere (S-192).
  const mac = isMacPlatform();
  const muted = state?.muted === true;
  const soloed = state?.soloed === true;
  const button = (on: boolean, colour: string): CSSProperties => ({
    font: 'inherit',
    fontSize: 9,
    fontWeight: 700,
    lineHeight: '12px',
    width: 15,
    height: 14,
    padding: 0,
    flex: 'none',
    borderRadius: 2,
    border: `1px solid ${on ? colour : theme.boundary}`,
    background: on ? colour : 'transparent',
    color: on ? theme.background : theme.textMuted,
    cursor: enabled ? 'pointer' : 'default',
  });
  return (
    <span data-sas-part="track-toggles" style={{ display: 'inline-flex', gap: 2, flex: 'none', flexShrink: 0 }}>
      <button
        type="button"
        data-sas-part="mute"
        aria-label={`Mute ${name}`}
        aria-pressed={muted}
        title={muted ? 'Unmute' : 'Mute'}
        disabled={!enabled}
        onClick={() => emit([{ op: 'set_track_mute', trackId, muted: !muted }], `${muted ? 'Unmute' : 'Mute'} ${name}`)}
        style={button(muted, theme.mute)}
      >
        M
      </button>
      <button
        type="button"
        data-sas-part="solo"
        aria-label={`Solo ${name}`}
        aria-pressed={soloed}
        title={soloed ? 'Unsolo' : `Solo · Alt- or ${mac ? '⌘' : 'Ctrl'}-click: solo this track alone`}
        disabled={!enabled}
        onClick={(event) => {
          if ((event.altKey || (mac ? event.metaKey : event.ctrlKey)) && !soloed) {
            emit(soloAloneOps(doc, trackId), `Solo ${name} alone`);
            return;
          }
          emit([{ op: 'set_track_solo', trackId, soloed: !soloed }], `${soloed ? 'Unsolo' : 'Solo'} ${name}`);
        }}
        style={button(soloed, theme.solo)}
      >
        S
      </button>
    </span>
  );
}

/** A section's hover text, for a finger (the instance menu's header): handle · label · times · bars · meter · id. */
function sectionSummary(inst: TimelineInstance, bpm: number | undefined): string {
  return `${inst.handle} · ${inst.label}${bpm ? ` · ${sectionTimeRange(inst, bpm)}` : ''} · ${inst.lengthBars} bars · ${inst.meter}${inst.linked ? ' · linked' : ''} · ID ${inst.id}`;
}

/** Solo one row alone: every other soloed row unsoloed first, in one batch. */
function soloAloneOps(doc: ArrangementDoc, trackId: TrackId): Op[] {
  const others = Object.entries(doc.trackStates ?? {})
    .filter(([id, s]) => id !== trackId && s.soloed)
    .map(([id]): Op => ({ op: 'set_track_solo', trackId: id as TrackId, soloed: false }));
  return [...others, { op: 'set_track_solo', trackId, soloed: true }];
}

/** The phone's row (S-197, D-087): just a lit M or S when on — the controls are in the track menu. */
function TrackStateBadges(props: { trackId: TrackId; doc: ArrangementDoc; theme: ArrangerTheme }): JSX.Element | null {
  const state = props.doc.trackStates?.[props.trackId];
  if (!state?.muted && !state?.soloed) return null;
  const badge = (colour: string): CSSProperties => ({
    flex: 'none',
    flexShrink: 0,
    fontSize: 10,
    fontWeight: 700,
    lineHeight: '14px',
    padding: '0 4px',
    borderRadius: 3,
    background: colour,
    color: props.theme.background,
  });
  return (
    <span data-sas-part="track-state" style={{ display: 'inline-flex', gap: 2, flex: 'none', flexShrink: 0 }}>
      {state.muted && (
        <span data-sas-part="mute-state" title="Muted" style={badge(props.theme.mute)}>
          M
        </span>
      )}
      {state.soloed && (
        <span data-sas-part="solo-state" title="Soloed" style={badge(props.theme.solo)}>
          S
        </span>
      )}
    </span>
  );
}

/** macOS (Electron and browsers): where ⌘ is the command modifier and a Ctrl-click opens the context menu. */
function isMacPlatform(): boolean {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  return /Mac|iPhone|iPad|iPod/.test(nav?.platform || nav?.userAgent || '');
}

/** A context-menu entry: an action, a submenu, a number field (Custom…), or a separator. */
type MenuEntry =
  | { label: string; run: () => void; disabled?: boolean; title?: string }
  | { label: string; submenu: MenuEntry[] }
  | { label: string; custom: { unit: string; apply: (value: number) => void } }
  | 'separator';

/** A small icon button (the copy ⧉s, S-180). */
const iconButton = (theme: ArrangerTheme): CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 16,
  height: 16,
  padding: 0,
  border: 'none',
  borderRadius: 2,
  background: 'transparent',
  color: theme.textMuted,
  cursor: 'pointer',
});

/** Two overlapping sheets: copy. An icon, so it adds no text to its row. */
/** The ≡ on a row in the phone's "Reorder rows…" (S-284): the whole row is what a finger drags. */
function RowHandle({ theme }: { theme: ArrangerTheme }): JSX.Element {
  return (
    <span data-sas-part="row-handle" aria-hidden style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', color: theme.textMuted, fontSize: 16, lineHeight: 1, pointerEvents: 'none' }}>
      ≡
    </span>
  );
}

function CopyIcon(): JSX.Element {
  return (
    <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true" focusable="false" style={{ display: 'block' }}>
      <rect x="3.5" y="0.5" width="7" height="7" rx="1" fill="none" stroke="currentColor" />
      <path d="M2 3.5H1.5a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1V9" fill="none" stroke="currentColor" />
    </svg>
  );
}

/** A circle struck through: off (a new track, off in the arranged sections). */
function OffInSectionsIcon(): JSX.Element {
  return (
    <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true" focusable="false" style={{ display: 'block' }}>
      <circle cx="5.5" cy="5.5" r="4.5" fill="none" stroke="currentColor" />
      <path d="M2.3 8.7 8.7 2.3" stroke="currentColor" />
    </svg>
  );
}

/** A row's copy button shows while the pointer is on the row (imperative: no render per hover). */
function revealCopy(row: HTMLElement, on: boolean): void {
  const button = row.querySelector<HTMLElement>('[data-sas-part="copy-track-id"]');
  if (button && document.activeElement !== button) button.style.opacity = on ? '1' : '0';
}

const menuPanel = (theme: ArrangerTheme): CSSProperties => ({
  minWidth: 150,
  padding: 4,
  borderRadius: 4,
  background: theme.surfaceRaised,
  border: `1px solid ${theme.boundary}`,
  fontSize: 11,
});
const menuButton = (theme: ArrangerTheme, thumb?: boolean): CSSProperties => ({
  display: 'flex',
  justifyContent: 'space-between',
  gap: 12,
  width: '100%',
  textAlign: 'left',
  font: 'inherit',
  padding: thumb ? '12px 14px' : '3px 8px',
  background: 'transparent',
  color: theme.textStrong,
  border: 'none',
  cursor: 'pointer',
});

/**
 * A context menu (the instance menu, the run menu): actions, submenus that
 * open on hover or click, and "Custom…" fields. Anything pressed outside it
 * closes it.
 */
function ContextMenu(props: {
  part: string;
  label: string;
  /** Selectable text above the items (the track menu's full name and id, S-180). */
  header?: string;
  at: { x: number; y: number };
  theme: ArrangerTheme;
  className?: string;
  items: Array<MenuEntry | false | undefined | null>;
  onClose: () => void;
  /** Opened by a finger (S-197): items sized for a thumb, placed beside the finger instead of under it. */
  thumb?: boolean;
  /** Opened with the keyboard: the first item has the focus, ↑ ↓ Home End walk the items, → and ← go into a submenu and out, and what had the focus gets it back. */
  byKey?: boolean;
}): JSX.Element | null {
  const { theme, onClose } = props;
  const items = tidyEntries(props.items.filter((item): item is MenuEntry => !!item));
  const ref = useRef<HTMLDivElement | null>(null);
  // Always fully in sight (S-269): a mouse's menu opens at the click — above / left of it near the bottom /
  // right edge; a finger's beside the finger (never under it); both inside what can be seen of the editor.
  usePopupAt(ref, props.at, { beside: props.thumb ? THUMB_GAP : undefined });
  // On a narrow page there is no room beside the finger, and the click that a browser sends after the very tap that opened the menu
  // would press what has come up under it. An item is pressed only by a finger that went down in the menu.
  const pressedHere = useRef(false);
  const onClickCapture = (event: React.MouseEvent): void => {
    if (!props.thumb || pressedHere.current || event.detail === 0) return; // 0: a key or a screen reader
    event.preventDefault();
    event.stopPropagation();
  };
  useEffect(() => {
    const away = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || !ref.current?.contains(event.target)) onClose();
    };
    window.addEventListener('pointerdown', away, true);
    return () => window.removeEventListener('pointerdown', away, true);
  }, [onClose]);
  const byKey = props.byKey === true;
  useEffect(() => {
    if (!byKey) return undefined;
    const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const editor = ref.current?.closest<HTMLElement>('[data-sas-part="arranger"]');
    ref.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
    // An item that opened a field gave the focus to that.
    return () => {
      if (document.activeElement && document.activeElement !== document.body) return;
      (from?.isConnected && from !== document.body ? from : editor)?.focus({ preventScroll: true });
    };
  }, [byKey]);
  const onKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.stopPropagation(); // the sections stay chosen
      onClose();
      return;
    }
    const list = (event.target as Element).closest('[role="menu"]');
    const all = [...(list?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])].filter((x) => x.closest('[role="menu"]') === list);
    const at = all.indexOf(event.target as HTMLElement);
    const item = event.target as HTMLElement;
    if (event.key === 'ArrowRight' && item.getAttribute('aria-haspopup') === 'menu') {
      event.preventDefault();
      event.stopPropagation();
      flushSync(() => item.click());
      item.parentElement?.querySelector('[role="menu"]')?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
      return;
    }
    if (event.key === 'ArrowLeft' && list !== ref.current) {
      event.preventDefault();
      event.stopPropagation();
      list?.parentElement?.querySelector('button')?.focus();
      return;
    }
    const to = { ArrowDown: (at + 1) % all.length, ArrowUp: (at - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[event.key];
    if (at < 0 || to === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    all[to].focus();
  };
  if (!items.some((item) => item !== 'separator')) return null;
  return (
    <div
      ref={ref}
      onKeyDown={onKeyDown}
      onPointerDownCapture={() => {
        pressedHere.current = true;
      }}
      onClickCapture={onClickCapture}
      onContextMenu={(event) => event.preventDefault()} // the key that opened it, let go: not the browser's own menu
      className={props.className}
      data-sas-part={props.part}
      role="menu"
      aria-label={props.label}
      style={{ position: 'absolute', left: props.at.x, top: props.at.y, zIndex: 6, ...menuPanel(theme), ...(props.thumb ? { minWidth: 220, fontSize: 15, borderRadius: 12 } : {}) }}
    >
      {props.header && (
        <div
          data-sas-part="menu-header"
          style={{
            padding: props.thumb ? '8px 14px 8px' : '3px 8px 5px',
            marginBottom: 3,
            borderBottom: `1px solid ${theme.boundary}`,
            color: theme.textMuted,
            fontFamily: theme.monoFontFamily,
            fontSize: props.thumb ? 12 : 10,
            userSelect: 'text',
            WebkitUserSelect: 'text',
            cursor: 'text',
            whiteSpace: props.thumb ? 'normal' : 'nowrap',
          }}
        >
          {props.header}
        </div>
      )}
      <MenuList items={items} theme={theme} onClose={onClose} thumb={props.thumb} />
    </div>
  );
}

/** A submenu beside its menu — never over it (S-269b): right of it, else left of it; nudged up near the bottom. */
function Submenu(props: { label: string; theme: ArrangerTheme; children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  useSubmenuPlacement(ref, () => ref.current?.closest('[data-sas-part="arranger"]') ?? null);
  return (
    <div ref={ref} role="menu" aria-label={props.label} style={{ position: 'absolute', left: '100%', top: -5, marginLeft: 2, ...menuPanel(props.theme) }}>
      {props.children}
    </div>
  );
}

/** No separator first, last, or twice in a row. */
function tidyEntries(items: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const item of items) {
    if (item === 'separator' && (out.length === 0 || out[out.length - 1] === 'separator')) continue;
    out.push(item);
  }
  while (out[out.length - 1] === 'separator') out.pop();
  return out;
}

function MenuList(props: { items: MenuEntry[]; theme: ArrangerTheme; onClose: () => void; thumb?: boolean }): JSX.Element {
  const { theme, onClose } = props;
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  // Hover intent (S-269b): passing over a submenu's item on the way down opens nothing; resting on it opens it. An
  // open submenu closes (or gives way) only a beat after the pointer settles elsewhere, so the pointer can reach it —
  // crossing a neighbour on the way doesn't snatch it away. A click opens at once.
  const openRef = useRef<string | null>(null);
  openRef.current = open;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = (): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const later = (ms: number, next: string | null): void => {
    cancel();
    timer.current = setTimeout(() => {
      timer.current = null;
      setOpen(next);
    }, ms);
  };
  useEffect(() => cancel, []);
  /** The pointer is on a submenu's item (or in its submenu). */
  const enterSubmenuItem = (label: string): void => {
    if (openRef.current === label) cancel();
    else later(openRef.current === null ? SUBMENU_OPEN_MS : SUBMENU_CLOSE_MS, label);
  };
  /** The pointer is on a plain item. */
  const enterPlainItem = (): void => {
    if (openRef.current === null) cancel();
    else later(SUBMENU_CLOSE_MS, null);
  };
  return (
    <>
      {props.items.map((item, i) => {
        if (item === 'separator') {
          return <div key={`sep-${i}`} role="separator" style={{ height: 1, margin: '3px 4px', background: theme.boundary }} />;
        }
        if ('submenu' in item) {
          const expanded = open === item.label;
          return (
            <div key={item.label} style={{ position: 'relative' }} onPointerEnter={() => enterSubmenuItem(item.label)}>
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={expanded}
                onClick={() => {
                  cancel();
                  setOpen(item.label);
                }}
                style={menuButton(theme, props.thumb)}
              >
                <span>{item.label}</span>
                <span aria-hidden="true">▸</span>
              </button>
              {expanded && (
                <Submenu label={item.label} theme={theme}>
                  <MenuList items={item.submenu} theme={theme} onClose={onClose} thumb={props.thumb} />
                </Submenu>
              )}
            </div>
          );
        }
        if ('custom' in item) {
          if (editing !== item.label) {
            return (
              <button key={item.label} type="button" role="menuitem" onPointerEnter={enterPlainItem} onClick={() => setEditing(item.label)} style={menuButton(theme, props.thumb)}>
                {item.label}
              </button>
            );
          }
          return <CustomField key={item.label} unit={item.custom.unit} theme={theme} apply={(v) => { onClose(); item.custom.apply(v); }} />;
        }
        return (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            title={item.title}
            onPointerEnter={enterPlainItem}
            onClick={() => {
              onClose();
              item.run();
            }}
            style={{ ...menuButton(theme, props.thumb), ...(item.disabled ? { opacity: 0.45, cursor: 'default' } : {}) }}
          >
            {item.label}
          </button>
        );
      })}
    </>
  );
}

/** The "Custom…" field: a number and Set (Enter sets). */
function CustomField(props: { unit: string; theme: ArrangerTheme; apply: (value: number) => void }): JSX.Element {
  const [text, setText] = useState('');
  const value = Number(text);
  const valid = text.trim() !== '' && Number.isFinite(value) && value > 0;
  return (
    <form
      style={{ display: 'flex', gap: 4, padding: '3px 8px', alignItems: 'center' }}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) props.apply(value);
      }}
    >
      <input
        autoFocus
        type="number"
        min={0}
        step={0.25}
        aria-label={`Custom length (${props.unit})`}
        value={text}
        onChange={(event) => setText(event.target.value)}
        style={{ width: 56, font: 'inherit' }}
      />
      <span style={{ color: props.theme.textMuted }}>{props.unit}</span>
      <button type="submit" disabled={!valid} style={{ font: 'inherit' }}>
        Set
      </button>
    </form>
  );
}

/** "Fade in: 2 bars" — the handle's readout. */
function fadeReadout(model: TimelineModel, run: LaneRun, edge: 'in' | 'out', beats: number): string {
  const qpb = model.instances[run.instanceIndex]?.qpb ?? 4;
  return `Fade ${edge}: ${beats > 0 ? formatFadeLength(beats, qpb) : 'none'}`;
}

/** The run menu's name: the lane, or how many lanes. */
function runMenuLabel(model: TimelineModel, runs: readonly LaneRun[]): string {
  const tracks = [...new Set(runs.map((r) => r.trackId))];
  if (tracks.length === 1) return `${model.trackById.get(tracks[0])?.name ?? tracks[0]} ${runs.length === 1 ? 'run' : `(${runs.length} runs)`}`;
  return `${tracks.length} lanes`;
}
