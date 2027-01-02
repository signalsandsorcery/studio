/**
 * LabSceneGlyphDock — Always-Visible Audio-Priority Active-Scene Glyph Dock + Authentic 3D Inspector
 *
 * Placement (approved desktop + mobile layout):
 * - Docked on the empty RIGHT side (`ml-auto`) of `SceneTab` ("SELECTED SCENE:" bar right above
 *   the Transport Footer), adding `0px` vertical height and remaining visible even when `Scenes`
 *   is collapsed while composing in Drums / Synths / Bass / Loops.
 * - Desktop (`>= 640px`): `52x52` (`34x34` mobile) 0-persistent-WebGL Three.js 3D PBR medallion
 *   snapshot matching Minstrel 1:1.
 * - Click / tap opens a floating `240x240` (`220x220` mobile) drag-to-orbit Three.js `GlyphThreeViewport`
 *   3D Inspector popover (immediately disposed when closed or when `audioPriorityBlocked` triggers).
 *
 * Hard Audio-Priority Guarantee:
 * - Zero FFT / AnalyserNode / WebAudio graph nodes. Reads transport `playbackProgress` + passive
 *   off-React-state `MasterLevelsSource`.
 * - `0` persistent WebGL contexts during normal DAW playback, recording, freezing, or bouncing.
 * - Instant `0 FPS` yield whenever `audioPriorityBlocked`, `document.hidden`, or transport stopped
 *   (unless actively inspecting the open 3D Inspector).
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
import {
  areThreeGlyphsHeld,
  canUseThreeGlyphEngine,
  getThreeGlyphDataUrlCached,
  mountThreeGlyphInspector,
  requestThreeGlyphDataUrl,
  type LabInspector3DHandle,
} from './three-glyph-bridge';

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
  const useThree = canUseThreeGlyphEngine();
  const [inspectorOpen, setInspectorOpen] = useState(false);
  /** The live 3D view gives its WebGL context back while there is sound to make; its picture stands in. */
  const inspectorYields = audioPriorityBlocked || isPlaying;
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

  // Cached Three.js 3D PBR medallion snapshot for the 0-WebGL docked button (and audio-priority-blocked inspector)
  const [threeDockUrl, setThreeDockUrl] = useState<string | null>(() =>
    useThree ? getThreeGlyphDataUrlCached(displayedGlyph, 144) : null
  );
  const dockImageRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    if (!useThree) return undefined;
    const immediate = getThreeGlyphDataUrlCached(displayedGlyph, 144);
    if (immediate) {
      setThreeDockUrl(immediate);
      return undefined;
    }
    if (areThreeGlyphsHeld()) { // not the glyph from before for as long as the sound plays
      dockImageRef.current = null;
      setThreeDockUrl(null);
    }
    const unwanted = new AbortController();
    void requestThreeGlyphDataUrl(displayedGlyph, 144, unwanted.signal).then((url) => {
      if (!unwanted.signal.aborted && url) {
        setThreeDockUrl(url);
      }
    });
    return () => unwanted.abort();
  }, [useThree, displayedGlyph]);

  const dockCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inspectorCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const inspector3DRef = useRef<LabInspector3DHandle | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dockButtonRef = useRef<HTMLButtonElement | null>(null);
  // A new one with each Play and Stop: what a busy moment before took away is not missing for good.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const governor = useMemo(() => new AudioPriorityGlyphGovernor(), [isPlaying]);

  // Latest motion values stored in refs so RAF never triggers React state commits
  const progressRef = useRef<number>(playbackProgress);
  const barIndexRef = useRef<number | null>(livePlaybackBarIndex);
  const pulseRef = useRef<number>(0);
  progressRef.current = playbackProgress;
  barIndexRef.current = livePlaybackBarIndex;

  // Drag-to-orbit angles for the 2D fallback / jsdom inspector test path
  const orbitRef = useRef<GlyphOrbitAngles>({ pitch: -0.34, yaw: 0.38 });
  const dragStateRef = useRef<{ active: boolean; lastX: number; lastY: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
  });

  // Subscribe passively to lock-free levelSource (zero React re-renders!)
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

  // Its own buttons go with the window: the focus returns to the button that opened it.
  const closeByHand = useCallback((): void => {
    setInspectorOpen(false);
    dockButtonRef.current?.focus();
  }, []);

  // Close 3D inspector on Escape or outside pointer down
  useEffect(() => {
    if (!inspectorOpen) return undefined;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeByHand();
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
  }, [inspectorOpen, closeByHand]);

  // Paint the docked 0-WebGL canvas (draws the Three.js 3D PBR image when ready + subtle live beat halo)
  const paintDockCanvas = useCallback(
    (audioPulse = 0): void => {
      const canvas = dockCanvasRef.current;
      if (!canvas) return;
      if (useThree && dockImageRef.current && dockImageRef.current.complete && dockImageRef.current.naturalWidth > 0) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const w = canvas.width || 104;
          const h = canvas.height || 104;
          ctx.clearRect(0, 0, w, h);
          ctx.save();
          ctx.beginPath();
          ctx.arc(w * 0.5, h * 0.5, Math.min(w, h) * 0.49, 0, Math.PI * 2);
          ctx.closePath();
          ctx.clip();
          ctx.drawImage(dockImageRef.current, 0, 0, w, h);
          if (isPlaying && !audioPriorityBlocked && audioPulse > 0.04) {
            ctx.beginPath();
            ctx.arc(w * 0.5, h * 0.5, Math.min(w, h) * 0.46, 0, Math.PI * 2);
            ctx.strokeStyle = `hsla(${displayedGlyph.hueDeg}, 92%, 68%, ${Math.min(0.85, audioPulse * 0.72).toFixed(3)})`;
            ctx.lineWidth = 2.4;
            ctx.stroke();
          }
          ctx.restore();
          return;
        }
      }
      renderLabGlyphCanvas(canvas, displayedGlyph, {
        isPlaying: isPlaying && !audioPriorityBlocked,
        progress: progressRef.current,
        barIndex: barIndexRef.current,
        audioPulse,
      });
    },
    [useThree, displayedGlyph, isPlaying, audioPriorityBlocked]
  );

  // Decode Three.js 3D PBR data URL into an Image element and repaint docked canvas
  useEffect(() => {
    if (!useThree || !threeDockUrl) return undefined;
    const img = new Image();
    img.onload = () => {
      dockImageRef.current = img;
      paintDockCanvas(pulseRef.current);
    };
    img.src = threeDockUrl;
    return undefined;
  }, [useThree, threeDockUrl, paintDockCanvas]);

  // Mount live Three.js 3D Inspector Viewport ONLY while popover is open & unblocked (instant dispose on close/block!)
  useEffect(() => {
    if (!useThree || !inspectorOpen || inspectorYields) {
      if (inspector3DRef.current) {
        inspector3DRef.current.dispose();
        inspector3DRef.current = null;
      }
      return undefined;
    }
    const canvas = inspectorCanvasRef.current;
    if (!canvas) return undefined;

    let cancelled = false;
    void mountThreeGlyphInspector(canvas, displayedGlyph).then((handle) => {
      if (cancelled || !handle) {
        handle?.dispose();
        return;
      }
      inspector3DRef.current = handle;
      handle.renderFrame({
        isPlaying,
        progress: progressRef.current,
        barIndex: barIndexRef.current,
        audioPulse: pulseRef.current,
        timeSec: (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 0.001,
      });
    });

    return () => {
      cancelled = true;
      if (inspector3DRef.current) {
        inspector3DRef.current.dispose();
        inspector3DRef.current = null;
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useThree, inspectorOpen, inspectorYields]);

  // Hot-swap glyph inside an already-open 3D Inspector without recreating the WebGL2 context
  useEffect(() => {
    if (inspector3DRef.current) {
      inspector3DRef.current.setGlyph(displayedGlyph);
    }
  }, [displayedGlyph]);

  const paintStaticSnapshot = useCallback((): void => {
    paintDockCanvas(pulseRef.current);
    if (inspectorOpen && (!useThree || (inspectorYields && !threeDockUrl))) {
      renderLabGlyph3DInspector(inspectorCanvasRef.current, displayedGlyph, orbitRef.current, {
        isPlaying: isPlaying && !audioPriorityBlocked,
        progress: progressRef.current,
        barIndex: barIndexRef.current,
        audioPulse: pulseRef.current,
      });
    }
  }, [paintDockCanvas, inspectorOpen, inspectorYields, threeDockUrl, useThree, displayedGlyph, isPlaying, audioPriorityBlocked]);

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

        const motion = {
          isPlaying,
          progress: progressRef.current,
          barIndex: barIndexRef.current,
          audioPulse: pulseRef.current,
          timeSec: now * 0.001,
        };

        paintDockCanvas(motion.audioPulse);

        if (inspectorOpen && !audioPriorityBlocked) {
          if (useThree) {
            inspector3DRef.current?.renderFrame(motion);
          } else {
            if (!dragStateRef.current.active) {
              orbitRef.current = {
                pitch: -0.32 + Math.sin(now * 0.0009) * 0.10,
                yaw: orbitRef.current.yaw + 0.011,
              };
            }
            renderLabGlyph3DInspector(inspectorCanvasRef.current, displayedGlyph, orbitRef.current, motion);
          }
        }

        const cost = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        governor.recordFrameSample(cost, lastFrameAt > 0 ? delta : intervalMs, intervalMs);
        lastFrameAt = now;
        if (governor.shouldYieldCompletely(priorityFlags)) return;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [shouldYield, governor, priorityFlags, displayedGlyph, isPlaying, inspectorOpen, audioPriorityBlocked, useThree, paintDockCanvas]);

  const activeChordSymbol = useMemo((): string => {
    const count = displayedGlyph.chords.length;
    if (count === 0) return '—';
    const idx = isPlaying
      ? (typeof livePlaybackBarIndex === 'number' && livePlaybackBarIndex >= 0
          ? livePlaybackBarIndex % count
          : Math.min(count - 1, Math.max(0, Math.round(playbackProgress * count) - 1)))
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
      data-glyph-renderer={useThree && threeDockUrl ? 'three-3d' : 'fallback-2d'}
      className="ml-auto pl-2 flex items-center flex-shrink-0 relative"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <button
        ref={dockButtonRef}
        type="button"
        data-testid={`${testIdPrefix}-glyph-dock-btn`}
        aria-label={`Inspect ${displayedGlyph.label} 3D Glyph (${displayedGlyph.camelotCode}, ${displayedGlyph.timeSignature})`}
        aria-expanded={inspectorOpen}
        title={`${displayedGlyph.label} • Camelot ${displayedGlyph.camelotCode} • ${displayedGlyph.timeSignature} • Click for 3D Glyph`}
        onClick={(e) => {
          e.stopPropagation();
          setInspectorOpen((open) => !open);
        }}
        className={`w-9 h-9 sm:w-[52px] sm:h-[52px] rounded-full flex items-center justify-center overflow-hidden bg-sas-bg/80 border transition-colors focus:outline-none focus:ring-1 focus:ring-sas-accent ${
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
          className="w-8 h-8 sm:w-[48px] sm:h-[48px] block rounded-full pointer-events-none"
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
              onClick={closeByHand}
              className="px-1.5 py-0.5 text-xs text-sas-muted hover:text-sas-text rounded hover:bg-sas-panel-alt"
            >
              ✕
            </button>
          </div>

          <div className="flex items-center justify-center rounded bg-[#070a10] border border-sas-border/60 overflow-hidden">
            {useThree && inspectorYields && threeDockUrl ? (
              <img
                src={threeDockUrl}
                alt=""
                width={240}
                height={240}
                data-testid={`${testIdPrefix}-glyph-inspector-canvas`}
                className="w-[220px] h-[220px] sm:w-[240px] sm:h-[240px] object-contain pointer-events-none"
              />
            ) : (
              <canvas
                key={inspectorYields ? 'still' : 'live'} // a context that was given back does not return on the same canvas
                ref={inspectorCanvasRef}
                width={240}
                height={240}
                data-testid={`${testIdPrefix}-glyph-inspector-canvas`}
                className="w-[220px] h-[220px] sm:w-[240px] sm:h-[240px] cursor-grab active:cursor-grabbing touch-none"
                onPointerDown={
                  useThree
                    ? undefined
                    : (e) => {
                        dragStateRef.current = { active: true, lastX: e.clientX, lastY: e.clientY };
                        try {
                          e.currentTarget.setPointerCapture(e.pointerId);
                        } catch {
                          // Ignore in synthetic test events
                        }
                      }
                }
                onPointerMove={
                  useThree
                    ? undefined
                    : (e) => {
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
                      }
                }
                onPointerUp={
                  useThree
                    ? undefined
                    : () => {
                        dragStateRef.current.active = false;
                      }
                }
                onPointerCancel={
                  useThree
                    ? undefined
                    : () => {
                        dragStateRef.current.active = false;
                      }
                }
              />
            )}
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
