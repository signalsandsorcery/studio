/**
 * Debug logging configuration
 * Set these to false to mute noisy logs
 */

export const DEBUG_FLAGS = {
  // Track deletion debugging - KEEP THESE ON for your investigation
  TRACK_DELETION: true,
  TRACK_STRUCTURE: true,
  MCP_CALLS: true,

  // Mute these noisy ones
  ORPHANED_TRACKS: false,
  SYNC_STATUS: false,
  TRACK_UPDATES: false,
  SCANNER_EVENTS: false,
  COMPONENT_MOUNT: false,
  PROJECT_UPDATES: false,
  TOOL_EXECUTION: false,
};

/**
 * Conditional logger - only logs if flag is enabled
 */
export function debugLog(flag: keyof typeof DEBUG_FLAGS, ...args: any[]) {
  if (DEBUG_FLAGS[flag]) {
    console.log(...args);
  }
}

export function debugError(flag: keyof typeof DEBUG_FLAGS, ...args: any[]) {
  if (DEBUG_FLAGS[flag]) {
    console.error(...args);
  }
}
