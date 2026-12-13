/**
 * @jest-environment node
 *
 * S-392 + mgmt's provisional ruling (nine classes): `read_local` (the user's files outside the project, incl. library
 * imports) and `capture` (mic / input). The headless env understands them, the tools that read outside the project
 * carry `read_local` in the manifest, and the mic probe asks under `capture` on its own request only.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { CONSENT_CLASSES } from '../../../shared/types/tool-registry.types';
import { ConsentLedger, parseHeadlessConsent } from '../consent-ledger';
import { LOCAL_OWNER_ACTOR } from '../../../shared/types/actor';

const TOOLS_DIR = path.resolve(__dirname, '../../tools');

/** The `consentClass` declared on a named tool literal (static read: no tool module is loaded). */
function declaredClass(file: string, toolName: string | RegExp): string | undefined {
  const src = fs.readFileSync(path.join(TOOLS_DIR, file), 'utf8');
  const start = typeof toolName === 'string' ? src.indexOf(`name: '${toolName}',`) : src.search(toolName);
  expect(start).toBeGreaterThanOrEqual(0);
  const window = src.slice(start, start + 600);
  const m = /consentClass: '([a-z_]+)'/.exec(window);
  return m ? m[1] : undefined;
}

describe('nine consent classes (S-392, mgmt ruling)', () => {
  afterEach(() => {
    ConsentLedger.resetForTests();
  });

  it('the class list is the seven defaults + read_local + capture', () => {
    expect(CONSENT_CLASSES).toEqual(['download', 'install', 'paid', 'destructive', 'shell', 'screen', 'web', 'read_local', 'capture']);
  });

  it('SAS_HEADLESS_CONSENT understands the new classes', () => {
    const p = parseHeadlessConsent('allow:read_local;deny:capture');
    expect([...p.allow]).toEqual(['read_local']);
    expect([...p.deny]).toEqual(['capture']);
  });

  it('the ledger decides them like any class: env deny → deny, nothing → ask (today\'s modal)', () => {
    const ledger = ConsentLedger.resetForTests();
    expect(ledger.decide({ consentClass: 'read_local', actor: LOCAL_OWNER_ACTOR, env: {} }).decision).toBe('ask');
    expect(ledger.decide({ consentClass: 'capture', actor: LOCAL_OWNER_ACTOR, env: { SAS_HEADLESS_CONSENT: 'deny:capture' } }).decision).toBe('deny');
    expect(ledger.decide({ consentClass: 'read_local', actor: LOCAL_OWNER_ACTOR, env: { SAS_HEADLESS_CONSENT: 'allow:read_local' } }).decision).toBe('allow');
  });

  it.each([
    ['fs-tools.ts', 'fs_list_directory'],
    ['fs-tools.ts', 'fs_read_file'],
    ['fs-tools.ts', 'fs_search'],
    ['sample-scan-tools.ts', 'scan_audio_directory'],
    ['sample-scan-tools.ts', 'import_samples_by_criteria'],
    ['user-sample-tools.ts', 'user_sample_scan'],
    ['user-sample-tools.ts', 'user_sample_import'],
    ['audio-analysis-tools.ts', 'sas_analyze_audio'],
  ])('%s %s reads outside the project → read_local', (file, tool) => {
    expect(declaredClass(file, tool)).toBe('read_local');
  });

  it('sas_split_stems (name from a const) → read_local; fs_write_file stays destructive; shell_exec stays shell', () => {
    expect(declaredClass('stem-tools.ts', /export const sas_split_stems: ToolDefinition = \{/)).toBe('read_local');
    expect(declaredClass('fs-tools.ts', 'fs_write_file')).toBe('destructive');
    expect(declaredClass('shell-tools.ts', 'shell_exec')).toBe('shell');
  });

  // S-871 (core route): the mic probe is refused before any capture (core-recording-latency.ts NOT_AVAILABLE), so there
  // is no capture to ask consent for; the manual offset needs none.
  it('input_set_latency carries no tool-level class; its probe is refused before any capture, so it asks no consent', () => {
    expect(declaredClass('recording-tools.ts', 'input_set_latency')).toBeUndefined();
    const src = fs.readFileSync(path.join(TOOLS_DIR, 'recording-tools.ts'), 'utf8');
    expect(src).not.toMatch(/action: 'Probe mic latency'/);
    const core = fs.readFileSync(path.join(TOOLS_DIR, '../services/core-recording-latency.ts'), 'utf8');
    expect(core).toMatch(/if \(probe\) throw new RecordingLatencyError\('NOT_AVAILABLE'/);
  });
});
