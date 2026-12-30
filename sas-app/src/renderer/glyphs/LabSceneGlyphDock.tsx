/**
 * LabSceneGlyphDock — Always-Visible Audio-Priority Active-Scene Glyph Dock + 3D Inspector
 *
 * Placement (approved desktop + mobile layout):
 * - Docked on the empty RIGHT side (`ml-auto`) of `SceneTab` ("SELECTED SCENE:" bar right above
 *   the Transport Footer), adding `0px` vertical height and remaining visible even when `Scenes`
 *   is collapsed while composing in Drums / Synths / Bass / Loops.
 * - Desktop (`>= 640px`): `52x52` live 0-WebGL Arcane Puzzle Lock medallion.
 * - Mobile (`< 640px`): `34x34` compact 0-WebGL live medallion on `SceneTab` (leaving the packed
 *   48px mobile transport row untouched).
 * - Click / tap opens a floating `240x240` (`220x220` mobile) drag-to-orbit 3D Inspector popover.
 *
 * Hard Audio-Priority Guarantee:
 * - Zero FFT / AnalyserNode / WebAudio graph nodes. Reads transport `playbackProgress` + passive
 *   `S-296` off-React-state `MasterLevelsSource`.
 * - Instant `0 FPS` yield whenever `audioPriorityBlocked` (recording, track/scene freeze, WAV bounce,
 *   render lock, contract/bulk generation), `document.hidden`, or transport stopped (unless orbiting
 *   the open 3D inspector).
 * - `AudioPriorityGlyphGovernor` enforces 24 FPS docked / 30 FPS inspector cap and auto-sheds to
 *   8 FPS -> 0 FPS static if frame render > 2.8ms or main-thread lag > 95ms.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MASTER_MONITOR_LEVEL_FLOOR_DB } from '../../shared/types/master-monitor.types';
import type { MasterLevelsSource } from '../hooks/master-levels-store';
import { AudioPriorityGlyphGovernor } from './AudioPriorityScheduler';
import type { CompiledLabGlyph } from './glyph-compiler';
import {
  renderLabGlyph3DInspector,
  renderLabGlyphCanvas,
  type GlyphOrbitAngles,
} from './glyph-renderer';

export interface LabSceneGlyphDockProps {
  glyph: CompiledLabGlyph;
  isPlaying?: boolean;
  playbackProgress?: number;
  livePlaybackBarIndex?: number | null;
  levelSource?: MasterLevelsSource;
  /** True during recording, freezing, bouncing, render-lock, or AI generation -> instant 0 FPS yield. */
  audioPriorityBlocked?: boolean;
  testIdPrefix?: string;
}

function dbToNormalizedPulse(leftDb: number, rightDb: number, active: boolean): number {
  if (!active) return 0;
  const peak = Math.max(leftDb, rightDb);
  if (!Number.isFinite(peak) || peak <= MASTER_MONITOR_LEVEL_FLOOR_DB) return 0;
  return Math.max(0, Math.min(1, (peak + 48) / 48));
}

export const LabSceneGlyphDock: React.FC<LabSceneGlyphDockProps> = ({
  glyph,
  isPlaying = false,
  playbackProgress = 0,
  livePlaybackBarIndex = null,
  levelSource,
  audioPriorityBlocked = false,
  testIdPrefix = 'scene-tab',
}) => {
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [docHidden, setDocHidden] = useState<boolean>(
    typeof document !== 'undefined' ? Boolean(document.hidden) : false
  );

  // Debounce rapid composition edits by 220ms while playing so slider drags never spam geometry redraws
  const [displayedGlyph, setDisplayedGlyph] = useState<CompiledLabGlyph>(glyph);
  useEffect(() => {
    if (glyph.digest === displayedGlyph.digest) return undefined;
    if (!isPlaying) {
      setDisplayedGlyph(glyph);
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setDisplayedGlyph(glyph);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [glyph, isPlaying, displayedGlyph.digest]);

  const dockCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inspectorCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const governor = useMemo(() => new AudioPriorityGlyphGovernor(), []);

  // Latest motion values stored in refs so RAF never triggers React state commits
  const progressRef = useRef<number>(playbackProgress);
  const barIndexRef = useRef<number | null>(livePlaybackBarIndex);
  const pulseRef = useRef<number>(0);
  progressRef.current = playbackProgress;
  barIndexRef.current = livePlaybackBarIndex;

  // Drag-to-orbit angles for the 3D Inspector
  const orbitRef = useRef<GlyphOrbitAngles>({ pitch: -0.34, yaw: 0.38 });
  const dragStateRef = useRef<{ active: boolean; lastX: number; lastY: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
  });

  // Subscribe passively to S-296 lock-free levelSource (zero React re-renders!)
  useEffect(() => {
    if (!levelSource) {
      pulseRef.current = 0;
      return undefined;
    }
    const initial = levelSource.get();
    pulseRef.current = dbToNormalizedPulse(initial.leftDb, initial.rightDb, initial.active);
    return levelSource.subscribe((levels) => {
      pulseRef.current = dbToNormalizedPulse(levels.leftDb, levels.rightDb, levels.active);
    });
  }, [levelSource]);

  // Visibility observer: hidden window yields 100% of CPU immediately
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVis = (): void => setDocHidden(Boolean(document.hidden));
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Close 3D inspector on Escape or outside pointer down
  useEffect(() => {
    if (!inspectorOpen) return undefined;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setInspectorOpen(false);
      }
    };
    const onPointerDown = (e: MouseEvent): void => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setInspectorOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [inspectorOpen]);

  const paintStaticSnapshot = useCallback((): void => {
    const motion = {
      isPlaying: isPlaying && !audioPriorityBlocked,
      progress: progressRef.current,
      barIndex: barIndexRef.current,
      audioPulse: pulseRef.current,
    };
    renderLabGlyphCanvas(dockCanvasRef.current, displayedGlyph, motion);
    if (inspectorOpen) {
      renderLabGlyph3DInspector(inspectorCanvasRef.current, displayedGlyph, orbitRef.current, motion);
    }
  }, [displayedGlyph, isPlaying, audioPriorityBlocked, inspectorOpen]);

  // Paint one crisp frame whenever the compiled scene recipe changes or inspector opens
  useEffect(() => {
    paintStaticSnapshot();
  }, [paintStaticSnapshot]);

  // Audio-Priority Governed Animation Loop (0 FPS when stopped, hidden, or audio-priority blocked!)
  const priorityFlags = useMemo(
    () => ({
      isPlaying,
      isInspectorOpen: inspectorOpen,
      isRendering: audioPriorityBlocked,
      isDocumentHidden: docHidden,
    }),
    [isPlaying, inspectorOpen, audioPriorityBlocked, docHidden]
  );

  const shouldYield = governor.shouldYieldCompletely(priorityFlags);

  useEffect(() => {
    if (shouldYield) return undefined;

    let rafId = 0;
    let lastFrameAt = 0;

    const tick = (now: number): void => {
      const intervalMs = governor.getFrameIntervalMs(priorityFlags);
      if (!Number.isFinite(intervalMs)) return;

      const delta = lastFrameAt > 0 ? now - lastFrameAt : intervalMs;
      if (lastFrameAt === 0 || delta >= intervalMs) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

        if (inspectorOpen && !dragStateRef.current.active && !audioPriorityBlocked) {
          // Gentle 3D gimbal breathing when inspecting
          orbitRef.current = {
            pitch: -0.32 + Math.sin(now * 0.0009) * 0.10,
            yaw: orbitRef.current.yaw + 0.011,
          };
        }

        const motion = {
          isPlaying,
          progress: progressRef.current,
          barIndex: barIndexRef.current,
          audioPulse: pulseRef.current,
          timeSec: now * 0.001,
        };
        renderLabGlyphCanvas(dockCanvasRef.current, displayedGlyph, motion);
        if (inspectorOpen) {
          renderLabGlyph3DInspector(inspectorCanvasRef.current, displayedGlyph, orbitRef.current, motion);
        }

        const cost = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        const nextTier = governor.recordFrameSample(cost, lastFrameAt > 0 ? delta : intervalMs, intervalMs);
        lastFrameAt = now;
        if (nextTier === 'static') return; // Auto-shed to 0 FPS under sustained CPU pressure
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [shouldYield, governor, priorityFlags, displayedGlyph, isPlaying, inspectorOpen, audioPriorityBlocked]);

  const activeChordSymbol = useMemo((): string => {
    const count = displayedGlyph.chords.length;
    if (count === 0) return '—';
    const idx = isPlaying
      ? (typeof livePlaybackBarIndex === 'number' && livePlaybackBarIndex >= 0
          ? livePlaybackBarIndex % count
          : Math.floor(playbackProgress * count) % count)
      : 0;
    return displayedGlyph.chords[idx]?.symbol ?? displayedGlyph.chords[0].symbol;
  }, [displayedGlyph.chords, isPlaying, livePlaybackBarIndex, playbackProgress]);

  const leyAccent = `hsl(${displayedGlyph.hueDeg}, 88%, 64%)`;

  return (
    <div
      ref={containerRef}
      data-testid={`${testIdPrefix}-glyph-dock`}
      data-audio-yielded={shouldYield ? 'true' : 'false'}
      data-glyph-kind={displayedGlyph.kind}
      className="ml-auto pl-2 flex items-center flex-shrink-0 relative"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        data-testid={`${testIdPrefix}-glyph-dock-btn`}
        aria-label={`Inspect ${displayedGlyph.label} 3D Glyph (${displayedGlyph.camelotCode}, ${displayedGlyph.timeSignature})`}
        aria-expanded={inspectorOpen}
        title={`${displayedGlyph.label} • Camelot ${displayedGlyph.camelotCode} • ${displayedGlyph.timeSignature} • Click for 3D Glyph`}
        onClick={(e) => {
          e.stopPropagation();
          setInspectorOpen((open) => !open);
        }}
        className={`w-9 h-9 sm:w-[52px] sm:h-[52px] rounded-full flex items-center justify-center bg-sas-bg/70 border transition-colors focus:outline-none focus:ring-1 focus:ring-sas-accent ${
          inspectorOpen
            ? 'border-sas-accent shadow-sm'
            : 'border-sas-border/80 hover:border-sas-accent/70'
        }`}
      >
        <canvas
          ref={dockCanvasRef}
          width={104}
          height={104}
          data-testid={`${testIdPrefix}-glyph-dock-canvas`}
          className="w-8 h-8 sm:w-[48px] sm:h-[48px] block pointer-events-none"
        />
      </button>

      {/* Floating Click-to-Open 3D Arcane Puzzle Lock Inspector (220px mobile / 240px desktop) */}
      {inspectorOpen && (
        <div
          role="dialog"
          aria-label={`${displayedGlyph.label} 3D Glyph Inspector`}
          data-testid={`${testIdPrefix}-glyph-inspector`}
          className="absolute bottom-full right-0 mb-2 z-50 w-[236px] sm:w-[256px] p-2.5 rounded-md bg-sas-panel border border-sas-border shadow-xl text-sas-text select-none"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <div className="min-w-0">
              <div className="text-[11px] font-semibold truncate text-sas-text">
                {displayedGlyph.label}
              </div>
              <div className="text-[9px] uppercase tracking-wider text-sas-muted">
                {displayedGlyph.kind === 'transition'
                  ? `Transition Glyph · ${displayedGlyph.transitionKind}`
                  : '3D Arcane Puzzle Lock · Drag to Orbit'}
              </div>
            </div>
            <button
              type="button"
              data-testid={`${testIdPrefix}-glyph-inspector-close`}
              aria-label="Close 3D Glyph Inspector"
              onClick={() => setInspectorOpen(false)}
              className="px-1.5 py-0.5 text-xs text-sas-muted hover:text-sas-text rounded hover:bg-sas-panel-alt"
            >
              ✕
            </button>
          </div>

          <div className="flex items-center justify-center rounded bg-sas-bg/90 border border-sas-border/60 overflow-hidden">
            <canvas
              ref={inspectorCanvasRef}
              width={240}
              height={240}
              data-testid={`${testIdPrefix}-glyph-inspector-canvas`}
              className="w-[220px] h-[220px] sm:w-[240px] sm:h-[240px] cursor-grab active:cursor-grabbing touch-none"
              onPointerDown={(e) => {
                dragStateRef.current = { active: true, lastX: e.clientX, lastY: e.clientY };
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // Ignore in synthetic test events
                }
              }}
              onPointerMove={(e) => {
                if (!dragStateRef.current.active) return;
                const dx = e.clientX - dragStateRef.current.lastX;
                const dy = e.clientY - dragStateRef.current.lastY;
                dragStateRef.current.lastX = e.clientX;
                dragStateRef.current.lastY = e.clientY;
                orbitRef.current = {
                  yaw: orbitRef.current.yaw + dx * 0.012,
                  pitch: Math.max(-1.25, Math.min(1.25, orbitRef.current.pitch + dy * 0.012)),
                };
                paintStaticSnapshot();
              }}
              onPointerUp={() => {
                dragStateRef.current.active = false;
              }}
              onPointerCancel={() => {
                dragStateRef.current.active = false;
              }}
            />
          </div>

          {/* Semantic Glyph Decode Strip */}
          <div className="mt-2 grid grid-cols-2 gap-1 text-[10px]">
            <div className="px-1.5 py-1 rounded bg-sas-panel-alt border border-sas-border/60 truncate">
              <span className="text-sas-muted">Key: </span>
              <span className="font-semibold" style={{ color: leyAccent }}>
                {displayedGlyph.camelotCode} {displayedGlyph.isMajor ? 'Maj' : 'Min'}
              </span>
            </div>
            <div className="px-1.5 py-1 rounded bg-sas-panel-alt border border-sas-border/60 truncate">
              <span className="text-sas-muted">Meter: </span>
              <span className="font-semibold text-sas-text">{displayedGlyph.timeSignature}</span>
            </div>
            <div className="px-1.5 py-1 rounded bg-sas-panel-alt border border-sas-border/60 truncate">
              <span className="text-sas-muted">Chord: </span>
              <span className="font-semibold text-sas-text">{activeChordSymbol}</span>
            </div>
            <div className="px-1.5 py-1 rounded bg-sas-panel-alt border border-sas-border/60 truncate">
              <span className="text-sas-muted">Layers: </span>
              <span className="font-semibold text-sas-text">
                {displayedGlyph.parts.length} · {Math.round(displayedGlyph.intensity * 100)}%
              </span>
            </div>
          </div>

          {audioPriorityBlocked && (
            <div
              data-testid={`${testIdPrefix}-glyph-audio-priority-badge`}
              className="mt-1.5 px-2 py-0.5 rounded bg-sas-accent/10 border border-sas-accent/30 text-[9px] text-sas-accent uppercase tracking-wider text-center"
            >
              Audio Priority Active · Animation Yielded
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default LabSceneGlyphDock;
