import React from 'react';
import type { MasterLevelsSource } from '../hooks/master-levels-store';
import type { CompiledLabGlyph } from '../glyphs/glyph-compiler';
import { LabSceneGlyphDock } from '../glyphs/LabSceneGlyphDock';

/**
 * Props for the SceneTab component
 */
interface SceneTabProps {
  /** Which deck variant to render */
  variant: 'source' | 'target';
  /** Scene name for source (left deck) */
  sourceSceneName?: string | null;
  /** Scene name for target (right deck) */
  targetSceneName?: string | null;
  /** Test ID prefix for testing */
  testIdPrefix?: string;
  /** Callback when "SELECT A SCENE" CTA is clicked (source variant only) */
  onSelectScene?: () => void;
  /** Whether the active scene has a generated contract */
  hasContract?: boolean;
  /** Callback when "FIRST, CREATE A CHORD PROGRESSION" CTA is clicked (source variant only) */
  onGenerateContract?: () => void;
  /** Short musical context summary (e.g., "D min · 85 BPM") shown after scene name */
  contractSummary?: string;
  /** Original generation prompt (e.g., "Funky Break Beats in Emin") shown under the scene name */
  contractPrompt?: string | null;
  /** Shown while this scene is queued to switch in at the next loop boundary (e.g., "Queued · Playing Scene 1"). */
  queuedBadgeText?: string | null;
  /** Compiled Runepact Glyph for the active scene (docked on the right edge) */
  sceneGlyph?: CompiledLabGlyph | null;
  /** Transport playback state for audio-priority Glyph motion */
  isPlaying?: boolean;
  /** Progress (0..1) within active scene loop */
  playbackProgress?: number;
  /** Live bar index within scene loop */
  livePlaybackBarIndex?: number | null;
  /** Passive master meter source (zero React re-renders, zero FFT) */
  levelSource?: MasterLevelsSource;
  /** True during recording, freezing, bouncing, render-lock, or track generation (instant 0 FPS yield) */
  audioPriorityBlocked?: boolean;
}

/**
 * SceneTab - Displays scene information above the transport bar in each deck.
 *
 * Variants:
 * - source: Left deck - shows "SELECTED SCENE:" label with scene name
 * - target: Right deck - shows "TARGET" label with scene name
 */
export const SceneTab: React.FC<SceneTabProps> = ({
  variant,
  sourceSceneName,
  targetSceneName,
  testIdPrefix = 'scene-tab',
  onSelectScene,
  hasContract,
  onGenerateContract,
  contractSummary,
  contractPrompt,
  queuedBadgeText,
  sceneGlyph,
  isPlaying = false,
  playbackProgress = 0,
  livePlaybackBarIndex = null,
  levelSource,
  audioPriorityBlocked = false,
}) => {
  // Source variant (left deck)
  if (variant === 'source') {
    if (!sourceSceneName) {
      if (!onSelectScene) return null;

      return (
        <div
          className="flex items-center h-8 px-4 bg-sas-panel-alt border-t border-sas-border flex-shrink-0 cursor-pointer group"
          data-testid={`${testIdPrefix}-source-cta`}
          onClick={onSelectScene}
          role="button"
          tabIndex={0}
          onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>): void => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectScene();
            }
          }}
        >
          <span className="text-[10px] uppercase tracking-wider animate-cta-pulse">
            SELECT A SCENE
          </span>
        </div>
      );
    }

    // Scene selected but no contract yet — guide user to generate one
    if (!hasContract && onGenerateContract) {
      return (
        <div
          className={`flex items-center ${sceneGlyph ? 'min-h-[2rem] py-1' : 'h-8'} px-4 bg-sas-panel-alt border-t border-sas-border flex-shrink-0 cursor-pointer group`}
          data-testid={`${testIdPrefix}-source-contract-cta`}
          onClick={onGenerateContract}
          role="button"
          tabIndex={0}
          onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>): void => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onGenerateContract();
            }
          }}
        >
          <span className="text-[10px] uppercase tracking-wider animate-cta-pulse">
            FIRST, CREATE A CHORD PROGRESSION
          </span>
          {sceneGlyph && (
            <LabSceneGlyphDock
              glyph={sceneGlyph}
              isPlaying={isPlaying}
              playbackProgress={playbackProgress}
              livePlaybackBarIndex={livePlaybackBarIndex}
              levelSource={levelSource}
              audioPriorityBlocked={audioPriorityBlocked}
              testIdPrefix={testIdPrefix}
            />
          )}
        </div>
      );
    }

    return (
      <div
        className={`flex items-center min-h-[1.75rem] sm:min-h-[2rem] py-0.5 sm:py-1 px-3 sm:px-4 bg-sas-panel-alt border-t border-sas-border flex-shrink-0${onSelectScene ? ' cursor-pointer group hover:bg-sas-panel' : ''}`}
        data-testid={`${testIdPrefix}-source`}
        onClick={onSelectScene}
        role={onSelectScene ? 'button' : undefined}
        tabIndex={onSelectScene ? 0 : undefined}
        onKeyDown={onSelectScene ? (e: React.KeyboardEvent<HTMLDivElement>): void => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectScene();
          }
        } : undefined}
      >
        <span className="hidden sm:inline text-[10px] text-sas-muted uppercase tracking-wider mr-2 flex-shrink-0">
          SELECTED SCENE:
        </span>
        <div className="flex flex-col min-w-0">
          <div className="flex items-center min-w-0">
            <span className="text-[11px] sm:text-xs text-sas-text font-medium truncate">
              {sourceSceneName}
            </span>
            {queuedBadgeText && (
              <span
                data-testid={`${testIdPrefix}-queued-pill`}
                className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-mono uppercase tracking-wide border border-dashed border-sas-accent text-sas-accent bg-sas-accent/10 animate-pulse flex-shrink-0"
              >
                {queuedBadgeText}
              </span>
            )}
            {contractSummary && (
              <span data-testid={`${testIdPrefix}-contract-summary`} className="text-[10px] text-sas-muted/70 ml-2 flex-shrink-0">
                {contractSummary}
              </span>
            )}
          </div>
          {contractPrompt?.trim() && (
            <span
              data-testid={`${testIdPrefix}-contract-prompt`}
              className="hidden sm:inline text-[10px] text-sas-muted/60 italic truncate"
              title={contractPrompt ?? undefined}
            >
              “{contractPrompt}”
            </span>
          )}
        </div>
        {sceneGlyph && (
          <LabSceneGlyphDock
            glyph={sceneGlyph}
            isPlaying={isPlaying}
            playbackProgress={playbackProgress}
            livePlaybackBarIndex={livePlaybackBarIndex}
            levelSource={levelSource}
            audioPriorityBlocked={audioPriorityBlocked}
            testIdPrefix={testIdPrefix}
          />
        )}
      </div>
    );
  }

  // Target variant (right deck)
  if (variant === 'target') {
    if (!targetSceneName) return null;

    return (
      <div
        className="flex items-center min-h-[2rem] py-1 px-4 bg-sas-panel-alt border-t border-sas-border flex-shrink-0"
        data-testid={`${testIdPrefix}-target`}
      >
        <span className="text-[10px] text-sas-muted uppercase tracking-wider mr-2 flex-shrink-0">
          TARGET
        </span>
        <div className="flex flex-col min-w-0">
          <span className="text-xs text-sas-text font-medium truncate">
            {targetSceneName}
          </span>
          {contractPrompt?.trim() && (
            <span
              data-testid={`${testIdPrefix}-contract-prompt`}
              className="text-[10px] text-sas-muted/60 italic truncate"
              title={contractPrompt ?? undefined}
            >
              “{contractPrompt}”
            </span>
          )}
        </div>
        {sceneGlyph && (
          <LabSceneGlyphDock
            glyph={sceneGlyph}
            isPlaying={isPlaying}
            playbackProgress={playbackProgress}
            livePlaybackBarIndex={livePlaybackBarIndex}
            levelSource={levelSource}
            audioPriorityBlocked={audioPriorityBlocked}
            testIdPrefix={testIdPrefix}
          />
        )}
      </div>
    );
  }

  return null;
};

export default SceneTab;
