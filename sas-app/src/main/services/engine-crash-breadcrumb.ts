/**
 * Engine crash breadcrumb reader (Stage 0 — plugin-attributed crash telemetry).
 *
 * When the engine core dies on a fatal signal, a production core writes a per-PID log
 * (`<crash-log dir>/sas-core-crash-<pid>.log`, the profile's `crashLogPath`) containing a backtrace and — when a
 * plugin operation was in flight — a single line:
 *
 *     plugin-op: <op> <plugin>       e.g. "plugin-op: plugin.setRawState u-he Diva"
 *
 * AudioEngineManager reads that line on the crash path and attaches it to `trackEngineCrash`, so the analytics
 * tripwire can distinguish "a plugin took the engine down" from other crashes. This module is deliberately
 * pure/side-effect-light so the parsing is unit-testable. S-880 P10b: the retired C++ engine's
 * `~/Library/Logs/sas-engine-crash-<pid>.log` reader is gone with its profile.
 */

import * as fs from 'fs';

/** Crash logs are small (header + backtrace); never slurp something huge. */
const MAX_CRASH_LOG_READ_BYTES = 256 * 1024;

/**
 * Extract the plugin breadcrumb from crash-log content.
 * The log is opened in append mode by the engine, so a PID that crashed more
 * than once can hold several entries — the LAST breadcrumb wins.
 * Returns e.g. "plugin.setRawState u-he Diva", or null when no plugin
 * operation was in flight.
 */
export function parsePluginBreadcrumb(crashLogContent: string): string | null {
  const matches = crashLogContent.match(/^plugin-op: (.+)$/gm);
  if (!matches || matches.length === 0) {
    return null;
  }
  const last = matches[matches.length - 1];
  const breadcrumb = last.slice('plugin-op: '.length).trim();
  return breadcrumb.length > 0 ? breadcrumb : null;
}

/**
 * S-481: the crash log at a known path (the engine profile's `crashLogPath`, the core's
 * `<crash-log dir>/sas-core-crash-<pid>.log`) and its plugin breadcrumb. Null for a null path or a missing,
 * unreadable or breadcrumb-less log.
 */
export function readCrashBreadcrumbFile(logPath: string | null): string | null {
  if (!logPath) {
    return null;
  }
  try {
    const { size } = fs.statSync(logPath);
    if (size <= MAX_CRASH_LOG_READ_BYTES) {
      return parsePluginBreadcrumb(fs.readFileSync(logPath, 'utf8'));
    }
    // Oversized log (shouldn't happen): read only the tail, where the most
    // recent crash entry lives.
    const fd = fs.openSync(logPath, 'r');
    try {
      const buf = Buffer.alloc(MAX_CRASH_LOG_READ_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return parsePluginBreadcrumb(buf.toString('utf8', 0, bytesRead));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}
