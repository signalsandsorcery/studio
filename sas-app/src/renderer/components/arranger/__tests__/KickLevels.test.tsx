/**
 * @jest-environment jsdom
 *
 * S-270 (Steve, D-106 / D-107): the arranger's "Normalize kick levels" button — one click applies
 * and says what moved, with Details (D-167: it sets each scene's level — not an arrangement undo step,
 * so no Undo is offered: it would undo an unrelated edit); Details lists every scene with its
 * kick, levels and notes; exclude / the limits re-solve at once; "Hear without" bypasses the scene
 * gains in playback only; a refusal is one plain line.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import type { KickLevelsOutcome } from '../../../../shared/types/kick-levels.types';
import { KickLevelsControl } from '../KickLevels';

const OUTCOME: KickLevelsOutcome = {
  status: 'applied',
  summary: 'Kicks matched across 2 scenes — Verse +4.0, Chorus +1.0 dB.',
  kickTargetLufs: -10,
  overallTargetLufs: -9,
  ceilingDbtp: -1,
  options: { matchOn: 'kick', maxBoostDb: 6, maxCutDb: 12, ceilingDbtp: -1, exclude: [] },
  analysis: 'kp-2',
  pass: 1,
  rows: [
    {
      sceneId: 'verse', name: 'Verse', basis: 'kick', kickLayers: ['Kick', 'Sub'], kickLufs: -14, overallLufs: -13, confidence: 0.9,
      peakDbtp: -6, headroomDb: 5, gainDb: 4, currentGainDb: 4, source: 'kick-match', notes: ['kick from an audio loop'], stale: false,
    },
    {
      sceneId: 'intro', name: 'Intro', basis: 'overall', reason: 'no-kick', kickLayers: [], kickLufs: null, overallLufs: -16,
      confidence: null, peakDbtp: -9, headroomDb: 8, gainDb: 6, currentGainDb: 6, source: 'kick-match', capped: 'boost', residualDb: 1, notes: [], stale: true,
    },
  ],
};

let api: { normalizeKickLevels: jest.Mock; setSceneGain: jest.Mock; setSceneGainsBypassed: jest.Mock };

beforeEach(() => {
  api = {
    normalizeKickLevels: jest.fn(async () => ({ ok: true, data: OUTCOME })),
    setSceneGain: jest.fn(async () => ({ ok: true, data: true })),
    setSceneGainsBypassed: jest.fn(async () => ({ ok: true, data: true })),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: api };
});
afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

async function runOnce(onApplied = jest.fn()): Promise<void> {
  render(<KickLevelsControl onApplied={onApplied} />);
  await act(async () => {
    fireEvent.click(screen.getByTestId('kick-levels-run'));
  });
  await waitFor(() => expect(screen.getByTestId('kick-levels-result')).toBeTruthy());
}

describe('the button', () => {
  it('one click applies with the default limits, then says what moved (Details; D-167: no Undo — the levels are not an arrangement step)', async () => {
    const onApplied = jest.fn();
    await runOnce(onApplied);
    expect(api.normalizeKickLevels).toHaveBeenCalledWith({ apply: true, matchOn: 'overall', maxBoostDb: 6, maxCutDb: 12, exclude: [] });
    expect(screen.getByTestId('kick-levels-result').textContent).toContain('Kicks matched across 2 scenes');
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('kick-levels-undo')).toBeNull();
  });

  it('"Already matched": nothing applied, no re-read', async () => {
    api.normalizeKickLevels.mockResolvedValue({ ok: true, data: { ...OUTCOME, status: 'already-matched', summary: 'Already matched — …' } });
    const onApplied = jest.fn();
    await runOnce(onApplied);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('a refusal is one plain line', async () => {
    api.normalizeKickLevels.mockResolvedValue({ ok: false, error: 'x', userMessage: 'stop playback, then normalize.' });
    render(<KickLevelsControl />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('kick-levels-run'));
    });
    expect((await screen.findByTestId('kick-levels-error')).textContent).toBe('stop playback, then normalize.');
  });

  it('renders nothing on a host without the API', () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: {} };
    const { container } = render(<KickLevelsControl />);
    expect(container.innerHTML).toBe('');
  });
});

describe('Details', () => {
  it('every scene: kick (dominant first), levels, gain, notes — capped / no kick / changed since', async () => {
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    const verse = screen.getByTestId('kick-levels-row-verse').textContent ?? '';
    expect(verse).toContain('Kick');
    expect(verse).toContain('−14.0');
    expect(verse).toContain('+4.0');
    expect(verse).toContain('kick from an audio loop');
    const intro = screen.getByTestId('kick-levels-row-intro').textContent ?? '';
    expect(intro).toContain('no kick — matched on overall loudness');
    expect(intro).toContain('1.0 dB under — boost limit');
    expect(intro).toContain('levels changed since');
  });

  it('layers not measured are named, with what to do (S-270c)', async () => {
    api.normalizeKickLevels.mockResolvedValue({
      ok: true,
      data: {
        ...OUTCOME,
        notMeasured: [
          { trackId: 't1', name: 'Perc Loop', sceneId: 'cmin', scene: 'C minor', reason: 'not-loaded' },
          { trackId: 't2', name: 'Kick 2', sceneId: 'verse', scene: 'Verse', reason: 'no-stem' },
        ],
      },
    });
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    const line = screen.getByTestId('kick-levels-not-measured').textContent ?? '';
    expect(line).toContain('2 layers not measured');
    expect(line).toContain('“Perc Loop” (C minor) — not loaded since the project opened');
    expect(line).toContain('open “C minor”, then match again');
    expect(line).toContain("“Kick 2” (Verse) — its stem didn't render");
  });

  it('nothing unmeasured → no such line', async () => {
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    expect(screen.queryByTestId('kick-levels-not-measured')).toBeNull();
  });

  it('excluding a scene re-solves at once with it excluded', async () => {
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('kick-levels-exclude-intro'));
    });
    expect(api.normalizeKickLevels).toHaveBeenLastCalledWith(expect.objectContaining({ apply: true, exclude: ['intro'] }));
  });

  it('a new boost limit re-solves at once', async () => {
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    await act(async () => {
      fireEvent.change(screen.getByTestId('kick-levels-maxBoostDb'), { target: { value: '3' } });
    });
    expect(api.normalizeKickLevels).toHaveBeenLastCalledWith(expect.objectContaining({ maxBoostDb: 3, maxCutDb: 12 }));
  });

  it('limits changed while the scenes are measured wait their turn, and the last is what is done', async () => {
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    const before = api.normalizeKickLevels.mock.calls.length;
    let finish = (): void => undefined;
    api.normalizeKickLevels.mockImplementationOnce(() => new Promise((done) => { finish = () => done({ ok: true, data: OUTCOME }); }));
    const type = (what: string, value: string) => act(async () => { fireEvent.change(screen.getByTestId(`kick-levels-${what}`), { target: { value } }); });
    await type('maxCutDb', '1');
    await type('maxCutDb', '10');
    await type('maxBoostDb', '2');
    expect(api.normalizeKickLevels.mock.calls.length - before).toBe(1);
    await act(async () => finish());
    expect(api.normalizeKickLevels.mock.calls.length - before).toBe(2);
    expect(api.normalizeKickLevels).toHaveBeenLastCalledWith(expect.objectContaining({ maxBoostDb: 2, maxCutDb: 10 }));
    expect((screen.getByTestId('kick-levels-run') as HTMLButtonElement).disabled).toBe(false);
  });

  it('reset clears a scene\'s level, then re-reads (dry run)', async () => {
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('kick-levels-reset-verse'));
    });
    expect(api.setSceneGain).toHaveBeenCalledWith('verse', null);
    expect(api.normalizeKickLevels).toHaveBeenLastCalledWith(expect.objectContaining({ apply: false }));
  });

  it('"Hear without" toggles the playback-only bypass', async () => {
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('kick-levels-hear-without'));
    });
    expect(api.setSceneGainsBypassed).toHaveBeenCalledWith(true);
    expect((screen.getByTestId('kick-levels-hear-without') as HTMLInputElement).checked).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByTestId('kick-levels-hear-without'));
    });
    expect(api.setSceneGainsBypassed).toHaveBeenLastCalledWith(false);
  });
});

describe('S-321 (D-129): Match scene levels — overall loudness by default, the kick on request', () => {
  const OVERALL: KickLevelsOutcome = {
    ...OUTCOME,
    summary: 'Matched overall loudness: 2 scenes at −9.0 LUFS — Verse +4.0, Intro +6.0 dB.',
    kickTargetLufs: null,
    options: { ...OUTCOME.options, matchOn: 'overall' },
    rows: OUTCOME.rows.map((r) => ({ ...r, basis: 'overall' as const, reason: undefined })),
  };

  it('the button reads "Match scene levels"; an overall result: Loudness column, no kick column, no "no kick" note', async () => {
    api.normalizeKickLevels.mockResolvedValue({ ok: true, data: OVERALL });
    await runOnce();
    expect(screen.getByTestId('kick-levels-run').textContent).toBe('Match scene levels');
    expect(api.normalizeKickLevels).toHaveBeenCalledWith(expect.objectContaining({ matchOn: 'overall' }));
    expect(screen.getByTestId('kick-levels-result').textContent).toContain('Matched overall loudness');
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    expect(screen.getByTestId('kick-levels-level-head').textContent).toBe('Loudness');
    expect(screen.getByTestId('kick-levels-level-verse').textContent).toBe('−13.0'); // the scene's overall LUFS
    expect(screen.getByTestId('kick-levels-row-verse').textContent).not.toContain('Kick'); // no kick-layer column
    expect(screen.getByTestId('kick-levels-panel').textContent).not.toContain('matched on overall loudness');
    expect((screen.getByTestId('kick-levels-match-on') as HTMLSelectElement).value).toBe('overall');
  });

  it('Match on: Kick re-solves at once on the kick; the table then reads Kick (with the kick layers)', async () => {
    api.normalizeKickLevels.mockResolvedValue({ ok: true, data: OVERALL });
    await runOnce();
    fireEvent.click(screen.getByTestId('kick-levels-details'));
    api.normalizeKickLevels.mockResolvedValue({ ok: true, data: OUTCOME });
    await act(async () => {
      fireEvent.change(screen.getByTestId('kick-levels-match-on'), { target: { value: 'kick' } });
    });
    await waitFor(() => expect(screen.getByTestId('kick-levels-level-head').textContent).toBe('Kick'));
    expect(api.normalizeKickLevels).toHaveBeenLastCalledWith(expect.objectContaining({ apply: true, matchOn: 'kick' }));
    expect(screen.getByTestId('kick-levels-level-verse').textContent).toBe('−14.0'); // the kick's LUFS
    expect(screen.getByTestId('kick-levels-row-verse').textContent).toContain('Kick'); // the kick layer
    expect(screen.getByTestId('kick-levels-panel').textContent).toContain('no kick — matched on overall loudness');
    // The next click keeps the chosen mode.
    await act(async () => {
      fireEvent.click(screen.getByTestId('kick-levels-run'));
    });
    expect(api.normalizeKickLevels).toHaveBeenLastCalledWith(expect.objectContaining({ matchOn: 'kick' }));
  });
});
