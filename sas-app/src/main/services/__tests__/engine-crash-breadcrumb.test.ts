/**
 * Tests for engine-crash-breadcrumb — parsing the "plugin-op: …" line the
 * engine's fatal-signal handler writes into its per-PID crash log (Stage 0,
 * plugin-attributed crash telemetry).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parsePluginBreadcrumb, readCrashBreadcrumbFile } from '../engine-crash-breadcrumb';
import { CORE_PROFILE } from '../engine-profile';

describe('parsePluginBreadcrumb', () => {
  it('returns null for content without a breadcrumb', () => {
    expect(parsePluginBreadcrumb('')).toBeNull();
    expect(
      parsePluginBreadcrumb('==== SAS Audio Engine crash ====\nSignal: SIGSEGV (11)\nBacktrace:\n0 foo\n')
    ).toBeNull();
  });

  it('extracts the op and plugin detail', () => {
    const log = [
      '==== SAS Audio Engine crash ====',
      'Signal: SIGSEGV (11)',
      'PID: 4242',
      'Backtrace:',
      '0   sas-audio-engine    0x0000000102f00000 main + 0',
      'plugin-op: plugin.setRawState u-he Diva',
      '================================',
    ].join('\n');
    expect(parsePluginBreadcrumb(log)).toBe('plugin.setRawState u-he Diva');
  });

  it('takes the LAST breadcrumb when a PID log holds multiple crash entries (append mode)', () => {
    const log = [
      'plugin-op: plugin.load VST3-Surge XT-4e479fad-190e4fbd',
      '================================',
      '==== SAS Audio Engine crash ====',
      'plugin-op: plugin.showEditor Serum',
    ].join('\n');
    expect(parsePluginBreadcrumb(log)).toBe('plugin.showEditor Serum');
  });

  it('only matches the line-anchored form, not mid-line mentions', () => {
    const log = 'Backtrace mentions plugin-op: something inline\n';
    expect(parsePluginBreadcrumb(log)).toBeNull();
  });

  it('returns null for a breadcrumb line with no content', () => {
    expect(parsePluginBreadcrumb('plugin-op:  \n')).toBeNull();
  });
});

describe('readCrashBreadcrumbFile (the core crash log, CORE_PROFILE.crashLogPath)', () => {
  let logDir: string;

  beforeEach(() => {
    logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-crash-breadcrumb-'));
  });

  afterEach(() => {
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  function writeCrashLog(pid: number, content: string): string {
    const logPath = CORE_PROFILE.crashLogPath(pid, { crashLogDir: logDir }) as string;
    fs.writeFileSync(logPath, content, 'utf8');
    return logPath;
  }

  it('returns null for a null path or a missing file', () => {
    expect(readCrashBreadcrumbFile(null)).toBeNull();
    expect(readCrashBreadcrumbFile(CORE_PROFILE.crashLogPath(99999, { crashLogDir: logDir }))).toBeNull();
  });

  it('reads the breadcrumb out of a real crash log', () => {
    const p = writeCrashLog(555, 'Signal: SIGSEGV (11)\nplugin-op: plugin.scan AudioUnit:Synths/aumu,Bad,Vndr\n');
    expect(path.basename(p)).toBe('sas-core-crash-555.log');
    expect(readCrashBreadcrumbFile(p)).toBe('plugin.scan AudioUnit:Synths/aumu,Bad,Vndr');
  });

  it('returns null when the crash log has no plugin operation (non-plugin crash)', () => {
    const p = writeCrashLog(556, 'Signal: SIGABRT (6)\nBacktrace:\n0 frame\n');
    expect(readCrashBreadcrumbFile(p)).toBeNull();
  });
});
