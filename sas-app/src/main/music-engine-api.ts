/**
 * Music Engine API for Renderer Process
 * Type definitions for the music engine API exposed to the renderer
 */

export interface MusicEngineAPI {
  // Database operations
  backupDatabase: () => Promise<{ success: boolean; path?: string; error?: string }>;
  restoreDatabase: (backupPath: string) => Promise<{ success: boolean; error?: string }>;
  getDatabaseStats: () => Promise<{
    success: boolean;
    stats?: {
      projectCount: number;
      trackCount: number;
      sceneCount: number;
      dbSizeBytes: number;
    };
    error?: string;
  }>;

  // Harmonic Rules Engine
  transposeChord: (
    chord: string,
    semitones: number,
    preferFlats?: boolean
  ) => Promise<{ success: boolean; chord?: string; error?: string }>;
  analyzeProgression: (
    chords: string[],
    key: string
  ) => Promise<{ success: boolean; analysis?: string[]; error?: string }>;
  detectKey: (chords: string[]) => Promise<{ success: boolean; key?: string | null; error?: string }>;
  getDiatonicChords: (key: string) => Promise<{ success: boolean; chords?: string[]; error?: string }>;
  suggestSubstitutions: (
    chord: string,
    key: string
  ) => Promise<{ success: boolean; suggestions?: string[]; error?: string }>;
  generateProgression: (
    key: string,
    length?: number,
    style?: 'pop' | 'jazz' | 'blues'
  ) => Promise<{ success: boolean; progression?: string[]; error?: string }>;
  validateVoiceLeading: (chords: string[]) => Promise<{
    success: boolean;
    valid?: boolean;
    issues?: string[];
    error?: string;
  }>;
  harmonizeMelodyNote: (
    note: string,
    key: string
  ) => Promise<{ success: boolean; chords?: string[]; error?: string }>;
  getScaleNotes: (
    root: string,
    scaleType?: string
  ) => Promise<{ success: boolean; notes?: string[]; error?: string }>;
}

declare global {
  interface Window {
    musicEngine: MusicEngineAPI;
  }
}
