/**
 * SceneCardGlyphBadge — 32x32 Zero-Persistent-WebGL 3D PBR Glyph Medallion for Scene Cards
 *
 * Mounted on the LEFT side of every Scene Card (and Transition Card) in `VerticalSceneNavigator`
 * so the 5 right-side action buttons (Freeze, WAV Export, Ableton Export, Duplicate, Delete)
 * keep their exact hit targets.
 *
 * Visual & Performance Guarantee:
 * - In real browsers, bakes the exact Three.js 3D PBR Arcane Puzzle Lock + Fresnel Sphere +
 *   Golden Focus Halo via `requestThreeGlyphDataUrl` (shared offscreen WebGL2 baker that
 *   auto-disposes after 400ms idle -> `0` persistent WebGL contexts and `0.00 ms` per frame
 *   during DAW playback), identical 1:1 to Minstrel's Song Card and 3D Cluster Stage Glyphs!
 * - In headless `jsdom` unit tests, falls back cleanly to `getCachedGlyphBadgeDataUrl` / SVG.
 */

import React, { useEffect, useMemo, useState } from 'react';
import type { CompiledLabGlyph } from './glyph-compiler';
import { getCachedGlyphBadgeDataUrl } from './glyph-renderer';
import {
  areThreeGlyphsHeld,
  canUseThreeGlyphEngine,
  getThreeGlyphDataUrlCached,
  requestThreeGlyphDataUrl,
} from './three-glyph-bridge';

export interface SceneCardGlyphBadgeProps {
  glyph: CompiledLabGlyph;
  size?: number;
  isActive?: boolean;
  testId?: string;
}

export const SceneCardGlyphBadge: React.FC<SceneCardGlyphBadgeProps> = React.memo(({
  glyph,
  size = 32,
  isActive = false,
  testId,
}) => {
  const useThree = canUseThreeGlyphEngine();
  const bakePx = Math.max(128, size * 3);

  const [threeUrl, setThreeUrl] = useState<string | null>(() =>
    useThree ? getThreeGlyphDataUrlCached(glyph, bakePx) : null
  );

  useEffect(() => {
    if (!useThree) return undefined;
    const immediate = getThreeGlyphDataUrlCached(glyph, bakePx);
    if (immediate) {
      setThreeUrl(immediate);
      return undefined;
    }
    if (areThreeGlyphsHeld()) setThreeUrl(null); // not the glyph from before for as long as the sound plays
    const unwanted = new AbortController();
    void requestThreeGlyphDataUrl(glyph, bakePx, unwanted.signal).then((url) => {
      if (!unwanted.signal.aborted && url) {
        setThreeUrl(url);
      }
    });
    return () => unwanted.abort();
  }, [useThree, glyph, bakePx]);

  const fallback2DDataUrl = useMemo(
    () => (threeUrl ? '' : getCachedGlyphBadgeDataUrl(glyph, size * 2)),
    [threeUrl, glyph, size]
  );

  const displayDataUrl = threeUrl || fallback2DDataUrl;
  const leyColor = `hsl(${glyph.hueDeg}, 88%, 62%)`;
  const secondaryColor = `hsl(${glyph.secondaryHueDeg}, 88%, 62%)`;
  const tooltip = glyph.kind === 'transition'
    ? `Transition Glyph (${glyph.transitionKind}) • ${glyph.timeSignature} • ${glyph.bars} bars`
    : `Scene Glyph • Camelot ${glyph.camelotCode} • ${glyph.timeSignature} • ${glyph.parts.length} layer${glyph.parts.length === 1 ? '' : 's'}`;

  return (
    <div
      data-testid={testId}
      data-glyph-kind={glyph.kind}
      data-glyph-camelot={glyph.camelotCode}
      data-glyph-digest={glyph.digest}
      data-glyph-renderer={threeUrl ? 'three-3d' : 'fallback-2d'}
      title={tooltip}
      aria-hidden="true"
      className={`w-8 h-8 mr-2.5 flex-shrink-0 rounded-full flex items-center justify-center overflow-hidden select-none transition-transform ${
        isActive ? 'ring-1 ring-sas-accent/60 scale-[1.03]' : 'opacity-90'
      }`}
    >
      {displayDataUrl ? (
        <img
          src={displayDataUrl}
          alt=""
          width={size}
          height={size}
          className="w-8 h-8 block pointer-events-none object-cover rounded-full"
          draggable={false}
        />
      ) : (
        <svg
          width={size}
          height={size}
          viewBox="0 0 32 32"
          className="w-8 h-8 block pointer-events-none"
        >
          <circle cx="16" cy="16" r="14" fill="#141822" stroke="#c69c53" strokeWidth="1.6" />
          <circle
            cx="16"
            cy="16"
            r="10.2"
            fill="none"
            stroke={leyColor}
            strokeWidth="1.4"
            strokeDasharray={glyph.sparseness > 0.55 ? '3 2.5' : undefined}
          />
          {glyph.kind === 'transition' ? (
            <path
              d="M 10 16 A 6 6 0 0 1 22 16"
              fill="none"
              stroke={secondaryColor}
              strokeWidth="2"
            />
          ) : null}
          {glyph.isMajor ? (
            <circle cx="16" cy="16" r="3.4" fill={leyColor} stroke="#f0d08a" strokeWidth="0.9" />
          ) : (
            <polygon points="16,11.8 19.4,16 16,20.2 12.6,16" fill={leyColor} stroke="#f0d08a" strokeWidth="0.9" />
          )}
        </svg>
      )}
    </div>
  );
});

SceneCardGlyphBadge.displayName = 'SceneCardGlyphBadge';

export default SceneCardGlyphBadge;
