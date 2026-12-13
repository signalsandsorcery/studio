/**
 * Engine stdout noise filter.
 *
 * `audio.getInputLevel` polls at 1 Hz forever. In a 4.4-hour `main.log`
 * sample (2026-08-03) it produced 15,855 of ~17,000 lines, churning the
 * 10 MB rotation in about a working day — which meant real generation
 * timings were gone from disk before anyone could look at them. The filter
 * drops those per-call pairs and nothing else.
 */

import { filterEngineChatter as filterAll, takeEngineCallSummary } from '../audio-engine-manager';

/** The pre-S-221 contract, kept as the SAS_ENGINE_CALL_LOG=1 trace mode. */
const filterEngineChatter = (chunk: string): string => filterAll(chunk, { keepCalls: true });

describe('filterEngineChatter', () => {
  it('drops the 1 Hz input-level poll pair', () => {
    const chunk = [
      '[IPCServer] Calling method: audio.getInputLevel',
      '[IPCServer] Method completed: audio.getInputLevel',
    ].join('\n');
    expect(filterEngineChatter(chunk)).toBe('');
  });

  it('drops liveness pings', () => {
    expect(filterEngineChatter('[IPCServer] Calling method: system.ping')).toBe('');
  });

  it('keeps state-carrying method calls', () => {
    const chunk = [
      '[IPCServer] Calling method: midi.writeClip',
      '[IPCServer] Method completed: midi.writeClip',
    ].join('\n');
    expect(filterEngineChatter(chunk)).toBe(chunk);
  });

  it('keeps errors, warnings and lifecycle lines verbatim', () => {
    const chunk = [
      '[IPCServer] Client connected (total: 2)',
      'ERROR: plugin scan failed for Diva',
      '[Engine] Edit loaded',
    ].join('\n');
    expect(filterEngineChatter(chunk)).toBe(chunk);
  });

  it('filters per line inside a mixed chunk', () => {
    const chunk = [
      '[IPCServer] Calling method: audio.getInputLevel',
      '[IPCServer] Calling method: plugin.setState',
      '[IPCServer] Method completed: audio.getInputLevel',
      '[IPCServer] Method completed: plugin.setState',
    ].join('\n');
    expect(filterEngineChatter(chunk)).toBe(
      ['[IPCServer] Calling method: plugin.setState', '[IPCServer] Method completed: plugin.setState'].join('\n')
    );
  });

  it('does not match on a method that merely contains a noisy name', () => {
    const line = '[IPCServer] Calling method: audio.getInputLevelHistory';
    expect(filterEngineChatter(line)).toBe(line);
  });

  it('returns empty for whitespace-only input', () => {
    expect(filterEngineChatter('   \n  \n')).toBe('');
  });
});

describe('S-221 (D-094): per-call lines dropped by default, the rates kept', () => {
  beforeEach(() => {
    takeEngineCallSummary(); // reset the counts
  });

  it('drops every Calling / Completed pair; failures and lifecycle lines pass', () => {
    const chunk = [
      '[IPCServer] Calling method: plugin.list',
      '[IPCServer] Method completed: plugin.list',
      '[IPCServer] Calling method: midi.writeClip',
      '[IPCServer] Method exception: midi.writeClip — bad clip',
      '[IPCServer] Client connected (total: 2)',
    ].join('\n');
    expect(filterAll(chunk)).toBe(['[IPCServer] Method exception: midi.writeClip — bad clip', '[IPCServer] Client connected (total: 2)'].join('\n'));
  });

  it('counts the calls it drops: one summary line, busiest first, then reset', () => {
    filterAll(['[IPCServer] Calling method: plugin.list', '[IPCServer] Method completed: plugin.list'].join('\n'));
    filterAll('[IPCServer] Calling method: plugin.list');
    filterAll('[IPCServer] Calling method: track.list');
    expect(takeEngineCallSummary()).toBe('3 call(s): plugin.list×2, track.list×1');
    expect(takeEngineCallSummary()).toBeNull();
  });

  it('the trace mode keeps state-carrying calls (and still drops the pure polls)', () => {
    const chunk = ['[IPCServer] Calling method: plugin.setState', '[IPCServer] Calling method: system.ping'].join('\n');
    expect(filterAll(chunk, { keepCalls: true })).toBe('[IPCServer] Calling method: plugin.setState');
  });
});
