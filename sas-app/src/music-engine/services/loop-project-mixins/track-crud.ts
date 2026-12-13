import type { LoopTrack } from '../../models/LoopProject';
import { suggestNextTrack, isArrangementBalanced } from '../multi-track-coordinator';
import type { LoopProjectServiceCore } from '../loop-project-service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Track methods (updateTrackUI, getTrack, reorderTracks, detectStyleFromPrompt,
 * getArrangementSuggestions) for LoopProjectService, extracted as a mixin from
 * loop-project-service.ts (god-file split W8). S-591C: addTrack, updateTrack,
 * copyTrack and removeTrack went with LoopWorkstation's unused track handlers,
 * their only callers.
 */
export function TrackCrudMethods<TBase extends GConstructor<LoopProjectServiceCore>>(Base: TBase) {
  return class extends Base {

  /**
   * Update track UI state
   */
  async updateTrackUI(trackId: string, uiState: Partial<LoopTrack['ui']>): Promise<void> {
    if (!this.currentProject) return;

    const track = this.currentProject.currentLoop.tracks.find(t => t.id === trackId);
    if (!track) return;

    // Update local state only - engine sync is handled by LoopWorkstation's
    // direct IPC calls to window.electronAPI.trackControl.*
    // The MCP/DSL path through the legacy engine bridge is deprecated for track control
    Object.assign(track.ui, uiState);

    // Emit project-updated so LoopWorkstation re-renders with new track state
    // (LoopWorkstation listens for 'project-updated', not 'track-updated')
    this.emit('project-updated', this.currentProject);
    this.scheduleAutoSave();
  }

  /**
   * Get a specific track
   */
  getTrack(trackId: string): LoopTrack | undefined {
    if (!this.currentProject) return undefined;
    return this.currentProject.currentLoop.tracks.find(t => t.id === trackId);
  }

  /**
   * Reorder tracks
   */
  reorderTracks(fromIndex: number, toIndex: number): void {
    if (!this.currentProject) return;

    const tracks = this.currentProject.currentLoop.tracks;
    if (fromIndex < 0 || fromIndex >= tracks.length || toIndex < 0 || toIndex >= tracks.length) {
      return;
    }

    // Remove and reinsert
    const [track] = tracks.splice(fromIndex, 1);
    tracks.splice(toIndex, 0, track);

    // Update indices
    tracks.forEach((t, i) => {
      t.index = i;
    });

    this.currentProject.updatedAt = new Date();
    this.emit('project-updated', this.currentProject);
    this.scheduleAutoSave();
  }

  /**
   * Detect music style from prompt
   */
  private detectStyleFromPrompt(prompt: string): string {
    const lower = prompt.toLowerCase();

    if (lower.includes('electronic') || lower.includes('edm') ||
        lower.includes('techno') || lower.includes('house')) {
      return 'electronic';
    }
    if (lower.includes('jazz') || lower.includes('swing')) {
      return 'jazz';
    }
    if (lower.includes('ambient') || lower.includes('atmospheric')) {
      return 'ambient';
    }

    return 'pop'; // Default
  }

  /**
   * Get track arrangement suggestions
   */
  getArrangementSuggestions(): { nextTrack: string; balance: { balanced: boolean; suggestions: string[] } } {
    if (!this.currentProject) {
      return {
        nextTrack: 'Start with a drum track',
        balance: { balanced: true, suggestions: [] }
      };
    }

    const style = this.detectStyleFromPrompt(
      this.currentProject.currentLoop.tracks[0]?.prompt || ''
    );

    const nextTrack = suggestNextTrack(this.currentProject.currentLoop.tracks, style);
    const balance = isArrangementBalanced(this.currentProject.currentLoop.tracks);

    return { nextTrack, balance };
  }
  };
}
