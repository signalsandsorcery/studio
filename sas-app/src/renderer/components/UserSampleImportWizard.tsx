/**
 * UserSampleImportWizard — app-level modal for importing the user's OWN sample
 * packs into the drum / instrument plugins (Local Samples feature).
 *
 * Flow: a plugin (or Settings) fires `host.openSampleImportWizard(kind)` →
 * renderer host dispatches the `OPEN_SAMPLE_IMPORT_WIZARD_EVENT` CustomEvent →
 * this single mounted instance opens the OS folder picker, scans the folder,
 * shows a review table mapping THEIR folders onto OUR canonical roles, then
 * commits a new pack under `<userData>/user-samples/`. Library changes ride the
 * existing `pack:progress` channel (packId `user:<kind>`) so plugin panels
 * refresh through their stock-pack subscription.
 *
 * Mounted once in WorkstationPage.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, X, AlertTriangle } from 'lucide-react';
import { CustomSelect } from './CustomSelect';
import { isBrowserShimActive } from '../services/browserModeAuth';
import { useModalEscape } from '../hooks/useModalEscape';
import { ArcaneSpinner } from './ArcaneSpinner';
import { ArcaneVaultIcon } from './ArcaneIcons';
import {
  OPEN_SAMPLE_IMPORT_WIZARD_EVENT,
  UNMAPPED_ROLE,
  USER_SAMPLE_KINDS,
  userSamplesChangedPackId,
  type UserSampleKind,
} from '../../shared/constants/user-sample-import';
import type {
  UserSampleScanResult,
  UserSampleImportCommit,
  UserSampleImportResult,
} from '../../shared/types/user-samples.types';
import { plainError } from '../../shared/plain-error';

type WizardStep = 'scanning' | 'review' | 'committing' | 'done' | 'error';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const UserSampleImportWizard: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<UserSampleKind>('drums');
  const [step, setStep] = useState<WizardStep>('scanning');
  const [scan, setScan] = useState<UserSampleScanResult | null>(null);
  const [roleByFolder, setRoleByFolder] = useState<Record<string, string>>({});
  const [packName, setPackName] = useState('');
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [analyzePitch, setAnalyzePitch] = useState(false);
  const [progress, setProgress] = useState(0);
  const [progressMsg, setProgressMsg] = useState('');
  const [result, setResult] = useState<UserSampleImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  // The page has no pitch analysis, and no factory folder to move aside.
  const isWeb = isBrowserShimActive(window.electronAPI);

  // Post-import "use only my imported samples" choice (drums only). Selecting it
  // disables the factory pack by renaming its on-disk folder aside.
  const [factoryChoice, setFactoryChoice] = useState<'both' | 'only-mine'>('both');
  const [disabling, setDisabling] = useState(false);
  const [disableResult, setDisableResult] = useState<{
    success: boolean;
    movedTo?: string;
    alreadyDisabled?: boolean;
    error?: string;
  } | null>(null);
  const [restartMsg, setRestartMsg] = useState<string | null>(null);

  const close = useCallback((): void => {
    setOpen(false);
    setScan(null);
    setRoleByFolder({});
    setResult(null);
    setError(null);
    setProgress(0);
    setProgressMsg('');
    setFactoryChoice('both');
    setDisabling(false);
    setDisableResult(null);
    setRestartMsg(null);
    busyRef.current = false;
  }, []);

  const beginImport = useCallback(async (targetKind: UserSampleKind): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const selectedPath = (await window.electronAPI.invoke('dialog:select-directory', {
        title: targetKind === 'loops' ? 'Select a folder of loops to import' : `Select a ${targetKind} sample folder to import`,
        buttonLabel: 'Scan',
      })) as string | null;
      if (!selectedPath) {
        busyRef.current = false;
        return; // user cancelled the picker — never show the modal
      }

      setKind(targetKind);
      setStep('scanning');
      setError(null);
      setResult(null);
      setOpen(true);

      const res = (await window.electronAPI.invoke('user-samples:scan', selectedPath, targetKind)) as {
        success: boolean;
        result?: UserSampleScanResult;
        error?: string;
      };
      busyRef.current = false;

      if (!res.success || !res.result) {
        setError(plainError(res.error, 'The folder could not be read. Try again, or choose another one.'));
        setStep('error');
        return;
      }
      const scanned = res.result;
      setScan(scanned);
      setPackName(scanned.suggestedPackName);
      // Seed each folder's dropdown with its suggested role (or skip).
      const seed: Record<string, string> = {};
      for (const g of scanned.groups) seed[g.sourceFolder] = g.suggestedRole ?? UNMAPPED_ROLE;
      setRoleByFolder(seed);
      setStep(scanned.totalImportableFiles === 0 ? 'error' : 'review');
      if (scanned.totalImportableFiles === 0) {
        setError('There are no WAV or FLAC files in that folder. Other formats have to be made into WAV or FLAC first.');
      }
    } catch (err) {
      busyRef.current = false;
      setError(plainError(err));
      setStep('error');
      setOpen(true);
    }
  }, []);

  // Listen for the open event dispatched by the renderer plugin host / Settings.
  useEffect(() => {
    const handler = (e: Event): void => {
      const detail = (e as CustomEvent<{ kind?: UserSampleKind }>).detail;
      void beginImport(USER_SAMPLE_KINDS.find((one) => one === detail?.kind) ?? 'drums');
    };
    window.addEventListener(OPEN_SAMPLE_IMPORT_WIZARD_EVENT, handler);
    return () => window.removeEventListener(OPEN_SAMPLE_IMPORT_WIZARD_EVENT, handler);
  }, [beginImport]);

  const mappedFolders = scan?.groups.filter((g) => {
    const r = roleByFolder[g.sourceFolder];
    return r && r !== UNMAPPED_ROLE;
  }) ?? [];
  const plannedFiles = mappedFolders.reduce((sum, g) => {
    const dup = skipDuplicates ? g.duplicateCount : 0;
    return sum + Math.max(0, g.fileCount - dup);
  }, 0);

  const commit = useCallback(async (): Promise<void> => {
    if (!scan || busyRef.current) return;
    busyRef.current = true;
    setStep('committing');
    setProgress(0);
    setProgressMsg('Preparing…');

    // Progress rides the same pack:progress channel as stock packs.
    const unsub = window.electronAPI.pack.onProgress(userSamplesChangedPackId(scan.kind), (p) => {
      if (typeof p.progress === 'number') setProgress(p.progress);
      if (p.message) setProgressMsg(p.message);
    });

    try {
      const payload: UserSampleImportCommit = {
        scanId: scan.scanId,
        packName: packName.trim() || scan.suggestedPackName,
        folderRoles: roleByFolder,
        skipDuplicates,
        analyzePitch: scan.kind === 'instruments' ? analyzePitch : undefined,
      };
      const res = (await window.electronAPI.invoke('user-samples:commit', payload)) as UserSampleImportResult;
      setResult(res);
      if (res.success) {
        setProgress(100);
        setStep('done');
      } else {
        setError(plainError(res.error, 'Nothing was imported. Try again.'));
        setStep('error');
      }
    } catch (err) {
      setError(plainError(err));
      setStep('error');
    } finally {
      unsub();
      busyRef.current = false;
    }
  }, [scan, packName, roleByFolder, skipDuplicates, analyzePitch]);

  // "Use only my imported samples" → disable the factory pack for this kind.
  const applyOnlyMine = useCallback(async (): Promise<void> => {
    if (disabling) return;
    setDisabling(true);
    try {
      const res = (await window.electronAPI.invoke('user-samples:disable-factory-pack', kind)) as {
        success: boolean;
        movedTo?: string;
        alreadyDisabled?: boolean;
        error?: string;
      };
      setDisableResult(res);
    } catch (err) {
      setDisableResult({ success: false, error: plainError(err) });
    } finally {
      setDisabling(false);
    }
  }, [disabling, kind]);

  const restartNow = useCallback(async (): Promise<void> => {
    setRestartMsg(null);
    try {
      const res = await window.electronAPI.pluginManager.relaunchApp();
      // Dev (unpackaged) builds refuse and return a message instead of relaunching.
      if (!res.success && res.message) setRestartMsg(res.message);
    } catch (err) {
      setRestartMsg(plainError(err));
    }
  }, []);

  useModalEscape(open, close, step === 'committing');

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 bg-sas-bg/70 sas-modal-backdrop flex items-center justify-center z-[60] p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Import your own ${kind}`}
      onClick={step === 'committing' ? undefined : close}
    >
      <div
        className="sas-modal-frame bg-sas-panel border border-sas-border rounded-lg shadow-2xl w-full max-w-2xl max-h-[88vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-sas-border">
          <div>
            <p className="text-[10px] font-mono uppercase tracking-[0.18em] text-sas-brass mb-0.5">Local Sample Vault</p>
            <h2 className="font-display text-base text-sas-text tracking-wide flex items-center gap-2">
              <ArcaneVaultIcon size={20} />
              Import your own {kind}
            </h2>
          </div>
          <button
            onClick={close}
            disabled={step === 'committing'}
            className="min-h-[32px] min-w-[32px] sm:min-h-0 sm:min-w-0 p-1.5 rounded text-sas-muted hover:text-sas-text hover:bg-sas-panel-alt transition-colors disabled:opacity-40"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 overflow-y-auto flex-1">
          {step === 'scanning' && (
            <div className="flex flex-col items-center justify-center py-12 text-sas-muted gap-3.5">
              <ArcaneSpinner size="md" />
              <span className="text-xs tracking-wide">{isWeb ? 'Reading your samples…' : 'Scanning folder…'}</span>
            </div>
          )}

          {step === 'review' && scan && (
            <div className="space-y-4">
              {/* Pack name + dedupe */}
              <div className="flex items-end gap-3 flex-wrap">
                <label className="flex-1 min-w-[200px]">
                  <span className="block text-[10px] uppercase tracking-wide text-sas-muted mb-1">
                    Pack name
                  </span>
                  <input
                    type="text"
                    value={packName}
                    onChange={(e) => setPackName(e.target.value)}
                    className="w-full bg-sas-bg border border-sas-border rounded px-2 py-1 text-sm text-sas-text focus:border-sas-accent outline-none"
                  />
                </label>
                <label className="flex items-center gap-2 text-xs text-sas-muted pb-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={skipDuplicates}
                    onChange={(e) => setSkipDuplicates(e.target.checked)}
                  />
                  Skip duplicates
                </label>
                {scan.kind === 'instruments' && !isWeb && (
                  <label
                    className="flex items-center gap-2 text-xs text-sas-muted pb-1.5 cursor-pointer"
                    title="When a sample's root note isn't embedded or in its filename, estimate it from the audio (slower)."
                  >
                    <input
                      type="checkbox"
                      checked={analyzePitch}
                      onChange={(e) => setAnalyzePitch(e.target.checked)}
                    />
                    Analyze pitch
                  </label>
                )}
              </div>

              {/* Review table */}
              <div className="border border-sas-border rounded overflow-hidden">
                <div className="grid grid-cols-[1fr_auto_auto] gap-2 px-3 py-1.5 bg-sas-bg text-[10px] uppercase tracking-wide text-sas-muted">
                  <span>Their folder</span>
                  <span className="text-right">Files</span>
                  <span className="text-right pr-1">Import as</span>
                </div>
                <div className="max-h-[34vh] overflow-y-auto divide-y divide-sas-border/60">
                  {scan.groups.map((g) => {
                    const role = roleByFolder[g.sourceFolder] ?? UNMAPPED_ROLE;
                    const unmapped = role === UNMAPPED_ROLE;
                    return (
                      <div
                        key={g.sourceFolder}
                        className={`grid grid-cols-[1fr_auto_auto] gap-2 px-3 py-2 items-center ${
                          unmapped ? 'bg-sas-danger/5' : ''
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-sm text-sas-text truncate" title={g.sourceFolder}>
                            {g.folderName}
                          </div>
                          <div className="text-[10px] text-sas-muted truncate">
                            {formatBytes(g.totalBytes)}
                            {g.duplicateCount > 0 && (
                              <span className="ml-1 text-sas-accent">· {g.duplicateCount} dup</span>
                            )}
                            {g.suggestionSource === 'learned' && !unmapped && (
                              <span className="ml-1 text-sas-jade">· learned</span>
                            )}
                          </div>
                        </div>
                        <div className="text-right text-xs text-sas-muted tabular-nums">{g.fileCount}</div>
                        <CustomSelect
                          value={role}
                          ariaLabel={`Import folder ${g.folderName} as`}
                          options={[
                            { value: UNMAPPED_ROLE, label: '— skip —' },
                            ...scan.validTargets.map((t) => ({ value: t, label: t })),
                          ]}
                          onChange={(v) =>
                            setRoleByFolder((prev) => ({ ...prev, [g.sourceFolder]: v }))
                          }
                          className={`bg-sas-bg border rounded px-1.5 py-1 text-xs outline-none focus:border-sas-accent ${
                            unmapped ? 'border-sas-danger/40 text-sas-muted' : 'border-sas-border text-sas-text'
                          }`}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Skip report — nothing dropped silently */}
              {(scan.skipped.nonWavAudio > 0 || scan.skipped.other > 0) && (
                <div className="flex items-start gap-2 text-[11px] text-sas-muted bg-sas-bg/60 border border-sas-border rounded px-3 py-2">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 text-sas-brass flex-shrink-0" />
                  <span>
                    {scan.skipped.nonWavAudio > 0 && (
                      <>
                        {scan.skipped.nonWavAudio} other audio file
                        {scan.skipped.nonWavAudio === 1 ? '' : 's'}
                        {scan.skipped.nonWavFormats.length > 0 && ` (${scan.skipped.nonWavFormats.join(', ')})`}{' '}
                        can&apos;t be imported. Make WAV or FLAC of them first.
                      </>
                    )}
                    {scan.skipped.other > 0 && ` ${scan.skipped.other} non-audio file(s) ignored.`}
                  </span>
                </div>
              )}
            </div>
          )}

          {step === 'committing' && (
            <div className="flex flex-col items-center justify-center py-12 gap-4">
              <ArcaneSpinner size="md" />
              <div className="w-full max-w-sm">
                <div className="h-2 bg-sas-bg border border-sas-border rounded-full overflow-hidden">
                  <div
                    className="h-full w-full origin-left sorcery-progress-fill transition-transform duration-300 ease-out"
                    style={{ transform: `scaleX(${Math.max(4, Math.min(100, progress)) / 100})` }}
                  />
                </div>
                <div className="text-[11px] text-sas-muted text-center mt-2">{progressMsg}</div>
              </div>
            </div>
          )}

          {step === 'done' && result && (
            <div className="flex flex-col items-center justify-center py-10 gap-3 text-center">
              <div className="w-10 h-10 rounded-full bg-sas-jade/15 flex items-center justify-center">
                <Check className="w-5 h-5 text-sas-jade" />
              </div>
              <div className="text-sm text-sas-text">
                Imported <strong>{result.importedFiles}</strong> sample
                {result.importedFiles === 1 ? '' : 's'} into <strong>{result.displayName}</strong>.
              </div>
              {result.skippedDuplicates ? (
                <div className="text-[11px] text-sas-muted">
                  Skipped {result.skippedDuplicates} duplicate{result.skippedDuplicates === 1 ? '' : 's'}.
                </div>
              ) : null}

              {result.unreadable?.length ? (
                <div role="alert" className="w-full max-w-sm max-h-32 overflow-y-auto text-left text-[11px] text-sas-brass">
                  Left out, because they could not be read:
                  <ul className="list-disc pl-4">
                    {result.unreadable.map((why) => <li key={why} className="break-words">{why}</li>)}
                  </ul>
                </div>
              ) : null}
              {result.notes?.length ? (
                <div role="status" className="w-full max-w-sm max-h-32 overflow-y-auto text-left text-[11px] text-sas-muted">
                  Imported, but look at these:
                  <ul className="list-disc pl-4">
                    {result.notes.map((what) => <li key={what} className="break-words">{what}</li>)}
                  </ul>
                </div>
              ) : null}

              {/* Optional: make the imported drums the ONLY library (disable factory pack). */}
              {kind === 'drums' && !isWeb && !disableResult?.success && (
                <div className="w-full max-w-sm mt-2 border-t border-sas-border pt-4 text-left">
                  <div className="text-[10px] uppercase tracking-wide text-sas-muted mb-2">
                    How should these be used?
                  </div>
                  <label className="flex items-start gap-2 text-xs text-sas-text cursor-pointer mb-2">
                    <input
                      type="radio"
                      name="factory-choice"
                      checked={factoryChoice === 'both'}
                      onChange={() => setFactoryChoice('both')}
                      className="mt-0.5"
                    />
                    <span>
                      Alongside the factory pack
                      <span className="block text-[10px] text-sas-muted">
                        No change — your samples join the built-in drums.
                      </span>
                    </span>
                  </label>
                  <label className="flex items-start gap-2 text-xs text-sas-text cursor-pointer">
                    <input
                      type="radio"
                      name="factory-choice"
                      checked={factoryChoice === 'only-mine'}
                      onChange={() => setFactoryChoice('only-mine')}
                      className="mt-0.5"
                    />
                    <span>
                      Use only my imported samples
                      <span className="block text-[10px] text-sas-muted">
                        Disables the factory drum pack (moved to a backup folder you can restore).
                      </span>
                    </span>
                  </label>
                  {disableResult && !disableResult.success && disableResult.error && (
                    <div className="text-[11px] text-sas-danger mt-2">{disableResult.error}</div>
                  )}
                  {factoryChoice === 'only-mine' && (
                    <button
                      onClick={() => void applyOnlyMine()}
                      disabled={disabling}
                      className="mt-3 px-3 py-1 text-xs rounded bg-sas-accent text-sas-bg hover:opacity-90 transition-colors disabled:opacity-50"
                    >
                      {disabling ? 'Applying…' : 'Apply'}
                    </button>
                  )}
                </div>
              )}

              {kind === 'drums' && disableResult?.success && (
                <div className="w-full max-w-sm mt-2 border-t border-sas-border pt-4 text-left">
                  {disableResult.alreadyDisabled ? (
                    <div className="text-xs text-sas-text">
                      The factory drum pack was already disabled — your imported samples are the only drum
                      library.
                    </div>
                  ) : (
                    <div className="text-xs text-sas-text">
                      Factory drum pack moved to{' '}
                      <code className="text-[10px] text-sas-muted break-all">{disableResult.movedTo}</code>. To
                      bring it back later, rename that folder back to <strong>drums</strong>.
                    </div>
                  )}
                  <div className="text-[11px] text-sas-muted mt-2">Restart the app for this to take effect.</div>
                  <button
                    onClick={() => void restartNow()}
                    className="mt-2 px-3 py-1 text-xs rounded bg-sas-accent text-sas-bg hover:opacity-90 transition-colors"
                  >
                    Restart now
                  </button>
                  {restartMsg && <div className="text-[11px] text-sas-muted mt-2">{restartMsg}</div>}
                </div>
              )}
            </div>
          )}

          {step === 'error' && (
            <div className="flex flex-col items-center justify-center py-10 gap-3 text-center">
              <div className="w-10 h-10 rounded-full bg-sas-danger/15 flex items-center justify-center">
                <AlertTriangle className="w-5 h-5 text-sas-danger" />
              </div>
              <div className="text-sm text-sas-text max-w-sm">{error ?? 'Something went wrong.'}</div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-5 py-3 border-t border-sas-border">
          <div className="text-[11px] text-sas-muted">
            {step === 'review' && scan && (
              <>
                {plannedFiles} file{plannedFiles === 1 ? '' : 's'} → {mappedFolders.length} folder
                {mappedFolders.length === 1 ? '' : 's'}
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            {step === 'review' && (
              <>
                <button
                  onClick={close}
                  className="min-h-[36px] sm:min-h-0 px-3 py-1.5 text-xs rounded border border-sas-border text-sas-muted hover:text-sas-text hover:border-sas-accent transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={() => void commit()}
                  disabled={plannedFiles === 0}
                  className={`min-h-[36px] sm:min-h-0 px-3.5 py-1.5 text-xs font-semibold rounded transition-colors ${
                    plannedFiles === 0
                      ? 'bg-sas-border/40 text-sas-muted/50 cursor-not-allowed'
                      : 'bg-sas-accent text-sas-bg hover:bg-sas-accent-hover'
                  }`}
                >
                  Import {plannedFiles > 0 ? plannedFiles : ''}
                </button>
              </>
            )}
            {(step === 'done' || step === 'error') && (
              <button
                onClick={close}
                className="min-h-[36px] sm:min-h-0 px-3.5 py-1.5 text-xs font-semibold rounded bg-sas-accent text-sas-bg hover:bg-sas-accent-hover transition-colors"
              >
                Done
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default UserSampleImportWizard;
