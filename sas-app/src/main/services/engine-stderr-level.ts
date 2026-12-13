/**
 * S-600: the level of an engine's stderr line. Both engines print some ordinary chatter on stderr (the legacy engine's
 * device and plugin-scan lines, a few `sas-core: ...` startup notes) and the app logged every one of them at [error],
 * so a log scan read hundreds of errors in a clean run.
 *
 * Red team (AMEND): stderr is where both engines report what went wrong ("the plugin host died", "the writer thread
 * is gone", "Segmentation fault", "*** Leaked objects detected"), so the default stays ERROR. Only:
 *   - a line on the ALLOWLIST of known benign chatter is info (or warn, for the known stall notices);
 *   - an explicit level token is honoured, but only in brackets (`[warn]`) or as the line's first field after an
 *     optional timestamp (`2026-11-13T20:06:33Z  WARN sas_core: ...`), never a bare word mid-line;
 *   - a word of failure is never info: an error on an untagged line, at least a warning on a lower-tagged one.
 */

export type EngineStderrLevel = 'error' | 'warn' | 'info';

/** Known benign chatter (matched against the trimmed line from its start). */
const INFO_ALLOWLIST: readonly RegExp[] = [
  // The legacy engine and the core's plugin host: devices, settings, the plugin scan
  /^Added (VST3?|AudioUnit|AU|LV2|LADSPA): .*\[\d+(\.\d+)? ?(ms|secs?)\]$/,
  /^Audio block size: \d+\s+Rate: \d+$/,
  /^Settings file: /,
  /^MIDI Input devices scanned in: \d+/,
  /^Creating Default Controllers\.*$/,
  /^Cleaning up temp files\.*$/,
  /^Rebuilding Wave Device List\.*$/,
  /^Updating MIDI I\/O devices$/,
  /^(Default )?Wave (Out|In):( |$)/,
  /^Found MIDI (in|out): /,
  /^Default MIDI (In|Out):( |$)/,
  /^-+ Launched Plugin Scan Process$/,
  // the core's startup and scan notes
  /^sas-core: a plugin load resolved an app id to /,
  /^sas-core: RLIMIT_MEMLOCK soft /,
  /^sas-core: plugin scan \d+: (Started|Finished)\b/,
  /^sas-core: listening on /,
  /^sas-wire: (telemetry|unix socket) (attached|listening|ready)\b/,
  /^sas-core: crash log (at|in|written to) /,
];

/** Known notices worth a warning, not an error (the C++ engine's message-thread stall reports). */
const WARN_ALLOWLIST: readonly RegExp[] = [
  /^\[IPCServer\] Message thread has not drained IPC for \d+ms/,
  /^\[IPCServer\] Message thread recovered after a stall/,
];

const LEVELS = 'error|err|fatal|critical|warn|warning|info|debug|trace';

/** An optional leading timestamp (ISO, `[date time]`, or `HH:MM:SS`). */
const STAMP = String.raw`(?:\[?\d{4}[-/]\d{2}[-/]\d{2}[T ][\d:.,]+Z?\]?\s*|\d{2}:\d{2}:\d{2}[.,\d]*\s+)?`;

/**
 * A bracketed level token at the line's start, after an optional timestamp and any other bracketed prefix fields
 * (`[2026/11/13 20:06:33][tid:1][error] ...`, the core's tracing lines, the legacy tid prefix). Red team NIT: never a
 * bracket later in the line ("write failed [debug]" is not a debug line).
 */
const BRACKET_TAG = new RegExp(String.raw`^${STAMP}(?:\[(?!(?:${LEVELS})\])[^\]]*\]\s*)*\[(${LEVELS})\]`, 'i');

/** A bare level token as the line's first field, after an optional timestamp. */
const LEADING_TAG = new RegExp(String.raw`^${STAMP}(ERROR|FATAL|CRITICAL|WARN|WARNING|INFO|DEBUG|TRACE)\b`);

/** Red team NIT: words of caution that make an allowlisted or info-tagged line at least a warning. */
const CAUTION_WORDS = /\b(timeout|timeouts|timed out|couldn't|not found|missing|hung|stuck|skipped|unreachable)\b/i;

const FAILURE_WORDS =
  /\b(error|errors|fail|failed|failure|fatal|panic|panicked|assert|assertion|exception|abort|aborted|crash|crashed|segfault|segmentation|died|dead|killed|signal|fault|violated|violation|gone|lost|corrupt|corrupted|invalid|mismatch|leak|leaked|leaks|underrun|overrun|overload|overloaded|read-only|refused|denied|cannot|can't|could not|unable)\b/i;

function levelOfTag(tag: string): EngineStderrLevel {
  const t = tag.toLowerCase();
  if (t === 'error' || t === 'err' || t === 'fatal' || t === 'critical') return 'error';
  if (t === 'warn' || t === 'warning') return 'warn';
  return 'info';
}

/** The level of one stderr line: error unless it is known chatter or names a lower level (and no failure word). */
export function engineStderrLevel(line: string): EngineStderrLevel {
  const text = line.trim();
  if (!text) return 'info';
  const failure = FAILURE_WORDS.test(text);
  const m = BRACKET_TAG.exec(text) ?? LEADING_TAG.exec(text);
  if (m) {
    const tagged = levelOfTag(m[1] ?? '');
    // a lower level never hides a word of failure or caution ("INFO ... the write failed"): a warning at least
    return tagged === 'info' && (failure || CAUTION_WORDS.test(text)) ? 'warn' : tagged;
  }
  if (failure) return 'error';
  if (INFO_ALLOWLIST.some((re) => re.test(text))) return CAUTION_WORDS.test(text) ? 'warn' : 'info';
  if (WARN_ALLOWLIST.some((re) => re.test(text))) return 'warn';
  return 'error';
}

/** A stderr chunk as runs of consecutive lines of one level (in order; blank lines dropped). */
export function splitEngineStderr(chunk: string): Array<{ level: EngineStderrLevel; text: string }> {
  const out: Array<{ level: EngineStderrLevel; text: string }> = [];
  for (const raw of chunk.split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const level = engineStderrLevel(line);
    const last = out[out.length - 1];
    if (last && last.level === level) last.text += `\n${line}`;
    else out.push({ level, text: line });
  }
  return out;
}
