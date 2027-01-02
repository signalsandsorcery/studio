/**
 * The arrangement Export dialog (S-062, plan §8) — arrange mode's "Export…".
 *
 *   form     Mix · Master (Streaming / Loud / Custom target + ceiling, bit
 *            depth, delivery rate) · panel stems · editable pre-bus stems ·
 *            the song for the player (.sasplay) · destination folder
 *   running  the job's progress + Cancel
 *   done     the loudness report (in / out LUFS-I, LRA, true peak, PLR, gain
 *            reduction), warnings in plain words, the stems null test, the
 *            files, "Reveal in Finder"
 *
 * The export itself is the `arrangement_export` tool — run through the dialog's
 * own `arrangement:export` IPC (S-133: the tool is irreversible, and over
 * tools:execute it would ask for approval after the user clicked Export here);
 * progress is get_job_status, the result wait_for_job.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

import type { ArrangementExportSummary } from '../../../shared/types/arrangement-editor.types';
import { useDialogFocus } from '../../hooks/useKeptFocus';
import { useModalEscape } from '../../hooks/useModalEscape';
import { ArcaneSpinner } from '../ArcaneSpinner';
import { runTool } from '../../utils/run-tool';
import type { ToolAnswer } from '../../../shared/types/tool-run';
import {
  DEFAULT_FORM,
  FIXED_TAIL_MAX,
  FIXED_TAIL_MIN,
  PRESET_VALUES,
  fmt,
  formProblem,
  formToParams,
  forDownload,
  loadSavedForm,
  readExportSummary,
  saveForm,
  songFileWords,
  summaryWarnings,
  validFormFields,
  type ExportForm,
} from './arrangement-export-form';
import { SYSTEM_WORDS } from '../../../shared/system-words';
import { plainError } from '../../../shared/plain-error';

/**
 * S-133: Export / Cancel go through the dialog's own IPC — arrangement_export is
 * irreversible, so over tools:execute it asks for approval, and the user just
 * clicked Export here. A preload that predates it (the app hasn't restarted
 * since this hot-reloaded) uses tools:execute, as before.
 */
async function startExport(params: Record<string, unknown>): Promise<ToolAnswer> {
  const own = window.electronAPI?.arrangement?.export;
  if (typeof own === 'function') return own(params);
  return runTool('arrangement_export', params);
}
async function cancelExport(jobId: string): Promise<void> {
  const own = window.electronAPI?.arrangement?.exportCancel;
  if (typeof own === 'function') await own(jobId);
  else await runTool('arrangement_export_cancel', { jobId });
}

const JOB_POLL_MS = 750;

type Phase =
  | { kind: 'form' }
  | { kind: 'running'; jobId: string; percent: number; message: string; cancelling: boolean }
  | { kind: 'done'; summary: ArrangementExportSummary }
  | { kind: 'failed'; error: string; cancelled: boolean };

export interface ArrangementExportDialogProps {
  arrangementId: string | null;
  arrangementName: string;
  /** Layer stems that are out of date (they render first). */
  staleStems: number;
  /** Asked for the song for the player: its box is ticked. */
  withSong?: boolean;
  /** Another project is open now: a running export is still followed and its end told, but no other one starts here. */
  projectClosed?: boolean;
  onClose(): void;
}

export const ArrangementExportDialog: React.FC<ArrangementExportDialogProps> = ({ arrangementId, arrangementName, staleStems, withSong = false, projectClosed = false, onClose }) => {
  const [form, setForm] = useState<ExportForm>(() => ({ ...DEFAULT_FORM, ...loadSavedForm(), ...(withSong ? { song: true } : {}) }));
  const [phase, setPhase] = useState<Phase>({ kind: 'form' });
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (projectClosed && phase.kind === 'form') onClose();
  }, [projectClosed, phase.kind, onClose]);
  const closed = useRef(projectClosed);
  closed.current = projectClosed;
  const mounted = useRef(true);
  useEffect(
    () => (): void => {
      mounted.current = false;
    },
    []
  );

  /** S-167: the rows the export leaves out (you don't hear them). */
  const [silenced, setSilenced] = useState<Array<{ name: string }>>([]);
  /** On Web: saved by the browser. */
  const [download, setDownload] = useState(false);

  // Defaults from main: the destination, and a running export to re-attach to.
  useEffect(() => {
    void (async (): Promise<void> => {
      const reply = await window.electronAPI?.arrangement?.exportContext?.();
      if (!mounted.current || !reply?.ok) return;
      // S-243: the name is per project — main's prefill (the project's last export name, else
      // "<Project> Bounce"). None (an older main): empty, and main decides at export time.
      setForm((f) => ({
        ...f,
        destination: f.destination || reply.data.defaultFolder,
        name: f.name || reply.data.defaultName || '',
      }));
      setSilenced(reply.data.silencedRows ?? []);
      setDownload(reply.data.download === true);
      if (reply.data.runningJobId) setPhase({ kind: 'running', jobId: reply.data.runningJobId, percent: 0, message: 'Exporting…', cancelling: false });
    })();
  }, []);

  const set = <K extends keyof ExportForm>(key: K, value: ExportForm[K]): void => setForm((f) => ({ ...f, [key]: value }));
  /** A select's raw value, kept only when it is a valid form value. */
  const pick = (key: keyof ExportForm, raw: unknown): void => setForm((f) => ({ ...f, ...validFormFields({ [key]: raw }) }));

  const chooseFolder = useCallback(async (): Promise<void> => {
    const reply = await window.electronAPI?.arrangement?.chooseExportFolder?.(form.destination);
    const picked = reply?.ok ? reply.data : null;
    if (picked) setForm((f) => ({ ...f, destination: picked }));
  }, [form.destination]);

  const start = useCallback(async (): Promise<void> => {
    const asked = download ? forDownload(form) : form;
    const why = formProblem(asked);
    setProblem(why);
    if (why) return;
    saveForm(form);
    setPhase({ kind: 'running', jobId: '', percent: 0, message: 'Starting…', cancelling: false });
    const result = await startExport(formToParams(asked, arrangementId));
    if (!mounted.current) return;
    const jobId = result.changes?.jobId;
    if (result.success && typeof jobId === 'string') {
      setPhase({ kind: 'running', jobId, percent: 0, message: 'Exporting…', cancelling: false });
    } else {
      setPhase({ kind: 'failed', error: plainError(result.message ?? result.error, 'The export could not start. Try again.'), cancelled: false });
    }
  }, [form, arrangementId, download]);

  // Follow the job: progress while it runs, the report when it lands.
  const runningJobId = phase.kind === 'running' ? phase.jobId : '';
  useEffect(() => {
    if (!runningJobId) return;
    let stopped = false;
    const tick = async (): Promise<void> => {
      const status = await runTool('get_job_status', { jobId: runningJobId });
      if (stopped || !mounted.current) return;
      const c = status.changes, state = c?.status;
      if (state === 'completed') {
        stopped = true;
        const waited = await runTool('wait_for_job', { jobId: runningJobId, timeoutSeconds: 1 });
        const summary = readExportSummary(waited.changes?.result);
        if (!mounted.current) return;
        setPhase(summary ? { kind: 'done', summary } : { kind: 'failed', error: 'The export finished but its report is unreadable.', cancelled: false });
      } else if (state === 'failed' || state === 'cancelled' || !status.success) {
        stopped = true;
        const error = c?.error ?? status.error ?? status.message ?? 'The export failed.';
        const why = closed.current ? `The export of “${arrangementName}” ended because another project was opened. Open it again to export it.` : plainError(error.replace(/^(CANCELLED|[A-Z]+_FAILED):\s*/, ''), 'The export failed. Try again.');
        setPhase({ kind: 'failed', error: why, cancelled: state === 'cancelled' || error.startsWith('CANCELLED') });
      } else {
        setPhase((p) =>
          p.kind === 'running' && p.jobId === runningJobId
            ? { ...p, percent: c?.progress ?? p.percent, message: c?.progressMessage ?? p.message }
            : p
        );
      }
    };
    void tick();
    const interval = setInterval(() => void tick(), JOB_POLL_MS);
    return (): void => {
      stopped = true;
      clearInterval(interval);
    };
  }, [runningJobId, arrangementName]);

  const cancel = useCallback(async (): Promise<void> => {
    if (phase.kind !== 'running' || !phase.jobId) return;
    setPhase({ ...phase, cancelling: true, message: 'Cancelling…' });
    await cancelExport(phase.jobId);
  }, [phase]);

  /** The folder that the system could not show, and why. */
  const [notShown, setNotShown] = useState<{ path: string; why: string } | null>(null);
  const reveal = async (path: string): Promise<void> => {
    const result = await window.electronAPI?.appPaths?.reveal?.(path);
    setNotShown(result?.success === false ? { path, why: plainError(result.error, 'The folder could not be shown.') } : null);
  };

  const running = phase.kind === 'running';
  useModalEscape(true, onClose, running);
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel, phase.kind);
  const label = 'block text-[10px] font-mono text-sas-muted uppercase tracking-wider mb-1';
  const input = 'px-2.5 py-1.5 text-base sm:text-xs bg-sas-panel-alt border border-sas-border rounded text-sas-text focus:border-sas-accent focus:outline-none disabled:opacity-50';
  const check = 'flex items-center gap-2 text-xs text-sas-text cursor-pointer';
  const button = 'min-h-[36px] sm:min-h-0 px-3 py-1.5 rounded text-xs border border-sas-border text-sas-text hover:border-sas-accent transition-colors disabled:opacity-40';
  const primary = 'min-h-[36px] sm:min-h-0 px-3.5 py-1.5 rounded text-xs font-semibold bg-sas-accent text-sas-bg hover:bg-sas-accent-hover transition-colors disabled:opacity-40';

  return (
    <div className="fixed inset-0 bg-sas-bg/70 sas-modal-backdrop flex items-center justify-center z-[60] p-4 overflow-y-auto" data-testid="arrangement-export-overlay" role="dialog" aria-modal="true" aria-label="Export the arrangement" onClick={running ? undefined : onClose}>
      <div ref={panel} tabIndex={-1} className="sas-modal-frame bg-sas-panel border border-sas-border rounded-lg shadow-2xl w-full max-w-lg max-h-[calc(100dvh-2rem)] overflow-y-auto p-5 focus:outline-none" data-testid="arrangement-export" onClick={(e): void => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 mb-2">
          <div className="min-w-0">
            <p className="text-[10px] font-mono uppercase tracking-[0.18em] text-sas-brass mb-0.5">Master &amp; Stems</p>
            <h2 className="font-display text-base text-sas-text tracking-wide truncate">Export “{arrangementName}”</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={running}
            aria-label="Dismiss export dialog"
            className="min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 p-1.5 rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="text-[11px] text-sas-muted leading-relaxed mb-3.5 pb-3 border-b border-sas-border/70">Rendered offline from the arrangement, never recorded live. The monitor-only master chain is not included.</p>

        {phase.kind === 'form' && (
          <>
            {/* S-243: the export's name — its folder "<name> <date time>" and every file in it. */}
            <label className="block mb-3">
              <span className={label}>Name</span>
              <input
                className={`${input} w-full`}
                data-testid="export-name"
                value={form.name}
                maxLength={120}
                placeholder="Project Bounce"
                onChange={(e): void => set('name', e.target.value)}
              />
            </label>

            <div className="grid grid-cols-2 gap-x-4 gap-y-2 mb-3">
              <label className={check}>
                <input type="checkbox" data-testid="export-mix" checked={form.mix} onChange={(e): void => set('mix', e.target.checked)} />
                Mix (32-bit float, no processing)
              </label>
              <label className={check}>
                <input type="checkbox" data-testid="export-master" checked={form.master} onChange={(e): void => set('master', e.target.checked)} />
                Master
              </label>
              <label className={check}>
                <input type="checkbox" data-testid="export-stems" checked={form.stems} onChange={(e): void => set('stems', e.target.checked)} />
                Stems (one per panel)
              </label>
              {!download && <label className={check} title="Each bussed layer before its panel's bus effects">
                <input type="checkbox" data-testid="export-editable" checked={form.editableStems} onChange={(e): void => set('editableStems', e.target.checked)} />
                Editable stems (pre-bus)
              </label>}
              <label className={check} title="One file with the whole song, its sections and its chosen transitions, as loud as a published song, playable in Minstrel">
                <input type="checkbox" data-testid="export-song" checked={form.song} onChange={(e): void => set('song', e.target.checked)} />
                Song for the player (.sasplay)
              </label>
              {!download && <label className={check} title="The stems and the sections, for the Signals &amp; Sorcery extension in Ableton Live">
                <input type="checkbox" data-testid="export-to-ableton" checked={form.ableton} onChange={(e): void => set('ableton', e.target.checked)} />
                Ableton Live
              </label>}
            </div>

            {form.master && (
              <div className="border border-sas-border rounded-sm p-2 mb-3" data-testid="export-master-options">
                <span className={label}>Master</span>
                <select className={`${input} w-full mb-2`} data-testid="export-preset" aria-label="Master loudness" value={form.preset} onChange={(e): void => pick('preset', e.target.value)}>
                  <option value="streaming">{PRESET_VALUES.streaming.label}</option>
                  <option value="loud">{PRESET_VALUES.loud.label}</option>
                  <option value="custom">Custom</option>
                </select>
                {form.preset === 'custom' && (
                  <div className="flex gap-2 mb-2">
                    <label className="flex-1 text-[11px] text-sas-muted">
                      Target LUFS
                      <input type="number" step="0.5" className={`${input} w-full`} data-testid="export-target" value={form.targetLufs} onChange={(e): void => set('targetLufs', Number(e.target.value))} />
                    </label>
                    <label className="flex-1 text-[11px] text-sas-muted">
                      Ceiling dBTP
                      <input type="number" step="0.1" className={`${input} w-full`} data-testid="export-ceiling" value={form.ceilingDbtp} onChange={(e): void => set('ceilingDbtp', Number(e.target.value))} />
                    </label>
                  </div>
                )}
                <div className="flex gap-2">
                  <label className="flex-1 text-[11px] text-sas-muted">
                    Bit depth
                    <select className={`${input} w-full`} data-testid="export-bitdepth" value={form.bitDepth} onChange={(e): void => pick('bitDepth', Number(e.target.value))}>
                      <option value={24}>24-bit (TPDF dither)</option>
                      <option value={16}>16-bit (TPDF dither)</option>
                      <option value={32}>32-bit float</option>
                    </select>
                  </label>
                  <label className="flex-1 text-[11px] text-sas-muted" title="Resampled from the 32-bit Mix before mastering: a Kaiser-windowed sinc, flat to 20.5 kHz at 44.1 kHz, conversion error about −150 dB">
                    Sample rate
                    <select
                      className={`${input} w-full`}
                      data-testid="export-samplerate"
                      value={form.sampleRate ?? ''}
                      onChange={(e): void => pick('sampleRate', e.target.value ? Number(e.target.value) : null)}
                    >
                      <option value="">{download ? '48 kHz' : 'Device rate'} (no resampling)</option>
                      <option value={44100}>44.1 kHz</option>
                      {!download && <option value={48000}>48 kHz</option>}
                      <option value={96000}>96 kHz</option>
                    </select>
                  </label>
                </div>
              </div>
            )}

            {(form.stems || (!download && form.editableStems)) && (
              <label className="block text-[11px] text-sas-muted mb-3">
                Stem format
                <select className={`${input} w-full`} data-testid="export-stem-bitdepth" value={form.stemBitDepth} onChange={(e): void => pick('stemBitDepth', Number(e.target.value))}>
                  <option value={32}>32-bit float (recommended)</option>
                  <option value={24}>24-bit</option>
                </select>
              </label>
            )}

            {/* S-243: how long the files run past the song end. */}
            <span className={label}>Tail</span>
            <div className="flex items-center gap-2 mb-3" data-testid="export-tail">
              <select
                className={`${input} flex-1`}
                data-testid="export-tail-mode"
                aria-label="Tail"
                value={form.tailMode}
                onChange={(e): void => set('tailMode', e.target.value === 'fixed' ? 'fixed' : 'auto')}
              >
                <option value="auto">Auto (until silent, ≤ 10 s)</option>
                <option value="fixed">Fixed</option>
              </select>
              {form.tailMode === 'fixed' && (
                <label className="flex items-center gap-1 text-[11px] text-sas-muted">
                  <input
                    type="number"
                    step="0.1"
                    min={FIXED_TAIL_MIN}
                    max={FIXED_TAIL_MAX}
                    className={`${input} w-20`}
                    data-testid="export-tail-seconds"
                    aria-label="Tail in seconds"
                    value={form.tailSeconds}
                    onChange={(e): void => set('tailSeconds', Number(e.target.value))}
                  />
                  s
                </label>
              )}
            </div>

            {download && (
              <p className="text-[11px] text-sas-muted mb-3" data-testid="export-download">
                Your browser saves the song with its downloads: one WAV file, or a ZIP when there is more than one. Editable stems and
                the Ableton hand-off are in the desktop app.
              </p>
            )}
            {!download && <span className={label}>Destination</span>}
            {!download && <div className="flex gap-2 mb-3">
              <input className={`${input} flex-1 min-w-0`} data-testid="export-destination" aria-label="Destination folder" value={form.destination} onChange={(e): void => set('destination', e.target.value)} />
              <button className={button} data-testid="export-choose-folder" onClick={(): void => void chooseFolder()}>
                Choose…
              </button>
            </div>}

            {staleStems > 0 && (
              <label className={`${check} mb-3`} data-testid="export-stale">
                <input type="checkbox" checked={form.renderStale} onChange={(e): void => set('renderStale', e.target.checked)} />
                {staleStems} layer stem{staleStems === 1 ? ' is' : 's are'} out of date — render {staleStems === 1 ? 'it' : 'them'} first
              </label>
            )}

            {silenced.length > 0 && (
              <p className="text-[11px] text-sas-muted mb-3" data-testid="export-silenced">
                {/* S-167: an export is what you hear. */}
                Left out (muted or soloed out here — you don&apos;t hear {silenced.length === 1 ? 'it' : 'them'}):{' '}
                {silenced.map((r) => r.name).join(', ')}
                . Not in the Mix, and no stems.
              </p>
            )}

            {problem && <p className="text-[11px] text-sas-danger mb-2" role="alert" data-testid="export-problem">{problem}</p>}
            <div className="flex justify-end gap-2">
              <button className={button} onClick={onClose}>
                Close
              </button>
              <button className={primary} data-testid="export-start" onClick={(): void => void start()}>
                Export
              </button>
            </div>
          </>
        )}

        {phase.kind === 'running' && (
          <div data-testid="export-running" data-focus-next tabIndex={-1} role="group" aria-label="The arrangement is being exported">
            <div role="progressbar" aria-label="Exporting the arrangement" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(phase.percent)} aria-valuetext={`${Math.round(phase.percent)}%, ${phase.message}`} className="h-2.5 bg-sas-panel-alt border border-sas-border rounded-full mb-2.5 overflow-hidden">
              <div
                className="h-full w-full origin-left sorcery-progress-fill transition-transform duration-300 ease-out"
                style={{ transform: `scaleX(${Math.max(2, Math.min(100, phase.percent)) / 100})` }}
              />
            </div>
            <div className="flex items-center gap-2 mb-3">
              <ArcaneSpinner size="xs" />
              <p className="text-xs text-sas-text" data-testid="export-progress">
                {Math.round(phase.percent)}% — {phase.message}
              </p>
            </div>
            <div className="flex justify-end">
              <button className={button} data-testid="export-cancel" disabled={!phase.jobId || phase.cancelling} onClick={(): void => void cancel()}>
                {phase.cancelling ? 'Cancelling…' : 'Cancel'}
              </button>
            </div>
          </div>
        )}

        {phase.kind === 'failed' && (
          <div data-testid="export-failed" data-focus-next tabIndex={-1} role="group" aria-label={phase.cancelled ? 'Cancelled' : 'Not exported'}>
            <p role="alert" className={`text-xs mb-3 ${phase.cancelled ? 'text-sas-muted' : 'text-sas-danger'}`}>{phase.cancelled ? (download ? 'Export cancelled — nothing was written.' : 'Export cancelled. Files that were already finished stay in the folder.') : phase.error}</p>
            <div className="flex justify-end gap-2">
              <button className={button} onClick={(): void => setPhase({ kind: 'form' })}>
                Back
              </button>
              <button className={button} onClick={onClose}>
                Close
              </button>
            </div>
          </div>
        )}

        {phase.kind === 'done' && <ExportReport summary={phase.summary} notShown={notShown} onReveal={download ? null : (path): void => void reveal(path)} onClose={onClose} onAgain={(): void => setPhase({ kind: 'form' })} />}
      </div>
    </div>
  );
};

const ExportReport: React.FC<{ summary: ArrangementExportSummary; notShown: { path: string; why: string } | null; onReveal: ((path: string) => void) | null; onClose(): void; onAgain(): void }> = ({ summary, notShown, onReveal, onClose, onAgain }) => {
  const m = summary.master;
  const bundle = summary.abletonBundle;
  const warnings = summaryWarnings(summary);
  const song = songFileWords(summary);
  const cell = 'px-2 py-0.5 text-xs tabular-nums';
  return (
    <div data-testid="export-done" data-focus-next tabIndex={-1} role="group" aria-labelledby="export-done-words">
      <p id="export-done-words" className="text-xs text-sas-accent mb-2">
        Exported {summary.files.length} file{summary.files.length === 1 ? '' : 's'} · {fmt(summary.lengthSeconds, 's', 1)}
      </p>

      {m && (
        <div className="mb-3" data-testid="export-report">
          <p className="text-[11px] text-sas-muted mb-1">
            Master: {m.preset} — target {fmt(m.targetLufs, 'LUFS')}, ceiling {fmt(m.ceilingDbtp, 'dBTP')}, {m.output.bitDepth === 32 ? '32-bit float' : `${m.output.bitDepth}-bit${m.dither === 'tpdf' ? ' TPDF dither' : ''}`}, {m.output.sampleRate} Hz
          </p>
          <table className="w-full border border-sas-border rounded-sm">
            <thead>
              <tr className="text-[10px] text-sas-muted uppercase">
                <th className="px-2 py-0.5 text-left"> </th>
                <th className="px-2 py-0.5 text-right">Mix (in)</th>
                <th className="px-2 py-0.5 text-right">Master (out)</th>
              </tr>
            </thead>
            <tbody className="text-sas-text">
              {(
                [
                  ['Integrated loudness', 'lufsI', 'LUFS'],
                  ['Loudness range', 'lra', 'LU'],
                  ['True peak', 'truePeakDbtp', 'dBTP'],
                  ['Peak-to-loudness', 'plrDb', 'dB'],
                ] as const
              ).map(([name, key, unit]) => (
                <tr key={key} data-testid={`export-report-${key}`}>
                  <td className="px-2 py-0.5 text-[11px] text-sas-muted">{name}</td>
                  <td className={`${cell} text-right`}>{fmt(m.input[key], unit)}</td>
                  <td className={`${cell} text-right`}>{fmt(m.output[key], unit)}</td>
                </tr>
              ))}
              <tr data-testid="export-report-gr">
                <td className="px-2 py-0.5 text-[11px] text-sas-muted">Gain reduction (peak / mean)</td>
                <td className={`${cell} text-right`} colSpan={2}>
                  {fmt(m.gainReduction.peakDb, 'dB')} / {fmt(m.gainReduction.meanDb, 'dB')}
                </td>
              </tr>
            </tbody>
          </table>
          {m.resampled && (
            <p className="text-[11px] text-sas-muted mt-1" data-testid="export-resampled">
              Resampled {m.resampled.fromRate} → {m.resampled.toRate} Hz before mastering ({m.resampled.resampler}).
            </p>
          )}
        </div>
      )}

      {summary.nullTest && (
        <p className={`text-[11px] mb-2 ${summary.nullTest.pass ? 'text-sas-muted' : 'text-sas-danger'}`} data-testid="export-null-test">
          Stems null test: Σ stems − Mix peaks at {fmt(summary.nullTest.residualPeakDbfs, 'dBFS')} — {summary.nullTest.pass ? 'pass' : 'FAIL'} (≤ {fmt(summary.nullTest.thresholdDb, 'dB', 0)})
        </p>
      )}

      {warnings.length > 0 && (
        <ul className="mb-2 space-y-1" data-testid="export-warnings">
          {warnings.map((w) => (
            <li key={`${w.code}|${w.text}`} className="text-[11px] text-sas-brass">
              {w.code && <span className="font-medium">{w.code.replace(/_/g, ' ').toLowerCase()}: </span>}{w.text}
            </li>
          ))}
        </ul>
      )}

      <ul className="mb-3 max-h-32 overflow-y-auto border border-sas-border rounded-sm" data-testid="export-files">
        {summary.files.map((f) => (
          <li key={f.path} className="px-2 py-0.5 text-[11px] text-sas-text flex gap-2">
            <span className="text-sas-muted w-14 flex-shrink-0">{f.kind}</span>
            <span className="truncate flex-1" title={f.path}>
              {f.label}
            </span>
            <span className="text-sas-muted flex-shrink-0">{f.bitDepth === null ? '' : f.bitDepth === 32 ? '32f' : `${f.bitDepth}-bit`}</span>
          </li>
        ))}
      </ul>
      {song && (
        <div className="mb-3 border border-sas-border rounded-sm px-2 py-1.5 text-[11px]" data-testid="export-song-file">
          <p className="text-sas-text break-words">{song.name} <span className="text-sas-muted">({song.holds})</span></p>
          <p className={song.tooMuch ? 'text-sas-brass' : 'text-sas-muted'}>{song.next}</p>
        </div>
      )}
      {bundle && (
        <p className="text-[11px] text-sas-muted mb-2" data-testid="export-ableton">
          Ready for Ableton Live. There, right-click a scene and choose “Import S&amp;S mix…”.{' '}
          <button className="underline hover:text-sas-text" onClick={(): void => onReveal?.(bundle)}>
            Show
          </button>
        </p>
      )}

      {notShown && (
        <p className="text-[11px] text-sas-brass mb-3" role="alert" data-testid="export-not-shown">
          {notShown.why} The files are in: <span className="select-all break-all text-sas-text">{notShown.path}</span>
        </p>
      )}

      <div className="flex justify-end gap-2">
        <button className="min-h-[36px] sm:min-h-0 px-3 py-1 rounded text-xs border border-sas-border text-sas-text hover:border-sas-accent" onClick={onAgain}>
          Export again
        </button>
        <button className="min-h-[36px] sm:min-h-0 px-3 py-1 rounded text-xs border border-sas-border text-sas-text hover:border-sas-accent" onClick={onClose}>
          Close
        </button>
        {onReveal && <button className="min-h-[36px] sm:min-h-0 px-3 py-1 rounded text-xs bg-sas-accent text-sas-bg hover:bg-sas-accent-hover" data-testid="export-reveal" onClick={(): void => onReveal(summary.folder)}>
          {SYSTEM_WORDS.reveal}
        </button>}
      </div>
    </div>
  );
};
