/**
 * SceneCardGlyphBadge — 32x32 Zero-WebGL Static/Cached Glyph Medallion for Scene Cards
 *
 * Mounted on the LEFT side of every Scene Card (and Transition Card) in `VerticalSceneNavigator`
 * so the 5 right-side action buttons (Freeze, WAV Export, Ableton Export, Duplicate, Delete)
 * keep their exact hit targets.
 *
 * Performance guarantee:
 * - Uses `getCachedGlyphBadgeDataUrl` (LRU cached by `glyph.digest`), costing `0.00 ms` per frame
 *   during audio playback and `0` WebGL contexts.
 * - Falls back cleanly to a lightweight deterministic SVG medallion in environments without Canvas2D
 *   (e.g., headless jsdom tests).
 */

import React, { useMemo } from 'react';
import type { CompiledLabGlyph } from './glyph-compiler';
import { getCachedGlyphBadgeDataUrl } from './glyph-renderer';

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
  const cachedDataUrl = useMemo(
    () => getCachedGlyphBadgeDataUrl(glyph, size * 2),
    [glyph, size]
  );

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
      title={tooltip}
      aria-hidden="true"
      className={`w-8 h-8 mr-2.5 flex-shrink-0 rounded-full flex items-center justify-center select-none transition-transform ${
        isActive ? 'ring-1 ring-sas-accent/60 scale-[1.03]' : 'opacity-90'
      }`}
    >
      {cachedDataUrl ? (
        <img
          src={cachedDataUrl}
          alt=""
          width={size}
          height={size}
          className="w-8 h-8 block pointer-events-none"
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
