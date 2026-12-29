import React, { useState, useEffect, useCallback, useRef } from 'react';
import { WizardStep, DependencyStatus, WizardStepProps } from '../components/SetupWizard/types';
import { WelcomeStep } from '../components/SetupWizard/WelcomeStep';
import { AudioEngineStep } from '../components/SetupWizard/AudioEngineStep';
import { SurgeStep } from '../components/SetupWizard/SurgeStep';
import { BridgeStep } from '../components/SetupWizard/BridgeStep';
import { getStemModelSetup, StemModelStep } from '../components/SetupWizard/StemModelStep';
import { CompleteStep } from '../components/SetupWizard/CompleteStep';
import { useArcaneBackgrounds } from '../hooks/useArcaneBackgrounds';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { ArcaneCrest, ArcaneSpinner } from '../components/ArcaneSpinner';

function surgeRequirementMet(
  status: { installed: boolean; builtInDefault?: boolean; pluginsDisabled?: boolean; loadable?: boolean; error?: string },
  linux: boolean,
): boolean {
  return (
    status.builtInDefault === true ||
    status.pluginsDisabled === true ||
    (status.installed === true && (!linux || (status.loadable === true && status.error === undefined)))
  );
}

interface SetupWizardPageProps {
  onComplete: () => void;
}

const SetupWizardPage: React.FC<SetupWizardPageProps> = ({ onComplete }) => {
  const linux = window.electronAPI?.setup?.linuxSurgeSetup === true;
  const stemModelSetup = getStemModelSetup(window.electronAPI?.setup);
  const stemModelDone = useRef(false);
  const stepAfterBridge = useCallback(async (): Promise<WizardStep> => {
    if (!stemModelSetup || stemModelDone.current) return 'complete';
    try {
      if (await window.electronAPI.store.get('stemModelSkipped') === true) return 'complete';
    } catch (error) {
      console.warn('[SetupWizard] Could not read the stem model skip preference:', error);
    }
    return 'stemModel';
  }, [stemModelSetup]);
  const { getBackgroundStyle } = useArcaneBackgrounds();
  const [currentStep, setCurrentStep] = useState<WizardStep>('welcome');
  const [isLoading, setIsLoading] = useState(true);
  const linuxRefresh = useRef<Promise<DependencyStatus> | null>(null);
  const refreshAfterInstall = useRef(false);
  const [dependencyStatus, setDependencyStatus] = useState<DependencyStatus>({
    audioEngine: { status: 'checking' },
    surge: { installed: false, loadable: false, checking: true, installing: false },
    presets: { installed: false, checking: true }
  });

  // Check all dependencies in parallel
  const readDependencies = useCallback(async (): Promise<DependencyStatus> => {
    const [audioEngine, surge, presets] = await Promise.all([
      window.electronAPI.setup.checkAudioEngine().catch((): { status: 'error'; pid?: number; port?: number; version?: string; error?: string } => ({ status: 'error' as const })),
      window.electronAPI.setup.checkSurgeXt().catch(() => ({
        installed: false,
        loadable: false,
        error: 'Surge XT status request failed',
      })),
      window.electronAPI.setup.checkPresets().catch(() => ({ installed: false }))
    ]);

    return {
      audioEngine: {
        status: audioEngine.status || 'stopped',
        pid: audioEngine.pid,
        port: audioEngine.port,
        version: audioEngine.version,
        error: audioEngine.error
      },
      surge: {
        installed: surge.installed || false,
        ...('builtInDefault' in surge && surge.builtInDefault === true ? { builtInDefault: true } : {}),
        ...('pluginsDisabled' in surge && surge.pluginsDisabled === true ? { pluginsDisabled: true } : {}),
        loadable: linux ? surgeRequirementMet(surge, true) : ('loadable' in surge ? (surge.loadable || false) : surge.installed || false),
        checking: false,
        installing: 'installing' in surge && Boolean(surge.installing),
        error: linux ? surge.error : undefined,
      },
      presets: {
        installed: presets.installed || false,
        checking: false
      }
    };
  }, [linux]);

  const checkAllDependencies = useCallback((afterSurgeInstall = false): Promise<DependencyStatus> => {
    const update = async (): Promise<DependencyStatus> => {
      let status = await readDependencies();
      // An installer completion can change the answer while a read is pending.
      while (linux && refreshAfterInstall.current) {
        refreshAfterInstall.current = false;
        status = await readDependencies();
      }
      setDependencyStatus(status);
      return status;
    };
    if (!linux) return update();

    // Ordinary scan events and manual checks share the verified snapshot.
    // Completion needs a read that began after the installer stopped.
    if (linuxRefresh.current && afterSurgeInstall) refreshAfterInstall.current = true;
    linuxRefresh.current ??= update().finally(() => { linuxRefresh.current = null; });
    return linuxRefresh.current;
  }, [linux, readDependencies]);

  const refreshStatus = useCallback<WizardStepProps['refreshStatus']>(async (options) => {
    await checkAllDependencies(options?.afterSurgeInstall);
  }, [checkAllDependencies]);

  // Determine where to start in the wizard
  const determineStartStep = useCallback(async (): Promise<WizardStep> => {
    const store = window.electronAPI.store;

    // Always check actual dependency status first - don't trust stored flags
    const status = await checkAllDependencies();

    // Check if user has started the wizard before (for welcome screen)
    const wizardStarted = await store.get('wizardStarted');
    if (!wizardStarted) {
      return 'welcome';
    }

    // Find first incomplete step based on actual system state
    if (status.audioEngine.status !== 'running') return 'audioEngine';
    if (!surgeRequirementMet(status.surge, linux)) return 'surge';
    if (!status.presets.installed) return 'bridge';

    return stepAfterBridge();
  }, [checkAllDependencies, linux, stepAfterBridge]);

  // Initialize wizard on mount
  useEffect(() => {
    const init = async (): Promise<void> => {
      try {
        const startStep = await determineStartStep();
        setCurrentStep(startStep);
        // Funnel event: user entered the wizard. Fire once per mount, regardless
        // of the starting step — we want raw "wizard opened" count even if the
        // user is resuming mid-flow.
        window.electronAPI.analytics?.wizardStarted().catch(() => { /* swallow */ });
      } catch (error) {
        console.error('[SetupWizard] Failed to determine start step:', error);
      } finally {
        setIsLoading(false);
      }
    };

    init();
  }, [determineStartStep]);

  // Funnel event: fire on every step change so we can see dropoff per step.
  useEffect(() => {
    if (isLoading) return;
    window.electronAPI.analytics?.wizardStep(currentStep).catch(() => { /* swallow */ });
  }, [currentStep, isLoading]);

  // Handle step transitions
  const handleNext = useCallback(async (): Promise<void> => {
    const store = window.electronAPI.store;

    switch (currentStep) {
      case 'welcome': {
        await store.set('wizardStarted', true);
        // Refresh status before moving to audio engine step
        const status = await checkAllDependencies();
        // Check if audio engine is already running
        const engineStatus = linux ? status.audioEngine : await window.electronAPI.setup.checkAudioEngine();
        if (engineStatus.status === 'running') {
          // Skip to surge step
          const surgeStatus = linux ? status.surge : await window.electronAPI.setup.checkSurgeXt();
          if (surgeRequirementMet(surgeStatus, linux)) {
            // Skip to bridge step
            setCurrentStep('bridge');
          } else {
            setCurrentStep('surge');
          }
        } else {
          setCurrentStep('audioEngine');
        }
        break;
      }

      case 'audioEngine': {
        // Refresh to check surge status
        const status = await checkAllDependencies();
        const surge = linux ? status.surge : await window.electronAPI.setup.checkSurgeXt();
        if (surgeRequirementMet(surge, linux)) {
          setCurrentStep('bridge');
        } else {
          setCurrentStep('surge');
        }
        break;
      }

      case 'surge':
        if (!linux || surgeRequirementMet((await checkAllDependencies()).surge, true)) setCurrentStep('bridge');
        break;

      case 'bridge':
        setCurrentStep(await stepAfterBridge());
        break;

      case 'complete': {
        // Re-verify every dependency before declaring the wizard complete.
        // Without this, a silent failure upstream (e.g. the audio engine
        // step advanced despite a network error) would mark setupComplete
        // true and drop the user into a broken workstation with no way
        // back to the wizard. Send them to whichever step is broken instead.
        const verified = await checkAllDependencies();
        if (verified.audioEngine.status !== 'running') {
          console.warn('[SetupWizard] Completion blocked — audio engine not running');
          setCurrentStep('audioEngine');
          return;
        }
        if (!surgeRequirementMet(verified.surge, linux)) {
          console.warn('[SetupWizard] Completion blocked — Surge XT is not ready');
          setCurrentStep('surge');
          return;
        }
        if (!verified.presets.installed) {
          console.warn('[SetupWizard] Completion blocked — presets not installed');
          setCurrentStep('bridge');
          return;
        }
        await store.set('setupComplete', true);
        window.electronAPI.analytics?.wizardCompleted().catch(() => { /* swallow */ });
        onComplete();
        break;
      }
    }
  }, [currentStep, onComplete, checkAllDependencies, linux, stepAfterBridge]);

  const finishStemModel = async (skipped: boolean): Promise<void> => {
    if (stemModelDone.current) return;
    stemModelDone.current = true;
    if (skipped) {
      try {
        await window.electronAPI.store.set('stemModelSkipped', true);
      } catch (error) {
        console.warn('[SetupWizard] Could not save the stem model skip preference:', error);
      }
    }
    setCurrentStep('complete');
  };

  // Render loading state
  if (isLoading) {
    return (
      <div className="min-h-full bg-sas-bg flex items-center justify-center">
        <div className="text-center flex flex-col items-center">
          <ArcaneSpinner size="lg" className="mb-4" />
          <p className="text-sm text-sas-muted tracking-wide">Loading setup wizard...</p>
        </div>
      </div>
    );
  }

  // Render current step
  const renderStep = (): React.ReactNode => {
    const stepProps = {
      onNext: handleNext,
      dependencyStatus,
      refreshStatus
    };

    switch (currentStep) {
      case 'welcome':
        return <WelcomeStep {...stepProps} />;
      case 'audioEngine':
        return <AudioEngineStep {...stepProps} />;
      case 'surge':
        return <SurgeStep {...stepProps} />;
      case 'bridge':
        return <BridgeStep {...stepProps} />;
      case 'stemModel':
        return stemModelSetup && <StemModelStep setup={stemModelSetup} onNext={finishStemModel} />;
      case 'complete':
        return <CompleteStep {...stepProps} />;
      default:
        return <WelcomeStep {...stepProps} />;
    }
  };

  // Calculate progress
  const steps: WizardStep[] = ['welcome', 'audioEngine'];
  if (!dependencyStatus.surge.pluginsDisabled && !dependencyStatus.surge.builtInDefault) steps.push('surge');
  steps.push('bridge');
  if (stemModelSetup) steps.push('stemModel');
  steps.push('complete');
  const currentIndex = steps.indexOf(currentStep);
  const progress = ((currentIndex) / (steps.length - 1)) * 100;

  const wizardBgStyle = getBackgroundStyle('setup-wizard');

  return (
    <div
      className={`min-h-full bg-sas-bg flex flex-col ${wizardBgStyle && Object.keys(wizardBgStyle).length > 0 ? 'accordion-arcane-bg arcane-bg-stretch' : ''}`}
      style={wizardBgStyle}
    >
      {/* Progress bar */}
      <div className="h-1 bg-sas-panel-alt overflow-hidden">
        <div
          className="h-full w-full origin-left sorcery-progress-fill transition-transform duration-500 ease-out"
          style={{ transform: `scaleX(${Math.max(0, Math.min(100, progress)) / 100})` }}
        />
      </div>

      {/* Step constellation indicator */}
      <div className="flex justify-center pt-6 pb-2">
        <div className="flex items-center gap-2.5">
          {steps.slice(1, -1).map((step, index) => {
            const isPast = currentIndex > index + 1;
            const isCurrent = currentIndex === index + 1;
            return (
              <React.Fragment key={step}>
                {index > 0 && (
                  <div
                    className={`w-10 h-px transition-colors duration-300 ${
                      isPast
                        ? 'bg-gradient-to-r from-sas-brass/70 to-sas-accent'
                        : 'bg-sas-border'
                    }`}
                  />
                )}
                <div
                  className={`w-2.5 h-2.5 rotate-45 border transition-all duration-300 ${
                    isPast
                      ? 'bg-sas-accent border-sas-accent shadow-[0_0_8px_rgba(125,227,180,0.45)]'
                      : isCurrent
                      ? 'bg-sas-brass border-sas-brass ring-4 ring-sas-brass/20 shadow-[0_0_10px_rgba(224,169,88,0.45)]'
                      : 'bg-sas-panel-alt border-sas-border'
                  }`}
                />
              </React.Fragment>
            );
          })}
        </div>
      </div>

      {/* Main content */}
      <div className="flex-1 flex items-center justify-center p-4">
        <div className="sas-modal-frame w-full max-w-2xl bg-sas-panel border border-sas-border rounded-lg shadow-2xl">
          {renderStep()}
        </div>
      </div>

      {/* Footer */}
      <div className="text-center pb-5">
        <p className="inline-flex items-center gap-2 text-[11px] font-mono uppercase tracking-[0.16em] text-sas-muted/80">
          <ArcaneCrest size={13} />
          <span>{APP_DISPLAY_NAME} • Generative Audio Workstation</span>
        </p>
      </div>
    </div>
  );
};

export default SetupWizardPage;
