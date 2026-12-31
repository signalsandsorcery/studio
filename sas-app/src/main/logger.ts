/**
 * Centralized logging configuration using electron-log
 * Provides file-based logging with rotation and user control
 */

import log from 'electron-log';
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import Store from 'electron-store';
import { getLogsPath } from '../shared/paths';
import { APP_DISPLAY_NAME } from '../shared/constants/app-display-name';

// Create store instance here to avoid circular dependency with main/index.ts
const store = new Store();

// Configure log paths - use consistent path for dev/prod
// (asked for at the first line, not at import: a test run's own folders are set in between)
log.transports.file.resolvePathFn = () => path.join(getLogsPath(), 'main.log');

// Configure log format
log.transports.file.format = '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}';
log.transports.console.format = '[{h}:{i}:{s}.{ms}] [{level}] {text}';

// Configure log levels
log.transports.file.level = 'info';
log.transports.console.level = 'info';

// File rotation — electron-log rotates main.log → main.old.log at maxSize,
// keeping one previous generation (≈20MB total on disk). Note: this is
// size-bounded, NOT time-bounded. Per-session logs are pruned by age
// separately in log-retention.ts.
log.transports.file.maxSize = 10 * 1024 * 1024; // 10MB, then → main.old.log

// Use global to track console override across module re-evaluations
const CONSOLE_OVERRIDE_KEY = '__SAS_CONSOLE_OVERRIDDEN__';

/**
 * Initialize logging system
 * Checks user preference and enables/disables file logging
 */
export function initializeLogging(): void {
  const loggingEnabled = store.get('loggingEnabled', true); // Default enabled

  if (loggingEnabled) {
    enableLogging();
    log.info('='.repeat(80));
    log.info(`${APP_DISPLAY_NAME} v${app.getVersion()} - Logging started`);
    log.info(`Log file: ${log.transports.file.getFile().path}`);
    log.info('='.repeat(80));
  } else {
    disableLogging();
  }
}

/**
 * Enable file logging
 */
export function enableLogging(): void {
  log.transports.file.level = 'info';
  store.set('loggingEnabled', true);

  // Only override console methods once to prevent duplicate logging
  // Use global to survive module re-evaluations
  if ((global as any)[CONSOLE_OVERRIDE_KEY]) {
    return;
  }
  (global as any)[CONSOLE_OVERRIDE_KEY] = true;

  // Disable electron-log's console transport since we're manually handling console output
  // This prevents double-logging (once from our override, once from electron-log)
  log.transports.console.level = false;

  // Override console methods to capture all logs
  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug
  };

  console.log = (...args) => {
    log.info(...args);
    originalConsole.log(...args);
  };

  console.info = (...args) => {
    log.info(...args);
    originalConsole.info(...args);
  };

  console.warn = (...args) => {
    log.warn(...args);
    originalConsole.warn(...args);
  };

  console.error = (...args) => {
    log.error(...args);
    originalConsole.error(...args);
  };

  console.debug = (...args) => {
    log.debug(...args);
    originalConsole.debug(...args);
  };
}

/**
 * Disable file logging (console logging continues)
 */
export function disableLogging(): void {
  log.transports.file.level = false;
  store.set('loggingEnabled', false);
}

/**
 * Get the path to the log file
 */
export function getLogPath(): string {
  return log.transports.file.getFile().path;
}

/**
 * Get the path to the logs directory
 */
export function getLogsDirectory(): string {
  return getLogsPath();
}

/**
 * Check if logging is enabled
 */
export function isLoggingEnabled(): boolean {
  return store.get('loggingEnabled', true) as boolean;
}

/**
 * Clear all log files
 */
export function clearLogs(): void {
  const file = log.transports.file.getFile();
  file.clear();
  // The older half, which the rotation has put aside
  fs.rmSync(path.join(path.dirname(file.path), 'main.old.log'), { force: true });
  log.info('Log files cleared');
}

// Export the log instance for direct use
export { log };
