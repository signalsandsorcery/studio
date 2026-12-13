/**
 * Timing constants used throughout the application
 */

// Retry and delay constants
export const RETRY_DELAYS = {
  BASE: 1000,           // 1 second base delay for retries
  MAX: 30000,           // 30 seconds max delay
  MULTIPLIER: 2         // Exponential backoff multiplier
} as const;

// Timeout constants
export const TIMEOUTS = {
  API_HEALTH_CHECK: 5000,     // 5 seconds for API health checks
  BRIDGE_OPERATION: 10000,    // 10 seconds for bridge operations
  MCP_CONNECTION: 60000,      // 60 seconds for MCP connection (increased for complex operations)
  DEFAULT: 60000              // 60 seconds default timeout
} as const;

// Polling intervals
export const POLLING_INTERVALS = {
  SURGE_STATUS: 60000,        // 60 seconds for Surge status checks
  CONNECTION_CHECK: 5000,     // 5 seconds for connection checks
  HEALTH_CHECK: 10000         // 10 seconds for health checks
} as const;

// Cache durations
export const CACHE_DURATIONS = {
  SYSTEM_STATUS: 5000,        // 5 seconds for system status cache
  TOOL_LIST: 60000,           // 60 seconds for tool list cache
  PROJECT_INFO: 10000         // 10 seconds for project info cache
} as const;

// Limits
export const LIMITS = {
  MAX_RETRY_ATTEMPTS: 3,      // Maximum retry attempts
  MAX_FUNCTION_LINES: 50,     // Maximum lines per function
  MAX_NESTING_LEVEL: 5,       // Maximum nesting level
  HISTORY_SIZE: 100           // Maximum history entries to keep
} as const;

// Validation ranges
export const VALIDATION_RANGES = {
  VOLUME: {
    MIN: -150,                // Minimum volume in dB
    MAX: 12                   // Maximum volume in dB
  },
  TEMPO: {
    MIN: 20,                  // Minimum tempo in BPM
    MAX: 960                  // Maximum tempo in BPM
  },
  LEVENSHTEIN_THRESHOLD: 5   // Maximum distance for similar tool names
} as const;