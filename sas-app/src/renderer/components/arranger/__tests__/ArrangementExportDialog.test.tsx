/**
 * The arrangement Export dialog (S-062) over a fake `window.electronAPI`:
 * the form → `arrangement_export` params, validation, the job's progress and
 * cancel, the loudness report (warnings in plain words, the null test, the
 * resampler), "Reveal in Finder", and re-attaching to a running export.
 * Plus the pure form helpers.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import type { ArrangementExportSummary } from '../../../../shared/types/arrangement-editor.types';
import { ArrangementExportDialog } from '../ArrangementExportDialog';
import { DEFAULT_FORM, forDownload, formProblem, formToParams, readExportSummary, songFileWords, validFormFields, warningText } from '../arrangement-export-form';

const SUMMARY: ArrangementExportSummary = {
  folder: '/Exports/Song 2026-09-29 1432',
  files: [
    { kind: 'mix', label: 'Mix', path: '/Exports/Song 2026-09-29 1432/Song - Mix (32f).wav', bitDepth: 32, sampleRate: 48000, peakDbfs: -3.2 },
    { kind: 'master', label: 'Master', path: '/Exports/Song 2026-09-29 1432/Song - Master.wav', bitDepth: 24, sampleRate: 44100, peakDbfs: -1.1 },
  ],
  lengthSeconds: 184.5,
  sampleRate: 48000,
  master: {
    preset: 'Streaming',
    targetLufs: -14,
    ceilingDbtp: -1,
    input: { lufsI: -21.3, lra: 6.1, truePeakDbtp: -2.4, plrDb: 18.9 },
    output: { lufsI: -14.02, lra: 5.8, truePeakDbtp: -1.04, plrDb: 12.98, bitDepth: 24, sampleRate: 44100 },
    gainReduction: { peakDb: 7.4, meanDb: 1.2 },
    dither: 'tpdf',
    resampled: { fromRate: 48000, toRate: 44100, resampler: 'sas-native-tools KAISER_SINC_BEST — Kaiser-windowed sinc: flat to 20.5 kHz at 44.1 kHz, 140 dB stopband; conversion error about −150 dB' },
    warnings: [{ code: 'HEAVY_LIMITING', message: 'peak gain reduction 7.4 dB' }],
  },
  nullTest: { pass: true, residualPeakDbfs: -84.2, residualRelativeDb: -95, thresholdDb: -60 },
  monoContent: false,
  abletonBundle: null,
  metadataPath: '/Exports/Song 2026-09-29 1432/Song - export.json',
  staleStemsRendered: 0,
  warnings: ['HEAVY_LIMITING: peak gain reduction 7.4 dB'],
};

describe('export form helpers', () => {
  it('maps the form to arrangement_export params (master options only with a master)', () => {
    expect(formToParams({ ...DEFAULT_FORM, destination: ' /x ' }, 'arr-1')).toEqual({
      outputs: ['mix', 'master'], arrangementId: 'arr-1', path: '/x', renderStale: true, preset: 'streaming', bitDepth: 24,
    });
    expect(
      formToParams({ ...DEFAULT_FORM, destination: '/x', master: false, stems: true, stemBitDepth: 24, sampleRate: 44100 }, null)
    ).toEqual({ outputs: ['mix', 'stems'], path: '/x', renderStale: true, stemBitDepth: 24 });
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x', preset: 'custom', targetLufs: -16, ceilingDbtp: -1.5, sampleRate: 96000 }, null)).toMatchObject({
      preset: 'custom', targetLufs: -16, ceilingDbtp: -1.5, sampleRate: 96000,
    });
  });

  it('asks for the song for the player beside the others or alone, and keeps song export enabled on browser download while clearing editableStems', () => {
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x', song: true }, null)).toMatchObject({ outputs: ['mix', 'master', 'sasplay'] });
    const alone = { ...DEFAULT_FORM, destination: '/x', mix: false, master: false, song: true };
    expect(formProblem(alone)).toBeNull();
    expect(formToParams(alone, 'arr-1')).toEqual({ outputs: ['sasplay'], arrangementId: 'arr-1', path: '/x', renderStale: true });
    expect(forDownload({ ...alone, editableStems: true })).toMatchObject({ song: true, editableStems: false, destination: 'downloads' });
    expect(formProblem(forDownload(alone))).toBeNull();
    expect(validFormFields({ song: true })).toEqual({ song: true });
    expect(validFormFields({ song: 'yes' })).toEqual({});
  });

  it('refuses nothing-to-export, a missing folder and out-of-range custom values', () => {
    expect(formProblem({ ...DEFAULT_FORM, destination: '/x' })).toBeNull();
    expect(formProblem({ ...DEFAULT_FORM, destination: '/x', mix: false, master: false })).toMatch(/at least one/);
    expect(formProblem({ ...DEFAULT_FORM })).toMatch(/destination/);
    expect(formProblem({ ...DEFAULT_FORM, destination: '/x', preset: 'custom', targetLufs: 0 })).toMatch(/−60 and −1/);
    expect(formProblem({ ...DEFAULT_FORM, destination: '/x', preset: 'custom', ceilingDbtp: 1 })).toMatch(/−20 and 0/);
  });

  it('keeps only valid saved fields, reads a summary, and words the warnings', () => {
    expect(validFormFields({ preset: 'vinyl', bitDepth: 8, mix: false, sampleRate: 44100, destination: '/d' })).toEqual({ mix: false, sampleRate: 44100, destination: '/d' });
    expect(readExportSummary({ changes: SUMMARY })).toEqual(SUMMARY);
    expect(readExportSummary({ changes: { folder: 1 } })).toBeNull();
    expect(warningText('MONO_CONTENT: whatever').text).toMatch(/delivered as stereo/);
    expect(warningText({ code: 'TARGET_MISSED', message: 'output −15.2 LUFS' }).text).toBe('Target missed — output −15.2 LUFS');
  });
});

describe('the song for the player in the report', () => {
  const file = SUMMARY.files[0];
  const song = { path: '/Exports/Song 2026-09-29 1432/Song.sasplay', bytes: 12.34 * 1024 ** 2, scenes: 4, frames: 48_000 * 184, transitions: 7 };
  const words = (over: Partial<typeof song>, rest: Partial<ArrangementExportSummary> = {}) => songFileWords({ ...SUMMARY, ...rest, sasplay: { ...song, ...over } });

  it('says its name, what is in it, and where it plays', () => {
    expect(songFileWords(SUMMARY)).toBeNull();
    expect(words({})).toMatchObject({ name: 'Song.sasplay', holds: '12.3 MB · 4 scenes · 7 transitions', tooMuch: false });
    expect(words({})?.next).toMatch(/on this device only\. Open it in Minstrel with “Play \.sasplay File”.*use Publish/);
    expect(words({ path: 'C:\\Exports\\Song.sasplay', bytes: 900, scenes: 1, transitions: 0 })).toMatchObject({ name: 'Song.sasplay', holds: '0.1 MB · 1 scene · no transitions' });
  });

  it('on Web, a song among other files is in a ZIP first', () => {
    expect(words({}, { folder: '', files: [file, file] })?.next).toContain('Take it out of the ZIP, then open it in Minstrel');
    expect(words({}, { folder: '', files: [file] })?.next).not.toContain('ZIP');
  });

  it('a song that the music site does not take is told here, not first at the upload', () => {
    expect(words({ bytes: 64 * 1024 ** 2 })?.tooMuch).toBe(false);
    expect(words({ bytes: 64 * 1024 ** 2 + 1 })).toMatchObject({ tooMuch: true, next: expect.stringContaining('at most 64 MB and 30 minutes') });
    expect(words({ frames: 48_000 * 1801 })?.tooMuch).toBe(true);
  });
});

describe('ArrangementExportDialog', () => {
  let execute: jest.Mock;
  let jobStatus: Record<string, unknown>;
  let reveal: jest.Mock;
  let exportContext: jest.Mock;
  let chooseExportFolder: jest.Mock;
  const onClose = jest.fn();

  beforeEach(() => {
    window.localStorage.clear();
    jobStatus = { status: 'running', progress: 42, progressMessage: 'Rendering 1/2' };
    execute = jest.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === 'arrangement_export') return { success: true, result: { success: true, changes: { jobId: 'job-1', status: 'running' } } };
      if (name === 'get_job_status') return { success: true, result: { success: true, changes: { id: params.jobId, ...jobStatus } } };
      if (name === 'wait_for_job') return { success: true, result: { success: true, changes: { status: 'completed', result: { changes: SUMMARY } } } };
      if (name === 'arrangement_export_cancel') return { success: true, result: { success: true, changes: { cancelled: true } } };
      return { success: false, error: `unexpected ${name}` };
    });
    reveal = jest.fn(async () => ({ ok: true }));
    exportContext = jest.fn(async () => ({ ok: true, data: { defaultFolder: '/Users/me/Music/Signals & Sorcery Exports', runningJobId: null } }));
    chooseExportFolder = jest.fn(async () => ({ ok: true, data: '/Volumes/Masters' }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      tools: { execute },
      arrangement: { exportContext, chooseExportFolder },
      appPaths: { reveal },
    };
  });

  const renderDialog = (stale = 0): void => {
    render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Song" staleStems={stale} onClose={onClose} />);
  };
  const calls = (name: string): unknown[][] => execute.mock.calls.filter((c: unknown[]) => c[0] === name);

  it('exports with the defaults into the default folder (stale stems render first)', async () => {
    renderDialog(3);
    await waitFor(() => expect((screen.getByTestId('export-destination') as HTMLInputElement).value).toBe('/Users/me/Music/Signals & Sorcery Exports'));
    expect(screen.getByTestId('export-stale').textContent).toMatch(/3 layer stems are out of date/);
    fireEvent.click(screen.getByTestId('export-start'));
    await waitFor(() => expect(calls('arrangement_export')).toHaveLength(1));
    expect(calls('arrangement_export')[0][1]).toEqual({
      outputs: ['mix', 'master'], arrangementId: 'arr-1', path: '/Users/me/Music/Signals & Sorcery Exports', renderStale: true, preset: 'streaming', bitDepth: 24,
    });
    await waitFor(() => expect(screen.getByTestId('export-progress').textContent).toBe('42% — Rendering 1/2'));
  });

  it('with the keyboard alone: it has the focus from step to step, keeps Tab inside, and says what is wrong and how far it is', async () => {
    renderDialog();
    await waitFor(() => expect((screen.getByTestId('export-destination') as HTMLInputElement).value).not.toBe(''));
    const at = (): string | null | undefined => document.activeElement?.getAttribute('data-testid');
    const press = (element: HTMLElement): Promise<void> => act(async () => { element.focus(); fireEvent.click(element); });
    expect(at()).toBe('arrangement-export');
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(at()).toBe('export-start');
    fireEvent.click(screen.getByTestId('export-mix'));
    fireEvent.click(screen.getByTestId('export-master'));
    await press(screen.getByTestId('export-start'));
    expect(screen.getByRole('alert').textContent).toMatch(/at least one/);
    expect(at()).toBe('export-start');
    fireEvent.click(screen.getByTestId('export-mix'));
    await press(screen.getByTestId('export-start'));
    expect(at()).toBe('export-running');
    await waitFor(() => expect(screen.getByRole('progressbar', { name: 'Exporting the arrangement' }).getAttribute('aria-valuetext')).toBe('42%, Rendering 1/2'));
    jobStatus = { status: 'completed', progress: 100 };
    await waitFor(() => expect(at()).toBe('export-done'), { timeout: 3000 });
    expect(screen.getByRole('group', { name: /^Exported 2 files/ })).toBe(document.activeElement);
  });

  it('the song for the player is not ticked by itself; ticked alone, only it is exported', async () => {
    render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Arrangement 1" staleStems={0} onClose={onClose} />);
    await waitFor(() => expect((screen.getByTestId('export-destination') as HTMLInputElement).value).not.toBe(''));
    const song = screen.getByLabelText('Song for the player (.sasplay)');
    expect((song as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId('export-mix'));
    fireEvent.click(screen.getByTestId('export-master'));
    fireEvent.click(song);
    await act(async () => { fireEvent.click(screen.getByTestId('export-start')); });
    expect(execute).toHaveBeenCalledWith('arrangement_export', expect.objectContaining({ outputs: ['sasplay'] }));
  });

  it('custom master + delivery rate + stems + a chosen folder; bad values never start a job', async () => {
    renderDialog();
    await waitFor(() => expect(exportContext).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('export-choose-folder'));
    await waitFor(() => expect((screen.getByTestId('export-destination') as HTMLInputElement).value).toBe('/Volumes/Masters'));
    fireEvent.change(screen.getByTestId('export-preset'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByTestId('export-target'), { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('export-start'));
    expect(screen.getByTestId('export-problem').textContent).toMatch(/−60 and −1/);
    expect(calls('arrangement_export')).toHaveLength(0);

    fireEvent.change(screen.getByTestId('export-target'), { target: { value: '-16' } });
    fireEvent.change(screen.getByTestId('export-ceiling'), { target: { value: '-1.5' } });
    fireEvent.change(screen.getByTestId('export-bitdepth'), { target: { value: '16' } });
    fireEvent.change(screen.getByTestId('export-samplerate'), { target: { value: '44100' } });
    fireEvent.click(screen.getByTestId('export-stems'));
    fireEvent.change(screen.getByTestId('export-stem-bitdepth'), { target: { value: '24' } });
    fireEvent.click(screen.getByTestId('export-start'));
    await waitFor(() => expect(calls('arrangement_export')).toHaveLength(1));
    expect(calls('arrangement_export')[0][1]).toEqual({
      outputs: ['mix', 'master', 'stems'],
      arrangementId: 'arr-1',
      path: '/Volumes/Masters',
      renderStale: true,
      stemBitDepth: 24,
      preset: 'custom',
      bitDepth: 16,
      targetLufs: -16,
      ceilingDbtp: -1.5,
      sampleRate: 44100,
    });
  });

  it('shows the report when the job lands: loudness in/out, gain reduction, warnings, null test, resampler; Reveal in Finder', async () => {
    renderDialog();
    await waitFor(() => expect(exportContext).toHaveBeenCalled());
    jobStatus = { status: 'completed', progress: 100 };
    fireEvent.click(screen.getByTestId('export-start'));
    await waitFor(() => expect(screen.getByTestId('export-done')).toBeTruthy(), { timeout: 3000 });
    expect(screen.getByTestId('export-report-lufsI').textContent).toContain('−21.3 LUFS');
    expect(screen.getByTestId('export-report-lufsI').textContent).toContain('−14.0 LUFS');
    expect(screen.getByTestId('export-report-truePeakDbtp').textContent).toContain('−1.0 dBTP');
    expect(screen.getByTestId('export-report-gr').textContent).toBe('Gain reduction (peak / mean)7.4 dB / 1.2 dB');
    expect(screen.getByTestId('export-warnings').textContent).toMatch(/heavy limiting:.*limiter works hard/i);
    expect(screen.getByTestId('export-null-test').textContent).toMatch(/−84.2 dBFS — pass/);
    expect(screen.getByTestId('export-resampled').textContent).toMatch(/48000 → 44100 Hz.*sas-native-tools/);
    fireEvent.click(screen.getByTestId('export-reveal'));
    expect(reveal).toHaveBeenCalledWith(SUMMARY.folder);
    expect(screen.queryByTestId('export-not-shown')).toBeNull();

    // A folder that the system cannot show: said, with its path to copy, and gone once it can.
    reveal.mockResolvedValueOnce({ success: false, error: 'Windows cannot show this folder.' });
    fireEvent.click(screen.getByTestId('export-reveal'));
    expect((await screen.findByRole('alert')).textContent).toBe(`Windows cannot show this folder. The files are in: ${SUMMARY.folder}`);
    fireEvent.click(screen.getByTestId('export-reveal'));
    await waitFor(() => expect(screen.queryByTestId('export-not-shown')).toBeNull());
  });

  it('shows the song file when one was made, and a failure without its code', async () => {
    const before = execute.getMockImplementation() as (name: string, params: Record<string, unknown>) => Promise<unknown>;
    const sasplay = { path: `${SUMMARY.folder}/Song.sasplay`, bytes: 2 * 1024 ** 2, scenes: 3, frames: 48_000 * 60, transitions: 2 };
    execute.mockImplementation(async (name: string, params: Record<string, unknown>) => name === 'wait_for_job'
      ? { success: true, result: { success: true, changes: { status: 'completed', result: { changes: { ...SUMMARY, sasplay } } } } } : before(name, params));
    renderDialog();
    await waitFor(() => expect(exportContext).toHaveBeenCalled());
    jobStatus = { status: 'completed', progress: 100 };
    fireEvent.click(screen.getByTestId('export-start'));
    expect((await screen.findByTestId('export-song-file', undefined, { timeout: 3000 })).textContent).toMatch(/^Song\.sasplay \(2\.0 MB · 3 scenes · 2 transitions\)This file is on this device only/);

    jobStatus = { status: 'failed', error: 'SASPLAY_FAILED: This song is too long to publish. Nothing was exported.' };
    fireEvent.click(screen.getByText('Export again'));
    fireEvent.click(screen.getByTestId('export-start'));
    expect((await screen.findByTestId('export-failed', undefined, { timeout: 3000 })).querySelector('p')?.textContent).toBe('This song is too long to publish. Nothing was exported.');
  });

  // The CANCELLED status arrives on the dialog's next 750 ms poll (real timers: the poll is a setInterval beside async
  // tool calls). Under a loaded full run the poll plus React's commit overran the 3 s wait and this flaked; the wait is
  // now 10 s (it still ends at the first poll that lands, ~0.75 s on an idle machine) inside a 15 s test budget.
  it('cancel asks the tool to stop the job; a CANCELLED failure reads as cancelled', async () => {
    renderDialog();
    await waitFor(() => expect(exportContext).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('export-start'));
    await waitFor(() => expect(screen.getByTestId('export-progress')).toBeTruthy());
    await waitFor(() => expect((screen.getByTestId('export-cancel') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('export-cancel'));
    await waitFor(() => expect(calls('arrangement_export_cancel')).toHaveLength(1));
    expect(calls('arrangement_export_cancel')[0][1]).toEqual({ jobId: 'job-1' });
    await act(async () => {
      jobStatus = { status: 'failed', error: 'CANCELLED: The export was cancelled.' };
    });
    await waitFor(() => expect(screen.getByTestId('export-failed').textContent).toMatch(/Export cancelled\. Files that were already finished stay/), { timeout: 10_000 });
  }, 15_000);

  it('re-attaches to an export that is already running', async () => {
    exportContext.mockResolvedValue({ ok: true, data: { defaultFolder: '/d', runningJobId: 'job-9' } });
    renderDialog();
    await waitFor(() => expect(screen.getByTestId('export-running')).toBeTruthy());
    await waitFor(() => expect(calls('get_job_status').some((c) => (c[1] as { jobId: string }).jobId === 'job-9')).toBe(true));
    expect(calls('arrangement_export')).toHaveLength(0);
  });

  describe('S-133: the dialog\'s own IPC (arrangement_export asks for approval over tools:execute)', () => {
    let ownExport: jest.Mock;
    let ownCancel: jest.Mock;
    beforeEach(() => {
      ownExport = jest.fn(async () => ({ success: true, changes: { jobId: 'job-1', status: 'running' } }));
      ownCancel = jest.fn(async () => ({ success: true, changes: { cancelled: true } }));
      (window as unknown as { electronAPI: { arrangement: Record<string, unknown> } }).electronAPI.arrangement = {
        exportContext,
        chooseExportFolder,
        export: ownExport,
        exportCancel: ownCancel,
      };
    });

    it('Export goes through arrangement.export — never tools:execute(arrangement_export), so no second approval', async () => {
      renderDialog();
      await waitFor(() => expect(exportContext).toHaveBeenCalled());
      fireEvent.click(screen.getByTestId('export-start'));
      await waitFor(() => expect(ownExport).toHaveBeenCalledTimes(1));
      expect(ownExport.mock.calls[0][0]).toMatchObject({ outputs: ['mix', 'master'], arrangementId: 'arr-1' });
      expect(calls('arrangement_export')).toHaveLength(0);
      await waitFor(() => expect(screen.getByTestId('export-progress').textContent).toBe('42% — Rendering 1/2')); // the job is still polled
    });

    it('Cancel goes through arrangement.exportCancel', async () => {
      renderDialog();
      await waitFor(() => expect(exportContext).toHaveBeenCalled());
      fireEvent.click(screen.getByTestId('export-start'));
      await waitFor(() => expect((screen.getByTestId('export-cancel') as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByTestId('export-cancel'));
      await waitFor(() => expect(ownCancel).toHaveBeenCalledWith('job-1'));
      expect(calls('arrangement_export_cancel')).toHaveLength(0);
    });
  });
});
