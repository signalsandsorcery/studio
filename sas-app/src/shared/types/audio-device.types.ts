/**
 * Audio device type definitions for output device selection
 */

/**
 * Represents an audio output device available in the system
 */
export interface AudioDevice {
  /** Unique device identifier (from the engine) */
  id: string;
  /** Human-readable device name */
  name: string;
  /** Whether this is the system default device */
  isDefault: boolean;
  /** Whether the device is currently enabled/active */
  isEnabled: boolean;
}

/**
 * Response from audio.listDevices IPC call
 */
export interface AudioDeviceListResponse {
  devices: AudioDevice[];
}

/**
 * Response from audio.getCurrentDevice IPC call
 */
export interface AudioDeviceCurrentResponse {
  id: string | null;
  name: string | null;
  isDefault?: boolean;
  isEnabled?: boolean;
}

/**
 * Response from audio.setOutputDevice IPC call
 */
export interface AudioDeviceSetResponse {
  success: boolean;
  error?: string;
  device?: {
    id: string;
    name: string;
  };
}

/**
 * Event payload when audio devices change (added/removed/changed)
 * Broadcast from C++ engine via IPC when system audio devices change
 */
export interface AudioDevicesChangedEvent {
  devices: AudioDevice[];
}
