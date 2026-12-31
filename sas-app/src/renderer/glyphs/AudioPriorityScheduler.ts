/**
 * Hard Audio-Priority Animation Scheduler for Studio / Web Lab Glyphs
 *
 * Guarantees audio playback, recording, track freezing, and rendering ALWAYS
 * have 100% priority over Glyph visuals:
 *   1. Instant 0-FPS Freeze Gate when recording, freezing, bouncing, render-locked, or hidden.
 *   2. 0-FPS On-Demand Paint when transport is stopped (repaints only on discrete composition edits).
 *   3. Capped 24 FPS (30 FPS only when actively orbiting the 240x240 3D inspector).
 *   4. Automatic Frame-Jitter Load-Shedding: if render cost > 2.8ms or main-thread lag > 90ms
 *      occurs across 3 consecutive ticks, steps down to 8 FPS -> static snapshot. Only sound that plays is worth a still
 *      picture: with the transport stopped it goes on at 8 FPS, and comes back when the frames are quick again.
 */

export interface AudioPriorityFlags {
  isPlaying: boolean;
  isInspectorOpen?: boolean;
  isRecording?: boolean;
  isFreezing?: boolean;
  isRendering?: boolean;
  isGenerating?: boolean;
  isDocumentHidden?: boolean;
}

export type GlyphThrottleTier = 'full' | 'low-fps' | 'static';

export class AudioPriorityGlyphGovernor {
  private breachStreak = 0;
  private recoveryStreak = 0;
  private tier: GlyphThrottleTier = 'full';

  /**
   * Returns true when Glyph animation MUST yield completely (0 FPS) so audio/DSP gets 100% of resources.
   */
  public shouldYieldCompletely(flags: AudioPriorityFlags): boolean {
    if (flags.isDocumentHidden) return true;
    if (flags.isRecording || flags.isFreezing || flags.isRendering || flags.isGenerating) {
      return true;
    }
    if (!flags.isPlaying && !flags.isInspectorOpen) {
      return true;
    }
    return this.tier === 'static' && flags.isPlaying;
  }

  /**
   * Target minimum interval in ms between Glyph frames (`Infinity` when yielded).
   */
  public getFrameIntervalMs(flags: AudioPriorityFlags): number {
    if (this.shouldYieldCompletely(flags)) return Number.POSITIVE_INFINITY;
    if (this.tier !== 'full') return 125; // 8 FPS ultra-light fallback under CPU pressure
    return flags.isInspectorOpen ? 33.3 : 41.6; // 30 FPS inspector, 24 FPS docked pill
  }

  /**
   * Records a rendered frame's CPU cost and inter-frame delta to detect main-thread contention.
   */
  public recordFrameSample(renderCostMs: number, frameDeltaMs: number, expectedIntervalMs: number): GlyphThrottleTier {
    const severeJitter = renderCostMs > 2.8 || frameDeltaMs > Math.max(95, expectedIntervalMs * 2.4);
    if (severeJitter) {
      this.breachStreak += 1;
      this.recoveryStreak = 0;
      if (this.breachStreak >= 3) {
        this.tier = this.tier === 'full' ? 'low-fps' : 'static';
        this.breachStreak = 0;
      }
    } else {
      this.breachStreak = Math.max(0, this.breachStreak - 1);
      this.recoveryStreak += 1;
      if (this.recoveryStreak >= 24 && this.tier !== 'full') {
        this.tier = 'full';
        this.recoveryStreak = 0;
      }
    }
    return this.tier;
  }

  public getTier(): GlyphThrottleTier {
    return this.tier;
  }

  public reset(): void {
    this.breachStreak = 0;
    this.recoveryStreak = 0;
    this.tier = 'full';
  }
}
