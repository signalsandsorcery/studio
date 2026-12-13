/**
 * S-458 S-5 / R-3: a failed or partial track load reaches the user as one warning toast, only for
 * problems new since that scene's previous load; and every LoopWorkstation load site reports.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import {
  _resetTrackLoadReportsForTesting,
  reportTrackLoadResult,
  trackLoadProblems,
  trackLoadToastOptions,
} from '../audio-track-load-report';

describe('trackLoadProblems', () => {
  it('a clean, skipped or deferred load has none', () => {
    expect(trackLoadProblems({ success: true }, 'audio')).toEqual([]);
    expect(trackLoadProblems({ success: true, skipped: true, errors: ['x'] }, 'audio')).toEqual([]);
    expect(trackLoadProblems({ success: true, deferred: true, errors: ['x'] }, 'synth')).toEqual([]);
    expect(trackLoadProblems(undefined, 'audio')).toEqual([]);
  });

  it('a failed audio load names its error; "Audio file missing" lines are left to track:file-missing', () => {
    expect(
      trackLoadProblems(
        { success: false, error: 'Engine track list unreadable: timeout', errors: ['Audio file missing for X: /a.wav'] },
        'audio'
      )
    ).toEqual(['Engine track list unreadable: timeout']);
  });

  it('from a synth result only the audio-clip lines are taken', () => {
    expect(
      trackLoadProblems(
        {
          success: true,
          errors: ['Failed to create track Bass: x', 'Audio clip did not load on Vox: busy', 'Audio file missing for Y: /b.wav'],
        },
        'synth'
      )
    ).toEqual(['Audio clip did not load on Vox: busy']);
  });
});

describe('trackLoadToastOptions', () => {
  it('lists up to three problems and counts the rest', () => {
    expect(trackLoadToastOptions([], false)).toBeNull();
    expect(trackLoadToastOptions(['a', 'b', 'c', 'd', 'e'], false)).toMatchObject({
      type: 'warning',
      title: 'Some audio tracks did not load fully',
      message: 'a\nb\nc\n…and 2 more',
    });
    expect(trackLoadToastOptions(['a'], true)?.title).toBe('Audio tracks did not load');
  });
});

describe('reportTrackLoadResult', () => {
  const w = window as unknown as { showToast?: unknown };
  let show: jest.Mock;
  beforeEach(() => {
    _resetTrackLoadReportsForTesting();
    show = jest.fn();
    w.showToast = show;
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    delete w.showToast;
  });

  const partial = { success: true, errors: ['Audio clip did not load on Vox: busy'] };

  it('a standing problem is toasted once, not on every later load of the scene', () => {
    reportTrackLoadResult(partial, 'audio', 'scene-1', 'scene load');
    reportTrackLoadResult(partial, 'audio', 'scene-1', 'undo resync');
    reportTrackLoadResult(partial, 'audio', 'scene-1', 'scene load');

    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0][0]).toMatchObject({ type: 'warning', message: 'Audio clip did not load on Vox: busy' });
  });

  it('a new problem is toasted on its own; one that cleared and came back is toasted again', () => {
    reportTrackLoadResult(partial, 'audio', 'scene-1', 'scene load');
    reportTrackLoadResult(
      { success: true, errors: ['Audio clip did not load on Vox: busy', 'Audio clip did not load on Bass: busy'] },
      'audio',
      'scene-1',
      'scene load'
    );
    expect(show).toHaveBeenCalledTimes(2);
    expect(show.mock.calls[1][0]).toMatchObject({ message: 'Audio clip did not load on Bass: busy' });

    reportTrackLoadResult({ success: true }, 'audio', 'scene-1', 'scene load');
    reportTrackLoadResult(partial, 'audio', 'scene-1', 'scene load');
    expect(show).toHaveBeenCalledTimes(3);
  });

  it('scenes and load kinds are tracked separately', () => {
    reportTrackLoadResult(partial, 'audio', 'scene-1', 'scene load');
    reportTrackLoadResult(partial, 'audio', 'scene-2', 'scene load');
    reportTrackLoadResult(partial, 'synth', 'scene-1', 'synth load');
    expect(show).toHaveBeenCalledTimes(3);
  });

  it('only file-missing lines: no toast', () => {
    reportTrackLoadResult({ success: true, errors: ['Audio file missing for X: /a.wav'] }, 'audio', 's', 'scene load');
    expect(show).not.toHaveBeenCalled();
  });

  it('no toast hook (before the provider mounts) is not an error', () => {
    delete w.showToast;
    expect(() => reportTrackLoadResult({ success: false, error: 'x' }, 'audio', 's', 'initial load')).not.toThrow();
  });
});

describe('LoopWorkstation wiring', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../components/LoopWorkstation.tsx'), 'utf8');
  const lines = source.split('\n');

  it('each of the four audio-track loads reports its result within the next lines', () => {
    const sites = lines
      .map((l, i) => ({ l, i }))
      .filter(({ l }) => /audioTrack\??\.loadToEngine\??\.?\(/.test(l));
    expect(sites).toHaveLength(4);
    for (const { i } of sites) {
      const next = lines.slice(i, i + 3).join('\n');
      expect(next).toMatch(/reportTrackLoadResult\(.*'audio'/);
    }
  });

  it('the synth load reports once per engine load, inside the single-flight', () => {
    expect(source).toMatch(/reportTrackLoadResult\(r, 'synth', id, 'synth load'\)/);
    expect(source).toMatch(/runFresh\(sceneId, reported\(sceneId\)\)/);
    expect(source).toMatch(/\.run\(sceneId, reported\(sceneId\)\)/);
    expect(source).toMatch(/if \(!sceneId\) return reported\(undefined\)\(\);/);
  });
});
