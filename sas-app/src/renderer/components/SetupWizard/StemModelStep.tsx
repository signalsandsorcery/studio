import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArcaneSpinner } from '../ArcaneSpinner';

type Ready = { state: 'ready'; source: 'installed' | 'bundled' };
type ModelStatus = Ready | { state: 'missing'; installable: boolean } | { state: 'unsupported' };
type InstallResult = Ready | { state: 'cancelled' | 'unavailable' } | { state: 'failed'; error: string };

interface StemModelSetup {
  checkStemModel(): Promise<ModelStatus>;
  installStemModel(): Promise<InstallResult>;
  cancelStemModelInstall(): Promise<boolean>;
}

// The wizard and the setup IPC can land independently on private branches.
export function getStemModelSetup(setup: unknown): StemModelSetup | null {
  const methods = setup as Partial<StemModelSetup> | null | undefined;
  if (
    typeof methods?.checkStemModel !== 'function' ||
    typeof methods.installStemModel !== 'function' ||
    typeof methods.cancelStemModelInstall !== 'function'
  ) {
    return null;
  }
  return methods as StemModelSetup;
}

type StepStatus = ModelStatus | { state: 'checking' | 'installing' | 'checkFailed' | 'installFailed' };

function statusMessage(status: StepStatus): string {
  switch (status.state) {
    case 'checking':
      return 'Checking for stem separation…';
    case 'ready':
      return 'Stem separation is ready.';
    case 'installing':
      return 'Installing stem separation…';
    case 'checkFailed':
      return 'Studio could not check stem separation.';
    case 'installFailed':
      return 'Studio could not install stem separation.';
    case 'unsupported':
      return 'Stem separation is unavailable on this device.';
    case 'missing':
      return status.installable
        ? 'Install model weights to separate audio into stems.'
        : 'The model weights are unavailable right now.';
  }
}

export function StemModelStep({ setup, onNext }: { setup: StemModelSetup; onNext?: (skipped: boolean) => void }): React.ReactElement {
  const [status, setStatus] = useState<StepStatus>({ state: 'checking' });
  const request = useRef(0);
  const installing = useRef(false);

  const check = useCallback(async (): Promise<void> => {
    const id = ++request.current;
    setStatus({ state: 'checking' });
    try {
      const result = await setup.checkStemModel();
      if (id === request.current) setStatus(result);
    } catch {
      if (id === request.current) setStatus({ state: 'checkFailed' });
    }
  }, [setup]);

  const stopRequests = useCallback(() => {
    request.current++;
    if (installing.current) {
      installing.current = false;
      void Promise.resolve().then(() => setup.cancelStemModelInstall()).catch(() => {});
    }
  }, [setup]);

  useEffect(() => {
    void check();
    return stopRequests;
  }, [check, stopRequests]);

  const checkFailed = status.state === 'checkFailed';
  const installFailed = status.state === 'installFailed';
  const canInstall = installFailed || (status.state === 'missing' && status.installable);
  const canCheck = checkFailed || (status.state === 'missing' && !status.installable);
  const ready = status.state === 'ready';

  const install = async (): Promise<void> => {
    if (!canInstall || installing.current) return;
    installing.current = true;
    const id = ++request.current;
    setStatus({ state: 'installing' });

    try {
      const result = await setup.installStemModel();
      if (id !== request.current) return;
      if (result.state === 'ready') setStatus(result);
      else if (result.state === 'failed') setStatus({ state: 'installFailed' });
      else setStatus({ state: 'missing', installable: result.state === 'cancelled' });
    } catch {
      if (id === request.current) setStatus({ state: 'installFailed' });
    } finally {
      if (id === request.current) installing.current = false;
    }
  };

  const advance = (): void => {
    stopRequests();
    onNext?.(!ready);
  };

  const primary = 'rounded-md bg-sas-accent px-6 py-3 font-semibold text-sas-bg hover:bg-sas-accent-hover transition-colors';
  const isBusy = status.state === 'checking' || status.state === 'installing';

  return (
    <div className={onNext ? 'flex min-h-[400px] flex-col items-center justify-center gap-4 px-8 text-center' : 'flex flex-col gap-3'}>
      {onNext && isBusy && <ArcaneSpinner size="md" />}
      {onNext && <h2 className="font-display text-2xl text-sas-text tracking-wide">Stem separation</h2>}
      <p className="max-w-md text-sas-muted flex items-center gap-2" role={checkFailed || installFailed ? 'alert' : 'status'}>
        {!onNext && isBusy && <ArcaneSpinner size="xs" />}
        <span>{statusMessage(status)}</span>
      </p>
      <div className="flex flex-wrap justify-center gap-3">
        {canInstall && (
          <button type="button" className={primary} onClick={() => void install()}>
            {installFailed ? 'Retry installation' : 'Install Stem Separation'}
          </button>
        )}
        {canCheck && (
          <button type="button" className={primary} onClick={() => void check()}>
            Check again
          </button>
        )}
        {onNext && (
          <button
            type="button"
            className={ready ? primary : 'rounded-md border border-sas-border px-6 py-3 text-sas-text hover:border-sas-accent transition-colors'}
            onClick={advance}
          >
            {ready ? 'Continue' : 'Skip for now'}
          </button>
        )}
      </div>
    </div>
  );
}
