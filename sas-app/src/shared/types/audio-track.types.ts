/**
 * Types for Audio Track feature
 * Audio tracks are used to hold generated audio textures in the engine
 */

/**
 * Engine track binding information for audio tracks
 */
export interface AudioTrackEngineBinding {
  trackIndex: number;
  trackGuid: string | null;
  trackName: string;
  itemGuid?: string;
}

/**
 * Audio file paths for generated audio
 */
export interface AudioTrackFile {
  rawFilePath?: string;
  processedFilePath?: string;
  fileName?: string;
}

/**
 * UI state for audio tracks
 */
export interface AudioTrackUI {
  color: string;
  muted: boolean;
  soloed: boolean;
  volume: number;
  generating: boolean;
  error?: string;
}

/**
 * Audio track model
 * Represents a track that holds generated audio textures
 */
export interface AudioTrack {
  id: string;
  sceneId?: string;
  parentFolderGuid?: string;

  /** User prompt/description for audio generation */
  description: string;

  /** Engine track binding */
  engineTrack?: AudioTrackEngineBinding;

  /** Generated audio file paths */
  audioFile?: AudioTrackFile;

  /** UI state */
  ui: AudioTrackUI;

  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Audio track database row representation
 */
export interface AudioTrackRow {
  id: string;
  project_id: string;
  scene_id: string | null;
  engine_track_id: string | null;
  track_index: number | null;
  display_name: string;
  description: string | null;
  binding_status: 'bound' | 'orphaned' | 'deleted';
  parent_folder_guid: string | null;
  raw_file_path: string | null;
  processed_file_path: string | null;
  color: string | null;
  muted: number;
  soloed: number; // Migration 015: Audio track solo persistence
  volume: number | null;
  created_at: string;
  updated_at: string;
}

/**
 * Factory function to create a new audio track
 */
export function createAudioTrack(description: string, color: string): AudioTrack {
  return {
    id: crypto.randomUUID(),
    description,
    ui: {
      color,
      muted: false,
      soloed: false,
      volume: 0.75,
      generating: false,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}
