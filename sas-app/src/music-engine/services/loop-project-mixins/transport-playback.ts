import type { LoopProjectServiceCore } from '../loop-project-service';
import { DEBUG_LOOP_PROJECT_SERVICE } from './shared';
import { barsToQn } from '../../../shared/utils/time-signature';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Transport / playback methods (play, stop, togglePlayback, getPlaybackState)
 * for LoopProjectService, extracted as a mixin from loop-project-service.ts
 * (god-file split W8). Reaches shared state + helpers (isMCPAvailable,
 * syncTempoFromEngine) via the protected members on LoopProjectServiceCore.
 */
export function TransportPlaybackMethods<TBase extends GConstructor<LoopProjectServiceCore>>(Base: TBase) {
  return class extends Base {

  /**
   * Start playback
   */
  async play(): Promise<void> {
    if (this.isPlaying) return;

    if (this.isMCPAvailable()) {
      try {
        // CRITICAL: Ensure active scene folder is unmuted (and all others muted) before playback
        // This uses engine's native folder muting which is much more efficient than muting individual tracks
        if (this.currentProject?.activeSceneId && typeof window !== 'undefined' && window.electronAPI?.projectBinding?.switchActiveScene) {
          DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Ensuring active scene folder is unmuted before playback:', this.currentProject.activeSceneId);
          try {
            await window.electronAPI.projectBinding.switchActiveScene(this.currentProject.activeSceneId);
          } catch (error) {
            console.warn('[LoopProjectService] Failed to ensure scene folder muting, continuing with playback:', error);
            // Don't block playback if this fails
          }
        }

        // First, sync tempo from engine to ensure we have the correct BPM
        await this.syncTempoFromEngine();

        // Calculate loop region for exactly 4 bars using the actual engine tempo
        const loopLengthInBeats = barsToQn(4); // 4 bars
        // Formula: (beats * 60) / BPM = seconds
        const loopLengthInSeconds = (loopLengthInBeats * 60) / this.currentProject!.tempo;
        console.log(`[LoopProjectService] Setting loop: ${loopLengthInBeats} beats at ${this.currentProject!.tempo} BPM = ${loopLengthInSeconds} seconds`);

        // Always reset loop markers to ensure they're at the correct position
        // First, set the time selection for the exact 4-bar region
        await this.mcpClient!.callTool('dsl_time_select', {
          start: 0,
          end: loopLengthInSeconds,
        });

        // Force create/update loop markers from the selection
        // This ensures loop points are always at 0 to 4 bars, even if user moved them
        await this.mcpClient!.callTool('dsl_loop_create', {
          loop: {
            start: 0,
            end: loopLengthInSeconds
          },
        });

        // Explicitly enable looping (dsl_loop_create should enable it, but be explicit)
        await this.mcpClient!.callTool('dsl_loop_toggle', {
          enabled: true,
        });

        // Go to beginning of loop
        await this.mcpClient!.callTool('dsl_go_to', {
          position: 0,
        });

        // Start playback
        await this.mcpClient!.callTool('dsl_play', {});

        this.isPlaying = true;
        this.emit('transport-state-changed', true);
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Started playback');
      } catch (error) {
        console.error('[LoopProjectService] Failed to start playback:', error);
        throw error;
      }
    } else {
      // Just update UI state if MCP not available
      this.isPlaying = true;
      this.emit('transport-state-changed', true);
    }
  }

  /**
   * Stop playback
   */
  async stop(): Promise<void> {
    if (!this.isPlaying) return;

    if (this.isMCPAvailable()) {
      try {
        await this.mcpClient!.callTool('dsl_stop', {});

        // Try to disable loop mode when stopping, but don't fail if it errors
        try {
          await this.mcpClient!.callTool('dsl_loop_toggle', {
            enabled: false,
          });
        } catch (toggleError) {
          console.warn('[LoopProjectService] Failed to disable loop mode:', toggleError);
          // Continue anyway - stop is more important than disabling loop
        }

        this.isPlaying = false;
        this.emit('transport-state-changed', false);
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Stopped playback');
      } catch (error) {
        console.error('[LoopProjectService] Failed to stop playback:', error);
        // Try to update state anyway
        this.isPlaying = false;
        this.emit('transport-state-changed', false);
        // Don't throw - we want stop to always update UI state
      }
    } else {
      // Just update UI state if MCP not available
      this.isPlaying = false;
      this.emit('transport-state-changed', false);
    }
  }

  /**
   * Toggle playback
   */
  async togglePlayback(): Promise<void> {
    if (this.isPlaying) {
      await this.stop();
    } else {
      await this.play();
    }
  }

  /**
   * Get current playback state
   */
  getPlaybackState(): boolean {
    return this.isPlaying;
  }
  };
}
